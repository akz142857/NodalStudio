export type CalloutKind = "note" | "tip" | "important" | "warning" | "caution";

export interface ListItemNode {
  text: string;
  checked?: boolean;
}

export type AgentDocBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: "paragraph"; lines: string[] }
  | { type: "code"; language: string; code: string; unclosed: boolean }
  | { type: "diff"; code: string; unclosed: boolean }
  | { type: "callout"; kind: CalloutKind; lines: string[] }
  | { type: "blockquote"; lines: string[] }
  | { type: "list"; ordered: boolean; start: number; items: ListItemNode[] }
  | { type: "table"; headers: string[]; alignments: Array<"left" | "center" | "right">; rows: string[][] }
  | { type: "hr" };

const CALLOUT_HEADER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.+)$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)(.*)$/;
const HR_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*(\d+)\.\s+(.*)$/;
const TASK_RE = /^\[([ xX])\]\s+(.*)$/;

function matchFenceOpen(line: string): { marker: string; fenceChar: string; language: string } | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return null;
  const marker = match[1];
  const fenceChar = marker[0];
  const language = (match[2] ?? "").toLowerCase();
  const rest = match[3] ?? "";
  // CommonMark §4.5: backtick code fence info strings cannot contain backticks.
  if (fenceChar === "`" && (language.includes("`") || rest.includes("`"))) {
    return null;
  }
  return { marker, fenceChar, language };
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  // Only strip trailing pipe when not escaped (i.e. preceded by an even number of backslashes).
  if (trimmed.endsWith("|")) {
    let backslashes = 0;
    for (let k = trimmed.length - 2; k >= 0 && trimmed[k] === "\\"; k -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) {
      trimmed = trimmed.slice(0, -1);
    }
  }
  const cells: string[] = [];
  let current = "";
  let inCodeTicks = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "`") {
      let ticks = 1;
      while (trimmed[i + ticks] === "`") ticks += 1;
      const run = trimmed.slice(i, i + ticks);
      if (inCodeTicks === 0) {
        inCodeTicks = ticks;
      } else if (inCodeTicks === ticks) {
        inCodeTicks = 0;
      }
      current += run;
      i += ticks - 1;
      continue;
    }
    if (inCodeTicks === 0 && ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (inCodeTicks === 0 && ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableDivider(line: string): Array<"left" | "center" | "right"> | null {
  if (!line.includes("|")) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const alignments: Array<"left" | "center" | "right"> = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) alignments.push("center");
    else if (cell.endsWith(":")) alignments.push("right");
    else alignments.push("left");
  }
  return alignments;
}

function isBlockStarter(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? "";
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (matchFenceOpen(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (trimmed.startsWith(">")) return true;
  if (UL_RE.test(line) || OL_RE.test(line)) return true;
  if (line.includes("|") && index + 1 < lines.length) {
    const divider = parseTableDivider(lines[index + 1]);
    if (divider !== null && splitTableRow(line).length === divider.length) {
      return true;
    }
  }
  return false;
}

/**
 * Streaming-safe Markdown block parser producing a strongly-typed AST
 * for the Agent Canvas Rendering Engine.
 */
export function parseAgentDocument(raw: string): AgentDocBlock[] {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: AgentDocBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code / diff block (supports unclosed fences during live streaming, CommonMark 0-3 space indent)
    const fenceMatch = matchFenceOpen(line);
    if (fenceMatch) {
      const { marker, fenceChar, language } = fenceMatch;
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${marker.length},}[ \\t]*$`);
      const codeLines: string[] = [];
      let unclosed = true;
      i += 1;
      while (i < lines.length) {
        if (closeRe.test(lines[i])) {
          unclosed = false;
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      const code = codeLines.join("\n");
      if (language === "diff" || language === "patch") {
        blocks.push({ type: "diff", code, unclosed });
      } else {
        blocks.push({ type: "code", language, code, unclosed });
      }
      continue;
    }

    // ATX Heading (linear closing-hash trim preserves headings like "# C#")
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, headingMatch[1].length)) as 1 | 2 | 3 | 4 | 5 | 6;
      const text = headingMatch[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
      blocks.push({ type: "heading", level, text });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // GFM Table (column count must match divider)
    if (line.includes("|") && i + 1 < lines.length) {
      const alignments = parseTableDivider(lines[i + 1]);
      if (alignments) {
        const headers = splitTableRow(line);
        if (headers.length === alignments.length) {
          const rows: string[][] = [];
          i += 2;
          while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
            rows.push(splitTableRow(lines[i]));
            i += 1;
          }
          blocks.push({ type: "table", headers, alignments, rows });
          continue;
        }
      }
    }

    // Blockquote or GitHub-style Callout (> [!NOTE], > [!WARNING], etc.)
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const firstLine = quoteLines[0]?.trim() ?? "";
      const calloutMatch = CALLOUT_HEADER_RE.exec(firstLine);
      if (calloutMatch) {
        const kind = calloutMatch[1].toLowerCase() as CalloutKind;
        const remainder = calloutMatch[2].trim();
        const bodyLines = remainder ? [remainder, ...quoteLines.slice(1)] : quoteLines.slice(1);
        blocks.push({ type: "callout", kind, lines: bodyLines.filter((l, idx) => idx > 0 || l.trim().length > 0) });
      } else {
        blocks.push({ type: "blockquote", lines: quoteLines });
      }
      continue;
    }

    // Unordered list (including task checklists)
    const ulMatch = UL_RE.exec(line);
    if (ulMatch) {
      const items: ListItemNode[] = [];
      while (i < lines.length) {
        const m = UL_RE.exec(lines[i]);
        if (!m) break;
        const rawItem = m[1];
        const taskMatch = TASK_RE.exec(rawItem);
        if (taskMatch) {
          items.push({ text: taskMatch[2], checked: taskMatch[1].toLowerCase() === "x" });
        } else {
          items.push({ text: rawItem });
        }
        i += 1;
      }
      blocks.push({ type: "list", ordered: false, start: 1, items });
      continue;
    }

    // Ordered list
    const olMatch = OL_RE.exec(line);
    if (olMatch) {
      const parsedStart = Number.parseInt(olMatch[1], 10);
      const start = Number.isNaN(parsedStart) ? 1 : parsedStart;
      const items: ListItemNode[] = [];
      while (i < lines.length) {
        const m = OL_RE.exec(lines[i]);
        if (!m) break;
        items.push({ text: m[2] });
        i += 1;
      }
      blocks.push({ type: "list", ordered: true, start, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: "paragraph", lines: paraLines });
  }

  return blocks;
}
