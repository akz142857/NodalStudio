import { describe, expect, it } from "vitest";
import {
  EMPTY_REPO_ORCHESTRATION_STATE,
  buildOrchestratorTurnConfig,
  cleanListItemPrefix,
  deriveRoleCapabilities,
  extractActiveMentionQuery,
  extractMentionedSpecialists,
  loadStoredOrchestrationByRepo,
  planStatusLabel,
  reduceOrchestratorEvent,
  saveStoredOrchestrationByRepo,
} from "./agent-orchestration";
import { createTranslator } from "../../i18n";
import {
  LEAD_AGENT_ID,
  type AgentRoleRecord,
} from "../code-view/agents/agent-types";

const leadRole: AgentRoleRecord = {
  id: LEAD_AGENT_ID,
  repoKey: "repo-1",
  roleKey: LEAD_AGENT_ID,
  label: "主智能体",
  isLead: true,
  mode: "native_agent",
  connectionId: null,
  model: null,
  nativeTool: "codex",
  presetKey: "lead",
  updatedAt: "2026-12-02T00:00:00Z",
};

const devRole: AgentRoleRecord = {
  id: "role-dev",
  repoKey: "repo-1",
  roleKey: "developer",
  label: "代码实现",
  isLead: false,
  mode: "native_agent",
  connectionId: null,
  model: null,
  nativeTool: "antigravity",
  presetKey: "developer",
  updatedAt: "2026-12-02T00:00:00Z",
};

const reviewerRole: AgentRoleRecord = {
  id: "role-rev",
  repoKey: "repo-1",
  roleKey: "reviewer",
  label: "代码审查",
  isLead: false,
  mode: "native_agent",
  connectionId: null,
  model: null,
  nativeTool: "claude_code",
  presetKey: "reviewer",
  updatedAt: "2026-12-02T00:00:00Z",
};

