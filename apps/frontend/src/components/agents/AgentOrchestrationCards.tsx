import { useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n, type Translate } from "../../i18n";
import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
import type {
  AgentNativeTool,
  AgentRoleRecord,
} from "../code-view/agents/agent-types";
import { ActionIcon } from "../ActionIcon";
import {
  cleanListItemPrefix,
  planStatusLabel,
  stepModeLabel,
  stepStateLabel,
  type ActiveDelegationEntry,
  type OrchestratorVerdictEntry,
  type PendingHumanDecision,
} from "./agent-orchestration";
import { AgentAvatar, resolveAgentIdentity } from "./avatar";

const ORCHESTRATOR_TOOL_NAMES = new Set([
  "nodal_roster_list",
  "nodal_plan_upsert",
  "nodal_step_dispatch",
  "nodal_artifact_read",
  "nodal_ask_human",
  "nodal_task_verdict",
]);

function friendlyOrchestratorToolLabel(name: string, t: Translate): string {
  switch (name) {
    case "nodal_roster_list":
      return t("agentsWorkspace.orchestrator.tool.rosterList");
    case "nodal_plan_upsert":
      return t("agentsWorkspace.orchestrator.tool.planUpsert");
    case "nodal_step_dispatch":
      return t("agentsWorkspace.orchestrator.tool.stepDispatch");
    case "nodal_artifact_read":
      return t("agentsWorkspace.orchestrator.tool.artifactRead");
    case "nodal_ask_human":
      return t("agentsWorkspace.orchestrator.tool.askHuman");
    case "nodal_task_verdict":
      return t("agentsWorkspace.orchestrator.tool.taskVerdict");
    default:
      return name;
  }
}

/**
 * Highlights core MCP orchestration calls while collapsing noisy shell/read probes
 * into a single expandable summary pill.
 */
