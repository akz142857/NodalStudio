import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
import { ActionIcon } from "../ActionIcon";
import type { AgentNativeTool, AgentRoleRecord } from "../code-view/agents/agent-types";
import {
  cleanListItemPrefix,
  planStatusLabel,
  stepModeLabel,
  stepStateLabel,
  type ActiveDelegationEntry,
  type MissionReaderTarget,
  type OrchestratorVerdictEntry,
  type PendingHumanDecision,
} from "./agent-orchestration";
import { AgentAvatar, resolveAgentIdentity } from "./avatar";
import { AgentContentCanvas, type AgentTableRef } from "./renderer";

export interface AgentMissionReaderProps {
  target: MissionReaderTarget;
  onChangeTarget: (next: MissionReaderTarget) => void;
  onDismiss: () => void;
  plan: OrchestratorPlan | null;
  delegations: readonly ActiveDelegationEntry[];
  sessions: readonly AgentRoleRecord[];
  toolLabels: Record<AgentNativeTool, string>;
  pendingPlanApproval: PendingHumanDecision | null;
  verdict: OrchestratorVerdictEntry | null;
  onApprovePlan: (decisionId: string) => void;
  onRejectPlan: (decisionId: string, feedback: string) => void;
  onJumpToSession: (roleId: string) => void;
  onCopy: (text: string) => void;
  onOpenFilePath?: (target: { relativePath: string; line?: number; column?: number }) => void;
  knownTables?: readonly AgentTableRef[];
  onLocateTable?: (table: AgentTableRef) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string) => void;
  worktreePath?: string | null;
}

