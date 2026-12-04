import type { IDecoration, IMarker, Terminal } from "@xterm/xterm";
import { terminalWrappedRowWidth } from "./terminal-paths";

type Point = { row: number; column: number };
type Anchor = { marker: IMarker; offset: number; invalid?: boolean };
type Segment = { start: Anchor; cwd?: string };
type Running = {
  prompt?: IMarker;
  start?: Anchor;
  segments: Segment[];
  alternateCwd?: string;
  aid?: string;
  outputDiscarded?: boolean;
};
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
    for (const segment of command.segments) {
      if (segment.start !== command.start) segment.start.marker.dispose();
    }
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
      const segments: Segment[] = start ? [{ start, cwd }] : [];
      running = { prompt, start, segments, alternateCwd: cwd, aid };
      prompt = undefined;
    } else if (event === "D" && running && (!aid || !running.aid || running.aid === aid)) {
      const value = args[0];
      const exitValue = value && !value.includes("=") ? value : undefined;
      if (exitValue && (!/^[0-9]{1,3}$/u.test(exitValue) || Number(exitValue) > 255)) return;
      const status = exitValue ? Number(exitValue) : undefined;
      const end = running.start && !running.start.marker.isDisposed && !running.outputDiscarded ? savePoint() : undefined;
      if (running.start && end) {
        const endPoint = locate(end);
        const trailing = running.segments.at(-1);
        const trailingPoint = trailing ? locate(trailing.start) : undefined;
        if (running.segments.length >= 2 && endPoint && trailingPoint && at(trailingPoint) === at(endPoint)) {
          // A directory change reported at the exact command end with zero output after it
          // signals an unhooked `cd -q`; mark the preceding segment ambiguous while keeping earlier hooked segments.
          running.segments[running.segments.length - 2].cwd = undefined;
        }
        lastCompleted = { ...running, start: running.start, end };
        completed.push(lastCompleted);
      } else {
        lastCompleted = undefined;
        disposeCommand(running, end);
      }
      running = undefined;
      candidate = undefined;
      prune();
      onExit(status);
    }
  }

  function reportDirectory(path: string | undefined) {
    if (term.buffer.active.type === "alternate") {
      if (running) running.alternateCwd = path;
      return;
    }
    if (term.buffer.active.type !== "normal") return;
    if (running) {
      running.alternateCwd = path;
      const latest = running.segments.at(-1);
      if (!latest || latest.cwd !== path) {
        const start = savePoint();
        if (start) {
          const prevPoint = latest && locate(latest.start);
          const currPoint = locate(start);
          if (latest && prevPoint && currPoint && at(prevPoint) === at(currPoint)) {
            latest.cwd = path;
            start.marker.dispose();
          } else {
            running.segments.push({ start, cwd: path });
          }
        } else if (latest) {
          latest.cwd = undefined;
        }
      }
    }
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
    if (running) {
      for (const segment of running.segments) invalidate(segment.start);
    }
    for (const command of completed) {
      invalidate(command.start);
      invalidate(command.end);
      for (const segment of command.segments) invalidate(segment.start);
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
    isAtPrompt: () => Boolean(prompt && !prompt.isDisposed && !running && term.buffer.active.type === "normal"),
    cwdAt(row: number, column: number, length: number) {
      if (term.buffer.active.type !== "normal") return;
      prune();
      const start = at({ row, column });
      const end = start + length;
      for (let index = completed.length - 1; index >= 0; index -= 1) {
        const command = completed[index];
        const bounds = range(command);
        if (!bounds || start < at(bounds.start) || end > at(bounds.end)) continue;
        for (let segIndex = command.segments.length - 1; segIndex >= 0; segIndex -= 1) {
          const from = locate(command.segments[segIndex].start);
          const to = segIndex + 1 < command.segments.length
            ? locate(command.segments[segIndex + 1].start)
            : bounds.end;
          if (!from || !to) continue;
          if (at(from) < at(to) && start >= at(from) && end <= at(to)) {
            return command.segments[segIndex].cwd;
          }
        }
        return;
      }
    },
    liveCwdAt(row: number, column: number, length = 0) {
      if (term.buffer.active.type === "alternate") return running?.alternateCwd;
      if (term.buffer.active.type !== "normal" || !running) return;
      const start = at({ row, column });
      const end = start + length;
      for (let segIndex = running.segments.length - 1; segIndex >= 0; segIndex -= 1) {
        const from = locate(running.segments[segIndex].start);
        if (!from) continue;
        if (segIndex + 1 < running.segments.length) {
          const next = locate(running.segments[segIndex + 1].start);
          if (!next) continue;
          const within = length > 0 ? end <= at(next) : start < at(next);
          if (start >= at(from) && within) return running.segments[segIndex].cwd;
        } else if (start >= at(from)) {
          return running.segments[segIndex].cwd;
        }
      }
    },
  };
}
