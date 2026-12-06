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
  applyEvent: (ev: AgentOrchestratorEvent, persistLegacyCache?: boolean) => void;
  hydrateRepoPlans: (
    repoKey: string,
    plans: readonly OrchestratorPlan[],
    options?: { authoritative?: boolean },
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
        if (persistLegacyCache) {
          saveStoredOrchestrationByRepo(nextByRepo);
        }
        return { byRepo: nextByRepo };
      });
    },
    hydrateRepoPlans: (repoKey, plans, options) => {
      set((state) => {
        const existing = state.byRepo[repoKey] ?? EMPTY_REPO_ORCHESTRATION_STATE;
        const authoritative = options?.authoritative === true;
        const mergedPlansById: Record<string, OrchestratorPlan> = authoritative
          ? {}
          : { ...existing.plansById };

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

        const nextByRepo: Record<string, RepoOrchestrationState> = {
          ...state.byRepo,
          [repoKey]: {
            ...existing,
            plansById: mergedPlansById,
            activePlanId: newestPlanId,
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
