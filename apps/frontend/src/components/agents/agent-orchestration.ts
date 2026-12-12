import { DEFAULT_AUTONOMY } from "./task-autonomy";
import type { Translate } from "../../i18n";
import type {
  AgentNativeTool,
  AgentRoleRecord,
  AgentWorkspaceDefaults,
} from "../code-view/agents/agent-types";
import { LEAD_AGENT_ID } from "../code-view/agents/agent-types";
import type {
  AgentOrchestratorEvent,
  AutonomyLevel,
  OrchestratorArtifact,
  OrchestratorMode,
  OrchestratorPlan,
  OrchestratorRosterMember,
  OrchestratorTurnConfig,
  StepExecutionMode,
  VerifiedCriterion,
} from "../../platform/agent-cli-driver";
import { isInstalledAgentCli, type NativeAgentToolStatus } from "../../platform/agent-tools";
import { resolveEffectiveAgentRuntime } from "./model-picker/engine-capabilities";

export interface RoleCapabilitySpec {
  defaultReadOnly: boolean;
  canEditWorkspace: boolean;
}

export function deriveRoleCapabilities(role: AgentRoleRecord): RoleCapabilitySpec {
  const isLead = role.id === LEAD_AGENT_ID || role.isLead === true;
  if (isLead) {
    return { defaultReadOnly: true, canEditWorkspace: false };
  }
  switch (role.presetKey) {
    case "architect":
    case "reviewer":
    case "tester":
    case "database":
      return { defaultReadOnly: true, canEditWorkspace: false };
    case "developer":
    case "custom":
    default:
      return { defaultReadOnly: false, canEditWorkspace: true };
  }
}

export function buildOrchestratorTurnConfig(params: {
  taskId?: string | null;
  leadRunId?: string;
  repoKey: string;
  leadSession: AgentRoleRecord;
  leadConversationId?: string;
  sessions: readonly AgentRoleRecord[];
  nativeTools: readonly NativeAgentToolStatus[];
  defaultNativeTool: AgentNativeTool;
  workspaceDefaults?: AgentWorkspaceDefaults | null;
  providerSessionIdBySession: Record<string, string>;
  sessionScopeKey: (sessionId: string) => string;
  orchestratorMode: OrchestratorMode;
  autonomyLevel: AutonomyLevel;
  preferCrossEngineReview: boolean;
  contextFiles: readonly string[];
  backgroundProjectPath?: string;
}): OrchestratorTurnConfig {
  const effectiveDefaults: AgentWorkspaceDefaults = params.workspaceDefaults ?? {
    nativeTool: params.defaultNativeTool,
    model: null,
    reasoningEffort: "default",
    fastMode: false,
    cliSandbox: "workspace_write",
  };

  const lead = resolveEffectiveAgentRuntime(params.leadSession, effectiveDefaults, params.defaultNativeTool);
  const roster: OrchestratorRosterMember[] = params.sessions.map((session) => {
    const resolved = resolveEffectiveAgentRuntime(session, effectiveDefaults, params.defaultNativeTool);
    const tool = resolved.tool;
    // Resolve at each planning turn, including revisions of tasks with pre-existing workers.
    // An explicit null means the user chose the engine default, unlike an unset model.
    const inheritLeadModel = params.backgroundProjectPath && !session.isLead && session.createdBy === "system"
      && session.id.startsWith("nodal-pipeline-") && tool === lead.tool && !resolved.isUsingWorkspaceDefault
      && session.runtime?.model === undefined && !resolved.model;
    const caps = params.backgroundProjectPath && resolved.cliSandbox === "plan_readonly"
      ? { defaultReadOnly: true, canEditWorkspace: false } : deriveRoleCapabilities(session);
    const toolInstalled = params.nativeTools.some((status) => status.id === tool && isInstalledAgentCli(status));
    const sessionToolKey = `${params.sessionScopeKey(session.id)}:${tool}`;
    return {
      id: session.id,
      label: session.label,
      presetKey: session.presetKey ?? null,
      mandate: session.mandate ?? null,
      isLead: session.id === LEAD_AGENT_ID || session.isLead === true,
      nativeTool: tool,
      model: inheritLeadModel ? lead.model : resolved.model,
      reasoningEffort: resolved.reasoningEffort !== "default" ? resolved.reasoningEffort : null,
      fastMode: resolved.fastMode,
      cliSandbox: resolved.rawCliSandbox !== "inherit" ? resolved.rawCliSandbox : null,
      toolInstalled,
      providerSessionId: params.providerSessionIdBySession[sessionToolKey] ?? null,
      defaultReadOnly: caps.defaultReadOnly,
      canEditWorkspace: caps.canEditWorkspace,
    };
  });

  return {
    taskId: params.taskId ?? null,
    ...(params.backgroundProjectPath ? { backgroundProjectPath: params.backgroundProjectPath } : {}),
    ...(params.leadRunId ? { leadRunId: params.leadRunId } : {}),
    repoKey: params.repoKey,
    leadSessionId: params.leadConversationId ?? params.leadSession.id,
    leadRoleId: params.leadSession.id,
    leadLabel: params.leadSession.label,
    orchestratorMode: params.orchestratorMode,
    autonomyLevel: params.autonomyLevel,
    preferCrossEngineReview: params.preferCrossEngineReview,
    roster,
    contextFiles: params.contextFiles.slice(0, 60),
  };
}

