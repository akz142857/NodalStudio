import { invoke } from "./desktop-invoke";

export type LeadFollowUpMode = "advisory_only" | "authorized_auto";
export type LeadFollowUpSeverity = "routine" | "attention" | "critical";
export type RequirementTokenSource = "none" | "reported" | "estimated" | "mixed" | "unknown";

export interface LeadConsumerState {
  repoKey: string;
  mode: LeadFollowUpMode;
  paused: boolean;
  pausedReason: string | null;
  pausedAtMs: number | null;
  modelAssessmentEnabled: boolean;
  approvedEngine: string | null;
  approvedModel: string | null;
  lastCursorSeq: number;
  lastProcessedAtMs: number | null;
  leaseOwner: string | null;
  leaseUntilMs: number | null;
  updatedAtMs: number;
}

export interface LeadTopicDispatchRecord {
  dispatchKey: string;
  repoKey: string;
  assessmentId: string;
  eventSequence: number;
  milestoneId: string | null;
  topic: string | null;
  rootRequirementId: string | null;
  triggerKind: string;
  dispatchKind: string;
  severity: LeadFollowUpSeverity;
  conclusion: string;
  completedSummary: string;
  pendingVerification: string;
  blockersJson: string;
  decisionNeeded: string | null;
  nextStep: string;
  evidenceDigest: string;
  actionApplied: boolean;
  acknowledged: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface LeadFollowUpTopicSummary {
  key: string;
  milestoneId: string | null;
  topic: string | null;
  rootRequirementId: string | null;
  latestAssessmentId: string;
  triggerKind: string;
  severity: LeadFollowUpSeverity;
  conclusion: string;
  completedSummary: string;
  pendingVerification: string;
  blockers: string[];
  decisionNeeded: string | null;
  nextStep: string;
  permissionResult: string;
  usedModel: boolean;
  historical?: boolean;
  resolvedReason?: string | null;
  versionLabel?: string | null;
  evidenceReasonCode?: string | null;
  updatedAtMs: number;
}

export type LeadFollowUpAlertKind = "persisted" | "live_evidence_invalidated";

export interface LeadFollowUpAlert {
  assessmentId: string;
  milestoneId: string | null;
  topic: string | null;
  triggerKind: string;
  severity: LeadFollowUpSeverity;
  conclusion: string;
  decisionNeeded: string | null;
  nextStep: string;
  alertKind?: LeadFollowUpAlertKind;
  acknowledgeable?: boolean;
  versionLabel?: string | null;
  evidenceReasonCode?: string | null;
  updatedAtMs: number;
}

export interface LeadAssessmentRecord {
  id: string;
  repoKey: string;
  eventSequence: number;
  eventId: string;
  dedupKey: string;
  rootRequirementId: string | null;
  milestoneId: string | null;
  topic: string | null;
  taskId: string | null;
  planId: string | null;
  planVersion: number | null;
  triggerKind: string;
  mode: LeadFollowUpMode;
  usedModel: boolean;
  engine: string | null;
  model: string | null;
  status: string;
  severity: LeadFollowUpSeverity;
  conclusion: string;
  completedSummary: string;
  pendingVerification: string;
  blockersJson: string;
  decisionNeeded: string | null;
  nextStep: string;
  recommendedActionJson: string | null;
  permissionResult: string;
  policyRevisionAtStart: number;
  failureReason: string | null;
  retryCount: number;
  durationMs: number;
  tokensUsed: number | null;
  tokenSource: string;
  alertAcknowledged: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface RequirementCostLedger {
  repoKey: string;
  rootRequirementId: string;
  topic: string | null;
  milestoneId: string | null;
  assessmentCount: number;
  modelAssessmentCount: number;
  reworkCount: number;
  startCount: number;
  runCount: number;
  totalDurationMs: number;
  totalTokens: number;
  knownTokenRuns: number;
  unknownTokenRuns: number;
  tokenSource: RequirementTokenSource;
  maxReworkLimit: number;
  maxStartLimit: number;
  maxAssessmentLimit: number;
  extraBudgetAuthorized: number;
  budgetRevision: number;
  updatedAtMs: number;
}

export interface FollowUpMetricsSnapshot {
  eventsConsumed: number;
  routineProgrammatic: number;
  importantProcessed: number;
  reworkSkipped: number;
  modelAttempts: number;
  wouldSendModelAttempts: number;
  modelCalls: number;
  realDispatches: number;
  actionsApplied: number;
  actionsBlocked: number;
  staleDiscarded: number;
  preemptedByForeground: number;
}

export interface LeadFollowUpSnapshot {
  consumer: LeadConsumerState;
  pendingOutboxCount: number;
  topicSummaries: LeadFollowUpTopicSummary[];
  activeAlerts: LeadFollowUpAlert[];
  topicDispatches: LeadTopicDispatchRecord[];
  resolvedDispatchReasons?: Record<string, string>;
  recentAssessments: LeadAssessmentRecord[];
  costLedgers: RequirementCostLedger[];
  metrics: FollowUpMetricsSnapshot;
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function formatLedgerTokens(
  ledger: Pick<RequirementCostLedger, "totalTokens" | "knownTokenRuns" | "unknownTokenRuns" | "tokenSource">,
  unknownLabel: string,
  sourceLabel: string,
): string {
  if (ledger.knownTokenRuns === 0 && ledger.unknownTokenRuns > 0) {
    return unknownLabel;
  }
  if (ledger.knownTokenRuns === 0 && ledger.totalTokens === 0) {
    return "0";
  }
  const base = `${ledger.totalTokens.toLocaleString()} (${sourceLabel})`;
  if (ledger.unknownTokenRuns > 0) {
    return `${base} + ${unknownLabel}`;
  }
  return base;
}

export function isLedgerBudgetExhausted(ledger: RequirementCostLedger): boolean {
  const reworkCap = ledger.maxReworkLimit + ledger.extraBudgetAuthorized;
  const startCap = ledger.maxStartLimit + ledger.extraBudgetAuthorized * 2;
  const assessmentCap = ledger.maxAssessmentLimit + ledger.extraBudgetAuthorized;
  return (
    ledger.reworkCount >= reworkCap ||
    ledger.startCount >= startCap ||
    ledger.modelAssessmentCount >= assessmentCap
  );
}

export type LeadFollowUpPermissionKey =
  | "leadFollowUp.permission.advisoryOnly"
  | "leadFollowUp.permission.applied"
  | "leadFollowUp.permission.requiresHumanAuth"
  | "leadFollowUp.permission.unauthorizedMilestone"
  | "leadFollowUp.permission.budgetExhausted"
  | "leadFollowUp.permission.staleAuthority"
  | "leadFollowUp.permission.preempted"
  | "leadFollowUp.permission.blocked";

export function permissionResultMessageKey(raw: string): LeadFollowUpPermissionKey | null {
  if (!raw || raw === "not_applicable") return null;
  if (raw === "advisory_only_recorded") return "leadFollowUp.permission.advisoryOnly";
  if (raw.startsWith("applied::")) return "leadFollowUp.permission.applied";
  if (raw === "blocked::requires_human_authorization" || raw.includes("requires_human_authorization")) {
    return "leadFollowUp.permission.requiresHumanAuth";
  }
  if (raw === "blocked::unauthorized_milestone" || raw.includes("unauthorized_milestone")) {
    return "leadFollowUp.permission.unauthorizedMilestone";
  }
  if (raw === "budget_exhausted") return "leadFollowUp.permission.budgetExhausted";
  if (raw === "preempted_by_foreground") return "leadFollowUp.permission.preempted";
  if (
    raw === "policy_revision_changed" ||
    raw === "model_authority_changed" ||
    raw === "decision_revoked" ||
    raw === "plan_superseded" ||
    raw === "milestone_revision_changed" ||
    raw === "revoked_before_send" ||
    raw === "cancelled_in_flight"
  ) {
    return "leadFollowUp.permission.staleAuthority";
  }
  return "leadFollowUp.permission.blocked";
}

export type EvidenceLostReasonKey =
  | "leadUx.evidenceLost.reason.artifact_missing_on_disk"
  | "leadUx.evidenceLost.reason.missing_controlled_artifact"
  | "leadUx.evidenceLost.reason.integration_evidence_lost";

export function isEvidenceLostAlert(alert: {
  alertKind?: LeadFollowUpAlertKind;
  acknowledgeable?: boolean;
  assessmentId?: string;
  evidenceReasonCode?: string | null;
}): boolean {
  return (
    alert.alertKind === "live_evidence_invalidated" ||
    alert.acknowledgeable === false ||
    Boolean(alert.evidenceReasonCode) ||
    Boolean(alert.assessmentId?.startsWith("live-evidence-invalidated-"))
  );
}

export function evidenceLostReasonMessageKey(
  reasonCode?: string | null,
): EvidenceLostReasonKey {
  switch (reasonCode) {
    case "artifact_missing_on_disk":
      return "leadUx.evidenceLost.reason.artifact_missing_on_disk";
    case "missing_controlled_artifact":
      return "leadUx.evidenceLost.reason.missing_controlled_artifact";
    default:
      return "leadUx.evidenceLost.reason.integration_evidence_lost";
  }
}

export type LeadFollowUpTriggerKey =
  | "leadFollowUp.trigger.reworkExhausted"
  | "leadFollowUp.trigger.reworkStalled"
  | "leadFollowUp.trigger.rootStartBudgetExhausted"
  | "leadFollowUp.trigger.reviewRejected"
  | "leadFollowUp.trigger.stepFailed"
  | "leadFollowUp.trigger.stepBlocked"
  | "leadFollowUp.trigger.milestoneReady"
  | "leadFollowUp.trigger.milestoneIntegrationFailed"
  | "leadFollowUp.trigger.milestoneIntegrationPassed"
  | "leadFollowUp.trigger.milestoneAccepted"
  | "leadFollowUp.trigger.productFeedback"
  | "leadFollowUp.trigger.governanceChanged"
  | "leadFollowUp.trigger.executionHalted"
  | "leadFollowUp.trigger.routineProgress";

export function triggerKindMessageKey(raw: string): LeadFollowUpTriggerKey {
  switch (raw) {
    case "rework_exhausted":
      return "leadFollowUp.trigger.reworkExhausted";
    case "rework_stalled":
      return "leadFollowUp.trigger.reworkStalled";
    case "root_start_budget_exhausted":
      return "leadFollowUp.trigger.rootStartBudgetExhausted";
    case "review_rejected":
      return "leadFollowUp.trigger.reviewRejected";
    case "test_regression":
    case "step_failed":
      return "leadFollowUp.trigger.stepFailed";
    case "step_blocked":
      return "leadFollowUp.trigger.stepBlocked";
    case "milestone_ready_for_integration":
      return "leadFollowUp.trigger.milestoneReady";
    case "milestone_integration_failed":
    case "milestone_review_changes_requested":
      return "leadFollowUp.trigger.milestoneIntegrationFailed";
    case "milestone_integration_passed":
      return "leadFollowUp.trigger.milestoneIntegrationPassed";
    case "milestone_accepted":
      return "leadFollowUp.trigger.milestoneAccepted";
    case "product_feedback":
    case "milestone_experience_changes_requested":
      return "leadFollowUp.trigger.productFeedback";
    case "policy_changed":
    case "sharing_policy_changed":
    case "decision_revoked":
      return "leadFollowUp.trigger.governanceChanged";
    case "task_frozen":
    case "task_cancelled":
    case "milestone_frozen":
    case "milestone_cancelled":
    case "lead_cancelled":
      return "leadFollowUp.trigger.executionHalted";
    default:
      return "leadFollowUp.trigger.routineProgress";
  }
}

export function setAgentLeadFollowUpControl(
  projectPath: string,
  repoKey: string,
  options: {
    mode?: LeadFollowUpMode;
    paused?: boolean;
    pausedReason?: string | null;
    modelAssessmentEnabled?: boolean;
    approvedEngine?: string | null;
    approvedModel?: string | null;
  },
) {
  return invoke<LeadConsumerState>("set_agent_lead_follow_up_control", {
    projectPath,
    repoKey,
    mode: options.mode ?? null,
    paused: options.paused ?? null,
    pausedReason: options.pausedReason ?? null,
    modelAssessmentEnabled: options.modelAssessmentEnabled ?? null,
    approvedEngine: options.approvedEngine ?? null,
    approvedModel: options.approvedModel ?? null,
  });
}

export function authorizeRequirementExtraBudget(
  projectPath: string,
  repoKey: string,
  rootRequirementId: string,
  extraUnits: number,
) {
  return invoke<RequirementCostLedger>("authorize_requirement_extra_budget", {
    projectPath,
    repoKey,
    rootRequirementId,
    extraUnits,
  });
}

export function acknowledgeLeadFollowUpAlert(
  projectPath: string,
  repoKey: string,
  assessmentId: string,
) {
  return invoke<boolean>("acknowledge_lead_follow_up_alert", {
    projectPath,
    repoKey,
    assessmentId,
  });
}
