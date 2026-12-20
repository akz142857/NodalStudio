import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "../../i18n/messages/en";
import { zhCN } from "../../i18n/messages/zh-CN";
import type {
  AuthorizeMilestoneInput,
  MilestoneGraph,
  SaveMilestoneDraftInput,
} from "../../platform/agent-milestones";
import { MilestonePlanner } from "./MilestonePlanner";

const mocks = vi.hoisted(() => ({
  saveAgentMilestoneDraft: vi.fn(),
  authorizeAgentMilestone: vi.fn(),
  updateAgentMilestone: vi.fn(),
  runMilestoneIntegration: vi.fn(),
  runMilestoneIntegrationReview: vi.fn(),
  listAgentDeliveryReports: vi.fn(),
  listAgentProductFeedback: vi.fn(),
}));

vi.mock("../../platform/agent-milestones", async importOriginal => {
  const actual = await importOriginal<typeof import("../../platform/agent-milestones")>();
  return {
    ...actual,
    saveAgentMilestoneDraft: mocks.saveAgentMilestoneDraft,
    authorizeAgentMilestone: mocks.authorizeAgentMilestone,
    updateAgentMilestone: mocks.updateAgentMilestone,
    runMilestoneIntegration: mocks.runMilestoneIntegration,
    runMilestoneIntegrationReview: mocks.runMilestoneIntegrationReview,
  };
});

vi.mock("../../platform/delivery-evidence", async importOriginal => {
  const actual = await importOriginal<typeof import("../../platform/delivery-evidence")>();
  return {
    ...actual,
    listAgentDeliveryReports: mocks.listAgentDeliveryReports,
    listAgentProductFeedback: mocks.listAgentProductFeedback,
  };
});

function makeGraph(overrides?: Partial<MilestoneGraph>): MilestoneGraph {
  const base: MilestoneGraph = {
    milestone: {
      id: "ms-1",
      repoKey: "repo-1",
      repositoryId: "rid-1",
      parentTopic: "topic-1",
      versionLabel: "V1.1",
      title: "Export milestone",
      userOutcome: "Export reports cleanly",
      scope: "export_mod, ui",
      exclusions: "No push",
      predecessorMilestoneId: null,
      keyRisks: "Interface drift",
      deliveryCriteria: "Tests & review pass",
      baseCommit: "a".repeat(40),
      commitPolicy: "no_commit",
      paused: false,
      cancelled: false,
      frozen: false,
      graphRevision: 1,
      authorizedRevision: null,
      authorizedAt: null,
      authorizedTurnId: null,
      authorizedLevel: null,
      authorizedPolicyRevision: null,
      authorizedBudget: null,
      authorizedCollaborationJson: null,
      authorizedSnapshotJson: null,
      requiresHumanExperience: true,
      humanExperienceStatus: "pending",
      humanExperienceNote: null,
      createdAt: "2026-12-18T00:00:00Z",
      updatedAt: "2026-12-18T00:00:00Z",
    },
    tasks: [
      {
        milestoneId: "ms-1",
        taskKey: "T1",
        repoKey: "repo-1",
        childTopic: "child-1",
        title: "Core export",
        goal: "Implement export_row",
        scope: "export.py",
        exclusions: "",
        acceptanceCriteriaJson: JSON.stringify([{ id: "AC-01", text: "export_row works" }]),
        required: true,
        orderIndex: 1,
        taskId: null,
        taskRevision: null,
        proposalId: null,
        planId: null,
        planVersion: null,
        state: "draft",
        verifiedArtifactDigest: null,
        verifiedHeadCommit: null,
        verifiedFingerprint: null,
        verifiedAt: null,
        invalidatedReason: null,
        updatedAt: "2026-12-18T00:00:00Z",
      },
      {
        milestoneId: "ms-1",
        taskKey: "T2",
        repoKey: "repo-1",
        childTopic: "child-2",
        title: "UI wiring",
        goal: "Wire export button",
        scope: "ui.tsx",
        exclusions: "",
        acceptanceCriteriaJson: JSON.stringify([{ id: "AC-02", text: "UI invokes export" }]),
        required: true,
        orderIndex: 2,
        taskId: null,
        taskRevision: null,
        proposalId: null,
        planId: null,
        planVersion: null,
        state: "draft",
        verifiedArtifactDigest: null,
        verifiedHeadCommit: null,
        verifiedFingerprint: null,
        verifiedAt: null,
        invalidatedReason: null,
        updatedAt: "2026-12-18T00:00:00Z",
      },
    ],
    dependencies: [
      {
        milestoneId: "ms-1",
        repoKey: "repo-1",
        fromTaskKey: "T1",
        toTaskKey: "T2",
        kind: "artifact_ready",
        requiredCondition: "T1 verified",
        upstreamTaskRevision: null,
        upstreamArtifactDigest: null,
      },
    ],
    artifacts: [],
    latestIntegration: null,
    summary: {
      milestoneId: "ms-1",
      versionLabel: "V1.1",
      title: "Export milestone",
      status: "draft",
      qualityVerdict: "not_evaluated",
      requiredCompleted: 0,
      requiredTotal: 2,
      optionalCompleted: 0,
      optionalTotal: 0,
      nextAction: "Review milestone tasks and authorize this version.",
      blockers: [],
    },
    topologicalOrder: ["T1", "T2"],
  };
  return { ...base, ...overrides };
}

