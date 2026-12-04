import type { Terminal } from "@xterm/xterm";

export interface TerminalPath {
  path: string;
  absolute: boolean;
  line?: number;
  column?: number;
}

const absolutePath = /^(?:\/(?!\/)|[a-z]:[\\/]|\\\\)/iu;
const filePosition = /:([1-9][0-9]*)(?::([1-9][0-9]*))?:?$/u;
// Keep URLs whole for xterm. A shell word can mix quoted, escaped and plain fragments.
const pathToken = /(?:[a-z][a-z\d+.-]*:\/\/|mailto:)\S+|(?:[a-z]:[\\/]|\\\\)(?:\([^()\s]*\)|[^\s"'()[\]{}<>,;])*|(?:"(?:\\.|[^"\\])*"|'[^']*'|\\[ \t"'()[\]{},;<>]|[^\s"'()[\]{},;<>])+/giu;
const shellFragment = /"((?:\\.|[^"\\])*)"|'([^']*)'|\\([ \t"'()[\]{},;<>])/gu;
const maxLogicalLineCells = 4096;

export function isTerminalMarkdownPath(path: string) {
  return /\.md$/iu.test(path);
}

function parsePath(token: string): TerminalPath | undefined {
  if (/^(?:[a-z][a-z\d+.-]*:\/\/|mailto:)/iu.test(token)) return;
  const suffix = filePosition.exec(token);
  const rawPath = suffix ? token.slice(0, suffix.index) : token;
  const windowsPath = /^["']?(?:[a-z]:[\\/]|\\\\)/iu.test(rawPath);
  const path = rawPath.replace(shellFragment, (fragment, doubleQuoted?: string, singleQuoted?: string, escaped?: string) => {
    if (doubleQuoted !== undefined) return windowsPath ? doubleQuoted : doubleQuoted.replace(/\\(["\\])/gu, "$1");
    return singleQuoted ?? (windowsPath ? fragment : escaped ?? fragment);
  });
  const absolute = absolutePath.test(path);
  if (!absolute && !/^[^/:\\]+[\\/].+/u.test(path)
    && !isTerminalMarkdownPath(path)
    && !(suffix && /^[^\s:/\\]+\.[\p{L}\p{N}_-]+$/u.test(path))) return;
  if (path === "/") return;
  const line = suffix ? Number(suffix[1]) : undefined;
  const column = suffix?.[2] ? Number(suffix[2]) : undefined;
  if ((line !== undefined && !Number.isSafeInteger(line)) || (column !== undefined && !Number.isSafeInteger(column))) return;
  return { path, absolute, line, column };
}

export function terminalPathAtText(text: string, offset: number) {
  for (const match of text.matchAll(pathToken)) {
    const start = match.index;
    if (start > offset) return;
    let raw = match[0];
    let end = start + raw.length;
    if (!/^(?:[a-z]:$|[a-z][a-z\d+.-]*:\/\/|mailto:)/iu.test(raw)) {
      const cleaned = raw.replace(/:$/u, "").replace(/(\.md["']?(?::\d+(?::\d+)?)?)[.，。；：！？、》】]+$/iu, "$1");
      end -= raw.length - cleaned.length;
      raw = cleaned;
    }
    if (offset < end) {
      const path = parsePath(raw);
      if (path) return { ...path, start, end };
      return;
    }
  }
}

export function terminalWrappedRowWidth(buffer: Terminal["buffer"]["active"], row: number, cols: number) {
  const next = buffer.getLine(row + 1);
  if (next?.isWrapped && next.getCell(0)?.getWidth() === 2 && !buffer.getLine(row)?.getCell(cols - 1)?.getChars()) {
    // A wide glyph can leave an unused last cell before continuing on the next row.
    return cols - 1;
  }
  return cols;
}

export function terminalPathAtPoint(
  term: Terminal,
  screen: HTMLElement,
  point: { clientX: number; clientY: number },
  allowTui = false,
) {
  const buffer = term.buffer.active;
  if (!allowTui && (buffer.type !== "normal" || term.modes.mouseTrackingMode !== "none")) return;
  const bounds = screen.getBoundingClientRect();
  if (!bounds.width || !bounds.height || point.clientX < bounds.left || point.clientX >= bounds.right
    || point.clientY < bounds.top || point.clientY >= bounds.bottom) return;

  const { cols, rows } = term;
  const hitColumn = Math.min(cols - 1, Math.max(0, Math.floor((point.clientX - bounds.left) * cols / bounds.width)));
  const hitRow = buffer.viewportY + Math.min(rows - 1, Math.max(0, Math.floor((point.clientY - bounds.top) * rows / bounds.height)));
  let firstRow = hitRow;
  let lastRow = hitRow;
  if (cols > maxLogicalLineCells) return;
  while (firstRow > 0 && buffer.getLine(firstRow)?.isWrapped) {
    firstRow -= 1;
    if ((lastRow - firstRow + 1) * cols > maxLogicalLineCells) return;
  }
  while (buffer.getLine(lastRow + 1)?.isWrapped) {
    lastRow += 1;
    if ((lastRow - firstRow + 1) * cols > maxLogicalLineCells) return;
  }

  let text = "";
  let hit = -1;
  const starts: number[] = [];
  const ends: number[] = [];
  const cell = buffer.getNullCell();
  for (let row = firstRow; row <= lastRow; row += 1) {
    const line = buffer.getLine(row);
    if (!line) return;
    const widthLimit = Math.min(line.length, terminalWrappedRowWidth(buffer, row, cols));
    for (let column = 0; column < widthLimit;) {
      const current = line.getCell(column, cell);
      const width = current?.getWidth() ?? 1;
      const chars = current?.getChars();
      if (width > 0) {
        if (row === hitRow && hitColumn >= column && hitColumn < column + width) hit = text.length;
        const content = chars || " ";
        if (text.length + content.length > maxLogicalLineCells * 2) return;
        text += content;
        const start = row * cols + column;
        for (let index = 0; index < content.length; index += 1) {
          starts.push(start);
          ends.push(start + width);
        }
      }
      column += Math.max(1, width);
    }
  }

  const match = terminalPathAtText(text, hit);
  if (!match) return;
  const { start, end, ...path } = match;
  const first = starts[start];
  return { path, row: Math.floor(first / cols), column: first % cols, length: ends[end - 1] - first };
}