export interface ActiveDelegationEntry {
  taskId?: string | null;
  leadRunId?: string;
  delegationId: string;
  requestId: string;
  repoKey: string;
  worktreePath?: string;
  planId: string | null;
  planVersion?: number;
  stepId: string | null;
  targetRoleId: string;
  targetRoleLabel: string;
  targetTool: AgentNativeTool;
  mode: StepExecutionMode;
  title: string;
  goal: string;
  status: "running" | "completed" | "failed" | "blocked" | "cancelled" | "contract_violation";
  crossEngine: boolean;
  contractViolation: boolean;
  violationReason: string | null;
  beforeFingerprint: string | null;
  afterFingerprint: string | null;
  dirtyFilesDelta: string[];
  artifact: OrchestratorArtifact | null;
  providerSessionId?: string | null;
  startedAt: string;
  completedAt: string | null;
}

export interface PendingHumanDecision {
  taskId?: string | null;
  decisionId: string;
  repoKey: string;
  kind: "plan_approval" | "human_question";
  planId: string | null;
  planVersion?: number;
  leadSessionId?: string;
  leadRunId?: string;
  question: string;
  options: string[];
  context: string | null;
  resolved: boolean;
  approved: boolean | null;
  answer: string | null;
}

export interface OrchestratorVerdictEntry {
  planId: string;
  planVersion?: number;
  repoKey: string;
  verdict: "accepted" | "needs_changes" | "blocked";
  summary: string;
  diffFingerprint: string | null;
  verifiedCriteria: VerifiedCriterion[];
  objectiveChecksPassed: boolean;
  gateFailures?: string[];
  recordedAt: string;
}

export function approvalMatchesPlan(decision: PendingHumanDecision | null, plan: OrchestratorPlan | null): boolean {
  return Boolean(decision && plan && !decision.resolved && decision.kind === "plan_approval"
    && plan.status === "awaiting_approval" && decision.planId === plan.id && decision.planVersion === plan.version);
}

/** Keep a live decision in the run that requested it, even when a plan is revised in a later turn. */
export function pendingDecisionsByRun(
  state: Pick<RepoOrchestrationState, "decisions" | "plansById">,
  conversationId: string,
  runIds: ReadonlySet<string>,
  liveRunId?: string,
): Map<string, PendingHumanDecision[]> {
  const byRun = new Map<string, PendingHumanDecision[]>();
  for (const decision of state.decisions) {
    if (decision.resolved || (decision.leadSessionId && decision.leadSessionId !== conversationId)) continue;
    const plan = decision.planId ? state.plansById[decision.planId] ?? null : null;
    if (decision.kind === "plan_approval" && !approvalMatchesPlan(decision, plan)) continue;
    if (decision.planVersion !== undefined && plan && decision.planVersion !== plan.version) continue;
    // Older event payloads carry the conversation, but may omit the run.
    const runId = decision.leadRunId ?? (decision.leadSessionId === conversationId ? liveRunId : undefined)
      ?? plan?.leadRunId;
    if (!runId || !runIds.has(runId)) continue;
    const related = byRun.get(runId) ?? [];
    related.push(decision);
    byRun.set(runId, related);
  }
  return byRun;
}