describe("agent-orchestration", () => {
  it("derives strict read-only vs editable capabilities by preset", () => {
    expect(deriveRoleCapabilities(leadRole)).toEqual({
      defaultReadOnly: true,
      canEditWorkspace: false,
    });
    expect(deriveRoleCapabilities(reviewerRole)).toEqual({
      defaultReadOnly: true,
      canEditWorkspace: false,
    });
    expect(deriveRoleCapabilities(devRole)).toEqual({
      defaultReadOnly: false,
      canEditWorkspace: true,
    });
  });

  it("builds orchestrator turn config with live roster availability and session ids", () => {
    const cfg = buildOrchestratorTurnConfig({
      repoKey: "repo-1",
      leadSession: leadRole,
      sessions: [leadRole, devRole, reviewerRole],
      nativeTools: [
        { id: "codex", displayName: "Codex", binaryName: "codex", available: true, launchSupported: true, resolvedPath: "/opt/homebrew/bin/codex", launchMode: "terminal" },
        { id: "antigravity", displayName: "Google Antigravity", binaryName: "agy", available: true, launchSupported: true, resolvedPath: "/Users/ziy/.local/bin/agy", launchMode: "app" },
        { id: "claude_code", displayName: "Claude Code", binaryName: "claude", available: false, launchSupported: false, resolvedPath: null, launchMode: "copy_only" },
      ],
      defaultNativeTool: "codex",
      providerSessionIdBySession: {
        "scope:role-dev:antigravity": "conv-99",
      },
      sessionScopeKey: (id) => `scope:${id}`,
      orchestratorMode: "orchestrate",
      autonomyLevel: "L2",
      preferCrossEngineReview: true,
      contextFiles: ["src/a.ts"],
    });

    expect(cfg.autonomyLevel).toBe("L2");
    expect(cfg.roster).toHaveLength(3);
    expect(cfg.roster[1]).toMatchObject({
      id: "role-dev",
      nativeTool: "antigravity",
      toolInstalled: true,
      providerSessionId: "conv-99",
      canEditWorkspace: true,
    });
    expect(cfg.roster[2]).toMatchObject({
      id: "role-rev",
      toolInstalled: false,
      defaultReadOnly: true,
    });
  });

  it("reduces plan, delegation, human decision, and verdict events cleanly", () => {
    let state = EMPTY_REPO_ORCHESTRATION_STATE;
    state = reduceOrchestratorEvent(state, {
      contextId: "ctx_1",
      repoKey: "repo-1",
      leadSessionId: LEAD_AGENT_ID,
      kind: "plan_updated",
      decisionId: "dec_1",
      plan: {
        id: "plan_1",
        repoKey: "repo-1",
        title: "Review uncommitted changes",
        userRequest: "只 review 不要修复",
        acceptanceCriteria: ["Zero file edits"],
        constraints: ["只 review 不要修复"],
        autonomyLevel: "L2",
        approved: false,
        status: "awaiting_approval",
        steps: [
          {
            id: "s1",
            title: "Read-only review",
            assigneeRoleId: "role-dev",
            assigneeLabel: "代码实现",
            assigneeTool: "antigravity",
            mode: "read_only",
            dependsOn: [],
            goal: "Review diff",
            state: "pending",
            attempt: 0,
            stale: false,
            contractViolation: false,
            crossEngine: true,
          },
        ],
        createdAt: "2026-12-02T00:00:00Z",
        updatedAt: "2026-12-02T00:00:00Z",
      },
    });
    expect(state.activePlanId).toBe("plan_1");
    expect(state.decisions).toHaveLength(1);
    expect(state.decisions[0].resolved).toBe(false);

    state = reduceOrchestratorEvent(state, {
      contextId: "ctx_1",
      repoKey: "repo-1",
      leadSessionId: LEAD_AGENT_ID,
      kind: "delegation_started",
      delegationId: "dlg_1",
      requestId: "orch_1",
      planId: "plan_1",
      stepId: "s1",
      targetRoleId: "role-dev",
      targetRoleLabel: "代码实现",
      targetTool: "antigravity",
      mode: "read_only",
      title: "Read-only review",
      goal: "Review diff",
      crossEngine: true,
      beforeFingerprint: "abcd1234ef567890",
    });
    expect(state.delegations).toHaveLength(1);
    expect(state.delegations[0].status).toBe("running");

    state = reduceOrchestratorEvent(state, {
      contextId: "ctx_1",
      repoKey: "repo-1",
      leadSessionId: LEAD_AGENT_ID,
      kind: "delegation_completed",
      delegationId: "dlg_1",
      requestId: "orch_1",
      status: "completed",
      contractViolation: false,
      beforeFingerprint: "abcd1234ef567890",
      afterFingerprint: "abcd1234ef567890",
      artifact: {
        id: "art_1",
        planId: "plan_1",
        stepId: "s1",
        delegationId: "dlg_1",
        targetRoleId: "role-dev",
        targetRoleLabel: "代码实现",
        targetTool: "antigravity",
        mode: "read_only",
        title: "Read-only review",
        content: "VERDICT: APPROVE",
        beforeFingerprint: "abcd1234ef567890",
        afterFingerprint: "abcd1234ef567890",
        contractViolation: false,
        dirtyFilesDelta: [],
        crossEngine: true,
        createdAt: "2026-12-02T00:01:00Z",
      },
    });
    expect(state.delegations[0].status).toBe("completed");
    expect(state.delegations[0].artifact?.content).toBe("VERDICT: APPROVE");

    state = reduceOrchestratorEvent(state, {
      contextId: "ctx_1",
      repoKey: "repo-1",
      leadSessionId: LEAD_AGENT_ID,
      kind: "verdict_recorded",
      planId: "plan_1",
      verdict: "accepted",
      summary: "Review complete with 0 file edits.",
      afterFingerprint: "abcd1234ef567890",
      objectiveChecksPassed: true,
    });
    expect(state.verdictsByPlanId.plan_1?.verdict).toBe("accepted");
    expect(state.verdictsByPlanId.plan_1?.objectiveChecksPassed).toBe(true);
  });

  it("extracts active @mention query and resolved specialist targets", () => {
    expect(extractActiveMentionQuery("请 @代码")).toEqual({ query: "代码", startIndex: 2 });
    expect(extractActiveMentionQuery("普通消息")).toBeNull();
    expect(extractMentionedSpecialists("让 @代码实现 review 当前代码", [leadRole, devRole, reviewerRole])).toEqual([
      devRole,
    ]);
  });

  it("strips duplicate leading list numbering or bullets cleanly", () => {
    expect(cleanListItemPrefix("1. 交付网页版计算器")).toBe("交付网页版计算器");
    expect(cleanListItemPrefix("2、支持负数和小数")).toBe("支持负数和小数");
    expect(cleanListItemPrefix("3) Verify keyboard input")).toBe("Verify keyboard input");
    expect(cleanListItemPrefix("- Keep workspace read-only")).toBe("Keep workspace read-only");
    expect(cleanListItemPrefix("Already clean item")).toBe("Already clean item");
  });

  it("downgrades hydrated active plans, running steps, delegations, and pending decisions on reload", () => {
    window.localStorage.clear();
    saveStoredOrchestrationByRepo({
      "repo-1": {
        activePlanId: "plan_await",
        plansById: {
          plan_await: {
            id: "plan_await",
            repoKey: "repo-1",
            title: "Pending approval",
            userRequest: "Edit file",
            acceptanceCriteria: ["Done"],
            constraints: [],
            autonomyLevel: "L2",
            approved: false,
            status: "awaiting_approval",
            steps: [
              {
                id: "s1",
                title: "Step 1",
                assigneeRoleId: "role-dev",
                assigneeLabel: "Dev",
                assigneeTool: "claude_code",
                mode: "write",
                dependsOn: [],
                goal: "Write",
                state: "running",
                attempt: 1,
                stale: false,
                contractViolation: false,
                crossEngine: false,
              },
            ],
            createdAt: "2026-12-04T00:00:00Z",
            updatedAt: "2026-12-04T00:00:00Z",
          },
          plan_running: {
            id: "plan_running",
            repoKey: "repo-1",
            title: "In progress plan",
            userRequest: "Run checks",
            acceptanceCriteria: [],
            constraints: [],
            autonomyLevel: "L2",
            approved: true,
            status: "in_progress",
            steps: [],
            createdAt: "2026-12-04T00:00:00Z",
            updatedAt: "2026-12-04T00:00:00Z",
          },
          plan_done: {
            id: "plan_done",
            repoKey: "repo-1",
            title: "Accepted plan",
            userRequest: "Review",
            acceptanceCriteria: [],
            constraints: [],
            autonomyLevel: "L2",
            approved: true,
            status: "accepted",
            steps: [],
            createdAt: "2026-12-04T00:00:00Z",
            updatedAt: "2026-12-04T00:00:00Z",
          },
        },
        delegations: [
          {
            delegationId: "dlg_run",
            requestId: "req_1",
            repoKey: "repo-1",
            planId: "plan_await",
            stepId: "s1",
            targetRoleId: "role-dev",
            targetRoleLabel: "Dev",
            targetTool: "claude_code",
            mode: "write",
            title: "Step 1",
            goal: "Write",
            status: "running",
            crossEngine: false,
            contractViolation: false,
            violationReason: null,
            beforeFingerprint: null,
            afterFingerprint: null,
            dirtyFilesDelta: [],
            artifact: null,
            startedAt: "2026-12-04T00:00:00Z",
            completedAt: null,
          },
        ],
        decisions: [
          {
            decisionId: "dec_open",
            repoKey: "repo-1",
            kind: "plan_approval",
            planId: "plan_await",
            question: "Approve?",
            options: [],
            context: null,
            resolved: false,
            approved: null,
            answer: null,
          },
          {
            decisionId: "dec_done",
            repoKey: "repo-1",
            kind: "plan_approval",
            planId: "plan_done",
            question: "Approve?",
            options: [],
            context: null,
            resolved: true,
            approved: true,
            answer: null,
          },
        ],
        verdictsByPlanId: {},
      },
    });

    const loaded = loadStoredOrchestrationByRepo()["repo-1"];
    expect(loaded?.plansById.plan_await?.status).toBe("interrupted");
    expect(loaded?.plansById.plan_await?.steps[0]?.state).toBe("blocked");
    expect(loaded?.plansById.plan_running?.status).toBe("interrupted");
    expect(loaded?.plansById.plan_done?.status).toBe("accepted");
    expect(loaded?.delegations[0]?.status).toBe("failed");
    expect(loaded?.decisions[0]).toMatchObject({ decisionId: "dec_open", resolved: true, approved: false });
    expect(loaded?.decisions[1]).toMatchObject({ decisionId: "dec_done", resolved: true, approved: true });
  });

  it("prioritizes explicit plan statuses ahead of the unapproved fallback in planStatusLabel", () => {
    const t = createTranslator("en");
    expect(planStatusLabel("draft", false, t)).toBe(t("agentsWorkspace.orchestrator.planStatus.draft"));
    expect(planStatusLabel("blocked", false, t)).toBe(t("agentsWorkspace.orchestrator.planStatus.blocked"));
    expect(planStatusLabel("interrupted", false, t)).toBe(
      t("agentsWorkspace.orchestrator.planStatus.interrupted"),
    );
    expect(planStatusLabel("needs_changes", false, t)).toBe(
      t("agentsWorkspace.orchestrator.planStatus.needs_changes"),
    );
    expect(planStatusLabel("completed", false, t)).toBe(t("agentsWorkspace.orchestrator.stateCompleted"));
    expect(planStatusLabel("failed", false, t)).toBe(t("agentsWorkspace.orchestrator.stateFailed"));
    expect(planStatusLabel("unknown_status", false, t)).toBe(
      t("agentsWorkspace.orchestrator.planStatus.awaiting_approval"),
    );
    expect(planStatusLabel("in_progress", true, t)).toBe(
      t("agentsWorkspace.orchestrator.planStatus.in_progress"),
    );
  });
});
