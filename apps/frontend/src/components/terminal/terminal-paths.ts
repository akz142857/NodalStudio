import type { Terminal } from "@xterm/xterm";

export interface TerminalPath {
  path: string;
  absolute: boolean;
  line?: number;
  column?: number;
}

export type TerminalReference = { kind: "path"; path: TerminalPath } | { kind: "url"; url: string };

const absolutePath = /^(?:\/(?!\/)|[a-z]:[\\/]|\\\\)/iu;
const filePosition = /:([1-9][0-9]*)(?::([1-9][0-9]*))?:?$/u;
// Keep URLs whole. A shell word can mix quoted, escaped and plain fragments.
const pathToken = /(?:[a-z][a-z\d+.-]*:\/\/|mailto:)\S+|(?:[a-z]:[\\/]|\\\\)(?:\([^()\s]*\)|[^\s"'()[\]{}<>,;])*|(?:"(?:\\.|[^"\\])*"|'[^']*'|\\[ \t"'()[\]{},;<>]|[^\s"'()[\]{},;<>])+/giu;
const shellFragment = /"((?:\\.|[^"\\])*)"|'([^']*)'|\\([ \t"'()[\]{},;<>])/gu;
const maxLogicalLineCells = 4096;

function parsePath(token: string, includeBare: boolean): TerminalPath | undefined {
  if (/^(?:[a-z][a-z\d+.-]*:\/\/|mailto:)/iu.test(token)) return;
  const suffix = filePosition.exec(token);
  const rawPath = suffix ? token.slice(0, suffix.index) : token;
  const windowsPath = /^["']?(?:[a-z]:[\\/]|\\\\)/iu.test(rawPath);
  const path = rawPath.replace(shellFragment, (fragment, doubleQuoted?: string, singleQuoted?: string, escaped?: string) => {
    if (doubleQuoted !== undefined) return windowsPath ? doubleQuoted : doubleQuoted.replace(/\\(["\\])/gu, "$1");
    return singleQuoted ?? (windowsPath ? fragment : escaped ?? fragment);
  });
  const absolute = absolutePath.test(path);
  const looksLikePath = absolute || /^[^/:\\]+[\\/]/u.test(path) || /^(?:\.{1,2}|~)$/u.test(path)
    || /\.md$/iu.test(path) || (suffix && /^[^\s:/\\]+\.[\p{L}\p{N}_-]+$/u.test(path));
  if (!path || (!looksLikePath && !includeBare)) return;
  const line = suffix ? Number(suffix[1]) : undefined;
  const column = suffix?.[2] ? Number(suffix[2]) : undefined;
  if ((line !== undefined && !Number.isSafeInteger(line)) || (column !== undefined && !Number.isSafeInteger(column))) return;
  return { path, absolute, line, column };
}

export function terminalUrlReference(raw: string): TerminalReference | undefined {
  if (raw.length > 8192 || !/^(?:https?|file):\/\//iu.test(raw)) return;
  try {
    const url = new URL(raw);
    if (url.protocol === "file:") {
      if (!url.host && !url.search && !url.hash) return { kind: "path", path: { path: url.href, absolute: true } };
    } else if (url.hostname) return { kind: "url", url: url.href };
  } catch {
    // Invalid URLs remain plain terminal output.
  }
}

function referenceAtText(text: string, offset: number, includeBare: boolean) {
  for (const match of text.matchAll(pathToken)) {
    const start = match.index;
    if (start > offset) return;
    const raw = match[0];
    if (/^(?:[a-z][a-z\d+.-]*:\/\/|mailto:)/iu.test(raw)) {
      if (!includeBare) continue;
      let url = raw.replace(/[.,;!?"'<>，。；：！？、》】]+$/u, "");
      for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
        let excess = url.split(close).length - url.split(open).length;
        while (excess > 0 && url.endsWith(close)) {
          url = url.slice(0, -1);
          excess -= 1;
        }
      }
      const end = start + url.length;
      if (offset < end) {
        const reference = terminalUrlReference(url);
        if (reference) return { reference, start, end };
        return;
      }
      continue;
    }
    const pathText = /^[a-z]:$/iu.test(raw) ? raw : raw.replace(/:$/u, "")
      .replace(/(\.[\p{L}\p{N}_+-]+["']?(?::\d+(?::\d+)?)?)[.，。；：！？、》】]+$/iu, "$1");
    const end = start + pathText.length;
    if (offset < end) {
      const path = parsePath(pathText, includeBare);
      if (path) return { reference: { kind: "path", path } as const, start, end };
      return;
    }
  }
}

export function terminalPathAtText(text: string, offset: number) {
  const match = referenceAtText(text, offset, false);
  if (match?.reference.kind === "path") return { ...match.reference.path, start: match.start, end: match.end };
}

export function terminalWrappedRowWidth(buffer: Terminal["buffer"]["active"], row: number, cols: number) {
  const next = buffer.getLine(row + 1);
  if (next?.isWrapped && next.getCell(0)?.getWidth() === 2 && !buffer.getLine(row)?.getCell(cols - 1)?.getChars()) {
    // A wide glyph can leave an unused last cell before continuing on the next row.
    return cols - 1;
  }
  return cols;
}

export function terminalCellAtPoint(term: Terminal, screen: HTMLElement, point: { clientX: number; clientY: number }) {
  const bounds = screen.getBoundingClientRect();
  if (!bounds.width || !bounds.height || point.clientX < bounds.left || point.clientX >= bounds.right
    || point.clientY < bounds.top || point.clientY >= bounds.bottom) return;

  const { cols, rows } = term;
  return {
    column: Math.min(cols - 1, Math.floor((point.clientX - bounds.left) * cols / bounds.width)),
    row: term.buffer.active.viewportY + Math.min(rows - 1, Math.floor((point.clientY - bounds.top) * rows / bounds.height)),
  };
}

function wrappedRowRange(buffer: Terminal["buffer"]["active"], row: number, cols: number) {
  let firstRow = row;
  let lastRow = row;
  if (cols > maxLogicalLineCells) return;
  while (firstRow > 0 && buffer.getLine(firstRow)?.isWrapped) {
    firstRow -= 1;
    if ((lastRow - firstRow + 1) * cols > maxLogicalLineCells) return;
  }
  while (buffer.getLine(lastRow + 1)?.isWrapped) {
    lastRow += 1;
    if ((lastRow - firstRow + 1) * cols > maxLogicalLineCells) return;
  }
  return { firstRow, lastRow };
}

export function terminalTextAtRow(term: Terminal, row: number): string | undefined {
  const buffer = term.buffer.active;
  const range = wrappedRowRange(buffer, row, term.cols);
  if (!range) return;
  const lines: string[] = [];
  for (let index = range.firstRow; index <= range.lastRow; index += 1) {
    const line = buffer.getLine(index);
    if (!line) return;
    lines.push(line.translateToString(index === range.lastRow, 0, terminalWrappedRowWidth(buffer, index, term.cols)));
  }
  const text = lines.join("");
  return text.trim() ? text : undefined;
}

function rangeAtPoint(term: Terminal, screen: HTMLElement, point: { clientX: number; clientY: number }, includeLinks: boolean) {
  const buffer = term.buffer.active;
  if (!includeLinks && (buffer.type !== "normal" || term.modes.mouseTrackingMode !== "none")) return;
  const position = terminalCellAtPoint(term, screen, point);
  if (!position) return;
  const { column: hitColumn, row: hitRow } = position;
  const { cols } = term;
  const range = wrappedRowRange(buffer, hitRow, cols);
  if (!range) return;
  const { firstRow, lastRow } = range;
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

  const match = referenceAtText(text, hit, includeLinks);
  if (!match) return;
  const { start, end, reference } = match;
  const first = starts[start];
  return { reference, row: Math.floor(first / cols), column: first % cols, length: ends[end - 1] - first };
}

export function terminalPathAtPoint(term: Terminal, screen: HTMLElement, point: { clientX: number; clientY: number }) {
  const hit = rangeAtPoint(term, screen, point, false);
  if (hit?.reference.kind === "path") return { row: hit.row, column: hit.column, length: hit.length, path: hit.reference.path };
}

export function terminalLinkAtPoint(term: Terminal, screen: HTMLElement, point: { clientX: number; clientY: number }) {
  return rangeAtPoint(term, screen, point, true);
}
