export type CalloutKind = "note" | "tip" | "important" | "warning" | "caution";

export interface ListItemNode {
  text: string;
  checked?: boolean;
  depth?: number;
  ordered?: boolean;
}

export type AgentDocBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: "paragraph"; lines: string[] }
  | { type: "code"; language: string; code: string; unclosed: boolean }
  | { type: "diff"; code: string; unclosed: boolean }
  | { type: "diagram"; kind: "mermaid"; code: string; unclosed: boolean }
  | { type: "image"; alt: string; src: string }
  | { type: "math"; expression: string; unclosed: boolean }
  | { type: "disclosure"; summary: string; body: string; kind: "thinking" | "details"; unclosed: boolean; defaultOpen?: boolean }
  | { type: "callout"; kind: CalloutKind; lines: string[] }
  | { type: "blockquote"; lines: string[] }
  | { type: "list"; ordered: boolean; start: number; items: ListItemNode[] }
  | { type: "table"; headers: string[]; alignments: Array<"left" | "center" | "right">; rows: string[][] }
  | { type: "hr" };

const CALLOUT_HEADER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.+)$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)(.*)$/;
const HR_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|<hr\b[^>]*\/?>[ \t]*)$/i;
const UL_RE = /^(\s*)[-*+]\s+(.*)$/;
const OL_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const TASK_RE = /^\[([ xX])\]\s+(.*)$/;
const MATH_SINGLE_LINE_RE = /^\$\$((?:(?!\$\$).)+)\$\$$/;
const MATH_FENCE_RE = /^\$\$\s*$/;
const THINKING_OPEN_RE = /^<(thinking|thought)>\s*(.*)$/i;
const DETAILS_OPEN_RE = /^<details(\b[^>]*)?>\s*(.*)$/i;
const HTML_WRAPPER_ONLY_RE = /^\s*(?:<\/?(?:div|p|picture|center|section|article)\b[^>]*>|<source\b[^>]*\/?>|<br\s*\/?>|<\/details>)\s*$/i;

export function stripHtmlCommentsOutsideCode(text: string): string {
  if (!text.includes("<!--")) return text;
  const lines = text.split("\n");
  const outLines: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let inComment = false;

  const lineOffsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineOffsets.push(offset);
    offset += line.length + 1;
  }

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    if (fenceChar) {
      outLines.push(line);
      if (new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`).test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (!inComment) {
      const fenceMatch = matchFenceOpen(line);
      if (fenceMatch) {
        fenceChar = fenceMatch.fenceChar;
        fenceLen = fenceMatch.marker.length;
        outLines.push(line);
        continue;
      }
    }

    let out = "";
    let i = 0;
    while (i < line.length) {
      if (inComment) {
        const end = line.indexOf("-->", i);
        if (end === -1) {
          i = line.length;
        } else {
          inComment = false;
          i = end + 3;
        }
        continue;
      }
      if (line[i] === "`") {
        let ticks = 1;
        while (line[i + ticks] === "`") ticks += 1;
        const fence = "`".repeat(ticks);
        const close = line.indexOf(fence, i + ticks);
        if (close !== -1) {
          out += line.slice(i, close + ticks);
          i = close + ticks;
          continue;
        }
      }
      if (line.startsWith("<!--", i)) {
        const sameLineEnd = line.indexOf("-->", i + 4);
        if (sameLineEnd !== -1) {
          i = sameLineEnd + 3;
          continue;
        }
        if (text.indexOf("-->", lineOffsets[lineIdx] + i + 4) !== -1) {
          inComment = true;
          i = line.length;
          continue;
        }
      }
      out += line[i];
      i += 1;
    }
    outLines.push(out);
  }
  return outLines.join("\n");
}

function leadingIndentColumns(leadingWhitespace: string): number {
  let cols = 0;
  for (const ch of leadingWhitespace) {
    cols += ch === "\t" ? 2 : 1;
  }
  return cols;
}

function resolveIndentDepth(indentStack: number[], cols: number): number {
  if (cols <= 0) {
    indentStack.length = 1;
    indentStack[0] = 0;
    return 0;
  }
  while (indentStack.length > 1 && cols < indentStack[indentStack.length - 1]) {
    indentStack.pop();
  }
  if (cols > indentStack[indentStack.length - 1]) {
    indentStack.push(cols);
  }
  return Math.min(4, indentStack.length - 1);
}

