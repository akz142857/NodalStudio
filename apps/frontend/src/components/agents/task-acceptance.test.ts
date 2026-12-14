import { expect, it, vi } from "vitest";
import { documentEvidence } from "./document-evidence";
import * as pipeline from "../../platform/agent-pipeline";
import * as storage from "../code-view/agents/agent-storage";
import type { PipelineHandoff, PipelineRun } from "../../platform/agent-pipeline";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { acceptanceRows } from "./task-acceptance";
const task = {
  id: "t",
  repoKey: "repo",
  revision: 3,
  deviceWorktreePath: "/tmp/one",
  goal: "G",
  acceptanceCriteria: "重复。继续。\n\n重复。继续。",
} as AgentTaskRecord;
const run = {
  id: "r",
  stepId: "review",
  state: "completed",
  planId: "p",
  planVersion: 1,
  engine: "codex",
  writes: false,
} as PipelineRun;
const proof = { headCommit: "a", fingerprint: "d", passed: [1, 2], failed: [] as number[] };
const handoff: PipelineHandoff = {
  taskId: "t",
  repoKey: "repo",
  taskRevision: 3,
  taskGoal: "G",
  worktreePath: "/private/tmp/one",
  planId: "p",
  planVersion: 1,
  goalVerified: true,
  phase: "verified",
  checkout: { headCommit: "a", fingerprint: "d", dirtyFiles: [] },
  branch: null,
  headSha: null,
  criteria: ["重复。继续。", "重复。继续。"],
  localTestRequired: false,
  steps: [
    {
      runId: "r",
      stepId: "review",
      state: "completed",
      artifactId: "report",
      title: "review",
      exitCode: null,
      verdict: "APPROVE",
      detail: null,
      review: proof,
    },
  ],
};
const states = (overrides: Partial<PipelineHandoff>) =>
  acceptanceRows(task, { ...handoff, ...overrides }, [run]).map((r) => r.state);
it("never splits a paragraph or turns an aggregate check into coverage", () => {
  expect(states({})).toEqual(["pass", "pass"]);
  expect(states({ steps: [], projectStatus: "passed" })).toEqual(["unverified", "unverified"]);
  expect(states({ phase: "cancelled" })).toEqual(["unverified", "unverified"]);
  expect(states({ projectStatus: "environment" })).toEqual(["unavailable", "unavailable"]);
  expect(states({ repoKey: "other" })).toEqual(["unverified", "unverified"]);
  expect(states({ steps: [{ ...handoff.steps[0], review: { ...proof, passed: [1, 1] } }] })).toEqual([
    "unverified",
    "unverified",
  ]);
});
it("keeps independent partial evidence without authorizing delivery or document updates", () => {
  for (const state of ["blocked", "completed", "failed"] as const) {
    const failed = state === "failed";
    const evidence: PipelineHandoff = {
      ...handoff,
      phase: failed ? "needs_changes" : "blocked",
      goalVerified: false,
      steps: [
        {
          ...handoff.steps[0],
          state,
          verdict: failed ? "REQUEST_CHANGES" : "APPROVE",
          review: { ...proof, passed: [1], failed: failed ? [2] : [] },
        },
      ],
    };
    const runs = [{ ...run, state }];
    const rows = acceptanceRows(task, evidence, runs);
    expect(rows.map((row) => row.state)).toEqual(["pass", failed ? "fail" : "unverified"]);
    expect(documentEvidence("/tmp/one", task, evidence, rows[0])).toBeUndefined();
    const changed = { ...evidence, checkout: { ...evidence.checkout, fingerprint: "changed" } };
    expect(acceptanceRows(task, changed, runs)[0].state).toBe("expired");
  }
  expect(states({ criteria: [...handoff.criteria, "extra"] })).toEqual(["expired", "expired"]);
});
it.each([
  { taskRevision: 2 },
  { worktreePath: "/tmp/two" },
  { taskGoal: "different" },
  { checkout: { ...handoff.checkout, fingerprint: "new" } },
  { checkout: { ...handoff.checkout, headCommit: "b" } },
])("expires mismatched evidence %o", (data) => {
  expect(states(data)).toEqual(["expired", "expired"]);
});
it("retains a failed duplicate even when a second review approved both", () => {
  const rejected = {
    ...handoff.steps[0],
    runId: "bad",
    stepId: "second",
    state: "failed" as const,
    verdict: "REQUEST_CHANGES",
    review: { ...proof, passed: [], failed: [2] },
  };
  const result = acceptanceRows(task, { ...handoff, steps: [rejected, ...handoff.steps] }, [
    run,
    { ...run, id: "bad", stepId: "second", state: "failed" },
  ]);
  expect(result.map((r) => r.state)).toEqual(["pass", "fail"]);
  expect(result[1].run?.id).toBe("bad");
});

