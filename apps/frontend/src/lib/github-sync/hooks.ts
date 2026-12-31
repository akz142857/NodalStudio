import { useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import {
  githubGetTaskDetail,
  githubGetTaskStatus,
  githubListTasks,
  parseGitHubError,
  type GitHubErrorCode,
  type GitHubTaskDetail,
  type GitHubTaskItem,
  type GitHubTaskKind,
  type GitHubTaskListResponse,
  type GitHubTaskStatusSnapshot,
  type ParsedGitHubError,
  type TaskStatusInput,
} from "../../platform/github";
import {
  computeAdaptiveIntervalMs,
  getUserIdleMs,
  GITHUB_SYNC_FOCUS_THROTTLE_MS,
  isDocumentHidden,
  isRateLimitStatePaused,
  isRecentlyMutated,
  subscribeUserActivity,
} from "./cadence";
import { checkTone } from "./checks";
import {
  displayCheckState,
  mergeLiveStatusIntoItems,
  normalizeGitHubCheckTone,
  useGitHubSyncStore,
  type GitHubTaskDelta,
} from "./delta-store";
import {
  githubKeys,
  liveStatusKey,
  makeGitHubItemKey,
  makeGitHubListScopeKey,
  makeGitHubRepoKey,
} from "./query-keys";

const EMPTY_DELTAS: Record<string, GitHubTaskDelta> = {};
const EMPTY_ITEMS: GitHubTaskItem[] = [];
let githubSyncRevision = 0;
// Detail and status use independent queries. Their timestamps can be identical
// across a rerun, so compare request starts within each account and PR.
let nextCheckRequestId = 0;

const FALLBACK_INERT_QUERY_CLIENT = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      enabled: false,
    },
  },
});

export function useOptionalQueryClient(): QueryClient | undefined {
  return useContext(QueryClientContext);
}

const NON_RETRYABLE_ERROR_CODES = new Set<GitHubErrorCode>([
  "unauthenticated",
  "sso_required",
  "forbidden",
  "not_found",
  "rate_limited",
  "validation",
  "offline",
  "oauth_unconfigured",
  "cache_miss",
]);

function shouldRetryGitHubQuery(
  queryClient: QueryClient,
  failureCount: number,
  error: unknown,
): boolean {
  const defaultRetry = queryClient.getDefaultOptions().queries?.retry;
  if (defaultRetry === false) return false;
  const maxRetries = typeof defaultRetry === "number" ? defaultRetry : 1;
  if (failureCount >= maxRetries) return false;
  const parsed = parseGitHubError(error);
  return !NON_RETRYABLE_ERROR_CODES.has(parsed.code);
}

function detailToStatusSnapshot(detail: GitHubTaskDetail, seed = false): GitHubTaskStatusSnapshot {
  const verified = detail.item.kind === "pr" ? !seed && detail.item.checkState != null && detail.item.checkState !== "unknown" : undefined;
  return {
    kind: detail.item.kind,
    number: detail.item.number,
    title: detail.item.title,
    state: detail.item.state,
    isDraft: detail.item.isDraft,
    assignees: detail.item.assignees,
    requestedReviewers: detail.item.requestedReviewers,
    checkState: detail.item.checkState,
    checksVerified: verified,
    // fetchedAt belongs to the primary PR request. The separate checks have
    // only finished revalidating when the detail request resolves.
    checksSyncedAt: verified ? new Date().toISOString() : undefined,
    checks: detail.checks,
    headSha: detail.item.headSha,
    updatedAt: detail.item.updatedAt,
    fetchedAt: detail.fetchedAt,
    fromCache: detail.fromCache,
    rateLimitRemaining: null,
    rateLimitResetAt: null,
  };
}

function withDetailChecks(detail: GitHubTaskDetail, live: GitHubTaskStatusSnapshot): GitHubTaskDetail {
  const sameHead = Boolean(live.headSha && live.headSha === detail.item.headSha);
  if (sameHead && detail.item.checkState === live.checkState && detail.checks === live.checks) return detail;
  return {
    ...detail,
    item: { ...detail.item, checkState: sameHead ? live.checkState : "unknown" },
    checks: sameHead ? live.checks : [],
  };
}

