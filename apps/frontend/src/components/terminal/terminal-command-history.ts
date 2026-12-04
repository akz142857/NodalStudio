import type { IDecoration, IMarker, Terminal } from "@xterm/xterm";
import { terminalWrappedRowWidth } from "./terminal-paths";

type Point = { row: number; column: number };
type Anchor = { marker: IMarker; offset: number; invalid?: boolean };
type Running = { prompt?: IMarker; start?: Anchor; cwd?: string; aid?: string; outputDiscarded?: boolean };
type Completed = Running & { start: Anchor; end: Anchor };
type Direction = -1 | 1;

const maxCommands = 128;
const maxWrappedRows = 128;

export function createTerminalCommandHistory(term: Terminal, onExit: (code: number | undefined) => void) {
  let prompt: IMarker | undefined;
  let running: Running | undefined;
  let candidate: { path: string; point: Point } | undefined;
  const completed: Completed[] = [];
  let lastCompleted: Completed | undefined;
  let navigation: { id: number; viewport: number } | undefined;
  let highlight: IDecoration | undefined;
  let columns = term.cols;

  function cursor(): Point {
    const { baseY, cursorY, cursorX } = term.buffer.normal;
    return { row: baseY + cursorY, column: cursorX };
  }

  function savePoint(): Anchor | undefined {
    const buffer = term.buffer.normal;
    const { row, column } = cursor();
    let offset = column;
    let first = row;
    while (first > 0 && buffer.getLine(first)?.isWrapped) {
      first -= 1;
      if (row - first >= maxWrappedRows) return;
      offset += terminalWrappedRowWidth(buffer, first, term.cols);
    }
    const marker = term.registerMarker(first - row);
    return marker ? { marker, offset } : undefined;
  }

  function locate({ marker, offset, invalid }: Anchor): Point | undefined {
    if (marker.isDisposed || invalid) return;
    const buffer = term.buffer.normal;
    for (let row = marker.line; row < marker.line + maxWrappedRows; row += 1) {
      if (!buffer.getLine(row)) return;
      const width = terminalWrappedRowWidth(buffer, row, term.cols);
      if (offset < width) return { row, column: offset };
      if (!buffer.getLine(row + 1)?.isWrapped) return offset === width ? { row, column: width } : undefined;
      offset -= width;
    }
  }

  const at = (point: Point) => point.row * term.cols + point.column;

  function range(command: Completed) {
    const start = locate(command.start);
    const end = locate(command.end);
    if (start && end && at(start) < at(end)) return { start, end };
  }

  function disposeCommand(command: Running, end?: Anchor) {
    command.prompt?.dispose();
    command.start?.marker.dispose();
    end?.marker.dispose();
  }

  function prune() {
    for (let index = completed.length - 1; index >= 0; index -= 1) {
      const command = completed[index];
      if (command.start.marker.isDisposed || command.end.marker.isDisposed) {
        disposeCommand(command, command.end);
        completed.splice(index, 1);
      }
    }
    while (completed.length > maxCommands) {
      const removed = completed.shift()!;
      disposeCommand(removed, removed.end);
    }
  }

  function discardInFlight() {
    prompt?.dispose();
    if (running) disposeCommand(running);
    prompt = undefined;
    running = undefined;
    candidate = undefined;
  }

  function resetNavigation() {
    highlight?.dispose();
    highlight = undefined;
    navigation = undefined;
  }

  function accept(payload: string) {
    if (term.buffer.active.type !== "normal" || payload.length > 256) return;
    const [event, ...args] = payload.split(";");
    const aid = args.find((arg) => arg.startsWith("aid="))?.slice(4);
    if (event === "A") {
      if (args.includes("k=s")) return;
      discardInFlight();
      prompt = term.registerMarker();
    } else if (event === "C" && !running) {
      const start = savePoint();
      const point = cursor();
      const cwd = candidate?.point.row === point.row && candidate.point.column === point.column ? candidate.path : undefined;
      candidate = undefined;
      resetNavigation();
      running = { prompt, start, cwd, aid };
      prompt = undefined;
    } else if (event === "D" && running && (!aid || !running.aid || running.aid === aid)) {
      const value = args[0];
      const exitValue = value && !value.includes("=") ? value : undefined;
      if (exitValue && (!/^[0-9]{1,3}$/u.test(exitValue) || Number(exitValue) > 255)) return;
      const status = exitValue ? Number(exitValue) : undefined;
      const end = running.start && !running.start.marker.isDisposed && !running.outputDiscarded ? savePoint() : undefined;
      lastCompleted = running.start && end ? { ...running, start: running.start, end } : undefined;
      if (lastCompleted) completed.push(lastCompleted);
      else disposeCommand(running, end);
      running = undefined;
      candidate = undefined;
      prune();
      onExit(status);
    }
  }

  function reportDirectory(path: string | undefined) {
    // A compound command can cd before emitting paths. Its start directory is no longer sufficient.
    if (running && running.cwd !== path) running.cwd = undefined;
    if (term.buffer.active.type !== "normal") return;
    candidate = path ? { path, point: cursor() } : undefined;
  }

  function resize(cols: number) {
    if (cols === columns) return;
    columns = cols;
    const buffer = term.buffer.normal;
    let first = buffer.baseY + buffer.cursorY;
    while (first > 0 && buffer.getLine(first)?.isWrapped) first -= 1;
    const invalidate = (anchor: Anchor | undefined) => {
      // xterm leaves the current cursor line to the shell on resize. Its old column offsets cannot be remapped.
      if (anchor?.marker.line === first && anchor.offset !== 0) anchor.invalid = true;
    };
    invalidate(running?.start);
    for (const command of completed) {
      invalidate(command.start);
      invalidate(command.end);
    }
  }

  function navigationTarget(direction: Direction) {
    prune();
    const buffer = term.buffer.active;
    if (buffer.type !== "normal") return;
    const selected = navigation?.viewport === buffer.viewportY
      ? completed.findIndex((command) => command.start.marker.id === navigation?.id) : -1;
    if (selected >= 0) return completed[selected + direction];
    if (buffer.viewportY === buffer.baseY) return direction < 0 ? completed.at(-1) : undefined;
    if (direction > 0) return completed.find((command) => commandMarker(command).line > buffer.viewportY);
    for (let index = completed.length - 1; index >= 0; index -= 1) {
      if (commandMarker(completed[index]).line < buffer.viewportY) return completed[index];
    }
  }

  function commandMarker(command: Completed) {
    return command.prompt && !command.prompt.isDisposed ? command.prompt : command.start.marker;
  }

  function latestRange() {
    prune();
    if (lastCompleted && term.buffer.active.type === "normal") return range(lastCompleted);
  }

  return {
    accept,
    reportDirectory,
    resize,
    changeBuffer: () => {
      // The outer shell sends the exit status after an alternate-screen program restores scrollback.
      if (running) running.outputDiscarded = true;
      prompt?.dispose();
      prompt = undefined;
      candidate = undefined;
      resetNavigation();
    },
    clear() {
      discardInFlight();
      for (const command of completed.splice(0)) disposeCommand(command, command.end);
      lastCompleted = undefined;
      resetNavigation();
    },
    canNavigate: (direction: Direction) => Boolean(navigationTarget(direction)),
    navigate(direction: Direction) {
      const command = navigationTarget(direction);
      if (!command) return;
      const marker = commandMarker(command);
      term.scrollToLine(marker.line);
      highlight?.dispose();
      highlight = term.registerDecoration({ marker, layer: "top" });
      highlight?.onRender((element) => element.classList.add("terminal-command-mark"));
      navigation = { id: command.start.marker.id, viewport: term.buffer.normal.viewportY };
    },
    canCopy: () => Boolean(latestRange()),
    copyLastOutput() {
      const boundaries = latestRange();
      if (!boundaries) return;
      const { start, end } = boundaries;
      const buffer = term.buffer.normal;
      const output: string[] = [];
      for (let row = start.row; row <= end.row; row += 1) {
        const line = buffer.getLine(row);
        if (!line) return;
        if (row !== start.row && !line.isWrapped) output.push("\n");
        const from = row === start.row ? start.column : 0;
        const to = row === end.row ? end.column : terminalWrappedRowWidth(buffer, row, term.cols);
        const trimRight = !(row < end.row && Boolean(buffer.getLine(row + 1)?.isWrapped));
        if (to > from) output.push(line.translateToString(trimRight, from, to));
      }
      return output.join("");
    },
    cwdAt(row: number, column: number, length: number) {
      if (term.buffer.active.type !== "normal") return;
      prune();
      const start = at({ row, column });
      for (let index = completed.length - 1; index >= 0; index -= 1) {
        const command = completed[index];
        const bounds = range(command);
        if (bounds && start >= at(bounds.start) && start + length <= at(bounds.end)) return command.cwd;
      }
    },
    liveCwdAt(row: number, column: number) {
      if (term.buffer.active.type === "alternate") return running?.cwd;
      const start = running?.start && locate(running.start);
      if (start && at({ row, column }) >= at(start)) return running?.cwd;
    },
  };
}
