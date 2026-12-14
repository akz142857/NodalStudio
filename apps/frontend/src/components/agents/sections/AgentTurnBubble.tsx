import { SaveReply } from "../../docs/SaveReply";
import { memo, useState, type ReactNode } from "react";
import { useI18n } from "../../../i18n";
import { ActionIcon } from "../../ActionIcon";
import { respondCodexNativeApproval } from "../../../platform/agent-cli-driver";
import type { AgentRunRecord, CodexNativeApproval } from "../../code-view/agents/agent-types";
import { Button } from "../../../design-system/Button";
import { AgentProgressMessages } from "../AgentProgressMessages";
import { AgentMessageImages } from "../AgentMessageImages";
import { AgentUserPromptContent } from "../AgentUserPromptContent";
import { TurnToolActivityBar } from "../TurnToolActivityBar";
import { codexAnswerItems } from "../conversation-timeline";
import {
  AgentTurnRenderer,
  buildTurnMessageBlocks,
  formatTurnDuration,
  type AgentMessageBlock,
  type AgentTableRef,
} from "../renderer";
import { useLiveTurnForRun, type AgentTurnsStore } from "../state/agent-turns-store";

export interface AgentTurnBubbleProps {
  run: AgentRunRecord;
  runtimeContext?: string;
  progressNotes?: readonly string[];
  finalReply?: string;
  inputImages?: readonly (string | null)[];
  outputImages?: readonly (string | null)[];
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
  allowNativeApprovals?: boolean;
}

