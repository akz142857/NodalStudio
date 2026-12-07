import { describe, expect, it } from "vitest";
import type { OrchestratorPlan } from "../../../platform/agent-cli-driver";
import { createAgentOrchestrationStore } from "./agent-orchestration-store";

function makePlan(id: string, updatedAt: string, status = "interrupted"): OrchestratorPlan {
  return {
    id,
    repoKey: "repo_1",
    worktreePath: "/tmp/repo",
    title: `Plan ${id}`,
    userRequest: "Do work",
    acceptanceCriteria: ["Done"],
    constraints: [],
    autonomyLevel: "L2",
    approved: false,
    status,
    steps: [],
    createdAt: updatedAt,
    updatedAt,
  };
}

describe("createAgentOrchestrationStore", () => {
  it("reconciles authoritative SQLite plans including empty reset and orders RFC3339 timestamps cleanly", () => {
    const store = createAgentOrchestrationStore({
      repo_1: {
        plansById: {
          stale_cached: makePlan("stale_cached", "2026-12-06T12:00:00Z", "interrupted"),
        },
        activePlanId: "stale_cached",
        delegations: [],
        decisions: [],
        verdictsByPlanId: {},
      },
    });

    // Authoritative empty hydration clears stale localStorage cache (e.g. after factory reset)
    store.getState().hydrateRepoPlans("repo_1", [], { authoritative: true });
    expect(Object.keys(store.getState().byRepo.repo_1.plansById)).toHaveLength(0);
    expect(store.getState().byRepo.repo_1.activePlanId).toBeNull();

    // Mixed `+00:00` (Rust chrono) vs `Z` (JS ISO) ordering uses parsed epoch milliseconds
    store.getState().hydrateRepoPlans(
      "repo_1",
      [
        makePlan("older_z", "2026-12-06T10:00:00Z", "accepted"),
        makePlan("newer_offset", "2026-12-06T11:00:00+00:00", "interrupted"),
      ],
      { authoritative: true },
    );
    expect(store.getState().byRepo.repo_1.activePlanId).toBe("newer_offset");
  });

  it("preserves newer in-flight live orchestrator events when authoritative SQLite hydration finishes later", () => {
    const store = createAgentOrchestrationStore({});
    const sinceRevision = store.getState().liveRevisionByRepo.repo_1 ?? 0;

    // Simulate a live plan_updated event arriving while listAgentOrchestratorPlans is still in flight
    const livePlan = makePlan("live_plan", "2026-12-06T12:05:00Z", "in_progress");
    store.getState().applyEvent(
      {
        contextId: "ctx_1",
        repoKey: "repo_1",
        worktreePath: "/tmp/repo",
        leadSessionId: "lead",
        kind: "plan_updated",
        plan: livePlan,
      },
      false,
    );

    // Delayed authoritative hydration returns an older snapshot that doesn't contain live_plan yet
    store.getState().hydrateRepoPlans(
      "repo_1",
      [makePlan("older_plan", "2026-12-06T11:00:00Z", "accepted")],
      { authoritative: true, sinceRevision },
    );

    const repoState = store.getState().byRepo.repo_1;
    expect(repoState.plansById.live_plan?.status).toBe("in_progress");
    expect(repoState.plansById.older_plan?.status).toBe("accepted");
    expect(repoState.activePlanId).toBe("live_plan");
  });
});