// A mounted observer may finish first. Keep listening for subsequent reruns
// from other views without replacing discussion text or merge evidence.
export function useLiveCheckResult(itemKey: string, snapshot?: GitHubTaskStatusSnapshot) {
  const live = useGitHubSyncStore(state => state.liveStatusByItem[itemKey]);
  return useMemo(() => {
    if (!snapshot || live?.checkRequestId == null || snapshot.kind !== "pr" || snapshot.number !== live.number) return snapshot;
    if (snapshot.headSha !== live.headSha || snapshot.state !== live.state) return live;
    return {
      ...snapshot, checkState: live.checkState, checks: live.checks, checksVerified: live.checksVerified,
      checksError: live.checksError, checksSyncedAt: live.checksSyncedAt,
    };
  }, [snapshot, live]);
}

export async function refreshDeliveryChecks(input: TaskStatusInput, signal: AbortSignal) {
  const id = ++nextCheckRequestId;
  const snapshot = await githubGetTaskStatus({ ...input, includeChecks: true, forceRefresh: true });
  signal.throwIfAborted();
  if (snapshot.kind !== "pr" || snapshot.number !== input.number) return snapshot;
  return useGitHubSyncStore.getState().backfillTaskStatus(
    input.host, input.owner, input.repo, snapshot, undefined, input.accountId, { id },
  ) ?? snapshot;
}

function useThrottledFocusSync(
  enabled: boolean,
  hostKey: string,
  throttleKey: string,
  queryClient: QueryClient,
  queryKey: readonly unknown[],
): void {
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;

    const handleResume = () => {
      if (isDocumentHidden()) return;
      const store = useGitHubSyncStore.getState();
      if (isRateLimitStatePaused(store.rateLimitByHost[hostKey])) return;

      const now = Date.now();
      const last = store.lastFocusedRefreshByScope[throttleKey] ?? 0;
      if (now - last < GITHUB_SYNC_FOCUS_THROTTLE_MS) return;

      store.recordFocusedRefresh(throttleKey, now);
      void queryClient.invalidateQueries({ queryKey, exact: true });
    };

    window.addEventListener("focus", handleResume);
    window.addEventListener("online", handleResume);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleResume);
    }

    return () => {
      window.removeEventListener("focus", handleResume);
      window.removeEventListener("online", handleResume);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleResume);
      }
    };
  }, [enabled, hostKey, throttleKey, queryClient, queryKey]);
}

// ---------------------------------------------------------------------------
// useGitHubTaskListSync
// ---------------------------------------------------------------------------

export interface UseGitHubTaskListSyncOptions {
  host: string | null | undefined;
  owner: string | null | undefined;
  repo: string | null | undefined;
  accountId?: string | null;
  filter: string;
  state: "open" | "closed" | "all";
  query?: string | null;
  page?: number;
  perPage?: number;
  enabled?: boolean;
  visible?: boolean;
  seedFromCache?: boolean;
}

export interface UseGitHubTaskListSyncResult {
  data: GitHubTaskListResponse | undefined;
  items: GitHubTaskItem[];
  isLoading: boolean;
  isFetching: boolean;
  error: Error | null;
  parsedError: ParsedGitHubError | null;
  deltas: Record<string, GitHubTaskDelta>;
  changedCount: number;
  isRateLimitPaused: boolean;
  lastSyncedAt: string | null;
  refreshNow: () => Promise<void>;
  clearDeltas: () => void;
  dismissDelta: (itemKey: string) => void;
}