export interface RepoOrchestrationState {
  plansById: Record<string, OrchestratorPlan>;
  activePlanId: string | null;
  delegations: ActiveDelegationEntry[];
  decisions: PendingHumanDecision[];
  verdictsByPlanId: Record<string, OrchestratorVerdictEntry>;
}

export const EMPTY_REPO_ORCHESTRATION_STATE: RepoOrchestrationState = {
  plansById: {},
  activePlanId: null,
  delegations: [],
  decisions: [],
  verdictsByPlanId: {},
};

const ORCHESTRATION_STORAGE_KEY = "nodalstudio.agents.orchestration.v1";
const LEAD_PREFS_STORAGE_KEY = "nodalstudio.agents.leadPrefs.v1";
const MAX_STORED_REPOS = 12;

export interface LeadOrchestratorPrefs {
  autonomy: AutonomyLevel;
  pipelineByRepo?: Record<string, AutonomyLevel>;
  modeBySession: Record<string, Exclude<OrchestratorMode, "auto">>;
}

function isAutonomyLevel(value: unknown): value is AutonomyLevel {
  return value === "L1" || value === "L2" || value === "L3" || value === "L4";
}

export function loadLeadOrchestratorPrefs(): LeadOrchestratorPrefs {
  const defaults: LeadOrchestratorPrefs = { autonomy: DEFAULT_AUTONOMY, modeBySession: {} };
  try {
    const raw = window.localStorage.getItem(LEAD_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaults;
    }
    const rec = parsed as Record<string, unknown>;
    const autonomy = isAutonomyLevel(rec.autonomy) ? rec.autonomy : DEFAULT_AUTONOMY;
    const pipelineByRepo: Record<string, AutonomyLevel> = {};
    if (rec.pipelineByRepo && typeof rec.pipelineByRepo === "object" && !Array.isArray(rec.pipelineByRepo)) {
      for (const [key, level] of Object.entries(rec.pipelineByRepo)) {
        if (isAutonomyLevel(level)) pipelineByRepo[key] = level;
      }
    }
    const modeBySession: LeadOrchestratorPrefs["modeBySession"] = {};
    if (rec.modeBySession && typeof rec.modeBySession === "object" && !Array.isArray(rec.modeBySession)) {
      for (const [key, mode] of Object.entries(rec.modeBySession as Record<string, unknown>)) {
        if (mode === "direct" || mode === "orchestrate") modeBySession[key] = mode;
      }
    }
    return { autonomy, pipelineByRepo, modeBySession };
  } catch {
    return defaults;
  }
}

