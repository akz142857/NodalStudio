import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "../../../design-system/Button";
import { EmptyState } from "../../../design-system/EmptyState";
import { useI18n } from "../../../i18n";
import {
  codeReviewListGitRemotes,
  GITHUB_ACCOUNTS_CHANGED_EVENT,
  githubDetectGhAccounts,
  githubGetRepoBinding,
  githubGetTaskDetail,
  githubListAccounts,
  githubListManagedWorktrees,
  githubListTasks,
  githubSetRepoBinding,
  notifyGitHubAccountsChanged,
  parseGitHubError,
  type GitHubAccountSummary,
  type GitHubManagedWorktreeRecord,
  type GitHubRepoBinding,
  type GitHubTaskFilter,
  type GitHubTaskItem,
  type GitHubTaskKind,
  type GitHubTaskListResponse,
  type GitRemoteInfo,
  type ParsedGitHubError,
} from "../../../platform/github";
import { openPlatformExternalUrl, sanitizeExternalHttpUrl } from "../../../platform/open-external-url";
import { ActionIcon } from "../../ActionIcon";
import { githubExternalKey, parseGitHubUrl, type ParsedGitHubUrl } from "../../github/github-url";
import { AGENT_RECORDS_CHANGED_EVENT, listAgentTasks } from "../agents/agent-storage";
import type { AgentTaskRecord } from "../agents/agent-types";
import "./code-tasks.css";

export interface CodeTasksLiveStatus {
  actionableCount: number;
  unreadUpdatesCount: number;
  syncing: boolean;
}

export interface CodeTasksPanelProps {
  projectId?: string;
  repoKey?: string;
  visible?: boolean;
  offlineMode?: boolean;
  isMasBuild?: boolean;
  selectedTaskRef?: { kind: GitHubTaskKind; number: number; host: string; owner: string; repo: string } | null;
  pendingUrlRef?: ParsedGitHubUrl | null;
  onConsumePendingUrl?: () => void;
  onSelectTask: (item: GitHubTaskItem, binding: GitHubRepoBinding | null) => void;
  onDispatchToAgent?: (item: GitHubTaskItem, binding: GitHubRepoBinding | null) => void;
  onOpenSettings: () => void;
  onCleanWorktree?: (worktreePath: string, label: string) => void;
  onOpenExternalUrl?: (url: string) => void;
  onTasksStatusChange?: (status: CodeTasksLiveStatus) => void;
  onTaskItemUpdated?: (item: GitHubTaskItem, binding: GitHubRepoBinding | null) => void;
}

type PrimaryTab = "needs_action" | "issues" | "pulls";
type IssuesSubFilter = "assigned" | "issues";
type PullsSubFilter = "review_requested" | "my_prs" | "pulls";
type TaskStateFilter = "open" | "closed" | "all";
type TaskDeltaKind =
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

const AUTO_REFRESH_VISIBLE_MS = 45_000;
const AUTO_REFRESH_BACKGROUND_MS = 90_000;
const FOCUS_REFRESH_THROTTLE_MS = 15_000;
const MAX_SWR_CACHE_ENTRIES = 24;

function taskItemMapKey(item: Pick<GitHubTaskItem, "host" | "owner" | "repo" | "kind" | "number">): string {
  return githubExternalKey(item.host, item.owner, item.repo, item.kind, item.number).toLowerCase();
}

function classifyTaskDelta(prev: GitHubTaskItem | undefined, next: GitHubTaskItem): TaskDeltaKind | null {
  if (!prev) return "new";
  if (next.state !== prev.state) {
    if (next.state === "merged") return "merged";
    if (next.state === "open") return "reopened";
    return "closed";
  }
  if (prev.isDraft && !next.isDraft) return "ready";
  const prevCheck = normalizeCheckTone(prev.checkState);
  const nextCheck = normalizeCheckTone(next.checkState);
  if (nextCheck && nextCheck !== "unknown" && nextCheck !== prevCheck) {
    if (nextCheck === "success") return "ci_pass";
    if (nextCheck === "failure") return "ci_fail";
    if (nextCheck === "pending") return "ci_pending";
  }
  if (next.headSha && prev.headSha && next.headSha !== prev.headSha) return "commits";
  if (
    next.updatedAt !== prev.updatedAt ||
    next.linkedPrNumbers.length !== prev.linkedPrNumbers.length ||
    next.title !== prev.title
  ) {
    return "updated";
  }
  return null;
}

function deltaLabelForKind(kind: TaskDeltaKind, t: ReturnType<typeof useI18n>["t"]): string {
  switch (kind) {
    case "new": return t("codeReview.tasks.deltaNew");
    case "ci_pass": return t("codeReview.tasks.deltaCiPass");
    case "ci_fail": return t("codeReview.tasks.deltaCiFail");
    case "ci_pending": return t("codeReview.tasks.deltaCiPending");
    case "commits": return t("codeReview.tasks.deltaCommits");
    case "merged": return t("codeReview.tasks.deltaMerged");
    case "closed": return t("codeReview.tasks.deltaClosed");
    case "reopened": return t("codeReview.tasks.deltaReopened");
    case "ready": return t("codeReview.tasks.deltaReady");
    case "updated": return t("codeReview.tasks.deltaUpdated");
  }
}

function isValidTaskFilter(value: string | null | undefined): value is GitHubTaskFilter {
  return (
    value === "needs_action" ||
    value === "assigned" ||
    value === "review_requested" ||
    value === "my_prs" ||
    value === "issues" ||
    value === "pulls" ||
    value === "all"
  );
}

function primaryTabForFilter(filter: GitHubTaskFilter): PrimaryTab {
  if (filter === "assigned" || filter === "issues") return "issues";
  if (filter === "review_requested" || filter === "my_prs" || filter === "pulls") return "pulls";
  return "needs_action";
}

function iconStateForItem(item: GitHubTaskItem): "open" | "closed" | "merged" | "draft" {
  if (item.state === "merged") return "merged";
  if (item.state !== "open") return "closed";
  if (item.isDraft) return "draft";
  return "open";
}

function normalizeCheckTone(checkState: string | null): "success" | "failure" | "pending" | "unknown" | null {
  if (!checkState) return null;
  const lower = checkState.toLowerCase();
  if (lower === "success" || lower === "passed" || lower === "neutral" || lower === "skipped") return "success";
  if (lower === "failure" || lower === "error" || lower === "failed" || lower === "timed_out" || lower === "cancelled") {
    return "failure";
  }
  if (lower === "pending" || lower === "in_progress" || lower === "queued" || lower === "waiting") {
    return "pending";
  }
  return "unknown";
}

function fallbackItemFromParsedUrl(parsed: ParsedGitHubUrl): GitHubTaskItem {
  return {
    kind: parsed.kind,
    number: parsed.number,
    title: `#${parsed.number}`,
    state: "open",
    isDraft: false,
    author: "",
    authorAssociation: "NONE",
    assignees: [],
    requestedReviewers: [],
    checkState: null,
    linkedPrNumbers: [],
    updatedAt: new Date().toISOString(),
    url: parsed.url,
    baseRef: null,
    headRef: null,
    baseSha: null,
    headSha: null,
    isFork: false,
    repoId: `${parsed.host}/${parsed.owner}/${parsed.repo}`,
    host: parsed.host,
    owner: parsed.owner,
    repo: parsed.repo,
  };
}

function formatShortTime(iso: string | null, locale: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
}

