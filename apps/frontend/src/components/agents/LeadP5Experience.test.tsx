import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "../../i18n/messages/en";
import { zhCN } from "../../i18n/messages/zh-CN";
import type { MilestoneGraph } from "../../platform/agent-milestones";
import type { ProjectPipeline } from "../../platform/agent-pipeline";
import type { StoredDeliveryReport, UnifiedDeliveryVerdict } from "../../platform/delivery-evidence";
import type { TaskSource } from "../../platform/docs";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { CodeTaskAcceptance } from "../code-view/CodeTaskAcceptance";
import { DocsContext } from "../docs/handoff";
import { DeliveryEvidencePanel } from "./DeliveryEvidencePanel";
import { LeadDiscussion } from "./LeadDiscussion";
import { TopicExecution } from "./LeadExecution";
import { LeadRecoveryStrip } from "./LeadRecoveryStrip";
import { MissionPipeline } from "./MissionPipeline";
import { ProjectPipelineActivity } from "./PipelineActivity";
import { ProjectPipelineBoard, type PipelineView } from "./ProjectPipelineBoard";
import { TaskAcceptance } from "./TaskAcceptance";
import { loadDiscussion } from "./lead-discussion";
import { LeadExecution, type Project } from "./lead-execution-context";
import type { ResolvedAgentRuntime } from "./model-picker/engine-capabilities";
import type { useProjectPipeline } from "./use-project-pipeline";
import {
  buildDeviceUnavailableScenario,
  buildEngineUnavailableScenario,
  buildParentRepoOrDirtyScenario,
  buildRevisionConflictScenario,
  buildTestsUnconfiguredScenario,
  buildWriteInterruptedScenario,
  classifyEngineUnavailableSubreason,
  classifyPipelineBlockingError,
} from "./lead-error-recovery";
import { validateTraceReference } from "./lead-trace-links";
import {
  isDeliveryReportCurrent,
  selectPrimaryDeliveryReport,
} from "./delivery-report-freshness";

const mocks = vi.hoisted(() => ({
  listWorkspaceRecords: vi.fn(),
  batchUpsertWorkspaceRecords: vi.fn(),
  computeWorkspaceDiffFingerprint: vi.fn(),
  links: vi.fn(),
  listAgentDeliveryReports: vi.fn(),
  listAgentProductFeedback: vi.fn(),
}));

vi.mock("../../platform/workspace-records", () => ({
  listWorkspaceRecords: mocks.listWorkspaceRecords,
  batchUpsertWorkspaceRecords: mocks.batchUpsertWorkspaceRecords,
}));

vi.mock("../../platform/agent-cli-driver", async importOriginal => {
  const actual = await importOriginal<typeof import("../../platform/agent-cli-driver")>();
  return {
    ...actual,
    computeWorkspaceDiffFingerprint: mocks.computeWorkspaceDiffFingerprint,
  };
});

