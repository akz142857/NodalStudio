import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseGitHubError,
  type GitHubTaskDetail,
  type GitHubTaskItem,
  type GitHubTaskListResponse,
  type GitHubTaskStatusSnapshot,
  type ListTasksInput,
  type TaskDetailInput,
  type TaskStatusInput,
} from "../../../platform/github";
import {
  classifyTaskDelta,
  computeAdaptiveIntervalMs,
  getUserIdleMs,
  GITHUB_SYNC_ACTIVE_MS,
  GITHUB_SYNC_BACKGROUND_MS,
  GITHUB_SYNC_FAST_MS,
  GITHUB_SYNC_IDLE_MS,
  GITHUB_SYNC_IDLE_THRESHOLD_MS,
  GITHUB_SYNC_JITTER_MAX_MS,
  githubKeys,
  invalidateAllGitHubSync,
  invalidateGitHubRepoSync,
  isRecentlyMutated,
  makeGitHubItemKey,
  makeGitHubListScopeKey,
  makeGitHubRepoKey,
  mergeLiveStatusIntoItems,
  recordUserActivity,
  subscribeUserActivity,
  useGitHubSyncStore,
  useGitHubTaskDetailSync,
  useGitHubTaskListSync,
  useGitHubTaskStatusSync,
  type GitHubTaskSnapshot,
} from "../index";

const {
  mockGithubListTasks,
  mockGithubGetTaskDetail,
  mockGithubGetTaskStatus,
} = vi.hoisted(() => ({
  mockGithubListTasks: vi.fn<(input: ListTasksInput) => Promise<GitHubTaskListResponse>>(),
  mockGithubGetTaskDetail: vi.fn<(input: TaskDetailInput) => Promise<GitHubTaskDetail>>(),
  mockGithubGetTaskStatus: vi.fn<(input: TaskStatusInput) => Promise<GitHubTaskStatusSnapshot>>(),
}));

vi.mock("../../../platform/github", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../platform/github")>();
  return {
    ...actual,
    githubListTasks: mockGithubListTasks,
    githubGetTaskDetail: mockGithubGetTaskDetail,
    githubGetTaskStatus: mockGithubGetTaskStatus,
  };
});

function makeTaskItem(overrides: Partial<GitHubTaskItem> = {}): GitHubTaskItem {
  return {
    kind: "pr",
    number: 42,
    title: "Add async GitHub sync",
    state: "open",
    isDraft: false,
    author: "octocat",
    authorAssociation: "MEMBER",
    assignees: [],
    requestedReviewers: [],
    checkState: null,
    linkedPrNumbers: [],
    updatedAt: "2026-12-06T12:00:00Z",
    url: "https://github.com/acme/nodal/pull/42",
    baseRef: "main",
    headRef: "feat/sync",
    baseSha: "base000",
    headSha: "sha111",
    isFork: false,
    repoId: "github.com/acme/nodal",
    host: "github.com",
    owner: "acme",
    repo: "nodal",
    ...overrides,
  };
}

function makeListResponse(
  items: GitHubTaskItem[],
  overrides: Partial<GitHubTaskListResponse> = {},
): GitHubTaskListResponse {
  return {
    items,
    hasNextPage: false,
    nextPage: null,
    fetchedAt: "2026-12-06T12:05:00Z",
    fromCache: false,
    viewerLogin: "octocat",
    rateLimitRemaining: 4900,
    rateLimitResetAt: "2026-12-06T13:00:00Z",
    ...overrides,
  };
}

function makeStatusSnapshot(
  overrides: Partial<GitHubTaskStatusSnapshot> = {},
): GitHubTaskStatusSnapshot {
  return {
    kind: "pr",
    number: 42,
    title: "Add async GitHub sync",
    state: "open",
    isDraft: false,
    assignees: [],
    requestedReviewers: [],
    checkState: "pending",
    checks: [
      {
        name: "CI / test",
        status: overrides.checkState === "success" ? "completed" : "in_progress",
        conclusion: overrides.checkState === "success" ? "success" : null,
        detailsUrl: "https://github.com/acme/nodal/runs/1",
      },
    ],
    headSha: "sha111",
    updatedAt: "2026-12-06T12:05:00Z",
    fetchedAt: "2026-12-06T12:05:01Z",
    fromCache: false,
    rateLimitRemaining: 4899,
    rateLimitResetAt: "2026-12-06T13:00:00Z",
    ...overrides,
  };
}

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  useGitHubSyncStore.getState().resetAll();
  mockGithubListTasks.mockReset();
  mockGithubGetTaskDetail.mockReset();
  mockGithubGetTaskStatus.mockReset();
  recordUserActivity(Date.now());
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("platform/github error parsing", () => {
  it("parses cache_miss error code cleanly", () => {
    expect(parseGitHubError(new Error("cache_miss::no cached entry"))).toEqual({
      code: "cache_miss",
      message: "no cached entry",
    });
  });
});