it("requires the same verified task, run, report and live checkout for document updates", async () => {
  const row = acceptanceRows(task, handoff, [run])[1];
  expect(documentEvidence("/tmp/one", task, handoff, { ...row, state: "fail" })).toBeUndefined();
  expect(documentEvidence("/tmp/one", task, { ...handoff, phase: "needs_changes" }, row)).toBeUndefined();
  const input = documentEvidence("/tmp/one", task, handoff, row)!;
  const tasks = vi.spyOn(storage, "listAgentTasks").mockResolvedValue([task]);
  const plan = { planId: "p", planVersion: 1, taskId: "t", repoKey: "repo" };
  vi.spyOn(pipeline, "getAgentPipeline").mockResolvedValue({
    plans: [plan],
    runs: [run],
  } as pipeline.ProjectPipeline);
  const proof = vi.spyOn(pipeline, "getAgentPipelineHandoff").mockResolvedValue(handoff);
  try {
    await expect(input.evidence!.check()).resolves.toBeUndefined();
    tasks.mockResolvedValueOnce([{ ...task, revision: 4 }]);
    await expect(input.evidence!.check()).rejects.toThrow("changedEvidence");
    proof.mockResolvedValueOnce({ ...handoff, checkout: { ...handoff.checkout, fingerprint: "other" } });
    await expect(input.evidence!.check()).rejects.toThrow("changedEvidence");
    proof.mockResolvedValueOnce({ ...handoff, steps: [{ ...handoff.steps[0], artifactId: "rerun" }] });
    await expect(input.evidence!.check()).rejects.toThrow("changedEvidence");
  } finally {
    vi.restoreAllMocks();
  }
});

it("uses Lead criteria only for the matching goal-only revision", () => {
  const draft = { ...task, acceptanceCriteria: "", options: { autonomy: "L4" as const, priority: 0, confirmEach: false } };
  expect(acceptanceRows(draft, handoff, [run]).map(row => row.state)).toEqual(["pass", "pass"]);
  expect(acceptanceRows({ ...draft, revision: 4 }, handoff, [run])).toEqual([]);
  expect(acceptanceRows({ ...draft, goal: "changed" }, handoff, [run])).toEqual([]);
});

it("matches native numbering for additional verification without duplicating projected criteria", () => {
  const options = { autonomy: "L4" as const, priority: 0, confirmEach: false, verification: "Check mobile layout" };
  const evidence = { ...handoff, criteria: ["Layout", options.verification] };
  for (const acceptanceCriteria of ["Layout", ""]) {
    const rows = acceptanceRows({ ...task, acceptanceCriteria, options }, evidence, [run]);
    expect(rows.map(row => row.text)).toEqual(evidence.criteria);
    expect(rows.map(row => row.state)).toEqual(["pass", "pass"]);
  }
  const changed = { ...task, acceptanceCriteria: "Layout", options: { ...options, verification: "New requirement" } };
  expect(acceptanceRows(changed, evidence, [run]).map(row => row.state)).toEqual(["expired", "expired"]);
});