export function useGitHubTaskListSync(
  options: UseGitHubTaskListSyncOptions,
): UseGitHubTaskListSyncResult {
  const ctxClient = useOptionalQueryClient();
  const effectiveClient = ctxClient ?? FALLBACK_INERT_QUERY_CLIENT;
  const safeHost = options.host ?? "";
  const safeOwner = options.owner ?? "";
  const safeRepo = options.repo ?? "";
  const accountId = options.accountId ?? null;
  const queryText = options.query ?? null;
  const page = options.page ?? 1;
  const perPage = options.perPage ?? 30;
  const visible = options.visible ?? true;
  const seedFromCache = options.seedFromCache ?? true;
  const hasRepo = Boolean(safeHost && safeOwner && safeRepo);
  const isEnabled = Boolean(ctxClient) && Boolean(options.enabled ?? true) && hasRepo;

  const hostKey = safeHost.trim().toLowerCase();
  const repoKey = useMemo(
    () => makeGitHubRepoKey(safeHost, safeOwner, safeRepo),
    [safeHost, safeOwner, safeRepo],
  );
  const scopeKey = useMemo(
    () =>
      makeGitHubListScopeKey({
        host: safeHost,
        owner: safeOwner,
        repo: safeRepo,
        accountId,
        filter: options.filter,
        state: options.state,
        query: queryText,
        page,
        perPage,
      }),
    [safeHost, safeOwner, safeRepo, accountId, options.filter, options.state, queryText, page, perPage],
  );
  const queryKey = useMemo(
    () =>
      githubKeys.taskList({
        host: safeHost,
        owner: safeOwner,
        repo: safeRepo,
        accountId,
        filter: options.filter,
        state: options.state,
        query: queryText,
        page,
        perPage,
      }),
    [safeHost, safeOwner, safeRepo, accountId, options.filter, options.state, queryText, page, perPage],
  );

  const manualRefreshRef = useRef(false);

  useEffect(() => {
    if (!isEnabled) return;
    return subscribeUserActivity();
  }, [isEnabled]);

  // Local-First cold seed: populate cache immediately from SQLite without network.
  useEffect(() => {
    if (!isEnabled || !seedFromCache) return;
    if (effectiveClient.getQueryData<GitHubTaskListResponse>(queryKey) !== undefined) {
      return;
    }

    let cancelled = false;
    const revision = githubSyncRevision;
    void githubListTasks({
      host: safeHost,
      owner: safeOwner,
      repo: safeRepo,
      accountId,
      filter: options.filter,
      state: options.state,
      query: queryText,
      page,
      perPage,
      cacheOnly: true,
      background: true,
    })
      .then((cached) => {
        if (cancelled || revision !== githubSyncRevision) return;
        if (effectiveClient.getQueryData<GitHubTaskListResponse>(queryKey) !== undefined) {
          return;
        }
        effectiveClient.setQueryData<GitHubTaskListResponse>(queryKey, cached, { updatedAt: 1 });
        useGitHubSyncStore.getState().recordTaskListSnapshot(scopeKey, cached.items, { accountId });
      })
      .catch(() => {
        // Silent fallback on cache_miss or transient local cache read issues;
        // the primary useQuery call handles network fetch and error surfacing.
      });

    return () => {
      cancelled = true;
    };
  }, [
    isEnabled,
    seedFromCache,
    effectiveClient,
    queryKey,
    scopeKey,
    safeHost,
    safeOwner,
    safeRepo,
    accountId,
    options.filter,
    options.state,
    queryText,
    page,
    perPage,
  ]);

  const queryResult = useQuery<GitHubTaskListResponse, Error>(
    {
      queryKey,
      enabled: isEnabled,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: (failureCount, err) => shouldRetryGitHubQuery(effectiveClient, failureCount, err),
      queryFn: async ({ signal }) => {
        const isManual = manualRefreshRef.current;
        manualRefreshRef.current = false;
        try {
          const response = await githubListTasks({
            host: safeHost,
            owner: safeOwner,
            repo: safeRepo,
            accountId,
            filter: options.filter,
            state: options.state,
            query: queryText,
            page,
            perPage,
            forceRefresh: isManual,
            background: !isManual,
          });
          signal.throwIfAborted();
          const store = useGitHubSyncStore.getState();
          store.recordRateLimit(
            safeHost,
            response.rateLimitRemaining,
            response.rateLimitResetAt,
            false,
          );
          store.recordTaskListSnapshot(scopeKey, response.items, { accountId });
          return response;
        } catch (err) {
          const parsed = parseGitHubError(err);
          if (!signal.aborted && parsed.code === "rate_limited") {
            useGitHubSyncStore.getState().recordRateLimit(safeHost, 0, null, true);
          }
          throw err instanceof Error ? err : new Error(String(err));
        }
      },
      refetchInterval: (query) => {
        const store = useGitHubSyncStore.getState();
        const rateLimit = store.rateLimitByHost[hostKey];
        const lastMutationMs = store.recentMutationByRepo[repoKey];
        const rawItems = query.state.data?.items ?? EMPTY_ITEMS;
        const merged = mergeLiveStatusIntoItems(rawItems, store.liveStatusByItem, accountId);
        const hasPendingCi = merged.some(
          (item) => normalizeGitHubCheckTone(item.checkState) === "pending",
        );

        return computeAdaptiveIntervalMs({
          enabled: isEnabled,
          visible,
          documentHidden: isDocumentHidden(),
          hasPendingCi,
          recentlyMutated: isRecentlyMutated(lastMutationMs),
          idleMs: getUserIdleMs(),
          rateLimitRemaining: rateLimit?.remaining ?? null,
          backoffUntilMs: rateLimit?.backoffUntilMs ?? null,
        });
      },
    },
    effectiveClient,
  );

  // Silent throttled revalidation when a mounted panel transitions from hidden -> visible.
  const prevVisibleRef = useRef(visible);
  useEffect(() => {
    const justBecameVisible = visible && !prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (!justBecameVisible || !isEnabled || isDocumentHidden()) return;
    const store = useGitHubSyncStore.getState();
    if (isRateLimitStatePaused(store.rateLimitByHost[hostKey])) return;
    const now = Date.now();
    const lastFocus = store.lastFocusedRefreshByScope[scopeKey] ?? 0;
    const dataUpdatedAt = effectiveClient.getQueryState(queryKey)?.dataUpdatedAt ?? 0;
    const lastSync = Math.max(lastFocus, dataUpdatedAt);
    if (now - lastSync < GITHUB_SYNC_FOCUS_THROTTLE_MS) return;
    store.recordFocusedRefresh(scopeKey, now);
    void effectiveClient.invalidateQueries({ queryKey, exact: true });
  }, [visible, isEnabled, hostKey, scopeKey, effectiveClient, queryKey]);

  useThrottledFocusSync(isEnabled, hostKey, scopeKey, effectiveClient, queryKey);

  const liveStatusByItem = useGitHubSyncStore((s) => s.liveStatusByItem);
  const deltas = useGitHubSyncStore((s) => s.deltasByScope[scopeKey] ?? EMPTY_DELTAS);
  const rateLimit = useGitHubSyncStore((s) => s.rateLimitByHost[hostKey]);

  const rawItems = queryResult.data?.items;
  const items = useMemo(
    () => (rawItems ? mergeLiveStatusIntoItems(rawItems, liveStatusByItem, accountId) : EMPTY_ITEMS),
    [rawItems, liveStatusByItem, accountId],
  );

  const parsedError = useMemo(
    () => (queryResult.error ? parseGitHubError(queryResult.error) : null),
    [queryResult.error],
  );

  const changedCount = useMemo(() => Object.keys(deltas).length, [deltas]);
  const isRateLimitPaused = isRateLimitStatePaused(rateLimit);
  const lastSyncedAt = queryResult.data?.fetchedAt ?? null;

  const { refetch } = queryResult;
  const refreshNow = useCallback(async () => {
    manualRefreshRef.current = true;
    await refetch();
  }, [refetch]);

  const clearDeltas = useCallback(() => {
    useGitHubSyncStore.getState().clearScopeDeltas(scopeKey);
  }, [scopeKey]);

  const dismissDelta = useCallback(
    (itemKey: string) => {
      useGitHubSyncStore.getState().dismissItemDelta(scopeKey, itemKey);
    },
    [scopeKey],
  );

  return {
    data: queryResult.data,
    items,
    isLoading: queryResult.isLoading,
    isFetching: queryResult.isFetching,
    error: queryResult.error,
    parsedError,
    deltas,
    changedCount,
    isRateLimitPaused,
    lastSyncedAt,
    refreshNow,
    clearDeltas,
    dismissDelta,
  };
}