function extractImageDestination(rawDest: string): string {
  const trimmed = rawDest.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("<")) {
    const endAngle = trimmed.indexOf(">");
    if (endAngle > 1) {
      return trimmed.slice(1, endAngle).trim();
    }
  }
  // Strip optional trailing Markdown title ("..." or '...' or (...))
  const titleMatch = /^(.*?)\s+(?:"[^"]*"|'[^']*')\s*$/.exec(trimmed);
  return (titleMatch ? titleMatch[1] : trimmed).trim();
}

function parseStandaloneImage(trimmed: string): { alt: string; src: string } | null {
  if (!trimmed.startsWith("![")) return null;
  let bracketDepth = 0;
  let closeBracket = -1;
  for (let idx = 1; idx < trimmed.length; idx += 1) {
    if (trimmed[idx] === "\\") {
      idx += 1;
      continue;
    }
    if (trimmed[idx] === "[") bracketDepth += 1;
    else if (trimmed[idx] === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        closeBracket = idx;
        break;
      }
    }
  }
  if (closeBracket === -1 || trimmed[closeBracket + 1] !== "(") return null;
  let parenDepth = 0;
  let closeParen = -1;
  for (let idx = closeBracket + 1; idx < trimmed.length; idx += 1) {
    if (trimmed[idx] === "\\") {
      idx += 1;
      continue;
    }
    if (trimmed[idx] === "(") parenDepth += 1;
    else if (trimmed[idx] === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        closeParen = idx;
        break;
      }
    }
  }
  if (closeParen !== trimmed.length - 1) return null;
  const alt = trimmed.slice(2, closeBracket).trim();
  const src = extractImageDestination(trimmed.slice(closeBracket + 2, closeParen));
  if (!src) return null;
  return { alt, src };
}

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

function isStandaloneImageLine(lines: readonly string[], index: number): { alt: string; src: string } | null {
  const line = lines[index] ?? "";
  // Keep hard-break image lines (`![alt](url)  \nNext line`) inside the paragraph
  if (/(?: {2}|\\)$/.test(line) && (lines[index + 1]?.trim().length ?? 0) > 0) {
    return null;
  }
  return parseStandaloneImage(line.trim());
}

