import { Fragment, useMemo, type ReactNode } from "react";
import { useI18n } from "../../../i18n";
import { ActionIcon } from "../../ActionIcon";
import { parseAgentDocument, type AgentDocBlock, type CalloutKind } from "./block-parser";
import { CodeBlockCard } from "./CodeBlockCard";
import "./agent-renderer.css";

const MAX_INLINE_DEPTH = 6;

const FILE_REF_RE = /^([a-zA-Z0-9_@.-]+(?:\/[a-zA-Z0-9_@.-]+)+\.[a-zA-Z0-9]{1,10})(?::(\d+)(?::(\d+))?)?$/;
const LOCAL_LINK_REF_RE = /^(?:file:\/\/)?((?:\/|[a-zA-Z]:[\\/]|[a-zA-Z0-9_@.-]+\/)[^\s#?]+\.[a-zA-Z0-9]{1,10})(?:(?::|#L)(\d+)(?::(\d+))?)?$/;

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

function matchKnownTable(raw: string, lookup: TableLookup | null): AgentTableRef | null {
  if (!lookup) return null;
  const cleaned = raw.trim().replace(/^["`[]|["`\]]$/g, "").replace(/["`[\]]/g, "");
  if (!cleaned || cleaned.includes("/") || cleaned.includes(" ") || cleaned.includes(":")) return null;
  const lower = cleaned.toLowerCase();
  if (lower.includes(".")) {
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
        const fileMatch = onOpenFilePath ? FILE_REF_RE.exec(code.trim()) : null;
        if (fileMatch && onOpenFilePath) {
          const relativePath = fileMatch[1];
          const line = fileMatch[2] ? Number.parseInt(fileMatch[2], 10) : undefined;
          const column = fileMatch[3] ? Number.parseInt(fileMatch[3], 10) : undefined;
          nodes.push(
            <button
              key={`${keyPrefix}-f-${tokenIndex++}`}
              type="button"
              className="agent-renderer-file-ref"
              onClick={() => onOpenFilePath({ relativePath, line, column })}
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

    // Link [label](url)
    if (text[cursor] === "[") {
      const closeBracket = text.indexOf("]", cursor + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(cursor + 1, closeBracket);
          const rawUrl = text.slice(closeBracket + 2, closeParen).split(/\s+/)[0] ?? "";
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
          const localMatch = LOCAL_LINK_REF_RE.exec(rawUrl);
          if (localMatch) {
            const relativePath = localMatch[1];
            const line = localMatch[2] ? Number.parseInt(localMatch[2], 10) : undefined;
            const column = localMatch[3] ? Number.parseInt(localMatch[3], 10) : undefined;
            if (onOpenFilePath) {
              nodes.push(
                <button
                  key={`${keyPrefix}-lf-${tokenIndex++}`}
                  type="button"
                  className="agent-renderer-file-ref"
                  title={rawUrl}
                  onClick={() => onOpenFilePath({ relativePath, line, column })}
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

    // Bold (**...** or __...__)
    if ((text.startsWith("**", cursor) || text.startsWith("__", cursor)) && cursor + 2 < text.length) {
      const delim = text.slice(cursor, cursor + 2);
      const close = text.indexOf(delim, cursor + 2);
      if (close !== -1 && close > cursor + 2) {
        nodes.push(
          <strong key={`${keyPrefix}-b-${tokenIndex++}`}>
            {renderInline(text.slice(cursor + 2, close), `${keyPrefix}-bl-${tokenIndex}`, handlers, depth + 1)}
          </strong>,
        );
        cursor = close + 2;
        continue;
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
