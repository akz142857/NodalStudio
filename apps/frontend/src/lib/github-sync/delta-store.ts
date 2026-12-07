import { create } from "zustand";
import type { GitHubTaskItem, GitHubTaskStatusSnapshot } from "../../platform/github";
import { GITHUB_RATE_LIMIT_PAUSE_THRESHOLD } from "./cadence";
import { makeGitHubItemKey, makeGitHubRepoKey } from "./query-keys";

export type GitHubTaskDeltaKind =
  | "new"
  | "ci_pass"
  | "ci_fail"
  | "ci_pending"
  | "commits"
  | "merged"
  | "closed"
  | "reopened"
  | "ready"
  | "updated";

export interface GitHubTaskDelta {
  kind: GitHubTaskDeltaKind;
  detectedAt: string;
}

export interface GitHubTaskSnapshot {
  state: string;
  isDraft: boolean;
  checkState: string | null;
  headSha: string | null;
  updatedAt: string;
  title: string;
}

export interface GitHubHostRateLimit {
  remaining: number | null;
  resetAt: string | null;
  backoffUntilMs: number | null;
}

export interface RecordTaskListSnapshotOptions {
  resetBaseline?: boolean;
  clearDeltas?: boolean;
  nowIso?: string;
}

export type NormalizedGitHubCheckTone = "success" | "failure" | "pending" | "unknown" | null;

const MAX_STORED_SCOPES = 32;
const MAX_STORED_LIVE_STATUSES = 256;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;

export function normalizeGitHubCheckTone(checkState: string | null): NormalizedGitHubCheckTone {
  if (!checkState) return null;
  const lower = checkState.trim().toLowerCase();
  if (!lower) return null;
  if (lower === "success" || lower === "passed" || lower === "neutral" || lower === "skipped") {
    return "success";
  }
  if (
    lower === "failure" ||
    lower === "error" ||
    lower === "failed" ||
    lower === "timed_out" ||
    lower === "action_required" ||
    lower === "cancelled"
  ) {
    return "failure";
  }
  if (
    lower === "pending" ||
    lower === "in_progress" ||
    lower === "queued" ||
    lower === "waiting"
  ) {
    return "pending";
  }
  return "unknown";
}

function compareIsoTimestamps(a: string, b: string): number {
  const parsedA = Date.parse(a);
  const parsedB = Date.parse(b);
  if (!Number.isNaN(parsedA) && !Number.isNaN(parsedB)) {
    return parsedA - parsedB;
  }
  return a.localeCompare(b);
}

export function classifyTaskDelta(
  prev: GitHubTaskSnapshot,
  next: GitHubTaskSnapshot,
): GitHubTaskDeltaKind | null {
  if (prev.state !== "merged" && next.state === "merged") return "merged";
  if (prev.state === "open" && next.state === "closed") return "closed";
  if (prev.state !== "open" && next.state === "open") return "reopened";
  if (prev.isDraft && !next.isDraft) return "ready";

  if (next.checkState !== prev.checkState && next.checkState != null) {
    const prevTone = normalizeGitHubCheckTone(prev.checkState);
    const nextTone = normalizeGitHubCheckTone(next.checkState);
    if (nextTone && nextTone !== "unknown" && nextTone !== prevTone) {
      if (nextTone === "success") return "ci_pass";
      if (nextTone === "failure") return "ci_fail";
      if (nextTone === "pending") return "ci_pending";
    }
  }

  if (next.headSha && prev.headSha && next.headSha !== prev.headSha) {
    return "commits";
  }

  if (next.updatedAt !== prev.updatedAt || next.title !== prev.title) {
    return "updated";
  }

  return null;
}

function toTaskSnapshot(item: GitHubTaskItem): GitHubTaskSnapshot {
  return {
    state: item.state,
    isDraft: item.isDraft,
    checkState: item.checkState,
    headSha: item.headSha,
    updatedAt: item.updatedAt,
    title: item.title,
  };
}

