import { invoke } from "./desktop-invoke";

export type MilestoneCommitPolicy = "allow_commit" | "no_commit";

export type MilestoneStatus =
  | "draft"
  | "pending_start"
  | "in_progress"
  | "blocked"
  | "integrating"
  | "awaiting_experience"
  | "accepted"
  | "paused_or_cancelled";

export type MilestoneQualityVerdict =
  | "not_evaluated"
  | "needs_integration"
  | "tests_failed"
  | "review_requested_changes"
  | "verified_pending_experience"
  | "accepted";

export type MilestoneDependencyKind = "evidence_ready" | "artifact_ready";

export interface MilestoneAcceptanceCriterion {
  id: string;
  text: string;
}

export interface MilestoneRecord {
  id: string;
  repoKey: string;
  repositoryId: string | null;
  parentTopic: string;
  versionLabel: string;
  title: string;
  userOutcome: string;
  scope: string;
  exclusions: string;
  predecessorMilestoneId: string | null;
  keyRisks: string;
  deliveryCriteria: string;
  baseCommit: string | null;
  commitPolicy: MilestoneCommitPolicy;
  paused: boolean;
  cancelled: boolean;
  frozen: boolean;
  graphRevision: number;
  authorizedRevision: number | null;
  authorizedAt: string | null;
  authorizedTurnId: string | null;
  authorizedLevel: string | null;
  authorizedPolicyRevision: number | null;
  authorizedBudget: number | null;
  authorizedCollaborationJson: string | null;
  authorizedSnapshotJson: string | null;
  requiresHumanExperience: boolean;
  humanExperienceStatus: "pending" | "accepted" | "changes_requested";
  humanExperienceNote: string | null;
  humanExperienceIntegrationId?: string | null;
  humanExperienceBuildId?: string | null;
  humanExperienceCandidateDigest?: string | null;
  humanExperienceRevision?: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface MilestoneTaskRecord {
  milestoneId: string;
  taskKey: string;
  repoKey: string;
  childTopic: string;
  title: string;
  goal: string;
  scope: string;
  exclusions: string;
  acceptanceCriteriaJson: string;
  required: boolean;
  orderIndex: number;
  taskId: string | null;
  taskRevision: number | null;
  proposalId: string | null;
  planId: string | null;
  planVersion: number | null;
  state: string;
  verifiedArtifactDigest: string | null;
  verifiedHeadCommit: string | null;
  verifiedFingerprint: string | null;
  verifiedAt: string | null;
  invalidatedReason: string | null;
  syntheticBaseCommit?: string | null;
  updatedAt: string;
}

export interface MilestoneDependencyRecord {
  milestoneId: string;
  repoKey: string;
  fromTaskKey: string;
  toTaskKey: string;
  kind: MilestoneDependencyKind;
  requiredCondition: string;
  upstreamTaskRevision: number | null;
  upstreamArtifactDigest: string | null;
}

export interface MilestoneArtifactRecord {
  id: string;
  repoKey: string;
  milestoneId: string;
  taskKey: string;
  taskId: string;
  taskRevision: number;
  planId: string | null;
  planVersion: number | null;
  baseCommit: string;
  commitOid: string | null;
  sourceFingerprint: string;
  sourceWorktreePath?: string | null;
  contentDigest: string;
  manifestJson: string;
  patchText: string;
  dedupSourcesJson: string;
  status: "valid" | "invalidated";
  createdAt: string;
  invalidatedAt: string | null;
}

export interface MilestoneIntegrationRecord {
  id: string;
  repoKey: string;
  milestoneId: string;
  milestoneRevision: number;
  candidateDigest: string;
  buildId: string;
  baseCommit: string;
  syntheticCommitOid: string | null;
  worktreePath: string | null;
  worktreeIdentity: string | null;
  includedArtifactIdsJson: string;
  dedupOrderJson: string;
  conflictPathsJson: string;
  testStatus: "pending" | "skipped" | "passed" | "failed";
  testExitCode: number | null;
  testSummary: string | null;
  reviewStatus: "pending" | "passed" | "changes_requested" | "failed";
  reviewVerdict: string | null;
  reviewArtifactId: string | null;
  reviewSummary: string | null;
  status:
    | "preparing"
    | "needs_integration"
    | "testing"
    | "reviewing"
    | "passed"
    | "failed"
    | "invalidated";
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MilestoneBlocker {
  code: string;
  reason: string;
  nextStep: string;
  taskKey: string | null;
  conflictPaths: string[];
}

export interface MilestoneSummary {
  milestoneId: string;
  versionLabel: string;
  title: string;
  status: MilestoneStatus;
  qualityVerdict: MilestoneQualityVerdict;
  requiredCompleted: number;
  requiredTotal: number;
  optionalCompleted: number;
  optionalTotal: number;
  nextAction: string;
  blockers: MilestoneBlocker[];
}

export interface MilestoneGraph {
  milestone: MilestoneRecord;
  tasks: MilestoneTaskRecord[];
  dependencies: MilestoneDependencyRecord[];
  artifacts: MilestoneArtifactRecord[];
  latestIntegration: MilestoneIntegrationRecord | null;
  summary: MilestoneSummary;
  topologicalOrder: string[];
}

export interface MilestoneTaskInput {
  taskKey: string;
  title: string;
  goal: string;
  scope: string;
  exclusions: string;
  acceptanceCriteria: MilestoneAcceptanceCriterion[];
  required: boolean;
  orderIndex: number;
}

export interface MilestoneDependencyInput {
  fromTaskKey: string;
  toTaskKey: string;
  kind: MilestoneDependencyKind;
  requiredCondition: string;
  repoKey?: string;
}

export interface SaveMilestoneDraftInput {
  id?: string | null;
  repoKey: string;
  repositoryId?: string | null;
  parentTopic: string;
  versionLabel: string;
  title: string;
  userOutcome: string;
  scope: string;
  exclusions: string;
  predecessorMilestoneId?: string | null;
  keyRisks: string;
  deliveryCriteria: string;
  baseCommit?: string | null;
  commitPolicy: MilestoneCommitPolicy;
  requiresHumanExperience: boolean;
  expectedGraphRevision?: number | null;
  tasks: MilestoneTaskInput[];
  dependencies: MilestoneDependencyInput[];
}

export interface AuthorizeMilestoneInput {
  repoKey: string;
  milestoneId: string;
  expectedGraphRevision: number;
  authorizedTurnId?: string | null;
  level: "L1" | "L2" | "L3" | "L4";
  policyRevision: number;
  budget: number;
  collaborationJson?: string | null;
  baseCommit?: string | null;
  commitPolicy?: MilestoneCommitPolicy | null;
  crossEngineRecovery?: boolean;
  onlineDependencies?: boolean;
  taskKeys?: string[] | null;
}

export interface AuthorizeMilestoneResponse {
  graph: MilestoneGraph;
  authorizedTasks: {
    taskKey: string;
    childTopic: string;
    proposalId: string;
    taskId: string;
    taskRevision: number;
    replayed: boolean;
  }[];
}

export interface MilestoneIntegrationOutcome {
  graph: MilestoneGraph;
  integration: MilestoneIntegrationRecord;
  dualDiff: {
    originalBaseCommit: string;
    syntheticBaseCommit: string;
    incrementalChangedPaths: string[];
    fullChangedPaths: string[];
    incrementalPatch: string;
    fullPatch: string;
  } | null;
}

export type MilestoneAction =
  | { kind: "pause"; milestoneId: string }
  | { kind: "resume"; milestoneId: string }
  | { kind: "cancel"; milestoneId: string }
  | { kind: "freeze"; milestoneId: string }
  | {
      kind: "delete_optional_task";
      milestoneId: string;
      taskKey: string;
      expectedGraphRevision: number;
    }
  | { kind: "invalidate_task"; taskId: string; reason: string }
  | {
      kind: "record_human_experience";
      milestoneId: string;
      status: "pending" | "accepted" | "changes_requested";
      note?: string | null;
      integrationId: string;
      buildId: string;
      candidateDigest: string;
      milestoneRevision: number;
    }
  | { kind: "reconcile_restart" };

export function parseTaskAcceptanceCriteria(json: string): MilestoneAcceptanceCriterion[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is { id: string; text: string } =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as { id?: unknown }).id === "string" &&
          typeof (item as { text?: unknown }).text === "string",
      )
      .map(item => ({ id: item.id, text: item.text }));
  } catch {
    return [];
  }
}