export function TurnToolActivityBar({
  toolsUsed,
}: {
  toolsUsed: readonly string[];
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  if (toolsUsed.length === 0) return null;

  const orchTools: string[] = [];
  const probeTools: string[] = [];
  for (const name of toolsUsed) {
    if (ORCHESTRATOR_TOOL_NAMES.has(name)) {
      orchTools.push(name);
    } else {
      probeTools.push(name);
    }
  }

  return (
    <div className="agents-turn-tools-wrap">
      <div className="agents-workspace-context-pills">
        {orchTools.map((toolName) => (
          <span
            key={toolName}
            className="agents-workspace-context-pill agents-workspace-context-pill--orch"
          >
            {friendlyOrchestratorToolLabel(toolName, t)}
          </span>
        ))}
        {probeTools.length === 1 && (
          <span className="agents-workspace-context-pill" title={probeTools[0]}>
            {probeTools[0]}
          </span>
        )}
        {probeTools.length > 1 && (
          <button
            type="button"
            className="agents-turn-probe-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <span>{t("agentsWorkspace.orchestrator.foldedChecks", { count: probeTools.length })}</span>
            <ActionIcon name="chevronDown" />
          </button>
        )}
      </div>
      {expanded && probeTools.length > 1 && (
        <ul className="agents-turn-probe-list">
          {probeTools.map((cmd, idx) => (
            <li key={`${cmd}-${idx}`}>
              <code>{cmd}</code>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Focused approval & human decision card docked directly above the main chat composer
 * so users never lose attention focus when L1/L2 pauses for confirmation.
 */
export function OrchestratorDecisionDock({
  plan,
  toolLabels,
  pendingApproval,
  pendingQuestions,
  onApprovePlan,
  onRejectPlan,
  onRespondQuestion,
  onOpenFullPlan,
}: {
  plan: OrchestratorPlan | null;
  toolLabels: Record<AgentNativeTool, string>;
  pendingApproval: PendingHumanDecision | null;
  pendingQuestions: readonly PendingHumanDecision[];
  onApprovePlan: (decisionId: string) => void;
  onRejectPlan: (decisionId: string, feedback: string) => void;
  onRespondQuestion: (decisionId: string, answer: string) => void;
  onOpenFullPlan: () => void;
}) {
  const { t } = useI18n();
  const [showRejectInput, setShowRejectInput] = useState(false);
  const [rejectDraft, setRejectDraft] = useState("");
  const [replyByDecisionId, setReplyByDecisionId] = useState<Record<string, string>>({});

  const activeApproval = pendingApproval && !pendingApproval.resolved ? pendingApproval : null;
  const openQuestions = pendingQuestions.filter((q) => !q.resolved);

  if (!activeApproval && openQuestions.length === 0) {
    return null;
  }

  const previewCriteria = plan ? plan.acceptanceCriteria.slice(0, 2) : [];
  const hiddenCriteriaCount = plan ? Math.max(0, plan.acceptanceCriteria.length - previewCriteria.length) : 0;

  return (
    <div
      className="agents-decision-dock"
      role="region"
      aria-label={t("agentsWorkspace.orchestrator.humanDecisionNeeded")}
    >
      {activeApproval && (
        <div className="agents-decision-card">
          <div className="agents-decision-head">
            <span className="agents-orch-inline-dot" data-tone="warn" />
            <span className="agents-orch-badge" data-tone="warn">
              {t("agentsWorkspace.orchestrator.planStatus.awaiting_approval")}
            </span>
            <strong className="agents-decision-title">
              {plan?.title ?? activeApproval.question}
            </strong>
            {plan && (
              <span className="agents-mission-count-pill">{plan.autonomyLevel}</span>
            )}
            {plan && (
              <button
                type="button"
                className="agents-orch-inline-link"
                onClick={onOpenFullPlan}
              >
                {t("agentsWorkspace.orchestrator.viewFullPlan")}
              </button>
            )}
          </div>

          {plan && plan.steps.length > 0 && (
            <div className="agents-decision-steps">
              {plan.steps.map((step, idx) => (
                <span key={step.id} className="agents-decision-step-chip">
                  <span className="agents-decision-step-idx">{idx + 1}</span>
                  <span>{stepModeLabel(step.mode, t)}</span>
                  <span className="agents-decision-step-sep">·</span>
                  <span>{step.assigneeLabel}</span>
                  {step.assigneeTool && (
                    <span className="agents-decision-step-engine">({toolLabels[step.assigneeTool]})</span>
                  )}
                </span>
              ))}
            </div>
          )}

          {previewCriteria.length > 0 && (
            <div className="agents-decision-criteria-preview">
              <ol className="agents-decision-criteria-list">
                {previewCriteria.map((item, idx) => (
                  <li key={`dock-c-${idx}`}>{cleanListItemPrefix(item)}</li>
                ))}
              </ol>
              {(hiddenCriteriaCount > 0 || (plan && plan.constraints.length > 0)) && (
                <button
                  type="button"
                  className="agents-decision-more-btn"
                  onClick={onOpenFullPlan}
                >
                  {t("agentsWorkspace.orchestrator.viewFullPlan")}
                  {" · "}
                  {t("agentsWorkspace.orchestrator.criteriaCount", { count: plan?.acceptanceCriteria.length ?? 0 })}
                  {plan && plan.constraints.length > 0
                    ? ` / ${t("agentsWorkspace.orchestrator.constraintsCount", { count: plan.constraints.length })}`
                    : ""}
                </button>
              )}
            </div>
          )}

          <div className="agents-decision-footer">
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
                    } else if (e.key === "Escape") {
                      setShowRejectInput(false);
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
                    onClick={() => onApprovePlan(activeApproval.decisionId)}
                  >
                    {t("agentsWorkspace.orchestrator.approvePlan")}
                  </Button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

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
 * Interactive approvals live in OrchestratorDecisionDock right above the composer;
 * full plan details & deliverable reports open in the Mission Reader overlay.
 */
export function OrchestratorChatStrip({
  plan,
  delegations,
  sessions,
  toolLabels,
  verdict,
  onOpenPlanReader,
  onResumeInterruptedPlan,
  onJumpToSession,
}: {
  plan: OrchestratorPlan | null;
  delegations: readonly ActiveDelegationEntry[];
  sessions: readonly AgentRoleRecord[];
  toolLabels: Record<AgentNativeTool, string>;
  verdict: OrchestratorVerdictEntry | null;
  onOpenPlanReader: () => void;
  onResumeInterruptedPlan?: (planId: string) => void;
  onJumpToSession: (roleId: string) => void;
}) {
  const { t } = useI18n();
  const latestDelegation = delegations[delegations.length - 1] ?? null;
  const completedSteps = plan ? plan.steps.filter((s) => s.state === "completed").length : 0;

  if (!plan && !latestDelegation && !verdict) {
    return null;
  }

  return (
    <div className="agents-orch-strip-stack" aria-label={t("agentsWorkspace.orchestrator.planTitle")}>
      {plan && (
        <div className="agents-orch-inline-row" data-status={plan.status}>
          <span className="agents-orch-inline-dot" data-tone={
            plan.status === "accepted"
              ? "ok"
              : plan.status === "awaiting_approval"
                ? "warn"
                : plan.status === "blocked" || plan.status === "needs_changes"
                  ? "danger"
                  : "accent"
          } />
          <span className="agents-orch-inline-text">
            <strong>{plan.title}</strong>
            <span>
              {completedSteps}/{plan.steps.length} · {planStatusLabel(plan.status, plan.approved, t)}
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
          <button
            type="button"
            className="agents-orch-inline-link"
            onClick={onOpenPlanReader}
          >
            {t("agentsWorkspace.orchestrator.viewDetails")}
          </button>
        </div>
      )}

      {latestDelegation && (() => {
        const role = sessions.find((s) => s.id === latestDelegation.targetRoleId);
        const identity = role ? resolveAgentIdentity(role) : null;
        const isReadOnlyCheck = latestDelegation.mode === "read_only" || latestDelegation.mode === "verify";
        const unchangedVerified = isReadOnlyCheck
          && latestDelegation.status === "completed"
          && !latestDelegation.contractViolation
          && latestDelegation.beforeFingerprint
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
            <button
              type="button"
              className="agents-orch-inline-link"
              onClick={() => onJumpToSession(latestDelegation.targetRoleId)}
            >
              {t("agentsWorkspace.orchestrator.openSpecialistSession")}
            </button>
          </div>
        );
      })()}

      {verdict && (
        <div className="agents-orch-inline-row" data-status={verdict.verdict}>
          <span
            className="agents-orch-inline-dot"
            data-tone={verdict.verdict === "accepted" ? "ok" : verdict.verdict === "needs_changes" ? "warn" : "danger"}
          />
          <span className="agents-orch-inline-text">
            <strong>{t(`agentsWorkspace.orchestrator.verdict.${verdict.verdict}`)}</strong>
            <span>{verdict.summary}</span>
          </span>
          {verdict.diffFingerprint && (
            <code className="agents-orch-fp">{verdict.diffFingerprint.slice(0, 8)}</code>
          )}
          <button
            type="button"
            className="agents-orch-inline-link"
            onClick={onOpenPlanReader}
          >
            {t("agentsWorkspace.orchestrator.viewDetails")}
          </button>
        </div>
      )}
    </div>
  );
}