function formatRelativeTime(
  iso: string | null,
  locale: string,
  t: ReturnType<typeof useI18n>["t"],
): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  const diffMs = Math.max(0, Date.now() - parsed.getTime());
  if (diffMs < 60_000) return t("codeReview.tasks.relativeJustNow");
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return t("codeReview.tasks.relativeMinutes", { count: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t("codeReview.tasks.relativeHours", { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 14) return t("codeReview.tasks.relativeDays", { count: days });
  return parsed.toLocaleDateString(locale, { month: "short", day: "numeric" });
}

interface RowContextMenuState {
  item: GitHubTaskItem;
  worktree: GitHubManagedWorktreeRecord | undefined;
  x: number;
  y: number;
}

export function CodeTasksPanel({
  projectId,
  repoKey,
  visible = true,
  offlineMode = false,
  isMasBuild = false,
  selectedTaskRef,
  pendingUrlRef,
  onConsumePendingUrl,
  onSelectTask,
  onDispatchToAgent,
  onOpenSettings,
  onCleanWorktree,
  onOpenExternalUrl,
  onTasksStatusChange,
  onTaskItemUpdated,
}: CodeTasksPanelProps) {
  const { t, locale } = useI18n();
  const baseId = useId();
  const tabPanelId = `${baseId}-tabpanel`;
  const tabIdFor = (tab: PrimaryTab) => `${baseId}-tab-${tab}`;

  const [remotes, setRemotes] = useState<GitRemoteInfo[]>([]);
  const [remotesLoaded, setRemotesLoaded] = useState(false);
  const [accounts, setAccounts] = useState<GitHubAccountSummary[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [binding, setBinding] = useState<GitHubRepoBinding | null>(null);
  const [bindingLoaded, setBindingLoaded] = useState(false);
  const [selectedRemoteName, setSelectedRemoteName] = useState<string>("");
  const [localTasks, setLocalTasks] = useState<AgentTaskRecord[]>([]);
  const [managedWorktrees, setManagedWorktrees] = useState<GitHubManagedWorktreeRecord[]>([]);

  const [primaryTab, setPrimaryTab] = useState<PrimaryTab>("needs_action");
  const [issuesSubFilter, setIssuesSubFilter] = useState<IssuesSubFilter>("assigned");
  const [pullsSubFilter, setPullsSubFilter] = useState<PullsSubFilter>("review_requested");
  const [activeFilter, setActiveFilter] = useState<GitHubTaskFilter>("needs_action");
  const [stateFilter, setStateFilter] = useState<TaskStateFilter>("open");
  const userChangedFilterRef = useRef(false);

  const [searchText, setSearchText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");

  const [items, setItems] = useState<GitHubTaskItem[]>([]);
  const [page, setPage] = useState(1);
  const [hasNextPage, setHasNextPage] = useState(false);
  const [nextPage, setNextPage] = useState<number | null>(null);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [fromCache, setFromCache] = useState(false);
  const [loading, setLoading] = useState(false);
  const [backgroundRefreshing, setBackgroundRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<ParsedGitHubError | null>(null);
  const [syncWarning, setSyncWarning] = useState<string | null>(null);
  const [swrCacheByKey, setSwrCacheByKey] = useState<Record<string, GitHubTaskListResponse>>({});
  const [itemDeltas, setItemDeltas] = useState<Record<string, TaskDeltaKind>>({});
  const [sourcePopoverOpen, setSourcePopoverOpen] = useState(false);
  const [rowMenu, setRowMenu] = useState<RowContextMenuState | null>(null);
  const sourcePopoverRef = useRef<HTMLDivElement | null>(null);
  const rowMenuRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  const requestSeqRef = useRef(0);
  const bindingSeqRef = useRef(0);
  const openUrlSeqRef = useRef(0);
  const accountsEventSeqRef = useRef(0);
  const agentEventSeqRef = useRef(0);
  const ghAutoDetectAttemptedRef = useRef(false);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const lastSyncedAtMsRef = useRef(0);
  const rateLimitRemainingRef = useRef<number | null>(null);
  const knownSnapshotByKeyRef = useRef<Map<string, Map<string, GitHubTaskItem>>>(new Map());
  const prevVisibleRef = useRef(visible);
  const selectedTaskRefLatest = useRef(selectedTaskRef);
  const bindingLatestRef = useRef(binding);
  const onTaskItemUpdatedRef = useRef(onTaskItemUpdated);
  const lastConsumedPendingUrlRef = useRef<string | null>(null);
  const tabListRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    selectedTaskRefLatest.current = selectedTaskRef;
    bindingLatestRef.current = binding;
    onTaskItemUpdatedRef.current = onTaskItemUpdated;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const repoIdentityKey = `${projectId ?? ""}|${repoKey ?? ""}`;
  const [prevRepoIdentityKey, setPrevRepoIdentityKey] = useState(repoIdentityKey);
  if (prevRepoIdentityKey !== repoIdentityKey) {
    setPrevRepoIdentityKey(repoIdentityKey);
    setRemotesLoaded(false);
    setBindingLoaded(false);
    setSelectedRemoteName("");
    setItems([]);
    setPage(1);
    setHasNextPage(false);
    setNextPage(null);
    setFetchedAt(null);
    setLoading(false);
    setBackgroundRefreshing(false);
    setLoadingMore(false);
    setError(null);
    setSyncWarning(null);
    setItemDeltas({});
    setRowMenu(null);
    setSourcePopoverOpen(false);
  }

  const openExternal = useCallback(
    (url: string) => {
      const safeUrl = sanitizeExternalHttpUrl(url);
      if (!safeUrl) return;
      if (onOpenExternalUrl) {
        onOpenExternalUrl(safeUrl);
      } else {
        openPlatformExternalUrl(safeUrl);
      }
    },
    [onOpenExternalUrl],
  );

  // Load remotes, accounts, binding, local tasks, and managed worktrees.
  useEffect(() => {
    let active = true;
    userChangedFilterRef.current = false;
    void (async () => {
      const [rawRemotes, initialAccounts, loadedBinding, loadedTasks, loadedWorktrees] = await Promise.all([
        projectId ? codeReviewListGitRemotes(projectId).catch(() => [] as GitRemoteInfo[]) : Promise.resolve([] as GitRemoteInfo[]),
        githubListAccounts().catch(() => [] as GitHubAccountSummary[]),
        repoKey ? githubGetRepoBinding(repoKey).catch(() => null) : Promise.resolve(null),
        repoKey ? listAgentTasks(repoKey).catch(() => [] as AgentTaskRecord[]) : Promise.resolve([] as AgentTaskRecord[]),
        repoKey ? githubListManagedWorktrees(repoKey).catch(() => [] as GitHubManagedWorktreeRecord[]) : Promise.resolve([] as GitHubManagedWorktreeRecord[]),
      ]);
      if (!active) return;

      let loadedAccounts = initialAccounts;
      if (loadedAccounts.length === 0 && !isMasBuild && !ghAutoDetectAttemptedRef.current) {
        ghAutoDetectAttemptedRef.current = true;
        try {
          const detected = await githubDetectGhAccounts();
          if (!active) return;
          if (detected.length > 0) {
            const refreshed = await githubListAccounts().catch(() => detected);
            if (!active) return;
            loadedAccounts = refreshed.length > 0 ? refreshed : detected;
            notifyGitHubAccountsChanged();
          }
        } catch {
          // Non-fatal: fall back to Connect GitHub empty state.
        }
      }

      const githubRemotes = rawRemotes.filter(
        (remote) => remote.isGithubLike && Boolean(remote.host) && Boolean(remote.owner) && Boolean(remote.repo),
      );
      setRemotes(githubRemotes);
      setRemotesLoaded(true);
      setAccounts(loadedAccounts);
      setAccountsLoaded(true);
      setBinding(loadedBinding);
      setBindingLoaded(true);
      setLocalTasks(loadedTasks);
      setManagedWorktrees(loadedWorktrees);

      if (githubRemotes.length > 0) {
        const matched =
          (loadedBinding
            ? githubRemotes.find(
                (r) =>
                  r.name === loadedBinding.remoteName ||
                  (r.host?.toLowerCase() === loadedBinding.host.toLowerCase() &&
                    r.owner?.toLowerCase() === loadedBinding.owner.toLowerCase() &&
                    r.repo?.toLowerCase() === loadedBinding.repo.toLowerCase()),
              )
            : undefined) ??
          githubRemotes.find((r) => r.name === "origin") ??
          githubRemotes[0];
        setSelectedRemoteName((prev) => (prev && githubRemotes.some((r) => r.name === prev) ? prev : matched.name));
      } else {
        setSelectedRemoteName("");
      }

      if (!userChangedFilterRef.current && isValidTaskFilter(loadedBinding?.lastFilter)) {
        const savedFilter = loadedBinding.lastFilter;
        setActiveFilter(savedFilter);
        setPrimaryTab(primaryTabForFilter(savedFilter));
        if (savedFilter === "assigned" || savedFilter === "issues") setIssuesSubFilter(savedFilter);
        if (savedFilter === "review_requested" || savedFilter === "my_prs" || savedFilter === "pulls") {
          setPullsSubFilter(savedFilter);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [projectId, repoKey, isMasBuild]);

  useEffect(() => {
    let active = true;
    const handleAccountsChanged = () => {
      const seq = ++accountsEventSeqRef.current;
      void Promise.all([
        githubListAccounts().catch(() => null),
        repoKey ? githubGetRepoBinding(repoKey).catch(() => undefined) : Promise.resolve(undefined),
      ]).then(([loadedAccounts, reloadedBinding]) => {
        if (!active || seq !== accountsEventSeqRef.current) return;
        if (loadedAccounts !== null) {
          setAccounts(loadedAccounts);
          setAccountsLoaded(true);
        }
        if (reloadedBinding !== undefined) {
          setBinding(reloadedBinding);
          setBindingLoaded(true);
        }
      });
    };
    const handleAgentRecordsChanged = () => {
      if (!repoKey) return;
      const seq = ++agentEventSeqRef.current;
      void Promise.all([
        listAgentTasks(repoKey).catch(() => [] as AgentTaskRecord[]),
        githubListManagedWorktrees(repoKey).catch(() => [] as GitHubManagedWorktreeRecord[]),
      ]).then(([tasks, worktrees]) => {
        if (!active || seq !== agentEventSeqRef.current) return;
        setLocalTasks(tasks);
        setManagedWorktrees(worktrees);
      });
    };
    window.addEventListener(GITHUB_ACCOUNTS_CHANGED_EVENT, handleAccountsChanged);
    window.addEventListener(AGENT_RECORDS_CHANGED_EVENT, handleAgentRecordsChanged);
    return () => {
      active = false;
      window.removeEventListener(GITHUB_ACCOUNTS_CHANGED_EVENT, handleAccountsChanged);
      window.removeEventListener(AGENT_RECORDS_CHANGED_EVENT, handleAgentRecordsChanged);
    };
  }, [repoKey]);

  const activeRemote = useMemo(() => {
    if (remotes.length === 0) return null;
    return remotes.find((r) => r.name === selectedRemoteName) ?? remotes[0] ?? null;
  }, [remotes, selectedRemoteName]);

  const effectiveAccountId = binding?.accountId ?? null;

  const persistBinding = useCallback(
    async (overrides: Partial<GitHubRepoBinding>) => {
      if (!repoKey || !activeRemote?.host || !activeRemote.owner || !activeRemote.repo) return;
      const seq = ++bindingSeqRef.current;
      const next: GitHubRepoBinding = {
        repoKey,
        host: overrides.host ?? activeRemote.host,
        owner: overrides.owner ?? activeRemote.owner,
        repo: overrides.repo ?? activeRemote.repo,
        remoteName: overrides.remoteName ?? activeRemote.name,
        accountId: overrides.accountId !== undefined ? overrides.accountId : effectiveAccountId,
        branchPattern: overrides.branchPattern !== undefined ? overrides.branchPattern : (binding?.branchPattern ?? null),
        lastFilter: overrides.lastFilter !== undefined ? overrides.lastFilter : activeFilter,
        updatedAt: new Date().toISOString(),
      };
      setBinding(next);
      try {
        const saved = await githubSetRepoBinding(next);
        if (!mountedRef.current || seq !== bindingSeqRef.current) return;
        setBinding(saved);
      } catch {
        // Keep optimistic state if binding persistence fails transiently.
      }
    },
    [repoKey, activeRemote, effectiveAccountId, binding?.branchPattern, activeFilter],
  );

  // Debounce normal search queries.
  useEffect(() => {
    const trimmed = searchText.trim();
    if (trimmed && parseGitHubUrl(trimmed)) return;
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, trimmed ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [searchText]);

  const readyToFetch = remotesLoaded && accountsLoaded && bindingLoaded;
  const canFetchList = Boolean(
    readyToFetch &&
      !offlineMode &&
      activeRemote?.host &&
      activeRemote.owner &&
      activeRemote.repo &&
      accounts.length > 0,
  );
  const fetchParamsKey = readyToFetch
    ? [
        canFetchList ? "1" : "0",
        activeRemote?.host ?? "",
        activeRemote?.owner ?? "",
        activeRemote?.repo ?? "",
        effectiveAccountId ?? "",
        activeFilter,
        stateFilter,
        debouncedQuery,
      ].join("|")
    : "pending";
  const [prevFetchParamsKey, setPrevFetchParamsKey] = useState(fetchParamsKey);
  if (prevFetchParamsKey !== fetchParamsKey) {
    setPrevFetchParamsKey(fetchParamsKey);
    if (readyToFetch) {
      const cached = canFetchList ? swrCacheByKey[fetchParamsKey] : undefined;
      setItems(cached?.items ?? []);
      setPage(1);
      setHasNextPage(cached?.hasNextPage ?? false);
      setNextPage(cached?.nextPage ?? null);
      setFetchedAt(cached?.fetchedAt ?? null);
      setFromCache(cached?.fromCache ?? false);
      setLoadingMore(false);
      setError(null);
      setSyncWarning(null);
      setItemDeltas({});
      setLoading(canFetchList && !cached);
      setBackgroundRefreshing(Boolean(canFetchList && cached));
    }
  }

  const applyListResponse = useCallback(
    (
      response: GitHubTaskListResponse,
      paramsKey: string,
      options: { pageNum: number; append: boolean; silent?: boolean },
    ) => {
      rateLimitRemainingRef.current = response.rateLimitRemaining;
      lastSyncedAtMsRef.current = Date.now();

      if (!options.append && options.pageNum === 1) {
        setSwrCacheByKey((prev) => {
          const keys = Object.keys(prev);
          const next = keys.length >= MAX_SWR_CACHE_ENTRIES && !prev[paramsKey]
            ? Object.fromEntries(keys.slice(1).map((k) => [k, prev[k]]))
            : { ...prev };
          next[paramsKey] = response;
          return next;
        });

        const prevSnapshot = knownSnapshotByKeyRef.current.get(paramsKey);
        const nextSnapshot = new Map<string, GitHubTaskItem>();
        const detectedDeltas: Record<string, TaskDeltaKind> = {};
        const selected = selectedTaskRefLatest.current;

        for (const item of response.items) {
          const key = taskItemMapKey(item);
          nextSnapshot.set(key, item);
          if (prevSnapshot) {
            const delta = classifyTaskDelta(prevSnapshot.get(key), item);
            if (delta) {
              detectedDeltas[key] = delta;
              if (
                selected &&
                selected.kind === item.kind &&
                selected.number === item.number &&
                selected.host.toLowerCase() === item.host.toLowerCase() &&
                selected.owner.toLowerCase() === item.owner.toLowerCase() &&
                selected.repo.toLowerCase() === item.repo.toLowerCase()
              ) {
                onTaskItemUpdatedRef.current?.(item, bindingLatestRef.current);
              }
            }
          }
        }
        knownSnapshotByKeyRef.current.set(paramsKey, nextSnapshot);
        if (prevSnapshot && Object.keys(detectedDeltas).length > 0) {
          setItemDeltas((prev) => {
            const activeKeys = new Set(response.items.map((it) => taskItemMapKey(it)));
            const merged: Record<string, TaskDeltaKind> = {};
            for (const [k, v] of Object.entries(prev)) {
              if (activeKeys.has(k)) merged[k] = v;
            }
            return { ...merged, ...detectedDeltas };
          });
        } else if (!options.silent) {
          setItemDeltas({});
        }
      }

      setItems((prev) => {
        if (!options.append) return response.items;
        const seen = new Set(prev.map((it) => `${it.kind}:${it.number}`));
        const merged = [...prev];
        for (const nextItem of response.items) {
          const key = `${nextItem.kind}:${nextItem.number}`;
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(nextItem);
          }
        }
        return merged;
      });
      setPage(options.pageNum);
      setHasNextPage(response.hasNextPage);
      setNextPage(response.nextPage);
      setFetchedAt(response.fetchedAt);
      setFromCache(response.fromCache);
      setError(null);
      setSyncWarning(null);
    },
    [],
  );

  const fetchTasks = useCallback(
    async (options: { pageNum: number; append: boolean; forceRefresh?: boolean; silent?: boolean }) => {
      if (offlineMode || !activeRemote?.host || !activeRemote.owner || !activeRemote.repo || accounts.length === 0) {
        return;
      }
      if (options.silent && inFlightRef.current) {
        return;
      }
      const seq = ++requestSeqRef.current;
      inFlightRef.current = true;
      if (options.append) {
        setLoadingMore(true);
      } else if (options.silent) {
        setBackgroundRefreshing(true);
      } else {
        setLoading(true);
        setError(null);
        setSyncWarning(null);
      }
      try {
        const response = await githubListTasks({
          host: activeRemote.host,
          owner: activeRemote.owner,
          repo: activeRemote.repo,
          accountId: effectiveAccountId,
          filter: activeFilter,
          state: stateFilter,
          query: debouncedQuery || null,
          page: options.pageNum,
          forceRefresh: options.forceRefresh,
        });
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        applyListResponse(response, fetchParamsKey, options);
      } catch (err) {
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        const parsed = parseGitHubError(err);
        if (options.silent) {
          setSyncWarning(parsed.message || t("codeReview.tasks.syncWarning"));
        } else {
          setError(parsed);
        }
      } finally {
        if (seq === requestSeqRef.current) {
          inFlightRef.current = false;
        }
        if (mountedRef.current && seq === requestSeqRef.current) {
          setLoading(false);
          setBackgroundRefreshing(false);
          setLoadingMore(false);
        }
      }
    },
    [
      offlineMode,
      activeRemote,
      accounts.length,
      effectiveAccountId,
      activeFilter,
      stateFilter,
      debouncedQuery,
      applyListResponse,
      fetchParamsKey,
      t,
    ],
  );

  useEffect(() => {
    if (!readyToFetch) return;
    const seq = ++requestSeqRef.current;
    if (!canFetchList || !activeRemote?.host || !activeRemote.owner || !activeRemote.repo) {
      inFlightRef.current = false;
      return;
    }
    let active = true;
    inFlightRef.current = true;
    const hasWarmCache = Boolean(knownSnapshotByKeyRef.current.has(fetchParamsKey));
    void githubListTasks({
      host: activeRemote.host,
      owner: activeRemote.owner,
      repo: activeRemote.repo,
      accountId: effectiveAccountId,
      filter: activeFilter,
      state: stateFilter,
      query: debouncedQuery || null,
      page: 1,
      forceRefresh: false,
    })
      .then((response) => {
        if (!active || seq !== requestSeqRef.current) return;
        applyListResponse(response, fetchParamsKey, { pageNum: 1, append: false, silent: hasWarmCache });
        setLoading(false);
        setBackgroundRefreshing(false);
      })
      .catch((err: unknown) => {
        if (!active || seq !== requestSeqRef.current) return;
        const parsed = parseGitHubError(err);
        if (hasWarmCache) {
          setSyncWarning(parsed.message || t("codeReview.tasks.syncWarning"));
        } else {
          setError(parsed);
        }
        setLoading(false);
        setBackgroundRefreshing(false);
      })
      .finally(() => {
        if (seq === requestSeqRef.current) {
          inFlightRef.current = false;
        }
      });
    return () => {
      active = false;
    };
  }, [
    readyToFetch,
    canFetchList,
    activeRemote,
    effectiveAccountId,
    activeFilter,
    stateFilter,
    debouncedQuery,
    fetchParamsKey,
    applyListResponse,
    t,
  ]);

  // Automatic background refresh: periodic polling + window focus + visibility regain + panel open.
  const canAutoRefresh = Boolean(
    canFetchList &&
      !offlineMode &&
      !debouncedQuery &&
      page === 1 &&
      (!error ||
        (error.code !== "rate_limited" &&
          error.code !== "unauthenticated" &&
          error.code !== "sso_required" &&
          error.code !== "offline")),
  );

  const triggerSilentAutoRefresh = useCallback(
    (forceThrottleBypass = false) => {
      if (!canAutoRefresh) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (rateLimitRemainingRef.current !== null && rateLimitRemainingRef.current < 10) return;
      if (!forceThrottleBypass && Date.now() - lastSyncedAtMsRef.current < FOCUS_REFRESH_THROTTLE_MS) {
        return;
      }
      void fetchTasks({ pageNum: 1, append: false, forceRefresh: false, silent: true });
    },
    [canAutoRefresh, fetchTasks],
  );

  useEffect(() => {
    const justBecameVisible = visible && !prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (justBecameVisible) {
      triggerSilentAutoRefresh(false);
    }
  }, [visible, triggerSilentAutoRefresh]);

  useEffect(() => {
    if (!canAutoRefresh) return;
    const intervalMs = visible ? AUTO_REFRESH_VISIBLE_MS : AUTO_REFRESH_BACKGROUND_MS;
    const intervalId = window.setInterval(() => {
      triggerSilentAutoRefresh(true);
    }, intervalMs);

    const onFocusOrVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      triggerSilentAutoRefresh(false);
    };
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [canAutoRefresh, visible, triggerSilentAutoRefresh]);

  const unreadUpdatesCount = Object.keys(itemDeltas).length;

  useEffect(() => {
    if (!onTasksStatusChange) return;
    const actionableCount = canFetchList && stateFilter === "open"
      ? items.length
      : 0;
    onTasksStatusChange({
      actionableCount,
      unreadUpdatesCount,
      syncing: loading || backgroundRefreshing,
    });
  }, [
    onTasksStatusChange,
    canFetchList,
    stateFilter,
    items.length,
    unreadUpdatesCount,
    loading,
    backgroundRefreshing,
  ]);

  const openParsedUrl = useCallback(
    async (parsed: ParsedGitHubUrl) => {
      const seq = ++openUrlSeqRef.current;
      const isRepoMatched = remotes.some(
        (r) =>
          r.host?.toLowerCase() === parsed.host.toLowerCase() &&
          r.owner?.toLowerCase() === parsed.owner.toLowerCase() &&
          r.repo?.toLowerCase() === parsed.repo.toLowerCase(),
      );
      const targetBinding = isRepoMatched ? binding : null;
      const targetAccountId = isRepoMatched ? effectiveAccountId : null;

      const existing = items.find(
        (it) =>
          it.kind === parsed.kind &&
          it.number === parsed.number &&
          it.host.toLowerCase() === parsed.host.toLowerCase() &&
          it.owner.toLowerCase() === parsed.owner.toLowerCase() &&
          it.repo.toLowerCase() === parsed.repo.toLowerCase(),
      );
      if (existing) {
        onSelectTask(existing, targetBinding);
        return;
      }
      try {
        const detail = await githubGetTaskDetail({
          host: parsed.host,
          owner: parsed.owner,
          repo: parsed.repo,
          kind: parsed.kind,
          number: parsed.number,
          accountId: targetAccountId,
        });
        if (!mountedRef.current || seq !== openUrlSeqRef.current) return;
        if (detail?.item) {
          onSelectTask(detail.item, targetBinding);
          return;
        }
      } catch {
        // Fall through to synthesized item so detail pane can open and surface any auth/fetch state.
      }
      if (!mountedRef.current || seq !== openUrlSeqRef.current) return;
      onSelectTask(fallbackItemFromParsedUrl(parsed), targetBinding);
    },
    [remotes, items, binding, effectiveAccountId, onSelectTask],
  );

  // Handle externally queued pendingUrlRef (e.g. from global command bar).
  useEffect(() => {
    if (!pendingUrlRef) {
      lastConsumedPendingUrlRef.current = null;
      return;
    }
    if (!bindingLoaded || !accountsLoaded || !remotesLoaded) return;
    if (lastConsumedPendingUrlRef.current === pendingUrlRef.url) return;
    lastConsumedPendingUrlRef.current = pendingUrlRef.url;
    void openParsedUrl(pendingUrlRef);
    onConsumePendingUrl?.();
  }, [pendingUrlRef, bindingLoaded, accountsLoaded, remotesLoaded, openParsedUrl, onConsumePendingUrl]);

  const localTaskKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const task of localTasks) {
      const ref = task.externalRef;
      if (ref && ref.provider === "github") {
        keys.add(githubExternalKey(ref.host, ref.owner, ref.repo, ref.kind, ref.number));
      }
    }
    return keys;
  }, [localTasks]);

  const worktreesByExternalKey = useMemo(() => {
    const map = new Map<string, GitHubManagedWorktreeRecord>();
    for (const wt of managedWorktrees) {
      map.set(wt.externalKey.toLowerCase(), wt);
    }
    return map;
  }, [managedWorktrees]);

  const handleSelectFilter = (nextFilter: GitHubTaskFilter, nextPrimary: PrimaryTab) => {
    userChangedFilterRef.current = true;
    setPrimaryTab(nextPrimary);
    setActiveFilter(nextFilter);
    if (nextFilter === "assigned" || nextFilter === "issues") setIssuesSubFilter(nextFilter);
    if (nextFilter === "review_requested" || nextFilter === "my_prs" || nextFilter === "pulls") {
      setPullsSubFilter(nextFilter);
    }
    void persistBinding({ lastFilter: nextFilter });
  };

  const handleShowAllOpen = () => {
    const nextFilter: GitHubTaskFilter = activeFilter === "assigned" ? "issues" : "all";
    const nextPrimary: PrimaryTab = nextFilter === "issues" ? "issues" : "needs_action";
    handleSelectFilter(nextFilter, nextPrimary);
  };

  const handleRemoteChange = (nextRemoteName: string) => {
    setSelectedRemoteName(nextRemoteName);
    const remote = remotes.find((r) => r.name === nextRemoteName);
    if (remote?.host && remote.owner && remote.repo) {
      void persistBinding({
        remoteName: remote.name,
        host: remote.host,
        owner: remote.owner,
        repo: remote.repo,
      });
    }
  };

  const handleAccountChange = (nextValue: string) => {
    const nextAccountId = nextValue || null;
    void persistBinding({ accountId: nextAccountId });
  };

  const handleSearchChange = (value: string) => {
    const parsed = parseGitHubUrl(value);
    if (parsed) {
      setSearchText("");
      setDebouncedQuery("");
      void openParsedUrl(parsed);
      return;
    }
    setSearchText(value);
  };

  const handleSearchPaste = (event: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData("text");
    const parsed = parseGitHubUrl(pasted);
    if (parsed) {
      event.preventDefault();
      setSearchText("");
      setDebouncedQuery("");
      void openParsedUrl(parsed);
    }
  };

  const repoWebUrl =
    activeRemote?.host && activeRemote.owner && activeRemote.repo
      ? `https://${activeRemote.host}/${activeRemote.owner}/${activeRemote.repo}`
      : null;

  const isNotConnected = accountsLoaded && (accounts.length === 0 || error?.code === "unauthenticated");
  const isNoRemote = remotesLoaded && remotes.length === 0;
  const isSoloEmpty =
    readyToFetch &&
    !loading &&
    !error &&
    items.length === 0 &&
    !hasNextPage &&
    page === 1 &&
    !debouncedQuery &&
    stateFilter === "open" &&
    (activeFilter === "needs_action" || activeFilter === "assigned");

  const primaryTabs: ReadonlyArray<{ tab: PrimaryTab; filter: GitHubTaskFilter; label: string }> = [
    { tab: "needs_action", filter: "needs_action", label: t("codeReview.tasks.filterNeedsAction") },
    { tab: "issues", filter: issuesSubFilter, label: t("codeReview.tasks.filterIssues") },
    { tab: "pulls", filter: pullsSubFilter, label: t("codeReview.tasks.filterPrs") },
  ];

  const handleTabsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const { key } = event;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
    const currentIndex = primaryTabs.findIndex((entry) => entry.tab === primaryTab);
    if (currentIndex < 0) return;
    event.preventDefault();
    const nextIndex =
      key === "Home"
        ? 0
        : key === "End"
          ? primaryTabs.length - 1
          : (currentIndex + (key === "ArrowRight" ? 1 : -1) + primaryTabs.length) % primaryTabs.length;
    const nextEntry = primaryTabs[nextIndex];
    handleSelectFilter(nextEntry.filter, nextEntry.tab);
    const buttons = tabListRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIndex]?.focus();
  };

  const checkStatusLabel = (tone: "success" | "failure" | "pending" | "unknown"): string => {
    if (tone === "success") return t("codeReview.tasks.checkStatusPassing");
    if (tone === "failure") return t("codeReview.tasks.checkStatusFailing");
    if (tone === "pending") return t("codeReview.tasks.checkStatusPending");
    return t("codeReview.tasks.checkStatusUnknown");
  };

  useEffect(() => {
    if (!sourcePopoverOpen) return;
    const handlePointerDown = (event: globalThis.MouseEvent) => {
      if (sourcePopoverRef.current && !sourcePopoverRef.current.contains(event.target as Node)) {
        setSourcePopoverOpen(false);
      }
    };
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setSourcePopoverOpen(false);
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKey);
    };
  }, [sourcePopoverOpen]);

  useEffect(() => {
    if (!rowMenu) return;
    const firstItem = rowMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    firstItem?.focus();
    const handlePointerDown = (event: globalThis.MouseEvent) => {
      if (rowMenuRef.current && !rowMenuRef.current.contains(event.target as Node)) {
        setRowMenu(null);
      }
    };
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setRowMenu(null);
    };
    const handleDismiss = () => setRowMenu(null);
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKey);
    window.addEventListener("scroll", handleDismiss, true);
    window.addEventListener("resize", handleDismiss);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("scroll", handleDismiss, true);
      window.removeEventListener("resize", handleDismiss);
    };
  }, [rowMenu]);

  const handleRowMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const { key } = event;
    if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;
    const itemsInMenu = rowMenuRef.current
      ? [...rowMenuRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      : [];
    if (itemsInMenu.length === 0) return;
    event.preventDefault();
    const currentIndex = itemsInMenu.indexOf(document.activeElement as HTMLButtonElement);
    const nextIndex =
      key === "Home"
        ? 0
        : key === "End"
          ? itemsInMenu.length - 1
          : currentIndex < 0
            ? 0
            : (currentIndex + (key === "ArrowDown" ? 1 : -1) + itemsInMenu.length) % itemsInMenu.length;
    itemsInMenu[nextIndex]?.focus();
  };

  const copyPlainText = useCallback((value: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).catch(() => undefined);
    }
  }, []);

  const handleRowContextMenu = (
    event: MouseEvent<HTMLDivElement>,
    item: GitHubTaskItem,
    worktree: GitHubManagedWorktreeRecord | undefined,
  ) => {
    event.preventDefault();
    const menuWidth = 220;
    const menuHeight = onDispatchToAgent && !offlineMode ? 196 : 148;
    const maxX = typeof window !== "undefined" ? Math.max(8, window.innerWidth - menuWidth - 8) : event.clientX;
    const maxY = typeof window !== "undefined" ? Math.max(8, window.innerHeight - menuHeight - 8) : event.clientY;
    setRowMenu({
      item,
      worktree,
      x: Math.min(event.clientX, maxX),
      y: Math.min(event.clientY, maxY),
    });
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const target = event.target as HTMLElement | null;
    if (!target?.classList.contains("code-tasks-row-main")) return;
    const buttons = listRef.current
      ? [...listRef.current.querySelectorAll<HTMLButtonElement>("button.code-tasks-row-main")]
      : [];
    const index = buttons.indexOf(target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const nextIndex =
      event.key === "ArrowDown"
        ? Math.min(buttons.length - 1, index + 1)
        : Math.max(0, index - 1);
    buttons[nextIndex]?.focus();
  };

  const hasCustomSourceSelection = Boolean(
    effectiveAccountId || (remotes.length > 1 && selectedRemoteName && selectedRemoteName !== remotes[0]?.name),
  );
  const showSourcePopoverTrigger = remotes.length > 1 || accounts.length > 0;
  const repoSlug =
    activeRemote?.owner && activeRemote?.repo ? `${activeRemote.owner}/${activeRemote.repo}` : undefined;
  const hasScopeChips =
    primaryTab === "issues" ||
    primaryTab === "pulls" ||
    (primaryTab === "needs_action" && activeFilter === "all");

  return (
    <section
      className="code-tasks-panel ds-surface"
      aria-label={t("codeReview.tasks.title")}
      hidden={!visible}
    >
      <header className="code-tasks-header">
        <h2 className="code-tasks-header-title" title={repoSlug}>
          <ActionIcon name="github" />
          <span>{t("codeReview.tasks.title")}</span>
        </h2>
        <div className="code-tasks-header-actions">
          {showSourcePopoverTrigger && (
            <div className="code-tasks-source-anchor" ref={sourcePopoverRef}>
              <button
                type="button"
                className="code-tasks-icon-btn"
                data-active={sourcePopoverOpen || undefined}
                aria-label={t("codeReview.tasks.sourceOptions")}
                aria-expanded={sourcePopoverOpen}
                aria-haspopup="dialog"
                title={t("codeReview.tasks.sourceOptions")}
                onClick={() => setSourcePopoverOpen((prev) => !prev)}
              >
                <ActionIcon name="settings" />
                {hasCustomSourceSelection && <span className="code-tasks-source-dot" aria-hidden="true" />}
              </button>
              {sourcePopoverOpen && (
                <div
                  className="code-tasks-source-popover"
                  role="dialog"
                  aria-label={t("codeReview.tasks.sourceOptions")}
                >
                  {repoSlug && <div className="code-tasks-popover-repo">{repoSlug}</div>}
                  {remotes.length > 1 && (
                    <label className="code-tasks-popover-field">
                      <span>{t("codeReview.tasks.remoteLabel")}</span>
                      <select
                        className="ds-select"
                        value={activeRemote?.name ?? ""}
                        onChange={(event) => handleRemoteChange(event.target.value)}
                      >
                        {remotes.map((remote) => (
                          <option key={remote.name} value={remote.name}>
                            {remote.name} ({remote.owner}/{remote.repo})
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {accounts.length > 0 && (
                    <label className="code-tasks-popover-field">
                      <span>{t("codeReview.tasks.accountLabel")}</span>
                      <select
                        className="ds-select"
                        value={effectiveAccountId ?? ""}
                        onChange={(event) => handleAccountChange(event.target.value)}
                      >
                        <option value="">{t("settings.github.defaultAccount")}</option>
                        {accounts.map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            @{acc.login} ({acc.host})
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <div className="code-tasks-popover-sep" />
                  <button
                    type="button"
                    className="code-tasks-popover-link"
                    onClick={() => {
                      setSourcePopoverOpen(false);
                      onOpenSettings();
                    }}
                  >
                    <span>{t("codeReview.tasks.manageGitHubSettings")}</span>
                    <ActionIcon name="chevronRight" />
                  </button>
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            className="code-tasks-icon-btn"
            data-spinning={loading || backgroundRefreshing || undefined}
            aria-label={t("codeReview.tasks.refresh")}
            title={t("codeReview.tasks.refresh")}
            disabled={loading || backgroundRefreshing || offlineMode || !activeRemote || accounts.length === 0}
            onClick={() => {
              void fetchTasks({ pageNum: 1, append: false, forceRefresh: true });
            }}
          >
            <ActionIcon name="refresh" />
          </button>
          {repoWebUrl && (
            <button
              type="button"
              className="code-tasks-icon-btn"
              aria-label={t("codeReview.tasks.openOnGitHub")}
              title={t("codeReview.tasks.openOnGitHub")}
              onClick={() => openExternal(repoWebUrl)}
            >
              <ActionIcon name="externalLink" />
            </button>
          )}
        </div>
      </header>

      <div className="code-tasks-controls">
        <div className="code-tasks-search-wrap">
          <ActionIcon name="search" className="code-tasks-search-icon" />
          <input
            type="search"
            className="code-tasks-search-input"
            value={searchText}
            placeholder={t("codeReview.tasks.searchPlaceholder")}
            aria-label={t("codeReview.tasks.searchPlaceholder")}
            onChange={(event) => handleSearchChange(event.target.value)}
            onPaste={handleSearchPaste}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") {
                const parsed = parseGitHubUrl(searchText);
                if (parsed) {
                  event.preventDefault();
                  setSearchText("");
                  setDebouncedQuery("");
                  void openParsedUrl(parsed);
                } else {
                  setDebouncedQuery(searchText.trim());
                }
              }
            }}
          />
          {searchText && (
            <button
              type="button"
              className="code-tasks-search-clear"
              aria-label={t("codeReview.tasks.clearSearch")}
              title={t("codeReview.tasks.clearSearch")}
              onClick={() => {
                setSearchText("");
                setDebouncedQuery("");
              }}
            >
              <ActionIcon name="close" />
            </button>
          )}
        </div>

        {!isNotConnected && !isNoRemote && !offlineMode && (
          <div
            ref={tabListRef}
            className="code-tasks-segmented"
            role="tablist"
            aria-label={t("codeReview.tasks.title")}
            onKeyDown={handleTabsKeyDown}
          >
            {primaryTabs.map(({ tab, filter, label }) => {
              const selected = primaryTab === tab;
              return (
                <button
                  key={tab}
                  id={tabIdFor(tab)}
                  type="button"
                  role="tab"
                  tabIndex={selected ? 0 : -1}
                  aria-selected={selected}
                  aria-controls={tabPanelId}
                  title={label}
                  className="code-tasks-segment"
                  onClick={() => handleSelectFilter(filter, tab)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {!isNotConnected && !isNoRemote && !offlineMode && (
        <div className="code-tasks-filter-bar" data-has-scope={hasScopeChips || undefined}>
          {hasScopeChips && (
            <div className="code-tasks-scope-chips">
              {primaryTab === "needs_action" && activeFilter === "all" && (
                <>
                  <button
                    type="button"
                    className="code-tasks-chip"
                    aria-pressed={false}
                    onClick={() => handleSelectFilter("needs_action", "needs_action")}
                  >
                    {t("codeReview.tasks.filterNeedsAction")}
                  </button>
                  <button
                    type="button"
                    className="code-tasks-chip"
                    aria-pressed={true}
                    onClick={() => handleSelectFilter("all", "needs_action")}
                  >
                    {t("codeReview.tasks.subFilterAll")}
                  </button>
                </>
              )}

              {primaryTab === "issues" && (
                <>
                  <button
                    type="button"
                    className="code-tasks-chip"
                    aria-pressed={activeFilter === "assigned"}
                    onClick={() => handleSelectFilter("assigned", "issues")}
                  >
                    {t("codeReview.tasks.subFilterAssigned")}
                  </button>
                  <button
                    type="button"
                    className="code-tasks-chip"
                    aria-pressed={activeFilter === "issues"}
                    onClick={() => handleSelectFilter("issues", "issues")}
                  >
                    {t("codeReview.tasks.subFilterAll")}
                  </button>
                </>
              )}

              {primaryTab === "pulls" && (
                <>
                  <button
                    type="button"
                    className="code-tasks-chip"
                    aria-pressed={activeFilter === "review_requested"}
                    onClick={() => handleSelectFilter("review_requested", "pulls")}
                  >
                    {t("codeReview.tasks.subFilterReviewRequested")}
                  </button>
                  <button
                    type="button"
                    className="code-tasks-chip"
                    aria-pressed={activeFilter === "my_prs"}
                    onClick={() => handleSelectFilter("my_prs", "pulls")}
                  >
                    {t("codeReview.tasks.subFilterMyPrs")}
                  </button>
                  <button
                    type="button"
                    className="code-tasks-chip"
                    aria-pressed={activeFilter === "pulls"}
                    onClick={() => handleSelectFilter("pulls", "pulls")}
                  >
                    {t("codeReview.tasks.subFilterAll")}
                  </button>
                </>
              )}
            </div>
          )}

          <div className="code-tasks-state-group" role="group" aria-label={t("codeReview.tasks.title")}>
            {(
              [
                ["open", t("codeReview.tasks.stateOpen")],
                ["closed", t("codeReview.tasks.stateClosed")],
                ["all", t("codeReview.tasks.stateAll")],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="code-tasks-state-btn"
                aria-pressed={stateFilter === value}
                onClick={() => setStateFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {!isNotConnected && !isNoRemote && !offlineMode && (backgroundRefreshing || syncWarning || unreadUpdatesCount > 0) && (
        <div
          className="code-tasks-live-strip"
          data-tone={syncWarning && !backgroundRefreshing ? "warning" : undefined}
          role="status"
          aria-live="polite"
        >
          <span className="code-tasks-live-strip-main">
            <span
              className="code-tasks-live-dot"
              data-syncing={backgroundRefreshing || undefined}
              data-tone={syncWarning && !backgroundRefreshing ? "warning" : undefined}
              aria-hidden="true"
            />
            <span>
              {backgroundRefreshing
                ? t("codeReview.tasks.autoSyncing")
                : syncWarning
                  ? syncWarning
                  : t("codeReview.tasks.liveUpdatesBanner", { count: unreadUpdatesCount })}
            </span>
          </span>
          {!backgroundRefreshing && syncWarning ? (
            <button
              type="button"
              className="code-tasks-live-strip-action"
              onClick={() => {
                void fetchTasks({ pageNum: 1, append: false, forceRefresh: true, silent: items.length > 0 });
              }}
            >
              {t("codeReview.tasks.refresh")}
            </button>
          ) : !backgroundRefreshing && unreadUpdatesCount > 0 ? (
            <button
              type="button"
              className="code-tasks-live-strip-action"
              onClick={() => setItemDeltas({})}
            >
              {t("codeReview.tasks.liveUpdatesClear")}
            </button>
          ) : null}
        </div>
      )}

      <div
        id={tabPanelId}
        role="tabpanel"
        aria-labelledby={tabIdFor(primaryTab)}
        className="code-tasks-body"
      >
        {offlineMode || error?.code === "offline" ? (
          <div className="code-tasks-banner" data-tone="warning" role="status">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>{t("settings.github.offlineNotice")}</span>
            </div>
          </div>
        ) : isNotConnected ? (
          <EmptyState
            compact
            icon={<ActionIcon name="github" />}
            title={t("codeReview.tasks.notConnectedTitle")}
            description={t("codeReview.tasks.notConnectedBody")}
            actions={
              <Button variant="primary" size="small" onClick={onOpenSettings}>
                {t("codeReview.tasks.connectGitHub")}
              </Button>
            }
          />
        ) : isNoRemote ? (
          <EmptyState
            compact
            icon={<ActionIcon name="git" />}
            title={t("codeReview.tasks.noRemoteTitle")}
            description={t("codeReview.tasks.noRemoteBody")}
          />
        ) : error ? (
          <div className="code-tasks-banner" data-tone="danger" role="alert">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>{error.message || t("settings.github.unexpectedError")}</span>
              <div className="code-tasks-banner-actions">
                {error.code === "sso_required" && error.ssoUrl && (
                  <Button
                    variant="primary"
                    size="small"
                    onClick={() => openExternal(error.ssoUrl!)}
                  >
                    {t("settings.github.ssoAction")}
                  </Button>
                )}
                <Button
                  size="small"
                  onClick={() => {
                    void fetchTasks({ pageNum: 1, append: false, forceRefresh: true });
                  }}
                >
                  {t("codeReview.tasks.refresh")}
                </Button>
              </div>
            </div>
          </div>
        ) : !readyToFetch || (loading && items.length === 0) ? (
          <div role="status" className="code-tasks-skeleton" aria-label={t("navigation.loadingWorkspace")}>
            <span className="code-tasks-sr-only">{t("navigation.loadingWorkspace")}</span>
            <div className="code-tasks-skeleton-row" aria-hidden="true" />
            <div className="code-tasks-skeleton-row" aria-hidden="true" />
            <div className="code-tasks-skeleton-row" aria-hidden="true" />
          </div>
        ) : isSoloEmpty ? (
          <EmptyState
            compact
            className="code-tasks-empty"
            icon={<ActionIcon name="taskCheck" />}
            title={t("codeReview.tasks.soloEmptyHint")}
            actions={
              <Button size="small" onClick={handleShowAllOpen}>
                {t("codeReview.tasks.showAllOpen")}
              </Button>
            }
          />
        ) : !loading && items.length === 0 && !hasNextPage ? (
          <EmptyState
            compact
            className="code-tasks-empty"
            icon={<ActionIcon name="search" />}
            title={t("codeReview.tasks.emptyResults")}
          />
        ) : (
          <>
            {items.length > 0 && (
              <ul ref={listRef} className="code-tasks-list" onKeyDown={handleListKeyDown}>
                {items.map((item) => {
                  const extKey = githubExternalKey(item.host, item.owner, item.repo, item.kind, item.number);
                  const deltaKind = itemDeltas[extKey.toLowerCase()];
                  const hasLocalTask = localTaskKeys.has(extKey);
                  const worktree = worktreesByExternalKey.get(extKey.toLowerCase());
                  const checkTone = normalizeCheckTone(item.checkState);
                  const checkLabel = checkTone ? checkStatusLabel(checkTone) : undefined;
                  const linkedPrLabel =
                    item.linkedPrNumbers.length > 0
                      ? t("codeReview.tasks.linkedPrCount", { count: item.linkedPrNumbers.length })
                      : undefined;
                  const relativeTime = formatRelativeTime(item.updatedAt, locale, t);
                  const isSelected = Boolean(
                    selectedTaskRef &&
                      selectedTaskRef.kind === item.kind &&
                      selectedTaskRef.number === item.number &&
                      selectedTaskRef.host.toLowerCase() === item.host.toLowerCase() &&
                      selectedTaskRef.owner.toLowerCase() === item.owner.toLowerCase() &&
                      selectedTaskRef.repo.toLowerCase() === item.repo.toLowerCase(),
                  );

                  const dispatchLabel = t(
                    item.kind === "pr"
                      ? "codeReview.tasks.dispatchToAgentPr"
                      : "codeReview.tasks.dispatchToAgentIssue",
                  );

                  const isContextTarget = Boolean(
                    rowMenu
                    && rowMenu.item.kind === item.kind
                    && rowMenu.item.number === item.number,
                  );

                  return (
                    <li key={`${item.kind}-${item.number}`}>
                      <div
                        className="code-tasks-row"
                        data-selected={isSelected || undefined}
                        data-context-target={isContextTarget || undefined}
                        data-has-delta={deltaKind ? "true" : undefined}
                        onContextMenu={(event) => handleRowContextMenu(event, item, worktree)}
                      >
                        <div className="code-tasks-row-head">
                          <button
                            type="button"
                            className="code-tasks-row-main"
                            aria-current={isSelected ? "true" : undefined}
                            onClick={() => {
                              if (deltaKind) {
                                setItemDeltas((prev) => {
                                  const next = { ...prev };
                                  delete next[extKey.toLowerCase()];
                                  return next;
                                });
                              }
                              onSelectTask(item, binding);
                            }}
                          >
                            <span className="code-tasks-row-icon" data-state={iconStateForItem(item)}>
                              <ActionIcon name={item.kind === "pr" ? "pullRequest" : "issueOpen"} />
                            </span>
                            <div className="code-tasks-row-text">
                              <span className="code-tasks-row-title">{item.title}</span>
                              <div className="code-tasks-row-meta">
                                <span className="code-tasks-row-number">#{item.number}</span>
                                {deltaKind && (
                                  <span className="code-tasks-delta-pill" data-kind={deltaKind}>
                                    {deltaLabelForKind(deltaKind, t)}
                                  </span>
                                )}
                                {item.author && (
                                  <span className="code-tasks-row-author">@{item.author}</span>
                                )}
                                {relativeTime && (
                                  <span className="code-tasks-row-time" title={item.updatedAt}>
                                    {relativeTime}
                                  </span>
                                )}
                                {item.isDraft && (
                                  <span className="code-tasks-badge">{t("codeReview.tasks.draftBadge")}</span>
                                )}
                                {item.state === "merged" && (
                                  <span className="code-tasks-badge" data-tone="logical">
                                    {t("codeReview.tasks.mergedBadge")}
                                  </span>
                                )}
                                {item.state !== "open" && item.state !== "merged" && (
                                  <span className="code-tasks-badge" data-tone="danger">
                                    {t("codeReview.tasks.closedBadge")}
                                  </span>
                                )}
                                {item.isFork && (
                                  <span className="code-tasks-badge" data-tone="warning">
                                    {t("codeReview.tasks.forkBadge")}
                                  </span>
                                )}
                                {hasLocalTask && (
                                  <span className="code-tasks-badge" data-tone="accent">
                                    {t("codeReview.tasks.localActive")}
                                  </span>
                                )}
                                {checkTone && checkLabel && (
                                  <span
                                    className="code-tasks-check-dot"
                                    role="img"
                                    data-check={checkTone === "unknown" ? undefined : checkTone}
                                    title={checkLabel}
                                    aria-label={checkLabel}
                                  />
                                )}
                                {item.linkedPrNumbers.length > 0 && linkedPrLabel && (
                                  <span
                                    className="code-tasks-badge"
                                    title={linkedPrLabel}
                                    aria-label={linkedPrLabel}
                                  >
                                    <ActionIcon name="pullRequest" />
                                    {item.linkedPrNumbers.length}
                                  </span>
                                )}
                              </div>
                            </div>
                          </button>
                          {onDispatchToAgent && !offlineMode && (
                            <button
                              type="button"
                              className="code-tasks-row-agent-btn"
                              aria-label={`${dispatchLabel} #${item.number}`}
                              title={dispatchLabel}
                              onClick={() => onDispatchToAgent(item, binding)}
                            >
                              <ActionIcon name="ai" />
                            </button>
                          )}
                        </div>
                        {item.state !== "open" && worktree && onCleanWorktree && (
                          <div className="code-tasks-row-footer">
                            <Button
                              size="small"
                              variant="ghost"
                              onClick={() => {
                                onCleanWorktree(worktree.worktreePath, `#${item.number} ${item.title}`);
                              }}
                            >
                              <ActionIcon name="trash" />
                              <span>{t("codeReview.tasks.cleanWorktree")}</span>
                            </Button>
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {hasNextPage && nextPage !== null && (
              <div className="code-tasks-load-more">
                <Button
                  size="small"
                  busy={loadingMore}
                  onClick={() => {
                    void fetchTasks({ pageNum: nextPage, append: true });
                  }}
                >
                  {t("codeReview.tasks.loadMore")}
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      {rowMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={rowMenuRef}
            className="code-tasks-context-menu ds-surface"
            role="menu"
            aria-label={t("codeReview.tasks.rowMenuLabel")}
            style={{ left: rowMenu.x, top: rowMenu.y }}
            onKeyDown={handleRowMenuKeyDown}
          >
            {onDispatchToAgent && !offlineMode && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="code-tasks-context-item"
                  onClick={() => {
                    onDispatchToAgent(rowMenu.item, binding);
                    setRowMenu(null);
                  }}
                >
                  <ActionIcon name="ai" />
                  <span>
                    {t(
                      rowMenu.item.kind === "pr"
                        ? "codeReview.tasks.dispatchToAgentPr"
                        : "codeReview.tasks.dispatchToAgentIssue",
                    )}
                  </span>
                </button>
                <div className="code-tasks-context-sep" role="separator" />
              </>
            )}
            <button
              type="button"
              role="menuitem"
              className="code-tasks-context-item"
              onClick={() => {
                openExternal(rowMenu.item.url);
                setRowMenu(null);
              }}
            >
              <ActionIcon name="externalLink" />
              <span>{t("codeReview.tasks.openOnGitHub")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="code-tasks-context-item"
              onClick={() => {
                copyPlainText(rowMenu.item.url);
                setRowMenu(null);
              }}
            >
              <ActionIcon name="copy" />
              <span>{t("codeReview.tasks.copyLink")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="code-tasks-context-item"
              onClick={() => {
                copyPlainText(`#${rowMenu.item.number}`);
                setRowMenu(null);
              }}
            >
              <ActionIcon name="codeDocument" />
              <span>{t("codeReview.tasks.copyNumber", { number: rowMenu.item.number })}</span>
            </button>
            {rowMenu.item.state !== "open" && rowMenu.worktree && onCleanWorktree && (
              <>
                <div className="code-tasks-context-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="code-tasks-context-item"
                  data-destructive="true"
                  onClick={() => {
                    onCleanWorktree(
                      rowMenu.worktree!.worktreePath,
                      `#${rowMenu.item.number} ${rowMenu.item.title}`,
                    );
                    setRowMenu(null);
                  }}
                >
                  <ActionIcon name="trash" />
                  <span>{t("codeReview.tasks.cleanWorktree")}</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}

      {fetchedAt && !error && !offlineMode && !isNotConnected && !isNoRemote && (
        <footer className="code-tasks-footer-meta">
          <span className="code-tasks-footer-live">
            <span
              className="code-tasks-live-dot"
              data-syncing={backgroundRefreshing || undefined}
              aria-hidden="true"
            />
            <span>
              {backgroundRefreshing
                ? t("codeReview.tasks.autoSyncing")
                : fromCache
                  ? t("codeReview.tasks.cachedAt", { time: formatShortTime(fetchedAt, locale) })
                  : t("codeReview.tasks.autoSyncIdle", { time: formatShortTime(fetchedAt, locale) })}
            </span>
          </span>
        </footer>
      )}
    </section>
  );
}
