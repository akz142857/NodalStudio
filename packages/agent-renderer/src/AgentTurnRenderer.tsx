import { useId, useState } from "react";
import { AgentContentCanvas, type AgentTableRef } from "./AgentContentCanvas";
import { useAgentRendererHost } from "./host-adapter";
import { formatTurnDuration, type AgentMessageBlock } from "./message-blocks";

function ThinkingBlock({
  text,
  streaming,
  durationMs,
}: {
  text: string;
  streaming: boolean;
  durationMs: number | null;
}) {
  const { messages, renderIcon } = useAgentRendererHost();
  const bodyId = useId();
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const expanded = userExpanded ?? streaming;
  const durationLabel = formatTurnDuration(durationMs);

  return (
    <div className="agent-thinking-block" data-streaming={streaming ? "true" : "false"}>
      <button
        type="button"
        className="agent-thinking-toggle"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setUserExpanded((prev) => !(prev ?? streaming))}
      >
        <span className="agent-thinking-dot" aria-hidden="true" />
        <span className="agent-thinking-label">
          {streaming
            ? messages.thinkingStreaming
            : durationLabel
              ? messages.thoughtFor(durationLabel)
              : messages.thoughtSummary}
        </span>
        <span className="agent-thinking-chevron" data-open={expanded ? "true" : "false"} aria-hidden="true">
          {renderIcon("chevronDown")}
        </span>
      </button>
      {expanded && (
        <div id={bodyId} className="agent-thinking-body">
          <p>{text}</p>
        </div>
      )}
    </div>
  );
}

export interface AgentTurnRendererProps {
  blocks: readonly AgentMessageBlock[];
  onCopy: (text: string) => void;
  onOpenFilePath?: (target: { relativePath: string; line?: number; column?: number }) => void;
  knownTables?: readonly AgentTableRef[];
  onLocateTable?: (table: AgentTableRef) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string) => void;
  worktreePath?: string | null;
  markdownClassName?: string;
}

/**
 * Unified turn block renderer backed by the AgentMessageBlock registry.
 * Renders thinking traces, persistent tool activity, rich markdown/diagrams/images,
 * and structured errors in one consistent flat surface.
 */
export function AgentTurnRenderer({
  blocks,
  onCopy,
  onOpenFilePath,
  knownTables,
  onLocateTable,
  onOpenSqlInQuery,
  onRunInTerminal,
  worktreePath,
  markdownClassName,
}: AgentTurnRendererProps) {
  const { renderToolTrace } = useAgentRendererHost();
  const turnId = useId();
  const typeCounters: Record<AgentMessageBlock["type"], number> = {
    thinking: 0,
    tool_trace: 0,
    markdown: 0,
    error: 0,
  };

  return (
    <>
      {blocks.map((block) => {
        const occ = typeCounters[block.type];
        typeCounters[block.type] = occ + 1;
        const key = block.type === "markdown" && block.id ? `markdown-item-${block.id}` : `${block.type}-${occ}`;
        switch (block.type) {
          case "thinking":
            return (
              <ThinkingBlock
                key={key}
                text={block.text}
                streaming={block.streaming}
                durationMs={block.durationMs}
              />
            );
          case "tool_trace":
            return <div key={key}>{renderToolTrace(block.tools, block.running, block.activities)}</div>;
          case "markdown":
            return (
              <AgentContentCanvas
                key={key}
                text={block.text}
                isStreaming={block.streaming}
                onCopy={onCopy}
                onOpenFilePath={onOpenFilePath}
                knownTables={knownTables}
                onLocateTable={onLocateTable}
                onOpenSqlInQuery={onOpenSqlInQuery}
                onRunInTerminal={onRunInTerminal}
                worktreePath={worktreePath}
                className={markdownClassName}
                generateHeadingIds
                headingPrefix={`agent-${turnId}-${occ}-`}
              />
            );
          case "error":
            return (
              <p key={key} className="agents-chat-error">
                {block.message}
              </p>
            );
          default:
            return null;
        }
      })}
    </>
  );
}
