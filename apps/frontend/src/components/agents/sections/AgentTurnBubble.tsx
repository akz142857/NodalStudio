import { memo } from "react";
import { useI18n } from "../../../i18n";
import { ActionIcon } from "../../ActionIcon";
import type { AgentRunRecord } from "../../code-view/agents/agent-types";
import { AgentUserPromptContent } from "../AgentUserPromptContent";
import {
  AgentTurnRenderer,
  buildTurnMessageBlocks,
  type AgentTableRef,
} from "../renderer";
import { useLiveTurnForRun, type AgentTurnsStore } from "../state/agent-turns-store";

export interface AgentTurnBubbleProps {
  run: AgentRunRecord;
  repoKey: string;
  sessionId: string;
  turnsStore: AgentTurnsStore;
  knownTables: readonly AgentTableRef[];
  activeWorktreePath: string;
  forwardMenuReplyText: string | null;
  onCopy: (text: string, notice: string) => void;
  onOpenFilePath?: (target: { relativePath: string; line?: number; column?: number }) => void;
  onLocateTable?: (table: AgentTableRef) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string) => void;
  onToggleForwardMenu: (replyText: string, anchor: HTMLButtonElement) => void;
  onEditFailedPrompt?: () => void;
}

/**
 * Render-isolated turn bubble that subscribes atomically to its own `runId` slice in
 * `AgentTurnsStore`, so high-frequency streaming deltas never re-render sibling turns
 * or the parent `AgentsWorkspace`.
 */
export const AgentTurnBubble = memo(function AgentTurnBubble({
  run,
  repoKey,
  sessionId,
  turnsStore,
  knownTables,
  activeWorktreePath,
  forwardMenuReplyText,
  onCopy,
  onOpenFilePath,
  onLocateTable,
  onOpenSqlInQuery,
  onRunInTerminal,
  onToggleForwardMenu,
  onEditFailedPrompt,
}: AgentTurnBubbleProps) {
  const { t } = useI18n();
  const liveTurn = useLiveTurnForRun(turnsStore, run.id, repoKey, sessionId);
  const isLiveThisRun = liveTurn !== null;

  const liveSnapshot = liveTurn
    ? {
        text: liveTurn.text,
        thinkingText: liveTurn.thinkingText,
        toolsUsed: liveTurn.toolsUsed,
        startedAtMs: liveTurn.startedAtMs,
      }
    : null;
  const replyText = liveSnapshot ? liveSnapshot.text : (run.responseText ?? "");
  const turnBlocks = buildTurnMessageBlocks(run, liveSnapshot);
  const isCompactReceipt = turnBlocks.length === 0 && !isLiveThisRun && run.status !== "failed" && run.status !== "cancelled";

  if (isCompactReceipt) {
    return (
      <div className="agents-chat-receipt" data-status={run.status}>
        <span className="agents-chat-receipt-dot" aria-hidden="true" />
        <span className="agents-chat-receipt-text" title={run.prompt}>{run.prompt}</span>
        {run.targetCommit && (
          <code className="agents-chat-receipt-hash">{run.targetCommit.slice(0, 8)}</code>
        )}
      </div>
    );
  }

  const showInlineStatus = !isLiveThisRun && run.status !== "completed";

  return (
    <div className="agents-chat-turn">
      <div className="agents-chat-bubble-user">
        <AgentUserPromptContent
          prompt={run.prompt}
          onCopy={(text) => onCopy(text, t("codeReview.copied"))}
          onOpenFilePath={onOpenFilePath}
          knownTables={knownTables}
          onLocateTable={onLocateTable}
          onOpenSqlInQuery={onOpenSqlInQuery}
          onRunInTerminal={onRunInTerminal}
          worktreePath={activeWorktreePath}
        />
      </div>
      <div className="agents-chat-bubble-assistant" data-status={run.status} data-note-source>
        {showInlineStatus && (
          <div className="agents-chat-assistant-meta">
            <span className="agents-chat-status-dot" data-status={run.status} aria-hidden="true" />
            <span className="agents-chat-status-label" data-status={run.status}>
              {t(`codeReview.agents.status.${run.status}`)}
            </span>
          </div>
        )}
        {turnBlocks.length > 0 ? (
          <AgentTurnRenderer
            blocks={turnBlocks}
            onCopy={(text) => onCopy(text, t("codeReview.copied"))}
            onOpenFilePath={onOpenFilePath}
            knownTables={knownTables}
            onLocateTable={onLocateTable}
            onOpenSqlInQuery={onOpenSqlInQuery}
            onRunInTerminal={onRunInTerminal}
            worktreePath={activeWorktreePath}
            markdownClassName="agents-chat-markdown"
          />
        ) : null}
        {(() => {
          const canEditFailed = !isLiveThisRun && (run.status === "failed" || run.status === "cancelled") && Boolean(onEditFailedPrompt);
          const canCopyReply = Boolean(replyText.trim()) && !isLiveThisRun;
          if (!canEditFailed && !canCopyReply) return null;
          return (
            <div className="agents-chat-reply-actions">
              {canEditFailed && onEditFailedPrompt && (
                <button type="button" className="agents-chat-reply-action" onClick={onEditFailedPrompt}>
                  <ActionIcon name="edit" />
                  <span>{t("agentsWorkspace.progress.editAndRetry")}</span>
                </button>
              )}
              {canCopyReply && (
                <>
                  <button
                    type="button"
                    className="agents-chat-reply-action"
                    onClick={() => onCopy(replyText, t("codeReview.agents.responseCopied"))}
                  >
                    <ActionIcon name="copy" />
                    <span>{t("codeReview.copy")}</span>
                  </button>
                  <button
                    type="button"
                    className="agents-chat-reply-action"
                    aria-haspopup="menu"
                    aria-expanded={forwardMenuReplyText === replyText}
                    onClick={(event) => onToggleForwardMenu(replyText, event.currentTarget)}
                  >
                    <ActionIcon name="chevronRight" />
                    <span>{t("agentsWorkspace.forwardReply")}</span>
                  </button>
                </>
              )}
            </div>
          );
        })()}
      </div>
    </div>
  );
});
