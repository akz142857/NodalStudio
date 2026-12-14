import { orderedPlanSteps } from "./pipeline-progress";
import { useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
import type {
  AgentNativeTool,
  AgentRoleRecord,
} from "../code-view/agents/agent-types";
import {
  approvalMatchesPlan,
  cleanListItemPrefix,
  planStatusLabel,
  stepModeLabel,
  stepStateLabel,
  type ActiveDelegationEntry,
  type OrchestratorVerdictEntry,
  type PendingHumanDecision,
} from "./agent-orchestration";
import { AgentAvatar, resolveAgentIdentity } from "./avatar";

export function OrchestratorTurnDecisions({
  decisions,
  plansById,
  toolLabels,
  onApprovePlan,
  onRejectPlan,
  onRespondQuestion,
  onOpenFullPlan,
}: {
  decisions: readonly PendingHumanDecision[];
  plansById: Readonly<Record<string, OrchestratorPlan>>;
  toolLabels: Record<AgentNativeTool, string>;
  onApprovePlan: (decisionId: string) => void;
  onRejectPlan: (decisionId: string, feedback: string) => void;
  onRespondQuestion: (decisionId: string, answer: string) => void;
  onOpenFullPlan: (planId: string) => void;
}) {
  const { t } = useI18n();
  const [rejection, setRejection] = useState<{ decisionId: string; draft: string } | null>(null);
  const [replyByDecisionId, setReplyByDecisionId] = useState<Record<string, string>>({});

  const approvals = decisions.flatMap((decision) => {
    const plan = decision.planId ? plansById[decision.planId] : undefined;
    return plan && approvalMatchesPlan(decision, plan) ? [{ decision, plan }] : [];
  });
  const openQuestions = decisions.filter((decision) => decision.kind === "human_question" && !decision.resolved);

  if (approvals.length === 0 && openQuestions.length === 0) {
    return null;
  }

  return (
    <div
      className="agents-turn-decisions"
      role="region"
      aria-label={t("agentsWorkspace.orchestrator.humanDecisionNeeded")}
    >
      {approvals.map(({ decision: activeApproval, plan }) => {
        const rejectDraft = rejection?.decisionId === activeApproval.decisionId ? rejection.draft : undefined;
        const previewCriteria = plan.acceptanceCriteria.slice(0, 2);
        const hiddenCriteriaCount = plan.acceptanceCriteria.length - previewCriteria.length;
        return (
          <div className="agents-decision-card" key={activeApproval.decisionId}>
            <div className="agents-decision-head">
              <span className="agents-orch-inline-dot" data-tone="warn" />
              <span className="agents-orch-badge" data-tone="warn">
                {t("agentsWorkspace.orchestrator.planStatus.awaiting_approval")}
              </span>
              <strong className="agents-decision-title">
                {plan.title}
              </strong>
              <span className="agents-mission-count-pill">{plan.autonomyLevel}</span>
              <button
                type="button"
                className="agents-orch-inline-link"
                onClick={() => onOpenFullPlan(plan.id)}
              >
                {t("agentsWorkspace.orchestrator.viewFullPlan")}
              </button>
            </div>

            {plan.steps.length > 0 && (
              <div className="agents-decision-steps">
                {orderedPlanSteps(plan).map((step, idx) => (
                  <span key={step.id} className="agents-decision-step-chip">
                    <span className="agents-decision-step-idx">{idx + 1}</span>
                    <span>{stepModeLabel(step.mode, t)}</span>
                    <span className="agents-decision-step-sep">·</span>
                    <span>{step.localTest ? t("agentPipeline.engine.local_test") : step.assigneeLabel}</span>
                    {!step.localTest && step.assigneeTool && (
                      <span className="agents-decision-step-engine">({toolLabels[step.assigneeTool]}{step.assigneeModel && " · " + step.assigneeModel})</span>
                    )}
                  </span>
                ))}
              </div>
            )}

            {previewCriteria.length > 0 && (
              <div className="agents-decision-criteria-preview">
                <ol className="agents-decision-criteria-list">
                  {previewCriteria.map((item, idx) => (
                    <li key={idx}>{cleanListItemPrefix(item)}</li>
                  ))}
                </ol>
                {(hiddenCriteriaCount > 0 || plan.constraints.length > 0) && (
                  <button
                    type="button"
                    className="agents-decision-more-btn"
                    onClick={() => onOpenFullPlan(plan.id)}
                  >
                    {t("agentsWorkspace.orchestrator.viewFullPlan")}
                    {" · "}
                    {t("agentsWorkspace.orchestrator.criteriaCount", { count: plan.acceptanceCriteria.length })}
                    {plan.constraints.length > 0
                      ? ` / ${t("agentsWorkspace.orchestrator.constraintsCount", { count: plan.constraints.length })}`
                      : ""}
                  </button>
                )}
              </div>
            )}

            <div className="agents-decision-footer">
              {rejectDraft !== undefined ? (
                <div className="agents-orch-reject-row">
                  <input
                    type="text"
                    className="agents-orch-text-input"
                    value={rejectDraft}
                    placeholder={t("agentsWorkspace.orchestrator.rejectPlaceholder")}
                    autoFocus
                    onChange={(e) => setRejection({ decisionId: activeApproval.decisionId, draft: e.currentTarget.value })}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        onRejectPlan(activeApproval.decisionId, rejectDraft.trim());
                        setRejection(null);
                      } else if (e.key === "Escape") {
                        setRejection(null);
                      }
                    }}
                  />
                  <Button
                    type="button"
                    variant="danger"
                    size="small"
                    onClick={() => {
                      onRejectPlan(activeApproval.decisionId, rejectDraft.trim());
                      setRejection(null);
                    }}
                  >
                    {t("agentsWorkspace.orchestrator.confirmRevise")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="small"
                    onClick={() => setRejection(null)}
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
                      onClick={() => setRejection({ decisionId: activeApproval.decisionId, draft: "" })}
                    >
                      {t("agentsWorkspace.orchestrator.requestRevision")}
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="small"
                      onClick={() => onApprovePlan(activeApproval.decisionId)}
                    >
                      {t("agentsWorkspace.orchestrator.approvePlan")}
                    </Button>
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })}

      {openQuestions.map((decision) => {
        const reply = replyByDecisionId[decision.decisionId] ?? "";
        return (
          <div key={decision.decisionId} className="agents-decision-card">
            <div className="agents-decision-head">
              <span className="agents-orch-inline-dot" data-tone="accent" />
              <span className="agents-orch-badge" data-tone="accent">
                {t("agentsWorkspace.orchestrator.humanDecisionNeeded")}
              </span>
              <strong className="agents-decision-title">{decision.question}</strong>
            </div>
            {decision.context && (
              <p className="agents-decision-context">{decision.context}</p>
            )}
            {decision.options.length > 0 && (
              <div className="agents-orch-option-pills">
                {decision.options.map((opt) => (
                  <Button
                    key={opt}
                    type="button"
                    variant="secondary"
                    size="small"
                    onClick={() => onRespondQuestion(decision.decisionId, opt)}
                  >
                    {opt}
                  </Button>
                ))}
              </div>
            )}
            <div className="agents-orch-reject-row">
              <input
                type="text"
                className="agents-orch-text-input"
                value={reply}
                placeholder={t("agentsWorkspace.orchestrator.replyPlaceholder")}
                onChange={(e) => {
                  const val = e.currentTarget.value;
                  setReplyByDecisionId((prev) => ({ ...prev, [decision.decisionId]: val }));
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter" && reply.trim()) {
                    e.preventDefault();
                    onRespondQuestion(decision.decisionId, reply.trim());
                    setReplyByDecisionId((prev) => ({ ...prev, [decision.decisionId]: "" }));
                  }
                }}
              />
              <Button
                type="button"
                variant="primary"
                size="small"
                disabled={!reply.trim()}
                onClick={() => {
                  if (!reply.trim()) return;
                  onRespondQuestion(decision.decisionId, reply.trim());
                  setReplyByDecisionId((prev) => ({ ...prev, [decision.decisionId]: "" }));
                }}
              >
                {t("agentsWorkspace.orchestrator.submitDecision")}
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Compact one-line status receipt inside the Lead chat stream.
 * Interactive approvals live alongside the originating turn;
 * full plan details & deliverable reports open in the Mission Reader overlay.
 */
export function OrchestratorChatStrip({
  plan,
  delegations,
  sessions,
  toolLabels,
  verdict,
  leadReported,
  onOpenPlanReader,
  onResumeInterruptedPlan,
  onOpenArtifact,
}: {
  plan: OrchestratorPlan | null;
  delegations: readonly ActiveDelegationEntry[];
  sessions: readonly AgentRoleRecord[];
  toolLabels: Record<AgentNativeTool, string>;
  verdict: OrchestratorVerdictEntry | null;
  leadReported?: boolean;
  onOpenPlanReader?: () => void;
  onResumeInterruptedPlan?: (planId: string) => void;
  onOpenArtifact: (artifactId: string) => void;
}) {
  const { t } = useI18n();
  const latestDelegation = plan ? [...delegations].reverse().find((entry) => {
    if (entry.planId !== plan.id) return false;
    const step = plan.steps.find((step) => step.id === entry.stepId && step.assigneeRoleId === entry.targetRoleId);
    return step && (Boolean(step.artifactId && step.artifactId === entry.artifact?.id)
      || (step.attempt > 0 && (entry.planVersion ?? undefined) === plan.version));
  }) : delegations.at(-1);
  const dispatched = plan?.steps.filter((step) => step.attempt > 0 || Boolean(step.artifactId)).length ?? 0;
  const cannotDispatch = Boolean(plan?.preflightIssues?.length);
  const awaitingAcceptance = Boolean(plan?.steps.some((step) => step.mode === "write")) && !verdict;
  const preflightIssue = plan?.preflightIssues?.find((issue) => issue.reason === "no_independent_verifier")
    ?? plan?.preflightIssues?.[0];
  const acceptanceReason = verdict?.summary || verdict?.gateFailures?.[0]
    || (preflightIssue ? t(`agentsWorkspace.evidence.preflight.${preflightIssue.reason}`) : undefined);

  if (!plan && !latestDelegation && !verdict) {
    return null;
  }

  return (
    <div className="agents-orch-strip-stack" aria-label={t(plan ? "agentsWorkspace.orchestrator.planTitle" : "agentsWorkspace.mission.delegationsTitle")}>
      {plan && (
        <div className="agents-orch-inline-row" data-status={plan.status}>
          <span className="agents-orch-inline-dot" data-tone={
            plan.status === "accepted"
              ? "ok"
              : plan.status === "awaiting_approval"
                ? "warn"
                : plan.status === "blocked" || plan.status === "needs_changes"
                  ? "warn"
                  : "accent"
          } />
          <span className="agents-orch-inline-text">
            <strong>{plan.title}</strong>
            <span>
              {leadReported && <>{t("agentsWorkspace.evidence.leadReported")} · </>}
              {dispatched === 0 ? t("agentsWorkspace.evidence.notDispatched")
                : t("agentsWorkspace.evidence.dispatchedSteps", { count: dispatched, total: plan.steps.length })}
              {cannotDispatch && <> · {t("agentsWorkspace.evidence.planBlocked")}</>}
              {!cannotDispatch && plan.status !== "blocked" && <> · {planStatusLabel(plan.status, plan.approved, t)}</>}
            </span>
          </span>
          {plan.status === "interrupted" && onResumeInterruptedPlan && (
            <button
              type="button"
              className="agents-orch-inline-link"
              onClick={() => onResumeInterruptedPlan(plan.id)}
            >
              {t("agentsWorkspace.orchestrator.resumePlan")}
            </button>
          )}
          {onOpenPlanReader && <button
            type="button"
            className="agents-orch-inline-link"
            onClick={onOpenPlanReader}
          >
            {t("agentsWorkspace.orchestrator.viewDetails")}
          </button>}
        </div>
      )}

      {latestDelegation && (() => {
        const role = sessions.find((s) => s.id === latestDelegation.targetRoleId);
        const identity = role ? resolveAgentIdentity(role) : null;
        const artifactId = latestDelegation.artifact?.id;
        const isReadOnlyCheck = latestDelegation.mode === "read_only" || latestDelegation.mode === "verify";
        const unchangedVerified = isReadOnlyCheck
          && latestDelegation.status === "completed"
          && !latestDelegation.contractViolation
          && latestDelegation.beforeFingerprint
          && latestDelegation.beforeFingerprint !== "unavailable"
          && latestDelegation.afterFingerprint === latestDelegation.beforeFingerprint;
        return (
          <div className="agents-orch-inline-row" data-status={latestDelegation.status}>
            {identity && (
              <AgentAvatar
                portraitId={identity.portraitId}
                size="xs"
                badge={latestDelegation.status === "running" ? "running" : null}
              />
            )}
            <span className="agents-orch-inline-text">
              <strong>{latestDelegation.targetRoleLabel}</strong>
              <span>
                {toolLabels[latestDelegation.targetTool]} · {stepModeLabel(latestDelegation.mode, t)} · {stepStateLabel(latestDelegation.status, false, t)}
              </span>
            </span>
            {unchangedVerified && (
              <span className="agents-orch-badge" data-tone="ok">
                {t("agentsWorkspace.orchestrator.zeroMutationVerified")}
              </span>
            )}
            {latestDelegation.contractViolation && (
              <span className="agents-orch-badge" data-tone="danger">
                {t("agentsWorkspace.orchestrator.stateViolation")}
              </span>
            )}
            {artifactId && <button
              type="button"
              className="agents-orch-inline-link"
              onClick={() => onOpenArtifact(artifactId)}
            >
              {t("agentsWorkspace.orchestrator.peekReport")}
            </button>}
          </div>
        );
      })()}

      {(verdict || awaitingAcceptance) && (
        <div className="agents-orch-inline-row" data-status={verdict?.verdict}>
          <span
            className="agents-orch-inline-dot"
            data-tone={verdict?.verdict === "accepted" ? "ok" : "warn"}
          />
          <span className="agents-orch-inline-text">
            <strong>{verdict?.verdict === "blocked" || cannotDispatch ? t("agentsWorkspace.evidence.acceptanceBlocked")
              : verdict ? t(`agentsWorkspace.orchestrator.verdict.${verdict.verdict}`)
              : t("agentsWorkspace.evidence.acceptancePending")}</strong>
            {acceptanceReason && <span title={acceptanceReason}>{acceptanceReason}</span>}
          </span>
          {verdict?.diffFingerprint && (
            <code className="agents-orch-fp">{verdict.diffFingerprint.slice(0, 8)}</code>
          )}
          {onOpenPlanReader && <button
            type="button"
            className="agents-orch-inline-link"
            onClick={onOpenPlanReader}
          >
            {t("agentsWorkspace.orchestrator.viewDetails")}
          </button>}
        </div>
      )}
    </div>
  );
}
