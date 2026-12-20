import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "../../i18n/messages/en";
import { zhCN } from "../../i18n/messages/zh-CN";
import {
  formatDurationCompact,
  formatLedgerTokens,
  isLedgerBudgetExhausted,
  permissionResultMessageKey,
  triggerKindMessageKey,
  type LeadFollowUpSnapshot,
} from "../../platform/lead-follow-up";
import { LeadFollowUpPanel } from "./LeadFollowUpPanel";

const mocks = vi.hoisted(() => ({
  setAgentLeadFollowUpControl: vi.fn(),
  authorizeRequirementExtraBudget: vi.fn(),
  acknowledgeLeadFollowUpAlert: vi.fn(),
}));

vi.mock("../../platform/lead-follow-up", async importOriginal => {
  const actual = await importOriginal<typeof import("../../platform/lead-follow-up")>();
  return {
    ...actual,
    setAgentLeadFollowUpControl: mocks.setAgentLeadFollowUpControl,
    authorizeRequirementExtraBudget: mocks.authorizeRequirementExtraBudget,
    acknowledgeLeadFollowUpAlert: mocks.acknowledgeLeadFollowUpAlert,
  };
});

function makeSnapshot(overrides?: Partial<LeadFollowUpSnapshot>): LeadFollowUpSnapshot {
  const base: LeadFollowUpSnapshot = {
    consumer: {
      repoKey: "repo-1",
      mode: "authorized_auto",
      paused: false,
      pausedReason: null,
      pausedAtMs: null,
      modelAssessmentEnabled: false,
      approvedEngine: null,
      approvedModel: null,
      lastCursorSeq: 42,
      lastProcessedAtMs: 1_700_000_000_000,
      leaseOwner: "lead-consumer-1",
      leaseUntilMs: null,
      updatedAtMs: 1_700_000_000_000,
    },
    pendingOutboxCount: 0,
    topicSummaries: [
      {
        key: "ms-v11::topic-1",
        milestoneId: "ms-v11",
        topic: "topic-1",
        rootRequirementId: "req-topic-1",
        latestAssessmentId: "asm-1",
        triggerKind: "rework_exhausted",
        severity: "critical",
        conclusion: "Automatic rework budget is exhausted; manual decision required.",
        completedSummary: "V1.1 (1/2)",
        pendingVerification: "1 step failed or blocked",
        blockers: ["Automatic rework budget exhausted."],
        decisionNeeded: "Authorize additional rework budget or revise the plan.",
        nextStep: "Inspect failing test evidence before authorizing extra budget.",
        permissionResult: "blocked::requires_human_authorization",
        usedModel: false,
        updatedAtMs: 1_700_000_000_000,
      },
    ],
    activeAlerts: [
      {
        assessmentId: "asm-1",
        milestoneId: "ms-v11",
        topic: "topic-1",
        triggerKind: "rework_exhausted",
        severity: "critical",
        conclusion: "Automatic rework budget is exhausted; manual decision required.",
        decisionNeeded: "Authorize additional rework budget or revise the plan.",
        nextStep: "Inspect failing test evidence before authorizing extra budget.",
        updatedAtMs: 1_700_000_000_000,
      },
    ],
    topicDispatches: [
      {
        dispatchKey: "disp-delivery-1",
        repoKey: "repo-1",
        assessmentId: "asm-delivery-1",
        eventSequence: 30,
        milestoneId: "ms-v11",
        topic: "topic-1",
        rootRequirementId: "req-topic-1",
        triggerKind: "milestone_integration_passed",
        dispatchKind: "topic_summary",
        severity: "attention",
        conclusion: "V1.1 deliverable passed integration and is ready for experience.",
        completedSummary: "V1.1 (2/2)",
        pendingVerification: "Awaiting human experience",
        blockersJson: "[]",
        decisionNeeded: "Try the integrated deliverable and record experience verdict.",
        nextStep: "Open the candidate build and verify acceptance criteria.",
        evidenceDigest: "sha256:delivery-v11",
        actionApplied: false,
        acknowledged: false,
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_000_000,
      },
    ],
    recentAssessments: [],
    costLedgers: [
      {
        repoKey: "repo-1",
        rootRequirementId: "req-topic-1",
        topic: "topic-1",
        milestoneId: "ms-v11",
        assessmentCount: 3,
        modelAssessmentCount: 1,
        reworkCount: 6,
        startCount: 10,
        runCount: 8,
        totalDurationMs: 125_000,
        totalTokens: 0,
        knownTokenRuns: 0,
        unknownTokenRuns: 8,
        tokenSource: "unknown",
        maxReworkLimit: 6,
        maxStartLimit: 24,
        maxAssessmentLimit: 12,
        extraBudgetAuthorized: 0,
        budgetRevision: 0,
        updatedAtMs: 1_700_000_000_000,
      },
    ],
    metrics: {
      eventsConsumed: 1002,
      routineProgrammatic: 1000,
      importantProcessed: 2,
      reworkSkipped: 1,
      modelAttempts: 0,
      wouldSendModelAttempts: 0,
      modelCalls: 0,
      realDispatches: 1,
      actionsApplied: 0,
      actionsBlocked: 1,
      staleDiscarded: 0,
      preemptedByForeground: 0,
    },
  };
  return { ...base, ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("LeadFollowUpPanel", () => {
  it("renders aggregated conclusion, localized labels, starts/assessments/exhausted ledger, delivery dispatch, and never steals focus", () => {
    const snap = makeSnapshot();
    render(
      <div>
        <textarea aria-label="composer" defaultValue="Drafting reply..." />
        <LeadFollowUpPanel
          projectPath="/workspace/demo"
          repoKey="repo-1"
          activeTopicId="topic-1"
          followUp={snap}
        />
      </div>,
    );

    const composer = screen.getByLabelText("composer");
    composer.focus();
    expect(document.activeElement).toBe(composer);

    expect(screen.getAllByText(/Automatic rework budget is exhausted/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/V1\.1 deliverable passed integration/i)).toBeTruthy();
    expect(screen.getByText(/V1\.1 \(1\/2\)/)).toBeTruthy();
    expect(screen.getByText(/Unknown \(not reported\)/i)).toBeTruthy();
    expect(screen.getByText(/Rework: 6\/6/)).toBeTruthy();
    expect(screen.getByText(/Starts: 10\/24/)).toBeTruthy();
    expect(screen.getByText(/Model assessments: 1\/12/)).toBeTruthy();
    expect(screen.getByText("Budget exhausted")).toBeTruthy();
    expect(screen.getByText(/2m 5s/)).toBeTruthy();

    // Localized trigger & permission labels must appear; raw backend enums must NOT leak.
    expect(screen.getAllByText(/Rework limit reached/).length).toBeGreaterThan(0);
    expect(screen.getByText("Requires explicit human authorization")).toBeTruthy();
    expect(screen.getByText("Deliverable ready to experience")).toBeTruthy();
    expect(screen.queryByText(/rework_exhausted/)).toBeNull();
    expect(screen.queryByText(/blocked::requires_human_authorization/)).toBeNull();

    // Critical alert banner uses polite status role and must NOT steal focus from composer!
    expect(screen.getByRole("status", { name: /Lead follow-up alerts/i })).toBeTruthy();
    expect(document.activeElement).toBe(composer);
  });

  it("strictly isolates summaries, alerts, dispatches, and ledgers by repoKey and activeTopicId without cross-topic fallback", () => {
    const base = makeSnapshot();
    const multiTopicSnapshot = makeSnapshot({
      topicSummaries: [
        ...base.topicSummaries,
        {
          ...base.topicSummaries[0],
          key: "ms-v2::topic-2",
          milestoneId: "ms-v2",
          topic: "topic-2",
          rootRequirementId: "req-topic-2",
          latestAssessmentId: "asm-2",
          triggerKind: "product_feedback",
          severity: "attention",
          conclusion: "Topic 2 feedback recorded for V2.",
          permissionResult: "advisory_only_recorded",
        },
      ],
      activeAlerts: [
        ...base.activeAlerts,
        {
          assessmentId: "asm-2",
          milestoneId: "ms-v2",
          topic: "topic-2",
          triggerKind: "product_feedback",
          severity: "attention",
          conclusion: "Topic 2 alert should stay isolated.",
          decisionNeeded: null,
          nextStep: "Review topic 2 feedback.",
          updatedAtMs: 1_700_000_000_000,
        },
      ],
      costLedgers: [
        ...base.costLedgers,
        {
          ...base.costLedgers[0],
          rootRequirementId: "req-topic-2",
          topic: "topic-2",
          milestoneId: "ms-v2",
          reworkCount: 2,
          startCount: 4,
          modelAssessmentCount: 0,
        },
      ],
    });

    // 1. Specific topic-1 must NEVER show topic-2 content
    const { rerender, container } = render(
      <LeadFollowUpPanel
        projectPath="/workspace/demo"
        repoKey="repo-1"
        activeTopicId="topic-1"
        followUp={multiTopicSnapshot}
      />,
    );
    expect(screen.getAllByText(/Automatic rework budget is exhausted/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Topic 2 feedback recorded/i)).toBeNull();
    expect(screen.queryByText(/Topic 2 alert should stay isolated/i)).toBeNull();
    expect(screen.queryByText(/Rework: 2\/6/)).toBeNull();

    // 2. Unmatched topic MUST render nothing (never fallback to topic-1 or allow budgeting topic-1)
    rerender(
      <LeadFollowUpPanel
        projectPath="/workspace/demo"
        repoKey="repo-1"
        activeTopicId="topic-other"
        followUp={multiTopicSnapshot}
      />,
    );
    expect(container.firstChild).toBeNull();

    // 3. "new" topic MUST render nothing
    rerender(
      <LeadFollowUpPanel
        projectPath="/workspace/demo"
        repoKey="repo-1"
        activeTopicId="new"
        followUp={multiTopicSnapshot}
      />,
    );
    expect(container.firstChild).toBeNull();

    // 4. Mismatched repoKey MUST render nothing
    rerender(
      <LeadFollowUpPanel
        projectPath="/workspace/demo"
        repoKey="repo-other"
        activeTopicId="topic-1"
        followUp={multiTopicSnapshot}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("requires explicit engine/model lock and user consent (resetting consent on engine/model/repo change), and supports one-click disable", async () => {
    const onChanged = vi.fn();
    mocks.setAgentLeadFollowUpControl.mockResolvedValue({
      ...makeSnapshot().consumer,
      modelAssessmentEnabled: true,
      approvedEngine: "claude_code",
      approvedModel: "sonnet",
    });

    const { rerender } = render(
      <LeadFollowUpPanel
        projectPath="/workspace/demo"
        repoKey="repo-1"
        activeTopicId="topic-1"
        leadEngine="codex"
        leadModel="gpt-5.4"
        availableEngines={["codex", "claude_code", "antigravity", "opencode"]}
        followUp={makeSnapshot()}
        onChanged={onChanged}
      />,
    );

    expect(screen.getByText("Off (programmatic only)")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Configure model lock" }));
    expect(screen.getByText(/Disabled by default/i)).toBeTruthy();

    // Engine select must only expose registered enforced read-only engines (codex, claude_code — filtering out antigravity & opencode)
    const engineSelect = screen.getByLabelText<HTMLSelectElement>("Approved read-only engine");
    const optionValues = Array.from(engineSelect.options).map(opt => opt.value);
    expect(optionValues).toEqual(["codex", "claude_code"]);

    const modelInput = screen.getByLabelText<HTMLInputElement>("Approved explicit model");
    expect(modelInput.value).toBe("gpt-5.4");

    const consentBox = screen.getByRole<HTMLInputElement>("checkbox");
    const enableBtn = screen.getByRole<HTMLButtonElement>("button", {
      name: "Enable locked read-only model",
    });
    // Still disabled before explicit consent checkbox is checked
    expect(enableBtn.disabled).toBe(true);

    // Clearing model ID keeps button disabled even with consent
    fireEvent.change(modelInput, { target: { value: "" } });
    fireEvent.click(consentBox);
    expect(consentBox.checked).toBe(true);
    expect(enableBtn.disabled).toBe(true);

    // Changing model ID MUST reset consent so approval is re-confirmed for the final model
    fireEvent.change(modelInput, { target: { value: "gpt-5.4" } });
    expect(consentBox.checked).toBe(false);
    expect(enableBtn.disabled).toBe(true);

    // Checking consent then changing engine MUST also reset consent
    fireEvent.click(consentBox);
    expect(consentBox.checked).toBe(true);
    expect(enableBtn.disabled).toBe(false);
    fireEvent.change(engineSelect, { target: { value: "claude_code" } });
    expect(consentBox.checked).toBe(false);
    expect(enableBtn.disabled).toBe(true);

    // Finalize model + re-confirm consent -> enables and submits locked pair
    fireEvent.change(modelInput, { target: { value: "sonnet" } });
    fireEvent.click(consentBox);
    expect(enableBtn.disabled).toBe(false);

    // Switching repoKey BEFORE submitting MUST close form & reset consent (never carry consent across repos!)
    rerender(
      <LeadFollowUpPanel
        projectPath="/workspace/demo2"
        repoKey="repo-2"
        activeTopicId="topic-1"
        leadEngine="codex"
        leadModel="gpt-5.4"
        availableEngines={["codex", "claude_code"]}
        followUp={makeSnapshot({
          consumer: { ...makeSnapshot().consumer, repoKey: "repo-2" },
          costLedgers: makeSnapshot().costLedgers.map(l => ({ ...l, repoKey: "repo-2" })),
          topicDispatches: makeSnapshot().topicDispatches.map(d => ({ ...d, repoKey: "repo-2" })),
        })}
        onChanged={onChanged}
      />,
    );
    expect(screen.queryByRole("checkbox")).toBeNull();

    // Re-open on repo-2, lock claude_code + sonnet with fresh explicit consent, and submit
    fireEvent.click(screen.getByRole("button", { name: "Configure model lock" }));
    fireEvent.change(screen.getByLabelText<HTMLSelectElement>("Approved read-only engine"), {
      target: { value: "claude_code" },
    });
    fireEvent.change(screen.getByLabelText<HTMLInputElement>("Approved explicit model"), {
      target: { value: "sonnet" },
    });
    const freshConsent = screen.getByRole<HTMLInputElement>("checkbox");
    expect(freshConsent.checked).toBe(false);
    fireEvent.click(freshConsent);
    fireEvent.click(screen.getByRole("button", { name: "Enable locked read-only model" }));
    await waitFor(() => {
      expect(mocks.setAgentLeadFollowUpControl).toHaveBeenCalledWith(
        "/workspace/demo2",
        "repo-2",
        {
          modelAssessmentEnabled: true,
          approvedEngine: "claude_code",
          approvedModel: "sonnet",
        },
      );
    });

    // Re-render in locked state and verify one-click disable
    rerender(
      <LeadFollowUpPanel
        projectPath="/workspace/demo2"
        repoKey="repo-2"
        activeTopicId="topic-1"
        leadEngine="codex"
        leadModel="gpt-5.4"
        availableEngines={["codex", "claude_code"]}
        followUp={makeSnapshot({
          consumer: {
            ...makeSnapshot().consumer,
            repoKey: "repo-2",
            modelAssessmentEnabled: true,
            approvedEngine: "claude_code",
            approvedModel: "sonnet",
          },
          costLedgers: makeSnapshot().costLedgers.map(l => ({ ...l, repoKey: "repo-2" })),
          topicDispatches: makeSnapshot().topicDispatches.map(d => ({ ...d, repoKey: "repo-2" })),
        })}
        onChanged={onChanged}
      />,
    );

    expect(screen.getByText("Locked: Claude Code · sonnet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disable background model" }));
    await waitFor(() => {
      expect(mocks.setAgentLeadFollowUpControl).toHaveBeenCalledWith(
        "/workspace/demo2",
        "repo-2",
        {
          modelAssessmentEnabled: false,
          approvedEngine: "",
          approvedModel: "",
        },
      );
    });
  });

  it("toggles advisory-only mode, pause/resume, alert ack, and explicit multi-dimension extra budget authorization", async () => {
    const onChanged = vi.fn();
    mocks.setAgentLeadFollowUpControl.mockResolvedValue({
      ...makeSnapshot().consumer,
      mode: "advisory_only",
    });
    mocks.acknowledgeLeadFollowUpAlert.mockResolvedValue(true);
    mocks.authorizeRequirementExtraBudget.mockResolvedValue({
      ...makeSnapshot().costLedgers[0],
      extraBudgetAuthorized: 2,
      budgetRevision: 1,
    });

    render(
      <LeadFollowUpPanel
        projectPath="/workspace/demo"
        repoKey="repo-1"
        activeTopicId="topic-1"
        followUp={makeSnapshot()}
        onChanged={onChanged}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Advisory only" }));
    await waitFor(() => {
      expect(mocks.setAgentLeadFollowUpControl).toHaveBeenCalledWith(
        "/workspace/demo",
        "repo-1",
        { mode: "advisory_only" },
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => {
      expect(mocks.setAgentLeadFollowUpControl).toHaveBeenCalledWith(
        "/workspace/demo",
        "repo-1",
        { paused: true, pausedReason: "user_paused" },
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
    await waitFor(() => {
      expect(mocks.acknowledgeLeadFollowUpAlert).toHaveBeenCalledWith(
        "/workspace/demo",
        "repo-1",
        "asm-1",
      );
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Authorize extra budget (+2 rework, +4 starts, +2 assessments)",
      }),
    );
    await waitFor(() => {
      expect(mocks.authorizeRequirementExtraBudget).toHaveBeenCalledWith(
        "/workspace/demo",
        "repo-1",
        "req-topic-1",
        2,
      );
    });
    expect(onChanged).toHaveBeenCalledTimes(4);
  });

  it("formats duration, ledgers, exhaustion checks, and localizes trigger/permission helpers cleanly", () => {
    expect(formatDurationCompact(0)).toBe("0s");
    expect(formatDurationCompact(850)).toBe("850ms");
    expect(formatDurationCompact(45_000)).toBe("45s");
    expect(formatDurationCompact(125_000)).toBe("2m 5s");

    expect(
      formatLedgerTokens(
        { totalTokens: 0, knownTokenRuns: 0, unknownTokenRuns: 3, tokenSource: "unknown" },
        "Unknown",
        "unknown",
      ),
    ).toBe("Unknown");
    expect(
      formatLedgerTokens(
        { totalTokens: 1500, knownTokenRuns: 2, unknownTokenRuns: 1, tokenSource: "mixed" },
        "Unknown",
        "mixed",
      ),
    ).toBe("1,500 (mixed) + Unknown");

    const baseLedger = makeSnapshot().costLedgers[0];
    expect(isLedgerBudgetExhausted(baseLedger)).toBe(true);
    expect(isLedgerBudgetExhausted({ ...baseLedger, reworkCount: 0, startCount: 24 })).toBe(true);
    expect(isLedgerBudgetExhausted({ ...baseLedger, reworkCount: 0, startCount: 1, modelAssessmentCount: 12 })).toBe(true);
    expect(isLedgerBudgetExhausted({ ...baseLedger, reworkCount: 1, startCount: 2, modelAssessmentCount: 1 })).toBe(false);

    expect(permissionResultMessageKey("not_applicable")).toBeNull();
    expect(permissionResultMessageKey("blocked::requires_human_authorization")).toBe(
      "leadFollowUp.permission.requiresHumanAuth",
    );
    expect(permissionResultMessageKey("model_authority_changed")).toBe(
      "leadFollowUp.permission.staleAuthority",
    );
    expect(triggerKindMessageKey("root_start_budget_exhausted")).toBe(
      "leadFollowUp.trigger.rootStartBudgetExhausted",
    );
    expect(triggerKindMessageKey("milestone_integration_passed")).toBe(
      "leadFollowUp.trigger.milestoneIntegrationPassed",
    );
  });

  it("keeps EN and ZH-CN leadFollowUp i18n keys in complete parity", () => {
    const enKeys = Object.keys(en).filter(k => k.startsWith("leadFollowUp."));
    const zhKeys = Object.keys(zhCN).filter(k => k.startsWith("leadFollowUp."));
    expect(enKeys.length).toBeGreaterThanOrEqual(55);
    expect(zhKeys.sort()).toEqual(enKeys.sort());
    for (const key of enKeys) {
      expect(en[key as keyof typeof en].trim().length).toBeGreaterThan(0);
      expect(zhCN[key as keyof typeof zhCN].trim().length).toBeGreaterThan(0);
    }
  });

  it("A1: collapses resolved V1.1 ready/authorize-V1.2 items as Historical without stale prompts while retaining unresolved failures and feedback", () => {
    const base = makeSnapshot();
    const snap = makeSnapshot({
      activeAlerts: [
        // Stale alert whose assessmentId is in resolvedDispatchReasons must be filtered out
        {
          assessmentId: "asm-v11-ready",
          milestoneId: "ms-v11",
          topic: "topic-1",
          triggerKind: "milestone_ready_for_integration",
          severity: "attention",
          conclusion: "V1.1 ready for integration.",
          decisionNeeded: "Run integration for V1.1 now.",
          nextStep: "Trigger V1.1 integration.",
          updatedAtMs: 1_700_000_000_000,
        },
        // Unresolved failure must ALWAYS stay visible
        {
          assessmentId: "asm-fail-1",
          milestoneId: "ms-v12",
          topic: "topic-1",
          triggerKind: "step_failed",
          severity: "critical",
          conclusion: "V1.2 smoke test failed on export edge case.",
          decisionNeeded: "Inspect failing test output before continuing.",
          nextStep: "Review failing step in task detail.",
          updatedAtMs: 1_700_000_002_000,
        },
      ],
      topicSummaries: [
        {
          ...base.topicSummaries[0],
          key: "ms-v11::topic-1",
          milestoneId: "ms-v11",
          latestAssessmentId: "asm-v11-accepted",
          triggerKind: "milestone_accepted",
          severity: "attention",
          conclusion: "V1.1 accepted; V1.2 is already authorized.",
          decisionNeeded: "Authorize V1.2 now.",
          nextStep: "Click Authorize V1.2.",
          historical: true,
          resolvedReason: "successor_already_authorized",
        },
      ],
      topicDispatches: [
        {
          ...base.topicDispatches[0],
          dispatchKey: "disp-v11-ready",
          assessmentId: "asm-v11-ready",
          triggerKind: "milestone_ready_for_integration",
          conclusion: "V1.1 ready for integration.",
          decisionNeeded: "Run integration for V1.1 now.",
          nextStep: "Trigger V1.1 integration.",
          acknowledged: false,
        },
        {
          ...base.topicDispatches[0],
          dispatchKey: "disp-v11-feedback",
          assessmentId: "asm-v11-feedback",
          triggerKind: "product_feedback",
          conclusion: "User requested keyboard shortcut polish in V1.2.",
          decisionNeeded: "Confirm feedback priority.",
          nextStep: "Incorporate feedback into V1.2.",
          acknowledged: false,
        },
      ],
      resolvedDispatchReasons: {
        "disp-v11-ready": "milestone_already_accepted",
      },
    });

    render(
      <LeadFollowUpPanel
        projectPath="/workspace/demo"
        repoKey="repo-1"
        activeTopicId="topic-1"
        followUp={snap}
      />,
    );

    // Unresolved failure and unacknowledged feedback MUST remain visible on main panel
    expect(screen.getByText(/V1\.2 smoke test failed on export edge case/i)).toBeTruthy();
    expect(screen.getByText(/User requested keyboard shortcut polish in V1\.2/i)).toBeTruthy();

    // Stale decisionNeeded / nextStep from resolved V1.1 ready & authorize V1.2 MUST NOT render
    expect(screen.queryByText(/Run integration for V1\.1 now/i)).toBeNull();
    expect(screen.queryByText(/Trigger V1\.1 integration/i)).toBeNull();
    expect(screen.queryByText(/Authorize V1\.2 now/i)).toBeNull();
    expect(screen.queryByText(/Click Authorize V1\.2/i)).toBeNull();

    // Historical records are preserved inside a collapsed <details> marked Historical
    const toggle = screen.getByText(/Historical records \(2\)/i);
    const details = toggle.closest("details");
    expect(details).toBeTruthy();
    expect(details?.open).toBe(false);
    expect(screen.getAllByText("Historical").length).toBe(2);
  });

  it("P5 R2: renders typed live_evidence_invalidated alert with localized copy, direct inspect/re-verify action (no Acknowledge), zero duplicate summary card, expandable >3 critical-first alerts, and collapsed extra cost ledgers", () => {
    const base = makeSnapshot();
    const onOpenMilestone = vi.fn();
    const evId = "live-evidence-invalidated-ms-v11-r2";
    const snap = makeSnapshot({
      activeAlerts: [
        {
          assessmentId: "asm-att-1",
          milestoneId: "ms-v12",
          topic: "topic-1",
          triggerKind: "product_feedback",
          severity: "attention",
          conclusion: "Feedback item 1",
          decisionNeeded: null,
          nextStep: "Check item 1",
          updatedAtMs: 1_700_000_004_000,
        },
        {
          assessmentId: "asm-att-2",
          milestoneId: "ms-v12",
          topic: "topic-1",
          triggerKind: "product_feedback",
          severity: "attention",
          conclusion: "Feedback item 2",
          decisionNeeded: null,
          nextStep: "Check item 2",
          updatedAtMs: 1_700_000_003_000,
        },
        {
          assessmentId: "asm-att-3",
          milestoneId: "ms-v12",
          topic: "topic-1",
          triggerKind: "product_feedback",
          severity: "attention",
          conclusion: "Feedback item 3",
          decisionNeeded: null,
          nextStep: "Check item 3",
          updatedAtMs: 1_700_000_002_000,
        },
        {
          assessmentId: evId,
          milestoneId: "ms-v11",
          topic: "topic-1",
          triggerKind: "milestone_integration_failed",
          severity: "critical",
          conclusion: "RAW_BACKEND_ONLY_SHOULD_BE_LOCALIZED",
          decisionNeeded: "RAW_DECISION",
          nextStep: "RAW_NEXT",
          alertKind: "live_evidence_invalidated",
          acknowledgeable: false,
          versionLabel: "V1.1",
          evidenceReasonCode: "artifact_missing_on_disk",
          updatedAtMs: 1_700_000_001_000,
        },
      ],
      topicSummaries: [
        {
          ...base.topicSummaries[0],
          key: "ms-v11::topic-1",
          milestoneId: "ms-v11",
          topic: "topic-1",
          latestAssessmentId: evId,
          triggerKind: "milestone_integration_failed",
          severity: "critical",
          conclusion: "RAW_BACKEND_ONLY_SHOULD_BE_LOCALIZED",
          completedSummary: "V1.1 (2/2)",
          pendingVerification: "RAW_PENDING_EN",
          blockers: ["RAW_BLOCKER_EN"],
          permissionResult: "not_applicable",
          versionLabel: "V1.1",
          evidenceReasonCode: "artifact_missing_on_disk",
        },
      ],
      topicDispatches: [],
      costLedgers: [
        { ...base.costLedgers[0], rootRequirementId: "req-1", reworkCount: 1, startCount: 1, modelAssessmentCount: 0, updatedAtMs: 3_000 },
        { ...base.costLedgers[0], rootRequirementId: "req-2", reworkCount: 2, startCount: 2, modelAssessmentCount: 0, updatedAtMs: 2_000 },
        { ...base.costLedgers[0], rootRequirementId: "req-3", reworkCount: 3, startCount: 3, modelAssessmentCount: 0, updatedAtMs: 1_000 },
      ],
    });

    render(
      <LeadFollowUpPanel
        projectPath="/workspace/demo"
        repoKey="repo-1"
        activeTopicId="topic-1"
        followUp={snap}
        onOpenMilestone={onOpenMilestone}
      />,
    );

    // 1. Critical evidence-lost alert is sorted FIRST despite older timestamp, uses localized text (not raw dump),
    //    has direct "Inspect evidence & re-verify" action, and does NOT render Acknowledge for itself.
    expect(screen.getByText(/V1\.1 controlled integration evidence is invalid/i)).toBeTruthy();
    expect(screen.getByText(/controlled artifact missing on disk/i)).toBeTruthy();
    expect(screen.queryByText(/RAW_BACKEND_ONLY_SHOULD_BE_LOCALIZED/)).toBeNull();
    expect(screen.queryByText(/RAW_BLOCKER_EN/)).toBeNull();

    const inspectBtn = screen.getByRole("button", { name: "Inspect evidence & re-verify" });
    fireEvent.click(inspectBtn);
    expect(onOpenMilestone).toHaveBeenCalledWith("ms-v11");

    // Evidence-lost alert row itself must NOT contain an Acknowledge button
    const evAlertEl = inspectBtn.closest(".lead-followup-alert");
    expect(evAlertEl?.getAttribute("data-alert-kind")).toBe("live_evidence_invalidated");
    expect(evAlertEl?.textContent).not.toContain("Acknowledge");

    // No duplicate standalone summary card for the same assessmentId!
    expect(screen.getAllByText(/V1\.1 \(2\/2\)/)).toHaveLength(1);

    // 2. 4th alert is hidden initially behind "Show 1 more alerts" and becomes visible when expanded!
    expect(screen.queryByText("Feedback item 3")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 1 more alerts" }));
    expect(screen.getByText("Feedback item 3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show fewer alerts" }));
    expect(screen.queryByText("Feedback item 3")).toBeNull();

    // 3. Only 1 non-exhausted ledger shown inline; remaining 2 collapsed inside <details>
    const ledgerDetails = screen.getByText("More cost ledgers (2)").closest("details");
    expect(ledgerDetails).toBeTruthy();
    expect(ledgerDetails?.open).toBe(false);
  });
});
