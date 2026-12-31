import type { IDecoration, IMarker, Terminal } from "@xterm/xterm";
import { terminalWrappedRowWidth } from "./terminal-paths";

type Point = { row: number; column: number };
type Anchor = { marker: IMarker; offset: number; invalid?: boolean };
type Segment = { start: Anchor; cwd?: string };
type Running = {
  id: string;
  seq: number;
  prompt?: IMarker;
  start?: Anchor;
  segments: Segment[];
  startCwd?: string;
  alternateCwd?: string;
  commandText?: string;
  aid?: string;
  startedAt: number;
  outputDiscarded?: boolean;
};
type Completed = Running & {
  start?: Anchor;
  end?: Anchor;
  exitCode?: number;
  finishedAt: number;
  evicted?: boolean;
};
type Direction = -1 | 1;

export interface TerminalCommandSummary {
  id: string;
  seq: number;
  commandText?: string;
  cwd?: string;
  exitCode?: number;
  startedAt: number;
  finishedAt: number;
  hasLiveOutput: boolean;
  canJump?: boolean;
  evicted?: boolean;
  outputDiscarded?: boolean;
}

export type TerminalCommandOutputResult =
  | { ok: true; text: string; summary: TerminalCommandSummary; omittedLines?: number }
  | { ok: false; reason: "evicted" | "discarded" | "not_found"; summary?: TerminalCommandSummary };

export interface TerminalCommandOutputOptions {
  /** When set, reads only bounded head + tail windows directly from xterm scrollback in O(maxChars). */
  maxChars?: number;
}

const maxCommands = 128;
const maxFailureMarks = 12;
const maxWrappedRows = 128;
const maxOscPayloadLen = 640;
const pemExtensionBudget = 16_384;
const pemBase64LineRe = /^[A-Za-z0-9+/=]{32,76}$/;

function sanitizeSingleLine(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? " " : raw[i];
  }
  return out.trim();
}

