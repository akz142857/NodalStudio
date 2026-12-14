import { NATIVE_TOOL_LABELS, type AgentNativeTool } from "../../platform/agent-engine-registry";
import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
import { isPipelineImplementation, readPipelineResult, type PipelinePlan, type PipelineRun, type ProjectPipeline } from "../../platform/agent-pipeline";
import type { Translate } from "../../i18n/messages";
import { LEAD_AGENT_ID, type AgentTaskRecord } from "../code-view/agents/agent-types";
import type { PendingHumanDecision } from "./agent-orchestration";
import type { AgentPipelineAttention, AgentPipelinePresence } from "./agent-presence-store";
import { worktreePathKey } from "./managed-worktree-items";
import { currentPipelineRuns } from "./pipeline-progress";

export function rosterEngineLabel(engine: AgentNativeTool) {
  return engine === "antigravity" ? "Antigravity" : NATIVE_TOOL_LABELS[engine];
}

export type PipelineRolePhase = "planning" | "replanning" | "restoring" | "switching" | "building" | "reviewing" | "cancelling" | "approval" | "queued" | "blocked";

export interface PipelineRoleActivity {
  task: AgentTaskRecord;
  runId: string;
  worktreePath: string | null;
  startedAtMs?: number | null;
  step?: { label: string; title: string; goal: string; engine: Exclude<PipelineRun["engine"], "local_test"> };
  phase: PipelineRolePhase;
  running: boolean;
}

export function currentPipelineTasks(pipeline: ProjectPipeline | undefined) {
  const byTask = new Map<string, { submission: PipelinePlan; runs: PipelineRun[] }>();
  const byVersion = new Map<string, PipelineRun[]>();
  for (const submission of pipeline?.plans ?? []) {
    // Submissions are returned newest first. Older versions remain available as history.
    if (byTask.has(submission.taskId)) continue;
    const runs: PipelineRun[] = [];
    byTask.set(submission.taskId, { submission, runs });
    byVersion.set(`${submission.planId}:${submission.planVersion}`, runs);
  }
  for (const run of currentPipelineRuns(pipeline?.runs ?? [])) {
    byVersion.get(`${run.planId}:${run.planVersion}`)?.push(run);
  }
  return byTask;
}

export function pipelineRoleActivity(
  tasks: ReadonlyMap<string, AgentTaskRecord>,
  submissions: ReturnType<typeof currentPipelineTasks>,
  plansById: Readonly<Record<string, OrchestratorPlan>>,
  planning: readonly { taskId: string; roleId: string; runId: string; waiting: boolean }[],
  t: Translate,
  events: ProjectPipeline["events"] = [],
) {
  const byRole = new Map<string, PipelineRoleActivity[]>();
  const switching = new Set(events.filter(event => event.kind === "engine_fallback").map(event => event.runId));
  function add(roleId: string, activity: PipelineRoleActivity) {
    const existing = byRole.get(roleId);
    if (existing) existing.push(activity);
    else byRole.set(roleId, [activity]);
  }

  for (const { taskId, roleId, runId, waiting } of planning) {
    const task = tasks.get(taskId);
    if (!task) continue;
    const submission = submissions.get(taskId)?.submission;
    const plan = submission && plansById[submission.planId];
    if (plan?.version === submission?.planVersion && plan?.leadRunId === runId) continue;
    add(roleId, { task, runId, worktreePath: task.deviceWorktreePath, phase: waiting ? "approval" : "planning", running: !waiting });
  }
  for (const [taskId, { submission, runs }] of submissions) {
    const task = tasks.get(taskId);
    if (!task || submission.repoKey !== task.repoKey) continue;
    const plan = plansById[submission.planId];
    const steps = plan?.version === submission.planVersion && plan.repoKey === task.repoKey
      && (!plan.taskId || plan.taskId === taskId) ? plan.steps : [];
    const writer = steps.find(step => step.mode === "write");
    for (const run of runs) {
      if (run.engine === "local_test") continue;
      const replan = run.stepId === "nodal-replan";
      const restoring = run.stepId === "nodal-dependencies";
      const step = restoring ? writer : steps.find(item => item.id === run.stepId);
      // Recovery runs are not plan steps. Before plan hydration, never guess a
      // saved role from an engine name: a provider can serve several workers.
      const roleId = replan ? LEAD_AGENT_ID : step?.assigneeRoleId || `pipeline-run:${run.id}`;
      const label = replan ? t("agentsWorkspace.leadAgent") : step?.assigneeLabel
        || t(run.writes || restoring ? "agentPipeline.team.developer" : "agentPipeline.team.reviewer");
      const title = replan ? t("agentPipeline.l4.correctionPlan") : restoring ? t("agentPipeline.l4.dependencies")
        : step?.title || label;
      const running = run.state === "running";
      let phase: PipelineRolePhase;
      if (running) phase = run.cancelRequested ? "cancelling" : replan ? "replanning" : restoring ? "restoring"
        : isPipelineImplementation(run) ? "building" : "reviewing";
      else if (run.state === "awaiting_approval" && run.decisionId) phase = "approval";
      else if (run.state === "queued" || run.state === "claimed" || run.state === "awaiting_approval") {
        phase = switching.has(run.id) ? "switching" : "queued";
      } else if (run.state === "blocked" || (run.state === "interrupted" && !run.recoveredAtMs)) phase = "blocked";
      else continue;
      add(roleId, {
        task, runId: run.id, worktreePath: submission.worktreePath, phase, running, startedAtMs: run.startedAtMs,
        step: { label, title, goal: replan || restoring ? task.goal : step?.goal || task.goal, engine: run.engine },
      });
    }
  }
  return byRole;
}