function isBlockStarter(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? "";
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (matchFenceOpen(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (isStandaloneImageLine(lines, index)) return true;
  if (MATH_FENCE_RE.test(trimmed) || MATH_SINGLE_LINE_RE.test(trimmed)) return true;
  if (THINKING_OPEN_RE.test(trimmed) || DETAILS_OPEN_RE.test(trimmed) || HTML_WRAPPER_ONLY_RE.test(trimmed)) return true;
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
 * for the unified Nodal Studio rendering engine.
 */
export function parseAgentDocument(raw: string): AgentDocBlock[] {
  const normalized = stripHtmlCommentsOutsideCode(raw.replace(/\r\n?/g, "\n"));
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
      } else if (language === "mermaid" || language === "mmd") {
        blocks.push({ type: "diagram", kind: "mermaid", code, unclosed });
      } else {
        blocks.push({ type: "code", language, code, unclosed });
      }
      continue;
    }

    // Inline XML reasoning block (<thinking>...</thinking> or <thought>...</thought>)
    const thinkingOpen = THINKING_OPEN_RE.exec(trimmed);
    if (thinkingOpen) {
      const tagName = thinkingOpen[1].toLowerCase();
      const closeToken = `</${tagName}>`;
      const rest = thinkingOpen[2] ?? "";
      const closeIdx = rest.toLowerCase().indexOf(closeToken);
      if (closeIdx !== -1) {
        blocks.push({
          type: "disclosure",
          kind: "thinking",
          summary: "",
          body: rest.slice(0, closeIdx).trim(),
          unclosed: false,
        });
        const after = rest.slice(closeIdx + closeToken.length).trim();
        if (after) {
          lines[i] = after;
        } else {
          i += 1;
        }
        continue;
      }
      const bodyLines: string[] = [];
      if (rest.trim()) bodyLines.push(rest);
      let unclosed = true;
      let activeFence: { fenceChar: string; len: number } | null = null;
      i += 1;
      while (i < lines.length) {
        const cur = lines[i];
        if (!activeFence) {
          const innerFence = matchFenceOpen(cur);
          if (innerFence) {
            activeFence = { fenceChar: innerFence.fenceChar, len: innerFence.marker.length };
            bodyLines.push(cur);
            i += 1;
            continue;
          }
          const idx = cur.toLowerCase().indexOf(closeToken);
          if (idx !== -1) {
            const before = cur.slice(0, idx);
            if (before.trim()) bodyLines.push(before);
            const after = cur.slice(idx + closeToken.length).trim();
            unclosed = false;
            if (after) {
              lines[i] = after;
            } else {
              i += 1;
            }
            break;
          }
        } else {
          const closeFenceRe = new RegExp(`^ {0,3}${activeFence.fenceChar}{${activeFence.len},}[ \\t]*$`);
          if (closeFenceRe.test(cur)) {
            activeFence = null;
          }
        }
        bodyLines.push(cur);
        i += 1;
      }
      blocks.push({
        type: "disclosure",
        kind: "thinking",
        summary: "",
        body: bodyLines.join("\n").trim(),
        unclosed,
      });
      continue;
    }

    // HTML <details><summary>...</summary>...</details> disclosure block (supports nested disclosures & open attr)
    const detailsOpen = DETAILS_OPEN_RE.exec(trimmed);
    if (detailsOpen) {
      const attrs = detailsOpen[1] ?? "";
      const defaultOpen = /\bopen(?:\s*=|\s*$)/i.test(attrs);
      const collected: string[] = [];
      let depth = 0;
      let unclosed = true;
      let activeFence: { fenceChar: string; len: number } | null = null;
      let trailingAfterClose = "";

      while (i < lines.length) {
        const cur = lines[i];
        if (activeFence) {
          collected.push(cur);
          const closeFenceRe = new RegExp(`^ {0,3}${activeFence.fenceChar}{${activeFence.len},}[ \\t]*$`);
          if (closeFenceRe.test(cur)) {
            activeFence = null;
          }
          i += 1;
          continue;
        }
        const innerFence = matchFenceOpen(cur);
        if (innerFence) {
          activeFence = { fenceChar: innerFence.fenceChar, len: innerFence.marker.length };
          collected.push(cur);
          i += 1;
          continue;
        }

        const tokenRe = /<(\/)?details(?:\b[^>]*)?>/gi;
        let match: RegExpExecArray | null;
        let closedAt = -1;
        let closeEnd = -1;
        while ((match = tokenRe.exec(cur)) !== null) {
          if (match[1]) {
            depth -= 1;
            if (depth === 0) {
              closedAt = match.index;
              closeEnd = match.index + match[0].length;
              break;
            }
          } else {
            depth += 1;
          }
        }

        if (closedAt !== -1) {
          collected.push(cur.slice(0, closedAt));
          trailingAfterClose = cur.slice(closeEnd).trim();
          unclosed = false;
          if (trailingAfterClose) {
            lines[i] = trailingAfterClose;
          } else {
            i += 1;
          }
          break;
        }
        collected.push(cur);
        i += 1;
      }

      collected[0] = (collected[0] ?? "").replace(/^\s*<details(?:\b[^>]*)?>/i, "");
      const innerRaw = collected.join("\n");
      let summary = "";
      let bodyRaw = innerRaw;
      const summaryMatch = /<summary(?:\b[^>]*)?>([\s\S]*?)<\/summary>/i.exec(innerRaw);
      if (summaryMatch) {
        summary = summaryMatch[1].replace(/\s*\n\s*/g, " ").trim();
        const before = innerRaw.slice(0, summaryMatch.index).trim();
        const after = innerRaw.slice(summaryMatch.index + summaryMatch[0].length).replace(/^\s*(?:<br\s*\/?>\s*)+/i, "");
        bodyRaw = before ? `${before}\n${after}` : after;
      }

      blocks.push({
        type: "disclosure",
        kind: "details",
        summary,
        body: bodyRaw.trim(),
        unclosed,
        ...(defaultOpen ? { defaultOpen: true } : {}),
      });
      continue;
    }

    // Harmless structural HTML wrapper lines (e.g. <div align="center">, </p>, <br/>, stray </details>)
    if (HTML_WRAPPER_ONLY_RE.test(trimmed)) {
      i += 1;
      continue;
    }

    // Display math block ($$...$$)
    const singleMath = MATH_SINGLE_LINE_RE.exec(trimmed);
    if (singleMath) {
      blocks.push({ type: "math", expression: singleMath[1].trim(), unclosed: false });
      i += 1;
      continue;
    }
    if (MATH_FENCE_RE.test(trimmed)) {
      const mathLines: string[] = [];
      let unclosed = true;
      i += 1;
      while (i < lines.length) {
        if (MATH_FENCE_RE.test(lines[i].trim())) {
          unclosed = false;
          i += 1;
          break;
        }
        mathLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "math", expression: mathLines.join("\n").trim(), unclosed });
      continue;
    }

    // Standalone image block (![alt](src))
    const imageMatch = isStandaloneImageLine(lines, i);
    if (imageMatch) {
      blocks.push({
        type: "image",
        alt: imageMatch.alt,
        src: imageMatch.src,
      });
      i += 1;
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

    // Unordered list (including task checklists and nested UL/OL sub-items)
    const ulMatch = UL_RE.exec(line);
    if (ulMatch) {
      const items: ListItemNode[] = [];
      const indentStack = [leadingIndentColumns(ulMatch[1])];
      while (i < lines.length) {
        const m = UL_RE.exec(lines[i]);
        if (m) {
          const depth = resolveIndentDepth(indentStack, leadingIndentColumns(m[1]));
          const rawItem = m[2];
          const taskMatch = TASK_RE.exec(rawItem);
          if (taskMatch) {
            items.push({
              text: taskMatch[2],
              checked: taskMatch[1].toLowerCase() === "x",
              ...(depth > 0 ? { depth, ordered: false } : {}),
            });
          } else {
            items.push({
              text: rawItem,
              ...(depth > 0 ? { depth, ordered: false } : {}),
            });
          }
          i += 1;
          continue;
        }
        const subOrdered = OL_RE.exec(lines[i]);
        if (subOrdered && leadingIndentColumns(subOrdered[1]) > indentStack[0]) {
          const depth = resolveIndentDepth(indentStack, leadingIndentColumns(subOrdered[1]));
          items.push({
            text: subOrdered[3],
            ordered: true,
            depth,
          });
          i += 1;
          continue;
        }
        break;
      }
      blocks.push({ type: "list", ordered: false, start: 1, items });
      continue;
    }

    // Ordered list (preserving nested OL/UL sub-items with accurate depth & list kind)
    const olMatch = OL_RE.exec(line);
    if (olMatch) {
      const parsedStart = Number.parseInt(olMatch[2], 10);
      const start = Number.isNaN(parsedStart) ? 1 : parsedStart;
      const items: ListItemNode[] = [];
      const indentStack = [leadingIndentColumns(olMatch[1])];
      while (i < lines.length) {
        const m = OL_RE.exec(lines[i]);
        if (m) {
          const depth = resolveIndentDepth(indentStack, leadingIndentColumns(m[1]));
          items.push({
            text: m[3],
            ...(depth > 0 ? { depth, ordered: true } : {}),
          });
          i += 1;
          continue;
        }
        const subBullet = UL_RE.exec(lines[i]);
        if (subBullet && leadingIndentColumns(subBullet[1]) > indentStack[0]) {
          const depth = resolveIndentDepth(indentStack, leadingIndentColumns(subBullet[1]));
          const taskMatch = TASK_RE.exec(subBullet[2]);
          if (taskMatch) {
            items.push({
              text: taskMatch[2],
              checked: taskMatch[1].toLowerCase() === "x",
              ordered: false,
              depth,
            });
          } else {
            items.push({ text: subBullet[2], ordered: false, depth });
          }
          i += 1;
          continue;
        }
        break;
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
