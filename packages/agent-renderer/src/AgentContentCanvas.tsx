import { Fragment, useMemo, type ReactNode } from "react";
import { parseAgentDocument, type AgentDocBlock, type CalloutKind } from "./block-parser";
import { CodeBlockCard } from "./CodeBlockCard";
import { DiagramBlockCard } from "./DiagramBlockCard";
import { useAgentRendererHost, type RendererIconName } from "./host-adapter";
import { ImageBlockCard } from "./ImageBlockCard";
import "./agent-renderer.css";

const MAX_INLINE_DEPTH = 6;

const FILE_PATH_REF_RE = /^((?:\/(?!\/)|[a-zA-Z]:[\\/]|[a-zA-Z0-9_@.+[\]()-]+[\\/])(?:[a-zA-Z0-9_@.+[\]()-]+[\\/])*[a-zA-Z0-9_@.+[\]()-]+\.[a-zA-Z0-9]{1,10})(?::(\d+)(?::(\d+))?)?$/;
const BARE_FILE_LINE_REF_RE = /^([a-zA-Z0-9_@.-]+\.[a-zA-Z0-9]{1,10}):(\d+)(?::(\d+))?$/;
const LOCAL_LINK_REF_RE = /^(file:\/\/)?((?:\/(?!\/)|[a-zA-Z]:[\\/]|[a-zA-Z0-9_@.+[\]()-]+[\\/])[^\s#?]+\.[a-zA-Z0-9]{1,10})(?:(?::|#L)(\d+)(?::(\d+)|-L\d+)?)?$/;

function parseCodeFileRef(raw: string): { relativePath: string; line?: number; column?: number } | null {
  const trimmed = raw.trim();
  const pathMatch = FILE_PATH_REF_RE.exec(trimmed);
  if (pathMatch) {
    return {
      relativePath: pathMatch[1],
      line: pathMatch[2] ? Number.parseInt(pathMatch[2], 10) : undefined,
      column: pathMatch[3] ? Number.parseInt(pathMatch[3], 10) : undefined,
    };
  }
  const bareMatch = BARE_FILE_LINE_REF_RE.exec(trimmed);
  if (bareMatch) {
    return {
      relativePath: bareMatch[1],
      line: Number.parseInt(bareMatch[2], 10),
      column: bareMatch[3] ? Number.parseInt(bareMatch[3], 10) : undefined,
    };
  }
  return null;
}

function parseLocalLinkRef(rawUrl: string): { relativePath: string; line?: number; column?: number } | null {
  const match = LOCAL_LINK_REF_RE.exec(rawUrl.trim());
  if (!match) return null;
  const isFileUri = Boolean(match[1]);
  let relativePath = match[2];
  if (isFileUri) {
    // Normalize Windows `file:///C:/repo/file.ts` -> `C:/repo/file.ts` and decode `%20`.
    relativePath = relativePath.replace(/^\/([a-zA-Z]:\/)/, "$1");
    try {
      relativePath = decodeURIComponent(relativePath);
    } catch {
      // Keep raw path if percent-encoding is malformed.
    }
  }
  return {
    relativePath,
    line: match[3] ? Number.parseInt(match[3], 10) : undefined,
    column: match[4] ? Number.parseInt(match[4], 10) : undefined,
  };
}

function findBalancedEnd(text: string, openIndex: number, openChar: string, closeChar: string): number {
  let depth = 0;
  let inCodeTicks = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && inCodeTicks === 0 && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks += 1;
      if (inCodeTicks === 0) inCodeTicks = ticks;
      else if (inCodeTicks === ticks) inCodeTicks = 0;
      i += ticks - 1;
      continue;
    }
    if (inCodeTicks > 0) continue;
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export interface AgentTableRef {
  schema: string;
  name: string;
}

export interface AgentContentCanvasProps {
  text: string;
  isStreaming?: boolean;
  onCopy: (text: string) => void;
  onOpenFilePath?: (target: { relativePath: string; line?: number; column?: number }) => void;
  onOpenExternalUrl?: (url: string) => void;
  knownTables?: readonly AgentTableRef[];
  onLocateTable?: (table: AgentTableRef) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string) => void;
  worktreePath?: string | null;
  allowRemoteImages?: boolean;
  renderBlockedImage?: (image: { src: string; alt: string }) => ReactNode;
  headingPrefix?: string;
  generateHeadingIds?: boolean;
  enableCitations?: boolean;
  useNativeCheckboxes?: boolean;
  useHostExternalUrl?: boolean;
  className?: string;
}

interface TableLookup {
  byQualified: Map<string, AgentTableRef>;
  byBare: Map<string, AgentTableRef>;
}

function buildTableLookup(knownTables?: readonly AgentTableRef[]): TableLookup | null {
  if (!knownTables || knownTables.length === 0) return null;
  const byQualified = new Map<string, AgentTableRef>();
  const byBareCounts = new Map<string, AgentTableRef[]>();
  for (const tbl of knownTables) {
    byQualified.set(`${tbl.schema}.${tbl.name}`.toLowerCase(), tbl);
    const bareKey = tbl.name.toLowerCase();
    const list = byBareCounts.get(bareKey);
    if (list) list.push(tbl);
    else byBareCounts.set(bareKey, [tbl]);
  }
  const byBare = new Map<string, AgentTableRef>();
  for (const [bareKey, list] of byBareCounts) {
    if (list.length === 1) {
      byBare.set(bareKey, list[0]);
    } else {
      const preferred = list.find((t) => t.schema === "public" || t.schema === "main");
      if (preferred) byBare.set(bareKey, preferred);
    }
  }
  return { byQualified, byBare };
}

function stripOuterIdentifierQuotes(part: string): string {
  if (
    (part.startsWith("\"") && part.endsWith("\""))
    || (part.startsWith("`") && part.endsWith("`"))
    || (part.startsWith("[") && part.endsWith("]"))
  ) {
    return part.slice(1, -1);
  }
  return part;
}

function matchKnownTable(raw: string, lookup: TableLookup | null): AgentTableRef | null {
  if (!lookup) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes(" ") || trimmed.includes(":")) {
    return null;
  }
  const parts = trimmed.split(".");
  if (parts.length > 2) return null;
  const cleaned = parts.map(stripOuterIdentifierQuotes).join(".");
  if (!cleaned || /["`[\]]/.test(cleaned)) return null;
  const lower = cleaned.toLowerCase();
  if (parts.length === 2) {
    return lookup.byQualified.get(lower) ?? null;
  }
  return lookup.byBare.get(lower) ?? null;
}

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

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, "\u00A0");
}