function decodePercentUtf8(encoded: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i += 1) {
    if (encoded[i] === "%" && i + 2 < encoded.length) {
      const hex = encoded.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    const code = encoded.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else {
      for (const byte of new TextEncoder().encode(encoded[i])) bytes.push(byte);
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
}

function decodeCommandParam(encoded: string): string | undefined {
  if (!encoded) return undefined;
  try {
    const decoded = sanitizeSingleLine(decodeURIComponent(encoded));
    return decoded ? decoded.slice(0, 200) : undefined;
  } catch {
    const fallback = sanitizeSingleLine(decodePercentUtf8(encoded));
    return fallback ? fallback.slice(0, 200) : undefined;
  }
}

export function createTerminalCommandHistory(
  term: Terminal,
  onExit: (code: number | undefined) => void,
  onHistoryChange?: () => void,
) {
  let prompt: IMarker | undefined;
  let running: Running | undefined;
  let candidate: { path: string; point: Point } | undefined;
  const completed: Completed[] = [];
  const failureMarks = new Set<IDecoration>();
  let firstLiveIndex = 0;
  let lastCompleted: Completed | undefined;
  let selection: { id: string; viewportY: number } | undefined;
  let highlight: IDecoration | undefined;
  let columns = term.cols;
  // Only scrollback rows are immutable. Store offsets relative to the live marker
  // so trimming earlier rows moves the result without invalidating every anchor.
  let frozenPoints = new WeakMap<Anchor, Point>();
  // A pane survives a reconnect, its xterm and command counter do not.
  const historyId = crypto.randomUUID();
  let nextSeq = 0;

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

  function locate(anchor: Anchor): Point | undefined {
    const { marker } = anchor;
    if (marker.isDisposed || anchor.invalid) return;
    let offset = anchor.offset;
    if (offset < term.cols - 1) return { row: marker.line, column: offset };
    const cached = frozenPoints.get(anchor);
    if (cached) return { row: marker.line + cached.row, column: cached.column };
    const buffer = term.buffer.normal;
    for (let row = marker.line; row < marker.line + maxWrappedRows; row += 1) {
      if (!buffer.getLine(row)) return;
      const width = terminalWrappedRowWidth(buffer, row, term.cols);
      if (offset < width || !buffer.getLine(row + 1)?.isWrapped) {
        if (offset > width) return;
        // The following row also contributes to the width of a wide-glyph wrap.
        if (row + 1 < buffer.baseY) frozenPoints.set(anchor, { row: row - marker.line, column: offset });
        return { row, column: offset };
      }
      offset -= width;
    }
  }

  const at = (point: Point) => point.row * term.cols + point.column;

  function range(command: Completed) {
    if (!command.start || !command.end) return;
    const start = locate(command.start);
    const end = locate(command.end);
    if (start && end && at(start) < at(end)) return { start, end };
  }

  function disposeMarkers(command: Running, end?: Anchor) {
    command.prompt?.dispose();
    command.start?.marker.dispose();
    for (const segment of command.segments) {
      if (segment.start !== command.start) segment.start.marker.dispose();
    }
    end?.marker.dispose();
  }

  function prune() {
    for (let index = firstLiveIndex; index < completed.length; index += 1) {
      const command = completed[index];
      if (!command.evicted && (!command.start || !command.end || command.start.marker.isDisposed || command.end.marker.isDisposed)) {
        disposeMarkers(command, command.end);
        command.start = undefined;
        command.end = undefined;
        command.prompt = undefined;
        command.segments = [];
        command.evicted = true;
        if (selection?.id === command.id) resetNavigation();
      }
    }
    while (firstLiveIndex < completed.length && completed[firstLiveIndex].evicted) {
      firstLiveIndex += 1;
    }
    while (completed.length > maxCommands) {
      const removed = completed.shift()!;
      if (firstLiveIndex > 0) firstLiveIndex -= 1;
      disposeMarkers(removed, removed.end);
      if (selection?.id === removed.id) resetNavigation();
      if (lastCompleted?.id === removed.id) lastCompleted = undefined;
    }
  }

  function discardInFlight() {
    prompt?.dispose();
    if (running) disposeMarkers(running);
    prompt = undefined;
    running = undefined;
    candidate = undefined;
  }

  function resetNavigation() {
    highlight?.dispose();
    highlight = undefined;
    selection = undefined;
  }

  // xterm automatically removes this decoration when its prompt marker leaves
  // scrollback or is disposed by prune/clear. Keep navigation independent.
  function markFailedPrompt(marker: IMarker) {
    const mark = term.registerDecoration({ marker, layer: "bottom" });
    if (!mark) return;
    if (failureMarks.size >= maxFailureMarks) failureMarks.values().next().value?.dispose();
    failureMarks.add(mark);
    mark.onDispose(() => failureMarks.delete(mark));
    const paint = mark.onRender(element => {
      element.classList.add("terminal-command-failure");
      element.setAttribute("aria-hidden", "true");
      paint.dispose();
    });
  }

  function extractRowSlice(
    buffer: Terminal["buffer"]["normal"],
    line: NonNullable<ReturnType<Terminal["buffer"]["normal"]["getLine"]>>,
    nextLine: ReturnType<Terminal["buffer"]["normal"]["getLine"]>,
    row: number,
    start: Point,
    end: Point,
  ): string {
    const from = row === start.row ? start.column : 0;
    let to: number;
    let trimRight: boolean;
    if (row === end.row) {
      to = end.column;
      trimRight = true;
    } else if (nextLine?.isWrapped) {
      trimRight = false;
      to = nextLine.getCell(0)?.getWidth() === 2 && !line.getCell(term.cols - 1)?.getChars()
        ? term.cols - 1
        : term.cols;
    } else {
      trimRight = true;
      to = term.cols;
    }
    return to > from ? line.translateToString(trimRight, from, to) : "";
  }

  function extractTextBetween(start: Point, end: Point): string | undefined {
    const buffer = term.buffer.normal;
    const output: string[] = [];
    let line = buffer.getLine(start.row);
    let nextLine = start.row < end.row ? buffer.getLine(start.row + 1) : undefined;
    for (let row = start.row; row <= end.row; row += 1) {
      if (!line) return;
      if (row !== start.row && !line.isWrapped) output.push("\n");
      const chunk = extractRowSlice(buffer, line, nextLine, row, start, end);
      if (chunk) output.push(chunk);
      line = nextLine;
      nextLine = row + 1 < end.row ? buffer.getLine(row + 2) : undefined;
    }
    return output.join("");
  }

  /**
   * Extracts a bounded head + tail excerpt directly from xterm scrollback in O(maxChars) time,
   * skipping middle rows without allocating strings or scanning them. Finishes complete logical
   * lines and extends into the middle only when a PEM private key boundary is detected.
   */
  function extractBoundedTextBetween(
    start: Point,
    end: Point,
    maxChars: number,
  ): { text: string; omittedLines?: number } | undefined {
    const buffer = term.buffer.normal;
    if (!Number.isFinite(maxChars) || maxChars <= 0) return { text: "", omittedLines: end.row - start.row + 1 };
    const headBudget = Math.min(1400, Math.floor(maxChars * 0.22));
    const tailBudget = Math.max(0, maxChars - headBudget - 80);
    // A single logical line can span the entire scrollback. Include only complete
    // lines at a cut, never a suffix split away from its credential label.
    let completeHead = 0;
    let completeHeadRow = start.row - 1;

    const headParts: string[] = [];
    let headChars = 0;
    let headEndRow = start.row - 1;
    let headLimit = headBudget;
    let headExtendedForPem = false;
    let line = buffer.getLine(start.row);
    let nextLine = start.row < end.row ? buffer.getLine(start.row + 1) : undefined;
    for (let row = start.row; row <= end.row; row += 1) {
      if (!line) return;
      if (row !== start.row && !line.isWrapped) {
        headParts.push("\n");
        headChars += 1;
      }
      const chunk = extractRowSlice(buffer, line, nextLine, row, start, end);
      if (chunk) {
        headParts.push(chunk);
        headChars += chunk.length;
        if (!headExtendedForPem && chunk.includes("PRIVATE KEY")) {
          headExtendedForPem = true;
          headLimit = Math.max(headLimit, headChars + pemExtensionBudget);
        }
      }
      headEndRow = row;
      const endsLogicalLine = row === end.row || !nextLine?.isWrapped;
      line = nextLine;
      nextLine = row + 1 < end.row ? buffer.getLine(row + 2) : undefined;
      // Keep short outputs intact even when the first line alone exceeds the
      // preferred head window. Stop once it no longer fits the entire budget.
      if (headChars > (completeHead || headExtendedForPem ? headLimit : maxChars)
        || row - start.row >= maxChars) {
        headParts.length = completeHead;
        headEndRow = completeHeadRow;
        break;
      }
      if (endsLogicalLine) {
        completeHead = headParts.length;
        completeHeadRow = row;
        if (headChars >= headLimit) break;
      }
    }

    const head = headParts.join("");
    if (headEndRow >= end.row) return { text: head };

    const tailRows: { text: string; isWrapped: boolean }[] = [];
    let tailChars = 0;
    let tailStartRow = end.row + 1;
    let tailLimit = Math.min(tailBudget, Math.max(0, maxChars - head.length - 80));
    let tailExtendedForPem = false;
    let completeTail = 0;
    let completeTailRow = end.row + 1;
    let curLine = buffer.getLine(end.row);
    let afterLine: ReturnType<Terminal["buffer"]["normal"]["getLine"]> = undefined;
    for (let row = end.row; row > headEndRow; row -= 1) {
      if (!curLine) return;
      const chunk = extractRowSlice(buffer, curLine, afterLine, row, start, end);
      tailRows.push({ text: chunk, isWrapped: curLine.isWrapped });
      tailChars += chunk.length + (curLine.isWrapped || row === start.row ? 0 : 1);
      tailStartRow = row;
      const startsLogicalLine = !curLine.isWrapped;
      if (tailChars > tailLimit || end.row - row >= tailLimit) {
        if (!tailExtendedForPem && (pemBase64LineRe.test(chunk.trim()) || chunk.includes("PRIVATE KEY"))) {
          tailExtendedForPem = true;
          tailLimit += pemExtensionBudget;
        } else if (tailChars + head.length > maxChars || end.row - row > maxChars) {
          tailRows.length = completeTail;
          tailStartRow = completeTailRow;
          break;
        }
      }
      // The marker reserve is needed only when something is actually omitted.
      // Probe through it, but retain the last complete tail that leaves room.
      if (tailChars <= tailLimit && (startsLogicalLine || row === start.row)) {
        completeTail = tailRows.length;
        completeTailRow = row;
      }
      afterLine = curLine;
      curLine = row - 1 > headEndRow ? buffer.getLine(row - 1) : undefined;
    }

    tailRows.reverse();
    const tailParts: string[] = [];
    for (let i = 0; i < tailRows.length; i += 1) {
      const entry = tailRows[i];
      if (i > 0 && !entry.isWrapped) tailParts.push("\n");
      if (entry.text) tailParts.push(entry.text);
    }

    const omittedRows = tailStartRow - headEndRow - 1;
    if (omittedRows <= 0) {
      const joinSep = headEndRow >= start.row && tailRows.length > 0 && !tailRows[0].isWrapped ? "\n" : "";
      return { text: head + joinSep + tailParts.join("") };
    }
    const marker = `… [${omittedRows.toLocaleString()} lines omitted] …`;
    if (!headExtendedForPem && !tailExtendedForPem && head.length + 1 + marker.length > maxChars) {
      // Even the first complete line and marker cannot fit together.
      const rows = end.row - start.row + 1;
      return { text: `… [${rows.toLocaleString()} lines omitted] …`.slice(0, maxChars), omittedLines: rows };
    }
    return {
      text: [head, marker.slice(0, maxChars), tailParts.join("")].filter(Boolean).join("\n"),
      omittedLines: omittedRows,
    };
  }

  function fallbackCommandText(promptMarker: IMarker | undefined, startAnchor: Anchor | undefined): string | undefined {
    if (!promptMarker || promptMarker.isDisposed || !startAnchor) return undefined;
    const startPoint = locate(startAnchor);
    if (!startPoint || startPoint.row < promptMarker.line) return undefined;
    const line = term.buffer.normal.getLine(promptMarker.line)?.translateToString(true).trim();
    if (!line) return undefined;
    const promptSplit = line.match(/(?:[$%#>❯➜])\s+(.+)$/u);
    const extracted = (promptSplit?.[1] ?? line).trim();
    return extracted ? extracted.slice(0, 140) : undefined;
  }

  function summarize(command: Completed, live?: boolean): TerminalCommandSummary {
    const isNormal = term.buffer.active.type === "normal";
    const canJump = Boolean(isNormal && !command.evicted && commandMarker(command));
    const hasLiveOutput = live ?? Boolean(isNormal && !command.evicted && !command.outputDiscarded && range(command));
    return {
      id: command.id,
      seq: command.seq,
      commandText: command.commandText,
      // Later OSC 7 reports locate output segments, never the command's origin.
      cwd: command.startCwd,
      exitCode: command.exitCode,
      startedAt: command.startedAt,
      finishedAt: command.finishedAt,
      hasLiveOutput,
      canJump,
      evicted: command.evicted,
      outputDiscarded: command.outputDiscarded,
    };
  }

  function accept(payload: string): "primaryPrompt" | undefined {
    if (term.buffer.active.type !== "normal" || payload.length > maxOscPayloadLen) return;
    const [event, ...args] = payload.split(";");
    const aid = args.find((arg) => arg.startsWith("aid="))?.slice(4);
    if (event === "A") {
      if (args.includes("k=s")) return;
      discardInFlight();
      prompt = term.registerMarker();
      return "primaryPrompt";
    } else if (event === "C" && !running) {
      const start = savePoint();
      const point = cursor();
      const cwd = candidate?.point.row === point.row && candidate.point.column === point.column ? candidate.path : undefined;
      candidate = undefined;
      resetNavigation();
      const rawCmd = args.find((arg) => arg.startsWith("cmd="))?.slice(4);
      const commandText = (rawCmd ? decodeCommandParam(rawCmd) : undefined) ?? fallbackCommandText(prompt, start);
      const segments: Segment[] = start ? [{ start, cwd }] : [];
      nextSeq += 1;
      running = {
        id: `${historyId}:c${nextSeq}`,
        seq: nextSeq,
        prompt,
        start,
        segments,
        startCwd: cwd,
        alternateCwd: cwd,
        commandText,
        aid,
        startedAt: Date.now(),
      };
      prompt = undefined;
    } else if (event === "D" && running && (!aid || !running.aid || running.aid === aid)) {
      const value = args[0];
      const exitValue = value && !value.includes("=") ? value : undefined;
      if (exitValue && (!/^[0-9]{1,3}$/u.test(exitValue) || Number(exitValue) > 255)) return;
      const status = exitValue ? Number(exitValue) : undefined;
      const end = running.start && !running.start.marker.isDisposed && !running.outputDiscarded ? savePoint() : undefined;
      const finishedAt = Date.now();
      if (running.start && end) {
        const trailing = running.segments.length >= 2 ? running.segments.at(-1) : undefined;
        const endPoint = trailing && locate(end);
        const trailingPoint = trailing && locate(trailing.start);
        if (endPoint && trailingPoint && at(trailingPoint) === at(endPoint)) {
          // A directory change reported at the exact command end with zero output after it
          // signals an unhooked `cd -q`; mark the preceding segment ambiguous while keeping earlier hooked segments.
          running.segments[running.segments.length - 2].cwd = undefined;
        }
        lastCompleted = { ...running, start: running.start, end, exitCode: status, finishedAt };
        completed.push(lastCompleted);
        if (status && running.prompt && !running.prompt.isDisposed) markFailedPrompt(running.prompt);
      } else {
        // Keep metadata record even when alternate screen discarded output so failure remains visible.
        const record: Completed = {
          ...running,
          start: undefined,
          end: undefined,
          prompt: undefined,
          segments: [],
          exitCode: status,
          finishedAt,
          evicted: !running.outputDiscarded,
        };
        disposeMarkers(running, end);
        completed.push(record);
        lastCompleted = undefined;
      }
      running = undefined;
      candidate = undefined;
      prune();
      onExit(status);
      onHistoryChange?.();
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
    // A height increase alone can move formerly frozen rows back onto the screen.
    frozenPoints = new WeakMap();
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

  function navigableCommands(): Completed[] {
    prune();
    return completed.filter((command) => !command.evicted && Boolean(commandMarker(command)));
  }

  function activeSelectedId(): string | undefined {
    if (!selection || term.buffer.active.type !== "normal") return undefined;
    return selection.viewportY === term.buffer.normal.viewportY ? selection.id : undefined;
  }

  function navigationTarget(direction: Direction) {
    const buffer = term.buffer.active;
    if (buffer.type !== "normal") return;
    const list = navigableCommands();
    if (list.length === 0) return;
    const currentSelectedId = activeSelectedId();
    const selected = currentSelectedId ? list.findIndex((command) => command.id === currentSelectedId) : -1;
    if (selected >= 0) return list[selected + direction];
    if (buffer.viewportY === buffer.baseY) return direction < 0 ? list.at(-1) : undefined;
    if (direction > 0) {
      return list.find((command) => {
        const marker = commandMarker(command);
        return marker ? marker.line > buffer.viewportY : false;
      });
    }
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const marker = commandMarker(list[index]);
      if (marker && marker.line < buffer.viewportY) return list[index];
    }
  }

  function commandMarker(command: Completed): IMarker | undefined {
    if (command.prompt && !command.prompt.isDisposed) return command.prompt;
    if (command.start && !command.start.marker.isDisposed) return command.start.marker;
    return undefined;
  }

  function focusCommand(command: Completed): boolean {
    if (term.buffer.active.type !== "normal") return false;
    const marker = commandMarker(command);
    if (!marker) return false;
    term.scrollToLine(marker.line);
    highlight?.dispose();
    highlight = term.registerDecoration({ marker, layer: "top" });
    highlight?.onRender((element) => element.classList.add("terminal-command-mark"));
    selection = { id: command.id, viewportY: term.buffer.normal.viewportY };
    onHistoryChange?.();
    return true;
  }

  function latestRange() {
    prune();
    if (lastCompleted && term.buffer.active.type === "normal") return range(lastCompleted);
  }

  function readCommandOutput(id: string, options?: TerminalCommandOutputOptions): TerminalCommandOutputResult {
    prune();
    const command = completed.find((entry) => entry.id === id);
    if (!command) return { ok: false, reason: "not_found" };
    const boundaries = !command.evicted && !command.outputDiscarded && term.buffer.active.type === "normal"
      ? range(command) : undefined;
    const summary = summarize(command, Boolean(boundaries));
    if (command.outputDiscarded) return { ok: false, reason: "discarded", summary };
    if (!boundaries) return { ok: false, reason: "evicted", summary };
    if (options?.maxChars !== undefined) {
      const bounded = extractBoundedTextBetween(boundaries.start, boundaries.end, Math.max(0, options.maxChars));
      if (!bounded) return { ok: false, reason: "evicted", summary };
      return { ok: true, text: bounded.text, summary, omittedLines: bounded.omittedLines };
    }
    const text = extractTextBetween(boundaries.start, boundaries.end);
    if (text === undefined) return { ok: false, reason: "evicted", summary };
    return { ok: true, text, summary };
  }

  function commandAtRow(row: number): TerminalCommandSummary | undefined {
    if (term.buffer.active.type !== "normal") return;
    prune();
    for (let index = completed.length - 1; index >= 0; index -= 1) {
      const command = completed[index];
      const marker = commandMarker(command);
      if (!marker || marker.line > row) continue;
      const bounds = range(command);
      if (!bounds) continue;
      const promptRow = command.prompt && !command.prompt.isDisposed ? command.prompt.line : bounds.start.row;
      const lastRow = bounds.end.column === 0 ? Math.max(promptRow, bounds.end.row - 1) : bounds.end.row;
      if (row >= promptRow && row <= lastRow) {
        return summarize(command, true);
      }
    }
  }

  function outputSpan(row: number, column: number, length: number) {
    if (term.buffer.active.type !== "normal" || length < 0) return;
    prune();
    const start = at({ row, column });
    const end = start + length;
    for (let index = completed.length - 1; index >= 0; index -= 1) {
      const command = completed[index];
      if (!command.start || command.start.marker.line > row) continue;
      const bounds = range(command);
      if (!bounds || start < at(bounds.start) || end > at(bounds.end)) continue;
      let to: Point | undefined = bounds.end;
      for (let i = command.segments.length - 1; i >= 0; i -= 1) {
        const segment = command.segments[i];
        const from = segment.start === command.start ? bounds.start : locate(segment.start);
        if (from && to && at(from) < at(to) && start >= at(from) && end <= at(to)) {
          return { command, cwd: segment.cwd };
        }
        to = from;
      }
      // A span across a directory change belongs to the command, but not to one directory.
      return { command, cwd: undefined };
    }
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
      if (completed.length > 0) onHistoryChange?.();
    },
    clear(options?: { silent?: boolean }) {
      discardInFlight();
      for (const command of completed.splice(0)) disposeMarkers(command, command.end);
      firstLiveIndex = 0;
      lastCompleted = undefined;
      resetNavigation();
      if (!options?.silent) onHistoryChange?.();
    },
    canNavigate: (direction: Direction) => Boolean(navigationTarget(direction)),
    navigate(direction: Direction) {
      const command = navigationTarget(direction);
      if (!command) return;
      focusCommand(command);
    },
    selectCommand(id: string): boolean {
      if (term.buffer.active.type !== "normal") return false;
      prune();
      const command = completed.find((entry) => entry.id === id);
      if (!command) return false;
      return focusCommand(command);
    },
    selectedCommand(): TerminalCommandSummary | undefined {
      prune();
      const currentSelectedId = activeSelectedId();
      if (!currentSelectedId) return undefined;
      const found = completed.find((entry) => entry.id === currentSelectedId);
      return found ? summarize(found) : undefined;
    },
    latestCommand(): TerminalCommandSummary | undefined {
      prune();
      const latest = completed.at(-1);
      return latest ? summarize(latest) : undefined;
    },
    latestFailedCommand(): TerminalCommandSummary | undefined {
      prune();
      for (let index = completed.length - 1; index >= 0; index -= 1) {
        const command = completed[index];
        if (command.exitCode === undefined || command.exitCode === 0) continue;
        const summary = summarize(command);
        if (summary.hasLiveOutput) return summary;
      }
    },
    listCommands(): TerminalCommandSummary[] {
      prune();
      return completed.map(command => summarize(command));
    },
    commandAtRow,
    commandForSelection() {
      const selection = term.getSelectionPosition?.();
      if (!selection) return;
      const { start, end } = selection;
      const length = (end.y - start.y) * term.cols + end.x - start.x;
      if (length <= 0) return;
      const span = outputSpan(start.y, start.x, length);
      if (span) return { ...summarize(span.command, true), cwd: span.cwd };
    },
    readCommandOutput,
    canCopy: () => Boolean(latestRange()),
    copyLastOutput() {
      const boundaries = latestRange();
      if (!boundaries) return;
      return extractTextBetween(boundaries.start, boundaries.end);
    },
    isAtPrompt: () => Boolean(prompt && !prompt.isDisposed && !running && term.buffer.active.type === "normal"),
    isCommandRunning: () => Boolean(running),
    cwdAt(row: number, column: number, length: number) {
      return outputSpan(row, column, length)?.cwd;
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
