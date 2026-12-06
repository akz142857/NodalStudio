import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../../design-system/Button";
import { EmptyState } from "../../../design-system/EmptyState";
import { useI18n } from "../../../i18n";
import {
  codeReviewListGitRemotes,
  GITHUB_ACCOUNTS_CHANGED_EVENT,
  githubGetRepoBinding,
  githubGetTaskDetail,
  githubListAccounts,
  githubListManagedWorktrees,
  githubListTasks,
  githubSetRepoBinding,
  parseGitHubError,
  type GitHubAccountSummary,
  type GitHubManagedWorktreeRecord,
  type GitHubRepoBinding,
  type GitHubTaskFilter,
  type GitHubTaskItem,
  type GitHubTaskKind,
  type GitRemoteInfo,
  type ParsedGitHubError,
} from "../../../platform/github";
import { ActionIcon } from "../../ActionIcon";
import { githubExternalKey, parseGitHubUrl, type ParsedGitHubUrl } from "../../github/github-url";
import { AGENT_RECORDS_CHANGED_EVENT, listAgentTasks } from "../agents/agent-storage";
import type { AgentTaskRecord } from "../agents/agent-types";
import "./code-tasks.css";

export interface CodeTasksPanelProps {
  projectId?: string;
  repoKey?: string;
  offlineMode?: boolean;
  selectedTaskRef?: { kind: GitHubTaskKind; number: number; host: string; owner: string; repo: string } | null;
  pendingUrlRef?: ParsedGitHubUrl | null;
  onConsumePendingUrl?: () => void;
  onSelectTask: (item: GitHubTaskItem, binding: GitHubRepoBinding | null) => void;
  onOpenSettings: () => void;
  onCleanWorktree?: (worktreePath: string, label: string) => void;
  onOpenExternalUrl?: (url: string) => void;
}

type PrimaryTab = "needs_action" | "issues" | "pulls";
type IssuesSubFilter = "assigned" | "issues";
type PullsSubFilter = "review_requested" | "my_prs" | "pulls";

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