function readHtmlAttribute(attrs: string, name: string): string | undefined {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const match = pattern.exec(attrs);
  const raw = match?.[1] ?? match?.[2] ?? match?.[3];
  return raw !== undefined ? decodeHtmlEntities(raw) : undefined;
}

function formatInlineTimestamp(raw: string): string {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(parsed);
  } catch {
    return parsed.toISOString().slice(0, 16).replace("T", " ");
  }
}

function findMatchingCloseTag(text: string, start: number, tagName: string): { contentEnd: number; tagEnd: number } | null {
  const lowerTag = tagName.toLowerCase();
  const tagPattern = new RegExp(`<(\\/)?${lowerTag}(?=\\s|\\/|>)[^>]*>`, "gi");
  tagPattern.lastIndex = start;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(text)) !== null) {
    const isClose = Boolean(match[1]);
    const selfClosing = !isClose && match[0].endsWith("/>");
    if (isClose) {
      depth -= 1;
      if (depth === 0) {
        return { contentEnd: match.index, tagEnd: match.index + match[0].length };
      }
    } else if (!selfClosing) {
      depth += 1;
    }
  }
  return null;
}

interface InlineHandlers {
  onOpenFilePath?: AgentContentCanvasProps["onOpenFilePath"];
  onOpenExternalUrl?: (url: string) => void;
  onLocateTable?: AgentContentCanvasProps["onLocateTable"];
  tableLookup: TableLookup | null;
  renderIcon: (name: RendererIconName) => ReactNode;
  allowRemoteImages: boolean;
  renderBlockedImage?: AgentContentCanvasProps["renderBlockedImage"];
  headingPrefix?: string;
  generateHeadingIds: boolean;
  enableCitations: boolean;
  useNativeCheckboxes: boolean;
}

