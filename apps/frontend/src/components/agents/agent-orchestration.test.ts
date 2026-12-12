import { describe, expect, it } from "vitest";
import {
  EMPTY_REPO_ORCHESTRATION_STATE,
  approvalMatchesPlan,
  buildOrchestratorTurnConfig,
  cleanListItemPrefix,
  deriveRoleCapabilities,
  extractActiveMentionQuery,
  extractMentionedSpecialists,
  loadStoredOrchestrationByRepo,
  pendingDecisionsByRun,
  planStatusLabel,
  reduceOrchestratorEvent,
  saveStoredOrchestrationByRepo,
} from "./agent-orchestration";
import { createTranslator } from "../../i18n";
import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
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

  it("resolves unconfigured automatic queue workers from the current same-engine Lead on each revision", () => {
    const worker: AgentRoleRecord = {
      ...devRole, id: "nodal-pipeline-developer-codex", nativeTool: "codex", createdBy: "system",
      runtime: { useWorkspaceDefault: false, cliSandbox: "workspace_write" },
    };
    function roster(model: string, backgroundProjectPath?: string) {
      const lead = { ...leadRole, runtime: { model } };
      return buildOrchestratorTurnConfig({
        repoKey: "repo-1", leadSession: lead, backgroundProjectPath,
        sessions: [
          lead, worker,
          { ...worker, id: "nodal-pipeline-reviewer-codex", presetKey: "reviewer", runtime: { cliSandbox: "plan_readonly" } },
          { ...worker, id: "nodal-pipeline-custom", runtime: { model: "custom" } },
          { ...worker, id: "nodal-pipeline-default", runtime: { model: null } },
          { ...worker, id: "nodal-pipeline-claude", nativeTool: "claude_code" },
          { ...worker, id: "nodal-pipeline-workspace", runtime: { useWorkspaceDefault: true } },
          { ...worker, id: "manual", createdBy: "user" },
        ],
        workspaceDefaults: { nativeTool: "codex", model: "workspace", cliSandbox: "workspace_write", reasoningEffort: "default", fastMode: false },
        nativeTools: [], defaultNativeTool: "codex", providerSessionIdBySession: {}, sessionScopeKey: id => id,
        orchestratorMode: "orchestrate", autonomyLevel: "L2", preferCrossEngineReview: true, contextFiles: [],
      }).roster;
    }
    const first = roster("gpt-6.3-astra", "/project");
    const revised = roster("gpt-6.2-sol", "/project");
    expect(revised.map(role => role.model)).toEqual([
      "gpt-6.2-sol", "gpt-6.2-sol", "gpt-6.2-sol", "custom", null, null, "workspace", null,
    ]);
    expect(revised[1]).toMatchObject({ cliSandbox: "workspace_write", canEditWorkspace: true });
    expect(revised[2]).toMatchObject({ cliSandbox: "plan_readonly", canEditWorkspace: false });
    expect(first[1].model).toBe("gpt-6.3-astra");
    expect(roster("gpt-6.2-sol")[1].model).toBeNull();
    expect(worker.runtime?.model).toBeUndefined();
  });

  it("builds orchestrator turn config with live roster availability and session ids", () => {
    const cfg = buildOrchestratorTurnConfig({
      repoKey: "repo-1",
      leadSession: leadRole,
      sessions: [leadRole, devRole, reviewerRole, { ...devRole, id: "missing-cli", nativeTool: "opencode" }],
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
    expect(cfg.roster).toHaveLength(4);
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
    expect(cfg.roster[3]).toMatchObject({ id: "missing-cli", toolInstalled: false });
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

  it("keeps a failed acceptance check separate from plan execution and clears it on revision", () => {
    const event = { contextId: "ctx", repoKey: "repo", leadSessionId: LEAD_AGENT_ID };
    const plan: OrchestratorPlan = {
      id: "plan", repoKey: "repo", version: 1, title: "Clean up branches", userRequest: "Clean up branches",
      acceptanceCriteria: [], constraints: [], autonomyLevel: "L2", approved: true, status: "in_progress",
      steps: [], createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
    };
    const planned = reduceOrchestratorEvent(EMPTY_REPO_ORCHESTRATION_STATE, {
      ...event, kind: "plan_updated", plan,
    });
    const checked = reduceOrchestratorEvent(planned, {
      ...event, kind: "verdict_rejected", planId: plan.id, planVersion: 1, verdict: "blocked",
      gateFailures: ["Independent evidence is missing."], objectiveChecksPassed: false,
    });
    expect(checked.plansById.plan.status).toBe("in_progress");
    expect(checked.verdictsByPlanId.plan.gateFailures).toEqual(["Independent evidence is missing."]);
    const revised = reduceOrchestratorEvent(checked, {
      ...event, kind: "plan_updated", plan: { ...checked.plansById.plan, version: 2 },
    });
    expect(revised.verdictsByPlanId.plan).toBeUndefined();

    const accepted = reduceOrchestratorEvent(revised, {
      ...event, kind: "verdict_recorded", planId: plan.id, planVersion: 2, verdict: "accepted",
      plan: { ...revised.plansById.plan, status: "accepted" }, objectiveChecksPassed: true,
    });
    for (const planVersion of [1, 2]) {
      const lateFailure = reduceOrchestratorEvent(accepted, {
        ...event, kind: "verdict_rejected", planId: plan.id, planVersion, verdict: "blocked",
        gateFailures: ["Independent evidence is missing."], objectiveChecksPassed: false,
      });
      expect(lateFailure.verdictsByPlanId.plan).toMatchObject({ planVersion: 2, verdict: "accepted" });
      expect(lateFailure.plansById.plan.status).toBe("accepted");
    }
  });

  it("keeps approvals and step attempts bound to their own plan revision", () => {
    const event = { contextId: "ctx", repoKey: "repo", leadSessionId: "conversation-1" };
    const plan: OrchestratorPlan = {
      id: "plan", repoKey: "repo", version: 1, title: "Review", userRequest: "Review",
      acceptanceCriteria: [], constraints: [], autonomyLevel: "L1", approved: false, status: "awaiting_approval",
      steps: [], createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
    };
    const pending = reduceOrchestratorEvent(EMPTY_REPO_ORCHESTRATION_STATE, {
      ...event, kind: "plan_updated", plan, decisionId: "old",
    });
    expect(approvalMatchesPlan(pending.decisions[0], plan)).toBe(true);
    expect(pending.decisions[0].leadSessionId).toBe("conversation-1");
    const current = { ...plan, version: 2, status: "blocked", updatedAt: "2026-12-10T00:01:00Z" };
    const blocked = reduceOrchestratorEvent(pending, { ...event, kind: "plan_updated", plan: current });
    expect(approvalMatchesPlan(blocked.decisions[0], current)).toBe(false);
    expect(blocked.decisions[0].resolved).toBe(true);
    const stale = reduceOrchestratorEvent(blocked, {
      ...event, kind: "decision_resolved", decisionId: "old", planId: plan.id, planVersion: 1,
      approved: true, plan: { ...plan, approved: true, status: "in_progress" },
    });
    expect(stale.plansById.plan).toEqual(current);
    const attempted = reduceOrchestratorEvent(stale, {
      ...event, kind: "delegation_started", planId: plan.id, planVersion: 1, delegationId: "attempt-1",
      requestId: "request-1", targetRoleId: "role-dev", targetTool: "codex", mode: "read_only",
      worktreePath: "/tmp/old-worktree",
    });
    const finished = reduceOrchestratorEvent(attempted, {
      ...event, kind: "delegation_completed", planId: plan.id, planVersion: 1,
      delegationId: "attempt-1", providerSessionId: "tool-session-1",
    });
    expect(finished.delegations[0]).toMatchObject({
      planVersion: 1, worktreePath: "/tmp/old-worktree", providerSessionId: "tool-session-1",
    });
  });

  it("uses the requesting run for a revised approval and keeps legacy questions in their own conversation", () => {
    const currentPlan: OrchestratorPlan = {
      id: "plan", repoKey: "repo", version: 2, leadRunId: "first-run", title: "Write changes", userRequest: "Write changes",
      acceptanceCriteria: [], constraints: [], autonomyLevel: "L2", approved: false, status: "awaiting_approval",
      steps: [], createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
    };
    const event = { contextId: "ctx", repoKey: "repo", leadSessionId: "chat", leadRunId: "second-run" };
    const planned = reduceOrchestratorEvent(EMPTY_REPO_ORCHESTRATION_STATE, {
      ...event, kind: "plan_updated", plan: currentPlan, decisionId: "approval",
    });
    const questioned = reduceOrchestratorEvent(planned, {
      ...event, leadRunId: undefined, kind: "human_question", decisionId: "legacy", question: "Continue?",
    });
    const runs = new Set(["first-run", "second-run"]);
    const grouped = pendingDecisionsByRun(questioned, "chat", runs, "second-run");
    expect([...grouped.keys()]).toEqual(["second-run"]);
    expect(grouped.get("second-run")?.map((decision) => decision.decisionId)).toEqual(["approval", "legacy"]);
    expect(pendingDecisionsByRun(questioned, "other-chat", runs, "second-run").size).toBe(0);
    expect(pendingDecisionsByRun(questioned, "chat", new Set(["first-run"]), "second-run").size).toBe(0);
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
