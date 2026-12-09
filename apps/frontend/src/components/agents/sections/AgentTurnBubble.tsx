import { memo, type ReactNode } from "react";
import { useI18n } from "../../../i18n";
import { ActionIcon } from "../../ActionIcon";
import type { AgentRunRecord } from "../../code-view/agents/agent-types";
import { AgentUserPromptContent } from "../AgentUserPromptContent";
import { TurnToolActivityBar } from "../TurnToolActivityBar";
import {
  AgentTurnRenderer,
  buildTurnMessageBlocks,
  formatTurnDuration,
  type AgentTableRef,
} from "../renderer";
import { useLiveTurnForRun, type AgentTurnsStore } from "../state/agent-turns-store";

export interface AgentTurnBubbleProps {
  run: AgentRunRecord;
  runtimeContext?: string;
  progressNotes?: readonly string[];
  finalReply?: string;
  outcome?: ReactNode;
  repoKey: string;
  sessionId: string;
  turnsStore: AgentTurnsStore;
  knownTables: readonly AgentTableRef[];
  activeWorktreePath: string;
  forwardMenuReplyText: string | null;
  onCopy: (text: string, notice: string) => void;
  onOpenFilePath?: (target: { relativePath: string; line?: number; column?: number }, worktreePath?: string) => void;
  onLocateTable?: (table: AgentTableRef) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string, worktreePath?: string) => void;
  onToggleForwardMenu: (replyText: string, anchor: HTMLButtonElement) => void;
  onEditFailedPrompt?: () => void;
  onOpenRunDiff?: (run: AgentRunRecord) => void;
}

/**
 * Render-isolated turn bubble that subscribes atomically to its own `runId` slice in
 * `AgentTurnsStore`, so high-frequency streaming deltas never re-render sibling turns
 * or the parent `AgentsWorkspace`.
 */
export const AgentTurnBubble = memo(function AgentTurnBubble({
  run,
  runtimeContext,
  progressNotes,
  finalReply,
  outcome,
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
  onOpenRunDiff,
}: AgentTurnBubbleProps) {
  const { t } = useI18n();
  const liveTurn = useLiveTurnForRun(turnsStore, run.id, repoKey, sessionId);
  const isLiveThisRun = liveTurn !== null;

  const liveSnapshot = liveTurn
    ? {
        text: liveTurn.text,
        thinkingText: liveTurn.thinkingText,
        toolsUsed: liveTurn.toolsUsed,
        toolActivities: liveTurn.activities,
        startedAtMs: liveTurn.startedAtMs,
      }
    : null;
  const savedReply = finalReply === undefined ? run : { ...run, responseText: finalReply };
  const replyText = liveSnapshot ? liveSnapshot.text : (savedReply.responseText ?? "");
  const turnBlocks = buildTurnMessageBlocks(savedReply, liveSnapshot);
  const trace = turnBlocks.find((block) => block.type === "tool_trace");
  const thinking = turnBlocks.find((block) => block.type === "thinking");
  const messageBlocks = turnBlocks.filter((block) => block.type !== "tool_trace" && block.type !== "thinking");
  const duration = formatTurnDuration(run.durationMs ?? (run.completedAt ? Date.parse(run.completedAt) - Date.parse(run.startedAt) : null));
  const runWorktreePath = run.worktreePath ?? activeWorktreePath;
  const openRunFile = onOpenFilePath ? (target: { relativePath: string; line?: number; column?: number }) => onOpenFilePath(target, runWorktreePath) : undefined;
  const runInTurnWorktree = onRunInTerminal ? (command: string) => onRunInTerminal(command, runWorktreePath) : undefined;
  const isCompactReceipt = !outcome && !runtimeContext && turnBlocks.length === 0 && !isLiveThisRun
    && run.status !== "failed" && run.status !== "cancelled";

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
          onOpenFilePath={openRunFile}
          knownTables={knownTables}
          onLocateTable={onLocateTable}
          onOpenSqlInQuery={onOpenSqlInQuery}
          onRunInTerminal={runInTurnWorktree}
          worktreePath={runWorktreePath}
        />
        {run.attachedEvidenceSummaries && run.attachedEvidenceSummaries.length > 0 && (
          <div className="agents-turn-evidence-chips">
            {run.attachedEvidenceSummaries.map((item, idx) => (
              <span key={`${item.kind}:${idx}`} className="agents-turn-evidence-chip">
                <ActionIcon name={item.kind === "code_review_batch" ? "comment" : item.kind === "browser_evidence" ? "globe" : "terminal"} />
                <span>{item.title}</span>
              </span>
            ))}
          </div>
        )}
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
        {isLiveThisRun && thinking && <AgentTurnRenderer blocks={[thinking]}
          onCopy={(text) => onCopy(text, t("codeReview.copied"))} markdownClassName="agents-chat-markdown" />}
        {isLiveThisRun && trace && <TurnToolActivityBar toolsUsed={trace.tools} running activities={trace.activities} evidence />}
        {Boolean(progressNotes?.length) && <details className="agents-turn-context">
          <summary>{t("agentsWorkspace.evidence.progressNotes")}</summary>
          <AgentTurnRenderer blocks={buildTurnMessageBlocks({ responseText: progressNotes?.join("\n\n") }, null)}
            onCopy={(text) => onCopy(text, t("codeReview.copied"))} markdownClassName="agents-chat-markdown" />
        </details>}
        {messageBlocks.length > 0 ? (
          <AgentTurnRenderer
            blocks={messageBlocks}
            onCopy={(text) => onCopy(text, t("codeReview.copied"))}
            onOpenFilePath={openRunFile}
            knownTables={knownTables}
            onLocateTable={onLocateTable}
            onOpenSqlInQuery={onOpenSqlInQuery}
            onRunInTerminal={runInTurnWorktree}
            worktreePath={runWorktreePath}
            markdownClassName="agents-chat-markdown"
          />
        ) : null}
        {outcome}
        {!isLiveThisRun && trace && <TurnToolActivityBar toolsUsed={trace.tools} running={false}
          activities={trace.activities} evidence duration={duration} />}
        {!isLiveThisRun && (runtimeContext || thinking) && <details className="agents-turn-context">
          <summary>{t("agentsWorkspace.evidence.runtimeContext")}</summary>
          {runtimeContext && <pre>{runtimeContext}</pre>}
          {thinking && <pre>{thinking.text}</pre>}
        </details>}
        {(() => {
          const canEditFailed = !isLiveThisRun && (run.status === "failed" || run.status === "cancelled") && Boolean(onEditFailedPrompt);
          const canCopyReply = Boolean(replyText.trim()) && !isLiveThisRun;
          const canOpenDiff = !isLiveThisRun && run.status === "completed" && Boolean(onOpenRunDiff)
            && Boolean(run.worktreePath) && Boolean(run.changedFilesSummary && run.changedFilesSummary.length > 0);
          if (!canEditFailed && !canCopyReply && !canOpenDiff) return null;
          return (
            <div className="agents-chat-reply-actions">
              {canOpenDiff && onOpenRunDiff && (
                <button type="button" className="agents-chat-reply-action" onClick={() => onOpenRunDiff(run)}>
                  <ActionIcon name="diff" />
                  <span>
                    {t("agentsWorkspace.attachments.viewRunDiff", {
                      count: run.changedFilesSummary?.length ?? 0,
                    })}
                  </span>
                </button>
              )}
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