// ---------------------------------------------------------------------------
// useGitHubTaskDetailSync
// ---------------------------------------------------------------------------

export interface UseGitHubTaskDetailSyncOptions {
  host: string | null | undefined;
  owner: string | null | undefined;
  repo: string | null | undefined;
  accountId?: string | null;
  kind: GitHubTaskKind | null | undefined;
  number: number | null | undefined;
  enabled?: boolean;
  seedFromCache?: boolean;
}

export interface UseGitHubTaskDetailSyncResult {
  data: GitHubTaskDetail | undefined;
  isLoading: boolean;
  isFetching: boolean;
  error: Error | null;
  parsedError: ParsedGitHubError | null;
  refreshNow: () => Promise<void>;
}

export function useGitHubTaskDetailSync(
  options: UseGitHubTaskDetailSyncOptions,
): UseGitHubTaskDetailSyncResult {
  const ctxClient = useOptionalQueryClient();
  const effectiveClient = ctxClient ?? FALLBACK_INERT_QUERY_CLIENT;
  const safeHost = options.host ?? "";
  const safeOwner = options.owner ?? "";
  const safeRepo = options.repo ?? "";
  const safeKind: GitHubTaskKind = options.kind ?? "issue";
  const safeNumber = options.number ?? 0;
  const accountId = options.accountId ?? null;
  const seedFromCache = options.seedFromCache ?? true;
  const hasTarget = Boolean(
    safeHost && safeOwner && safeRepo && options.kind && options.number != null && options.number > 0,
  );
  const isEnabled = Boolean(ctxClient) && Boolean(options.enabled ?? true) && hasTarget;

  const queryKey = useMemo(
    () =>
      githubKeys.taskDetail({
        host: safeHost,
        owner: safeOwner,
        repo: safeRepo,
        accountId,
        kind: safeKind,
        number: safeNumber,
      }),
    [safeHost, safeOwner, safeRepo, accountId, safeKind, safeNumber],
  );

  const manualRefreshRef = useRef(false);

  // Local-First cold seed for task detail.
  useEffect(() => {
    if (!isEnabled || !seedFromCache) return;
    if (effectiveClient.getQueryData<GitHubTaskDetail>(queryKey) !== undefined) {
      return;
    }

    let cancelled = false;
    const revision = githubSyncRevision;
    void githubGetTaskDetail({
      host: safeHost,
      owner: safeOwner,
      repo: safeRepo,
      kind: safeKind,
      number: safeNumber,
      accountId,
      cacheOnly: true,
      background: true,
    })
      .then((cached) => {
        if (cancelled || revision !== githubSyncRevision) return;
        if (effectiveClient.getQueryData<GitHubTaskDetail>(queryKey) !== undefined) {
          return;
        }
        // The detail screen renders individual job conclusions as well as the list aggregate.
        // Keep the cached links accessible without showing an unverified pass.
        const seed = cached.item.kind === "pr" ? {
          ...cached,
          item: { ...cached.item, checkState: "unknown" },
          checks: cached.checks.map(check => checkTone(check) === "success" ? { ...check, conclusion: null } : check),
        } : cached;
        effectiveClient.setQueryData<GitHubTaskDetail>(queryKey, seed, { updatedAt: 1 });
        useGitHubSyncStore
          .getState()
          .backfillTaskStatus(safeHost, safeOwner, safeRepo, detailToStatusSnapshot(seed, true), undefined, accountId);
      })
      .catch(() => {
        // Silent fallback on cache_miss.
      });

    return () => {
      cancelled = true;
    };
  }, [isEnabled, seedFromCache, effectiveClient, queryKey, safeHost, safeOwner, safeRepo, safeKind, safeNumber, accountId]);

  const queryResult = useQuery<GitHubTaskDetail, Error>(
    {
      queryKey,
      enabled: isEnabled,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: (failureCount, err) => shouldRetryGitHubQuery(effectiveClient, failureCount, err),
      queryFn: async ({ signal }) => {
        const isManual = manualRefreshRef.current;
        manualRefreshRef.current = false;
        try {
          const request = safeKind === "pr" ? { id: ++nextCheckRequestId } : undefined;
          const detail = await githubGetTaskDetail({
            host: safeHost,
            owner: safeOwner,
            repo: safeRepo,
            kind: safeKind,
            number: safeNumber,
            accountId,
            forceRefresh: isManual,
            background: !isManual,
          });
          signal.throwIfAborted();
          const newer = useGitHubSyncStore
            .getState()
            .backfillTaskStatus(safeHost, safeOwner, safeRepo, detailToStatusSnapshot(detail), undefined, accountId, request);
          return newer ? withDetailChecks(detail, newer) : detail;
        } catch (err) {
          const parsed = parseGitHubError(err);
          if (!signal.aborted && parsed.code === "rate_limited") {
            useGitHubSyncStore.getState().recordRateLimit(safeHost, 0, null, true);
          }
          throw err instanceof Error ? err : new Error(String(err));
        }
      },
    },
    effectiveClient,
  );

  const parsedError = useMemo(
    () => (queryResult.error ? parseGitHubError(queryResult.error) : null),
    [queryResult.error],
  );

  const { refetch } = queryResult;
  const refreshNow = useCallback(async () => {
    manualRefreshRef.current = true;
    await refetch();
  }, [refetch]);

  const itemKey = liveStatusKey(makeGitHubItemKey(safeHost, safeOwner, safeRepo, safeKind, safeNumber), accountId);
  const live = useGitHubSyncStore(state => isEnabled && safeKind === "pr" ? state.liveStatusByItem[itemKey] : undefined);
  const data = useMemo(() => queryResult.data && live?.checkRequestId != null
    ? withDetailChecks(queryResult.data, live) : queryResult.data, [queryResult.data, live]);
  return {
    data,
    isLoading: queryResult.isLoading,
    isFetching: queryResult.isFetching,
    error: queryResult.error,
    parsedError,
    refreshNow,
  };
}

