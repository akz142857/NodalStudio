import { describe, expect, it } from "vitest";
import {
  createAgentTurnsStore,
  findLiveTurnInMap,
  MAX_LIVE_THINKING_CHARS,
  MAX_LIVE_TOOLS,
  selectRunningSignatureForRepo,
  type LiveTurnStream,
} from "./agent-turns-store";
import { createAgentOrchestrationStore } from "./agent-orchestration-store";
import type { OrchestratorPlan } from "../../../platform/agent-cli-driver";

function makeTurn(overrides: Partial<LiveTurnStream> = {}): LiveTurnStream {
  return {
    requestId: "req_1",
    runId: "run_1",
    repoKey: "repo_1",
    workspaceScopeKey: "repo_1:/tmp/repo",
    sessionId: "lead",
    sessionToolKey: "repo_1:/tmp/repo:lead:codex",
    tool: "codex" as const,
    prompt: "Review diff",
    text: "",
    thinkingText: "",
    toolsUsed: [],
    startedAtMs: 1000,
    ...overrides,
  };
}

describe("agent-turns-store", () => {
  it("isolates live turn delta, thinking, tool deduplication, and stable running signature", () => {
    const store = createAgentTurnsStore();
    const selectSig = selectRunningSignatureForRepo("repo_1");
    expect(selectSig(store.getState())).toBe("");

    store.getState().startTurn(makeTurn());
    const sigAfterStart = selectSig(store.getState());
    expect(sigAfterStart).toBe("lead:req_1");

    expect(
      store.getState().applyCliEvent({
        requestId: "req_unknown",
        kind: "delta",
        text: "ignored",
        toolName: null,
        providerSessionId: null,
      }),
    ).toBe(false);

    store.getState().applyCliEvent({
      requestId: "req_1",
      kind: "thinking",
      text: "Analyzing diff...",
      toolName: null,
      providerSessionId: null,
    });
    store.getState().applyCliEvent({
      requestId: "req_1",
      kind: "thinking",
      text: "Analyzing diff...",
      toolName: null,
      providerSessionId: null,
    });
    store.getState().applyCliEvent({
      requestId: "req_1",
      kind: "delta",
      text: "Hello ",
      toolName: null,
      providerSessionId: null,
    });
    store.getState().applyCliEvent({
      requestId: "req_1",
      kind: "delta",
      text: "world",
      toolName: null,
      providerSessionId: null,
    });
    // Running signature stays strictly equal across token deltas so root never re-renders.
    expect(selectSig(store.getState())).toBe(sigAfterStart);

    for (let i = 0; i < MAX_LIVE_TOOLS + 5; i += 1) {
      store.getState().applyCliEvent({
        requestId: "req_1",
        kind: "tool",
        text: null,
        toolName: `tool_${i}`,
        providerSessionId: null,
      });
    }

    const active = findLiveTurnInMap(store.getState().byRequestId, "repo_1", "lead");
    expect(active?.requestId).toBe("req_1");
    expect(active?.text).toBe("Hello world");
    expect(active?.thinkingText).toBe("Analyzing diff...");
    expect(active?.toolsUsed).toHaveLength(MAX_LIVE_TOOLS);

    const finished = store.getState().finishTurn("req_1");
    expect(finished?.text).toBe("Hello world");
    expect(selectSig(store.getState())).toBe("");
  });

  it("caps thinking buffer at MAX_LIVE_THINKING_CHARS", () => {
    const store = createAgentTurnsStore();
    store.getState().startTurn(makeTurn({ requestId: "req_2", runId: "run_2" }));
    store.getState().applyCliEvent({
      requestId: "req_2",
      kind: "thinking",
      text: "a".repeat(MAX_LIVE_THINKING_CHARS + 500),
      toolName: null,
      providerSessionId: null,
    });
    expect(store.getState().byRequestId.req_2?.thinkingText.length).toBe(MAX_LIVE_THINKING_CHARS + 1);
  });
});

describe("agent-orchestration-store", () => {
  it("hydrates persisted plans and selects the newest plan as active", () => {
    const store = createAgentOrchestrationStore({});
    const older: OrchestratorPlan = {
      id: "plan_old",
      repoKey: "repo_1",
      worktreePath: "/tmp/repo",
      version: 1,
      approvedVersion: 1,
      approvedByHuman: true,
      title: "Old Plan",
      userRequest: "Old",
      acceptanceCriteria: [],
      constraints: [],
      autonomyLevel: "L2",
      approved: true,
      status: "accepted",
      steps: [],
      lastWriteTool: null,
      lastWriteFingerprint: null,
      createdAt: "2026-12-05T00:00:00Z",
      updatedAt: "2026-12-05T01:00:00Z",
    };
    const newer: OrchestratorPlan = {
      ...older,
      id: "plan_new",
      title: "Interrupted Plan",
      status: "interrupted",
      updatedAt: "2026-12-06T02:00:00Z",
    };

    store.getState().hydrateRepoPlans("repo_1", [older, newer]);
    const repoState = store.getState().byRepo.repo_1;
    expect(repoState?.activePlanId).toBe("plan_new");
    expect(Object.keys(repoState?.plansById ?? {})).toEqual(["plan_old", "plan_new"]);
    expect(store.getState().hydratedRepos.repo_1).toBe(true);
  });
});