export function mergeLiveStatusIntoItems(
  items: readonly GitHubTaskItem[],
  liveStatusByItem: Record<string, GitHubTaskStatusSnapshot>,
): GitHubTaskItem[] {
  if (items.length === 0) return [];
  const hasAnyLive = Object.keys(liveStatusByItem).length > 0;
  if (!hasAnyLive) return [...items];

  return items.map((item) => {
    const itemKey = makeGitHubItemKey(item.host, item.owner, item.repo, item.kind, item.number);
    const live = liveStatusByItem[itemKey];
    if (!live) return item;

    const liveIsFresher = compareIsoTimestamps(live.updatedAt, item.updatedAt) >= 0;
    const fillsMissingCheck = item.checkState == null && live.checkState != null;
    if (!liveIsFresher && !fillsMissingCheck) {
      return item;
    }

    if (liveIsFresher) {
      const nextCheckState = live.checkState ?? item.checkState;
      const nextHeadSha = live.headSha ?? item.headSha;
      const nextTitle = live.title || item.title;
      if (
        nextCheckState === item.checkState &&
        live.state === item.state &&
        live.isDraft === item.isDraft &&
        nextHeadSha === item.headSha &&
        live.updatedAt === item.updatedAt &&
        nextTitle === item.title
      ) {
        return item;
      }
      return {
        ...item,
        checkState: nextCheckState,
        state: live.state,
        isDraft: live.isDraft,
        headSha: nextHeadSha,
        updatedAt: live.updatedAt,
        title: nextTitle,
      };
    }

    return {
      ...item,
      checkState: live.checkState,
    };
  });
}

function capRecordEntries<T>(record: Record<string, T>, maxEntries: number): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.length <= maxEntries) return record;
  const excess = keys.length - maxEntries;
  const next: Record<string, T> = {};
  for (let i = excess; i < keys.length; i += 1) {
    const key = keys[i];
    next[key] = record[key];
  }
  return next;
}

function touchRecordKey<T>(
  record: Record<string, T>,
  key: string,
  value: T,
  maxEntries: number,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const existingKey of Object.keys(record)) {
    if (existingKey !== key) {
      next[existingKey] = record[existingKey];
    }
  }
  next[key] = value;
  return capRecordEntries(next, maxEntries);
}

export interface GitHubSyncStoreState {
  knownSnapshotsByScope: Record<string, Record<string, GitHubTaskSnapshot>>;
  deltasByScope: Record<string, Record<string, GitHubTaskDelta>>;
  liveStatusByItem: Record<string, GitHubTaskStatusSnapshot>;
  rateLimitByHost: Record<string, GitHubHostRateLimit>;
  recentMutationByRepo: Record<string, number>;
  lastFocusedRefreshByScope: Record<string, number>;

  recordTaskListSnapshot: (
    scopeKey: string,
    items: readonly GitHubTaskItem[],
    options?: RecordTaskListSnapshotOptions,
  ) => void;
  backfillTaskStatus: (
    host: string,
    owner: string,
    repo: string,
    snapshot: GitHubTaskStatusSnapshot,
    nowIso?: string,
  ) => void;
  recordRateLimit: (
    host: string,
    remaining: number | null,
    resetAt: string | null,
    isRateLimitedError?: boolean,
    nowMs?: number,
  ) => void;
  markRepoMutated: (host: string, owner: string, repo: string, nowMs?: number) => void;
  recordFocusedRefresh: (scopeKey: string, nowMs?: number) => void;
  clearScopeDeltas: (scopeKey: string) => void;
  dismissItemDelta: (scopeKey: string, itemKey: string) => void;
  resetAll: () => void;
}

const INITIAL_DATA_STATE = {
  knownSnapshotsByScope: {} as Record<string, Record<string, GitHubTaskSnapshot>>,
  deltasByScope: {} as Record<string, Record<string, GitHubTaskDelta>>,
  liveStatusByItem: {} as Record<string, GitHubTaskStatusSnapshot>,
  rateLimitByHost: {} as Record<string, GitHubHostRateLimit>,
  recentMutationByRepo: {} as Record<string, number>,
  lastFocusedRefreshByScope: {} as Record<string, number>,
};

