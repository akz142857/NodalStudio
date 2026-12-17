import { describe, expect, it, vi } from "vitest";
import type { PipelineHandoff, PipelinePlan, PipelineRun } from "../../platform/agent-pipeline";
import { getAgentPipelineHandoff } from "../../platform/agent-pipeline";
import { invoke } from "../../platform/desktop-invoke";
import { currentPipelineRuns, matchesPipelineSubmission, pipelineProgress } from "./pipeline-progress";

vi.mock("../../platform/desktop-invoke", () => ({
  invoke: vi.fn(),
}));

function makeSubmission(): PipelinePlan {
  return {
    planId: "plan-1",
    planVersion: 1,
    repoKey: "repo",
    taskId: "task-1",
    worktreePath: "/tmp/wt",
    paused: false,
  };
}

function makeRun(overrides: Partial<PipelineRun> = {}): PipelineRun {
  return {
    id: "run-1",
    planId: "plan-1",
    planVersion: 1,
    stepId: "build",
    engine: "codex",
    writes: true,
    attempt: 1,
    state: "completed",
    decisionId: null,
    cancelRequested: false,
    updatedAtMs: 1000,
    recoveredAtMs: null,
    resultJson: null,
    ...overrides,
  };
}

function makeHandoff(overrides: Partial<PipelineHandoff> = {}): PipelineHandoff {
  return {
    planId: "plan-1",
    planVersion: 1,
    phase: "verified",
    checkout: { headCommit: "abc1234", fingerprint: "fp1", dirtyFiles: [] },
    branch: "nodal/task-1",
    headSha: "abc1234",
    criteria: ["AC-01"],
    localTestRequired: false,
    steps: [
      {
        runId: "run-1",
        stepId: "build",
        title: "Build",
        state: "completed",
        artifactId: "art-1",
        exitCode: 0,
        verdict: "APPROVE",
        detail: null,
      },
    ],
    ...overrides,
  };
}

