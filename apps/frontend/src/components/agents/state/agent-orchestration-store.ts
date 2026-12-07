import { createStore, useStore, type StoreApi } from "zustand";
import type {
  AgentOrchestratorEvent,
  OrchestratorPlan,
} from "../../../platform/agent-cli-driver";
import {
  EMPTY_REPO_ORCHESTRATION_STATE,
  loadStoredOrchestrationByRepo,
  reduceOrchestratorEvent,
  saveStoredOrchestrationByRepo,
  type RepoOrchestrationState,
} from "../agent-orchestration";

function compareIsoTimestamp(a: string | undefined, b: string | undefined): number {
  const pa = a ? Date.parse(a) : Number.NaN;
  const pb = b ? Date.parse(b) : Number.NaN;
  if (!Number.isNaN(pa) && !Number.isNaN(pb)) {
    return pa - pb;
  }
  return (a ?? "").localeCompare(b ?? "");
}

export interface AgentOrchestrationStoreState {
  byRepo: Record<string, RepoOrchestrationState>;
  hydratedRepos: Record<string, boolean>;
  liveRevisionByRepo: Record<string, number>;
  livePlanRevisionsByRepo: Record<string, Record<string, number>>;
  applyEvent: (ev: AgentOrchestratorEvent, persistLegacyCache?: boolean) => void;
  hydrateRepoPlans: (
    repoKey: string,
    plans: readonly OrchestratorPlan[],
    options?: { authoritative?: boolean; sinceRevision?: number },
  ) => void;
  setRepoState: (
    repoKey: string,
    updater: (prev: RepoOrchestrationState) => RepoOrchestrationState,
    persistLegacyCache?: boolean,
  ) => void;
}

export type AgentOrchestrationStore = StoreApi<AgentOrchestrationStoreState>;

export function createAgentOrchestrationStore(
  initialByRepo?: Record<string, RepoOrchestrationState>,
): AgentOrchestrationStore {
  return createStore<AgentOrchestrationStoreState>()((set) => ({
    byRepo: initialByRepo ?? loadStoredOrchestrationByRepo(),
    hydratedRepos: {},
    liveRevisionByRepo: {},
    livePlanRevisionsByRepo: {},
    applyEvent: (ev, persistLegacyCache = true) => {
      set((state) => {
        const nextRepo = reduceOrchestratorEvent(
          state.byRepo[ev.repoKey] ?? EMPTY_REPO_ORCHESTRATION_STATE,
          ev,
        );
        const nextByRepo = {
          ...state.byRepo,
          [ev.repoKey]: nextRepo,
        };
        const nextRev = (state.liveRevisionByRepo[ev.repoKey] ?? 0) + 1;
        const planId = ev.plan?.id ?? ev.planId ?? null;
        const nextPlanRevs = planId
          ? {
              ...state.livePlanRevisionsByRepo,
              [ev.repoKey]: {
                ...(state.livePlanRevisionsByRepo[ev.repoKey] ?? {}),
                [planId]: nextRev,
              },
            }
          : state.livePlanRevisionsByRepo;
        if (persistLegacyCache) {
          saveStoredOrchestrationByRepo(nextByRepo);
        }
        return {
          byRepo: nextByRepo,
          liveRevisionByRepo: {
            ...state.liveRevisionByRepo,
            [ev.repoKey]: nextRev,
          },
          livePlanRevisionsByRepo: nextPlanRevs,
        };
      });
    },
    hydrateRepoPlans: (repoKey, plans, options) => {
      set((state) => {
        const existing = state.byRepo[repoKey] ?? EMPTY_REPO_ORCHESTRATION_STATE;
        const authoritative = options?.authoritative === true;
        const sinceRevision = options?.sinceRevision;
        const livePlanRevs = state.livePlanRevisionsByRepo[repoKey] ?? {};

        const mergedPlansById: Record<string, OrchestratorPlan> = authoritative
          ? {}
          : { ...existing.plansById };

        // Preserve any plan touched by live events after hydration began so a slower
        // SQLite IPC response never clobbers newer in-flight orchestrator state.
        if (authoritative && sinceRevision !== undefined) {
          for (const [planId, livePlan] of Object.entries(existing.plansById)) {
            if ((livePlanRevs[planId] ?? 0) > sinceRevision) {
              mergedPlansById[planId] = livePlan;
            }
          }
        }

        for (const plan of plans) {
          const prev = mergedPlansById[plan.id];
          if (!prev || compareIsoTimestamp(plan.updatedAt, prev.updatedAt) >= 0) {
            mergedPlansById[plan.id] = plan;
          }
        }

        let newestPlanId: string | null = null;
        let newestUpdatedAt: string | undefined;
        for (const plan of Object.values(mergedPlansById)) {
          if (!newestPlanId || compareIsoTimestamp(plan.updatedAt, newestUpdatedAt) >= 0) {
            newestPlanId = plan.id;
            newestUpdatedAt = plan.updatedAt;
          }
        }

        let nextDecisions = existing.decisions;
        let nextVerdictsByPlanId = existing.verdictsByPlanId;
        if (authoritative) {
          nextDecisions = existing.decisions.filter(
            (d) => !d.planId || Boolean(mergedPlansById[d.planId]),
          );
          nextVerdictsByPlanId = {};
          for (const [pid, verdict] of Object.entries(existing.verdictsByPlanId)) {
            if (mergedPlansById[pid]) {
              nextVerdictsByPlanId[pid] = verdict;
            }
          }
        }

        const nextByRepo: Record<string, RepoOrchestrationState> = {
          ...state.byRepo,
          [repoKey]: {
            ...existing,
            plansById: mergedPlansById,
            activePlanId: newestPlanId,
            decisions: nextDecisions,
            verdictsByPlanId: nextVerdictsByPlanId,
          },
        };
        saveStoredOrchestrationByRepo(nextByRepo);

        return {
          byRepo: nextByRepo,
          hydratedRepos: {
            ...state.hydratedRepos,
            [repoKey]: true,
          },
        };
      });
    },
    setRepoState: (repoKey, updater, persistLegacyCache = true) => {
      set((state) => {
        const current = state.byRepo[repoKey] ?? EMPTY_REPO_ORCHESTRATION_STATE;
        const updated = updater(current);
        if (updated === current) return state;
        const nextByRepo = {
          ...state.byRepo,
          [repoKey]: updated,
        };
        if (persistLegacyCache) {
          saveStoredOrchestrationByRepo(nextByRepo);
        }
        return { byRepo: nextByRepo };
      });
    },
  }));
}

export function useAgentOrchestration<T>(
  store: AgentOrchestrationStore,
  selector: (state: AgentOrchestrationStoreState) => T,
): T {
  return useStore(store, selector);
}

export function useRepoOrchestrationState(
  store: AgentOrchestrationStore,
  repoKey: string,
): RepoOrchestrationState {
  return useStore(
    store,
    (state) => state.byRepo[repoKey] ?? EMPTY_REPO_ORCHESTRATION_STATE,
  );
}