describe("query-keys", () => {
  it("normalizes repo, item, and list scope keys deterministically", () => {
    expect(makeGitHubRepoKey("GitHub.COM", "Acme", "Nodal")).toBe("github.com/acme/nodal");
    expect(makeGitHubItemKey("GitHub.COM", "Acme", "Nodal", "pr", 42)).toBe(
      "github.com/acme/nodal#pr:42",
    );
    expect(
      makeGitHubListScopeKey({
        host: "GitHub.COM",
        owner: "Acme",
        repo: "Nodal",
        filter: "needs_action",
        state: "open",
        query: "  sync  ",
      }),
    ).toBe("github.com/acme/nodal|acct=auto|filter=needs_action|state=open|q=sync|p=1|pp=30");

    const repoKey = githubKeys.repo("GitHub.COM", "Acme", "Nodal");
    const listKey = githubKeys.taskList({
      host: "GitHub.COM",
      owner: "Acme",
      repo: "Nodal",
      filter: "pulls",
      state: "open",
    });
    const detailKey = githubKeys.taskDetail({
      host: "GitHub.COM",
      owner: "Acme",
      repo: "Nodal",
      kind: "pr",
      number: 42,
    });
    const statusKey = githubKeys.taskStatus({
      host: "GitHub.COM",
      owner: "Acme",
      repo: "Nodal",
      kind: "pr",
      number: 42,
    });

    expect(listKey.slice(0, repoKey.length)).toEqual(repoKey);
    expect(detailKey.slice(0, repoKey.length)).toEqual(repoKey);
    expect(statusKey.slice(0, repoKey.length)).toEqual(repoKey);
  });
});

describe("cadence", () => {
  it("selects fast cadence (25s) when CI is pending or recently mutated", () => {
    expect(
      computeAdaptiveIntervalMs({
        enabled: true,
        visible: false,
        hasPendingCi: true,
        idleMs: 0,
        jitterRatio: 0,
      }),
    ).toBe(GITHUB_SYNC_FAST_MS);

    expect(
      computeAdaptiveIntervalMs({
        enabled: true,
        visible: false,
        recentlyMutated: true,
        idleMs: GITHUB_SYNC_IDLE_THRESHOLD_MS + 60_000,
        jitterRatio: 0.5,
      }),
    ).toBe(GITHUB_SYNC_FAST_MS + Math.round(0.5 * GITHUB_SYNC_JITTER_MAX_MS));
  });

  it("selects active visible (60s), background (120s), and idle >5m (240s) cadences", () => {
    expect(
      computeAdaptiveIntervalMs({
        enabled: true,
        visible: true,
        idleMs: 10_000,
        jitterRatio: 0,
      }),
    ).toBe(GITHUB_SYNC_ACTIVE_MS);

    expect(
      computeAdaptiveIntervalMs({
        enabled: true,
        visible: false,
        idleMs: 10_000,
        jitterRatio: 0,
      }),
    ).toBe(GITHUB_SYNC_BACKGROUND_MS);

    expect(
      computeAdaptiveIntervalMs({
        enabled: true,
        visible: true,
        idleMs: GITHUB_SYNC_IDLE_THRESHOLD_MS,
        jitterRatio: 1,
      }),
    ).toBe(GITHUB_SYNC_IDLE_MS + GITHUB_SYNC_JITTER_MAX_MS);
  });

  it("schedules a retry at backoff expiry and suppresses disabled or hidden polling", () => {
    const now = 1_700_000_000_000;

    expect(computeAdaptiveIntervalMs({ enabled: false, visible: true })).toBe(false);
    expect(
      computeAdaptiveIntervalMs({ enabled: true, visible: true, documentHidden: true }),
    ).toBe(false);
    expect(
      computeAdaptiveIntervalMs({ enabled: true, visible: true, paused: true }),
    ).toBe(false);
    expect(
      computeAdaptiveIntervalMs({
        enabled: true,
        visible: true,
        rateLimitRemaining: 10,
      }),
    ).toBe(false);
    expect(
      computeAdaptiveIntervalMs({
        enabled: true,
        visible: true,
        backoffUntilMs: now + 30_000,
        nowMs: now,
      }),
    ).toBe(30_001);

    // Expired backoff resumes polling even when the prior response reported zero remaining.
    expect(
      computeAdaptiveIntervalMs({
        enabled: true,
        rateLimitRemaining: 0,
        visible: true,
        backoffUntilMs: now - 1_000,
        nowMs: now,
        jitterRatio: 0,
      }),
    ).toBe(GITHUB_SYNC_ACTIVE_MS);
  });

  it("tracks user idle duration via subscribeUserActivity", () => {
    const base = 1_700_000_000_000;
    recordUserActivity(base);
    expect(getUserIdleMs(base + 12_500)).toBe(12_500);

    const unsubscribe = subscribeUserActivity();
    const now = Date.now();
    recordUserActivity(now - 5_000);
    window.dispatchEvent(new Event("keydown"));
    expect(getUserIdleMs(Date.now())).toBeLessThan(1_000);
    unsubscribe();
  });
});