function extractGoalClauses(goalText: string, feedbackItems: readonly string[] = []): string[] {
  const combined = [goalText, ...feedbackItems]
    .map(item => item.trim())
    .filter(Boolean)
    .join("\n");
  if (!combined) return [];
  const raw = combined
    .split(/\n+|(?<=[。！？；;!?.])\s*|[，,、]\s*(?=(?:并且|同时|以及|另外|然后|and\b|plus\b|then\b))/u)
    .map(part => part.replace(/^[-*•\d.)、\s]+/, "").trim())
    .filter(part => part.length >= 3);
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const clause of raw) {
    const normalized = clause.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    deduped.push(clause);
    if (deduped.length >= 6) break;
  }
  return deduped;
}

function allocateNextVersionLabels(existingLabels: readonly string[], count: number): string[] {
  const used = new Set(existingLabels.map(label => label.trim()));
  const allocated: string[] = [];
  for (let minor = 1; allocated.length < count && minor < 100; minor += 1) {
    const candidate = `V1.${minor}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      allocated.push(candidate);
    }
  }
  return allocated;
}

function formatCriterionId(index: number): string {
  return `AC-${String(index).padStart(2, "0")}`;
}

export function generateMilestoneVersionDrafts(params: {
  repoKey: string;
  parentTopic: string;
  goalText: string;
  feedbackItems?: readonly string[];
  baseCommit?: string | null;
  existingLabels?: readonly string[];
  acceptedPredecessorId?: string | null;
  locale?: string;
  versionCount?: 1 | 2;
}): SaveMilestoneDraftInput[] {
  const isZh = (params.locale ?? "").toLowerCase().startsWith("zh");
  const clauses = extractGoalClauses(params.goalText, params.feedbackItems);
  const primaryGoal =
    clauses[0] ||
    params.goalText.trim() ||
    (isZh ? "交付可验证的里程碑能力" : "Deliver verified milestone capability");
  const secondaryClause = clauses[1] ?? null;
  const followUpClauses = clauses.slice(2);
  const count = params.versionCount ?? 2;
  const labels = allocateNextVersionLabels(params.existingLabels ?? [], count);
  const shortHead = params.baseCommit ? params.baseCommit.slice(0, 9) : null;

  const v1Label = labels[0] ?? "V1.1";
  const v1Tasks: MilestoneTaskInput[] = [
    {
      taskKey: "T1",
      title: isZh
        ? `核心实现与校验：${primaryGoal.slice(0, 28)}`
        : `Core implementation & checks: ${primaryGoal.slice(0, 32)}`,
      goal: primaryGoal,
      scope: isZh
        ? `基于当前基线${shortHead ? ` (${shortHead})` : ""}实现核心逻辑与自动化校验`
        : `Implement core behavior and automated checks against baseline${shortHead ? ` (${shortHead})` : ""}`,
      exclusions: isZh
        ? "不改主工作区，不执行未授权提交/推送"
        : "No primary worktree mutations or unauthorized commits/pushes",
      acceptanceCriteria: [
        {
          id: formatCriterionId(1),
          text: isZh
            ? `核心能力满足：${primaryGoal}`
            : `Core behavior satisfies: ${primaryGoal}`,
        },
        {
          id: formatCriterionId(2),
          text: isZh
            ? "项目测试与独立只读审查均通过"
            : "Project tests and independent read-only review pass",
        },
      ],
      required: true,
      orderIndex: 1,
    },
    {
      taskKey: "T2",
      title: secondaryClause
        ? (isZh ? `集成与联动：${secondaryClause.slice(0, 28)}` : `Integration: ${secondaryClause.slice(0, 32)}`)
        : (isZh ? "界面联动与边界反馈" : "UI wiring & edge-case feedback"),
      goal: secondaryClause
        ? secondaryClause
        : (isZh
            ? `基于 T1 产物补齐界面/调用链集成与异常反馈：${primaryGoal}`
            : `Wire user-facing flows and error/blocker feedback on top of T1 for: ${primaryGoal}`),
      scope: isZh
        ? "在 T1 验证通过后的隔离基线上完成联动、阻塞提示与回归测试"
        : "Wire flows, blocker feedback, and regression tests on top of T1's verified baseline",
      exclusions: isZh
        ? "不绕过现有安全门禁或修改前置未授权范围"
        : "Do not weaken security gates or expand beyond authorized scope",
      acceptanceCriteria: [
        {
          id: formatCriterionId(3),
          text: secondaryClause
            ? (isZh ? `集成能力满足：${secondaryClause}` : `Integrated flow satisfies: ${secondaryClause}`)
            : (isZh
                ? "真实界面可操作、状态与下一步提示准确，回归测试通过"
                : "UI reflects live state, blockers, and next steps with passing regression tests"),
        },
      ],
      required: true,
      orderIndex: 2,
    },
  ];

  const v1Draft: SaveMilestoneDraftInput = {
    id: null,
    repoKey: params.repoKey,
    parentTopic: params.parentTopic,
    versionLabel: v1Label,
    title: `${v1Label} · ${primaryGoal.slice(0, 44)}`,
    userOutcome: secondaryClause ? `${primaryGoal}；${secondaryClause}` : primaryGoal,
    scope: v1Tasks.map(t => `${t.taskKey}: ${t.title}`).join(" | "),
    exclusions: isZh
      ? "禁止未授权提交/推送与主工作区改动；后续增强项留待下一版本单独授权"
      : "No unauthorized commits/pushes or primary worktree edits; follow-up items remain in next draft version",
    predecessorMilestoneId: params.acceptedPredecessorId ?? null,
    keyRisks: isZh
      ? "跨任务接口漂移、未声明新增文件与上游改动导致下游失效"
      : "Cross-task interface drift, undeclared files, and upstream changes invalidating downstream work",
    deliveryCriteria: isZh
      ? "必需子任务全部验证通过，隔离集成测试通过，独立只读终审通过，并记录人工体验结论"
      : "All required tasks verified, isolated integration tests passed, independent read-only review approved, and human verification recorded",
    baseCommit: params.baseCommit ?? null,
    commitPolicy: "no_commit",
    requiresHumanExperience: true,
    expectedGraphRevision: 0,
    tasks: v1Tasks,
    dependencies: [
      {
        fromTaskKey: "T1",
        toTaskKey: "T2",
        kind: "artifact_ready",
        requiredCondition: isZh ? "T1 隔离产物与校验通过" : "T1 verified handoff artifact ready",
        repoKey: params.repoKey,
      },
    ],
  };

  if (count === 1 || labels.length < 2) {
    return [v1Draft];
  }

  const v2Label = labels[1];
  const v2Primary =
    followUpClauses[0] ??
    (isZh
      ? `基于 ${v1Label} 验收反馈补强体验、边界场景与文档`
      : `Harden edge cases, UX feedback, and documentation following ${v1Label} acceptance`);
  const v2Optional =
    followUpClauses[1] ??
    (isZh
      ? "可选：补充使用说明、错误恢复指引与性能观测"
      : "Optional: add usage notes, failure-recovery guide, and diagnostics");

  const v2Draft: SaveMilestoneDraftInput = {
    id: null,
    repoKey: params.repoKey,
    parentTopic: params.parentTopic,
    versionLabel: v2Label,
    title: `${v2Label} · ${v2Primary.slice(0, 44)}`,
    userOutcome: v2Primary,
    scope: isZh
      ? `待 ${v1Label} 人工验收通过后单独授权：${v2Primary}`
      : `Separately authorized after ${v1Label} acceptance: ${v2Primary}`,
    exclusions: isZh
      ? `在 ${v1Label} 验收并由人工明确授权前不启动任何执行`
      : `No execution starts before ${v1Label} is accepted and this version is explicitly authorized`,
    predecessorMilestoneId: null,
    keyRisks: isZh
      ? `依赖 ${v1Label} 验收后的真实反馈与基线状态`
      : `Depends on accepted ${v1Label} feedback and updated baseline`,
    deliveryCriteria: isZh
      ? "跟进项验证通过，集成测试与独立只读终审通过，人工体验确认"
      : "Follow-up items verified, integration tests & independent read-only review passed, and human verification recorded",
    baseCommit: params.baseCommit ?? null,
    commitPolicy: "no_commit",
    requiresHumanExperience: true,
    expectedGraphRevision: 0,
    tasks: [
      {
        taskKey: "T1",
        title: isZh ? `跟进完善：${v2Primary.slice(0, 28)}` : `Follow-up hardening: ${v2Primary.slice(0, 32)}`,
        goal: v2Primary,
        scope: isZh ? "跟进功能与回归测试" : "Follow-up improvements and regression tests",
        exclusions: isZh ? "不破坏 V1.1 已有验收项" : "Do not regress V1.1 verified criteria",
        acceptanceCriteria: [
          {
            id: formatCriterionId(10),
            text: isZh ? `跟进目标通过验证：${v2Primary}` : `Follow-up goal verified: ${v2Primary}`,
          },
        ],
        required: true,
        orderIndex: 1,
      },
      {
        taskKey: "T2",
        title: isZh ? "可选体验打磨与说明" : "Optional polish & documentation",
        goal: v2Optional,
        scope: isZh ? "文档与细节提示" : "Documentation and UX polish",
        exclusions: "",
        acceptanceCriteria: [
          {
            id: formatCriterionId(11),
            text: isZh ? "文档与操作提示准确一致" : "Docs and user guidance match actual behavior",
          },
        ],
        required: false,
        orderIndex: 2,
      },
    ],
    dependencies: [],
  };

  return [v1Draft, v2Draft];
}

export function buildInitialMilestoneDraft(params: {
  repoKey: string;
  parentTopic: string;
  versionLabel: string;
  goalText: string;
  feedbackItems?: readonly string[];
  baseCommit?: string | null;
  predecessorMilestoneId?: string | null;
  locale?: string;
}): SaveMilestoneDraftInput {
  const [draft] = generateMilestoneVersionDrafts({
    repoKey: params.repoKey,
    parentTopic: params.parentTopic,
    goalText: params.goalText,
    feedbackItems: params.feedbackItems,
    baseCommit: params.baseCommit,
    acceptedPredecessorId: params.predecessorMilestoneId,
    locale: params.locale,
    versionCount: 1,
  });
  return {
    ...draft,
    versionLabel: params.versionLabel,
    title: `${params.versionLabel} · ${draft.userOutcome.slice(0, 44)}`,
  };
}

export async function listAgentMilestones(
  projectPath: string,
  repoKey: string,
): Promise<MilestoneGraph[]> {
  return invoke<MilestoneGraph[]>("list_agent_milestones", { projectPath, repoKey });
}

export async function saveAgentMilestoneDraft(
  projectPath: string,
  repoKey: string,
  input: SaveMilestoneDraftInput,
): Promise<MilestoneGraph> {
  return invoke<MilestoneGraph>("save_agent_milestone_draft", { projectPath, repoKey, input });
}

export async function authorizeAgentMilestone(
  projectPath: string,
  repoKey: string,
  input: AuthorizeMilestoneInput,
): Promise<AuthorizeMilestoneResponse> {
  return invoke<AuthorizeMilestoneResponse>("authorize_agent_milestone", {
    projectPath,
    repoKey,
    input,
  });
}

export async function updateAgentMilestone(
  projectPath: string,
  repoKey: string,
  action: MilestoneAction,
): Promise<MilestoneGraph | null> {
  return invoke<MilestoneGraph | null>("update_agent_milestone", { projectPath, repoKey, action });
}

export async function prepareMilestoneTaskHandoff(
  projectPath: string,
  repoKey: string,
  milestoneId: string,
  taskKey: string,
  declaredNewFiles?: string[],
): Promise<MilestoneArtifactRecord> {
  return invoke<MilestoneArtifactRecord>("prepare_milestone_task_handoff", {
    projectPath,
    repoKey,
    milestoneId,
    taskKey,
    declaredNewFiles: declaredNewFiles ?? null,
  });
}

export async function runMilestoneIntegration(
  projectPath: string,
  repoKey: string,
  milestoneId: string,
): Promise<MilestoneIntegrationOutcome> {
  return invoke<MilestoneIntegrationOutcome>("run_milestone_integration", {
    projectPath,
    repoKey,
    milestoneId,
  });
}

export async function runMilestoneIntegrationReview(
  projectPath: string,
  repoKey: string,
  milestoneId: string,
): Promise<MilestoneGraph> {
  return invoke<MilestoneGraph>("run_milestone_integration_review", {
    projectPath,
    repoKey,
    milestoneId,
  });
}
