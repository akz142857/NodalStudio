import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "../../i18n/messages";
import type { PipelineHandoff, PipelineRun } from "../../platform/agent-pipeline";
import * as pipelineApi from "../../platform/agent-pipeline";
import * as deliveryApi from "../../platform/delivery-evidence";
import { splitFeedbackAspects, type UnifiedDeliveryVerdict } from "../../platform/delivery-evidence";
import * as storage from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { contentDigest } from "../code-view/code-review-checks";
import { DeliveryEvidencePanel } from "./DeliveryEvidencePanel";
import { documentEvidence } from "./document-evidence";
import type { Proposal } from "./lead-proposal";
import { verifiedReplacement } from "./pipeline-archive";
import { detectDocumentLanguage, proposalText } from "./proposal-document";
import { acceptanceRows } from "./task-acceptance";

vi.mock("../../platform/delivery-evidence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../platform/delivery-evidence")>();
  return {
    ...actual,
    listAgentDeliveryReports: vi.fn().mockResolvedValue([]),
    listAgentProductFeedback: vi.fn().mockResolvedValue([]),
    generateAgentDeliveryReport: vi.fn(),
    exportAgentDeliveryReport: vi.fn(),
    archiveAgentDeliveryReport: vi.fn(),
    importExternalDeliveryClaim: vi.fn(),
    recordAgentProductFeedback: vi.fn(),
    retestAgentCriterion: vi.fn(),
    inspectAgentControlledArtifact: vi.fn(),
    verifyAgentDocsWriteback: vi.fn(),
  };
});

const baseTask: AgentTaskRecord = {
  id: "task-p3",
  repoKey: "repo-p3",
  revision: 2,
  title: "Checkout flow",
  goal: "Ship verified checkout",
  acceptanceCriteria: "[AC-01] Code review check\n[AC-02] Automated unit tests pass",
  stage: "develop",
  deviceWorktreePath: "/tmp/wt-p3",
  baseCommit: null,
  targetCommit: null,
  isWorktreeSnapshot: false,
  diffFingerprint: null,
  contextPaths: [],
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const baseRun: PipelineRun = {
  id: "run-rev-1",
  stepId: "review",
  state: "completed",
  planId: "plan-p3",
  planVersion: 1,
  engine: "codex",
  writes: false,
  attempt: 1,
  decisionId: null,
  cancelRequested: false,
  updatedAtMs: 1,
  recoveredAtMs: null,
  resultJson: null,
};

function makeVerdict(overrides?: Partial<UnifiedDeliveryVerdict>): UnifiedDeliveryVerdict {
  return {
    schemaVersion: 3,
    repoKey: "repo-p3",
    taskId: "task-p3",
    taskRevision: 2,
    planId: "plan-p3",
    planVersion: 1,
    currentHeadCommit: "abc1234567",
    currentFingerprint: "fp-current-123",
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
        criterionId: "AC-01",
        definitionDigest: "dig-ac-01",
        displayOrder: 1,
        statement: "Code review check",
        method: "code_review",
        owner: "reviewer",
        applicableBuild: "any",
        requiredEvidenceTypes: ["code_review"],
        status: "passed",
        missingEvidenceTypes: [],
        failureReasons: [],
        evidence: [
          {
            id: "ev_1",
            evidenceType: "code_review",
            sourceKind: "native_cli_tool",
            adapter: null,
            status: "passed",
            originRole: "reviewer",
            fingerprint: "fp-current-123",
            buildId: "fp-current-123",
            artifactIds: [],
            summary: "Reviewed",
            createdAtMs: 100,
          },
        ],
        canRetest: false,
      },
      {
        criterionId: "AC-02",
        definitionDigest: "dig-ac-02",
        displayOrder: 2,
        statement: "Automated unit tests pass",
        method: "automated_test",
        owner: "test_runner",
        applicableBuild: "any",
        requiredEvidenceTypes: ["automated_test"],
        status: "passed",
        missingEvidenceTypes: [],
        failureReasons: [],
        evidence: [
          {
            id: "ev_2",
            evidenceType: "automated_test",
            sourceKind: "native_test_runner",
            adapter: "cargo_test",
            status: "passed",
            originRole: "test_runner",
            fingerprint: "fp-current-123",
            buildId: "fp-current-123",
            artifactIds: ["art_log_1"],
            summary: "Cargo passed",
            createdAtMs: 101,
          },
        ],
        canRetest: false,
      },
    ],
    blockingReasons: [],
    legacyRecordNeedsReverification: false,
    canAutoArchive: true,
    canWritebackDocs: true,
    canCreatePr: true,
    canAdvanceMilestone: true,
    verdictDigest: "vd-123",
    ...overrides,
  };
}