export function AgentMissionReader({
  target,
  onChangeTarget,
  onDismiss,
  plan,
  delegations,
  sessions,
  toolLabels,
  pendingPlanApproval,
  verdict,
  onApprovePlan,
  onRejectPlan,
  onJumpToSession,
  onCopy,
  onOpenFilePath,
  knownTables,
  onLocateTable,
  onOpenSqlInQuery,
  onRunInTerminal,
  worktreePath,
}: AgentMissionReaderProps) {
  const { t } = useI18n();
  const [isFullscreen, setIsFullscreen] = useState(false);

  const activeDelegationForArtifact = target.kind === "artifact"
    ? delegations.find((d) => d.artifact?.id === target.artifactId) ?? null
    : null;
  const activeArtifact = activeDelegationForArtifact?.artifact ?? null;

  const activeApproval = pendingPlanApproval && !pendingPlanApproval.resolved
    ? pendingPlanApproval
    : null;

  const approvalScopeKey = `${target.kind}:${activeApproval?.decisionId ?? ""}`;
  const [rejectState, setRejectState] = useState<{
    scope: string;
    open: boolean;
    draft: string;
  }>({ scope: approvalScopeKey, open: false, draft: "" });
  const showRejectInput = rejectState.scope === approvalScopeKey && rejectState.open;
  const rejectDraft = rejectState.scope === approvalScopeKey ? rejectState.draft : "";
  const setShowRejectInput = (next: boolean) => {
    setRejectState((prev) => ({
      scope: approvalScopeKey,
      open: next,
      draft: prev.scope === approvalScopeKey ? prev.draft : "",
    }));
  };
  const setRejectDraft = (next: string) => {
    setRejectState((prev) => ({
      scope: approvalScopeKey,
      open: prev.scope === approvalScopeKey ? prev.open : true,
      draft: next,
    }));
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (isFullscreen) {
          setIsFullscreen(false);
        } else {
          onDismiss();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isFullscreen, onDismiss]);

  const deliverableArtifacts = delegations
    .filter((d) => d.artifact !== null)
    .map((d) => ({ delegation: d, artifact: d.artifact! }));

  const heading = target.kind === "artifact" && activeArtifact
    ? activeArtifact.title
    : (plan?.title ?? t("agentsWorkspace.orchestrator.readerTitlePlan"));

  const fullscreenLabel = isFullscreen
    ? t("agentsWorkspace.orchestrator.exitFullscreen")
    : t("agentsWorkspace.orchestrator.enterFullscreen");

  const overlay = (
    <div
      className={isFullscreen ? "agents-mission-reader-backdrop ds-surface" : "agents-mission-reader-backdrop"}
      data-fullscreen={isFullscreen ? "true" : "false"}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onDismiss();
        }
      }}
    >
      <section
        className="agents-mission-reader-sheet"
        data-fullscreen={isFullscreen ? "true" : "false"}
        role="dialog"
        aria-modal="true"
        aria-label={heading}
      >
        <header
          className="agents-mission-reader-header"
          onDoubleClick={(event) => {
            if ((event.target as HTMLElement).closest("button")) return;
            setIsFullscreen((prev) => !prev);
          }}
        >
          <div className="agents-mission-reader-title-group">
            {target.kind === "artifact" && plan && (
              <button
                type="button"
                className="agents-mission-reader-back"
                onClick={() => onChangeTarget({ kind: "plan" })}
              >
                <ActionIcon name="chevronLeft" />
                <span>{t("agentsWorkspace.orchestrator.backToPlan")}</span>
              </button>
            )}
            <div className="agents-mission-reader-title-row">
              <h3>{heading}</h3>
              {target.kind === "plan" && plan && (
                <>
                  <span className="agents-mission-count-pill">{plan.autonomyLevel}</span>
                  <span
                    className="agents-orch-badge"
                    data-tone={
                      plan.status === "accepted"
                        ? "ok"
                        : plan.status === "awaiting_approval"
                          ? "warn"
                          : plan.status === "blocked" || plan.status === "needs_changes"
                            ? "danger"
                            : "accent"
                    }
                  >
                    {planStatusLabel(plan.status, plan.approved, t)}
                  </span>
                </>
              )}
              {target.kind === "artifact" && activeArtifact && activeDelegationForArtifact && (
                <>
                  <span className="agents-mission-count-pill">
                    {activeArtifact.targetRoleLabel} · {toolLabels[activeArtifact.targetTool]}
                  </span>
                  <span className="agents-mission-count-pill">
                    {stepModeLabel(activeDelegationForArtifact.mode, t)}
                  </span>
                  {activeDelegationForArtifact.beforeFingerprint
                    && activeDelegationForArtifact.afterFingerprint === activeDelegationForArtifact.beforeFingerprint
                    && !activeDelegationForArtifact.contractViolation && (
                      <span className="agents-orch-badge" data-tone="ok">
                        {t("agentsWorkspace.orchestrator.zeroMutationVerified")}
                      </span>
                    )}
                </>
              )}
            </div>
          </div>

          <div className="agents-mission-reader-header-actions">
            {target.kind === "artifact" && activeArtifact && (
              <Button
                type="button"
                variant="secondary"
                size="small"
                onClick={() => onCopy(activeArtifact.content)}
              >
                {t("codeReview.copy")}
              </Button>
            )}
            <button
              type="button"
              className="agent-profile-sheet-close"
              aria-label={fullscreenLabel}
              aria-pressed={isFullscreen}
              title={fullscreenLabel}
              onClick={() => setIsFullscreen((prev) => !prev)}
            >
              <ActionIcon name={isFullscreen ? "collapse" : "expand"} />
            </button>
            <button
              type="button"
              className="agent-profile-sheet-close"
              aria-label={t("agentsWorkspace.rosterClose")}
              title={t("agentsWorkspace.rosterClose")}
              onClick={onDismiss}
            >
              <ActionIcon name="close" />
            </button>
          </div>
        </header>

        <div className="agents-mission-reader-body">
          {target.kind === "artifact" && activeArtifact ? (
            <div className="agents-mission-reader-markdown">
              <AgentContentCanvas
                key={activeArtifact.id}
                text={activeArtifact.content}
                isStreaming={false}
                onCopy={onCopy}
                onOpenFilePath={onOpenFilePath}
                knownTables={knownTables}
                onLocateTable={onLocateTable}
                onOpenSqlInQuery={onOpenSqlInQuery}
                onRunInTerminal={onRunInTerminal}
                worktreePath={worktreePath}
                className="agents-chat-markdown"
              />
            </div>
          ) : plan ? (
            <div className="agents-mission-reader-sections">
              {plan.acceptanceCriteria.length > 0 && (
                <section className="agents-mission-reader-section">
                  <h4>{t("agentsWorkspace.orchestrator.doneCriteria")}</h4>
                  <ol className="agents-mission-reader-ol">
                    {plan.acceptanceCriteria.map((criterion, idx) => (
                      <li key={`reader-c-${idx}`}>{cleanListItemPrefix(criterion)}</li>
                    ))}
                  </ol>
                </section>
              )}

              {plan.constraints.length > 0 && (
                <section className="agents-mission-reader-section">
                  <h4>{t("agentsWorkspace.orchestrator.constraintsTitle")}</h4>
                  <ul className="agents-mission-reader-ul">
                    {plan.constraints.map((constraint, idx) => (
                      <li key={`reader-con-${idx}`}>{cleanListItemPrefix(constraint)}</li>
                    ))}
                  </ul>
                </section>
              )}

              {plan.steps.length > 0 && (
                <section className="agents-mission-reader-section">
                  <h4>{t("agentsWorkspace.mission.stepsTitle")}</h4>
                  <ul className="agents-mission-reader-steps">
                    {plan.steps.map((step, idx) => {
                      const role = sessions.find((s) => s.id === step.assigneeRoleId);
                      const identity = role ? resolveAgentIdentity(role) : null;
                      const matchingArtifact = deliverableArtifacts.find((entry) => entry.delegation.stepId === step.id);
                      const tone = step.contractViolation || step.state === "failed"
                        ? "danger"
                        : step.stale
                          ? "warn"
                          : step.state === "completed"
                            ? "ok"
                            : step.state === "running"
                              ? "accent"
                              : "neutral";
                      return (
                        <li key={step.id} className="agents-mission-reader-step-row">
                          <span className="agents-decision-step-idx">{idx + 1}</span>
                          {identity && (
                            <AgentAvatar
                              portraitId={identity.portraitId}
                              size="xs"
                              badge={step.state === "running" ? "running" : null}
                            />
                          )}
                          <div className="agents-mission-reader-step-copy">
                            <strong>{step.title}</strong>
                            <span>
                              {step.assigneeLabel}
                              {step.assigneeTool ? ` · ${toolLabels[step.assigneeTool]}` : ""}
                              {" · "}
                              {stepModeLabel(step.mode, t)}
                              {step.crossEngine ? ` · ${t("agentsWorkspace.orchestrator.crossEngineBadge")}` : ""}
                            </span>
                          </div>
                          <span className="agents-orch-badge" data-tone={tone}>
                            {stepStateLabel(step.state, step.stale, t)}
                          </span>
                          {matchingArtifact && (
                            <button
                              type="button"
                              className="agents-orch-inline-link"
                              onClick={() => onChangeTarget({ kind: "artifact", artifactId: matchingArtifact.artifact.id })}
                            >
                              {t("agentsWorkspace.orchestrator.peekReport")}
                            </button>
                          )}
                          <button
                            type="button"
                            className="agents-orch-inline-link"
                            onClick={() => {
                              onJumpToSession(step.assigneeRoleId);
                              onDismiss();
                            }}
                          >
                            {t("agentsWorkspace.orchestrator.openSpecialistSession")}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              {verdict && (
                <section className="agents-mission-reader-section">
                  <div className="agents-mission-reader-verdict" data-verdict={verdict.verdict}>
                    <div className="agents-mission-verdict-head">
                      <strong>{t(`agentsWorkspace.orchestrator.verdict.${verdict.verdict}`)}</strong>
                      {verdict.diffFingerprint && (
                        <code className="agents-orch-fp">{verdict.diffFingerprint.slice(0, 8)}</code>
                      )}
                    </div>
                    <p className="agents-orch-verdict-summary">{verdict.summary}</p>
                    {verdict.verifiedCriteria.length > 0 && (
                      <ul className="agents-orch-verified-list">
                        {verdict.verifiedCriteria.map((vc, idx) => (
                          <li key={`reader-vc-${idx}`} data-passed={vc.passed ? "true" : "false"}>
                            <span className="agents-orch-vc-mark">{vc.passed ? "✓" : "✕"}</span>
                            <div>
                              <strong>{cleanListItemPrefix(vc.criterion)}</strong>
                              {vc.evidence && <p>{vc.evidence}</p>}
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </section>
              )}
            </div>
          ) : null}
        </div>

        {target.kind === "plan" && activeApproval && (
          <footer className="agents-mission-reader-footer">
            {showRejectInput ? (
              <div className="agents-orch-reject-row">
                <input
                  type="text"
                  className="agents-orch-text-input"
                  value={rejectDraft}
                  placeholder={t("agentsWorkspace.orchestrator.rejectPlaceholder")}
                  autoFocus
                  onChange={(e) => setRejectDraft(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      onRejectPlan(activeApproval.decisionId, rejectDraft.trim());
                      setShowRejectInput(false);
                      setRejectDraft("");
                      onDismiss();
                    }
                  }}
                />
                <Button
                  type="button"
                  variant="danger"
                  size="small"
                  onClick={() => {
                    onRejectPlan(activeApproval.decisionId, rejectDraft.trim());
                    setShowRejectInput(false);
                    setRejectDraft("");
                    onDismiss();
                  }}
                >
                  {t("agentsWorkspace.orchestrator.confirmRevise")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  onClick={() => setShowRejectInput(false)}
                >
                  {t("agentsWorkspace.rosterCancel")}
                </Button>
              </div>
            ) : (
              <>
                <span className="agents-decision-hint">
                  {t("agentsWorkspace.orchestrator.approvalPrompt")}
                </span>
                <div className="agents-orch-approval-actions">
                  <Button
                    type="button"
                    variant="ghost"
                    size="small"
                    onClick={() => setShowRejectInput(true)}
                  >
                    {t("agentsWorkspace.orchestrator.requestRevision")}
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="small"
                    onClick={() => {
                      onApprovePlan(activeApproval.decisionId);
                      onDismiss();
                    }}
                  >
                    {t("agentsWorkspace.orchestrator.approvePlan")}
                  </Button>
                </div>
              </>
            )}
          </footer>
        )}
      </section>
    </div>
  );

  if (isFullscreen && typeof document !== "undefined") {
    return createPortal(overlay, document.body);
  }
  return overlay;
}