function normalizeCheckTone(checkState: string | null): "success" | "failure" | "pending" | null {
  if (!checkState) return null;
  const lower = checkState.toLowerCase();
  if (lower === "success" || lower === "passed" || lower === "neutral") return "success";
  if (lower === "failure" || lower === "error" || lower === "failed" || lower === "timed_out" || lower === "cancelled") {
    return "failure";
  }
  return "pending";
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

function formatShortTime(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function CodeTasksPanel({
  projectId,
  repoKey,
  offlineMode = false,
  selectedTaskRef,
  pendingUrlRef,
  onConsumePendingUrl,
  onSelectTask,
  onOpenSettings,
  onCleanWorktree,
  onOpenExternalUrl,
}: CodeTasksPanelProps) {
  const { t } = useI18n();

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
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<ParsedGitHubError | null>(null);

  const requestSeqRef = useRef(0);
  const lastConsumedPendingUrlRef = useRef<string | null>(null);

  const openExternal = useCallback(
    (url: string) => {
      if (onOpenExternalUrl) {
        onOpenExternalUrl(url);
      } else if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    },
    [onOpenExternalUrl],
  );

  // Load remotes, accounts, binding, local tasks, and managed worktrees.
  useEffect(() => {
    let active = true;
    userChangedFilterRef.current = false;
    void Promise.all([
      projectId ? codeReviewListGitRemotes(projectId).catch(() => [] as GitRemoteInfo[]) : Promise.resolve([] as GitRemoteInfo[]),
      githubListAccounts().catch(() => [] as GitHubAccountSummary[]),
      repoKey ? githubGetRepoBinding(repoKey).catch(() => null) : Promise.resolve(null),
      repoKey ? listAgentTasks(repoKey).catch(() => [] as AgentTaskRecord[]) : Promise.resolve([] as AgentTaskRecord[]),
      repoKey ? githubListManagedWorktrees(repoKey).catch(() => [] as GitHubManagedWorktreeRecord[]) : Promise.resolve([] as GitHubManagedWorktreeRecord[]),
    ]).then(([rawRemotes, loadedAccounts, loadedBinding, loadedTasks, loadedWorktrees]) => {
      if (!active) return;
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
    });
    return () => {
      active = false;
    };
  }, [projectId, repoKey]);

  useEffect(() => {
    const handleAccountsChanged = () => {
      void githubListAccounts()
        .then((loaded) => {
          setAccounts(loaded);
          setAccountsLoaded(true);
        })
        .catch(() => {});
    };
    const handleAgentRecordsChanged = () => {
      if (!repoKey) return;
      void Promise.all([
        listAgentTasks(repoKey).catch(() => [] as AgentTaskRecord[]),
        githubListManagedWorktrees(repoKey).catch(() => [] as GitHubManagedWorktreeRecord[]),
      ]).then(([tasks, worktrees]) => {
        setLocalTasks(tasks);
        setManagedWorktrees(worktrees);
      });
    };
    window.addEventListener(GITHUB_ACCOUNTS_CHANGED_EVENT, handleAccountsChanged);
    window.addEventListener(AGENT_RECORDS_CHANGED_EVENT, handleAgentRecordsChanged);
    return () => {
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

  const fetchTasks = useCallback(
    async (options: { pageNum: number; append: boolean; forceRefresh?: boolean }) => {
      if (offlineMode || !activeRemote?.host || !activeRemote.owner || !activeRemote.repo || accounts.length === 0) {
        return;
      }
      const seq = ++requestSeqRef.current;
      if (options.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setError(null);
      }
      try {
        const response = await githubListTasks({
          host: activeRemote.host,
          owner: activeRemote.owner,
          repo: activeRemote.repo,
          accountId: effectiveAccountId,
          filter: activeFilter,
          state: "open",
          query: debouncedQuery || null,
          page: options.pageNum,
          forceRefresh: options.forceRefresh,
        });
        if (seq !== requestSeqRef.current) return;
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
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(parseGitHubError(err));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [offlineMode, activeRemote, accounts.length, effectiveAccountId, activeFilter, debouncedQuery],
  );

  useEffect(() => {
    if (!remotesLoaded || !accountsLoaded || !bindingLoaded) return;
    if (offlineMode || !activeRemote?.host || !activeRemote.owner || !activeRemote.repo || accounts.length === 0) {
      return;
    }
    const seq = ++requestSeqRef.current;
    let active = true;
    void githubListTasks({
      host: activeRemote.host,
      owner: activeRemote.owner,
      repo: activeRemote.repo,
      accountId: effectiveAccountId,
      filter: activeFilter,
      state: "open",
      query: debouncedQuery || null,
      page: 1,
      forceRefresh: false,
    })
      .then((response) => {
        if (!active || seq !== requestSeqRef.current) return;
        setItems(response.items);
        setPage(1);
        setHasNextPage(response.hasNextPage);
        setNextPage(response.nextPage);
        setFetchedAt(response.fetchedAt);
        setFromCache(response.fromCache);
        setError(null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active || seq !== requestSeqRef.current) return;
        setError(parseGitHubError(err));
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [
    remotesLoaded,
    accountsLoaded,
    bindingLoaded,
    offlineMode,
    activeRemote,
    accounts.length,
    effectiveAccountId,
    activeFilter,
    debouncedQuery,
  ]);

  const openParsedUrl = useCallback(
    async (parsed: ParsedGitHubUrl) => {
      const existing = items.find(
        (it) =>
          it.kind === parsed.kind &&
          it.number === parsed.number &&
          it.host.toLowerCase() === parsed.host.toLowerCase() &&
          it.owner.toLowerCase() === parsed.owner.toLowerCase() &&
          it.repo.toLowerCase() === parsed.repo.toLowerCase(),
      );
      if (existing) {
        onSelectTask(existing, binding);
        return;
      }
      try {
        const detail = await githubGetTaskDetail({
          host: parsed.host,
          owner: parsed.owner,
          repo: parsed.repo,
          kind: parsed.kind,
          number: parsed.number,
          accountId: effectiveAccountId,
        });
        if (detail?.item) {
          onSelectTask(detail.item, binding);
          return;
        }
      } catch {
        // Fall through to synthesized item so detail pane can open and surface any auth/fetch state.
      }
      onSelectTask(fallbackItemFromParsedUrl(parsed), binding);
    },
    [items, binding, effectiveAccountId, onSelectTask],
  );

  // Handle externally queued pendingUrlRef (e.g. from global command bar).
  useEffect(() => {
    if (!pendingUrlRef) {
      lastConsumedPendingUrlRef.current = null;
      return;
    }
    if (lastConsumedPendingUrlRef.current === pendingUrlRef.url) return;
    lastConsumedPendingUrlRef.current = pendingUrlRef.url;
    void openParsedUrl(pendingUrlRef);
    onConsumePendingUrl?.();
  }, [pendingUrlRef, openParsedUrl, onConsumePendingUrl]);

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
    !loading &&
    !error &&
    items.length === 0 &&
    page === 1 &&
    !debouncedQuery &&
    (activeFilter === "needs_action" || activeFilter === "assigned");

  return (
    <section className="code-tasks-panel ds-surface" aria-label={t("codeReview.tasks.title")}>
      <header className="code-tasks-header">
        <h2 className="code-tasks-header-title">
          <ActionIcon name="github" />
          <span>{t("codeReview.tasks.title")}</span>
        </h2>
        <div className="code-tasks-header-actions">
          <button
            type="button"
            className="code-tasks-icon-btn"
            aria-label={t("codeReview.tasks.refresh")}
            title={t("codeReview.tasks.refresh")}
            disabled={loading || offlineMode || !activeRemote || accounts.length === 0}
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
        {(remotes.length > 1 || accounts.length > 0) && (
          <div className="code-tasks-selectors">
            {remotes.length > 1 && (
              <label className="code-tasks-selector-row">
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
              <label className="code-tasks-selector-row">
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
          </div>
        )}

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
        </div>
      </div>

      {!isNotConnected && !isNoRemote && !offlineMode && (
        <>
          <div className="code-tasks-tabs" role="tablist" aria-label={t("codeReview.tasks.title")}>
            <button
              type="button"
              role="tab"
              aria-selected={primaryTab === "needs_action"}
              className="code-tasks-tab"
              onClick={() => handleSelectFilter("needs_action", "needs_action")}
            >
              {t("codeReview.tasks.filterNeedsAction")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={primaryTab === "issues"}
              className="code-tasks-tab"
              onClick={() => handleSelectFilter(issuesSubFilter, "issues")}
            >
              {t("codeReview.tasks.filterIssues")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={primaryTab === "pulls"}
              className="code-tasks-tab"
              onClick={() => handleSelectFilter(pullsSubFilter, "pulls")}
            >
              {t("codeReview.tasks.filterPrs")}
            </button>
          </div>

          {primaryTab === "needs_action" && activeFilter === "all" && (
            <div className="code-tasks-subfilters">
              <button
                type="button"
                className="code-tasks-subfilter"
                aria-pressed={false}
                onClick={() => handleSelectFilter("needs_action", "needs_action")}
              >
                {t("codeReview.tasks.filterNeedsAction")}
              </button>
              <button
                type="button"
                className="code-tasks-subfilter"
                aria-pressed={true}
                onClick={() => handleSelectFilter("all", "needs_action")}
              >
                {t("codeReview.tasks.subFilterAllOpen")}
              </button>
            </div>
          )}

          {primaryTab === "issues" && (
            <div className="code-tasks-subfilters">
              <button
                type="button"
                className="code-tasks-subfilter"
                aria-pressed={activeFilter === "assigned"}
                onClick={() => handleSelectFilter("assigned", "issues")}
              >
                {t("codeReview.tasks.subFilterAssigned")}
              </button>
              <button
                type="button"
                className="code-tasks-subfilter"
                aria-pressed={activeFilter === "issues"}
                onClick={() => handleSelectFilter("issues", "issues")}
              >
                {t("codeReview.tasks.subFilterAllOpen")}
              </button>
            </div>
          )}

          {primaryTab === "pulls" && (
            <div className="code-tasks-subfilters">
              <button
                type="button"
                className="code-tasks-subfilter"
                aria-pressed={activeFilter === "review_requested"}
                onClick={() => handleSelectFilter("review_requested", "pulls")}
              >
                {t("codeReview.tasks.subFilterReviewRequested")}
              </button>
              <button
                type="button"
                className="code-tasks-subfilter"
                aria-pressed={activeFilter === "my_prs"}
                onClick={() => handleSelectFilter("my_prs", "pulls")}
              >
                {t("codeReview.tasks.subFilterMyPrs")}
              </button>
              <button
                type="button"
                className="code-tasks-subfilter"
                aria-pressed={activeFilter === "pulls"}
                onClick={() => handleSelectFilter("pulls", "pulls")}
              >
                {t("codeReview.tasks.subFilterAllOpen")}
              </button>
            </div>
          )}
        </>
      )}

      <div className="code-tasks-body">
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
              <span>{error.message}</span>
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
        ) : isSoloEmpty ? (
          <EmptyState
            compact
            icon={<ActionIcon name="taskCheck" />}
            title={t("codeReview.tasks.soloEmptyHint")}
            actions={
              <Button variant="primary" size="small" onClick={handleShowAllOpen}>
                {t("codeReview.tasks.showAllOpen")}
              </Button>
            }
          />
        ) : !loading && items.length === 0 ? (
          <EmptyState
            compact
            icon={<ActionIcon name="search" />}
            title={t("codeReview.tasks.emptyResults")}
          />
        ) : (
          <>
            <ul className="code-tasks-list">
              {items.map((item) => {
                const extKey = githubExternalKey(item.host, item.owner, item.repo, item.kind, item.number);
                const hasLocalTask = localTaskKeys.has(extKey);
                const worktree = worktreesByExternalKey.get(extKey.toLowerCase());
                const checkTone = normalizeCheckTone(item.checkState);
                const isSelected = Boolean(
                  selectedTaskRef &&
                    selectedTaskRef.kind === item.kind &&
                    selectedTaskRef.number === item.number &&
                    selectedTaskRef.host.toLowerCase() === item.host.toLowerCase() &&
                    selectedTaskRef.owner.toLowerCase() === item.owner.toLowerCase() &&
                    selectedTaskRef.repo.toLowerCase() === item.repo.toLowerCase(),
                );

                return (
                  <li key={`${item.kind}-${item.number}`}>
                    <div
                      role="button"
                      tabIndex={0}
                      className="code-tasks-row"
                      data-selected={isSelected || undefined}
                      onClick={() => onSelectTask(item, binding)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          onSelectTask(item, binding);
                        }
                      }}
                    >
                      <div className="code-tasks-row-main">
                        <span className="code-tasks-row-icon" data-state={iconStateForItem(item)}>
                          <ActionIcon name={item.kind === "pr" ? "pullRequest" : "issueOpen"} />
                        </span>
                        <div className="code-tasks-row-text">
                          <div className="code-tasks-row-title-line">
                            <span className="code-tasks-row-number">#{item.number}</span>
                            <span className="code-tasks-row-title">{item.title}</span>
                          </div>
                          <div className="code-tasks-row-meta">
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
                            {checkTone && (
                              <span
                                className="code-tasks-check-dot"
                                data-check={checkTone}
                                title={item.checkState ?? undefined}
                                aria-label={item.checkState ?? undefined}
                              />
                            )}
                            {item.linkedPrNumbers.length > 0 && (
                              <span className="code-tasks-badge">
                                <ActionIcon name="pullRequest" />
                                {item.linkedPrNumbers.length}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      {item.state !== "open" && worktree && onCleanWorktree && (
                        <div className="code-tasks-row-footer">
                          <Button
                            size="small"
                            variant="ghost"
                            onClick={(event) => {
                              event.stopPropagation();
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

      {fetchedAt && !error && !offlineMode && !isNotConnected && !isNoRemote && (
        <footer className="code-tasks-footer-meta">
          <span>
            {fromCache
              ? t("codeReview.tasks.cachedAt", { time: formatShortTime(fetchedAt) })
              : t("codeReview.tasks.updatedAt", { time: formatShortTime(fetchedAt) })}
          </span>
        </footer>
      )}
    </section>
  );
}
