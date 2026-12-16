import type { IDecoration, IMarker, Terminal } from "@xterm/xterm";
import { terminalWrappedRowWidth } from "./terminal-paths";

export type CopyModeArrow = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown";

export type CopyModeMotion =
  | CopyModeArrow
  | "wordLeft"
  | "wordRight"
  | "lineStart"
  | "lineEnd"
  | "pageUp"
  | "pageDown"
  | "halfPageUp"
  | "halfPageDown"
  | "bufferTop"
  | "bufferBottom";

type Position = { row: number; column: number };
type Point = { marker: IMarker; column: number };

function isWordChar(ch: string): boolean {
  return Boolean(ch) && /[\p{L}\p{N}_]/u.test(ch);
}

export function createTerminalCopyMode(term: Terminal, requireSelection: boolean) {
  const buffer = term.buffer.normal;
  if (term.buffer.active.type !== "normal" || !buffer.length) return;
  const { cols, rows } = term;
  const selection = term.getSelectionPosition();
  if (requireSelection && !selection) return;

  const cursorRow = () => buffer.baseY + buffer.cursorY;
  const flatten = ({ row, column }: Position) => row * cols + column;
  const position = ({ marker, column }: Point) => ({ row: marker.line, column });
  const mark = ({ row, column }: Position): Point => ({ marker: term.registerMarker(row - cursorRow()), column });
  const rowEnd = (row: number) => {
    if (buffer.getLine(row + 1)?.isWrapped) return terminalWrappedRowWidth(buffer, row, cols);
    const line = buffer.getLine(row);
    const cell = buffer.getNullCell();
    for (let index = Math.min(cols, line?.length ?? 0) - 1; index >= 0; index -= 1) {
      const value = line?.getCell(index, cell);
      if (value?.getChars()) return index + value.getWidth();
    }
    return 0;
  };
  const safeColumn = (row: number, requested: number) => {
    const column = Math.min(Math.max(0, requested), rowEnd(row));
    return column > 0 && buffer.getLine(row)?.getCell(column)?.getWidth() === 0 ? column - 1 : column;
  };
  const nextColumn = (row: number, column: number) => column + Math.max(buffer.getLine(row)?.getCell(column)?.getWidth() ?? 1, 1);
  const charAt = (row: number, column: number) => buffer.getLine(row)?.getCell(column)?.getChars() ?? "";

  const row = Math.max(buffer.viewportY, Math.min(buffer.viewportY + term.rows - 1, cursorRow()));
  const initial = { row, column: row === cursorRow() ? safeColumn(row, buffer.cursorX) : 0 };
  let anchor = mark(selection ? { row: selection.start.y, column: selection.start.x } : initial);
  let head = mark(selection ? { row: selection.end.y, column: selection.end.x } : initial);
  let initialSelection = Boolean(selection);
  let visualMode = false;
  let preferredColumn: number | undefined;
  let caret: IDecoration | undefined;

  function isValid() {
    return term.buffer.active.type === "normal" && term.cols === cols && term.rows === rows
      && !anchor.marker.isDisposed && !head.marker.isDisposed;
  }

  function stepLeft(from: Position): Position {
    const { row, column } = from;
    if (column > 0) return { row, column: safeColumn(row, column - 1) };
    if (row === 0) return from;
    const previousEnd = rowEnd(row - 1);
    const previousColumn = buffer.getLine(row)?.isWrapped ? safeColumn(row - 1, Math.max(0, previousEnd - 1)) : previousEnd;
    return { row: row - 1, column: previousColumn };
  }

  function stepRight(from: Position): Position {
    const { row, column } = from;
    if (column < rowEnd(row)) return { row, column: nextColumn(row, column) };
    const next = buffer.getLine(row + 1);
    if (!next) return from;
    return { row: row + 1, column: next.isWrapped && rowEnd(row + 1) > 0 ? nextColumn(row + 1, 0) : 0 };
  }

  function moveWordLeft(from: Position): Position {
    let cur = stepLeft(from);
    if (cur.row === from.row && cur.column === from.column) return from;
    // Skip non-word chars backward
    while (!isWordChar(charAt(cur.row, cur.column))) {
      const prev = stepLeft(cur);
      if (prev.row === cur.row && prev.column === cur.column) return cur;
      cur = prev;
    }
    // Walk to start of the word
    while (cur.column > 0 || cur.row > 0) {
      const prev = stepLeft(cur);
      if (prev.row !== cur.row || !isWordChar(charAt(prev.row, prev.column))) break;
      cur = prev;
    }
    return cur;
  }

  function moveWordRight(from: Position): Position {
    let cur = from;
    const endOfLine = rowEnd(cur.row);
    // If on a word char, advance past current word
    if (cur.column < endOfLine && isWordChar(charAt(cur.row, cur.column))) {
      while (cur.column < rowEnd(cur.row) && isWordChar(charAt(cur.row, cur.column))) {
        const next = stepRight(cur);
        if (next.row !== cur.row || next.column === cur.column) return next;
        cur = next;
      }
    }
    // Skip non-word chars forward to start of next word
    while (true) {
      if (cur.column < rowEnd(cur.row) && isWordChar(charAt(cur.row, cur.column))) return cur;
      const next = stepRight(cur);
      if (next.row === cur.row && next.column === cur.column) return cur;
      cur = next;
      if (cur.row !== from.row && cur.column < rowEnd(cur.row) && isWordChar(charAt(cur.row, cur.column))) {
        return cur;
      }
    }
  }

  function nextPosition(from: Position, key: CopyModeMotion): Position {
    const { row, column } = from;
    if (key === "ArrowUp" || key === "ArrowDown") {
      preferredColumn ??= column;
      const nextRow = row + (key === "ArrowUp" ? -1 : 1);
      return nextRow < 0 || nextRow >= buffer.length ? from : { row: nextRow, column: safeColumn(nextRow, preferredColumn) };
    }
    if (key === "pageUp" || key === "pageDown" || key === "halfPageUp" || key === "halfPageDown") {
      preferredColumn ??= column;
      const delta = key === "pageUp" || key === "pageDown"
        ? Math.max(1, rows - 1)
        : Math.max(1, Math.floor(rows / 2));
      const signed = key === "pageUp" || key === "halfPageUp" ? -delta : delta;
      const nextRow = Math.max(0, Math.min(buffer.length - 1, row + signed));
      return { row: nextRow, column: safeColumn(nextRow, preferredColumn) };
    }
    if (key === "bufferTop") {
      preferredColumn = undefined;
      return { row: 0, column: 0 };
    }
    if (key === "bufferBottom") {
      preferredColumn = undefined;
      const lastRow = Math.max(0, buffer.length - 1);
      return { row: lastRow, column: rowEnd(lastRow) };
    }
    preferredColumn = undefined;
    if (key === "lineStart") return { row, column: 0 };
    if (key === "lineEnd") return { row, column: rowEnd(row) };
    if (key === "wordLeft") return moveWordLeft(from);
    if (key === "wordRight") return moveWordRight(from);
    if (key === "ArrowLeft") return stepLeft(from);
    return stepRight(from);
  }

  function movePoint(point: Point, next: Position) {
    if (point.marker.line === next.row) return { marker: point.marker, column: next.column };
    const replacement = mark(next);
    point.marker.dispose();
    return replacement;
  }

  function showCaret() {
    caret = term.registerDecoration({ marker: head.marker, x: Math.min(head.column, cols - 1), layer: "top" });
    caret?.onRender((element) => element.classList.add("terminal-copy-caret"));
  }

  function selectRange() {
    const [start, end] = [position(anchor), position(head)].sort((a, b) => flatten(a) - flatten(b));
    const length = flatten(end) - flatten(start);
    if (length) term.select(start.column, start.row, length);
    else term.clearSelection();
    return length > 0;
  }

  if (!selection) showCaret();

  return {
    isValid,
    isVisual: () => visualMode,
    toggleVisual() {
      if (!isValid()) return false;
      visualMode = !visualMode;
      if (!visualMode) {
        anchor = movePoint(anchor, position(head));
        caret?.dispose();
        caret = undefined;
        term.clearSelection();
        showCaret();
      }
      return visualMode;
    },
    move(key: CopyModeMotion, extend: boolean) {
      if (!isValid()) return false;
      const shouldExtend = extend || visualMode;
      const backward = key === "ArrowLeft" || key === "ArrowUp" || key === "wordLeft"
        || key === "lineStart" || key === "pageUp" || key === "halfPageUp" || key === "bufferTop";
      if (initialSelection && shouldExtend && backward) [anchor, head] = [head, anchor];
      initialSelection = false;
      const next = nextPosition(position(head), key);
      head = movePoint(head, next);
      if (!shouldExtend) anchor = movePoint(anchor, next);
      caret?.dispose();
      caret = undefined;
      if (!selectRange()) showCaret();
      if (next.row < buffer.viewportY) term.scrollToLine(next.row);
      else if (next.row >= buffer.viewportY + term.rows) term.scrollToLine(next.row - term.rows + 1);
      return true;
    },
    selectedText() {
      if (isValid() && (initialSelection || selectRange())) return term.getSelection();
      return "";
    },
    dispose() {
      caret?.dispose();
      anchor.marker.dispose();
      head.marker.dispose();
    },
  };
}
