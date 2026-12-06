import { Fragment, useMemo, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import { IconButton } from "../IconButton";
import "./markdown-content.css";

const MAX_INLINE_DEPTH = 6;
const MAX_QUOTE_DEPTH = 16;

interface MarkdownRenderOptions {
  allowRemoteImages: boolean;
  headingPrefix?: string;
}

const defaultRenderOptions: MarkdownRenderOptions = { allowRemoteImages: true };

function safeHref(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("#")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function safeImageSrc(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
  } catch {
    return undefined;
  }
  return undefined;
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

function renderInline(text: string, keyPrefix: string, options: MarkdownRenderOptions, depth = 0): ReactNode[] {
  if (depth >= MAX_INLINE_DEPTH || !text) return [text];
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let tokenIndex = 0;

  while (cursor < text.length) {
    // Backslash escape
    if (text[cursor] === "\\" && cursor + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|]/.test(text[cursor + 1])) {
      nodes.push(text[cursor + 1]);
      cursor += 2;
      continue;
    }

    // Inline code (`...` or ``...``)
    if (text[cursor] === "`") {
      let ticks = 1;
      while (text[cursor + ticks] === "`") ticks += 1;
      const fence = "`".repeat(ticks);
      const close = text.indexOf(fence, cursor + ticks);
      if (close !== -1) {
        const code = text.slice(cursor + ticks, close).replace(/^ (.+) $/, "$1");
        nodes.push(<code key={`${keyPrefix}-c-${tokenIndex++}`}>{code}</code>);
        cursor = close + ticks;
        continue;
      }
    }

    // Image ![alt](url)
    if (text[cursor] === "!" && text[cursor + 1] === "[") {
      const closeBracket = text.indexOf("]", cursor + 2);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const alt = text.slice(cursor + 2, closeBracket);
          const rawUrl = text.slice(closeBracket + 2, closeParen).split(/\s+/)[0] ?? "";
          const src = options.allowRemoteImages ? safeImageSrc(rawUrl) : undefined;
          if (src) {
            nodes.push(
              <img key={`${keyPrefix}-img-${tokenIndex++}`} src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" />,
            );
          } else {
            nodes.push(alt || rawUrl);
          }
          cursor = closeParen + 1;
          continue;
        }
      }
    }

    // Link [label](url)
    if (text[cursor] === "[") {
      const closeBracket = text.indexOf("]", cursor + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(cursor + 1, closeBracket);
          const rawUrl = text.slice(closeBracket + 2, closeParen).split(/\s+/)[0] ?? "";
          const safeLink = safeHref(rawUrl);
          const href = safeLink?.startsWith("#") && options.headingPrefix
            ? `#${options.headingPrefix}${safeLink.slice(1)}` : safeLink;
          const children = renderInline(label, `${keyPrefix}-l-${tokenIndex}`, options, depth + 1);
          if (href) {
            const external = !href.startsWith("#");
            nodes.push(
              <a
                key={`${keyPrefix}-a-${tokenIndex++}`}
                href={href}
                target={external ? "_blank" : undefined}
                rel={external ? "noopener noreferrer" : undefined}
              >
                {children}
              </a>,
            );
          } else {
            nodes.push(<Fragment key={`${keyPrefix}-t-${tokenIndex++}`}>{children}</Fragment>);
          }
          cursor = closeParen + 1;
          continue;
        }
      }
    }

    // Bold **...** or __...__
    if ((text.startsWith("**", cursor) || text.startsWith("__", cursor)) && text[cursor + 2] && text[cursor + 2] !== " ") {
      const marker = text.slice(cursor, cursor + 2);
      const close = text.indexOf(marker, cursor + 2);
      if (close !== -1) {
        const inner = text.slice(cursor + 2, close);
        nodes.push(<strong key={`${keyPrefix}-b-${tokenIndex++}`}>{renderInline(inner, `${keyPrefix}-bi-${tokenIndex}`, options, depth + 1)}</strong>);
        cursor = close + 2;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (text.startsWith("~~", cursor)) {
      const close = text.indexOf("~~", cursor + 2);
      if (close !== -1) {
        const inner = text.slice(cursor + 2, close);
        nodes.push(<del key={`${keyPrefix}-d-${tokenIndex++}`}>{renderInline(inner, `${keyPrefix}-di-${tokenIndex}`, options, depth + 1)}</del>);
        cursor = close + 2;
        continue;
      }
    }

    // Italic *...* or _..._
    if ((text[cursor] === "*" || text[cursor] === "_") && text[cursor + 1] && text[cursor + 1] !== " " && text[cursor + 1] !== text[cursor]) {
      const marker = text[cursor];
      const close = text.indexOf(marker, cursor + 1);
      if (close !== -1 && text[close - 1] !== " ") {
        const inner = text.slice(cursor + 1, close);
        nodes.push(<em key={`${keyPrefix}-i-${tokenIndex++}`}>{renderInline(inner, `${keyPrefix}-ii-${tokenIndex}`, options, depth + 1)}</em>);
        cursor = close + 1;
        continue;
      }
    }

    // Autolink <https://...>
    if (text[cursor] === "<") {
      const close = text.indexOf(">", cursor + 1);
      if (close !== -1) {
        const candidate = text.slice(cursor + 1, close);
        const href = safeHref(candidate);
        if (href && !href.startsWith("#")) {
          nodes.push(
            <a key={`${keyPrefix}-auto-${tokenIndex++}`} href={href} target="_blank" rel="noopener noreferrer">
              {candidate}
            </a>,
          );
          cursor = close + 1;
          continue;
        }
      }
    }

    // Bare URL autolink https://... or http://...
    if (text.startsWith("https://", cursor) || text.startsWith("http://", cursor)) {
      let end = cursor;
      while (end < text.length && !/[\s<>"'`]/.test(text[end])) end += 1;
      let rawUrl = text.slice(cursor, end);
      while (rawUrl.length > 0 && /[.,;:!?。，；：！？）】》\]]$/.test(rawUrl)) {
        rawUrl = rawUrl.slice(0, -1);
      }
      while (rawUrl.endsWith(")")) {
        const opens = (rawUrl.match(/\(/g) ?? []).length;
        const closes = (rawUrl.match(/\)/g) ?? []).length;
        if (closes > opens) {
          rawUrl = rawUrl.slice(0, -1);
        } else {
          break;
        }
      }
      const href = safeHref(rawUrl);
      if (href && !href.startsWith("#")) {
        nodes.push(
          <a key={`${keyPrefix}-url-${tokenIndex++}`} href={href} target="_blank" rel="noopener noreferrer">
            {rawUrl}
          </a>,
        );
        cursor += rawUrl.length;
        continue;
      }
    }

    // Plain text slice up to the next special character or bare URL
    let next = cursor + 1;
    while (
      next < text.length &&
      !/[\\`![*_~<]/.test(text[next]) &&
      !(text[next] === "h" && (text.startsWith("https://", next) || text.startsWith("http://", next)))
    ) {
      next += 1;
    }
    nodes.push(text.slice(cursor, next));
    cursor = next;
  }

  return nodes;
}

type TableAlignment = "left" | "center" | "right" | undefined;

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (trimmed[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += trimmed[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableDelimiter(line: string): TableAlignment[] | null {
  if (!line.includes("|") && !line.includes("-")) return null;
  const cells = splitTableRow(line);
  if (!cells.length) return null;
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) alignments.push("center");
    else if (cell.endsWith(":")) alignments.push("right");
    else if (cell.startsWith(":")) alignments.push("left");
    else alignments.push(undefined);
  }
  return alignments;
}

function isHorizontalRule(line: string): boolean {
  return /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line);
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index];
  if (!line.trim()) return true;
  if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) return true;
  if (/^\s{0,3}#{1,6}(?:\s|$)/.test(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (/^\s{0,3}>\s?/.test(line)) return true;
  if (/^\s{0,3}(?:[-*+]|\d+\.)\s+/.test(line)) return true;
  if (index + 1 < lines.length && line.includes("|") && parseTableDelimiter(lines[index + 1])) return true;
  return false;
}

function renderBlocks(lines: string[], keyPrefix: string, onCopyCode: (text: string) => void, copyLabel: string, options = defaultRenderOptions, quoteDepth = 0): ReactNode[] {
  const blocks: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`~]*)/.exec(line);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const language = fenceMatch[2] || undefined;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const closeMatch = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`).exec(lines[i]);
        if (closeMatch) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      const codeText = codeLines.join("\n");
      const blockKey = `${keyPrefix}-code-${i}`;
      blocks.push(
        <div key={blockKey} className="code-review-markdown-code">
          <div className="code-review-markdown-code-bar">
            <span>{language ?? "text"}</span>
            <IconButton icon="copy" className="code-review-tool" label={copyLabel} onClick={() => onCopyCode(codeText)} />
          </div>
          <pre><code>{codeText}</code></pre>
        </div>,
      );
      continue;
    }

    // ATX Heading
    const headingMatch = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = headingMatch[2] ?? "";
      const slug = slugifyHeading(content);
      const id = slug ? `${options.headingPrefix ?? ""}${slug}` : undefined;
      const children = renderInline(content, `${keyPrefix}-h-${i}`, options);
      const key = `${keyPrefix}-heading-${i}`;
      if (level === 1) blocks.push(<h1 key={key} id={id}>{children}</h1>);
      else if (level === 2) blocks.push(<h2 key={key} id={id}>{children}</h2>);
      else if (level === 3) blocks.push(<h3 key={key} id={id}>{children}</h3>);
      else if (level === 4) blocks.push(<h4 key={key} id={id}>{children}</h4>);
      else if (level === 5) blocks.push(<h5 key={key} id={id}>{children}</h5>);
      else blocks.push(<h6 key={key} id={id}>{children}</h6>);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push(<hr key={`${keyPrefix}-hr-${i}`} />);
      i += 1;
      continue;
    }

    // Blockquote
    if (quoteDepth < MAX_QUOTE_DEPTH && /^\s{0,3}>\s?/.test(line)) {
      const quoteLines: string[] = [];
      const start = i;
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i += 1;
      }
      blocks.push(
        <blockquote key={`${keyPrefix}-bq-${start}`}>
          {renderBlocks(quoteLines, `${keyPrefix}-bq-${start}`, onCopyCode, copyLabel, options, quoteDepth + 1)}
        </blockquote>,
      );
      continue;
    }

    // GFM Table
    if (i + 1 < lines.length && line.includes("|")) {
      const alignments = parseTableDelimiter(lines[i + 1]);
      if (alignments) {
        const start = i;
        const headers = splitTableRow(line);
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          rows.push(splitTableRow(lines[i]));
          i += 1;
        }
        blocks.push(
          <div key={`${keyPrefix}-tbl-${start}`} className="code-review-markdown-table-wrap">
            <table>
              <thead>
                <tr>
                  {headers.map((cell, col) => (
                    <th key={col} style={alignments[col] ? { textAlign: alignments[col] } : undefined}>
                      {renderInline(cell, `${keyPrefix}-th-${start}-${col}`, options)}
                    </th>
                  ))}
                </tr>
              </thead>
              {rows.length > 0 && (
                <tbody>
                  {rows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {headers.map((_, col) => (
                        <td key={col} style={alignments[col] ? { textAlign: alignments[col] } : undefined}>
                          {renderInline(row[col] ?? "", `${keyPrefix}-td-${start}-${rowIndex}-${col}`, options)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              )}
            </table>
          </div>,
        );
        continue;
      }
    }

    // Unordered or ordered list
    const unorderedMatch = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    const orderedMatch = /^(\s*)(\d+)\.\s+(.*)$/.exec(line);
    if (unorderedMatch || orderedMatch) {
      const ordered = Boolean(orderedMatch);
      const start = i;
      const startNum = orderedMatch ? Number(orderedMatch[2]) : undefined;
      const items: { text: string; checked?: boolean }[] = [];
      const itemPattern = ordered ? /^\s*\d+\.\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
      while (i < lines.length) {
        const match = itemPattern.exec(lines[i]);
        if (!match) break;
        let itemText = match[1];
        let checked: boolean | undefined;
        if (!ordered) {
          const task = /^\[( |x|X)\]\s+(.*)$/.exec(itemText);
          if (task) {
            checked = task[1].toLowerCase() === "x";
            itemText = task[2];
          }
        }
        i += 1;
        while (i < lines.length && /^\s{2,}[^\s]/.test(lines[i]) && !itemPattern.test(lines[i])) {
          itemText += ` ${lines[i].trim()}`;
          i += 1;
        }
        items.push({ text: itemText, checked });
      }
      const listChildren = items.map((item, idx) => (
        <li key={idx} className={item.checked !== undefined ? "code-review-markdown-task" : undefined}>
          {item.checked !== undefined && (
            <input type="checkbox" checked={item.checked} readOnly tabIndex={-1} aria-hidden="true" />
          )}
          <span>{renderInline(item.text, `${keyPrefix}-li-${start}-${idx}`, options)}</span>
        </li>
      ));
      blocks.push(
        ordered
          ? <ol key={`${keyPrefix}-ol-${start}`} start={startNum !== 1 ? startNum : undefined}>{listChildren}</ol>
          : <ul key={`${keyPrefix}-ul-${start}`}>{listChildren}</ul>,
      );
      continue;
    }

    // Paragraph
    const start = i;
    const paraLines: string[] = [];
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (!paraLines.length) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={`${keyPrefix}-p-${start}`}>
        {paraLines.map((paraLine, idx) => {
          const newline = idx < paraLines.length - 1;
          const clean = newline ? paraLine.replace(/(?: {2}|\\)$/, "") : paraLine;
          return (
            <Fragment key={idx}>
              {renderInline(clean, `${keyPrefix}-p-${start}-${idx}`, options)}
              {newline && (clean.length < paraLine.length ? <br /> : " ")}
            </Fragment>
          );
        })}
      </p>,
    );
  }

  return blocks;
}

export function MarkdownContent({
  text,
  onCopy,
  className = "",
  allowRemoteImages = true,
  headingPrefix,
}: {
  text: string;
  onCopy: (text: string) => void;
  className?: string;
  allowRemoteImages?: boolean;
  headingPrefix?: string;
}) {
  const { t } = useI18n();
  const copyLabel = t("codeReview.copy");
  const normalized = text.replace(/\r\n?/g, "\n");
  const rendered = useMemo(
    () => renderBlocks(normalized.split("\n"), "md", onCopy, copyLabel, { allowRemoteImages, headingPrefix }),
    [normalized, onCopy, copyLabel, allowRemoteImages, headingPrefix],
  );
  return (
    <div className={`code-review-markdown-content ${className}`.trim()}>
      {rendered}
    </div>
  );
}

export function CodeMarkdownPreview({
  text,
  viewSwitcher,
  heading,
  onCopy,
  outline,
  dock,
  footer,
  comparison,
}: {
  text: string;
  viewSwitcher?: ReactNode;
  heading: ReactNode;
  onCopy: (text: string) => void;
  outline?: ReactNode;
  dock?: ReactNode;
  footer?: ReactNode;
  comparison?: string;
}) {
  const { t } = useI18n();
  const copyLabel = t("codeReview.copy");
  const normalized = text.replace(/\r\n?/g, "\n");
  const rendered = useMemo(
    () => renderBlocks(normalized.split("\n"), "md", onCopy, copyLabel),
    [normalized, onCopy, copyLabel],
  );

  return <>
    <div className="code-review-reader-toolbar">
      <div className="code-review-reader-context">
        {viewSwitcher}
        {heading}
      </div>
      <div className="code-review-reader-actions" role="group" aria-label={t("codeReview.readerActions")}>
        <IconButton icon="copy" className="code-review-tool" label={copyLabel} onClick={() => onCopy(text)} />
      </div>
    </div>
    <div className="code-review-reader-body">
      <div className="code-review-markdown-frame">
        <article className="code-review-markdown-content" aria-label={t("codeReview.preview")}>
          {rendered}
        </article>
      </div>
      {outline}
    </div>
    {dock}
    <div className="code-review-reading-status">
      {footer}
      {comparison && <span className="code-review-status-context">{comparison}</span>}
      <span>Markdown</span>
    </div>
  </>;
}