describe("P0-05 two-layer pipeline progress and single-flight handoff", () => {
  it("distinguishes review-passed with unconfigured project tests from full test pass", () => {
    const submission = makeSubmission();
    const runs = [makeRun()];

    const noTests = pipelineProgress({
      submission,
      runs,
      handoff: makeHandoff({ phase: "verified", projectStatus: "unconfigured", localTestRequired: false }),
      testConfigured: false,
    });
    expect(noTests).toMatchObject({
      stage: "deliver",
      status: "verifiedNoTests",
      tone: "success",
      source: "worktree_verified",
    });

    const withTests = pipelineProgress({
      submission,
      runs,
      handoff: makeHandoff({ phase: "verified", projectStatus: "passed", localTestRequired: true }),
      testConfigured: true,
    });
    expect(withTests).toMatchObject({
      stage: "deliver",
      status: "verified",
      tone: "success",
      source: "worktree_verified",
    });
  });

  it("clearly reports failed-and-returned-to-developer and waitingConfirm from DB projection", () => {
    const submission = makeSubmission();
    const waiting = pipelineProgress({
      submission,
      runs: [makeRun({ state: "queued" })],
      waitingConfirm: true,
    });
    expect(waiting).toMatchObject({
      stage: "plan",
      status: "waitingConfirm",
      tone: "warning",
      source: "db_recorded",
    });

    const reworkRuns = currentPipelineRuns([
      makeRun({ id: "run-w1", stepId: "build", writes: true, attempt: 1, state: "completed" }),
      makeRun({ id: "run-w2", stepId: "build", writes: true, attempt: 2, state: "running" }),
      makeRun({ id: "run-t1", stepId: "project-tests", engine: "local_test", writes: true, attempt: 1, state: "failed" }),
    ]);
    const returned = pipelineProgress({ submission, runs: reworkRuns });
    expect(returned).toMatchObject({
      stage: "build",
      status: "failedReturned",
      tone: "warning",
      source: "db_recorded",
    });
  });

  it("separates DB last record (results) from worktree current verification (verified)", () => {
    const submission = makeSubmission();
    const runs = [makeRun({ state: "completed" })];

    const dbOnly = pipelineProgress({ submission, runs });
    expect(dbOnly).toMatchObject({ status: "results", source: "db_recorded" });

    const handoff = makeHandoff({ phase: "verified", projectStatus: "passed", localTestRequired: true });
    expect(matchesPipelineSubmission(submission, runs, handoff)).toBe(true);
    const verified = pipelineProgress({ submission, runs, handoff, testConfigured: true });
    expect(verified).toMatchObject({ status: "verified", source: "worktree_verified" });
  });

  it("deduplicates concurrent getAgentPipelineHandoff calls via single-flight map", async () => {
    let resolveCall!: (value: PipelineHandoff | null) => void;
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(resolve => { resolveCall = resolve; }));

    const p1 = getAgentPipelineHandoff("/repo", "alpha", "task-1");
    const p2 = getAgentPipelineHandoff("/repo", "alpha", "task-1");
    expect(invoke).toHaveBeenCalledTimes(1);

    const payload = makeHandoff();
    resolveCall(payload);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(payload);
    expect(r2).toBe(payload);
  });

  it("projects verifiedNoTests consistently from DB without handoff and avoids false failedReturned on plain retries", () => {
    const submission = makeSubmission();
    const approvedReviewRuns = [
      makeRun({ id: "w1", stepId: "build", writes: true, state: "completed" }),
      makeRun({
        id: "r1",
        stepId: "review",
        engine: "codex",
        writes: false,
        state: "completed",
        resultJson: JSON.stringify({ specialistVerdict: "APPROVE" }),
      }),
    ];
    expect(pipelineProgress({ submission, runs: approvedReviewRuns, testConfigured: false })).toMatchObject({
      stage: "deliver",
      status: "verifiedNoTests",
      tone: "success",
      source: "db_recorded",
    });

    // A plain implementation attempt 2 with no failed check/review and no rework event stays "building".
    const plainRetry = [makeRun({ id: "w2", stepId: "build", writes: true, attempt: 2, state: "running" })];
    expect(pipelineProgress({ submission, runs: plainRetry })).toMatchObject({
      stage: "build",
      status: "building",
      tone: "active",
      source: "db_recorded",
    });
  });

  it("keeps chat, board, and detail progress consistent with runtime test config even if project config changes later", () => {
    const submission = makeSubmission();
    const unconfiguredRuns = [
      makeRun({ id: "w1", stepId: "build", engine: "antigravity", writes: true, state: "completed" }),
      makeRun({
        id: "r1",
        stepId: "review",
        engine: "codex",
        writes: false,
        state: "completed",
        resultJson: JSON.stringify({ specialistVerdict: "APPROVE" }),
      }),
    ];
    const unconfiguredHandoff = makeHandoff({
      phase: "verified",
      projectStatus: "unconfigured",
      localTestRequired: false,
    });

    // Later the project configures a test command (testConfigured: true).
    // Main chat (DB-only), Task Board (DB-only), and Detail (worktree handoff) MUST all stay verifiedNoTests.
    const chatProjection = pipelineProgress({ submission, runs: unconfiguredRuns, testConfigured: true });
    const boardProjection = pipelineProgress({ submission, runs: unconfiguredRuns, testConfigured: true });
    const detailProjection = pipelineProgress({
      submission,
      runs: unconfiguredRuns,
      handoff: unconfiguredHandoff,
      testConfigured: true,
    });
    expect(chatProjection.status).toBe("verifiedNoTests");
    expect(boardProjection.status).toBe("verifiedNoTests");
    expect(detailProjection.status).toBe("verifiedNoTests");

    // Conversely, a task that actually ran and passed project tests remains verified even if tests are later removed.
    const testedRuns = [
      ...unconfiguredRuns,
      makeRun({ id: "t1", stepId: "project-tests", engine: "local_test", writes: false, state: "completed" }),
    ];
    const testedHandoff = makeHandoff({
      phase: "verified",
      projectStatus: "passed",
      localTestRequired: true,
    });
    expect(pipelineProgress({ submission, runs: testedRuns, testConfigured: false }).status).toBe("results");
    expect(pipelineProgress({
      submission,
      runs: testedRuns,
      handoff: testedHandoff,
      testConfigured: false,
    }).status).toBe("verified");
  });

  it("reports test regression consistently across chat, board, and detail without falsely claiming rework", () => {
    const submission = makeSubmission();
    const regressionRuns = [
      makeRun({ id: "w1", stepId: "build", engine: "antigravity", writes: true, attempt: 1, state: "completed" }),
      makeRun({
        id: "t1",
        stepId: "project-tests",
        engine: "local_test",
        writes: false,
        attempt: 1,
        state: "failed",
        resultJson: JSON.stringify({
          specialistVerdict: "FAIL",
          localTest: { exitCode: 1, passed: false },
          verification: { classification: "regression" },
        }),
      }),
    ];
    const regressionHandoff = makeHandoff({
      phase: "needs_changes",
      projectStatus: "regression",
      localTestRequired: true,
    });

    // Without actual developer rework (build attempt 1 only), all 3 views report "regression", NEVER "failedReturned" or "verified".
    const chatStatus = pipelineProgress({ submission, runs: regressionRuns });
    const boardStatus = pipelineProgress({ submission, runs: regressionRuns });
    const detailStatus = pipelineProgress({ submission, runs: regressionRuns, handoff: regressionHandoff });
    expect(chatStatus).toMatchObject({ stage: "check", status: "regression", tone: "danger", source: "db_recorded" });
    expect(boardStatus).toMatchObject({ stage: "check", status: "regression", tone: "danger", source: "db_recorded" });
    expect(detailStatus).toMatchObject({ stage: "check", status: "regression", tone: "danger", source: "worktree_verified" });

    // Once developer attempt 2 actually starts, existing "failedReturned" distinction is preserved.
    const reworkedRuns = currentPipelineRuns([
      ...regressionRuns,
      makeRun({ id: "w2", stepId: "build", engine: "antigravity", writes: true, attempt: 2, state: "running" }),
    ]);
    expect(pipelineProgress({ submission, runs: reworkedRuns })).toMatchObject({
      stage: "build",
      status: "failedReturned",
      tone: "warning",
      source: "db_recorded",
    });
  });
});