function renderInline(
  text: string,
  keyPrefix: string,
  handlers: InlineHandlers,
  depth = 0,
): ReactNode[] {
  const { onOpenFilePath, onOpenExternalUrl, onLocateTable, tableLookup, renderIcon } = handlers;
  if (depth >= MAX_INLINE_DEPTH || !text) return [text];
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let tokenIndex = 0;

  while (cursor < text.length) {
    // Backslash escape (including \$ for literal currency)
    if (text[cursor] === "\\" && cursor + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|$]/.test(text[cursor + 1])) {
      nodes.push(text[cursor + 1]);
      cursor += 2;
      continue;
    }

    // Inline image ![alt](src) inside a paragraph — avoid stray `!` or raw base64 text
    if (text[cursor] === "!" && text[cursor + 1] === "[") {
      const closeBracket = findBalancedEnd(text, cursor + 1, "[", "]");
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = findBalancedEnd(text, closeBracket + 1, "(", ")");
        if (closeParen !== -1) {
          const alt = text.slice(cursor + 2, closeBracket).trim();
          const rawDest = text.slice(closeBracket + 2, closeParen).trim();
          const rawUrl = rawDest.startsWith("<") && rawDest.includes(">")
            ? rawDest.slice(1, rawDest.indexOf(">")).trim()
            : rawDest.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim();
          const localTarget = parseLocalLinkRef(rawUrl);
          if (localTarget) {
            const label = alt || localTarget.relativePath.split(/[\\/]/).pop() || localTarget.relativePath;
            if (onOpenFilePath) {
              nodes.push(
                <button
                  key={`${keyPrefix}-imgf-${tokenIndex++}`}
                  type="button"
                  className="agent-renderer-file-ref"
                  title={rawUrl}
                  onClick={() => onOpenFilePath(localTarget)}
                >
                  <code>{label}</code>
                </button>,
              );
            } else {
              nodes.push(
                <code key={`${keyPrefix}-imgc-${tokenIndex++}`} className="agent-renderer-inline-code" title={rawUrl}>
                  {label}
                </code>,
              );
            }
            cursor = closeParen + 1;
            continue;
          }
          const remoteImg = safeImageSrc(rawUrl);
          if (remoteImg) {
            if (handlers.allowRemoteImages) {
              nodes.push(
                <img
                  key={`${keyPrefix}-imgr-${tokenIndex++}`}
                  src={remoteImg}
                  alt={alt}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  className="agent-renderer-inline-img"
                />,
              );
            } else {
              const replacement = handlers.renderBlockedImage?.({ src: remoteImg, alt });
              nodes.push(<Fragment key={`${keyPrefix}-imgb-${tokenIndex++}`}>{replacement ?? (alt || rawUrl)}</Fragment>);
            }
            cursor = closeParen + 1;
            continue;
          }
          const href = safeHref(rawUrl);
          if (href && !href.startsWith("#")) {
            const interceptExternal = Boolean(onOpenExternalUrl && /^https?:\/\//i.test(href));
            nodes.push(
              <a
                key={`${keyPrefix}-imga-${tokenIndex++}`}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="agent-renderer-link"
                onClick={interceptExternal ? (event) => {
                  event.preventDefault();
                  onOpenExternalUrl?.(href);
                } : undefined}
              >
                {alt || rawUrl}
              </a>,
            );
            cursor = closeParen + 1;
            continue;
          }
          nodes.push(
            <code key={`${keyPrefix}-imgd-${tokenIndex++}`} className="agent-renderer-inline-code">
              {alt || "image"}
            </code>,
          );
          cursor = closeParen + 1;
          continue;
        }
      }
    }

    // Inline code (`...`) — auto-links repo file references and live database tables
    if (text[cursor] === "`") {
      let ticks = 1;
      while (text[cursor + ticks] === "`") ticks += 1;
      const fence = "`".repeat(ticks);
      const close = text.indexOf(fence, cursor + ticks);
      if (close !== -1) {
        const code = text.slice(cursor + ticks, close).replace(/^ (.+) $/, "$1");
        const fileTarget = onOpenFilePath ? parseCodeFileRef(code) : null;
        if (fileTarget && onOpenFilePath) {
          nodes.push(
            <button
              key={`${keyPrefix}-f-${tokenIndex++}`}
              type="button"
              className="agent-renderer-file-ref"
              onClick={() => onOpenFilePath(fileTarget)}
            >
              <code>{code}</code>
            </button>,
          );
        } else {
          const tableMatch = onLocateTable ? matchKnownTable(code, tableLookup) : null;
          if (tableMatch && onLocateTable) {
            nodes.push(
              <button
                key={`${keyPrefix}-t-${tokenIndex++}`}
                type="button"
                className="agent-renderer-table-ref"
                title={`${tableMatch.schema}.${tableMatch.name}`}
                onClick={() => onLocateTable(tableMatch)}
              >
                {renderIcon("table")}
                <code>{code}</code>
              </button>,
            );
          } else {
            nodes.push(<code key={`${keyPrefix}-c-${tokenIndex++}`} className="agent-renderer-inline-code">{code}</code>);
          }
        }
        cursor = close + ticks;
        continue;
      }
    }

    // Link [label](url) with balanced brackets and parentheses
    if (text[cursor] === "[") {
      const closeBracket = findBalancedEnd(text, cursor, "[", "]");
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = findBalancedEnd(text, closeBracket + 1, "(", ")");
        if (closeParen !== -1) {
          const label = text.slice(cursor + 1, closeBracket);
          const rawDest = text.slice(closeBracket + 2, closeParen).trim();
          const rawUrl = rawDest.startsWith("<") && rawDest.includes(">")
            ? rawDest.slice(1, rawDest.indexOf(">"))
            : (rawDest.split(/\s+/)[0] ?? "");
          const rawSafeLink = safeHref(rawUrl);
          const href = rawSafeLink?.startsWith("#") && handlers.headingPrefix
            ? `#${handlers.headingPrefix}${rawSafeLink.slice(1)}`
            : rawSafeLink;
          if (href) {
            const external = !href.startsWith("#");
            const interceptExternal = Boolean(external && onOpenExternalUrl && /^https?:\/\//i.test(href));
            nodes.push(
              <a
                key={`${keyPrefix}-a-${tokenIndex++}`}
                href={href}
                target={external ? "_blank" : undefined}
                rel={external ? "noopener noreferrer" : undefined}
                className="agent-renderer-link"
                onClick={interceptExternal ? (event) => {
                  event.preventDefault();
                  onOpenExternalUrl?.(href);
                } : undefined}
              >
                {renderInline(label, `${keyPrefix}-al-${tokenIndex}`, handlers, depth + 1)}
              </a>,
            );
            cursor = closeParen + 1;
            continue;
          }
          const localTarget = parseLocalLinkRef(rawUrl);
          if (localTarget) {
            if (onOpenFilePath) {
              nodes.push(
                <button
                  key={`${keyPrefix}-lf-${tokenIndex++}`}
                  type="button"
                  className="agent-renderer-file-ref"
                  title={rawUrl}
                  onClick={() => onOpenFilePath(localTarget)}
                >
                  <code>{label}</code>
                </button>,
              );
            } else {
              nodes.push(
                <code key={`${keyPrefix}-lc-${tokenIndex++}`} className="agent-renderer-inline-code" title={rawUrl}>
                  {label}
                </code>,
              );
            }
            cursor = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Bold (**...** or word-bounded __...__ to avoid corrupting Python __init__)
    if ((text.startsWith("**", cursor) || text.startsWith("__", cursor)) && cursor + 2 < text.length) {
      const delim = text.slice(cursor, cursor + 2);
      const prevChar = cursor > 0 ? text[cursor - 1] : "";
      const isIntraWordUnderscore = delim === "__" && /[a-zA-Z0-9_]/.test(prevChar);
      if (!isIntraWordUnderscore) {
        const close = text.indexOf(delim, cursor + 2);
        const nextChar = close !== -1 ? (text[close + 2] ?? "") : "";
        const closingIntraWord = delim === "__" && /[a-zA-Z0-9_]/.test(nextChar);
        if (close !== -1 && close > cursor + 2 && !closingIntraWord) {
          nodes.push(
            <strong key={`${keyPrefix}-b-${tokenIndex++}`}>
              {renderInline(text.slice(cursor + 2, close), `${keyPrefix}-bl-${tokenIndex}`, handlers, depth + 1)}
            </strong>,
          );
          cursor = close + 2;
          continue;
        }
      }
    }

    // Strikethrough (~~...~~)
    if (text.startsWith("~~", cursor) && cursor + 2 < text.length) {
      const close = text.indexOf("~~", cursor + 2);
      if (close !== -1 && close > cursor + 2) {
        nodes.push(
          <del key={`${keyPrefix}-d-${tokenIndex++}`}>
            {renderInline(text.slice(cursor + 2, close), `${keyPrefix}-dl-${tokenIndex}`, handlers, depth + 1)}
          </del>,
        );
        cursor = close + 2;
        continue;
      }
    }

    // Inline double-dollar math ($$...$$) inside prose
    if (text.startsWith("$$", cursor) && cursor + 3 < text.length) {
      const closeDouble = text.indexOf("$$", cursor + 2);
      if (closeDouble !== -1 && closeDouble > cursor + 2) {
        const inner = text.slice(cursor + 2, closeDouble).trim();
        if (inner && !inner.includes("\n")) {
          nodes.push(
            <span key={`${keyPrefix}-dm-${tokenIndex++}`} className="agent-renderer-math-inline">
              {inner}
            </span>,
          );
          cursor = closeDouble + 2;
          continue;
        }
      }
      // Avoid falling through to single-$ parsing on a dangling $$
      nodes.push("$$");
      cursor += 2;
      continue;
    }

    // Inline math ($...$, strictly guarding against currency ranges, shell vars, and template literals)
    if (
      text[cursor] === "$"
      && text[cursor + 1] !== "$"
      && text[cursor + 1] !== " "
      && cursor + 2 < text.length
    ) {
      const prevChar = cursor > 0 ? text[cursor - 1] : "";
      if (!/[A-Za-z0-9\\]/.test(prevChar)) {
        let close = -1;
        for (let scan = cursor + 1; scan < text.length; scan += 1) {
          if (text[scan] === "\n") break;
          if (text[scan] === "\\" && scan + 1 < text.length) {
            scan += 1;
            continue;
          }
          if (text[scan] === "$") {
            close = scan;
            break;
          }
        }
        const nextChar = close !== -1 ? (text[close + 1] ?? "") : "";
        if (
          close > cursor + 1
          && text[close - 1] !== " "
          && !/[A-Za-z0-9_{$]/.test(nextChar)
        ) {
          const inner = text.slice(cursor + 1, close);
          const looksLikeCurrencyOrTemplate =
            inner.startsWith("{")
            || /^\d[\d,.]*(?:[kKmMbB%]|[-–~/,+(]|$)/.test(inner);
          if (!looksLikeCurrencyOrTemplate) {
            nodes.push(
              <span key={`${keyPrefix}-m-${tokenIndex++}`} className="agent-renderer-math-inline">
                {inner}
              </span>,
            );
            cursor = close + 1;
            continue;
          }
        }
      }
    }

    // Inline numeric citation badge ([1], [2], etc.; excludes [0], array indexing, and reference links)
    if (handlers.enableCitations && text[cursor] === "[") {
      const prevChar = cursor > 0 ? text[cursor - 1] : "";
      if (!/[A-Za-z0-9_$\])]/.test(prevChar)) {
        const citeMatch = /^\[([1-9]\d?)\](?!\(|\[|:|\.[A-Za-z_]|[A-Za-z0-9_=])/.exec(text.slice(cursor));
        if (citeMatch) {
          nodes.push(
            <sup key={`${keyPrefix}-cite-${tokenIndex++}`} className="agent-renderer-citation">
              {citeMatch[1]}
            </sup>,
          );
          cursor += citeMatch[0].length;
          continue;
        }
      }
    }

    // Italic (*...*)
    if (text[cursor] === "*" && text[cursor + 1] !== "*" && text[cursor + 1] !== " ") {
      const close = text.indexOf("*", cursor + 1);
      if (close !== -1 && close > cursor + 1 && text[close - 1] !== " ") {
        nodes.push(
          <em key={`${keyPrefix}-i-${tokenIndex++}`}>
            {renderInline(text.slice(cursor + 1, close), `${keyPrefix}-il-${tokenIndex}`, handlers, depth + 1)}
          </em>,
        );
        cursor = close + 1;
        continue;
      }
    }

    // Safe GitHub-flavored inline HTML tags & autolinks (<https://...>)
    if (text[cursor] === "<") {
      const slice = text.slice(cursor);

      const brMatch = /^<br\s*\/?>/i.exec(slice);
      if (brMatch) {
        nodes.push(<br key={`${keyPrefix}-br-${tokenIndex++}`} />);
        cursor += brMatch[0].length;
        continue;
      }

      const skipTagMatch = /^<(?:\/?picture|source\b[^>]*|wbr)\s*\/?>/i.exec(slice);
      if (skipTagMatch) {
        cursor += skipTagMatch[0].length;
        continue;
      }

      const imgMatch = /^<img\b([^>]*?)\/?>/i.exec(slice);
      if (imgMatch) {
        const attrs = imgMatch[1] ?? "";
        const rawSrc = readHtmlAttribute(attrs, "src") ?? "";
        const alt = readHtmlAttribute(attrs, "alt") ?? "";
        const src = safeImageSrc(rawSrc);
        if (src && handlers.allowRemoteImages) {
          nodes.push(
            <img
              key={`${keyPrefix}-himg-${tokenIndex++}`}
              src={src}
              alt={alt}
              loading="lazy"
              referrerPolicy="no-referrer"
              className="agent-renderer-inline-img"
            />,
          );
        } else {
          const replacement = src && handlers.renderBlockedImage?.({ src, alt });
          nodes.push(<Fragment key={`${keyPrefix}-himg-${tokenIndex++}`}>{replacement ?? alt}</Fragment>);
        }
        cursor += imgMatch[0].length;
        continue;
      }

      const openTagMatch = /^<(strong|b|em|i|del|s|strike|code|kbd|sub|sup|u|ins|mark|span|a|time|relative-time)(\b[^>]*)?>/i.exec(slice);
      if (openTagMatch && !openTagMatch[0].endsWith("/>")) {
        const tag = openTagMatch[1].toLowerCase();
        const attrs = openTagMatch[2] ?? "";
        const innerStart = cursor + openTagMatch[0].length;
        const closing = findMatchingCloseTag(text, innerStart, tag);
        if (closing) {
          const inner = text.slice(innerStart, closing.contentEnd);
          const key = `${keyPrefix}-html-${tag}-${tokenIndex++}`;
          if (tag === "code") {
            nodes.push(<code key={key} className="agent-renderer-inline-code">{decodeHtmlEntities(inner)}</code>);
          } else if (tag === "relative-time" || tag === "time") {
            const datetime = readHtmlAttribute(attrs, "datetime");
            const trimmedInner = inner.trim();
            const display = datetime && (!trimmedInner || trimmedInner === datetime)
              ? formatInlineTimestamp(datetime)
              : renderInline(inner, `${key}-in`, handlers, depth + 1);
            nodes.push(<time key={key} dateTime={datetime} title={datetime} className="agent-renderer-time">{display}</time>);
          } else if (tag === "a") {
            const rawHref = readHtmlAttribute(attrs, "href") ?? "";
            const rawSafe = safeHref(rawHref);
            const href = rawSafe?.startsWith("#") && handlers.headingPrefix
              ? `#${handlers.headingPrefix}${rawSafe.slice(1)}`
              : rawSafe;
            const children = renderInline(inner, `${key}-in`, handlers, depth + 1);
            if (href) {
              const external = !href.startsWith("#");
              const interceptExternal = Boolean(external && onOpenExternalUrl && /^https?:\/\//i.test(href));
              nodes.push(
                <a
                  key={key}
                  href={href}
                  target={external ? "_blank" : undefined}
                  rel={external ? "noopener noreferrer" : undefined}
                  className="agent-renderer-link"
                  onClick={interceptExternal ? (event) => {
                    event.preventDefault();
                    onOpenExternalUrl?.(href);
                  } : undefined}
                >
                  {children}
                </a>,
              );
            } else {
              nodes.push(<Fragment key={key}>{children}</Fragment>);
            }
          } else {
            const children = renderInline(inner, `${key}-in`, handlers, depth + 1);
            if (tag === "strong" || tag === "b") nodes.push(<strong key={key}>{children}</strong>);
            else if (tag === "em" || tag === "i") nodes.push(<em key={key}>{children}</em>);
            else if (tag === "del" || tag === "s" || tag === "strike") nodes.push(<del key={key}>{children}</del>);
            else if (tag === "kbd") nodes.push(<kbd key={key} className="agent-renderer-kbd">{children}</kbd>);
            else if (tag === "sub") nodes.push(<sub key={key}>{children}</sub>);
            else if (tag === "sup") nodes.push(<sup key={key}>{children}</sup>);
            else if (tag === "u" || tag === "ins") nodes.push(<u key={key}>{children}</u>);
            else if (tag === "mark") nodes.push(<mark key={key}>{children}</mark>);
            else nodes.push(<Fragment key={key}>{children}</Fragment>);
          }
          cursor = closing.tagEnd;
          continue;
        }
      }

      const close = text.indexOf(">", cursor + 1);
      if (close !== -1) {
        const candidate = text.slice(cursor + 1, close);
        const href = safeHref(candidate);
        if (href && !href.startsWith("#")) {
          const interceptExternal = Boolean(onOpenExternalUrl && /^https?:\/\//i.test(href));
          nodes.push(
            <a
              key={`${keyPrefix}-auto-${tokenIndex++}`}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="agent-renderer-link"
              onClick={interceptExternal ? (event) => {
                event.preventDefault();
                onOpenExternalUrl?.(href);
              } : undefined}
            >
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
        const interceptExternal = Boolean(onOpenExternalUrl && /^https?:\/\//i.test(href));
        nodes.push(
          <a
            key={`${keyPrefix}-url-${tokenIndex++}`}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="agent-renderer-link"
            onClick={interceptExternal ? (event) => {
              event.preventDefault();
              onOpenExternalUrl?.(href);
            } : undefined}
          >
            {rawUrl}
          </a>,
        );
        cursor += rawUrl.length;
        continue;
      }
    }

    // Consume plain text until next potential marker
    let next = cursor + 1;
    while (
      next < text.length
      && !/[\\`*_[~$!<]/.test(text[next])
      && !(text[next] === "h" && (text.startsWith("https://", next) || text.startsWith("http://", next)))
    ) {
      next += 1;
    }
    nodes.push(text.slice(cursor, next));
    cursor = next;
  }

  return nodes;
}

function calloutIcon(kind: CalloutKind): "info" | "ai" | "warning" | "error" {
  switch (kind) {
    case "tip":
      return "ai";
    case "warning":
      return "warning";
    case "caution":
      return "error";
    case "important":
    case "note":
    default:
      return "info";
  }
}

interface NestedListGroup {
  ordered: boolean;
  start: number;
  entries: NestedListEntry[];
}

interface NestedListEntry {
  text: string;
  checked?: boolean;
  children: NestedListGroup[];
}

function buildNestedListTree(
  items: ReadonlyArray<{ text: string; checked?: boolean; depth?: number; ordered?: boolean }>,
  rootOrdered: boolean,
  rootStart: number,
): NestedListGroup {
  const root: NestedListGroup = { ordered: rootOrdered, start: rootStart, entries: [] };
  const stack: Array<{ depth: number; group: NestedListGroup }> = [{ depth: 0, group: root }];

  for (const item of items) {
    const depth = Math.max(0, item.depth ?? 0);
    const ordered = item.ordered ?? rootOrdered;
    while (stack.length > 1 && depth < stack[stack.length - 1].depth) {
      stack.pop();
    }
    const top = stack[stack.length - 1];
    if (depth > top.depth) {
      const parentEntry = top.group.entries[top.group.entries.length - 1];
      if (parentEntry) {
        const lastChild = parentEntry.children[parentEntry.children.length - 1];
        if (lastChild && lastChild.ordered === ordered) {
          const entry: NestedListEntry = { text: item.text, checked: item.checked, children: [] };
          lastChild.entries.push(entry);
          stack.push({ depth, group: lastChild });
          continue;
        }
        const childGroup: NestedListGroup = {
          ordered,
          start: 1,
          entries: [{ text: item.text, checked: item.checked, children: [] }],
        };
        parentEntry.children.push(childGroup);
        stack.push({ depth, group: childGroup });
        continue;
      }
    } else if (depth === top.depth && top.group.ordered !== ordered && stack.length > 1) {
      stack.pop();
      const parentTop = stack[stack.length - 1];
      const parentEntry = parentTop.group.entries[parentTop.group.entries.length - 1];
      if (parentEntry) {
        const siblingGroup: NestedListGroup = {
          ordered,
          start: 1,
          entries: [{ text: item.text, checked: item.checked, children: [] }],
        };
        parentEntry.children.push(siblingGroup);
        stack.push({ depth, group: siblingGroup });
        continue;
      }
    }
    top.group.entries.push({ text: item.text, checked: item.checked, children: [] });
  }

  return root;
}

function renderListGroup(
  group: NestedListGroup,
  keyPrefix: string,
  handlers: InlineHandlers,
  nested = false,
): ReactNode {
  const ListTag = group.ordered ? "ol" : "ul";
  return (
    <ListTag
      key={keyPrefix}
      className={`agent-renderer-list ${group.ordered ? "agent-renderer-list--ordered" : ""} ${nested ? "agent-renderer-list--nested" : ""}`}
      start={group.ordered && group.start !== 1 ? group.start : undefined}
    >
      {group.entries.map((entry, idx) => (
        <li
          key={`${keyPrefix}-li-${idx}`}
          className={entry.checked !== undefined ? "agent-renderer-task-item" : undefined}
        >
          <span className="agent-renderer-list-item-row">
            {entry.checked !== undefined && (
              handlers.useNativeCheckboxes ? (
                <input
                  type="checkbox"
                  className="agent-renderer-task-input"
                  checked={entry.checked}
                  readOnly
                  tabIndex={-1}
                  aria-hidden="true"
                />
              ) : (
                <span
                  className="agent-renderer-task-box"
                  data-checked={entry.checked ? "true" : "false"}
                  aria-hidden="true"
                >
                  {entry.checked && handlers.renderIcon("check")}
                </span>
              )
            )}
            <span>{renderInline(entry.text, `${keyPrefix}-it-${idx}`, handlers)}</span>
          </span>
          {entry.children.map((child, childIdx) =>
            renderListGroup(child, `${keyPrefix}-li-${idx}-c-${childIdx}`, handlers, true),
          )}
        </li>
      ))}
    </ListTag>
  );
}

function renderBlock(
  block: AgentDocBlock,
  index: number,
  onCopy: (text: string) => void,
  handlers: InlineHandlers,
  onOpenSqlInQuery: AgentContentCanvasProps["onOpenSqlInQuery"],
  onRunInTerminal: AgentContentCanvasProps["onRunInTerminal"],
  calloutLabels: Record<CalloutKind, string>,
  disclosureLabels: { thinking: string; details: string },
  worktreePath: string | null | undefined,
  nestingDepth = 0,
): ReactNode {
  const key = `b-${index}`;
  switch (block.type) {
    case "heading": {
      const Tag = `h${block.level}` as const;
      const slug = (handlers.generateHeadingIds || handlers.headingPrefix) ? slugifyHeading(block.text) : "";
      const id = slug ? `${handlers.headingPrefix ?? ""}${slug}` : undefined;
      return (
        <Tag key={key} id={id} className={`agent-renderer-h agent-renderer-h${block.level}`}>
          {renderInline(block.text, key, handlers)}
        </Tag>
      );
    }
    case "paragraph":
      return (
        <p key={key} className="agent-renderer-p">
          {block.lines.map((line, lineIdx) => (
            <Fragment key={`${key}-l-${lineIdx}`}>
              {lineIdx > 0 && <br />}
              {renderInline(line.replace(/(?: {2,}|\\)$/, ""), `${key}-${lineIdx}`, handlers)}
            </Fragment>
          ))}
        </p>
      );
    case "code":
      return (
        <CodeBlockCard
          key={key}
          language={block.language}
          code={block.code}
          unclosed={block.unclosed}
          onCopy={onCopy}
          onOpenSqlInQuery={onOpenSqlInQuery}
          onRunInTerminal={onRunInTerminal}
        />
      );
    case "diff":
      return (
        <CodeBlockCard
          key={key}
          language="diff"
          code={block.code}
          unclosed={block.unclosed}
          isDiff
          onCopy={onCopy}
        />
      );
    case "diagram":
      return (
        <DiagramBlockCard
          key={key}
          code={block.code}
          unclosed={block.unclosed}
          onCopy={onCopy}
        />
      );
    case "image":
      if (!handlers.allowRemoteImages && /^https?:\/\//i.test(block.src.trim())) {
        const src = safeImageSrc(block.src);
        const replacement = src && handlers.renderBlockedImage?.({ src, alt: block.alt });
        return (
          <p key={key} className="agent-renderer-p">
            {replacement ?? (block.alt || block.src)}
          </p>
        );
      }
      return (
        <ImageBlockCard
          key={key}
          alt={block.alt}
          src={block.src}
          worktreePath={worktreePath}
          onOpenFilePath={handlers.onOpenFilePath}
        />
      );
    case "math":
      return (
        <div key={key} className="agent-renderer-math-block">
          <code>{block.expression}</code>
        </div>
      );
    case "disclosure": {
      const label = block.summary
        || (block.kind === "thinking" ? disclosureLabels.thinking : disclosureLabels.details);
      const renderedBody = block.body
        ? block.kind === "details" && nestingDepth < 6
          ? parseAgentDocument(block.body).map((nestedBlock, nestedIdx) =>
              renderBlock(
                nestedBlock,
                nestedIdx,
                onCopy,
                handlers,
                onOpenSqlInQuery,
                onRunInTerminal,
                calloutLabels,
                disclosureLabels,
                worktreePath,
                nestingDepth + 1,
              ),
            )
          : block.body
              .split(/\n{2,}/)
              .map((para) => para.trim())
              .filter(Boolean)
              .map((para, paraIdx) => (
                <p key={`${key}-db-${paraIdx}`}>
                  {para.split("\n").map((line, lineIdx) => (
                    <Fragment key={`${key}-dbl-${paraIdx}-${lineIdx}`}>
                      {lineIdx > 0 && <br />}
                      {renderInline(line, `${key}-di-${paraIdx}-${lineIdx}`, handlers)}
                    </Fragment>
                  ))}
                </p>
              ))
        : null;
      return (
        <details
          key={key}
          className="agent-renderer-disclosure"
          data-kind={block.kind}
          open={block.defaultOpen || block.unclosed || undefined}
        >
          <summary className="agent-renderer-disclosure-summary">
            <span>{renderInline(label, `${key}-sum`, handlers)}</span>
          </summary>
          {renderedBody && (
            <div className="agent-renderer-disclosure-body">
              {renderedBody}
            </div>
          )}
        </details>
      );
    }
    case "callout":
      return (
        <aside key={key} className="agent-renderer-callout" data-kind={block.kind}>
          <div className="agent-renderer-callout-head">
            {handlers.renderIcon(calloutIcon(block.kind))}
            <span>{calloutLabels[block.kind]}</span>
          </div>
          {block.lines.length > 0 && (
            <div className="agent-renderer-callout-body">
              {block.lines.map((line, lineIdx) => (
                <p key={`${key}-cl-${lineIdx}`}>
                  {renderInline(line, `${key}-c-${lineIdx}`, handlers)}
                </p>
              ))}
            </div>
          )}
        </aside>
      );
    case "blockquote":
      return (
        <blockquote key={key} className="agent-renderer-quote">
          {block.lines.map((line, lineIdx) => (
            <p key={`${key}-q-${lineIdx}`}>
              {renderInline(line, `${key}-ql-${lineIdx}`, handlers)}
            </p>
          ))}
        </blockquote>
      );
    case "list": {
      const tree = buildNestedListTree(block.items, block.ordered, block.start);
      return renderListGroup(tree, key, handlers);
    }
    case "table":
      return (
        <div key={key} className="agent-renderer-table-wrap">
          <table className="agent-renderer-table">
            <thead>
              <tr>
                {block.headers.map((header, hIdx) => (
                  <th key={`${key}-th-${hIdx}`} style={{ textAlign: block.alignments[hIdx] ?? "left" }}>
                    {renderInline(header, `${key}-h-${hIdx}`, handlers)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rIdx) => (
                <tr key={`${key}-tr-${rIdx}`}>
                  {block.headers.map((_, cIdx) => (
                    <td key={`${key}-td-${rIdx}-${cIdx}`} style={{ textAlign: block.alignments[cIdx] ?? "left" }}>
                      {renderInline(row[cIdx] ?? "", `${key}-d-${rIdx}-${cIdx}`, handlers)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "hr":
      return <hr key={key} className="agent-renderer-hr" />;
    default:
      return null;
  }
}

export function AgentContentCanvas({
  text,
  isStreaming = false,
  onCopy,
  onOpenFilePath,
  onOpenExternalUrl,
  knownTables,
  onLocateTable,
  onOpenSqlInQuery,
  onRunInTerminal,
  worktreePath,
  allowRemoteImages = true,
  renderBlockedImage,
  headingPrefix,
  generateHeadingIds = false,
  enableCitations = true,
  useNativeCheckboxes = false,
  useHostExternalUrl = true,
  className,
}: AgentContentCanvasProps) {
  const { messages, renderIcon, openExternalUrl } = useAgentRendererHost();
  const effectiveOpenExternalUrl = onOpenExternalUrl ?? (useHostExternalUrl ? openExternalUrl : undefined);
  const blocks = useMemo(() => parseAgentDocument(text), [text]);
  const tableLookup = useMemo(() => buildTableLookup(knownTables), [knownTables]);
  const handlers = useMemo<InlineHandlers>(
    () => ({
      onOpenFilePath,
      onOpenExternalUrl: effectiveOpenExternalUrl,
      onLocateTable,
      tableLookup,
      renderIcon,
      allowRemoteImages,
      renderBlockedImage,
      headingPrefix,
      generateHeadingIds,
      enableCitations,
      useNativeCheckboxes,
    }),
    [
      allowRemoteImages,
      effectiveOpenExternalUrl,
      enableCitations,
      generateHeadingIds,
      headingPrefix,
      onLocateTable,
      onOpenFilePath,
      renderIcon,
      renderBlockedImage,
      tableLookup,
      useNativeCheckboxes,
    ],
  );
  const calloutLabels: Record<CalloutKind, string> = messages.callout;
  const disclosureLabels = useMemo(() => ({
    thinking: messages.thoughtSummary,
    details: messages.detailsSummary,
  }), [messages.detailsSummary, messages.thoughtSummary]);

  return (
    <div
      className={className ? `agent-renderer ${className}` : "agent-renderer"}
      data-streaming={isStreaming ? "true" : "false"}
    >
      {blocks.map((block, index) =>
        renderBlock(
          block,
          index,
          onCopy,
          handlers,
          onOpenSqlInQuery,
          onRunInTerminal,
          calloutLabels,
          disclosureLabels,
          worktreePath,
        ),
      )}
      {isStreaming && <span className="agent-renderer-caret" aria-hidden="true" />}
    </div>
  );
}