vi.mock("../../platform/docs", async importOriginal => {
  const actual = await importOriginal<typeof import("../../platform/docs")>();
  return {
    ...actual,
    docs: {
      ...actual.docs,
      links: mocks.links,
    },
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

function makeTask(overrides: Partial<AgentTaskRecord> & { id: string; title: string }): AgentTaskRecord {
  const { id, title, ...rest } = overrides;
  return {
    id,
    repoKey: "repo-1",
    title,
    goal: `Goal for ${title}`,
    stage: "develop",
    revision: 2,
    acceptanceCriteria: "- Works cleanly",
    deviceWorktreePath: null,
    baseCommit: null,
    targetCommit: null,
    isWorktreeSnapshot: false,
    diffFingerprint: null,
    contextPaths: [],
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    ...rest,
  };
}

function makePipelineQuery(data: ProjectPipeline): ReturnType<typeof useProjectPipeline> {
  return {
    data,
    isError: false,
    isPending: false,
    refetch: vi.fn(),
  } as unknown as ReturnType<typeof useProjectPipeline>;
}

const LEAD_RUNTIME: ResolvedAgentRuntime = {
  tool: "codex",
  model: "gpt-5.4",
  reasoningEffort: "default",
  fastMode: false,
  cliSandbox: "plan_readonly",
  rawCliSandbox: "plan_readonly",
  isUsingWorkspaceDefault: false,
  isInheritingSandbox: false,
};

function makeMilestone(overrides?: Partial<MilestoneGraph>): MilestoneGraph {
  const base: MilestoneGraph = {
    milestone: {
      id: "ms-v11",
      repoKey: "repo-1",
      repositoryId: "rid-1",
      parentTopic: "topic-1",
      versionLabel: "V1.1",
      title: "Core export",
      userOutcome: "Export reports",
      scope: "src/export.ts",
      exclusions: "",
      predecessorMilestoneId: null,
      keyRisks: "",
      deliveryCriteria: "Tests pass",
      baseCommit: "a".repeat(40),
      commitPolicy: "no_commit",
      paused: false,
      cancelled: false,
      frozen: false,
      graphRevision: 1,
      authorizedRevision: 1,
      authorizedAt: "2026-12-20T00:00:00Z",
      authorizedTurnId: "turn-1",
      authorizedLevel: "L3",
      authorizedPolicyRevision: 1,
      authorizedBudget: 2,
      authorizedCollaborationJson: null,
      authorizedSnapshotJson: null,
      requiresHumanExperience: true,
      humanExperienceStatus: "pending",
      humanExperienceNote: null,
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    },
    tasks: [
      {
        milestoneId: "ms-v11",
        taskKey: "T1",
        repoKey: "repo-1",
        childTopic: "child-1",
        title: "Backend API",
        goal: "Implement backend API",
        scope: "src/api.ts",
        exclusions: "",
        acceptanceCriteriaJson: "[]",
        required: true,
        orderIndex: 1,
        taskId: "task-1",
        taskRevision: 2,
        proposalId: "prop-1",
        planId: "plan-1",
        planVersion: 1,
        state: "running",
        verifiedArtifactDigest: null,
        verifiedHeadCommit: null,
        verifiedFingerprint: null,
        verifiedAt: null,
        invalidatedReason: null,
        updatedAt: "2026-12-20T00:00:00Z",
      },
      {
        milestoneId: "ms-v11",
        taskKey: "T2",
        repoKey: "repo-1",
        childTopic: "child-2",
        title: "UI panel",
        goal: "Render export UI",
        scope: "src/ui.tsx",
        exclusions: "",
        acceptanceCriteriaJson: "[]",
        required: true,
        orderIndex: 2,
        taskId: "task-2",
        taskRevision: 2,
        proposalId: "prop-2",
        planId: "plan-2",
        planVersion: 1,
        state: "waiting_dependency",
        verifiedArtifactDigest: null,
        verifiedHeadCommit: null,
        verifiedFingerprint: null,
        verifiedAt: null,
        invalidatedReason: null,
        updatedAt: "2026-12-20T00:00:00Z",
      },
    ],
    dependencies: [
      {
        milestoneId: "ms-v11",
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
      milestoneId: "ms-v11",
      versionLabel: "V1.1",
      title: "Core export",
      status: "awaiting_experience",
      qualityVerdict: "verified_pending_experience",
      requiredCompleted: 2,
      requiredTotal: 2,
      optionalCompleted: 0,
      optionalTotal: 0,
      nextAction: "Verify candidate build locally.",
      blockers: [],
    },
    topologicalOrder: ["T1", "T2"],
  };
  return { ...base, ...overrides };
}

function makePipeline(overrides?: Partial<ProjectPipeline>): ProjectPipeline {
  const base: ProjectPipeline = {
    limits: {
      project: 2,
      codex: 2,
      claude_code: 2,
      antigravity: 2,
    },
    plans: [
      {
        planId: "plan-1",
        planVersion: 1,
        repoKey: "repo-1",
        taskId: "task-1",
        worktreePath: "/tmp/wt-1",
        paused: false,
      },
      {
        planId: "plan-2",
        planVersion: 1,
        repoKey: "repo-1",
        taskId: "task-2",
        worktreePath: "/tmp/wt-2",
        paused: false,
      },
    ],
    runs: [
      {
        id: "run-1",
        planId: "plan-1",
        planVersion: 1,
        stepId: "impl-1",
        engine: "claude_code",
        writes: true,
        attempt: 1,
        state: "running",
        decisionId: null,
        cancelRequested: false,
        model: "sonnet",
        updatedAtMs: 1_700_000_000_000,
        recoveredAtMs: null,
        resultJson: null,
      },
      {
        id: "run-2",
        planId: "plan-2",
        planVersion: 1,
        stepId: "impl-2",
        engine: "codex",
        writes: true,
        attempt: 1,
        state: "interrupted",
        decisionId: null,
        cancelRequested: false,
        model: "gpt-5.4",
        updatedAtMs: 1_700_000_001_000,
        recoveredAtMs: null,
        resultJson: null,
      },
    ],
    events: [
      {
        sequence: 1,
        planId: "plan-1",
        planVersion: 1,
        runId: "run-1",
        kind: "started",
        atMs: 1_700_000_000_000,
      },
    ],
    milestones: [makeMilestone()],
  };
  return { ...base, ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listWorkspaceRecords.mockResolvedValue([]);
  mocks.batchUpsertWorkspaceRecords.mockResolvedValue(undefined);
  mocks.computeWorkspaceDiffFingerprint.mockResolvedValue({
    headCommit: "a".repeat(40),
    fingerprint: "fp-clean",
    dirtyFiles: [],
    issue: null,
  });
  mocks.links.mockResolvedValue({ folders: [], sources: [] });
  mocks.listAgentDeliveryReports.mockResolvedValue([]);
  mocks.listAgentProductFeedback.mockResolvedValue([]);
});

describe("P5 Lead UX & Error Recovery (A1–A6)", () => {
  it("A1 + A2: ProjectPipelineActivity prioritizes decisions/risks and ready-to-experience, collapses historical and detail logs, and strips stale resolved alerts", () => {
    const t1 = makeTask({ id: "task-1", title: "Backend API" });
    const t2 = makeTask({ id: "task-2", title: "UI panel" });
    const pipelineData = makePipeline({
      milestones: [
        makeMilestone({
          milestone: { ...makeMilestone().milestone, id: "ms-v11", versionLabel: "V1.1" },
          summary: { ...makeMilestone().summary, status: "accepted" },
        }),
        makeMilestone({
          milestone: { ...makeMilestone().milestone, id: "ms-v12", versionLabel: "V1.2", title: "Next build" },
          summary: {
            ...makeMilestone().summary,
            milestoneId: "ms-v12",
            versionLabel: "V1.2",
            title: "Next build",
            status: "awaiting_experience",
          },
        }),
      ],
      followUp: {
        consumer: {
          repoKey: "repo-1",
          mode: "advisory_only",
          paused: false,
          pausedReason: null,
          pausedAtMs: null,
          modelAssessmentEnabled: false,
          approvedEngine: null,
          approvedModel: null,
          lastCursorSeq: 10,
          lastProcessedAtMs: 1_700_000_000_000,
          leaseOwner: null,
          leaseUntilMs: null,
          updatedAtMs: 1_700_000_000_000,
        },
        pendingOutboxCount: 0,
        topicSummaries: [
          {
            key: "ms-v11::topic-1",
            milestoneId: "ms-v11",
            topic: "topic-1",
            rootRequirementId: "req-1",
            latestAssessmentId: "asm-old",
            triggerKind: "milestone_accepted",
            severity: "attention",
            conclusion: "V1.1 accepted (historical).",
            completedSummary: "V1.1 (2/2)",
            pendingVerification: "",
            blockers: [],
            decisionNeeded: "Authorize V1.2 now.",
            nextStep: "Click Authorize V1.2.",
            permissionResult: "not_applicable",
            usedModel: false,
            updatedAtMs: 1_700_000_000_000,
            historical: true,
            resolvedReason: "successor_already_authorized",
          },
        ],
        activeAlerts: [
          {
            assessmentId: "asm-stale-ready",
            milestoneId: "ms-v11",
            topic: "topic-1",
            triggerKind: "milestone_ready_for_integration",
            severity: "attention",
            conclusion: "Stale V1.1 ready prompt.",
            decisionNeeded: "Run integration again.",
            nextStep: "Integrate V1.1.",
            updatedAtMs: 1_700_000_000_000,
          },
        ],
        topicDispatches: [
          {
            dispatchKey: "disp-stale-ready",
            repoKey: "repo-1",
            assessmentId: "asm-stale-ready",
            eventSequence: 5,
            milestoneId: "ms-v11",
            topic: "topic-1",
            rootRequirementId: "req-1",
            triggerKind: "milestone_ready_for_integration",
            dispatchKind: "topic_summary",
            severity: "attention",
            conclusion: "Stale V1.1 ready prompt.",
            completedSummary: "V1.1 (2/2)",
            pendingVerification: "",
            blockersJson: "[]",
            decisionNeeded: "Run integration again.",
            nextStep: "Integrate V1.1.",
            evidenceDigest: "",
            actionApplied: false,
            acknowledged: false,
            createdAtMs: 1_700_000_000_000,
            updatedAtMs: 1_700_000_000_000,
          },
        ],
        resolvedDispatchReasons: {
          "disp-stale-ready": "milestone_already_accepted",
        },
        recentAssessments: [],
        costLedgers: [],
        metrics: {
          eventsConsumed: 10,
          routineProgrammatic: 8,
          importantProcessed: 2,
          reworkSkipped: 0,
          modelAttempts: 0,
          wouldSendModelAttempts: 0,
          modelCalls: 0,
          realDispatches: 1,
          actionsApplied: 0,
          actionsBlocked: 0,
          staleDiscarded: 0,
          preemptedByForeground: 0,
        },
      },
    });

    const onOpenTask = vi.fn();
    render(
      <ProjectPipelineActivity
        pipeline={makePipelineQuery(pipelineData)}
        tasks={[t1, t2]}
        onOpenTask={onOpenTask}
      />,
    );

    // Priority headings appear; experienceable V1.2 is prioritized over accepted V1.1
    expect(screen.getByText("Needs decision & risks")).toBeTruthy();
    expect(screen.getByText("Ready to experience")).toBeTruthy();
    expect(screen.getByText(/V1\.2 · Next build/)).toBeTruthy();

    // Interrupted task appears under risks & opens task cleanly
    fireEvent.click(screen.getByRole("button", { name: "UI panel" }));
    expect(onOpenTask).toHaveBeenCalledWith(t2);

    // Stale nextStep / decisionNeeded MUST NOT render anywhere
    expect(screen.queryByText(/Authorize V1\.2 now/i)).toBeNull();
    expect(screen.queryByText(/Run integration again/i)).toBeNull();

    // Historical records are collapsed by default while recent project events remain immediately visible
    const historyDetails = screen.getByText(/Historical records \(2\)/i).closest("details");
    expect(historyDetails?.open).toBe(false);
    const activityLog = screen.getByRole("log", { name: "Recent project activity" });
    expect(activityLog).toBeVisible();
    expect(within(activityLog).getByRole("button", { name: "Backend API" })).toBeVisible();
    expect(within(activityLog).getByText(/Running · Claude Code/)).toBeVisible();
  });

  it("A2: reserves space for the floating composer as it grows and shrinks without moving the reader", async () => {
    const store = await loadDiscussion("repo-1", "/workspace/demo");
    const observers = new Map<Element, () => void>();
    vi.stubGlobal("ResizeObserver", class {
      readonly callback: () => void;
      constructor(callback: () => void) { this.callback = callback; }
      observe(node: Element, options?: ResizeObserverOptions) {
        if (options?.box === "border-box") observers.set(node, this.callback);
      }
      disconnect() {
        for (const [node, callback] of observers) {
          if (callback === this.callback) observers.delete(node);
        }
      }
    });
    try {
      const { container, unmount } = render(
        <QueryClientProvider client={new QueryClient()}>
          <LeadDiscussion store={store} name="Lead" repoKey="repo-1" engines={["codex"]} lead={LEAD_RUNTIME}
            open visible git pipeline={makePipeline()} blocked={false} loading={false} unavailable={false}
            otherTurns={[]} root="/workspace/demo" inputId="lead-floating" onCopy={vi.fn()} />
        </QueryClientProvider>,
      );
      const log = container.querySelector<HTMLDivElement>(".lead-log")!;
      const footer = container.querySelector<HTMLElement>(".lead-discussion > footer")!;
      const measure = vi.spyOn(footer, "getBoundingClientRect");
      log.scrollTop = 125;
      fireEvent.scroll(log);
      for (const height of [152.5, 280, 152]) {
        measure.mockReturnValue(new DOMRect(0, 0, 820, height));
        observers.get(footer)!();
        expect(log.style.getPropertyValue("--lead-footer-space")).toBe(`${Math.ceil(height)}px`);
        expect(log.scrollTop).toBe(125);
      }
      unmount();
      expect(observers.has(footer)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("A2 + A6: LeadDiscussion preserves draft, selection, scroll offset, and focus across member switch, never steals focus on background updates, and respects IME composition", async () => {
    const store = await loadDiscussion("repo-1", "/workspace/demo");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const baseProps = {
      store,
      name: "Lead",
      repoKey: "repo-1",
      engines: ["codex"] as ("codex" | "claude_code")[],
      lead: LEAD_RUNTIME,
      blocked: false,
      visible: true,
      open: true,
      pipeline: makePipeline(),
      loading: false,
      unavailable: false,
      otherTurns: [],
      git: true,
      root: "/workspace/demo",
      inputId: "lead-input-test",
      onCopy: vi.fn(),
    };

    const { rerender, container } = render(
      <QueryClientProvider client={queryClient}>
        <button type="button" aria-label="outside-control">Outside</button>
        <LeadDiscussion {...baseProps} />
      </QueryClientProvider>,
    );

    const composer = screen.getByLabelText<HTMLTextAreaElement>(en["lead.message"]);
    composer.focus();
    fireEvent.change(composer, { target: { value: "Keep draft selection intact" } });
    composer.setSelectionRange(5, 10);
    fireEvent.select(composer);

    const logEl = container.querySelector<HTMLDivElement>(".lead-log");
    expect(logEl).toBeTruthy();
    if (logEl) {
      Object.defineProperty(logEl, "scrollHeight", { value: 1200, configurable: true });
      Object.defineProperty(logEl, "clientHeight", { value: 400, configurable: true });
      // Editing draft when there are no turns MUST NOT auto-scroll to the bottom past top alerts.
      fireEvent.change(composer, { target: { value: "Keep draft selection intact!" } });
      expect(logEl.scrollTop).toBe(0);
      fireEvent.change(composer, { target: { value: "Keep draft selection intact" } });
      expect(logEl.scrollTop).toBe(0);
      composer.setSelectionRange(5, 10);
      fireEvent.select(composer);
      logEl.scrollTop = 320;
      fireEvent.scroll(logEl);
    }

    // IME composition Enter MUST NOT submit the draft
    fireEvent.keyDown(composer, { key: "Enter", keyCode: 229 });
    expect(store.snapshot().turns.length).toBe(0);
    expect(composer.value).toBe("Keep draft selection intact");

    // Simulate opening member drawer (visible: true -> false)
    rerender(
      <QueryClientProvider client={queryClient}>
        <button type="button" aria-label="outside-control">Outside</button>
        <LeadDiscussion {...baseProps} visible={false} />
      </QueryClientProvider>,
    );

    // Return to Lead chat (visible: false -> true): draft, selection, scrollTop, and focus MUST restore
    rerender(
      <QueryClientProvider client={queryClient}>
        <button type="button" aria-label="outside-control">Outside</button>
        <LeadDiscussion {...baseProps} visible={true} />
      </QueryClientProvider>,
    );

    const restoredComposer = screen.getByLabelText<HTMLTextAreaElement>(en["lead.message"]);
    expect(restoredComposer.value).toBe("Keep draft selection intact");
    expect(restoredComposer.selectionStart).toBe(5);
    expect(restoredComposer.selectionEnd).toBe(10);
    expect(document.activeElement).toBe(restoredComposer);
    expect(logEl?.scrollTop).toBe(320);

    // Background pipeline update while focus is elsewhere MUST NOT steal focus back to composer
    const outsideBtn = screen.getByLabelText("outside-control");
    outsideBtn.focus();
    expect(document.activeElement).toBe(outsideBtn);

    rerender(
      <QueryClientProvider client={queryClient}>
        <button type="button" aria-label="outside-control">Outside</button>
        <LeadDiscussion
          {...baseProps}
          visible={true}
          pipeline={makePipeline({
            events: [
              ...makePipeline().events,
              {
                sequence: 2,
                planId: "plan-1",
                planVersion: 1,
                runId: "run-1",
                kind: "completed",
                atMs: 1_700_000_005_000,
              },
            ],
          })}
        />
      </QueryClientProvider>,
    );
    expect(document.activeElement).toBe(outsideBtn);
  });

  it("A3: ProjectPipelineBoard filters by milestone/standalone and surfaces blocking dependency origin, active owner, and recovery indicator", () => {
    const t1 = makeTask({
      id: "task-1",
      title: "Backend API",
      options: {
        priority: 0,
        confirmEach: false,
        collaboration: {
          developer: { engine: "claude_code", model: "sonnet" },
          reviewer: { engine: "codex", model: "gpt-5.4" },
        },
      },
    });
    const t2 = makeTask({ id: "task-2", title: "UI panel" });
    const standalone = makeTask({ id: "task-standalone", title: "Standalone hotfix" });

    const pipelineData = makePipeline();
    const view: PipelineView = { workers: false, engine: "", status: "", milestoneId: "all" };
    const onViewChange = vi.fn();

    const { rerender } = render(
      <ProjectPipelineBoard
        pipeline={makePipelineQuery(pipelineData)}
        projectPath="/workspace/demo"
        repoKey="repo-1"
        tasks={[t1, t2, standalone]}
        onOpenTask={vi.fn()}
        view={view}
        onViewChange={onViewChange}
      />,
    );

    // Blocking dependency origin, active owner, and interrupted recovery badge render clearly
    expect(screen.getByText("Blocked by T1 (Backend API)")).toBeTruthy();
    expect(screen.getByText(/Owner:.*sonnet/i)).toBeTruthy();
    expect(screen.getByText("Recovery preview required")).toBeTruthy();
    expect(screen.getByText("Standalone hotfix")).toBeTruthy();

    // Filtering to standalone preserves standalone tasks and hides milestone tasks
    rerender(
      <ProjectPipelineBoard
        pipeline={makePipelineQuery(pipelineData)}
        projectPath="/workspace/demo"
        repoKey="repo-1"
        tasks={[t1, t2, standalone]}
        onOpenTask={vi.fn()}
        view={{ ...view, milestoneId: "standalone" }}
        onViewChange={onViewChange}
      />,
    );
    expect(screen.getByText("Standalone hotfix")).toBeTruthy();
    expect(screen.queryByText("UI panel")).toBeNull();
  });

  it("A4: validates Docs/Code references by project and revision, marks historical links, passes return target, and blocks cross-project side effects", async () => {
    expect(
      validateTraceReference({
        currentRepoKey: "repo-1",
        targetRepoKey: "repo-2",
        sourceRevision: 1,
        currentTaskRevision: 1,
      }),
    ).toMatchObject({
      status: "cross_project_blocked",
      canNavigate: false,
      reasonKey: "leadUx.trace.crossProjectBlocked",
    });

    expect(
      validateTraceReference({
        currentRepoKey: "repo-1",
        targetRepoKey: "repo-1",
        sourceRevision: 1,
        currentTaskRevision: 3,
      }),
    ).toMatchObject({
      status: "historical",
      canNavigate: true,
      isHistorical: true,
      reasonKey: "leadUx.trace.revisionChanged",
    });

    const source: TaskSource = {
      repo: "repo-1",
      folder: "folder-1",
      path: "specs/export.md",
      version: "v1",
      task: "task-1",
      revision: 1,
    };
    mocks.links.mockResolvedValue({ folders: [], sources: [source] });
    const openDocs = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-1",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs,
            located: vi.fn(),
          }}
        >
          <TaskAcceptance task={makeTask({ id: "task-1", title: "Export task", revision: 2 })} />
        </DocsContext.Provider>
      </QueryClientProvider>,
    );

    const openBtn = await screen.findByRole("button", { name: new RegExp(en["docs.openSource"], "i") });
    expect(screen.getByText("Historical reference")).toBeTruthy();
    fireEvent.click(openBtn);
    expect(openDocs).toHaveBeenCalledWith(source, {
      repo: "repo-1",
      taskId: "task-1",
      revision: 2,
      title: "Export task",
    });

    // Cross-project context MUST NOT render or invoke openDocs
    openDocs.mockClear();
    rerender(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-other",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs,
            located: vi.fn(),
          }}
        >
          <TaskAcceptance task={makeTask({ id: "task-1", title: "Export task", revision: 2 })} />
        </DocsContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("button", { name: new RegExp(en["docs.openSource"], "i") })).toBeNull();
  });

  it("A5: handles all 6 §8.2 error scenarios with actionable next steps, zero blind write retry, and zero unauthorized auto-switch", () => {
    const handlers = {
      onOpenGitStatus: vi.fn(),
      onReselectBaseline: vi.fn(),
      onKeepReadOnly: vi.fn(),
      onCheckConnections: vi.fn(),
      onRetryCheck: vi.fn(),
      onReviewAlternativeAssignment: vi.fn(),
      onCompareDiff: vi.fn(),
      onUpdatePlan: vi.fn(),
      onOpenTestSettings: vi.fn(),
      onInspectReport: vi.fn(),
      onReverify: vi.fn(),
      onInspectCheckoutDiff: vi.fn(),
      onOpenRecoveryPreview: vi.fn(),
      onReplan: vi.fn(),
      onViewSetupGuide: vi.fn(),
      onRecordBuildFeedback: vi.fn(),
    };

    const scenarios = [
      buildParentRepoOrDirtyScenario({ dirtyFiles: ["src/app.ts"] }),
      buildEngineUnavailableScenario({ rawError: "not logged in", engineLabel: "Codex" }),
      buildRevisionConflictScenario({ detail: "spec.md v1 -> v2" }),
      buildTestsUnconfiguredScenario({ detail: "no test command" }),
      buildWriteInterruptedScenario({ detail: "step impl-1 interrupted", dirtyFiles: ["src/a.ts"] }),
      buildDeviceUnavailableScenario({ detail: "iOS simulator not booted" }),
    ];

    // Verify all 6 categories forbid blind retry and require explicit approval
    for (const scenario of scenarios) {
      expect(scenario.allowBlindRetry).toBe(false);
      expect(scenario.requiresExplicitApproval).toBe(true);
    }

    // Verify classifier maps raw errors to the right §8.2 categories
    expect(classifyPipelineBlockingError("worktree dirty files")?.category).toBe("parent_repo_or_dirty");
    expect(classifyPipelineBlockingError("model_unavailable")?.category).toBe("engine_unavailable");
    expect(classifyPipelineBlockingError("document revision changed")?.category).toBe("revision_conflict");
    expect(classifyPipelineBlockingError("project tests unconfigured")?.category).toBe("tests_unconfigured_or_unrecognized");
    expect(classifyPipelineBlockingError("write run interrupted with residual process")?.category).toBe("write_interrupted_or_residual");
    expect(classifyPipelineBlockingError("no real device available")?.category).toBe("device_unavailable");
    // Negative cases: ordinary errors containing "ios" substring MUST NOT be misclassified as device_unavailable!
    expect(classifyPipelineBlockingError("axios request timed out")?.category).not.toBe("device_unavailable");
    expect(classifyPipelineBlockingError("various syntax errors in src/app.ts")?.category).not.toBe("device_unavailable");
    expect(classifyPipelineBlockingError("previous step failed cleanly")?.category).not.toBe("device_unavailable");

    render(
      <div>
        {scenarios.map(scenario => (
          <LeadRecoveryStrip key={scenario.category} scenario={scenario} handlers={handlers} />
        ))}
      </div>,
    );

    // Verify critical safety notices render for interrupted write & unavailable engine
    expect(screen.getByText(/Blind automatic retry is disabled/i)).toBeTruthy();
    expect(screen.getByText(/will not switch engines, change models, or execute automatically/i)).toBeTruthy();

    // Verify representative wired actions invoke real callbacks
    fireEvent.click(screen.getByRole("button", { name: "Inspect Git status" }));
    fireEvent.click(screen.getByRole("button", { name: "Check connections" }));
    fireEvent.click(screen.getByRole("button", { name: "Open linked source doc" }));
    fireEvent.click(screen.getByRole("button", { name: "Open test settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Open recovery preview" }));
    fireEvent.click(screen.getByRole("button", { name: "Go to build feedback" }));

    // Verify 403/401 & authorization denied engine subreason precedence
    expect(classifyEngineUnavailableSubreason("HTTP 403 unauthorized")).toBe("permission_denied");
    expect(classifyEngineUnavailableSubreason("403 Forbidden")).toBe("permission_denied");
    expect(classifyEngineUnavailableSubreason("authorization denied by policy")).toBe("permission_denied");
    expect(classifyEngineUnavailableSubreason("HTTP 401 unauthorized")).toBe("not_logged_in");
    expect(classifyEngineUnavailableSubreason("not logged in")).toBe("not_logged_in");
    expect(
      classifyEngineUnavailableSubreason("The 'gpt-6.3-astra' model is not supported"),
    ).toBe("model_unavailable");

    expect(handlers.onOpenGitStatus).toHaveBeenCalledTimes(1);
    expect(handlers.onCheckConnections).toHaveBeenCalledTimes(1);
    expect(handlers.onCompareDiff).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenTestSettings).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenRecoveryPreview).toHaveBeenCalledTimes(1);
    expect(handlers.onRecordBuildFeedback).toHaveBeenCalledTimes(1);
  });

  it("A6: keeps all leadUx.* EN and ZH-CN keys and interpolation placeholders in strict parity", () => {
    const enKeys = Object.keys(en).filter(key => key.startsWith("leadUx.")).sort();
    const zhKeys = Object.keys(zhCN).filter(key => key.startsWith("leadUx.")).sort();
    expect(enKeys.length).toBeGreaterThanOrEqual(50);
    expect(zhKeys).toEqual(enKeys);

    const placeholders = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();

    for (const key of enKeys) {
      const enVal = en[key as keyof typeof en];
      const zhVal = zhCN[key as keyof typeof zhCN];
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(zhVal.trim().length).toBeGreaterThan(0);
      expect(placeholders(zhVal)).toEqual(placeholders(enVal));
    }
  });

  it("A4 + A5 production round-trip: DeliveryEvidencePanel opens original scope, code diff, real historical/current report preview, and handles device_unavailable feedback", async () => {
    const staleReport: StoredDeliveryReport = {
      id: "rep-old-1",
      repoKey: "repo-1",
      reportKind: "delivery_report",
      scopeId: "task-1",
      revision: 1,
      title: "Older build delivery report",
      language: "en",
      contentMarkdown: "# Delivery Report (old build)\nVerified prior commit.",
      contentDigest: "sha256:oldreportdigest",
      metadataJson: JSON.stringify({ buildDigest: "fp-older-build" }),
      evidenceIdsJson: "[]",
      referencedPlanIdsJson: JSON.stringify(["plan-old"]),
      referencedArtifactIdsJson: "[]",
      sourceOrigin: "native_generated",
      externalVerified: true,
      archived: false,
      exportPath: null,
      exportDigest: null,
      exportVersion: 0,
      exportedAtMs: null,
      createdAtMs: 1_700_000_000_000,
    };
    mocks.listAgentDeliveryReports.mockResolvedValue([staleReport]);

    const verdict: UnifiedDeliveryVerdict = {
      schemaVersion: 1,
      repoKey: "repo-1",
      taskId: "task-1",
      taskRevision: 2,
      planId: "plan-1",
      planVersion: 1,
      currentHeadCommit: "a".repeat(40),
      currentFingerprint: "fp-current-build",
      overallStatus: "unavailable",
      dimensions: [
        {
          dimension: "human_experience",
          status: "unavailable",
          summary: "No physical device connected",
          reasons: ["iOS real device unavailable locally"],
          evidenceIds: [],
        },
      ],
      criteria: [],
      blockingReasons: [],
      legacyRecordNeedsReverification: false,
      canAutoArchive: false,
      canWritebackDocs: false,
      canCreatePr: false,
      canAdvanceMilestone: false,
      verdictDigest: "vd-1",
    };

    const onOpenDocsSource = vi.fn();
    const onOpenCodeDiff = vi.fn();
    render(
      <DeliveryEvidencePanel
        projectPath="/workspace/demo"
        repoKey="repo-1"
        taskId="task-1"
        verdict={verdict}
        buildId="build-current"
        buildDigest="fp-current-build"
        activeWorktreePath="/tmp/wt-1"
        onOpenDocsSource={onOpenDocsSource}
        onOpenCodeDiff={onOpenCodeDiff}
      />,
    );

    // Wait for reports load; stale report MUST be tagged Historical reference and expand its real markdown!
    const openReportBtn = await screen.findByRole("button", { name: "Open delivery report" });
    expect(screen.getAllByText("Historical reference").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Open original scope" }));
    expect(onOpenDocsSource).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Open code diff" }));
    expect(onOpenCodeDiff).toHaveBeenCalledWith("/tmp/wt-1", "local");

    fireEvent.click(openReportBtn);
    expect(screen.getByText(/Delivery Report \(old build\)/i)).toBeTruthy();

    // Device unavailable recovery strip toggles setup guide & focuses build-bound feedback form
    fireEvent.click(screen.getByRole("button", { name: "View setup guide" }));
    expect(screen.getByText(/Connect a local simulator or device/i)).toBeTruthy();

    const feedbackBox = screen.getByPlaceholderText(en["deliveryEvidence.feedbackPlaceholder"]);
    fireEvent.click(screen.getByRole("button", { name: "Go to build feedback" }));
    expect(document.activeElement).toBe(feedbackBox);
  });

  it("A4 negative & exact metadata tests: isDeliveryReportCurrent & selectPrimaryDeliveryReport enforce exact reports.rs schema without substring or report-revision bugs", () => {
    const verdict: UnifiedDeliveryVerdict = {
      schemaVersion: 1,
      repoKey: "repo-1",
      taskId: "task-1",
      taskRevision: 2,
      planId: "plan-1",
      planVersion: 1,
      currentHeadCommit: "a".repeat(40),
      currentFingerprint: "fp-1",
      overallStatus: "passed",
      dimensions: [],
      criteria: [],
      blockingReasons: [],
      legacyRecordNeedsReverification: false,
      canAutoArchive: false,
      canWritebackDocs: false,
      canCreatePr: false,
      canAdvanceMilestone: false,
      verdictDigest: "vd-1",
    };

    const makeReport = (overrides?: Partial<StoredDeliveryReport>): StoredDeliveryReport => ({
      id: "rep-1",
      repoKey: "repo-1",
      reportKind: "delivery_report",
      scopeId: "task-1",
      revision: 99, // Report revision is independent of verdict.taskRevision!
      title: "Delivery report",
      language: "en",
      contentMarkdown: "# Report",
      contentDigest: "sha256:rep1",
      metadataJson: JSON.stringify({
        schemaVersion: 1,
        reportKind: "delivery_report",
        scopeId: "task-1",
        verdictDigest: "vd-1",
        headCommit: "a".repeat(40),
        fingerprint: "fp-1",
        referencedPlanIds: ["plan-1"],
      }),
      evidenceIdsJson: "[]",
      referencedPlanIdsJson: JSON.stringify(["plan-1"]),
      referencedArtifactIdsJson: "[]",
      sourceOrigin: "native_generated",
      externalVerified: true,
      archived: false,
      exportPath: null,
      exportDigest: null,
      exportVersion: 0,
      exportedAtMs: null,
      createdAtMs: 2_000,
      ...overrides,
    });

    const ctx = {
      repoKey: "repo-1",
      taskId: "task-1",
      verdict,
      buildDigest: "fp-1",
      headCommit: "a".repeat(40),
    };

    // 1. Exact current native report passes (even when rep.revision !== verdict.taskRevision!)
    const current = makeReport({ id: "rep-current", createdAtMs: 1_500 });
    expect(isDeliveryReportCurrent(current, ctx)).toBe(true);

    // 2. Old build version (different verdictDigest / fingerprint / headCommit) -> false
    expect(
      isDeliveryReportCurrent(
        makeReport({
          revision: verdict.taskRevision, // Matching report.revision MUST NOT bypass build check!
          metadataJson: JSON.stringify({
            schemaVersion: 1,
            reportKind: "delivery_report",
            scopeId: "task-1",
            verdictDigest: "vd-old",
            headCommit: "b".repeat(40),
            fingerprint: "fp-old",
            referencedPlanIds: ["plan-1"],
          }),
        }),
        ctx,
      ),
    ).toBe(false);

    // 3. Same-prefix traps ("plan-1" vs "plan-10", "fp-1" vs "fp-10", "vd-1" vs "vd-10") -> false
    expect(
      isDeliveryReportCurrent(
        makeReport({
          referencedPlanIdsJson: JSON.stringify(["plan-10"]),
          metadataJson: JSON.stringify({
            schemaVersion: 1,
            reportKind: "delivery_report",
            scopeId: "task-1",
            verdictDigest: "vd-1",
            headCommit: "a".repeat(40),
            fingerprint: "fp-1",
            referencedPlanIds: ["plan-10"],
          }),
        }),
        ctx,
      ),
    ).toBe(false);
    expect(
      isDeliveryReportCurrent(
        makeReport({
          metadataJson: JSON.stringify({
            schemaVersion: 1,
            reportKind: "delivery_report",
            scopeId: "task-1",
            verdictDigest: "vd-10",
            headCommit: "a".repeat(40),
            fingerprint: "fp-10",
            referencedPlanIds: ["plan-1"],
          }),
        }),
        ctx,
      ),
    ).toBe(false);

    // 4. Missing verdict -> NEVER claims current!
    expect(isDeliveryReportCurrent(current, { ...ctx, verdict: null })).toBe(false);

    // 5. Missing comparable binding fields / milestone overview report -> false!
    expect(
      isDeliveryReportCurrent(
        makeReport({
          metadataJson: JSON.stringify({
            schemaVersion: 1,
            reportKind: "delivery_report",
            scopeId: "task-1",
            verdictDigest: null,
            headCommit: null,
            fingerprint: null,
            referencedPlanIds: ["plan-1"],
          }),
        }),
        ctx,
      ),
    ).toBe(false);
    expect(
      isDeliveryReportCurrent(
        makeReport({
          reportKind: "project_overview_roadmap",
          scopeId: "repo-1",
          metadataJson: JSON.stringify({
            schemaVersion: 1,
            reportKind: "project_overview_roadmap",
            scopeId: "repo-1",
            verdictDigest: null,
            fingerprint: null,
          }),
        }),
        ctx,
      ),
    ).toBe(false);

    // 6. External imported report claiming matching metadata -> MUST stay false!
    expect(
      isDeliveryReportCurrent(makeReport({ sourceOrigin: "external_imported" }), ctx),
    ).toBe(false);

    // 7. Out-of-order reports array -> selects genuine current native report even when older/external comes first!
    const staleNewer = makeReport({
      id: "rep-stale-first",
      createdAtMs: 5_000,
      metadataJson: JSON.stringify({
        schemaVersion: 1,
        reportKind: "delivery_report",
        scopeId: "task-1",
        verdictDigest: "vd-old",
        fingerprint: "fp-old",
        referencedPlanIds: ["plan-old"],
      }),
      referencedPlanIdsJson: JSON.stringify(["plan-old"]),
    });
    const externalFirst = makeReport({
      id: "rep-ext",
      sourceOrigin: "external_imported",
      createdAtMs: 9_000,
    });
    expect(selectPrimaryDeliveryReport([externalFirst, staleNewer, current], ctx)?.id).toBe(
      "rep-current",
    );
  });

  it("A5 negative check: DeliveryEvidencePanel does not show device_unavailable guide when runtime/experience is merely not_run or unconfigured", () => {
    const verdict: UnifiedDeliveryVerdict = {
      schemaVersion: 1,
      repoKey: "repo-1",
      taskId: "task-1",
      taskRevision: 1,
      planId: "plan-1",
      planVersion: 1,
      currentHeadCommit: "a".repeat(40),
      currentFingerprint: "fp-1",
      overallStatus: "not_run",
      dimensions: [
        {
          dimension: "human_experience",
          status: "not_run",
          summary: "Not tried yet",
          reasons: [],
          evidenceIds: [],
        },
        {
          dimension: "runtime_verification",
          status: "unconfigured",
          summary: "No browser script configured",
          reasons: [],
          evidenceIds: [],
        },
      ],
      criteria: [],
      blockingReasons: [],
      legacyRecordNeedsReverification: false,
      canAutoArchive: false,
      canWritebackDocs: false,
      canCreatePr: false,
      canAdvanceMilestone: false,
      verdictDigest: "vd-1",
    };
    render(
      <DeliveryEvidencePanel
        projectPath="/workspace/demo"
        repoKey="repo-1"
        taskId="task-1"
        verdict={verdict}
        buildId="build-1"
        buildDigest="fp-1"
      />,
    );
    expect(screen.queryByRole("button", { name: "View setup guide" })).toBeNull();
  });

  it("A4 production round-trip: CodeTaskAcceptance shows visible Return to task, detects revision drift, and blocks cross-project return", () => {
    const task = makeTask({
      id: "task-1",
      title: "Backend API",
      revision: 3,
      deviceWorktreePath: "/tmp/wt-1",
    });
    const returnToTask = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-1",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs: vi.fn(),
            returnTask: { repo: "repo-1", taskId: "task-1", revision: 2, title: "Backend API" },
            returnToTask,
            located: vi.fn(),
          }}
        >
          <CodeTaskAcceptance
            repoKey="repo-1"
            path="/tmp/wt-1"
            projectPath="/workspace/demo"
            tasks={[task]}
          />
        </DocsContext.Provider>
      </QueryClientProvider>,
    );

    // Revision drifted (returnTask rev 2 vs task rev 3) -> Historical badge + visible Return button!
    expect(screen.getByText("Historical reference")).toBeTruthy();
    expect(screen.getByText(/Task revision changed/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Return to task" }));
    expect(returnToTask).toHaveBeenCalledWith({
      repo: "repo-1",
      taskId: "task-1",
      revision: 3,
      title: "Backend API",
    });

    // Switched to another project in Code -> shows in-place cross-project blocked notice and NO Return button!
    returnToTask.mockClear();
    rerender(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-other",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs: vi.fn(),
            returnTask: { repo: "repo-1", taskId: "task-1", revision: 3, title: "Backend API" },
            returnToTask,
            located: vi.fn(),
          }}
        >
          <CodeTaskAcceptance
            repoKey="repo-other"
            path="/tmp/other-wt"
            projectPath="/workspace/other"
            tasks={[]}
          />
        </DocsContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.getByText(/belongs to another project/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Return to task" })).toBeNull();

    // 3. Completed (stage === "done") bound task MUST still show visible Return to task!
    const doneTask = makeTask({
      id: "task-done",
      title: "Completed feature",
      stage: "done",
      revision: 4,
      deviceWorktreePath: "/tmp/wt-done",
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-1",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs: vi.fn(),
            returnTask: { repo: "repo-1", taskId: "task-done", revision: 4, title: "Completed feature" },
            returnToTask,
            located: vi.fn(),
          }}
        >
          <CodeTaskAcceptance
            repoKey="repo-1"
            path="/tmp/wt-done"
            projectPath="/workspace/demo"
            tasks={[doneTask]}
          />
        </DocsContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.getByText(/Original task: Completed feature · v4/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Return to task" }));
    expect(returnToTask).toHaveBeenCalledWith({
      repo: "repo-1",
      taskId: "task-done",
      revision: 4,
      title: "Completed feature",
    });

    // 4. Multi-task worktree: bound returnTask #2 returns task #2 (never task #1); unbound does NOT auto-pick task #1!
    returnToTask.mockClear();
    const sharedTask1 = makeTask({
      id: "task-shared-1",
      title: "Shared Task One",
      revision: 1,
      deviceWorktreePath: "/tmp/wt-shared",
    });
    const sharedTask2 = makeTask({
      id: "task-shared-2",
      title: "Shared Task Two",
      revision: 2,
      deviceWorktreePath: "/tmp/wt-shared",
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-1",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs: vi.fn(),
            returnTask: { repo: "repo-1", taskId: "task-shared-2", revision: 2, title: "Shared Task Two" },
            returnToTask,
            located: vi.fn(),
          }}
        >
          <CodeTaskAcceptance
            repoKey="repo-1"
            path="/tmp/wt-shared"
            projectPath="/workspace/demo"
            tasks={[sharedTask1, sharedTask2]}
          />
        </DocsContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.getByText(/Original task: Shared Task Two · v2/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Return to task" }));
    expect(returnToTask).toHaveBeenCalledWith({
      repo: "repo-1",
      taskId: "task-shared-2",
      revision: 2,
      title: "Shared Task Two",
    });

    // Unbound multi-task worktree must NOT silently guess task #1
    rerender(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-1",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs: vi.fn(),
            returnTask: undefined,
            returnToTask,
            located: vi.fn(),
          }}
        >
          <CodeTaskAcceptance
            repoKey="repo-1"
            path="/tmp/wt-shared"
            projectPath="/workspace/demo"
            tasks={[sharedTask1, sharedTask2]}
          />
        </DocsContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("button", { name: "Return to task" })).toBeNull();

    // 5. Missing/deleted bound origin task -> shows missingTarget notice and NO Return button!
    rerender(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-1",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs: vi.fn(),
            returnTask: { repo: "repo-1", taskId: "task-deleted", revision: 1, title: "Deleted task" },
            returnToTask,
            located: vi.fn(),
          }}
        >
          <CodeTaskAcceptance
            repoKey="repo-1"
            path="/tmp/wt-shared"
            projectPath="/workspace/demo"
            tasks={[sharedTask1]}
          />
        </DocsContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.getByText(/Original target is no longer available/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Return to task" })).toBeNull();
  });

  it("A5 production wiring: LeadExecution connects interrupted write recovery, test settings/report tabs, doc conflict compare (not worktree diff), and LeadDiscussion baseline/engine recovery", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const docSource: TaskSource = {
      repo: "repo-1",
      folder: "docs-folder",
      path: "specs/api.md",
      version: "v1",
      task: "task-2",
      revision: 1,
    };
    mocks.links.mockResolvedValue({ folders: [], sources: [docSource] });

    const openTask = vi.fn();
    const openChanges = vi.fn();
    const openTestSettings = vi.fn();
    const openModelSettings = vi.fn();
    const openProjectSelector = vi.fn();
    const redetectTools = vi.fn();
    const openDocs = vi.fn();

    const task2 = makeTask({
      id: "task-2",
      title: "UI panel",
      revision: 2,
      deviceWorktreePath: "/tmp/wt-2",
    });

    // 1. Interrupted write run -> shared PipelineRecoveryReview + Replan (openReplan: true), ZERO blind retry!
    const interruptedProject: Project = {
      root: "/workspace/demo",
      repo: "repo-1",
      level: "L3",
      pipeline: makePipeline({
        leadRequests: [
          {
            topic: "topic-int",
            proposal: "prop-int",
            revision: 1,
            taskId: "task-2",
            taskRevision: 2,
            state: "queued",
            plan: "plan-2",
            version: 1,
          },
        ],
      }),
      tasks: new Map([[task2.id, task2]]),
      approvals: new Set(),
      current: () => true,
      refresh: vi.fn(),
      open: openTask,
      retry: vi.fn(),
      changes: openChanges,
      openModelSettings,
      openTestSettings,
      openProjectSelector,
      redetectTools,
      errors: {},
    };

    const { rerender, unmount } = render(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-1",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs,
            located: vi.fn(),
          }}
        >
          <LeadExecution.Provider value={interruptedProject}>
            <TopicExecution topic="topic-int" visible />
          </LeadExecution.Provider>
        </DocsContext.Provider>
      </QueryClientProvider>,
    );

    expect(screen.getByRole("button", { name: /Review interrupted run/i })).toBeTruthy();
    expect(screen.getByText(/Blind automatic retry is disabled/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry startup" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Replan task" }));
    expect(openTask).toHaveBeenCalledWith(task2, { openReplan: true });

    // 2. Document revision conflict -> Compare diff opens REAL linked Docs source (NOT worktree diff!)
    openTask.mockClear();
    openChanges.mockClear();
    const conflictProject: Project = {
      ...interruptedProject,
      pipeline: makePipeline({
        runs: [],
        leadRequests: [
          {
            topic: "topic-conflict",
            proposal: "prop-conflict",
            revision: 1,
            taskId: "task-2",
            taskRevision: 2,
            state: "blocked",
            plan: null,
            version: null,
          },
        ],
      }),
      errors: { "repo-1:task-2": "document revision changed" },
    };

    rerender(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-1",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs,
            located: vi.fn(),
          }}
        >
          <LeadExecution.Provider value={conflictProject}>
            <TopicExecution topic="topic-conflict" visible />
          </LeadExecution.Provider>
        </DocsContext.Provider>
      </QueryClientProvider>,
    );

    const compareBtn = await screen.findByRole("button", { name: "Open linked source doc" });
    expect(
      screen.getByText(/Linked source: specs\/api\.md \(v1\) · recorded at task v1, current task v2/),
    ).toBeTruthy();
    fireEvent.click(compareBtn);
    expect(openDocs).toHaveBeenCalledWith(docSource, {
      repo: "repo-1",
      taskId: "task-2",
      revision: 2,
      title: "UI panel",
    });
    expect(openChanges).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Update plan" }));
    expect(openTask).toHaveBeenCalledWith(task2, { openReplan: true });

    // 3. Tests unconfigured -> Open test settings + Inspect report (opens verification tab!)
    openTask.mockClear();
    const noTestsProject: Project = {
      ...interruptedProject,
      pipeline: makePipeline({
        runs: [],
        testCommand: null,
        leadRequests: [
          {
            topic: "topic-notest",
            proposal: "prop-notest",
            revision: 1,
            taskId: "task-2",
            taskRevision: 2,
            state: "queued",
            plan: "plan-2",
            version: 1,
          },
        ],
      }),
    };

    rerender(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-1",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs,
            located: vi.fn(),
          }}
        >
          <LeadExecution.Provider value={noTestsProject}>
            <TopicExecution topic="topic-notest" visible />
          </LeadExecution.Provider>
        </DocsContext.Provider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open test settings" }));
    expect(openTestSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Inspect report" }));
    expect(openTask).toHaveBeenCalledWith(task2, { tab: "verification" });
    unmount();

    // 4. LeadDiscussion dirty baseline + unavailable engine -> real Git status, project/baseline selector, read-only focus, and connection/redetect actions!
    mocks.computeWorkspaceDiffFingerprint.mockResolvedValue({
      headCommit: "a".repeat(40),
      fingerprint: "fp-dirty",
      dirtyFiles: ["src/dirty.ts"],
      issue: null,
    });
    const store = await loadDiscussion("repo-1", "/workspace/demo");
    render(
      <QueryClientProvider client={queryClient}>
        <LeadExecution.Provider value={interruptedProject}>
          <LeadDiscussion
            store={store}
            name="Lead"
            repoKey="repo-1"
            engines={[]}
            lead={undefined}
            blocked={false}
            visible
            open
            pipeline={interruptedProject.pipeline}
            loading={false}
            unavailable={false}
            otherTurns={[]}
            git
            root="/workspace/demo"
            inputId="lead-a5-input"
            onCopy={vi.fn()}
          />
        </LeadExecution.Provider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Check connections" }));
    expect(openModelSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry detection" }));
    expect(redetectTools).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Choose project / baseline" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Inspect Git status" }));
    expect(openChanges).toHaveBeenCalledWith("/workspace/demo");
    fireEvent.click(screen.getByRole("button", { name: "Choose project / baseline" }));
    expect(openProjectSelector).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Continue read-only discussion (no writes)" }));
    expect(document.activeElement).toBe(screen.getByLabelText(en["lead.message"]));
  });

  it("P5 R3-1: evidence-lost alert opens exact non-first milestone (including already-open planner), scrolls into view, guards unsaved draft, rejects missing ID, and wires ProjectPipelineActivity without writes", async () => {
    const scrollSpy = vi.fn();
    const originalScrollDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollIntoView",
    );
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollSpy,
    });

    try {
      const ms1 = makeMilestone({
        milestone: { ...makeMilestone().milestone, id: "ms-v11", versionLabel: "V1.1", title: "First build" },
        summary: { ...makeMilestone().summary, milestoneId: "ms-v11", versionLabel: "V1.1", title: "First build" },
      });
      const ms2 = makeMilestone({
        milestone: { ...makeMilestone().milestone, id: "ms-v12", versionLabel: "V1.2", title: "Second build" },
        summary: { ...makeMilestone().summary, milestoneId: "ms-v12", versionLabel: "V1.2", title: "Second build" },
      });

      const followUpSnap: NonNullable<ProjectPipeline["followUp"]> = {
        consumer: {
          repoKey: "repo-1",
          mode: "advisory_only",
          paused: false,
          pausedReason: null,
          pausedAtMs: null,
          modelAssessmentEnabled: false,
          approvedEngine: null,
          approvedModel: null,
          lastCursorSeq: 12,
          lastProcessedAtMs: 1_700_000_000_000,
          leaseOwner: null,
          leaseUntilMs: null,
          updatedAtMs: 1_700_000_000_000,
        },
        pendingOutboxCount: 0,
        topicSummaries: [],
        activeAlerts: [
          {
            assessmentId: "live-evidence-invalidated-ms-v12-r1",
            milestoneId: "ms-v12",
            topic: null,
            triggerKind: "milestone_integration_failed",
            severity: "critical",
            conclusion: "V1.2 evidence lost",
            decisionNeeded: "Re-verify V1.2",
            nextStep: "Inspect V1.2",
            alertKind: "live_evidence_invalidated",
            acknowledgeable: false,
            versionLabel: "V1.2",
            evidenceReasonCode: "artifact_missing_on_disk",
            updatedAtMs: 1_700_000_002_000,
          },
          {
            assessmentId: "live-evidence-invalidated-ms-missing-r1",
            milestoneId: "ms-missing-old",
            topic: null,
            triggerKind: "milestone_integration_failed",
            severity: "critical",
            conclusion: "Old missing milestone evidence lost",
            decisionNeeded: "Re-verify missing",
            nextStep: "Inspect missing",
            alertKind: "live_evidence_invalidated",
            acknowledgeable: false,
            versionLabel: "V0.9",
            evidenceReasonCode: "artifact_missing_on_disk",
            updatedAtMs: 1_700_000_001_000,
          },
        ],
        topicDispatches: [],
        resolvedDispatchReasons: {},
        recentAssessments: [],
        costLedgers: [],
        metrics: {
          eventsConsumed: 2,
          routineProgrammatic: 0,
          importantProcessed: 2,
          reworkSkipped: 0,
          modelAttempts: 0,
          wouldSendModelAttempts: 0,
          modelCalls: 0,
          realDispatches: 0,
          actionsApplied: 0,
          actionsBlocked: 0,
          staleDiscarded: 0,
          preemptedByForeground: 0,
        },
      };

      const pipelineData = makePipeline({
        milestones: [ms1, ms2],
        followUp: followUpSnap,
      });

      const store = await loadDiscussion("repo-1", "/workspace/demo");
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <QueryClientProvider client={queryClient}>
          <LeadDiscussion
            store={store}
            name="Lead"
            repoKey="repo-1"
            engines={["codex"]}
            lead={LEAD_RUNTIME}
            blocked={false}
            visible
            open
            pipeline={pipelineData}
            loading={false}
            unavailable={false}
            otherTurns={[]}
            git
            root="/workspace/demo"
            inputId="lead-ms-nav-input"
            onCopy={vi.fn()}
          />
        </QueryClientProvider>,
      );

      // 1. Missing/historical milestone alert MUST NOT open milestones[0] (V1.1); shows missing-target notice!
      const inspectBtns = screen.getAllByRole("button", { name: "Inspect evidence & re-verify" });
      expect(inspectBtns).toHaveLength(2);
      fireEvent.click(inspectBtns[1]); // V0.9 (ms-missing-old)
      expect(
        screen.getByText(/Target milestone is historical or no longer available in this project/i),
      ).toBeTruthy();
      expect(screen.queryByRole("region", { name: en["milestone.title"] })).toBeNull();

      // 2. Clicking V1.2 (non-first milestone) opens MilestonePlanner directly on ms-v12 and scrolls into view!
      fireEvent.click(inspectBtns[0]);
      const planner = screen.getByRole("region", { name: en["milestone.title"] });
      expect(planner.getAttribute("data-milestone-id")).toBe("ms-v12");
      expect(scrollSpy).toHaveBeenCalled();

      // 3. Switch planner to V1.1 while already open, then click V1.2 alert again -> switches cleanly to ms-v12!
      fireEvent.click(
        within(planner).getByRole("button", { name: "V1.1 Awaiting experience", pressed: false }),
      );
      expect(planner.getAttribute("data-milestone-id")).toBe("ms-v11");
      scrollSpy.mockClear();
      fireEvent.click(inspectBtns[0]);
      expect(planner.getAttribute("data-milestone-id")).toBe("ms-v12");
      expect(scrollSpy).toHaveBeenCalled();

      // 4. Open unsaved new draft form and type custom title -> clicking V1.2 alert MUST NOT silently clear form!
      fireEvent.click(within(planner).getByRole("button", { name: en["milestone.newVersion"] }));
      const titleInput = within(planner).getByLabelText<HTMLInputElement>(en["milestone.field.title"]);
      fireEvent.change(titleInput, { target: { value: "Unsaved V1.3 draft title" } });
      fireEvent.click(inspectBtns[0]);
      expect(titleInput.value).toBe("Unsaved V1.3 draft title");
      expect(within(planner).getByText(/unsaved milestone draft/i)).toBeTruthy();

      // Keeping editing preserves form; explicitly discarding switches to V1.2
      fireEvent.click(within(planner).getByRole("button", { name: "Keep editing" }));
      expect(titleInput.value).toBe("Unsaved V1.3 draft title");
      fireEvent.click(inspectBtns[0]);
      fireEvent.click(within(planner).getByRole("button", { name: "Discard draft & open V1.2" }));
      expect(planner.getAttribute("data-milestone-id")).toBe("ms-v12");

      // 5. ProjectPipelineActivity wires onOpenMilestone with exact milestoneId!
      const onOpenMilestone = vi.fn();
      render(
        <ProjectPipelineActivity
          pipeline={makePipelineQuery(pipelineData)}
          tasks={[]}
          onOpenTask={vi.fn()}
          onOpenMilestone={onOpenMilestone}
        />,
      );
      const activitySection = screen.getByRole("region", { name: "Recent project activity" });
      const activityInspectBtns = within(activitySection).getAllByRole("button", {
        name: "Inspect evidence & re-verify",
      });
      fireEvent.click(activityInspectBtns[0]);
      expect(onOpenMilestone).toHaveBeenCalledWith("ms-v12");
    } finally {
      if (originalScrollDescriptor) {
        Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollDescriptor);
      } else {
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
    }
  });

  it("P5 R3-2: LeadDiscussion restores scroll, selection, and focus across open false->true unmount/remount and preserves old topic selection on topic switch without stealing focus", async () => {
    const store = await loadDiscussion("repo-1", "/workspace/demo");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const baseProps = {
      store,
      name: "Lead",
      repoKey: "repo-1",
      engines: ["codex"] as ("codex" | "claude_code")[],
      lead: LEAD_RUNTIME,
      blocked: false,
      visible: true,
      open: true,
      pipeline: makePipeline(),
      loading: false,
      unavailable: false,
      otherTurns: [],
      git: true,
      root: "/workspace/demo",
      inputId: "lead-open-restore-input",
      onCopy: vi.fn(),
    };

    const { rerender, container } = render(
      <QueryClientProvider client={queryClient}>
        <button type="button" aria-label="outside-open-btn">Outside</button>
        <LeadDiscussion {...baseProps} />
      </QueryClientProvider>,
    );

    const composer = screen.getByLabelText<HTMLTextAreaElement>(en["lead.message"]);
    composer.focus();
    fireEvent.change(composer, { target: { value: "Alpha draft text for open transition" } });
    composer.setSelectionRange(6, 16);
    fireEvent.select(composer);

    const logEl = container.querySelector<HTMLDivElement>(".lead-log");
    expect(logEl).toBeTruthy();
    if (logEl) {
      Object.defineProperty(logEl, "scrollHeight", { value: 1400, configurable: true });
      Object.defineProperty(logEl, "clientHeight", { value: 400, configurable: true });
      logEl.scrollTop = 275;
      fireEvent.scroll(logEl);
    }

    // 1. Switch to task/board view (open: true -> false unmounts DOM completely!)
    rerender(
      <QueryClientProvider client={queryClient}>
        <button type="button" aria-label="outside-open-btn">Outside</button>
        <LeadDiscussion {...baseProps} open={false} />
      </QueryClientProvider>,
    );
    expect(screen.queryByLabelText(en["lead.message"])).toBeNull();

    // 2. Return to Lead discussion (open: false -> true remounts fresh DOM!)
    rerender(
      <QueryClientProvider client={queryClient}>
        <button type="button" aria-label="outside-open-btn">Outside</button>
        <LeadDiscussion {...baseProps} open={true} />
      </QueryClientProvider>,
    );

    const remountedComposer = screen.getByLabelText<HTMLTextAreaElement>(en["lead.message"]);
    const remountedLog = container.querySelector<HTMLDivElement>(".lead-log");
    expect(remountedComposer.value).toBe("Alpha draft text for open transition");
    expect(remountedComposer.selectionStart).toBe(6);
    expect(remountedComposer.selectionEnd).toBe(16);
    expect(document.activeElement).toBe(remountedComposer);
    expect(remountedLog?.scrollTop).toBe(275);

    // 3. Topic switch ("all" -> "new" -> "all"): old topic selection (6, 16) MUST NOT be overwritten by "new"'s shorter draft!
    const picker = screen.getByLabelText<HTMLSelectElement>(en["lead.target"]);
    fireEvent.change(picker, { target: { value: "new" } });
    const newTopicComposer = screen.getByLabelText<HTMLTextAreaElement>(en["lead.message"]);
    fireEvent.change(newTopicComposer, { target: { value: "Short" } });
    newTopicComposer.setSelectionRange(1, 3);
    fireEvent.select(newTopicComposer);

    fireEvent.change(picker, { target: { value: "all" } });
    const returnedAllComposer = screen.getByLabelText<HTMLTextAreaElement>(en["lead.message"]);
    expect(returnedAllComposer.value).toBe("Alpha draft text for open transition");
    expect(returnedAllComposer.selectionStart).toBe(6);
    expect(returnedAllComposer.selectionEnd).toBe(16);

    // 4. Background update while focus is outside MUST NOT steal focus!
    const outsideBtn = screen.getByLabelText("outside-open-btn");
    outsideBtn.focus();
    expect(document.activeElement).toBe(outsideBtn);
    rerender(
      <QueryClientProvider client={queryClient}>
        <button type="button" aria-label="outside-open-btn">Outside</button>
        <LeadDiscussion
          {...baseProps}
          open={true}
          pipeline={makePipeline({
            events: [
              ...makePipeline().events,
              { sequence: 9, planId: "plan-1", planVersion: 1, runId: "run-1", kind: "completed", atMs: 1_700_000_010_000 },
            ],
          })}
        />
      </QueryClientProvider>,
    );
    expect(document.activeElement).toBe(outsideBtn);
  });

  it("P5 R3-3: MissionPipeline hides Re-check worktree & evidence when no submission exists, and shows accurate linked source & conflict details on revision conflict", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const docSource: TaskSource = {
      repo: "repo-1",
      folder: "docs-folder",
      path: "specs/checkout.md",
      version: "v3",
      task: "task-no-sub",
      revision: 1,
    };
    mocks.links.mockResolvedValue({ folders: [], sources: [docSource] });

    const task = makeTask({
      id: "task-no-sub",
      title: "Checkout flow",
      revision: 2,
      deviceWorktreePath: "/tmp/wt-checkout",
    });
    const noSubPipeline = makePipeline({ plans: [], runs: [], events: [] });
    const openDocs = vi.fn();
    const openTestSettings = vi.fn();

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-1",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs,
            located: vi.fn(),
          }}
        >
          <MissionPipeline
            pipeline={makePipelineQuery(noSubPipeline)}
            projectPath="/workspace/demo"
            repoKey="repo-1"
            taskId="task-no-sub"
            task={task}
            planningError="project tests unconfigured"
            onOpenTestSettings={openTestSettings}
          />
        </DocsContext.Provider>
      </QueryClientProvider>,
    );

    // Without an active submission, MissionPipeline MUST NOT render a no-op reverify/refetch button!
    expect(screen.getByRole("button", { name: "Open test settings" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Re-check worktree & evidence" })).toBeNull();

    // With revision conflict + linked source doc, renders exact source/revision fact and accurate "Open linked source doc" label!
    rerender(
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: "repo-1",
            canTask: true,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs,
            located: vi.fn(),
          }}
        >
          <MissionPipeline
            pipeline={makePipelineQuery(noSubPipeline)}
            projectPath="/workspace/demo"
            repoKey="repo-1"
            taskId="task-no-sub"
            task={task}
            planningError="document revision changed"
          />
        </DocsContext.Provider>
      </QueryClientProvider>,
    );

    const openDocBtn = await screen.findByRole("button", { name: "Open linked source doc" });
    expect(
      screen.getByText(/Linked source: specs\/checkout\.md \(v3\) · recorded at task v1, current task v2/),
    ).toBeTruthy();
    fireEvent.click(openDocBtn);
    expect(openDocs).toHaveBeenCalledWith(docSource, {
      repo: "repo-1",
      taskId: "task-no-sub",
      revision: 2,
      title: "Checkout flow",
    });
  });

  it("P5 R4: ProjectPipelineActivity attentionTasks uses latest attempt per step and latest plan version (out-of-order safe), hiding superseded/retried failures while keeping real unrecovered interruptions and independent alerts", () => {
    const tRetriedQueued = makeTask({ id: "task-retried-queued", title: "Retried Review Task" });
    const tRetriedDone = makeTask({ id: "task-retried-done", title: "Retried Passed Task" });
    const tSuperseded = makeTask({ id: "task-superseded", title: "Superseded Plan Task" });
    const tRealInterrupted = makeTask({ id: "task-real-int", title: "Unrecovered Interrupted Task" });
    const tRealFailed = makeTask({ id: "task-real-fail", title: "Independent Failed Task" });

    const pipelineData = makePipeline({
      plans: [
        // Out-of-order: older v1 appears before newer v2 for task-superseded
        { planId: "plan-sup", planVersion: 1, repoKey: "repo-1", taskId: tSuperseded.id, worktreePath: "/tmp/wt-sup", paused: false },
        { planId: "plan-sup", planVersion: 2, repoKey: "repo-1", taskId: tSuperseded.id, worktreePath: "/tmp/wt-sup", paused: false },
        { planId: "plan-rq", planVersion: 1, repoKey: "repo-1", taskId: tRetriedQueued.id, worktreePath: "/tmp/wt-rq", paused: false },
        { planId: "plan-rd", planVersion: 1, repoKey: "repo-1", taskId: tRetriedDone.id, worktreePath: "/tmp/wt-rd", paused: false },
        { planId: "plan-int", planVersion: 1, repoKey: "repo-1", taskId: tRealInterrupted.id, worktreePath: "/tmp/wt-int", paused: false },
        { planId: "plan-fail", planVersion: 1, repoKey: "repo-1", taskId: tRealFailed.id, worktreePath: "/tmp/wt-fail", paused: false },
      ],
      runs: [
        // Out-of-order attempts: attempt 2 (queued) precedes stale attempt 1 (failed) on same step
        {
          id: "run-rq-2",
          planId: "plan-rq",
          planVersion: 1,
          stepId: "review-1",
          engine: "codex",
          writes: false,
          attempt: 2,
          state: "queued",
          decisionId: null,
          cancelRequested: false,
          model: "gpt-5.4",
          updatedAtMs: 2_000,
          recoveredAtMs: null,
          resultJson: null,
        },
        {
          id: "run-rq-1",
          planId: "plan-rq",
          planVersion: 1,
          stepId: "review-1",
          engine: "codex",
          writes: false,
          attempt: 1,
          state: "failed",
          decisionId: null,
          cancelRequested: false,
          model: "gpt-5.4",
          updatedAtMs: 1_000,
          recoveredAtMs: null,
          resultJson: null,
        },
        // Attempt 1 failed, attempt 2 completed
        {
          id: "run-rd-1",
          planId: "plan-rd",
          planVersion: 1,
          stepId: "impl-1",
          engine: "claude_code",
          writes: true,
          attempt: 1,
          state: "failed",
          decisionId: null,
          cancelRequested: false,
          model: "sonnet",
          updatedAtMs: 1_100,
          recoveredAtMs: null,
          resultJson: null,
        },
        {
          id: "run-rd-2",
          planId: "plan-rd",
          planVersion: 1,
          stepId: "impl-1",
          engine: "claude_code",
          writes: true,
          attempt: 2,
          state: "completed",
          decisionId: null,
          cancelRequested: false,
          model: "sonnet",
          updatedAtMs: 2_100,
          recoveredAtMs: null,
          resultJson: null,
        },
        // Superseded plan v1 failed vs active plan v2 completed
        {
          id: "run-sup-v1",
          planId: "plan-sup",
          planVersion: 1,
          stepId: "impl-1",
          engine: "codex",
          writes: true,
          attempt: 1,
          state: "failed",
          decisionId: null,
          cancelRequested: false,
          model: "gpt-5.4",
          updatedAtMs: 1_200,
          recoveredAtMs: null,
          resultJson: null,
        },
        {
          id: "run-sup-v2",
          planId: "plan-sup",
          planVersion: 2,
          stepId: "impl-1",
          engine: "codex",
          writes: true,
          attempt: 1,
          state: "completed",
          decisionId: null,
          cancelRequested: false,
          model: "gpt-5.4",
          updatedAtMs: 2_200,
          recoveredAtMs: null,
          resultJson: null,
        },
        // Real unrecovered interruption on latest attempt
        {
          id: "run-int-2",
          planId: "plan-int",
          planVersion: 1,
          stepId: "impl-1",
          engine: "codex",
          writes: true,
          attempt: 2,
          state: "interrupted",
          decisionId: null,
          cancelRequested: false,
          model: "gpt-5.4",
          updatedAtMs: 2_300,
          recoveredAtMs: null,
          resultJson: null,
        },
        // Real independent failure on latest attempt
        {
          id: "run-fail-1",
          planId: "plan-fail",
          planVersion: 1,
          stepId: "impl-1",
          engine: "claude_code",
          writes: true,
          attempt: 1,
          state: "failed",
          decisionId: null,
          cancelRequested: false,
          model: "sonnet",
          updatedAtMs: 2_400,
          recoveredAtMs: null,
          resultJson: null,
        },
      ],
      events: [],
      milestones: [],
      followUp: {
        consumer: {
          repoKey: "repo-1",
          mode: "advisory_only",
          paused: false,
          pausedReason: null,
          pausedAtMs: null,
          modelAssessmentEnabled: false,
          approvedEngine: null,
          approvedModel: null,
          lastCursorSeq: 5,
          lastProcessedAtMs: 2_500,
          leaseOwner: null,
          leaseUntilMs: null,
          updatedAtMs: 2_500,
        },
        pendingOutboxCount: 0,
        topicSummaries: [],
        activeAlerts: [
          {
            assessmentId: "asm-indep-alert",
            milestoneId: null,
            topic: "topic-1",
            triggerKind: "product_feedback",
            severity: "attention",
            conclusion: "Independent user feedback still awaiting review.",
            decisionNeeded: "Confirm feedback handling.",
            nextStep: "Inspect feedback.",
            updatedAtMs: 2_500,
          },
        ],
        topicDispatches: [],
        resolvedDispatchReasons: {},
        recentAssessments: [],
        costLedgers: [],
        metrics: {
          eventsConsumed: 1,
          routineProgrammatic: 0,
          importantProcessed: 1,
          reworkSkipped: 0,
          modelAttempts: 0,
          wouldSendModelAttempts: 0,
          modelCalls: 0,
          realDispatches: 1,
          actionsApplied: 0,
          actionsBlocked: 0,
          staleDiscarded: 0,
          preemptedByForeground: 0,
        },
      },
    });

    const { container } = render(
      <ProjectPipelineActivity
        pipeline={makePipelineQuery(pipelineData)}
        tasks={[tRetriedQueued, tRetriedDone, tSuperseded, tRealInterrupted, tRealFailed]}
        onOpenTask={vi.fn()}
      />,
    );

    const taskRisks = Array.from(
      container.querySelectorAll('[data-priority="task-risk"]'),
    ).map(el => el.textContent ?? "");

    // Retried (queued/completed) and superseded-plan failures MUST NOT appear as task risks!
    expect(taskRisks.some(text => text.includes("Retried Review Task"))).toBe(false);
    expect(taskRisks.some(text => text.includes("Retried Passed Task"))).toBe(false);
    expect(taskRisks.some(text => text.includes("Superseded Plan Task"))).toBe(false);

    // Genuine unrecovered interruption, genuine independent failure, and independent alert MUST remain visible!
    expect(taskRisks.some(text => text.includes("Unrecovered Interrupted Task"))).toBe(true);
    expect(taskRisks.some(text => text.includes("Independent Failed Task"))).toBe(true);
    expect(screen.getByText("Independent user feedback still awaiting review.")).toBeTruthy();
  });
});