// Sidebar-only entries never become members of the project team. In particular,
// ownership and local commands must not create agent turns or inflate usage.
export function pipelineRoster(
  tasks: ReadonlyMap<string, AgentTaskRecord>,
  submissions: ReturnType<typeof currentPipelineTasks>,
  activityByRole: ReadonlyMap<string, readonly PipelineRoleActivity[]>,
  knownRoles: ReadonlySet<string>,
) {
  const coordinated = new Map<string, AgentTaskRecord>();
  const local: { task: AgentTaskRecord; run: PipelineRun }[] = [];
  for (const [taskId, { submission, runs }] of submissions) {
    const task = tasks.get(taskId);
    if (!task || submission.repoKey !== task.repoKey) continue;
    const active = runs.filter(run => run.state === "running" || run.state === "claimed");
    if (!active.length && (submission.paused || !runs.some(run => run.state === "queued")
      || runs.some(run => run.state !== "queued" && run.state !== "completed"))) continue;
    coordinated.set(taskId, task);
    for (const run of active) if (run.engine === "local_test") local.push({ task, run });
  }
  const temporary: { roleId: string; activity: PipelineRoleActivity }[] = [];
  for (const [roleId, activities] of activityByRole) {
    if (knownRoles.has(roleId)) continue;
    for (const activity of activities) {
      if (activity.step && (coordinated.has(activity.task.id) || activity.phase === "approval")) {
        temporary.push({ roleId, activity });
      }
    }
  }
  temporary.sort((a, b) => Number(b.activity.running) - Number(a.activity.running));
  return { coordinated: [...coordinated.values()], local, temporary };
}

export function projectPipelinePresence({
  repoKey, tasks, submissions, activityByRole, decisions, plans, startErrors, planningTasks,
}: {
  repoKey: string;
  tasks: ReadonlyMap<string, AgentTaskRecord>;
  submissions: ReturnType<typeof currentPipelineTasks>;
  activityByRole: ReadonlyMap<string, readonly PipelineRoleActivity[]>;
  decisions: ReadonlyMap<string, readonly PendingHumanDecision[]>;
  plans: ReadonlyMap<string, OrchestratorPlan>;
  startErrors: Readonly<Record<string, string>>;
  planningTasks: readonly string[];
}): AgentPipelinePresence {
  const attention: AgentPipelineAttention[] = [];
  const decisionIds: string[] = [];
  const worktrees = new Map<string, { taskId: string; title: string; expectedChanges: boolean }>();
  const planning = new Set(planningTasks);
  for (const task of tasks.values()) {
    const scope = `${repoKey}:${task.id}`;
    const execution = submissions.get(task.id);
    const runs = execution?.runs ?? [];
    const reasons: AgentPipelineAttention["reasons"] = [];
    for (const decision of decisions.get(task.id) ?? []) {
      decisionIds.push(decision.decisionId);
      reasons.push({
        kind: decision.kind === "plan_approval" ? "planApproval" : "question",
        detail: decision.question,
      });
    }
    if (!planning.has(scope)) {
      for (const run of runs) {
        if (run.state === "awaiting_approval" && run.decisionId) {
          reasons.push({ kind: "stepApproval" });
        } else if (run.state === "interrupted" && !run.recoveredAtMs) {
          const detail = readPipelineResult(run)?.recoveryReason;
          reasons.push({ kind: "interrupted", detail: typeof detail === "string" ? detail : undefined });
        } else if (run.state === "blocked" || run.state === "failed") {
          const error = readPipelineResult(run)?.error;
          reasons.push({
            kind: run.state === "blocked" ? "blocked" : "rework",
            detail: typeof error === "string" ? error.replace(/^[a-z_]+::/, "") : undefined,
          });
        }
      }
      const plan = plans.get(task.id);
      if (plan?.status === "interrupted" && !execution && !reasons.length) reasons.push({ kind: "interrupted" });
      if (startErrors[scope] || (plan?.status === "blocked" && (plan.id !== execution?.submission.planId
        || plan.version !== execution.submission.planVersion))) {
        reasons.push({ kind: "blocked", detail: startErrors[scope] });
      }
    }
    if (reasons.length) attention.push({
      taskId: task.id, title: task.title,
      reasons: [...new Map(reasons.map(reason => [JSON.stringify([reason.kind, reason.detail]), reason])).values()],
    });
    const path = execution?.submission.worktreePath ?? task.deviceWorktreePath;
    if (path) worktrees.set(worktreePathKey(path), {
      taskId: task.id, title: task.title,
      expectedChanges: planning.has(scope) || runs.some(run => ["claimed", "running", "queued", "awaiting_approval"].includes(run.state))
        || (runs.length > 0 && runs.every(run => run.state === "completed")),
    });
  }
  const runningCount = [...activityByRole.values()].filter(activities => activities.some(activity => activity.running)).length;
  return { repoKey, runningCount, attention, decisionIds, worktrees };
}