describe("MilestonePlanner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listAgentDeliveryReports.mockResolvedValue([]);
    mocks.listAgentProductFeedback.mockResolvedValue([]);
  });

  it("plans multi-version V1.1 and V1.2 drafts from Lead goal and feedback without starting execution", async () => {
    const v1 = makeGraph();
    const v2 = makeGraph({
      milestone: { ...v1.milestone, id: "ms-2", versionLabel: "V1.2", title: "Follow-up" },
      summary: { ...v1.summary, milestoneId: "ms-2", versionLabel: "V1.2", title: "Follow-up" },
    });
    mocks.saveAgentMilestoneDraft
      .mockResolvedValueOnce(v1)
      .mockResolvedValueOnce(v2);

    const onChanged = vi.fn();
    render(
      <MilestonePlanner
        projectPath="/workspace/demo"
        repoKey="repo-1"
        parentTopic="topic-1"
        goalHint="Build CSV export service. Add preview modal with filters."
        feedbackItems={["Keep export button disabled while busy."]}
        baseCommit={"b".repeat(40)}
        milestones={[]}
        onChanged={onChanged}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Plan V1.1 / V1.2 drafts" }));
    await waitFor(() => {
      expect(mocks.saveAgentMilestoneDraft).toHaveBeenCalledTimes(2);
    });
    const firstDraftCall = mocks.saveAgentMilestoneDraft.mock.calls[0] as [
      string,
      string,
      SaveMilestoneDraftInput,
    ];
    expect(firstDraftCall[0]).toBe("/workspace/demo");
    expect(firstDraftCall[1]).toBe("repo-1");
    expect(firstDraftCall[2].versionLabel).toBe("V1.1");
    expect(firstDraftCall[2].baseCommit).toBe("b".repeat(40));
    expect(firstDraftCall[2].userOutcome).toContain("Build CSV export service");

    const secondDraftCall = mocks.saveAgentMilestoneDraft.mock.calls[1] as [
      string,
      string,
      SaveMilestoneDraftInput,
    ];
    expect(secondDraftCall[0]).toBe("/workspace/demo");
    expect(secondDraftCall[1]).toBe("repo-1");
    expect(secondDraftCall[2].versionLabel).toBe("V1.2");
    expect(secondDraftCall[2].baseCommit).toBe("b".repeat(40));
    expect(mocks.authorizeAgentMilestone).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("shows explicit approval confirmation before authorizing only V1.1 (leaving V1.2 draft) and supports single-task authorization", async () => {
    const v1 = makeGraph();
    const v2 = makeGraph({
      milestone: { ...v1.milestone, id: "ms-2", versionLabel: "V1.2", title: "Next version" },
      summary: { ...v1.summary, milestoneId: "ms-2", versionLabel: "V1.2", title: "Next version" },
    });
    mocks.authorizeAgentMilestone.mockResolvedValue({
      graph: { ...v1, milestone: { ...v1.milestone, authorizedRevision: 1 } },
      authorizedTasks: [
        {
          taskKey: "T1",
          childTopic: "child-1",
          proposalId: "msprop-1",
          taskId: "lead-1",
          taskRevision: 1,
          replayed: false,
        },
      ],
    });

    const onChanged = vi.fn();
    render(
      <MilestonePlanner
        projectPath="/workspace/demo"
        repoKey="repo-1"
        parentTopic="topic-1"
        goalHint="Build export"
        authorizedTurnId="turn-99"
        collaboration={{
          developer: { engine: "claude_code", model: "sonnet" },
          reviewer: { engine: "codex", model: "gpt-5.4" },
        }}
        policy={{ revision: 3, autonomy: "L3", rollout: "auto" }}
        milestones={[v1, v2]}
        onChanged={onChanged}
      />,
    );

    expect(screen.getByText("V1.1")).toBeInTheDocument();
    expect(screen.getByText("V1.2")).toBeInTheDocument();

    // First click opens explicit confirmation card showing scope/team/level/budget without firing IPC yet.
    fireEvent.click(screen.getByRole("button", { name: "Authorize V1.1" }));
    expect(mocks.authorizeAgentMilestone).not.toHaveBeenCalled();
    expect(screen.getByText("Confirm milestone authorization")).toBeInTheDocument();
    expect(screen.getByText(/Version V1\.1 \(rev 1\) · 2 task\(s\) · Policy rev 3/)).toBeInTheDocument();
    expect(screen.getByText(/Declared allowed new files: export\.py, ui\.tsx/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Confirm authorization" }));
    await waitFor(() => {
      expect(mocks.authorizeAgentMilestone).toHaveBeenCalledTimes(1);
    });
    const firstAuthCall = mocks.authorizeAgentMilestone.mock.calls[0] as [
      string,
      string,
      AuthorizeMilestoneInput,
    ];
    expect(firstAuthCall[0]).toBe("/workspace/demo");
    expect(firstAuthCall[1]).toBe("repo-1");
    expect(firstAuthCall[2]).toMatchObject({
      milestoneId: "ms-1",
      expectedGraphRevision: 1,
      authorizedTurnId: "turn-99",
      policyRevision: 3,
      taskKeys: null,
    });
    expect(firstAuthCall[2].collaborationJson).toContain("claude_code");
    expect(onChanged).toHaveBeenCalled();

    const singleTaskButtons = screen.getAllByRole("button", { name: "Authorize task" });
    fireEvent.click(singleTaskButtons[0]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm authorization" }));
    await waitFor(() => {
      expect(mocks.authorizeAgentMilestone).toHaveBeenLastCalledWith(
        "/workspace/demo",
        "repo-1",
        expect.objectContaining({
          milestoneId: "ms-1",
          taskKeys: ["T1"],
        }),
      );
    });
  });

  it("displays blockers with conflict paths, triggers independent review, and gates human acceptance on verification evidence", async () => {
    const blocked = makeGraph({
      milestone: { ...makeGraph().milestone, authorizedRevision: 1 },
      latestIntegration: {
        id: "msi-1",
        repoKey: "repo-1",
        milestoneId: "ms-1",
        milestoneRevision: 1,
        candidateDigest: "dig-1",
        buildId: "build-1",
        baseCommit: "a".repeat(40),
        syntheticCommitOid: "b".repeat(40),
        worktreePath: "/tmp/wt",
        worktreeIdentity: "fp-1",
        includedArtifactIdsJson: "[]",
        dedupOrderJson: "[]",
        conflictPathsJson: "[]",
        testStatus: "passed",
        testExitCode: 0,
        testSummary: "OK",
        reviewStatus: "pending",
        reviewVerdict: null,
        reviewArtifactId: null,
        reviewSummary: null,
        status: "reviewing",
        failureReason: null,
        createdAt: "2026-12-18T00:00:00Z",
        updatedAt: "2026-12-18T00:00:00Z",
      },
      summary: {
        milestoneId: "ms-1",
        versionLabel: "V1.1",
        title: "Export milestone",
        status: "awaiting_experience",
        qualityVerdict: "needs_integration",
        requiredCompleted: 2,
        requiredTotal: 2,
        optionalCompleted: 0,
        optionalTotal: 0,
        nextAction: "Resolve listed blockers and re-run integration.",
        blockers: [
          {
            code: "integration_conflict",
            reason: "Conflicting changes detected on shared file.",
            nextStep: "Resolve export.py conflict and re-run integration.",
            taskKey: null,
            conflictPaths: ["export.py"],
          },
        ],
      },
    });
    mocks.runMilestoneIntegrationReview.mockResolvedValue(blocked);
    mocks.updateAgentMilestone.mockResolvedValue(blocked);

    render(
      <MilestonePlanner
        projectPath="/workspace/demo"
        repoKey="repo-1"
        parentTopic="topic-1"
        goalHint="Build export"
        milestones={[blocked]}
      />,
    );

    expect(screen.getByText(/Required: 2 \/ 2/)).toBeInTheDocument();
    expect(screen.getByText(/Quality: Needs integration handling/)).toBeInTheDocument();
    expect(screen.getByText(/Conflicting changes detected on shared file/)).toBeInTheDocument();
    expect(screen.getByText(/Conflicting paths: export\.py/)).toBeInTheDocument();

    // Independent final review triggers backend read-only reviewer command.
    fireEvent.click(screen.getByRole("button", { name: "Run independent final review" }));
    await waitFor(() => {
      expect(mocks.runMilestoneIntegrationReview).toHaveBeenCalledWith(
        "/workspace/demo",
        "repo-1",
        "ms-1",
      );
    });

    // Human experience acceptance MUST stay disabled without concrete verification evidence (>= 8 chars).
    const acceptButton = screen.getByRole("button", { name: "Accept milestone" });
    expect(acceptButton).toBeDisabled();
    fireEvent.change(
      screen.getByPlaceholderText("Describe what you verified locally (at least 8 characters)…"),
      { target: { value: "Verified exported CSV rows and filter UI locally." } },
    );
    expect(acceptButton).not.toBeDisabled();
    fireEvent.click(acceptButton);
    await waitFor(() => {
      expect(mocks.updateAgentMilestone).toHaveBeenCalledWith("/workspace/demo", "repo-1", {
        kind: "record_human_experience",
        milestoneId: "ms-1",
        status: "accepted",
        note: "Verified exported CSV rows and filter UI locally.",
        integrationId: "msi-1",
        buildId: "build-1",
        candidateDigest: "dig-1",
        milestoneRevision: 1,
      });
    });
  });

  it("lets users declare per-task allowed new files in the draft editor and persists them", async () => {
    const v1 = makeGraph();
    mocks.saveAgentMilestoneDraft.mockResolvedValue(v1);

    render(
      <MilestonePlanner
        projectPath="/workspace/demo"
        repoKey="repo-1"
        parentTopic="topic-1"
        goalHint="Build export"
        milestones={[v1]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
    const scopeInputs = screen.getAllByLabelText("Allowed new files (comma-separated relative paths)");
    expect(scopeInputs.length).toBe(2);
    fireEvent.change(scopeInputs[0], { target: { value: "src/export.py, tests/test_export.py" } });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));

    await waitFor(() => {
      expect(mocks.saveAgentMilestoneDraft).toHaveBeenCalledTimes(1);
    });
    const savedCall = mocks.saveAgentMilestoneDraft.mock.calls[0] as [
      string,
      string,
      SaveMilestoneDraftInput,
    ];
    expect(savedCall[2].tasks[0].scope).toBe("src/export.py, tests/test_export.py");
  });

  it("freezes authorization preview snapshot, blocks confirmation on drift, and clones authorized versions instead of in-place edits", async () => {
    const v1 = makeGraph();
    const { rerender } = render(
      <MilestonePlanner
        projectPath="/workspace/demo"
        repoKey="repo-1"
        parentTopic="topic-1"
        goalHint="Build export"
        availableEngines={["claude_code", "codex"]}
        policy={{ revision: 3, autonomy: "L3", rollout: "auto" }}
        baseCommit={"a".repeat(40)}
        milestones={[v1]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Authorize V1.1" }));
    expect(screen.getByText(/Policy rev 3/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm authorization" })).toBeInTheDocument();

    // Policy revision drifts while the confirmation card is open -> must force re-preview!
    rerender(
      <MilestonePlanner
        projectPath="/workspace/demo"
        repoKey="repo-1"
        parentTopic="topic-1"
        goalHint="Build export"
        availableEngines={["claude_code", "codex"]}
        policy={{ revision: 4, autonomy: "L3", rollout: "auto" }}
        baseCommit={"a".repeat(40)}
        milestones={[v1]}
      />,
    );
    expect(screen.queryByRole("button", { name: "Confirm authorization" })).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/Re-preview before confirming authorization/);
    expect(mocks.authorizeAgentMilestone).not.toHaveBeenCalled();

    // Re-preview locks rev 4 cleanly; confirmation then sends the exact previewed revision & paired team.
    mocks.authorizeAgentMilestone.mockResolvedValue({
      graph: { ...v1, milestone: { ...v1.milestone, authorizedRevision: 1 } },
      authorizedTasks: [],
    });
    fireEvent.click(screen.getByRole("button", { name: "Re-preview terms" }));
    expect(screen.getByText(/Policy rev 4/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm authorization" }));
    await waitFor(() => {
      expect(mocks.authorizeAgentMilestone).toHaveBeenCalledTimes(1);
    });
    const call = mocks.authorizeAgentMilestone.mock.calls[0] as [
      string,
      string,
      AuthorizeMilestoneInput,
    ];
    expect(call[2].policyRevision).toBe(4);
    expect(call[2].collaborationJson).toBeTruthy();
    expect(JSON.parse(call[2].collaborationJson ?? "{}") as unknown).toMatchObject({
      developer: { engine: "claude_code" },
      reviewer: { engine: "codex" },
    });

    // Authorized milestone shows "Clone as new draft" instead of in-place "Edit draft".
    const authorizedV1 = makeGraph({
      milestone: { ...v1.milestone, authorizedRevision: 1 },
    });
    rerender(
      <MilestonePlanner
        projectPath="/workspace/demo"
        repoKey="repo-1"
        parentTopic="topic-1"
        goalHint="Build export"
        availableEngines={["claude_code", "codex"]}
        policy={{ revision: 4, autonomy: "L3", rollout: "auto" }}
        milestones={[authorizedV1]}
      />,
    );
    expect(screen.queryByRole("button", { name: "Edit draft" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clone as new draft" })).toBeInTheDocument();
  });

  it("derives paired developer and read-only reviewer from availableEngines without defaultCollaboration, blocks when unavailable, and locks snapshot team on incremental auth", async () => {
    const v1 = makeGraph();
    mocks.authorizeAgentMilestone.mockResolvedValue({
      graph: { ...v1, milestone: { ...v1.milestone, authorizedRevision: 1 } },
      authorizedTasks: [],
    });

    // 1. No defaultCollaboration, only availableEngines -> auto-fills valid paired team & sends non-empty JSON.
    const { rerender } = render(
      <MilestonePlanner
        projectPath="/workspace/demo"
        repoKey="repo-1"
        parentTopic="topic-1"
        goalHint="Build export"
        availableEngines={["codex", "claude_code"]}
        milestones={[v1]}
      />,
    );
    expect(screen.getByLabelText("Milestone developer")).toBeInTheDocument();
    expect(screen.getByLabelText("Milestone independent read-only reviewer")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Authorize V1.1" }));
    expect(screen.getByText(/Locked team:/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm authorization" }));
    await waitFor(() => {
      expect(mocks.authorizeAgentMilestone).toHaveBeenCalledTimes(1);
    });
    const autoTeamCall = mocks.authorizeAgentMilestone.mock.calls[0] as [
      string,
      string,
      AuthorizeMilestoneInput,
    ];
    expect(autoTeamCall[2].collaborationJson).toBeTruthy();
    const parsedAuto = JSON.parse(autoTeamCall[2].collaborationJson ?? "{}") as {
      developer: { engine: string };
      reviewer: { engine: string };
    };
    expect(parsedAuto.developer.engine).not.toBe(parsedAuto.reviewer.engine);
    expect(["codex", "claude_code"]).toContain(parsedAuto.reviewer.engine);

    // 2. No compliant team available (empty or non-read-only-only engines) -> blocks authorization with reason!
    mocks.authorizeAgentMilestone.mockClear();
    rerender(
      <MilestonePlanner
        projectPath="/workspace/demo"
        repoKey="repo-1"
        parentTopic="topic-1"
        goalHint="Build export"
        availableEngines={["antigravity"]}
        milestones={[v1]}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/enforced read-only reviewer pair is required/);
    expect(screen.getByRole("button", { name: "Authorize V1.1" })).toBeDisabled();
    expect(mocks.authorizeAgentMilestone).not.toHaveBeenCalled();

    // 3. Incremental authorization on an already-authorized milestone MUST use locked authorizedCollaborationJson!
    const lockedJson = JSON.stringify({
      developer: { engine: "claude_code", model: "sonnet" },
      reviewer: { engine: "codex", model: "gpt-5.4" },
    });
    const partialAuthorized = makeGraph({
      milestone: {
        ...v1.milestone,
        authorizedRevision: 1,
        authorizedLevel: "L3",
        authorizedBudget: 2,
        authorizedPolicyRevision: 0,
        authorizedCollaborationJson: lockedJson,
      },
      tasks: [
        { ...v1.tasks[0], taskId: "lead-1", state: "ready" },
        { ...v1.tasks[1], taskId: null, state: "draft" },
      ],
    });
    rerender(
      <MilestonePlanner
        projectPath="/workspace/demo"
        repoKey="repo-1"
        parentTopic="topic-1"
        goalHint="Build export"
        availableEngines={["codex", "claude_code"]}
        milestones={[partialAuthorized]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Authorize task" }));
    expect(screen.getByText(/Locked team: Claude Code · sonnet -> Codex · gpt-5\.4/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm authorization" }));
    await waitFor(() => {
      expect(mocks.authorizeAgentMilestone).toHaveBeenCalledTimes(1);
    });
    const incCall = mocks.authorizeAgentMilestone.mock.calls[0] as [
      string,
      string,
      AuthorizeMilestoneInput,
    ];
    expect(incCall[2].collaborationJson).toBe(lockedJson);
    expect(incCall[2].taskKeys).toEqual(["T2"]);
  });

  it("keeps en and zh-CN milestone i18n keys strictly aligned", () => {
    const enKeys = Object.keys(en).filter(key => key.startsWith("milestone.")).sort();
    const zhKeys = Object.keys(zhCN).filter(key => key.startsWith("milestone.")).sort();
    expect(enKeys.length).toBeGreaterThan(50);
    expect(enKeys).toEqual(zhKeys);
  });
});
