import { Fragment, useMemo, type ReactNode } from "react";
import { useI18n } from "../../../i18n";
import { ActionIcon } from "../../ActionIcon";
import { parseAgentDocument, type AgentDocBlock, type CalloutKind } from "./block-parser";
import { CodeBlockCard } from "./CodeBlockCard";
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
  knownTables?: readonly AgentTableRef[];
  onLocateTable?: (table: AgentTableRef) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string) => void;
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

interface InlineHandlers {
  onOpenFilePath?: AgentContentCanvasProps["onOpenFilePath"];
  onLocateTable?: AgentContentCanvasProps["onLocateTable"];
  tableLookup: TableLookup | null;
}

function renderInline(
  text: string,
  keyPrefix: string,
  handlers: InlineHandlers,
  depth = 0,
): ReactNode[] {
  const { onOpenFilePath, onLocateTable, tableLookup } = handlers;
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
                <ActionIcon name="table" />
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
          const href = safeHref(rawUrl);
          if (href) {
            nodes.push(
              <a
                key={`${keyPrefix}-a-${tokenIndex++}`}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="agent-renderer-link"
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

    // Consume plain text until next potential marker
    let next = cursor + 1;
    while (next < text.length && !/[\\`*_[~]/.test(text[next])) {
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

function renderBlock(
  block: AgentDocBlock,
  index: number,
  onCopy: (text: string) => void,
  handlers: InlineHandlers,
  onOpenSqlInQuery: AgentContentCanvasProps["onOpenSqlInQuery"],
  onRunInTerminal: AgentContentCanvasProps["onRunInTerminal"],
  calloutLabels: Record<CalloutKind, string>,
): ReactNode {
  const key = `b-${index}`;
  switch (block.type) {
    case "heading": {
      const Tag = `h${block.level}` as const;
      return (
        <Tag key={key} className={`agent-renderer-h agent-renderer-h${block.level}`}>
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
              {renderInline(line.replace(/\s{2,}$/, ""), `${key}-${lineIdx}`, handlers)}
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
    case "callout":
      return (
        <aside key={key} className="agent-renderer-callout" data-kind={block.kind}>
          <div className="agent-renderer-callout-head">
            <ActionIcon name={calloutIcon(block.kind)} />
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
      const ListTag = block.ordered ? "ol" : "ul";
      return (
        <ListTag
          key={key}
          className={`agent-renderer-list ${block.ordered ? "agent-renderer-list--ordered" : ""}`}
          start={block.ordered && block.start !== 1 ? block.start : undefined}
        >
          {block.items.map((item, itemIdx) => (
            <li
              key={`${key}-li-${itemIdx}`}
              className={item.checked !== undefined ? "agent-renderer-task-item" : undefined}
            >
              {item.checked !== undefined && (
                <span
                  className="agent-renderer-task-box"
                  data-checked={item.checked ? "true" : "false"}
                  aria-hidden="true"
                >
                  {item.checked && <ActionIcon name="check" />}
                </span>
              )}
              <span>{renderInline(item.text, `${key}-it-${itemIdx}`, handlers)}</span>
            </li>
          ))}
        </ListTag>
      );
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
  knownTables,
  onLocateTable,
  onOpenSqlInQuery,
  onRunInTerminal,
  className,
}: AgentContentCanvasProps) {
  const { t } = useI18n();
  const blocks = useMemo(() => parseAgentDocument(text), [text]);
  const tableLookup = useMemo(() => buildTableLookup(knownTables), [knownTables]);
  const handlers = useMemo<InlineHandlers>(
    () => ({ onOpenFilePath, onLocateTable, tableLookup }),
    [onLocateTable, onOpenFilePath, tableLookup],
  );
  const calloutLabels: Record<CalloutKind, string> = useMemo(() => ({
    note: t("agentsWorkspace.renderer.callout.note"),
    tip: t("agentsWorkspace.renderer.callout.tip"),
    important: t("agentsWorkspace.renderer.callout.important"),
    warning: t("agentsWorkspace.renderer.callout.warning"),
    caution: t("agentsWorkspace.renderer.callout.caution"),
  }), [t]);

  return (
    <div
      className={className ? `agent-renderer ${className}` : "agent-renderer"}
      data-streaming={isStreaming ? "true" : "false"}
    >
      {blocks.map((block, index) =>
        renderBlock(block, index, onCopy, handlers, onOpenSqlInQuery, onRunInTerminal, calloutLabels),
      )}
      {isStreaming && <span className="agent-renderer-caret" aria-hidden="true" />}
    </div>
  );
}