export function saveLeadOrchestratorPrefs(prefs: LeadOrchestratorPrefs): void {
  try {
    window.localStorage.setItem(LEAD_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota/unavailable errors.
  }
}

export function loadStoredOrchestrationByRepo(): Record<string, RepoOrchestrationState> {
  try {
    const raw = window.localStorage.getItem(ORCHESTRATION_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, RepoOrchestrationState> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const rec = val as Partial<RepoOrchestrationState>;
      const hydratedPlansById: Record<string, OrchestratorPlan> = {};
      if (rec.plansById && typeof rec.plansById === "object") {
        for (const [planId, plan] of Object.entries(rec.plansById)) {
          if (!plan || typeof plan !== "object") continue;
          const hydratedStatus = plan.status === "awaiting_approval" || plan.status === "in_progress"
            ? "interrupted"
            : plan.status;
          const hydratedSteps = Array.isArray(plan.steps)
            ? plan.steps.map((step) => (
              step.state === "running" ? { ...step, state: "blocked" } : step
            ))
            : [];
          hydratedPlansById[planId] = {
            ...plan,
            status: hydratedStatus,
            steps: hydratedSteps,
          };
        }
      }
      result[key] = {
        plansById: hydratedPlansById,
        activePlanId: typeof rec.activePlanId === "string" ? rec.activePlanId : null,
        delegations: Array.isArray(rec.delegations)
          ? rec.delegations.slice(-20).map((d) => (
            d.status === "running" ? { ...d, status: "failed" as const } : d
          ))
          : [],
        decisions: Array.isArray(rec.decisions)
          ? rec.decisions.map((d) => (
            d.resolved ? d : { ...d, resolved: true, approved: false }
          ))
          : [],
        verdictsByPlanId:
          rec.verdictsByPlanId && typeof rec.verdictsByPlanId === "object"
            ? rec.verdictsByPlanId
            : {},
      };
    }
    return result;
  } catch {
    return {};
  }
}

export function saveStoredOrchestrationByRepo(
  map: Record<string, RepoOrchestrationState>,
): void {
  try {
    const entries = Object.entries(map);
    const trimmed = entries.length > MAX_STORED_REPOS
      ? Object.fromEntries(entries.slice(entries.length - MAX_STORED_REPOS))
      : map;
    window.localStorage.setItem(ORCHESTRATION_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota/unavailable errors.
  }
}

export function reduceOrchestratorEvent(
  prev: RepoOrchestrationState,
  event: AgentOrchestratorEvent,
): RepoOrchestrationState {
  const next: RepoOrchestrationState = {
    plansById: { ...prev.plansById },
    activePlanId: prev.activePlanId,
    delegations: [...prev.delegations],
    decisions: [...prev.decisions],
    verdictsByPlanId: { ...prev.verdictsByPlanId },
  };

  const eventPlanId = event.plan?.id ?? event.planId;
  const previous = eventPlanId ? prev.plansById[eventPlanId] : undefined;
  const eventPlanVersion = event.planVersion ?? event.plan?.version;
  const staleRevision = eventPlanVersion !== undefined && previous?.version !== undefined
    && eventPlanVersion < previous.version;
  const staleSnapshot = staleRevision || Boolean(event.plan && previous && event.plan.version === previous.version
    && Date.parse(event.plan.updatedAt) < Date.parse(previous.updatedAt));
  if (event.plan && !staleSnapshot) {
    if (previous && previous.version !== event.plan.version) {
      delete next.verdictsByPlanId[event.plan.id];
      next.decisions = next.decisions.map((decision) => decision.planId === event.plan?.id
        && !decision.resolved && (decision.kind === "plan_approval" || decision.planVersion !== undefined)
        && decision.planVersion !== eventPlanVersion
        ? { ...decision, resolved: true, approved: false }
        : decision);
    }
    next.plansById[event.plan.id] = event.plan;
    next.activePlanId = event.plan.id;
  }

  switch (event.kind) {
    case "plan_updated": {
      if (event.decisionId && event.plan?.status === "awaiting_approval" && !staleSnapshot) {
        const exists = next.decisions.some((d) => d.decisionId === event.decisionId);
        if (!exists) {
          next.decisions.push({
            taskId: event.taskId,
            decisionId: event.decisionId,
            repoKey: event.repoKey,
            kind: "plan_approval",
            planId: event.plan.id,
            planVersion: eventPlanVersion,
            leadSessionId: event.leadSessionId,
            leadRunId: event.leadRunId,
            question: event.plan.title,
            options: [],
            context: null,
            resolved: false,
            approved: null,
            answer: null,
          });
        }
      }
      break;
    }
    case "delegation_started": {
      if (event.delegationId && event.requestId && event.targetRoleId && event.targetTool && event.mode) {
        next.delegations.push({
          taskId: event.taskId,
          leadRunId: event.leadRunId,
          delegationId: event.delegationId,
          requestId: event.requestId,
          repoKey: event.repoKey,
          worktreePath: event.worktreePath,
          planId: event.planId ?? null,
          planVersion: eventPlanVersion,
          stepId: event.stepId ?? null,
          targetRoleId: event.targetRoleId,
          targetRoleLabel: event.targetRoleLabel ?? event.targetRoleId,
          targetTool: event.targetTool,
          mode: event.mode,
          title: event.title ?? "",
          goal: event.goal ?? "",
          status: "running",
          crossEngine: Boolean(event.crossEngine),
          contractViolation: false,
          violationReason: null,
          beforeFingerprint: event.beforeFingerprint ?? null,
          afterFingerprint: null,
          dirtyFilesDelta: [],
          artifact: null,
          startedAt: new Date().toISOString(),
          completedAt: null,
        });
      }
      break;
    }
    case "delegation_completed": {
      if (event.delegationId) {
        const idx = next.delegations.findIndex((d) => d.delegationId === event.delegationId);
        const resolvedStatus: ActiveDelegationEntry["status"] = event.contractViolation
          ? "contract_violation"
          : event.status === "blocked" || event.status === "cancelled" || event.status === "completed"
            ? event.status
            : "failed";
        if (idx >= 0) {
          const existing = next.delegations[idx];
          next.delegations[idx] = {
            ...existing,
            leadRunId: existing.leadRunId ?? event.leadRunId,
            worktreePath: event.worktreePath ?? existing.worktreePath,
            planVersion: eventPlanVersion ?? existing.planVersion,
            providerSessionId: event.providerSessionId ?? existing.providerSessionId,
            status: resolvedStatus,
            crossEngine: event.crossEngine ?? existing.crossEngine,
            contractViolation: Boolean(event.contractViolation),
            violationReason: event.violationReason ?? null,
            beforeFingerprint: event.beforeFingerprint ?? existing.beforeFingerprint,
            afterFingerprint: event.afterFingerprint ?? null,
            dirtyFilesDelta: event.dirtyFilesDelta ?? [],
            artifact: event.artifact ?? null,
            completedAt: new Date().toISOString(),
          };
        }
      }
      break;
    }
    case "human_question": {
      if (event.decisionId && event.question && !staleRevision) {
        const exists = next.decisions.some((d) => d.decisionId === event.decisionId);
        if (!exists) {
          next.decisions.push({
            taskId: event.taskId,
            decisionId: event.decisionId,
            repoKey: event.repoKey,
            kind: "human_question",
            planId: event.planId ?? null,
            planVersion: eventPlanVersion,
            leadSessionId: event.leadSessionId,
            leadRunId: event.leadRunId,
            question: event.question,
            options: event.options ?? [],
            context: event.questionContext ?? null,
            resolved: false,
            approved: null,
            answer: null,
          });
        }
      }
      break;
    }
    case "decision_resolved": {
      if (event.decisionId) {
        next.decisions = next.decisions.map((d) => (
          d.decisionId === event.decisionId
            ? {
                ...d,
                resolved: true,
                approved: staleRevision ? false : event.approved ?? null,
                answer: event.answer ?? null,
              }
            : d
        ));
      }
      break;
    }
    case "verdict_rejected":
    case "verdict_recorded": {
      if (event.planId && event.verdict && !staleSnapshot) {
        const plan = next.plansById[event.planId];
        const recorded = next.verdictsByPlanId[event.planId];
        if (eventPlanVersion !== undefined && plan?.version !== undefined && eventPlanVersion !== plan.version) break;
        if (event.kind === "verdict_rejected" && (plan?.status === "accepted" || (recorded && !recorded.gateFailures?.length))) break;
        next.verdictsByPlanId[event.planId] = {
          planId: event.planId,
          planVersion: eventPlanVersion ?? plan?.version,
          repoKey: event.repoKey,
          verdict: event.verdict,
          summary: event.summary ?? "",
          diffFingerprint: event.afterFingerprint ?? null,
          verifiedCriteria: event.verifiedCriteria ?? [],
          objectiveChecksPassed: Boolean(event.objectiveChecksPassed),
          ...(event.gateFailures?.length ? { gateFailures: event.gateFailures } : {}),
          recordedAt: new Date().toISOString(),
        };
      }
      break;
    }
  }

  return next;
}

/**
 * Extracts active `@mention` query right before the cursor (or end of input)
 * so the Lead composer can offer quick specialist autocomplete.
 */
export function extractActiveMentionQuery(text: string): { query: string; startIndex: number } | null {
  const match = /(?:^|\s)@([^\s@]{0,28})$/u.exec(text);
  if (!match) return null;
  const full = match[0];
  const atIndex = text.length - full.length + full.indexOf("@");
  return {
    query: match[1] ?? "",
    startIndex: atIndex,
  };
}

/**
 * Finds explicitly mentioned specialist agents (e.g. `@代码实现`) so the Lead prompt
 * carries unambiguous target metadata for the MCP orchestrator.
 */
export function extractMentionedSpecialists(
  text: string,
  sessions: readonly AgentRoleRecord[],
): AgentRoleRecord[] {
  const specialists = sessions.filter((s) => s.id !== LEAD_AGENT_ID && !s.isLead);
  const found: AgentRoleRecord[] = [];
  const seen = new Set<string>();
  for (const role of specialists) {
    const token = `@${role.label}`;
    if (text.includes(token) && !seen.has(role.id)) {
      seen.add(role.id);
      found.push(role);
    }
  }
  return found;
}

export type MissionReaderTarget =
  | { kind: "plan"; planId?: string }
  | { kind: "artifact"; artifactId: string };

/**
 * Strips redundant model-generated list numbering such as "1. ", "2) ", "3、", or "- "
 * so ordered lists never render double prefixes like "1. 1. ...".
 */
export function cleanListItemPrefix(text: string): string {
  return text.trim().replace(/^(?:\d+\s*[.)、:：]\s*|[-*•]\s+)/u, "").trim();
}

export function stepModeLabel(mode: StepExecutionMode, t: Translate): string {
  if (mode === "write") return t("agentsWorkspace.orchestrator.modeWrite");
  if (mode === "verify") return t("agentsWorkspace.orchestrator.modeVerify");
  return t("agentsWorkspace.orchestrator.modeReadOnly");
}

export function stepStateLabel(state: string, stale: boolean, t: Translate): string {
  if (stale) return t("agentsWorkspace.orchestrator.stateStale");
  switch (state) {
    case "running":
      return t("agentsWorkspace.orchestrator.stateRunning");
    case "completed":
      return t("agentsWorkspace.orchestrator.stateCompleted");
    case "failed":
      return t("agentsWorkspace.orchestrator.stateFailed");
    case "cancelled":
      return t("agentPipeline.state.cancelled");
    case "contract_violation":
      return t("agentsWorkspace.orchestrator.stateViolation");
    case "blocked":
      return t("agentsWorkspace.orchestrator.stateBlocked");
    default:
      return t("agentsWorkspace.orchestrator.statePending");
  }
}

export function planStatusLabel(status: string, approved: boolean, t: Translate): string {
  switch (status) {
    case "draft":
      return t("agentsWorkspace.orchestrator.planStatus.draft");
    case "awaiting_approval":
      return t("agentsWorkspace.orchestrator.planStatus.awaiting_approval");
    case "accepted":
      return t("agentsWorkspace.orchestrator.planStatus.accepted");
    case "needs_changes":
      return t("agentsWorkspace.orchestrator.planStatus.needs_changes");
    case "blocked":
      return t("agentsWorkspace.orchestrator.planStatus.blocked");
    case "interrupted":
      return t("agentsWorkspace.orchestrator.planStatus.interrupted");
    case "completed":
      return t("agentsWorkspace.orchestrator.stateCompleted");
    case "failed":
      return t("agentsWorkspace.orchestrator.stateFailed");
    default:
      if (!approved) return t("agentsWorkspace.orchestrator.planStatus.awaiting_approval");
      return t("agentsWorkspace.orchestrator.planStatus.in_progress");
  }
}