describe("delta-store", () => {
  const baseSnap: GitHubTaskSnapshot = {
    state: "open",
    isDraft: false,
    checkState: "pending",
    headSha: "sha1",
    updatedAt: "2026-12-06T12:00:00Z",
    title: "Initial title",
  };

  it("enforces classifyTaskDelta priority rules accurately", () => {
    expect(classifyTaskDelta(baseSnap, { ...baseSnap })).toBeNull();

    // merged beats everything else
    expect(
      classifyTaskDelta(baseSnap, {
        ...baseSnap,
        state: "merged",
        checkState: "success",
        headSha: "sha2",
        title: "Changed",
      }),
    ).toBe("merged");

    // closed
    expect(
      classifyTaskDelta(baseSnap, {
        ...baseSnap,
        state: "closed",
        checkState: "failure",
      }),
    ).toBe("closed");

    // reopened
    expect(
      classifyTaskDelta({ ...baseSnap, state: "closed" }, { ...baseSnap, state: "open" }),
    ).toBe("reopened");

    // ready (draft -> ready) beats CI & commits
    expect(
      classifyTaskDelta(
        { ...baseSnap, isDraft: true },
        { ...baseSnap, isDraft: false, checkState: "success", headSha: "sha2" },
      ),
    ).toBe("ready");

    // CI transitions beat commits and updated
    expect(
      classifyTaskDelta(baseSnap, { ...baseSnap, checkState: "success", headSha: "sha2" }),
    ).toBe("ci_pass");
    expect(
      classifyTaskDelta(baseSnap, { ...baseSnap, checkState: "action_required" }),
    ).toBe("ci_fail");
    expect(
      classifyTaskDelta(baseSnap, { ...baseSnap, checkState: "timed_out" }),
    ).toBe("ci_fail");
    expect(
      classifyTaskDelta({ ...baseSnap, checkState: "success" }, { ...baseSnap, checkState: "queued" }),
    ).toBe("ci_pending");

    // commits beat generic updated
    expect(
      classifyTaskDelta(baseSnap, {
        ...baseSnap,
        headSha: "sha2",
        updatedAt: "2026-12-06T12:10:00Z",
      }),
    ).toBe("commits");

    // updated fallback
    expect(
      classifyTaskDelta(baseSnap, { ...baseSnap, updatedAt: "2026-12-06T12:10:00Z" }),
    ).toBe("updated");
    expect(
      classifyTaskDelta(baseSnap, { ...baseSnap, title: "Renamed PR" }),
    ).toBe("updated");
  });

  it("sets baseline without marking items as new, then computes subsequent list diffs", () => {
    const scopeKey = "github.com/acme/nodal|pulls";
    const item42 = makeTaskItem({ number: 42, updatedAt: "2026-12-06T12:00:00Z" });
    const item43 = makeTaskItem({ number: 43, title: "New PR", updatedAt: "2026-12-06T12:01:00Z" });

    const store = useGitHubSyncStore.getState();
    store.recordTaskListSnapshot(scopeKey, [item42], { nowIso: "2026-12-06T12:00:00Z" });
    expect(useGitHubSyncStore.getState().deltasByScope[scopeKey]).toBeUndefined();

    store.recordTaskListSnapshot(
      scopeKey,
      [makeTaskItem({ number: 42, headSha: "sha222", updatedAt: "2026-12-06T12:02:00Z" }), item43],
      { nowIso: "2026-12-06T12:02:00Z" },
    );

    const deltas = useGitHubSyncStore.getState().deltasByScope[scopeKey];
    expect(deltas).toEqual({
      "github.com/acme/nodal#pr:42": { kind: "commits", detectedAt: "2026-12-06T12:02:00Z" },
      "github.com/acme/nodal#pr:43": { kind: "new", detectedAt: "2026-12-06T12:02:00Z" },
    });

    useGitHubSyncStore.getState().dismissItemDelta(scopeKey, "github.com/acme/nodal#pr:42");
    expect(Object.keys(useGitHubSyncStore.getState().deltasByScope[scopeKey] ?? {})).toEqual([
      "github.com/acme/nodal#pr:43",
    ]);

    useGitHubSyncStore.getState().clearScopeDeltas(scopeKey);
    expect(useGitHubSyncStore.getState().deltasByScope[scopeKey]).toBeUndefined();
  });

  it("isolates live CI evidence and deltas by account, including the automatic account", () => {
    const store = useGitHubSyncStore.getState();
    const row = makeTaskItem();
    const status = makeStatusSnapshot({ checkState: "success", checksVerified: true, fromCache: true });
    for (const accountId of ["one", "two", null]) {
      store.recordTaskListSnapshot(accountId ?? "auto", [row], { accountId });
    }
    const fill = (snapshot: GitHubTaskStatusSnapshot) =>
      store.backfillTaskStatus("github.com", "acme", "nodal", snapshot, undefined, "one");
    const lookup = (accountId?: string) =>
      mergeLiveStatusIntoItems([row], useGitHubSyncStore.getState().liveStatusByItem, accountId)[0].checkState;
    fill(status);
    expect(lookup("one")).toBe("success");
    expect(lookup("two")).toBeNull();
    expect(lookup()).toBeNull();
    expect(Object.keys(useGitHubSyncStore.getState().deltasByScope)).toEqual(["one"]);
    fill({ ...status, checksVerified: false }); // A slower cache seed from another view.
    expect(lookup("one")).toBe("success");
    fill({ ...status, checksVerified: false, checksError: "network::partial", fromCache: false });
    expect(lookup("one")).toBe("unknown");
    expect(useGitHubSyncStore.getState().deltasByScope.one?.["github.com/acme/nodal#pr:42"]).toBeUndefined();
    fill({ ...status, fromCache: false, checks: [{ ...status.checks[0], conclusion: "skipped" }] });
    expect(lookup("one")).not.toBe("success");
  });

  it("propagates backfilled CI and merged status into list deltas and merges into REST items", () => {
    const scopeKey = "github.com/acme/nodal|needs_action";
    const pr42 = makeTaskItem({
      number: 42,
      checkState: null,
      headSha: "sha111",
      updatedAt: "2026-12-06T12:00:00Z",
    });

    useGitHubSyncStore.getState().recordTaskListSnapshot(scopeKey, [pr42], {
      nowIso: "2026-12-06T12:00:00Z",
    });

    // Backfill pending CI first
    useGitHubSyncStore.getState().backfillTaskStatus(
      "github.com",
      "acme",
      "nodal",
      makeStatusSnapshot({ checkState: "pending", updatedAt: "2026-12-06T12:01:00Z" }),
      "2026-12-06T12:01:00Z",
    );
    expect(
      useGitHubSyncStore.getState().deltasByScope[scopeKey]?.["github.com/acme/nodal#pr:42"]?.kind,
    ).toBe("ci_pending");

    // Backfill CI pass -> updates list delta to ci_pass
    useGitHubSyncStore.getState().backfillTaskStatus(
      "github.com",
      "acme",
      "nodal",
      makeStatusSnapshot({ checkState: "success", updatedAt: "2026-12-06T12:02:00Z" }),
      "2026-12-06T12:02:00Z",
    );
    expect(
      useGitHubSyncStore.getState().deltasByScope[scopeKey]?.["github.com/acme/nodal#pr:42"]?.kind,
    ).toBe("ci_pass");

    // Subsequent REST list refresh still returns checkState: null, but mergeLiveStatusIntoItems preserves "success"
    const restItems = [
      makeTaskItem({
        number: 42,
        checkState: null,
        updatedAt: "2026-12-06T12:03:00Z",
      }),
    ];
    const merged = mergeLiveStatusIntoItems(
      restItems,
      useGitHubSyncStore.getState().liveStatusByItem,
    );
    expect(merged[0]?.checkState).toBe("success");
    expect(merged[0]?.updatedAt).toBe("2026-12-06T12:03:00Z");

    // Backfill merged status -> surfaces merged delta
    useGitHubSyncStore.getState().backfillTaskStatus(
      "github.com",
      "acme",
      "nodal",
      makeStatusSnapshot({
        state: "merged",
        checkState: "success",
        updatedAt: "2026-12-06T12:04:00Z",
      }),
      "2026-12-06T12:04:00Z",
    );
    expect(
      useGitHubSyncStore.getState().deltasByScope[scopeKey]?.["github.com/acme/nodal#pr:42"]?.kind,
    ).toBe("merged");
  });

  it("tracks rate-limit backoff and clears it upon healthy response", () => {
    const now = Date.parse("2026-12-06T12:00:00Z");
    const resetAt = "2026-12-06T12:15:00Z";

    useGitHubSyncStore.getState().recordRateLimit("GitHub.com", 0, resetAt, true, now);
    expect(useGitHubSyncStore.getState().rateLimitByHost["github.com"]).toEqual({
      remaining: 0,
      resetAt,
      backoffUntilMs: Date.parse(resetAt),
    });

    // Null headers from local cache should not erase known rate limit
    useGitHubSyncStore.getState().recordRateLimit("github.com", null, null, false, now + 1000);
    expect(useGitHubSyncStore.getState().rateLimitByHost["github.com"]?.remaining).toBe(0);

    // Healthy network response clears backoff
    useGitHubSyncStore
      .getState()
      .recordRateLimit("github.com", 4950, "2026-12-06T13:00:00Z", false, now + 2000);
    expect(useGitHubSyncStore.getState().rateLimitByHost["github.com"]).toEqual({
      remaining: 4950,
      resetAt: "2026-12-06T13:00:00Z",
      backoffUntilMs: null,
    });
  });
});