function CodexApprovalCard({ approval, requestId }: { approval: CodexNativeApproval; requestId?: string }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const label = t(approval.kind === "command" ? "agentsWorkspace.nativeApproval.command" : "agentsWorkspace.nativeApproval.files");
  const detail = <>
    {approval.cwd && <small>{approval.cwd}</small>}
    <pre dir="ltr">{approval.detail}</pre>
  </>;
  if (approval.status !== "pending" || !requestId) {
    const status = approval.status === "pending" ? "expired" : approval.status;
    return <details className="agents-turn-context">
      <summary>{t(`agentsWorkspace.nativeApproval.${status}`)} · {label}</summary>
      {detail}
    </details>;
  }
  async function answer(approved: boolean) {
    if (!requestId || busy) return;
    setBusy(true);
    setError(false);
    if (!await respondCodexNativeApproval(requestId, approval.id, approved).catch(() => false)) {
      setBusy(false);
      setError(true);
    }
  }
  return <div className="agents-decision-card agents-native-approval">
    <div className="agents-decision-head">
      <strong className="agents-decision-title">{label}</strong>
      <span>{t("agentsWorkspace.nativeApproval.waiting")}</span>
    </div>
    {detail}
    <div className="agents-decision-footer">
      <Button type="button" size="small" disabled={busy} onClick={() => void answer(false)}>
        {t("agentsWorkspace.nativeApproval.decline")}
      </Button>
      <Button type="button" size="small" variant="primary" disabled={busy} onClick={() => void answer(true)}>
        {t("agentsWorkspace.nativeApproval.allowOnce")}
      </Button>
    </div>
    {error && <small role="status">{t("agentsWorkspace.nativeApproval.unavailable")}</small>}
  </div>;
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
  inputImages,
  outputImages,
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
  allowNativeApprovals,
}: AgentTurnBubbleProps) {
  const { t } = useI18n();
  const liveTurn = useLiveTurnForRun(turnsStore, run.id, repoKey, sessionId);
  const isLiveThisRun = liveTurn !== null;
  const codexTurn = Boolean(liveTurn?.nativeTurnId || run.codexAppServer);
  const nativeApprovals = liveTurn?.nativeApprovals ?? run.nativeApprovals;
  const nativeMessages = liveTurn?.nativeMessages ?? run.nativeMessages ?? [];
  const replyImages = [...(outputImages ?? []), ...(liveTurn?.outputImages ?? run.outputImages ?? [])];
  const nativeAnswers = codexAnswerItems(nativeMessages);
  const nativeProgress = nativeMessages.filter((item) =>
    item.phase !== "final_answer" && item.phase !== "partial_answer" && !nativeAnswers.includes(item) && item.text.trim());
  const latestNativeProgress = nativeProgress.at(-1);
  const recordedProgress = [
    ...(progressNotes ?? []).map((text, index) => ({ id: `progress:${index}`, text })),
    ...nativeProgress,
  ];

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
  const messageBlocks: AgentMessageBlock[] = nativeAnswers.length
    ? [
      ...nativeAnswers.map((item, index): AgentMessageBlock => ({
        type: "markdown", id: item.id, text: item.text, streaming: isLiveThisRun && index === nativeAnswers.length - 1,
      })),
      ...turnBlocks.filter((block) => block.type === "error"),
    ]
    : turnBlocks.filter((block) => block.type !== "tool_trace" && block.type !== "thinking");
  const duration = formatTurnDuration(run.durationMs ?? (run.completedAt ? Date.parse(run.completedAt) - Date.parse(run.startedAt) : null));
  const runWorktreePath = run.worktreePath ?? activeWorktreePath;
  const openRunFile = onOpenFilePath ? (target: { relativePath: string; line?: number; column?: number }) => onOpenFilePath(target, runWorktreePath) : undefined;
  const runInTurnWorktree = onRunInTerminal ? (command: string) => onRunInTerminal(command, runWorktreePath) : undefined;
  const isCompactReceipt = !outcome && !runtimeContext && turnBlocks.length === 0 && !isLiveThisRun
    && !inputImages?.length && !replyImages.length && !recordedProgress.length && !nativeApprovals?.length
    && run.status !== "failed" && run.status !== "cancelled" && run.status !== "interrupted";

  if (isCompactReceipt) {
    return (
      <article className="agents-chat-receipt" data-role="user" data-status={run.status} aria-label={t("agentsWorkspace.sessions.user")}>
        <span className="agents-chat-receipt-dot" aria-hidden="true" />
        <span className="agents-chat-receipt-text" title={run.prompt}>{run.prompt}</span>
        {run.targetCommit && (
          <code className="agents-chat-receipt-hash">{run.targetCommit.slice(0, 8)}</code>
        )}
      </article>
    );
  }

  const showInlineStatus = !isLiveThisRun && run.status !== "completed";

  return (
    <div className="agents-chat-turn">
      <article className="agents-chat-bubble-user" data-role="user" aria-label={t("agentsWorkspace.sessions.user")}>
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
        <AgentMessageImages images={inputImages} worktreePath={runWorktreePath} text={run.prompt} />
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
      </article>
      <article className="agents-chat-bubble-assistant" data-role="assistant" data-status={run.status} data-note-source
        aria-label={run.roleLabel || t("agentsWorkspace.sessions.assistant")}>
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
        {isLiveThisRun && codexTurn && (latestNativeProgress
          ? <div className="agents-native-progress">
            <AgentProgressMessages messages={[latestNativeProgress]}
              onCopy={(text) => onCopy(text, t("codeReview.copied"))} onOpenFilePath={openRunFile} worktreePath={runWorktreePath} />
          </div>
          : !trace && !recordedProgress.length && !messageBlocks.length && !nativeApprovals?.length && !replyImages.length
            ? <div className="agents-native-progress" role="status">{t("agentsWorkspace.progress.waiting", { tool: "Codex" })}</div>
            : null)}
        {(trace || recordedProgress.length > 0) && <TurnToolActivityBar toolsUsed={trace?.tools ?? []} running={isLiveThisRun}
          activities={trace?.activities} evidence quiet={codexTurn} duration={duration}
          progress={recordedProgress.length > 0 ? <AgentProgressMessages messages={recordedProgress}
            onCopy={(text) => onCopy(text, t("codeReview.copied"))} onOpenFilePath={openRunFile} worktreePath={runWorktreePath} /> : null} />}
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
        <AgentMessageImages images={replyImages} worktreePath={runWorktreePath} text={replyText} />
        {nativeApprovals?.map(approval => <CodexApprovalCard key={approval.id} approval={approval}
          requestId={allowNativeApprovals ? liveTurn?.requestId : undefined} />)}
        {outcome}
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
                    <span>{t("agentsWorkspace.sessions.copyReply")}</span>
                  </button>
                  <SaveReply text={replyText} />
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
      </article>
    </div>
  );
});
