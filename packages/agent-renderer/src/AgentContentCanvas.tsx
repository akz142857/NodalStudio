import { parser, Strikethrough } from "@lezer/markdown";
import { Fragment, useId, useMemo, type ReactNode } from "react";
import { AgentLink, agentLinkTarget } from "./AgentLink";
import { markdownReferenceKey, parseAgentMarkdown, type AgentDocBlock, type CalloutKind } from "./block-parser";
import { CodeBlockCard } from "./CodeBlockCard";
import { DiagramBlockCard } from "./DiagramBlockCard";
import { useAgentRendererHost, type RendererIconName } from "./host-adapter";
import { ImageBlockCard, canPreviewImage } from "./ImageBlockCard";
import "./agent-renderer.css";

const MAX_INLINE_DEPTH = 6;
const inlineParser = parser.configure(Strikethrough);
const emphasisTags = { Emphasis: "em", StrongEmphasis: "strong", Strikethrough: "del" } as const;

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
  /** Optional document host resolves relative references within its own folder grant. */
  renderDocumentRef?: (ref: { href: string; label: string; image: boolean }) => ReactNode;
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
  const entities: Record<string, string> = { amp: "&", quot: "\"", apos: "'", lt: "<", gt: ">", nbsp: "\u00a0" };
  return raw.replace(/&(amp|quot|apos|lt|gt|nbsp|#[0-9]{1,7}|#x[a-f0-9]{1,6});/giu, (_, name: string) => {
    const entity = name.toLowerCase();
    if (!entity.startsWith("#")) return entities[entity];
    const hex = entity.startsWith("#x");
    const point = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : "\ufffd";
  });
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
  allowLocalImages: boolean;
  worktreePath?: string | null;
  allowRemoteImages: boolean;
  renderDocumentRef?: AgentContentCanvasProps["renderDocumentRef"];
  renderBlockedImage?: AgentContentCanvasProps["renderBlockedImage"];
  headingPrefix?: string;
  generateHeadingIds: boolean;
  enableCitations: boolean;
  useNativeCheckboxes: boolean;
  streaming: boolean;
  links: ReadonlyMap<string, string>;
  footnotes: ReadonlyMap<string, number>;
  footnotePrefix: string;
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
  const syntax = new Map(inlineParser.parseInline(text, 0).map((node) => [
    node.from, { end: node.to, type: inlineParser.nodeSet.types[node.type].name },
  ]));
  let cursor = 0;
  let tokenIndex = 0;

  while (cursor < text.length) {
    const token = syntax.get(cursor);
    if (token?.type === "HardBreak") {
      nodes.push(<br key={`${keyPrefix}-break-${tokenIndex++}`} />);
      cursor = token.end;
      continue;
    }
    if (text[cursor] === "\n") {
      nodes.push(" ");
      cursor += 1;
      continue;
    }
    if (token && Object.hasOwn(emphasisTags, token.type)) {
      const Tag = emphasisTags[token.type as keyof typeof emphasisTags];
      const count = Tag === "em" ? 1 : 2;
      const key = `${keyPrefix}-${Tag}-${tokenIndex++}`;
      nodes.push(<Tag key={key}>{renderInline(text.slice(cursor + count, token.end - count), key, handlers, depth + 1)}</Tag>);
      cursor = token.end;
      continue;
    }
    if (text.startsWith("<!--", cursor)) {
      const end = text.indexOf("-->", cursor + 4);
      if (end >= 0) {
        cursor = end + 3;
        continue;
      }
    }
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
          if (handlers.renderDocumentRef) {
            nodes.push(<Fragment key={tokenIndex++}>{handlers.renderDocumentRef({ href: rawUrl, label: alt, image: true })}</Fragment>);
            cursor = closeParen + 1;
            continue;
          }
          if (canPreviewImage(rawUrl, handlers.allowLocalImages)) {
            nodes.push(<ImageBlockCard key={`${keyPrefix}-img-${tokenIndex++}`} inline alt={alt}
              src={rawUrl} worktreePath={handlers.worktreePath} onOpenFilePath={onOpenFilePath} />);
            cursor = closeParen + 1;
            continue;
          }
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
          const target = agentLinkTarget(rawUrl);
          if (target && !target.href.startsWith("#")) {
            nodes.push(
              <AgentLink key={`${keyPrefix}-imga-${tokenIndex++}`} target={target} onOpenExternalUrl={onOpenExternalUrl}>
                {alt || rawUrl}
              </AgentLink>,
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
    if (text[cursor] === "`" && token?.type === "InlineCode") {
      let ticks = 1;
      while (text[cursor + ticks] === "`") ticks += 1;
      const close = token.end - ticks;
      if (close !== -1) {
        const code = text.slice(cursor + ticks, close).replace(/\n/gu, " ").replace(/^ (?=.*\S)(.*) $/u, "$1");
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

    // Inline links, reference-style links, and footnote references.
    if (text[cursor] === "[") {
      const closeBracket = findBalancedEnd(text, cursor, "[", "]");
      if (closeBracket !== -1) {
        const label = text.slice(cursor + 1, closeBracket);
        const next = text[closeBracket + 1];
        const closeParen = next === "(" ? findBalancedEnd(text, closeBracket + 1, "(", ")") : -1;
        const refEnd = next === "[" ? findBalancedEnd(text, closeBracket + 1, "[", "]") : -1;
        const reference = markdownReferenceKey(refEnd >= 0 ? text.slice(closeBracket + 2, refEnd) || label : label);
        const footnote = reference.startsWith("^") && next !== "(" && refEnd < 0
          ? handlers.footnotes.get(reference.slice(1)) : undefined;
        if (footnote !== undefined) {
          nodes.push(<sup key={`${keyPrefix}-footnote-${tokenIndex++}`} className="agent-renderer-citation">
            <a href={`#${handlers.footnotePrefix}-${footnote}`} role="doc-noteref">{footnote}</a>
          </sup>);
          cursor = closeBracket + 1;
          continue;
        }
        const rawDest = closeParen < 0 ? handlers.links.get(reference) : text.slice(closeBracket + 2, closeParen).trim();
        if (rawDest !== undefined) {
          const end = Math.max(closeParen, refEnd, closeBracket) + 1;
          const rawUrl = decodeHtmlEntities(rawDest.startsWith("<") && rawDest.includes(">")
            ? rawDest.slice(1, rawDest.indexOf(">"))
            : closeParen < 0 ? rawDest : (rawDest.split(/\s+/u)[0] ?? ""));
          if (handlers.renderDocumentRef && !/^https?:\/\//i.test(rawUrl)) {
            nodes.push(<Fragment key={tokenIndex++}>{handlers.renderDocumentRef({ href: rawUrl, label, image: false })}</Fragment>);
            cursor = end;
            continue;
          }
          const target = agentLinkTarget(rawUrl, handlers.headingPrefix);
          if (target) {
            nodes.push(
              <AgentLink key={`${keyPrefix}-a-${tokenIndex++}`} target={target} onOpenExternalUrl={onOpenExternalUrl}>
                {renderInline(label, `${keyPrefix}-al-${tokenIndex}`, handlers, depth + 1)}
              </AgentLink>,
            );
            cursor = end;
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
          } else {
            nodes.push(<Fragment key={`${keyPrefix}-label-${tokenIndex++}`}>{label}</Fragment>);
          }
          cursor = end;
          continue;
        }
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
            const target = agentLinkTarget(rawHref, handlers.headingPrefix);
            const children = renderInline(inner, `${key}-in`, handlers, depth + 1);
            if (target) {
              nodes.push(<AgentLink key={key} target={target} onOpenExternalUrl={onOpenExternalUrl}>{children}</AgentLink>);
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
        const target = agentLinkTarget(candidate);
        if (target && !target.href.startsWith("#")) {
          nodes.push(
            <AgentLink key={`${keyPrefix}-auto-${tokenIndex++}`} target={target} onOpenExternalUrl={onOpenExternalUrl}>
              {target.review ? target.href : candidate}
            </AgentLink>,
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
      const target = agentLinkTarget(rawUrl);
      if (target && !target.href.startsWith("#")) {
        nodes.push(
          <AgentLink key={`${keyPrefix}-url-${tokenIndex++}`} target={target} onOpenExternalUrl={onOpenExternalUrl}>{rawUrl}</AgentLink>,
        );
        cursor += rawUrl.length;
        continue;
      }
    }

    // Consume plain text until next potential marker
    let next = cursor + 1;
    while (
      next < text.length
      && !syntax.has(next)
      && !/[\\`*_[~$!<\n]/.test(text[next])
      && !(text[next] === "h" && (text.startsWith("https://", next) || text.startsWith("http://", next)))
    ) {
      next += 1;
    }
    nodes.push(decodeHtmlEntities(text.slice(cursor, next)));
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
  const renderNested = (block: AgentDocBlock, index: number) => renderBlock(
    block, index, onCopy, handlers, onOpenSqlInQuery, onRunInTerminal, calloutLabels, disclosureLabels, worktreePath, nestingDepth + 1,
  );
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
          {renderInline(block.lines.join("\n"), key, handlers)}
        </p>
      );
    case "code":
      return (
        <CodeBlockCard
          key={key}
          language={block.language}
          code={block.code}
          unclosed={block.unclosed}
          isStreaming={handlers.streaming}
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
          isStreaming={handlers.streaming}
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
      if (handlers.renderDocumentRef) {
        return <p key={key}>{handlers.renderDocumentRef({ href: block.src, label: block.alt, image: true })}</p>;
      }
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
        ? block.blocks
          ? block.blocks.map(renderNested)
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
              {block.blocks ? block.blocks.map(renderNested) : <p>{renderInline(block.lines.join("\n"), key, handlers)}</p>}
            </div>
          )}
        </aside>
      );
    case "blockquote":
      return (
        <blockquote key={key} className="agent-renderer-quote">
          {block.blocks.map(renderNested)}
        </blockquote>
      );
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      return (
        <Tag key={key} start={block.ordered && block.start !== 1 ? block.start : undefined}
          className={`agent-renderer-list ${block.ordered ? "agent-renderer-list--ordered" : ""} ${nestingDepth ? "agent-renderer-list--nested" : ""}`}>
          {block.items.map((item, index) => {
            const first = item.blocks?.[0];
            const text = first?.type === "paragraph" ? first.lines.join("\n") : first ? "" : item.text;
            const children = first?.type === "paragraph" ? item.blocks?.slice(1) : item.blocks;
            return <li key={index} className={item.checked !== undefined ? "agent-renderer-task-item" : undefined}>
              {(text || item.checked !== undefined) && <span className="agent-renderer-list-item-row">
                {item.checked !== undefined && (handlers.useNativeCheckboxes
                  ? <input type="checkbox" className="agent-renderer-task-input" checked={item.checked} readOnly tabIndex={-1} aria-hidden="true" />
                  : <span className="agent-renderer-task-box" data-checked={item.checked} aria-hidden="true">
                    {item.checked && handlers.renderIcon("check")}
                  </span>)}
                <span>{renderInline(text, `${key}-it-${index}`, handlers)}</span>
              </span>}
              {children?.map(renderNested)}
            </li>;
          })}
        </Tag>
      );
    }
    case "table":
      return (
        <div key={key} className="agent-renderer-table-wrap">
          <table className="agent-renderer-table">
            <thead>
              <tr>
                {block.headers.map((header, hIdx) => (
                  <th key={`${key}-th-${hIdx}`} scope="col" style={{ textAlign: block.alignments[hIdx] ?? "left" }}>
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
  renderDocumentRef,
  renderBlockedImage,
  headingPrefix,
  generateHeadingIds = false,
  enableCitations = true,
  useNativeCheckboxes = false,
  useHostExternalUrl = true,
  className,
}: AgentContentCanvasProps) {
  const { messages, renderIcon, openExternalUrl, resolveLocalImage } = useAgentRendererHost();
  const effectiveOpenExternalUrl = onOpenExternalUrl ?? (useHostExternalUrl ? openExternalUrl : undefined);
  const document = useMemo(() => parseAgentMarkdown(text), [text]);
  const footnotePrefix = `agent-note-${useId()}`;
  const footnotes = useMemo(() => new Map([...document.footnotes.keys()].map((key, index) => [key, index + 1])), [document]);
  const tableLookup = useMemo(() => buildTableLookup(knownTables), [knownTables]);
  const handlers = useMemo<InlineHandlers>(
    () => ({
      onOpenFilePath,
      onOpenExternalUrl: effectiveOpenExternalUrl,
      onLocateTable,
      tableLookup,
      renderIcon,
      allowLocalImages: Boolean(resolveLocalImage),
      worktreePath,
      allowRemoteImages,
      renderDocumentRef,
      renderBlockedImage,
      headingPrefix,
      generateHeadingIds,
      enableCitations,
      useNativeCheckboxes,
      streaming: isStreaming,
      links: document.links,
      footnotes,
      footnotePrefix,
    }),
    [
      allowRemoteImages,
      effectiveOpenExternalUrl,
      document.links,
      enableCitations,
      generateHeadingIds,
      footnotes,
      footnotePrefix,
      headingPrefix,
      isStreaming,
      onLocateTable,
      onOpenFilePath,
      renderIcon,
      renderDocumentRef,
      renderBlockedImage,
      resolveLocalImage,
      tableLookup,
      worktreePath,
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
      {document.blocks.map((block, index) =>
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
      {footnotes.size > 0 && <ol className="agent-renderer-footnotes" role="doc-endnotes">
        {[...document.footnotes].map(([label, blocks]) => (
          <li key={label} id={`${footnotePrefix}-${footnotes.get(label)}`}>
            {blocks.map((block, index) =>
              renderBlock(block, index, onCopy, handlers, onOpenSqlInQuery, onRunInTerminal, calloutLabels, disclosureLabels, worktreePath),
            )}
          </li>
        ))}
      </ol>}
      {isStreaming && <span className="agent-renderer-caret" aria-hidden="true" />}
    </div>
  );
}
