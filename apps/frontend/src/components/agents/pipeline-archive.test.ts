import { createElement, type ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import * as records from "../../platform/workspace-records";
import * as pipeline from "../../platform/agent-pipeline";
import * as delivery from "../../platform/delivery-evidence";
import type { PipelineHandoff, PipelinePlan, PipelineRun } from "../../platform/agent-pipeline";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { archiveEntry, usePipelineArchive, verifiedReplacement } from "./pipeline-archive";

const task: AgentTaskRecord = {
  id: "site", title: "Website", goal: "Build site", acceptanceCriteria: "", stage: "develop", revision: 1,
  repoKey: "repo", deviceWorktreePath: "/tree", baseCommit: null, targetCommit: null, isWorktreeSnapshot: false,
  diffFingerprint: null, contextPaths: [], createdAt: "", updatedAt: "",
};
const submission: PipelinePlan = {
  planId: "p", planVersion: 2, taskId: task.id, repoKey: task.repoKey, worktreePath: "/tree", paused: true,
};
const run: PipelineRun = {
  id: "write", stepId: "implement", engine: "antigravity", writes: true, attempt: 2, planId: "p", planVersion: 2,
  state: "failed", decisionId: null, cancelRequested: false, updatedAtMs: 1, recoveredAtMs: null, resultJson: null,
};

it("never treats a cancelled step or paused plan as a cancelled task", () => {
  const runs = [run, { ...run, id: "test", stepId: "test", state: "cancelled" as const }];
  const available = archiveEntry(task, { submission, runs }, undefined, false);
  expect(available).toBeDefined();
  expect(available?.reason).toBeUndefined();
  const stopped = { submission: { ...submission, taskCancelled: true }, runs };
  const entry = archiveEntry(task, stopped, undefined, false)!;
  expect(entry.reason).toBe("cancelled");
  const restore = { token: entry.token, archived: false };
  expect(archiveEntry(task, { ...stopped, runs: runs.reverse() }, undefined, false, restore)?.reason).toBeUndefined();
  expect(archiveEntry(task, stopped, undefined, true)?.reason).toBeUndefined();
});

it.each(["running", "claimed", "queued", "interrupted", "awaiting_approval"] as const)(
  "keeps tasks visible when a branch is %s", state => {
    const runs = [run, { ...run, id: "test", stepId: "test", state }];
    expect(archiveEntry(task, { submission: { ...submission, taskCancelled: true }, runs }, undefined, false)).toBeUndefined();
  },
);

it("scopes manual choices to the current task revision and attempt", () => {
  const execution = { submission, runs: [run] };
  const token = archiveEntry(task, execution, undefined, false)!.token;
  const hide = { token, archived: true };
  expect(archiveEntry(task, execution, undefined, false, hide)?.reason).toBe("manual");
  expect(archiveEntry({ ...task, revision: 2 }, execution, undefined, false, hide)?.reason).toBeUndefined();
  const retry = { submission, runs: [{ ...run, id: "retry", attempt: 3 }] };
  expect(archiveEntry(task, retry, undefined, false, hide)?.reason).toBeUndefined();
});

function replacementFixture() {
  const old = { ...task, acceptanceCriteria: "[AC-01] Keep login\n[AC-02] Mobile" };
  const next = { ...old, id: "retry", revision: 3, deviceWorktreePath: "/retry" };
  const failed = { submission: { ...submission, paused: false }, runs: [run] };
  const done = { submission: { ...submission, paused: false, taskId: next.id, worktreePath: "/retry" },
    runs: [{ ...run, id: "review", stepId: "verify", writes: false, state: "completed" as const }] };
  const verdict: delivery.UnifiedDeliveryVerdict = {
    schemaVersion: 3,
    repoKey: "repo",
    taskId: next.id,
    taskRevision: 3,
    planId: "p",
    planVersion: 2,
    currentHeadCommit: "abc",
    currentFingerprint: "good",
    overallStatus: "passed",
    dimensions: [
      { dimension: "implementation", status: "passed", summary: "ok", reasons: [], evidenceIds: [] },
      { dimension: "independent_review", status: "passed", summary: "ok", reasons: [], evidenceIds: ["ev_1"] },
      { dimension: "project_tests", status: "passed", summary: "ok", reasons: [], evidenceIds: ["ev_2"] },
      { dimension: "runtime_verification", status: "not_required", summary: "n/a", reasons: [], evidenceIds: [] },
      { dimension: "human_experience", status: "not_required", summary: "n/a", reasons: [], evidenceIds: [] },
    ],
    criteria: [
      {
        criterionId: "AC-01", definitionDigest: "dig-1", displayOrder: 1, statement: "Keep login",
        method: "code_review", owner: "reviewer", applicableBuild: "any", requiredEvidenceTypes: ["code_review"],
        status: "passed", missingEvidenceTypes: [], failureReasons: [], evidence: [], canRetest: false,
      },
      {
        criterionId: "AC-02", definitionDigest: "dig-2", displayOrder: 2, statement: "Mobile",
        method: "code_review", owner: "reviewer", applicableBuild: "any", requiredEvidenceTypes: ["code_review"],
        status: "passed", missingEvidenceTypes: [], failureReasons: [], evidence: [], canRetest: false,
      },
    ],
    blockingReasons: [],
    legacyRecordNeedsReverification: false,
    canAutoArchive: true,
    canWritebackDocs: true,
    canCreatePr: true,
    canAdvanceMilestone: true,
    verdictDigest: "vd-good",
  };
  const proof: PipelineHandoff = {
    repoKey: "repo", taskId: next.id, taskRevision: 3, taskGoal: old.goal, worktreePath: "/retry", planId: "p", planVersion: 2,
    goalVerified: true, phase: "verified", checkout: { headCommit: "abc", fingerprint: "good", dirtyFiles: ["index.html"] },
    branch: "retry", headSha: "abc", criteria: old.acceptanceCriteria.split("\n"), localTestRequired: true, projectStatus: "passed",
    verdict,
    steps: [{ stepId: "verify", runId: "review", title: "Review", state: "completed", artifactId: "report", exitCode: 0,
      verdict: "APPROVE", detail: null, review: { headCommit: "abc", fingerprint: "good", passed: [1, 2], failed: [] } }],
  };
  const evalOk: delivery.ArchiveEvaluation = {
    originalTaskId: old.id,
    replacementTaskId: next.id,
    eligible: true,
    blockingReasons: [],
    verdictDigest: verdict.verdictDigest,
    replacementFingerprint: verdict.currentFingerprint,
    currentState: null,
  };
  return { old, next, failed, done, proof, evalOk };
}

it("requires an explicit current replacement, Rust verdict, and all original evidence, and honors a restore", () => {
  const { old, next, failed, done, proof, evalOk } = replacementFixture();
  const unlinked = archiveEntry(old, failed, undefined, false)!;
  const link = { token: unlinked.token, archived: false, replacement: { id: next.id, revision: 3 } };
  const linked = archiveEntry(old, failed, undefined, false, link)!;
  const restored = archiveEntry(old, failed, undefined, false, { token: unlinked.token, archived: false })!;
  expect(verifiedReplacement(linked, old, next, done, proof, evalOk)).toBe(true);
  // Legacy proof without UnifiedDeliveryVerdict MUST NEVER auto-archive.
  expect(verifiedReplacement(linked, old, next, done, { ...proof, verdict: undefined }, evalOk)).toBe(false);
  // Rust archive gate rejection or stale digest MUST block auto-archive.
  expect(verifiedReplacement(linked, old, next, done, proof, { ...evalOk, eligible: false })).toBe(false);
  expect(verifiedReplacement(linked, old, next, done, proof, { ...evalOk, verdictDigest: "vd-stale" })).toBe(false);
  for (const entry of [unlinked, restored, archiveEntry({ ...old, revision: 2 }, failed, undefined, false, link)!]) {
    expect(verifiedReplacement(entry, old, next, done, proof, evalOk)).toBe(false);
  }
  for (const patch of [{ revision: 4 }, { goal: "Different" }, { repoKey: "other" }, { acceptanceCriteria: proof.criteria[0] }]) {
    expect(verifiedReplacement(linked, old, { ...next, ...patch }, done, proof, evalOk)).toBe(false);
  }
  for (const patch of [{ goalVerified: false }, { projectStatus: "unconfigured" as const }, { planVersion: 1 },
    { checkout: { ...proof.checkout, fingerprint: "changed" } },
    { verdict: { ...proof.verdict!, canAutoArchive: false } },
    { verdict: { ...proof.verdict!, criteria: proof.verdict!.criteria.map((c, i) => i === 1 ? { ...c, status: "failed" as const } : c) } }]) {
    expect(verifiedReplacement(linked, old, next, done, { ...proof, ...patch }, evalOk)).toBe(false);
  }
});

it("persists only the link, calls Rust evaluateAgentTaskArchive, revokes on refresh failure, and lets manual restore win across reloads", async () => {
  const { old, next, failed, done, proof, evalOk } = replacementFixture();
  const saved: records.WorkspaceRecord[] = [];
  const read = vi.spyOn(records, "listWorkspaceRecords").mockImplementation(() => Promise.resolve(saved));
  const write = vi.spyOn(records, "upsertWorkspaceRecord").mockImplementation(row => {
    saved[0] = row as records.WorkspaceRecord;
    return Promise.resolve(saved[0]);
  });
  const handoff = vi.spyOn(pipeline, "getAgentPipelineHandoff").mockResolvedValue(proof);
  const archiveEval = vi.spyOn(delivery, "evaluateAgentTaskArchive").mockResolvedValue(evalOk);
  const saveChoice = vi.spyOn(delivery, "saveAgentTaskArchiveChoice").mockResolvedValue({
    repoKey: "repo", taskId: old.id, status: "kept_open", reason: "User kept open",
    replacementTaskId: null, replacementPlanId: null, replacementPlanVersion: null,
    replacementFingerprint: null, verdictDigest: null, updatedAtMs: 1,
  });
  const tasks = [old, next];
  const submissions = new Map<string, { submission: PipelinePlan; runs: PipelineRun[] }>([[old.id, failed], [next.id, done]]);
  function mount() {
    const client = new QueryClient();
    const hook = renderHook((decisions: Map<string, unknown>) =>
      usePipelineArchive("repo", true, tasks, submissions, new Map(), decisions, [], {}, "/main"),
    { initialProps: new Map<string, unknown>(), wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children) });
    return { ...hook, client };
  }
  try {
    const first = mount();
    const entry = () => first.result.current.entries.get(old.id);
    await waitFor(() => expect(entry()?.candidates).toEqual([next]));
    expect(handoff).not.toHaveBeenCalled();
    expect(archiveEval).not.toHaveBeenCalled();
    act(() => first.result.current.replace(old.id, next.id));
    await waitFor(() => expect(entry()?.reason).toBe("replaced"));
    expect(archiveEval).toHaveBeenCalledWith("/main", "repo", old.id, next.id);
    first.rerender(new Map([[old.id, true]]));
    expect(entry()).toBeUndefined();
    first.rerender(new Map());
    await waitFor(() => expect(entry()?.reason).toBe("replaced"));
    // Failed Rust archive re-evaluation revokes automatic archive.
    archiveEval.mockRejectedValueOnce(new Error("re-read failed"));
    await act(() => first.client.invalidateQueries({ queryKey: ["agent-task-archive-eval"] }));
    await waitFor(() => expect(entry()?.reason).toBeUndefined());
    await act(() => first.client.invalidateQueries({ queryKey: ["agent-task-archive-eval"] }));
    await waitFor(() => expect(entry()?.reason).toBe("replaced"));
    // Stale handoff also revokes automatic archive.
    handoff.mockResolvedValueOnce({ ...proof, phase: "stale" });
    await act(() => first.client.invalidateQueries({ queryKey: ["agent-pipeline-handoff"] }));
    await waitFor(() => expect(entry()?.reason).toBeUndefined());
    await act(() => first.client.invalidateQueries({ queryKey: ["agent-pipeline-handoff"] }));
    await waitFor(() => expect(entry()?.reason).toBe("replaced"));
    act(() => first.result.current.setArchived(old.id, false));
    await waitFor(() => expect(entry()?.replacement).toBeUndefined());
    expect(saveChoice).toHaveBeenCalledWith("/main", "repo", old.id, "keep_open", null, null);
    first.unmount();
    const second = mount();
    await waitFor(() => expect(second.result.current.entries.get(old.id)).toBeDefined());
    expect(second.result.current.entries.get(old.id)?.reason).toBeUndefined();
    expect(write).toHaveBeenCalledTimes(2);
    second.unmount();
  } finally {
    read.mockRestore();
    write.mockRestore();
    handoff.mockRestore();
    archiveEval.mockRestore();
    saveChoice.mockRestore();
  }
});