export const useGitHubSyncStore = create<GitHubSyncStoreState>((set) => ({
  ...INITIAL_DATA_STATE,

  recordTaskListSnapshot: (scopeKey, items, options) => {
    const nowIso = options?.nowIso ?? new Date().toISOString();
    set((state) => {
      const mergedItems = mergeLiveStatusIntoItems(items, state.liveStatusByItem);
      const nextSnapshots: Record<string, GitHubTaskSnapshot> = {};
      for (const item of mergedItems) {
        const itemKey = makeGitHubItemKey(
          item.host,
          item.owner,
          item.repo,
          item.kind,
          item.number,
        );
        nextSnapshots[itemKey] = toTaskSnapshot(item);
      }

      const prevSnapshots = state.knownSnapshotsByScope[scopeKey];
      const isBaseline = !prevSnapshots || Boolean(options?.resetBaseline);

      const nextKnownByScope = touchRecordKey(
        state.knownSnapshotsByScope,
        scopeKey,
        nextSnapshots,
        MAX_STORED_SCOPES,
      );

      let nextDeltasByScope: Record<string, Record<string, GitHubTaskDelta>>;
      if (isBaseline) {
        if (options?.clearDeltas || options?.resetBaseline) {
          const rest = { ...state.deltasByScope };
          delete rest[scopeKey];
          nextDeltasByScope = rest;
        } else {
          nextDeltasByScope = state.deltasByScope;
        }
      } else {
        const existingScopeDeltas = options?.clearDeltas
          ? {}
          : (state.deltasByScope[scopeKey] ?? {});
        const nextScopeDeltas: Record<string, GitHubTaskDelta> = {};

        // Carry over prior undismissed deltas for items still present in this scope.
        for (const [itemKey, delta] of Object.entries(existingScopeDeltas)) {
          if (Object.prototype.hasOwnProperty.call(nextSnapshots, itemKey)) {
            nextScopeDeltas[itemKey] = delta;
          }
        }

        for (const [itemKey, nextSnap] of Object.entries(nextSnapshots)) {
          const prevSnap = prevSnapshots[itemKey];
          if (!prevSnap) {
            nextScopeDeltas[itemKey] = { kind: "new", detectedAt: nowIso };
          } else {
            const deltaKind = classifyTaskDelta(prevSnap, nextSnap);
            if (deltaKind) {
              nextScopeDeltas[itemKey] = { kind: deltaKind, detectedAt: nowIso };
            }
          }
        }

        if (Object.keys(nextScopeDeltas).length > 0) {
          nextDeltasByScope = touchRecordKey(
            state.deltasByScope,
            scopeKey,
            nextScopeDeltas,
            MAX_STORED_SCOPES,
          );
        } else {
          const rest = { ...state.deltasByScope };
          delete rest[scopeKey];
          nextDeltasByScope = rest;
        }
      }

      // Prune deltas for any scopes evicted by MAX_STORED_SCOPES.
      const prunedDeltasByScope: Record<string, Record<string, GitHubTaskDelta>> = {};
      for (const key of Object.keys(nextDeltasByScope)) {
        if (Object.prototype.hasOwnProperty.call(nextKnownByScope, key)) {
          prunedDeltasByScope[key] = nextDeltasByScope[key];
        }
      }

      return {
        knownSnapshotsByScope: nextKnownByScope,
        deltasByScope: prunedDeltasByScope,
      };
    });
  },

  backfillTaskStatus: (host, owner, repo, snapshot, nowIso) => {
    const detectedAt = nowIso ?? new Date().toISOString();
    const itemKey = makeGitHubItemKey(host, owner, repo, snapshot.kind, snapshot.number);

    set((state) => {
      const existingLive = state.liveStatusByItem[itemKey];
      const sameHeadSha =
        existingLive != null &&
        existingLive.headSha != null &&
        snapshot.headSha != null &&
        existingLive.headSha === snapshot.headSha;

      const effectiveSnapshot: GitHubTaskStatusSnapshot =
        snapshot.checkState == null && sameHeadSha && existingLive.checkState != null
          ? {
              ...snapshot,
              checkState: existingLive.checkState,
              checks: snapshot.checks.length > 0 ? snapshot.checks : existingLive.checks,
            }
          : snapshot;

      const nextLiveStatusByItem = touchRecordKey(
        state.liveStatusByItem,
        itemKey,
        effectiveSnapshot,
        MAX_STORED_LIVE_STATUSES,
      );

      let knownChanged = false;
      let deltasChanged = false;
      const nextKnownByScope: Record<string, Record<string, GitHubTaskSnapshot>> = {
        ...state.knownSnapshotsByScope,
      };
      const nextDeltasByScope: Record<string, Record<string, GitHubTaskDelta>> = {
        ...state.deltasByScope,
      };

      for (const [scopeKey, scopeSnapshots] of Object.entries(state.knownSnapshotsByScope)) {
        const prevSnap = scopeSnapshots[itemKey];
        if (!prevSnap) continue;

        const nextSnap: GitHubTaskSnapshot = {
          state: effectiveSnapshot.state,
          isDraft: effectiveSnapshot.isDraft,
          checkState: effectiveSnapshot.checkState ?? prevSnap.checkState,
          headSha: effectiveSnapshot.headSha ?? prevSnap.headSha,
          updatedAt:
            compareIsoTimestamps(effectiveSnapshot.updatedAt, prevSnap.updatedAt) >= 0
              ? effectiveSnapshot.updatedAt
              : prevSnap.updatedAt,
          title: effectiveSnapshot.title || prevSnap.title,
        };

        const deltaKind = classifyTaskDelta(prevSnap, nextSnap);
        const snapDiffers =
          nextSnap.state !== prevSnap.state ||
          nextSnap.isDraft !== prevSnap.isDraft ||
          nextSnap.checkState !== prevSnap.checkState ||
          nextSnap.headSha !== prevSnap.headSha ||
          nextSnap.updatedAt !== prevSnap.updatedAt ||
          nextSnap.title !== prevSnap.title;

        if (snapDiffers) {
          knownChanged = true;
          nextKnownByScope[scopeKey] = {
            ...scopeSnapshots,
            [itemKey]: nextSnap,
          };
        }

        if (deltaKind) {
          deltasChanged = true;
          nextDeltasByScope[scopeKey] = {
            ...(state.deltasByScope[scopeKey] ?? {}),
            [itemKey]: { kind: deltaKind, detectedAt },
          };
        }
      }

      return {
        liveStatusByItem: nextLiveStatusByItem,
        knownSnapshotsByScope: knownChanged ? nextKnownByScope : state.knownSnapshotsByScope,
        deltasByScope: deltasChanged ? nextDeltasByScope : state.deltasByScope,
      };
    });
  },

  recordRateLimit: (host, remaining, resetAt, isRateLimitedError = false, nowMs = Date.now()) => {
    const hostKey = host.trim().toLowerCase();
    if (!hostKey) return;

    set((state) => {
      const existing = state.rateLimitByHost[hostKey];
      if (remaining == null && resetAt == null && !isRateLimitedError) {
        return state;
      }

      const parsedResetMs = resetAt ? Date.parse(resetAt) : Number.NaN;
      const validFutureResetMs =
        !Number.isNaN(parsedResetMs) && parsedResetMs > nowMs ? parsedResetMs : null;

      const previousLimitExpired = existing?.backoffUntilMs != null && existing.backoffUntilMs <= nowMs;
      let nextRemaining = remaining ?? (previousLimitExpired ? null : existing?.remaining ?? null);
      let nextResetAt = resetAt ?? existing?.resetAt ?? null;
      let nextBackoffUntilMs: number | null =
        existing?.backoffUntilMs != null && existing.backoffUntilMs > nowMs
          ? existing.backoffUntilMs
          : null;

      if (isRateLimitedError) {
        nextRemaining = remaining ?? 0;
        nextBackoffUntilMs = validFutureResetMs ?? nowMs + DEFAULT_RATE_LIMIT_BACKOFF_MS;
      } else if (remaining != null && remaining <= GITHUB_RATE_LIMIT_PAUSE_THRESHOLD) {
        nextBackoffUntilMs = validFutureResetMs ?? nowMs + DEFAULT_RATE_LIMIT_BACKOFF_MS;
      } else if (remaining != null && remaining > GITHUB_RATE_LIMIT_PAUSE_THRESHOLD) {
        nextBackoffUntilMs = null;
        nextResetAt = resetAt;
      }

      return {
        rateLimitByHost: {
          ...state.rateLimitByHost,
          [hostKey]: {
            remaining: nextRemaining,
            resetAt: nextResetAt,
            backoffUntilMs: nextBackoffUntilMs,
          },
        },
      };
    });
  },

  markRepoMutated: (host, owner, repo, nowMs = Date.now()) => {
    const repoKey = makeGitHubRepoKey(host, owner, repo);
    set((state) => ({
      recentMutationByRepo: {
        ...state.recentMutationByRepo,
        [repoKey]: nowMs,
      },
    }));
  },

  recordFocusedRefresh: (scopeKey, nowMs = Date.now()) => {
    set((state) => ({
      lastFocusedRefreshByScope: touchRecordKey(
        state.lastFocusedRefreshByScope,
        scopeKey,
        nowMs,
        MAX_STORED_SCOPES * 2,
      ),
    }));
  },

  clearScopeDeltas: (scopeKey) => {
    set((state) => {
      if (!Object.prototype.hasOwnProperty.call(state.deltasByScope, scopeKey)) {
        return state;
      }
      const next = { ...state.deltasByScope };
      delete next[scopeKey];
      return { deltasByScope: next };
    });
  },

  dismissItemDelta: (scopeKey, itemKey) => {
    set((state) => {
      const scopeDeltas = state.deltasByScope[scopeKey];
      if (!scopeDeltas || !Object.prototype.hasOwnProperty.call(scopeDeltas, itemKey)) {
        return state;
      }
      const nextScopeDeltas = { ...scopeDeltas };
      delete nextScopeDeltas[itemKey];
      const nextDeltasByScope = { ...state.deltasByScope };
      if (Object.keys(nextScopeDeltas).length === 0) {
        delete nextDeltasByScope[scopeKey];
      } else {
        nextDeltasByScope[scopeKey] = nextScopeDeltas;
      }
      return { deltasByScope: nextDeltasByScope };
    });
  },

  resetAll: () => {
    set(() => ({
      knownSnapshotsByScope: {},
      deltasByScope: {},
      liveStatusByItem: {},
      rateLimitByHost: {},
      recentMutationByRepo: {},
      lastFocusedRefreshByScope: {},
    }));
  },
}));
