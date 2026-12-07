import { useState } from "react";
import { Button } from "../../../design-system/Button";
import { useI18n } from "../../../i18n";
import type { CompareWorktreeDiffEntry } from "../../../platform/agent-cli-driver";
import { ActionIcon } from "../../ActionIcon";
import { MarkdownContent } from "../../code-view/CodeMarkdownPreview";
import type { AgentNativeTool, AgentRunRecord } from "../../code-view/agents/agent-types";
import { AgentEngineBrandIcon } from "../model-picker/AgentEngineBrandIcon";
import type { LiveTurnStream } from "../state/agent-turns-store";
import type { CompareCandidateSlot, CompareRunRecord } from "./compare-run";

function formatCompactDuration(ms: number | null | undefined): string | null {
  if (ms == null || ms < 0) return null;
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function AgentComparePanel({
  compareRun,
  activeSessionId,
  diffsByPath,
  liveTurnsBySessionId,
  latestRunBySessionId,
  toolLabels,
  refreshingDiff,
  onRefreshDiff,
  onSelectSession,
  onCopy,
  onStopCandidate,
  onReviewInCode,
  onCleanCandidate,
  onKeepAndCleanOthers,
  onDismiss,
}: {
  compareRun: CompareRunRecord;
  activeSessionId: string;
  diffsByPath: Readonly<Record<string, CompareWorktreeDiffEntry>>;
  liveTurnsBySessionId: Readonly<Record<string, LiveTurnStream | undefined>>;
  latestRunBySessionId: ReadonlyMap<string, AgentRunRecord>;
  toolLabels: Record<AgentNativeTool, string>;
  refreshingDiff: boolean;
  onRefreshDiff: () => void;
  onSelectSession: (sessionId: string) => void;
  onCopy: (text: string) => void;
  onStopCandidate: (requestId: string) => void;
  onReviewInCode?: (candidate: CompareCandidateSlot) => void;
  onCleanCandidate: (candidate: CompareCandidateSlot, force: boolean) => void;
  onKeepAndCleanOthers: (winner: CompareCandidateSlot) => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [confirmForceId, setConfirmForceId] = useState<string | null>(null);
  const [confirmKeepWinnerId, setConfirmKeepWinnerId] = useState<string | null>(null);

  const otherUncleanedCount = (winnerId: string) =>
    compareRun.candidates.filter((c) => {
      if (c.id === winnerId || c.cleaned) return false;
      const diff = diffsByPath[c.worktreePath];
      return diff ? diff.exists : true;
    }).length;

  return (
    <section
      className="agents-compare-panel"
      aria-label={t("agentsWorkspace.compare.boardTitle")}
    >
      <header className="agents-compare-panel-header">
        <div className="agents-compare-panel-heading">
          <span className="agents-compare-panel-badge">
            <ActionIcon name="git" />
            <strong>{t("agentsWorkspace.compare.boardTitle")}</strong>
          </span>
          <span className="agents-compare-base-chip">
            <code>
              {compareRun.baseBranch ? `${compareRun.baseBranch}@` : ""}
              {compareRun.baseCommitSha.slice(0, 8)}
            </code>
          </span>
          <span className="agents-compare-prompt-snippet" title={compareRun.prompt}>
            {compareRun.prompt}
          </span>
        </div>
        <div className="agents-compare-panel-actions">
          <button
            type="button"
            className="agents-workspace-link-btn"
            disabled={refreshingDiff}
            onClick={onRefreshDiff}
          >
            {t("agentsWorkspace.compare.refreshDiff")}
          </button>
          <button
            type="button"
            className="agents-workspace-link-btn"
            onClick={() => setCollapsed((prev) => !prev)}
          >
            {collapsed
              ? t("agentsWorkspace.compare.expand")
              : t("agentsWorkspace.compare.collapse")}
          </button>
          <button
            type="button"
            className="agents-compare-close-btn"
            aria-label={t("agentsWorkspace.compare.dismiss")}
            title={t("agentsWorkspace.compare.dismiss")}
            onClick={onDismiss}
          >
            <ActionIcon name="close" />
          </button>
        </div>
      </header>

      {!collapsed && (
        <div
          className="agents-compare-grid"
          data-columns={String(compareRun.candidates.length)}
        >
          {compareRun.candidates.map((candidate) => {
            const liveTurn = liveTurnsBySessionId[candidate.sessionId];
            const latestRun = latestRunBySessionId.get(candidate.sessionId);
            const diff = diffsByPath[candidate.worktreePath];
            const isCleaned = Boolean(candidate.cleaned || (diff && !diff.exists));
            const isWinner = compareRun.selectedWinnerId === candidate.id;
            const isSelectedSession = activeSessionId === candidate.sessionId;
            const occupied = Boolean(
              liveTurn || (diff && (diff.activeCliSessions > 0 || diff.activeTerminalSessions > 0)),
            );

            let statusKey:
              | "agentsWorkspace.compare.statusRunning"
              | "agentsWorkspace.compare.statusCompleted"
              | "agentsWorkspace.compare.statusFailed"
              | "agentsWorkspace.compare.statusCleaned"
              | "agentsWorkspace.compare.statusPending" = "agentsWorkspace.compare.statusPending";
            let statusTone: "running" | "done" | "error" | "muted" = "muted";

            if (isCleaned) {
              statusKey = "agentsWorkspace.compare.statusCleaned";
              statusTone = "muted";
            } else if (liveTurn) {
              statusKey = "agentsWorkspace.compare.statusRunning";
              statusTone = "running";
            } else if (latestRun?.status === "completed") {
              statusKey = "agentsWorkspace.compare.statusCompleted";
              statusTone = "done";
            } else if (latestRun?.status === "failed" || latestRun?.status === "cancelled") {
              statusKey = "agentsWorkspace.compare.statusFailed";
              statusTone = "error";
            }

            const durationLabel = formatCompactDuration(latestRun?.durationMs);
            const previewText = (liveTurn?.text || latestRun?.responseText || latestRun?.errorMessage || "").trim();
            const bootstrapCopied = candidate.bootstrap?.copiedFiles.length ?? 0;
            const bootstrapLinked = candidate.bootstrap?.symlinkedPaths.length ?? 0;
            const remainingOthers = otherUncleanedCount(candidate.id);
            const anyOtherOccupied = compareRun.candidates.some((other) => {
              if (other.id === candidate.id || other.cleaned) return false;
              const otherLive = liveTurnsBySessionId[other.sessionId];
              const otherDiff = diffsByPath[other.worktreePath];
              return Boolean(
                otherLive
                || (otherDiff && (otherDiff.activeCliSessions > 0 || otherDiff.activeTerminalSessions > 0)),
              );
            });

            return (
              <article
                key={candidate.id}
                className="agents-compare-card"
                data-active={isSelectedSession ? "true" : "false"}
                data-winner={isWinner ? "true" : "false"}
                data-cleaned={isCleaned ? "true" : "false"}
              >
                <div className="agents-compare-card-top">
                  <div className="agents-compare-card-title">
                    <AgentEngineBrandIcon tool={candidate.tool} />
                    <strong>{candidate.label}</strong>
                    <span className="agents-compare-engine-pill">
                      {candidate.model || toolLabels[candidate.tool] || candidate.tool}
                    </span>
                  </div>
                  <div className="agents-compare-card-badges">
                    {isWinner && (
                      <span className="agents-compare-winner-pill">
                        {t("agentsWorkspace.compare.winnerBadge")}
                      </span>
                    )}
                    <span className="agents-compare-status-pill" data-tone={statusTone}>
                      {t(statusKey)}
                      {durationLabel && !liveTurn ? ` · ${durationLabel}` : ""}
                    </span>
                  </div>
                </div>

                <div className="agents-compare-card-meta">
                  {candidate.branch && (
                    <code className="agents-compare-branch">{candidate.branch}</code>
                  )}
                  {(bootstrapCopied > 0 || bootstrapLinked > 0) && (
                    <span className="agents-compare-bootstrap-chip">
                      {t("agentsWorkspace.worktreeBootstrapSummary", {
                        copied: bootstrapCopied,
                        linked: bootstrapLinked,
                      })}
                    </span>
                  )}
                </div>

                {!isCleaned && (
                  <div className="agents-compare-diff-box">
                    {diff && diff.changedFiles > 0 ? (
                      <>
                        <div className="agents-compare-diff-summary">
                          <span>
                            {t("agentsWorkspace.compare.diffSummary", {
                              files: diff.changedFiles,
                              additions: diff.additions,
                              deletions: diff.deletions,
                            })}
                          </span>
                          {diff.commitsAhead > 0 && (
                            <span className="agents-compare-commits-pill">
                              {t("agentsWorkspace.compare.commitsAhead", {
                                count: diff.commitsAhead,
                              })}
                            </span>
                          )}
                        </div>
                        {diff.files.length > 0 && (
                          <ul className="agents-compare-file-list">
                            {diff.files.slice(0, 6).map((file) => (
                              <li key={file.path} className="agents-compare-file-item">
                                <span
                                  className="agents-compare-file-status"
                                  data-status={file.status}
                                >
                                  {file.status}
                                </span>
                                <span className="agents-compare-file-path" title={file.path}>
                                  {file.path}
                                </span>
                                <span className="agents-compare-file-delta">
                                  +{file.additions}/-{file.deletions}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </>
                    ) : (
                      <span className="agents-compare-diff-empty">
                        {t("agentsWorkspace.compare.noChangesYet")}
                      </span>
                    )}
                  </div>
                )}

                {previewText && (candidate.agentId ? (
                  <details className="agents-compare-output">
                    <summary>{t("agentsWorkspace.compare.viewOutput")}</summary>
                    <MarkdownContent text={previewText} onCopy={onCopy} allowRemoteImages={false} />
                  </details>
                ) : <p className="agents-compare-preview">{previewText}</p>)}

                <div className="agents-compare-card-actions">
                  {!candidate.agentId && (
                    <button
                      type="button"
                      className="agents-compare-action-btn"
                      onClick={() => onSelectSession(candidate.sessionId)}
                    >
                      {t("agentsWorkspace.compare.viewSession")}
                    </button>
                  )}

                  {liveTurn && (
                    <button
                      type="button"
                      className="agents-compare-action-btn"
                      data-tone="danger"
                      onClick={() => onStopCandidate(liveTurn.requestId)}
                    >
                      {t("agentsWorkspace.stopRun")}
                    </button>
                  )}

                  {!isCleaned && onReviewInCode && (
                    <button
                      type="button"
                      className="agents-compare-action-btn"
                      data-tone="accent"
                      onClick={() => onReviewInCode(candidate)}
                    >
                      {t("agentsWorkspace.compare.reviewInCode")}
                    </button>
                  )}

                  {!isCleaned && remainingOthers > 0 && !anyOtherOccupied && (
                    confirmKeepWinnerId === candidate.id ? (
                      <Button
                        type="button"
                        variant="primary"
                        size="small"
                        onClick={() => {
                          setConfirmKeepWinnerId(null);
                          onKeepAndCleanOthers(candidate);
                        }}
                      >
                        {t("agentsWorkspace.compare.confirmCleanOthers", {
                          count: remainingOthers,
                        })}
                      </Button>
                    ) : (
                      <button
                        type="button"
                        className="agents-compare-action-btn"
                        onClick={() => setConfirmKeepWinnerId(candidate.id)}
                      >
                        {t("agentsWorkspace.compare.keepAndCleanOthers")}
                      </button>
                    )
                  )}

                  {!isCleaned && !occupied && (
                    diff?.safeToClean ? (
                      <button
                        type="button"
                        className="agents-compare-action-btn"
                        onClick={() => onCleanCandidate(candidate, false)}
                      >
                        {t("agentsWorkspace.compare.cleanCandidate")}
                      </button>
                    ) : confirmForceId === candidate.id ? (
                      <button
                        type="button"
                        className="agents-compare-action-btn"
                        data-tone="danger"
                        onClick={() => {
                          setConfirmForceId(null);
                          onCleanCandidate(candidate, true);
                        }}
                      >
                        {t("agentsWorkspace.compare.confirmCleanCandidate")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="agents-compare-action-btn"
                        onClick={() => setConfirmForceId(candidate.id)}
                      >
                        {t("agentsWorkspace.compare.cleanCandidate")}
                      </button>
                    )
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