describe("hooks", () => {
  it("useGitHubTaskListSync seeds from cacheOnly immediately then revalidates from network", async () => {
    const networkDeferred = createDeferred<GitHubTaskListResponse>();
    const cachedItem = makeTaskItem({
      number: 42,
      title: "Cached PR title",
      updatedAt: "2026-12-06T12:00:00Z",
    });
    const freshItem = makeTaskItem({
      number: 42,
      title: "Fresh PR title",
      headSha: "sha222",
      updatedAt: "2026-12-06T12:05:00Z",
    });

    mockGithubListTasks.mockImplementation((input) => {
      if (input.cacheOnly) {
        return Promise.resolve(
          makeListResponse([cachedItem], {
            fromCache: true,
            fetchedAt: "2026-12-06T12:00:00Z",
          }),
        );
      }
      return networkDeferred.promise;
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });

    const { result } = renderHook(
      () =>
        useGitHubTaskListSync({
          host: "github.com",
          owner: "acme",
          repo: "nodal",
          filter: "pulls",
          state: "open",
          enabled: true,
          visible: true,
        }),
      { wrapper: createWrapper(queryClient) },
    );

    // Local-First cacheOnly seed renders before network resolves
    await waitFor(() => {
      expect(result.current.items).toHaveLength(1);
    });
    expect(result.current.items[0]?.title).toBe("Cached PR title");
    expect(result.current.data?.fromCache).toBe(true);
    expect(result.current.changedCount).toBe(0);

    // Network revalidation completes and updates items + computes delta
    await act(async () => {
      networkDeferred.resolve(
        makeListResponse([freshItem], {
          fromCache: false,
          fetchedAt: "2026-12-06T12:05:00Z",
        }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.items[0]?.title).toBe("Fresh PR title");
    });
    expect(result.current.data?.fromCache).toBe(false);
    expect(result.current.changedCount).toBe(1);
    expect(result.current.deltas["github.com/acme/nodal#pr:42"]?.kind).toBe("commits");
    expect(result.current.lastSyncedAt).toBe("2026-12-06T12:05:00Z");
  });

  it("useGitHubTaskListSync falls back silently when cacheOnly throws cache_miss", async () => {
    const freshItem = makeTaskItem({ number: 7, title: "Network only PR" });

    mockGithubListTasks.mockImplementation((input) => {
      if (input.cacheOnly) {
        return Promise.reject(new Error("cache_miss::cold cache"));
      }
      return Promise.resolve(makeListResponse([freshItem]));
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { result } = renderHook(
      () =>
        useGitHubTaskListSync({
          host: "github.com",
          owner: "acme",
          repo: "nodal",
          filter: "pulls",
          state: "open",
        }),
      { wrapper: createWrapper(queryClient) },
    );

    await waitFor(() => {
      expect(result.current.items).toHaveLength(1);
    });
    expect(result.current.items[0]?.number).toBe(7);
    expect(result.current.error).toBeNull();
    expect(result.current.parsedError).toBeNull();
  });

  it("keeps cached check links but shows a pass only after detail revalidation", async () => {
    const cached: GitHubTaskDetail = {
      item: makeTaskItem({ checkState: "success" }),
      checks: makeStatusSnapshot({ checkState: "success" }).checks,
      comments: [], hasHiddenHtmlComments: false, linkedPrs: [], body: "",
      fetchedAt: "2026-12-06T12:05:01Z", fromCache: true,
    };
    const network = createDeferred<GitHubTaskDetail>();
    mockGithubGetTaskDetail.mockImplementation(input => input.cacheOnly ? Promise.resolve(cached) : network.promise);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useGitHubTaskDetailSync({
      host: "github.com", owner: "acme", repo: "nodal", kind: "pr", number: 42,
    }), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(result.current.data?.item.checkState).toBe("unknown"));
    expect(result.current.data?.checks).toEqual([{ ...cached.checks[0], conclusion: null }]);
    network.resolve(cached); // 304 after revalidating each page.
    await waitFor(() => expect(result.current.data?.item.checkState).toBe("success"));
    expect(result.current.data?.checks[0]?.conclusion).toBe("success");
  });

  it("useGitHubTaskDetailSync backfills CI status into list items and deltas", async () => {
    const restItem = makeTaskItem({ number: 42, checkState: null, headSha: "sha111" });
    mockGithubListTasks.mockImplementation((input) => {
      if (input.cacheOnly) {
        return Promise.reject(new Error("cache_miss::cold"));
      }
      return Promise.resolve(makeListResponse([restItem]));
    });
    mockGithubGetTaskDetail.mockImplementation((input) => {
      if (input.cacheOnly) {
        return Promise.reject(new Error("cache_miss::cold"));
      }
      return Promise.resolve({
        item: makeTaskItem({
          number: 42,
          checkState: "failure",
          headSha: "sha111",
          updatedAt: "2026-12-06T12:06:00Z",
        }),
        body: "PR body",
        hasHiddenHtmlComments: false,
        comments: [],
        checks: [
          {
            name: "build",
            status: "completed",
            conclusion: "failure",
            detailsUrl: null,
          },
        ],
        linkedPrs: [],
        fetchedAt: "2026-12-06T12:06:01Z",
        fromCache: false,
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { result } = renderHook(
      () => {
        const list = useGitHubTaskListSync({
          host: "github.com",
          owner: "acme",
          repo: "nodal",
          filter: "pulls",
          state: "open",
        });
        const detail = useGitHubTaskDetailSync({
          host: "github.com",
          owner: "acme",
          repo: "nodal",
          kind: "pr",
          number: 42,
          enabled: list.items.length > 0,
        });
        return { list, detail };
      },
      { wrapper: createWrapper(queryClient) },
    );

    await waitFor(() => {
      expect(result.current.detail.data?.item.checkState).toBe("failure");
    });

    expect(result.current.list.items[0]?.checkState).toBe("failure");
    expect(result.current.list.deltas["github.com/acme/nodal#pr:42"]?.kind).toBe("ci_fail");
  });

  it("seeds a PR merge from local cache without revalidation in cache-only mode", async () => {
    const cached = makeStatusSnapshot({ state: "merged", fromCache: true, mergeCommitSha: "merged-sha" });
    mockGithubGetTaskStatus.mockResolvedValue(cached);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useGitHubTaskStatusSync({
      host: "github.com", owner: "acme", repo: "nodal", kind: "pr", number: 42, cacheOnly: true,
    }), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(result.current.data?.mergeCommitSha).toBe("merged-sha"));
    await result.current.refreshNow();
    expect(mockGithubGetTaskStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cacheOnly: true }));
  });

  it("rechecks cold successes and never reuses a previous account's known head or checks", async () => {
    const live = makeStatusSnapshot({ checkState: "success", checksSyncedAt: "2026-12-06T12:05:01Z", checksVerified: true });
    const store = useGitHubSyncStore.getState();
    store.backfillTaskStatus("github.com", "acme", "nodal", live, undefined, "first");
    const seed = { ...live, fromCache: true, checksVerified: false };
    store.backfillTaskStatus("github.com", "acme", "nodal", seed, undefined, "second");
    mockGithubGetTaskStatus.mockResolvedValueOnce(live)
      .mockResolvedValueOnce(makeStatusSnapshot({ checkState: null, checks: [], fromCache: true }))
      .mockResolvedValueOnce(makeStatusSnapshot({ checkState: null, checks: [], checksVerified: true }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, rerender } = renderHook((accountId: string) => useGitHubTaskStatusSync({
      host: "github.com", owner: "acme", repo: "nodal", kind: "pr", number: 42, accountId, seedFromCache: false,
    }), { wrapper: createWrapper(queryClient), initialProps: "second" });
    await waitFor(() => expect(result.current.data?.checkState).toBe("success"));
    expect(mockGithubGetTaskStatus).toHaveBeenNthCalledWith(1, expect.objectContaining({ accountId: "second", includeChecks: true }));
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: githubKeys.repo("github.com", "acme", "nodal") });
    });
    await waitFor(() => expect(result.current.data?.fromCache).toBe(true));
    expect(mockGithubGetTaskStatus).toHaveBeenNthCalledWith(2, expect.objectContaining({ accountId: "second", includeChecks: false }));
    expect(result.current.data).toMatchObject({ checksSyncedAt: live.checksSyncedAt, checksVerified: true, checkState: "success" });
    rerender("third");
    await waitFor(() => expect(result.current.data?.checkState).toBeNull());
    expect(mockGithubGetTaskStatus).toHaveBeenNthCalledWith(3, expect.objectContaining({ accountId: "third", includeChecks: true, knownHeadSha: null }));
    expect(result.current.data?.checks).toEqual([]);
  });

  it.each(["detail", "poll"])("rejects late %s success after a newer full request found failure on the same head", async first => {
    const target = { host: "github.com", owner: "acme", repo: "nodal", kind: "pr" as const, number: 42, accountId: "alice", seedFromCache: false };
    const key = "github.com/acme/nodal#pr:42";
    useGitHubSyncStore.getState().recordTaskListSnapshot("scope", [makeTaskItem()], { accountId: target.accountId });
    const detailRequest = createDeferred<GitHubTaskDetail>();
    const pollRequest = createDeferred<GitHubTaskStatusSnapshot>();
    mockGithubGetTaskDetail.mockReturnValueOnce(detailRequest.promise);
    mockGithubGetTaskStatus.mockReturnValueOnce(pollRequest.promise);
    const wrapper = createWrapper(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const openDetail = () => renderHook(() => useGitHubTaskDetailSync(target), { wrapper }).result;
    const openPoll = () => renderHook(() => useGitHubTaskStatusSync({ ...target, pollChecks: true }), { wrapper }).result;
    const slowDetail = first === "detail" ? openDetail() : undefined;
    const poll = openPoll();
    const detail = slowDetail ?? openDetail();
    expect(mockGithubGetTaskStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ includeChecks: true }));
    const passed = makeStatusSnapshot({ checkState: "success", checksVerified: true });
    const failed = makeStatusSnapshot({
      checkState: "failure", checksVerified: true,
      checks: [{ name: "CI", status: "completed", conclusion: "failure", detailsUrl: null }],
    });
    const resolveDetail = (status: GitHubTaskStatusSnapshot) => detailRequest.resolve({
      item: makeTaskItem({ checkState: status.checkState, updatedAt: status.updatedAt }),
      body: "discussion", comments: [], hasHiddenHtmlComments: false, linkedPrs: [],
      checks: status.checks, fetchedAt: status.fetchedAt, fromCache: false,
    });
    if (slowDetail) pollRequest.resolve(failed);
    else resolveDetail(failed);
    const delta = () => useGitHubSyncStore.getState().deltasByScope.scope?.[key]?.kind;
    await waitFor(() => expect(delta()).toBe("ci_fail"));
    if (slowDetail) resolveDetail(passed);
    else pollRequest.resolve(passed);
    await waitFor(() => {
      expect(poll.current.data?.checkState).toBe("failure");
      expect(detail.current.data?.item.checkState).toBe("failure");
    });
    expect(detail.current.data?.body).toBe("discussion");
    expect(detail.current.data?.checks).toEqual(failed.checks);
    expect(poll.current.data?.checks).toEqual(failed.checks);
    expect(useGitHubSyncStore.getState().knownSnapshotsByScope.scope[key].checkState).toBe("failure");
    expect(delta()).toBe("ci_fail");
  });

  it.each(["detail", "poll"])("updates a mounted %s after another view observes a later failure", async first => {
    const target = { host: "github.com", owner: "acme", repo: "nodal", kind: "pr" as const, number: 42, accountId: "alice", seedFromCache: false };
    const passed = makeStatusSnapshot({ checkState: "success", checksVerified: true, checksSyncedAt: "2026-12-06T12:05:01Z" });
    const failed = makeStatusSnapshot({ ...passed, checkState: "failure",
      checks: [{ name: "CI", status: "completed", conclusion: "failure", detailsUrl: null }] });
    const asDetail = (status: GitHubTaskStatusSnapshot) => ({
      item: makeTaskItem({ checkState: status.checkState, updatedAt: status.updatedAt }),
      body: "discussion", comments: [], hasHiddenHtmlComments: false, linkedPrs: [],
      checks: status.checks, fetchedAt: status.fetchedAt, fromCache: false,
    });
    mockGithubGetTaskStatus.mockResolvedValue(passed);
    mockGithubGetTaskDetail.mockResolvedValue(asDetail(passed));
    const wrapper = createWrapper(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const detail = renderHook(() => useGitHubTaskDetailSync(target), { wrapper }).result;
    const poll = renderHook(() => useGitHubTaskStatusSync({ ...target, pollChecks: true }), { wrapper }).result;
    await waitFor(() => {
      expect(detail.current.data?.item.checkState).toBe("success");
      expect(poll.current.data?.checkState).toBe("success");
    });
    if (first === "detail") {
      mockGithubGetTaskStatus.mockResolvedValueOnce(failed);
      await act(() => poll.current.refreshNow());
    } else {
      mockGithubGetTaskDetail.mockResolvedValueOnce(asDetail(failed));
      await act(() => detail.current.refreshNow());
    }
    await waitFor(() => {
      expect(detail.current.data?.item.checkState).toBe("failure");
      expect(poll.current.data?.checkState).toBe("failure");
    });
    expect(poll.current.data?.checks).toEqual(failed.checks);
    expect(poll.current.data?.checksSyncedAt).toBeTruthy();
    expect(detail.current.data?.checks).toEqual(failed.checks);
    expect(detail.current.data?.body).toBe("discussion");
  });

  it("does not replay a green result if another view finds a failure during a metadata refresh", async () => {
    const store = useGitHubSyncStore.getState();
    const passed = makeStatusSnapshot({ checkState: "success", checksVerified: true, checksSyncedAt: "2026-12-06T12:05:01Z" });
    store.backfillTaskStatus("github.com", "acme", "nodal", passed);
    const pending = createDeferred<GitHubTaskStatusSnapshot>();
    mockGithubGetTaskStatus.mockReturnValueOnce(pending.promise);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useGitHubTaskStatusSync({
      host: "github.com", owner: "acme", repo: "nodal", kind: "pr", number: 42, seedFromCache: false,
    }), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(mockGithubGetTaskStatus).toHaveBeenCalledWith(expect.objectContaining({ includeChecks: false })));
    const failed = makeStatusSnapshot({
      checkState: "failure", checksVerified: true, checksSyncedAt: "2026-12-06T12:06:01Z",
      checks: [{ name: "CI", status: "completed", conclusion: "failure", detailsUrl: null }],
    });
    store.backfillTaskStatus("github.com", "acme", "nodal", failed);
    pending.resolve(makeStatusSnapshot({ checkState: null, checks: [], fromCache: true }));
    await waitFor(() => expect(result.current.data).toMatchObject({
      checkState: "failure", checks: failed.checks, checksSyncedAt: failed.checksSyncedAt,
    }));
  });

  it("useGitHubTaskStatusSync sends includeChecks: true while pending, then false once settled", async () => {
    const networkCalls: TaskStatusInput[] = [];

    mockGithubGetTaskStatus.mockImplementation((input) => {
      if (input.cacheOnly) {
        return Promise.reject(new Error("cache_miss::cold"));
      }
      networkCalls.push(input);
      if (networkCalls.length === 1) {
        return Promise.resolve(
          makeStatusSnapshot({
            headSha: "sha111",
            checkState: "pending",
          }),
        );
      }
      if (networkCalls.length === 2) {
        return Promise.resolve(
          makeStatusSnapshot({
            headSha: "sha111",
            checkState: "success",
            checks: [
              {
                name: "CI / test",
                status: "completed",
                conclusion: "success",
                detailsUrl: "https://github.com/acme/nodal/runs/1",
              },
            ],
            updatedAt: "2026-12-06T12:06:00Z",
          }),
        );
      }
      // Third poll: backend omits checks because includeChecks=false
      return Promise.resolve(
        makeStatusSnapshot({
          headSha: "sha111",
          checkState: null,
          checks: [],
          updatedAt: "2026-12-06T12:06:00Z",
        }),
      );
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { result } = renderHook(
      () =>
        useGitHubTaskStatusSync({
          host: "github.com",
          owner: "acme",
          repo: "nodal",
          kind: "pr",
          number: 42,
          enabled: true,
          visible: true,
        }),
      { wrapper: createWrapper(queryClient) },
    );

    // Poll 1: no cache yet -> includeChecks: true
    await waitFor(() => {
      expect(result.current.data?.checkState).toBe("pending");
    });
    expect(networkCalls[0]?.includeChecks).toBe(true);
    expect(networkCalls[0]?.knownHeadSha).toBeNull();

    // Poll 2 (background invalidation while pending): still includeChecks: true with knownHeadSha
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: githubKeys.taskStatus({
          host: "github.com",
          owner: "acme",
          repo: "nodal",
          kind: "pr",
          number: 42,
        }),
      });
    });

    await waitFor(() => {
      expect(result.current.data?.checkState).toBe("success");
    });
    expect(networkCalls[1]?.includeChecks).toBe(true);
    expect(networkCalls[1]?.knownHeadSha).toBe("sha111");

    // Poll 3 (background invalidation once settled): includeChecks: false, keeps settled checkState
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: githubKeys.taskStatus({
          host: "github.com",
          owner: "acme",
          repo: "nodal",
          kind: "pr",
          number: 42,
        }),
      });
    });

    await waitFor(() => {
      expect(networkCalls.length).toBe(3);
    });
    expect(networkCalls[2]?.includeChecks).toBe(false);
    expect(networkCalls[2]?.knownHeadSha).toBe("sha111");
    expect(result.current.data?.checkState).toBe("success");
    expect(result.current.data?.checks).toHaveLength(1);
  });

  it("polls a settled PR again and preserves the previous check time on a partial response", async () => {
    const checkedAt = "2026-12-06T12:05:01Z";
    const successful = makeStatusSnapshot({ checkState: "success", checksSyncedAt: checkedAt });
    mockGithubGetTaskStatus
      .mockResolvedValueOnce(successful)
      .mockResolvedValueOnce(makeStatusSnapshot({ checksError: "network::One check source failed", checks: [] }))
      .mockResolvedValueOnce(makeStatusSnapshot({ checkState: "pending", checksSyncedAt: "2026-12-06T12:06:00Z" }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useGitHubTaskStatusSync({
      host: "github.com", owner: "acme", repo: "nodal", kind: "pr", number: 42, pollChecks: true, seedFromCache: false,
    }), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(result.current.data?.checkState).toBe("success"));

    const refresh = () => act(async () => {
      await queryClient.invalidateQueries({ queryKey: githubKeys.repo("github.com", "acme", "nodal") });
    });
    await refresh();
    await waitFor(() => expect(result.current.data?.checksError).toContain("One check source failed"));
    expect(result.current.data).toMatchObject({ checksSyncedAt: checkedAt, checkState: "unknown", checksVerified: false, checks: successful.checks });
    await refresh();
    await waitFor(() => expect(result.current.data?.checkState).toBe("pending"));
    expect(result.current.data?.checksError).toBeUndefined();
    expect(mockGithubGetTaskStatus).toHaveBeenNthCalledWith(2, expect.objectContaining({
      knownHeadSha: "sha111", includeChecks: true, forceRefresh: false,
    }));
  });

  it("invalidateGitHubRepoSync marks recent mutation window and triggers immediate refetch", async () => {
    let networkCallCount = 0;
    mockGithubListTasks.mockImplementation((input) => {
      if (input.cacheOnly) {
        return Promise.reject(new Error("cache_miss::cold"));
      }
      networkCallCount += 1;
      return Promise.resolve(
        makeListResponse([
          makeTaskItem({
            number: 42,
            title: `Sync revision ${networkCallCount}`,
            updatedAt: `2026-12-06T12:0${networkCallCount}:00Z`,
          }),
        ]),
      );
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });

    const { result } = renderHook(
      () =>
        useGitHubTaskListSync({
          host: "github.com",
          owner: "acme",
          repo: "nodal",
          filter: "pulls",
          state: "open",
        }),
      { wrapper: createWrapper(queryClient) },
    );

    await waitFor(() => {
      expect(result.current.items[0]?.title).toBe("Sync revision 1");
    });
    expect(
      isRecentlyMutated(
        useGitHubSyncStore.getState().recentMutationByRepo["github.com/acme/nodal"],
      ),
    ).toBe(false);

    await act(async () => {
      await invalidateGitHubRepoSync(queryClient, {
        host: "github.com",
        owner: "acme",
        repo: "nodal",
      });
    });

    await waitFor(() => {
      expect(result.current.items[0]?.title).toBe("Sync revision 2");
    });
    expect(
      isRecentlyMutated(
        useGitHubSyncStore.getState().recentMutationByRepo["github.com/acme/nodal"],
      ),
    ).toBe(true);

    // invalidateAllGitHubSync resets store state and refetches
    await act(async () => {
      await invalidateAllGitHubSync(queryClient);
    });
    await waitFor(() => {
      expect(result.current.items[0]?.title).toBe("Sync revision 3");
    });
    expect(useGitHubSyncStore.getState().recentMutationByRepo).toEqual({});
  });

  it("drops the prior account's list when revalidation under Auto fails", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockGithubListTasks
      .mockResolvedValueOnce(makeListResponse([makeTaskItem()]))
      .mockRejectedValue(new Error("not_found::No repository access"));
    const { result } = renderHook(
      () => useGitHubTaskListSync({
        host: "github.com",
        owner: "acme",
        repo: "nodal",
        filter: "pulls",
        state: "open",
        seedFromCache: false,
      }),
      { wrapper: createWrapper(queryClient) },
    );
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    await act(async () => { await invalidateAllGitHubSync(queryClient); });
    await waitFor(() => expect(result.current.parsedError?.code).toBe("not_found"));
    expect(result.current.items).toEqual([]);
  });

});