// ---------------------------------------------------------------------------
// useGitHubTaskStatusSync
// ---------------------------------------------------------------------------

export interface UseGitHubTaskStatusSyncOptions {
  host: string | null | undefined;
  owner: string | null | undefined;
  repo: string | null | undefined;
  accountId?: string | null;
  kind: GitHubTaskKind | null | undefined;
  number: number | null | undefined;
  enabled?: boolean;
  visible?: boolean;
  seedFromCache?: boolean;
  cacheOnly?: boolean;
  pollChecks?: boolean;
}

export interface UseGitHubTaskStatusSyncResult {
  data: GitHubTaskStatusSnapshot | undefined;
  isLoading: boolean;
  isFetching: boolean;
  error: Error | null;
  parsedError: ParsedGitHubError | null;
  isRateLimitPaused: boolean;
  lastSyncedAt: string | null;
  refreshNow: () => Promise<void>;
}

export function useGitHubTaskStatusSync(
  options: UseGitHubTaskStatusSyncOptions,
): UseGitHubTaskStatusSyncResult {
  const ctxClient = useOptionalQueryClient();
  const effectiveClient = ctxClient ?? FALLBACK_INERT_QUERY_CLIENT;
  const safeHost = options.host ?? "";
  const safeOwner = options.owner ?? "";
  const safeRepo = options.repo ?? "";
  const safeKind: GitHubTaskKind = options.kind ?? "pr";
  const safeNumber = options.number ?? 0;
  const accountId = options.accountId ?? null;
  const visible = options.visible ?? true;
  const seedFromCache = options.seedFromCache ?? true;
  const hasTarget = Boolean(
    safeHost && safeOwner && safeRepo && options.kind && options.number != null && options.number > 0,
  );
  const canReadCache = Boolean(ctxClient) && Boolean(options.enabled ?? true) && hasTarget;
  const cacheOnly = options.cacheOnly ?? false;
  const pollChecks = options.pollChecks ?? false;
  const isEnabled = canReadCache && !cacheOnly;

  const hostKey = safeHost.trim().toLowerCase();
  const repoKey = useMemo(
    () => makeGitHubRepoKey(safeHost, safeOwner, safeRepo),
    [safeHost, safeOwner, safeRepo],
  );
  const itemKey = useMemo(
    () => liveStatusKey(makeGitHubItemKey(safeHost, safeOwner, safeRepo, safeKind, safeNumber), accountId),
    [safeHost, safeOwner, safeRepo, safeKind, safeNumber, accountId],
  );
  const queryKey = useMemo(
    () => {
      const key = githubKeys.taskStatus({
        host: safeHost,
        owner: safeOwner,
        repo: safeRepo,
        accountId,
        kind: safeKind,
        number: safeNumber,
      });
      return pollChecks ? [...key, "poll-checks"] as const : key;
    },
    [safeHost, safeOwner, safeRepo, accountId, safeKind, safeNumber, pollChecks],
  );

  const manualRefreshRef = useRef(false);

  useEffect(() => {
    if (!isEnabled) return;
    return subscribeUserActivity();
  }, [isEnabled]);

  // Local-First cold seed for lightweight status snapshot.
  useEffect(() => {
    if (!canReadCache || !seedFromCache) return;
    if (effectiveClient.getQueryData<GitHubTaskStatusSnapshot>(queryKey) !== undefined) {
      return;
    }

    let cancelled = false;
    const revision = githubSyncRevision;
    void githubGetTaskStatus({
      host: safeHost,
      owner: safeOwner,
      repo: safeRepo,
      kind: safeKind,
      number: safeNumber,
      accountId,
      includeChecks: safeKind === "pr",
      cacheOnly: true,
      background: true,
    })
      .then((cached) => {
        if (cancelled || revision !== githubSyncRevision) return;
        if (effectiveClient.getQueryData<GitHubTaskStatusSnapshot>(queryKey) !== undefined) {
          return;
        }
        const seed = safeKind === "pr" ? { ...cached, checksVerified: false, checkState: "unknown" } : cached;
        effectiveClient.setQueryData<GitHubTaskStatusSnapshot>(queryKey, seed, { updatedAt: 1 });
        useGitHubSyncStore
          .getState()
          .backfillTaskStatus(safeHost, safeOwner, safeRepo, seed, undefined, accountId);
      })
      .catch(() => {
        // Silent fallback on cache_miss.
      });

    return () => {
      cancelled = true;
    };
  }, [canReadCache, seedFromCache, effectiveClient, queryKey, safeHost, safeOwner, safeRepo, safeKind, safeNumber, accountId]);

  const queryResult = useQuery<GitHubTaskStatusSnapshot, Error>(
    {
      queryKey,
      enabled: isEnabled,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: (failureCount, err) => shouldRetryGitHubQuery(effectiveClient, failureCount, err),
      queryFn: async ({ signal }) => {
        const isManual = manualRefreshRef.current;
        manualRefreshRef.current = false;

        const store = useGitHubSyncStore.getState();
        const cached =
          store.liveStatusByItem[itemKey] ??
          effectiveClient.getQueryData<GitHubTaskStatusSnapshot>(queryKey);
        const knownHeadSha = cached?.headSha ?? null;
        const cachedTone = normalizeGitHubCheckTone(cached ? displayCheckState(cached) : null);
        const includeChecks =
          safeKind === "pr" &&
          (pollChecks || isManual || !cachedTone || cachedTone === "unknown" || cachedTone === "pending");

        try {
          const requestId = safeKind === "pr" ? ++nextCheckRequestId : undefined;
          const snapshot = await githubGetTaskStatus({
            host: safeHost,
            owner: safeOwner,
            repo: safeRepo,
            kind: safeKind,
            number: safeNumber,
            accountId,
            knownHeadSha,
            includeChecks,
            forceRefresh: isManual,
            background: !isManual,
          });

          signal.throwIfAborted();
          const latestStore = useGitHubSyncStore.getState();
          // Another view can have refreshed this head while the metadata request was in flight.
          const evidence = latestStore.liveStatusByItem[itemKey] ?? cached;
          const sameHeadSha = evidence?.headSha != null && evidence.headSha === snapshot.headSha;
          const latestTone = sameHeadSha && normalizeGitHubCheckTone(displayCheckState(evidence));
          const metadataOnly = !includeChecks && sameHeadSha && !snapshot.checksSyncedAt && !snapshot.checksError
            && snapshot.checksVerified !== false && snapshot.checkState == null;
          const effectiveSnapshot: GitHubTaskStatusSnapshot = snapshot.checksError && sameHeadSha && evidence.checksSyncedAt
            ? { ...snapshot, checks: evidence.checks, checkState: "unknown", checksVerified: false, checksSyncedAt: evidence.checksSyncedAt }
            : metadataOnly && latestTone && latestTone !== "unknown"
              ? {
                  ...snapshot,
                  checkState: evidence.checkState,
                  checks: evidence.checks,
                  checksVerified: evidence.checksVerified ?? !evidence.fromCache,
                  checksSyncedAt: evidence.checksSyncedAt,
                }
              : snapshot;

          const checksRateLimited = parseGitHubError(effectiveSnapshot.checksError).code === "rate_limited";
          latestStore.recordRateLimit(
            safeHost,
            checksRateLimited ? 0 : effectiveSnapshot.rateLimitRemaining,
            checksRateLimited ? null : effectiveSnapshot.rateLimitResetAt,
            checksRateLimited,
          );
          const newer = latestStore.backfillTaskStatus(
            safeHost, safeOwner, safeRepo, effectiveSnapshot, undefined, accountId,
            requestId == null ? undefined : { id: requestId, metadataOnly },
          );
          return newer ?? effectiveSnapshot;
        } catch (err) {
          const parsed = parseGitHubError(err);
          if (!signal.aborted && parsed.code === "rate_limited") {
            useGitHubSyncStore.getState().recordRateLimit(safeHost, 0, null, true);
          }
          throw err instanceof Error ? err : new Error(String(err));
        }
      },
      refetchInterval: (query) => {
        const store = useGitHubSyncStore.getState();
        const rateLimit = store.rateLimitByHost[hostKey];
        const lastMutationMs = store.recentMutationByRepo[repoKey];
        const snap = query.state.data ?? store.liveStatusByItem[itemKey];
        const hasPendingCi = Boolean(snap?.checksError) || normalizeGitHubCheckTone(snap?.checkState ?? null) === "pending";

        return computeAdaptiveIntervalMs({
          enabled: isEnabled,
          visible,
          documentHidden: isDocumentHidden(),
          hasPendingCi,
          recentlyMutated: isRecentlyMutated(lastMutationMs),
          idleMs: getUserIdleMs(),
          rateLimitRemaining: rateLimit?.remaining ?? null,
          backoffUntilMs: rateLimit?.backoffUntilMs ?? null,
        });
      },
    },
    effectiveClient,
  );

  useThrottledFocusSync(isEnabled, hostKey, `status:${itemKey}`, effectiveClient, queryKey);

  const rateLimit = useGitHubSyncStore((s) => s.rateLimitByHost[hostKey]);
  const parsedError = useMemo(
    () => (queryResult.error ? parseGitHubError(queryResult.error) : null),
    [queryResult.error],
  );
  const isRateLimitPaused = isRateLimitStatePaused(rateLimit);
  const data = useLiveCheckResult(isEnabled ? itemKey : "", queryResult.data);
  const lastSyncedAt = data?.fetchedAt ?? null;

  const { refetch } = queryResult;
  const refreshNow = useCallback(async () => {
    if (cacheOnly) return;
    manualRefreshRef.current = true;
    await refetch();
  }, [cacheOnly, refetch]);

  return {
    data,
    isLoading: queryResult.isLoading,
    isFetching: queryResult.isFetching,
    error: queryResult.error,
    parsedError,
    isRateLimitPaused,
    lastSyncedAt,
    refreshNow,
  };
}

// ---------------------------------------------------------------------------
// Invalidation Helpers
// ---------------------------------------------------------------------------

export function invalidateGitHubRepoSync(
  queryClient: QueryClient | undefined,
  params: { host: string; owner: string; repo: string },
): Promise<void> {
  useGitHubSyncStore.getState().markRepoMutated(params.host, params.owner, params.repo);
  if (!queryClient) return Promise.resolve();
  return queryClient.invalidateQueries({
    queryKey: githubKeys.repo(params.host, params.owner, params.repo),
  });
}

export function invalidateAllGitHubSync(queryClient: QueryClient | undefined): Promise<void> {
  githubSyncRevision += 1;
  useGitHubSyncStore.getState().resetAll();
  if (!queryClient) return Promise.resolve();
  queryClient.removeQueries({ queryKey: githubKeys.all, type: "inactive" });
  return queryClient.resetQueries({ queryKey: githubKeys.all });
}
