import { expect, it } from "vitest";
import { createTranslator } from "../../i18n/messages";
import type { PipelinePlan, PipelineRun } from "../../platform/agent-pipeline";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { currentPipelineTasks, pipelineRoleActivity, pipelineRoster } from "./pipeline-presence";

const t = createTranslator("zh-CN");
const task: AgentTaskRecord = {
  id: "site", title: "Nodal Studio website", goal: "Build site", acceptanceCriteria: "", stage: "develop", revision: 1,
  repoKey: "repo", deviceWorktreePath: "/tree", baseCommit: null, targetCommit: null, isWorktreeSnapshot: false,
  diffFingerprint: null, contextPaths: [], createdAt: "", updatedAt: "",
};
const plan: PipelinePlan = { planId: "p", planVersion: 2, taskId: task.id, repoKey: task.repoKey, worktreePath: "/tree", paused: false };
const run: PipelineRun = {
  id: "write", stepId: "implement", engine: "antigravity", writes: true, attempt: 2, planId: "p", planVersion: 2,
  state: "running", decisionId: null, cancelRequested: false, updatedAtMs: 1, recoveredAtMs: null, resultJson: null,
};

function sidebar(runs: PipelineRun[], plans = [plan]) {
  const tasks = new Map(plans.map(p => [p.taskId, { ...task, id: p.taskId }]));
  const submissions = currentPipelineTasks({ plans, runs, events: [], limits: { project: 3, codex: 1, antigravity: 1, claude_code: 1 } });
  const activities = pipelineRoleActivity(tasks, submissions, {}, [], t, [
    { kind: "engine_fallback", sequence: 1, runId: "write", planId: "p", planVersion: 2, atMs: 1 },
  ]);
  return { activities, ...pipelineRoster(tasks, submissions, activities, new Set(["lead"])) };
}

it("keeps concurrent work separate and ignores older attempts and superseded plans before hydration", () => {
  const view = sidebar([
    { ...run, id: "old-version", stepId: "other", planVersion: 1 },
    { ...run, id: "rejected", engine: "codex", attempt: 1, state: "blocked" }, run,
    { ...run, id: "restore", stepId: "nodal-dependencies", engine: "local_test", planId: "second" },
  ], [plan, { ...plan, planVersion: 1 }, { ...plan, planId: "second", taskId: "second" }]);
  expect(view.coordinated.map(item => item.id)).toEqual(["site", "second"]);
  expect(view.local.map(item => item.run.id)).toEqual(["restore"]);
  expect(view.temporary.map(item => item.activity.runId)).toEqual(["write"]);
  expect(view.activities.size).toBe(1);
  expect(view.activities.has("lead")).toBe(false);
});

it("distinguishes an actual engine switch from a later retry on the same engine", () => {
  const queued = { ...run, state: "queued" as const };
  expect(sidebar([queued]).temporary[0].activity.phase).toBe("switching");
  expect(sidebar([{ ...queued, id: "correction", attempt: 3 }]).temporary[0].activity.phase).toBe("queued");
  expect(sidebar([{ ...run, cancelRequested: true }]).temporary[0].activity.phase).toBe("cancelling");
});

it("does not leave temporary workers active behind a stopped or paused queue", () => {
  const queued = { ...run, id: "waiting", stepId: "review", state: "queued" as const, writes: false };
  for (const state of ["blocked", "failed", "interrupted", "cancelled"] as const) {
    expect(sidebar([{ ...run, state }, queued])).toMatchObject({ coordinated: [], temporary: [], local: [] });
  }
  expect(sidebar([queued], [{ ...plan, paused: true }]).coordinated).toHaveLength(0);
  expect(sidebar([run], [{ ...plan, paused: true }]).temporary).toHaveLength(1);
});

it("represents a CLI dependency repair as agent work and a local baseline as a system step", () => {
  const repair = sidebar([{ ...run, stepId: "nodal-dependencies" }]);
  expect(repair.temporary[0].activity).toMatchObject({ phase: "restoring", running: true });
  expect(repair.local).toHaveLength(0);
  const baseline = sidebar([{ ...run, stepId: "project-baseline", engine: "local_test" }]);
  expect(baseline.activities.size).toBe(0);
  expect(baseline.local).toHaveLength(1);
});