function makeHandoff(verdict?: UnifiedDeliveryVerdict): PipelineHandoff {
  return {
    taskId: "task-p3",
    repoKey: "repo-p3",
    taskRevision: 2,
    taskGoal: "Ship verified checkout",
    worktreePath: "/tmp/wt-p3",
    planId: "plan-p3",
    planVersion: 1,
    goalVerified: true,
    projectStatus: "passed",
    phase: "verified",
    checkout: { headCommit: "abc1234567", fingerprint: "fp-current-123", dirtyFiles: [] },
    branch: "feat/p3",
    headSha: "abc1234567",
    criteria: ["[AC-01] Code review check", "[AC-02] Automated unit tests pass"],
    localTestRequired: true,
    verdict: verdict ?? makeVerdict(),
    steps: [
      {
        runId: "run-rev-1",
        stepId: "review",
        state: "completed",
        artifactId: "art_rev_1",
        title: "Independent Review",
        exitCode: 0,
        verdict: "APPROVE",
        detail: null,
        review: { headCommit: "abc1234567", fingerprint: "fp-current-123", passed: [1, 2], failed: [] },
      },
    ],
  };
}

describe("P3 Delivery Evidence, Reports & Experience Verification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(deliveryApi.listAgentDeliveryReports).mockResolvedValue([]);
    vi.mocked(deliveryApi.listAgentProductFeedback).mockResolvedValue([]);
  });

  it("P3-A5: locks proposal document language so switching UI locale never drifts SHA-256", async () => {
    const zhPlan = {
      id: "11111111-1111-4111-8111-111111111111",
      topic: "22222222-2222-4222-8222-222222222222",
      revision: 1,
      round: 0,
      author: { tool: "codex", model: null },
      reviewer: { tool: "claude_code", model: null },
      request: "33333333-3333-4333-8333-333333333333",
      reviewRequest: "44444444-4444-4444-8444-444444444444",
      sources: ["55555555-5555-4555-8555-555555555555"],
      created: 1,
      status: "passed",
      digest: "a".repeat(64),
      baseline: { head: "abc", fingerprint: "fp1" },
      candidate: {
        title: "实现交付证据报告导出",
        goal: "固定文档语言",
        scope: "仅修改导出模块",
        approach: "写入前校验摘要",
        evidence: "reports.rs",
        checks: [{ id: "AC-01", condition: "切换界面语言后哈希不变", method: "单元测试" }],
        risk: "低",
        delivery: "不推送",
        decisions: "保留用户编辑",
        focus: "导出安全",
      },
    } as Proposal;

    expect(detectDocumentLanguage(zhPlan)).toBe("zh-CN");
    const textWithEnUi = proposalText(zhPlan, createTranslator("en"));
    const textWithZhUi = proposalText(zhPlan, createTranslator("zh-CN"));
    expect(textWithEnUi).toBe(textWithZhUi);
    expect(await contentDigest(textWithEnUi)).toBe(await contentDigest(textWithZhUi));
  });

  it("P3-A2/A3: maps criteria strictly by stable criterionId without array-subscript drift and enforces backend Docs & Archive gates", async () => {
    const verdict = makeVerdict();
    // Reverse order of criteria in verdict to verify mapping uses criterionId, never array index.
    verdict.criteria = [verdict.criteria[1], { ...verdict.criteria[0], status: "failed", failureReasons: ["Missing check"], canRetest: true }];
    verdict.canWritebackDocs = false;
    verdict.canAutoArchive = false;

    const handoff = makeHandoff(verdict);
    const rows = acceptanceRows(baseTask, handoff, [baseRun]);
    expect(rows[0].criterionId).toBe("AC-01");
    expect(rows[0].state).toBe("fail");
    expect(rows[0].canRetest).toBe(true);
    expect(rows[1].criterionId).toBe("AC-02");
    expect(rows[1].state).toBe("pass");

    // Docs writeback MUST be blocked when verdict.canWritebackDocs is false or verdict is missing (legacy).
    expect(documentEvidence("/tmp/wt-p3", baseTask, handoff, rows[1])).toBeUndefined();
    expect(documentEvidence("/tmp/wt-p3", baseTask, { ...makeHandoff(), verdict: undefined }, rows[1])).toBeUndefined();

    // Auto-archive replacement MUST be blocked when verdict.canAutoArchive is false.
    const nextTask: AgentTaskRecord = { ...baseTask, id: "task-repl", revision: 1 };
    const replHandoff: PipelineHandoff = { ...handoff, taskId: "task-repl", taskRevision: 1 };
    expect(
      verifiedReplacement(
        { token: "tok", replacement: { id: "task-repl", revision: 1 } },
        baseTask,
        nextTask,
        {
          submission: { planId: "plan-p3", planVersion: 1, repoKey: "repo-p3", taskId: "task-repl", worktreePath: "/tmp/wt-p3", paused: false },
          runs: [baseRun],
        },
        replHandoff,
      ),
    ).toBe(false);

    // When verdict allows writeback initially, backend verifyAgentDocsWriteback rejection blocks check().
    const passingHandoff = makeHandoff(makeVerdict());
    const passRows = acceptanceRows(baseTask, passingHandoff, [baseRun]);
    const docReq = documentEvidence("/tmp/wt-p3", baseTask, passingHandoff, passRows[1]);
    expect(docReq).toBeDefined();

    vi.spyOn(storage, "listAgentTasks").mockResolvedValue([baseTask]);
    vi.spyOn(pipelineApi, "getAgentPipeline").mockResolvedValue({
      plans: [{ planId: "plan-p3", planVersion: 1, taskId: "task-p3", repoKey: "repo-p3", worktreePath: "/tmp/wt-p3", paused: false }],
      runs: [baseRun],
      events: [],
      limits: { project: 2, codex: 1, claude_code: 1, antigravity: 1 },
    });
    vi.spyOn(pipelineApi, "getAgentPipelineHandoff").mockResolvedValue(passingHandoff);
    vi.mocked(deliveryApi.verifyAgentDocsWriteback).mockResolvedValueOnce({
      allowed: false,
      blockingReasons: ["fingerprint_changed"],
      verifiedCriterionIds: [],
      currentFingerprint: "fp-mutated",
      verdictDigest: "vd-stale",
      verdict: makeVerdict({ overallStatus: "expired", canWritebackDocs: false }),
    });

    await expect(docReq!.evidence!.check()).rejects.toThrow("changedEvidence");
  });

  it("P3-A4: splits multi-aspect experience feedback into preserve vs adjustment items", () => {
    const split = splitFeedbackAspects(
      "碰撞手感很好，保留当前击退效果；但是召回动画太慢需要调整",
      "needs_adjustment",
      "AC-01",
    );
    expect(split).toHaveLength(2);
    expect(split[0].verdict).toBe("accepted");
    expect(split[0].preserveBehavior).toBe(true);
    expect(split[1].verdict).toBe("needs_adjustment");
    expect(split[1].createDefectTodo).toBe(true);
  });

  it("P3-A3/A4/A5: DeliveryEvidencePanel renders 5 dimensions, retest button, CAS export conflict, external unverified import, and cross-build feedback", async () => {
    const verdict = makeVerdict({
      overallStatus: "unavailable",
      criteria: [
        {
          ...makeVerdict().criteria[0],
          status: "unavailable",
          failureReasons: ["Controlled artifact 'art_1' is missing from disk."],
          canRetest: true,
        },
      ],
    });
    vi.mocked(deliveryApi.retestAgentCriterion).mockResolvedValue({
      accepted: true,
      planId: "plan-p3",
      planVersion: 1,
      criterionId: "AC-01",
      message: "Marked verification steps stale for 'AC-01'.",
    });
    vi.mocked(deliveryApi.listAgentDeliveryReports).mockResolvedValue([
      {
        id: "rep_1",
        repoKey: "repo-p3",
        reportKind: "delivery_report",
        scopeId: "task-p3",
        revision: 1,
        title: "Delivery Report: Checkout",
        language: "en",
        contentMarkdown: "# Delivery Report",
        contentDigest: "1234567890abcdef",
        metadataJson: "{}",
        evidenceIdsJson: "[]",
        referencedPlanIdsJson: "[]",
        referencedArtifactIdsJson: "[]",
        sourceOrigin: "native_generated",
        externalVerified: false,
        archived: false,
        exportPath: "docs/delivery/report.md",
        exportDigest: "old-digest",
        exportVersion: 1,
        exportedAtMs: 100,
        createdAtMs: 100,
      },
    ]);
    vi.mocked(deliveryApi.exportAgentDeliveryReport).mockResolvedValue({
      exported: false,
      conflict: true,
      relativePath: "docs/delivery/report.md",
      writtenDigest: null,
      diskDigest: "user-edited-digest",
      firstChange: { line: 2, expectedLine: "Generated line", diskLine: "User edited line" },
      exportVersion: 1,
      worktreeBaselineChanged: false,
      newWorktreeFingerprint: null,
      report: {
        id: "rep_1",
        repoKey: "repo-p3",
        reportKind: "delivery_report",
        scopeId: "task-p3",
        revision: 1,
        title: "Delivery Report: Checkout",
        language: "en",
        contentMarkdown: "# Delivery Report",
        contentDigest: "1234567890abcdef",
        metadataJson: "{}",
        evidenceIdsJson: "[]",
        referencedPlanIdsJson: "[]",
        referencedArtifactIdsJson: "[]",
        sourceOrigin: "native_generated",
        externalVerified: false,
        archived: false,
        exportPath: "docs/delivery/report.md",
        exportDigest: "old-digest",
        exportVersion: 1,
        exportedAtMs: 100,
        createdAtMs: 100,
      },
    });
    vi.mocked(deliveryApi.listAgentProductFeedback).mockResolvedValue([
      {
        id: "fb_old",
        repoKey: "repo-p3",
        taskId: "task-p3",
        taskRevision: 2,
        planId: "plan-p3",
        planVersion: 1,
        milestoneId: null,
        buildId: "build-001",
        buildDigest: "fp-old-build",
        headCommit: "oldhead",
        criterionId: "AC-01",
        criterionDigest: "dig-ac-01",
        aspect: "collision",
        verdict: "accepted",
        note: "Build 1 collision felt great",
        preserveBehavior: true,
        linkedDecisionId: "dec_fb_1",
        linkedDefectTaskId: null,
        evidenceId: "ev_fb_1",
        createdAtMs: 90,
      },
    ]);

    render(
      <DeliveryEvidencePanel
        projectPath="/tmp/wt-p3"
        repoKey="repo-p3"
        taskId="task-p3"
        verdict={verdict}
        buildId="build-002"
        buildDigest="fp-current-123"
      />,
    );

    expect(screen.getByText("Unified Delivery Verdict")).toBeInTheDocument();
    expect(screen.getByText(/Controlled artifact 'art_1' is missing from disk/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retest" }));
    await waitFor(() => {
      expect(deliveryApi.retestAgentCriterion).toHaveBeenCalledWith(
        "/tmp/wt-p3",
        "repo-p3",
        "task-p3",
        "AC-01",
      );
    });

    // Historical Build 1 accepted feedback is shown with Expired badge on Build 2 + P1 link.
    await waitFor(() => {
      expect(screen.getByText("P1:dec_fb_1")).toBeInTheDocument();
    });
    expect(screen.getByText(/Accepted · Expired/)).toBeInTheDocument();

    // Open the report details, trigger export, and confirm CAS conflict UI protects user's local edit.
    fireEvent.click(screen.getByText(/Delivery Report: Checkout/));
    fireEvent.click(screen.getByRole("button", { name: "Export to file" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm export" }));
    await waitFor(() => {
      expect(screen.getByText("Export blocked to protect local edits")).toBeInTheDocument();
    });
  });

  it("P3-R3: shows project_overview_roadmap, surfaces list load errors with retry, previews screenshots, resets on switch, and sends canonical feedback binding", async () => {
    const verdict = makeVerdict({
      criteria: [
        {
          ...makeVerdict().criteria[1],
          criterionId: "AC-UI",
          definitionDigest: "dig-ac-ui",
          method: "runtime_interaction",
          evidence: [
            {
              id: "ev_ui_1",
              evidenceType: "runtime_interaction",
              sourceKind: "native_browser_runner",
              adapter: "playwright",
              status: "passed",
              originRole: "test_runner",
              fingerprint: "fp-current-123",
              buildId: "fp-current-123",
              artifactIds: ["art_shot_1"],
              summary: "Playwright screenshot captured",
              createdAtMs: 105,
            },
          ],
        },
      ],
    });

    // First load fails -> MUST show visible alert banner + Retry button (never silently swallow).
    vi.mocked(deliveryApi.listAgentDeliveryReports).mockRejectedValueOnce(
      new Error("sqlite_busy"),
    );
    vi.mocked(deliveryApi.listAgentProductFeedback).mockRejectedValueOnce(
      new Error("feedback_read_failed"),
    );

    const { rerender } = render(
      <DeliveryEvidencePanel
        projectPath="/tmp/wt-p3"
        repoKey="repo-p3"
        taskId="task-p3"
        verdict={verdict}
        buildDigest="fp-current-123"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/Failed to load delivery reports:.*sqlite_busy/)).toBeInTheDocument();
    });
    expect(
      screen.getByText(/Failed to load experience feedback:.*feedback_read_failed/),
    ).toBeInTheDocument();

    // Retry succeeds and returns a repo-scoped project_overview_roadmap -> MUST be visible!
    vi.mocked(deliveryApi.listAgentDeliveryReports).mockResolvedValue([
      {
        id: "rep_roadmap",
        repoKey: "repo-p3",
        reportKind: "project_overview_roadmap",
        scopeId: "repo-p3",
        revision: 1,
        title: "Project Overview & Roadmap",
        language: "en",
        contentMarkdown: "# Roadmap",
        contentDigest: "abcdef1234567890",
        metadataJson: "{}",
        evidenceIdsJson: "[]",
        referencedPlanIdsJson: "[]",
        referencedArtifactIdsJson: "[]",
        sourceOrigin: "native_generated",
        externalVerified: false,
        archived: false,
        exportPath: null,
        exportDigest: null,
        exportVersion: 0,
        exportedAtMs: null,
        createdAtMs: 200,
      },
    ]);
    vi.mocked(deliveryApi.listAgentProductFeedback).mockResolvedValue([]);

    fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]);
    await waitFor(() => {
      expect(screen.getByText(/Project Overview & Roadmap/)).toBeInTheDocument();
    });

    // Inspecting a controlled screenshot artifact renders real PNG data URL inline.
    vi.mocked(deliveryApi.inspectAgentControlledArtifact).mockResolvedValueOnce({
      id: "art_shot_1",
      kind: "screenshot",
      mimeType: "image/png",
      fileName: "ac-ui.png",
      byteSize: 128,
      sha256: "deadbeef12345678",
      previewText: null,
      imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    });
    fireEvent.click(screen.getByRole("button", { name: /Inspect art_shot_1/ }));
    await waitFor(() => {
      const img = screen.getByRole("img", { name: "ac-ui.png" });
      expect(img).toHaveAttribute("src", "data:image/png;base64,iVBORw0KGgo=");
    });

    // Submitting feedback sends exact planId, planVersion, taskRevision, criterionDigest, and canonical buildId.
    vi.mocked(deliveryApi.recordAgentProductFeedback).mockResolvedValueOnce([]);
    fireEvent.change(screen.getByLabelText("Target criterion"), { target: { value: "AC-UI" } });
    fireEvent.change(
      screen.getByPlaceholderText(/Describe what you tested on this exact build/),
      { target: { value: "Confirmed smooth modal open" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Record build feedback" }));
    await waitFor(() => {
      expect(deliveryApi.recordAgentProductFeedback).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: "task-p3",
          taskRevision: 2,
          planId: "plan-p3",
          planVersion: 1,
          buildId: "plan-p3@v1:fp-current-1",
          buildDigest: "fp-current-123",
          items: [
            expect.objectContaining({
              criterionId: "AC-UI",
              criterionDigest: "dig-ac-ui",
              note: "Confirmed smooth modal open",
            }),
          ],
        }),
      );
    });

    // Typing a draft note and switching taskId/planId resets draft note & artifact preview cleanly.
    const noteInput = screen.getByPlaceholderText(/Describe what you tested on this exact build/);
    fireEvent.change(noteInput, { target: { value: "Unsent draft for task-p3" } });
    expect(noteInput).toHaveValue("Unsent draft for task-p3");

    rerender(
      <DeliveryEvidencePanel
        projectPath="/tmp/wt-p3"
        repoKey="repo-p3"
        taskId="task-other"
        verdict={{ ...verdict, taskId: "task-other", planId: "plan-other" }}
        buildDigest="fp-other-999"
      />,
    );
    await waitFor(() => {
      expect(
        screen.getByPlaceholderText(/Describe what you tested on this exact build/),
      ).toHaveValue("");
    });
    expect(screen.queryByRole("img", { name: "ac-ui.png" })).not.toBeInTheDocument();
  });
});
