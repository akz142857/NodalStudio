import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { Button } from "../../../design-system/Button";
import { useI18n } from "../../../i18n";
import {
  githubGetTaskDetail,
  parseGitHubError,
  type GitHubCheckItem,
  type GitHubManagedWorktreeRecord,
  type GitHubTaskDetail,
  type GitHubTaskItem,
  type ParsedGitHubError,
} from "../../../platform/github";
import { openPlatformExternalUrl, sanitizeExternalHttpUrl } from "../../../platform/open-external-url";
import { ActionIcon } from "../../ActionIcon";
import {
  buildTaskBriefPrompt,
  classifyAuthorAssociation,
  commentSelectionKey,
  defaultSelectedCommentKeys,
  isTrustedCommenter,
} from "../../github/github-evidence";
import type { AgentTaskRecord } from "../agents/agent-types";
import { MarkdownContent } from "../CodeMarkdownPreview";
import "./code-tasks.css";

export interface CodeTaskDetailProps {
  projectId?: string;
  repoKey?: string;
  item: GitHubTaskItem;
  accountId?: string | null;
  isRepoMatched?: boolean;
  reviewPrBusy?: boolean;
  existingLocalTask?: AgentTaskRecord | null;
  managedWorktree?: GitHubManagedWorktreeRecord | null;
  onBackToFiles: () => void;
  onStartWork: (detail: GitHubTaskDetail) => void;
  onContinueWork: (task: AgentTaskRecord, detail: GitHubTaskDetail) => void;
  onReviewPrInCode: (detail: GitHubTaskDetail) => void | Promise<void>;
  onSendToAgent: (prompt: string, mode: "develop" | "review", detail: GitHubTaskDetail) => void;
  onOpenAgentDispatch?: (
    mode: "develop" | "review",
    detail: GitHubTaskDetail,
    selectedCommentKeys: string[],
  ) => void;
  onOpenDraftPr: (detail: GitHubTaskDetail) => void;
  onOpenReviewSummary: (detail: GitHubTaskDetail) => void;
  onCleanWorktree: (worktreePath: string) => void;
  onOpenFileAtLine?: (path: string, line?: number | null) => void;
  onOpenFolder?: () => void;
  onOpenExternalUrl?: (url: string) => void;
}

function checkDotTone(check: GitHubCheckItem): "success" | "failure" | "pending" | "unknown" {
  const value = (check.conclusion ?? check.status ?? "").toLowerCase();
  if (!value) return "unknown";
  if (value === "success" || value === "passed" || value === "neutral" || value === "skipped") {
    return "success";
  }
  if (value === "failure" || value === "error" || value === "timed_out" || value === "cancelled" || value === "action_required") {
    return "failure";
  }
  if (value === "queued" || value === "in_progress" || value === "pending" || value === "waiting" || value === "requested") {
    return "pending";
  }
  return "unknown";
}

function stateBadgeTone(item: GitHubTaskItem): "positive" | "logical" | "danger" | undefined {
  if (item.state === "merged") return "logical";
  if (item.state !== "open") return "danger";
  if (item.isDraft) return undefined;
  return "positive";
}

function formatDateTime(iso: string, locale: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function CodeTaskDetail({
  item,
  accountId = null,
  isRepoMatched = true,
  reviewPrBusy = false,
  existingLocalTask = null,
  managedWorktree = null,
  onBackToFiles,
  onStartWork,
  onContinueWork,
  onReviewPrInCode,
  onSendToAgent,
  onOpenAgentDispatch,
  onOpenDraftPr,
  onOpenReviewSummary,
  onCleanWorktree,
  onOpenFileAtLine,
  onOpenFolder,
  onOpenExternalUrl,
}: CodeTaskDetailProps) {
  const { t, locale } = useI18n();
  const detailIdentityKey = `${item.host.toLowerCase()}|${item.owner.toLowerCase()}|${item.repo.toLowerCase()}|${item.kind}|${item.number}|${accountId ?? ""}`;
  const [prevIdentityKey, setPrevIdentityKey] = useState(detailIdentityKey);
  const [detail, setDetail] = useState<GitHubTaskDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ParsedGitHubError | null>(null);
  const [selectedCommentKeys, setSelectedCommentKeys] = useState<Set<string>>(() => new Set());
  const [briefViewMode, setBriefViewMode] = useState<"preview" | "source">("preview");
  const [copiedTarget, setCopiedTarget] = useState<"link" | "branch" | "brief" | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  if (prevIdentityKey !== detailIdentityKey) {
    setPrevIdentityKey(detailIdentityKey);
    setLoading(true);
    setError(null);
    setSelectedCommentKeys(new Set());
    setBriefViewMode("preview");
    setCopiedTarget(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const copyPlainText = useCallback((value: string, target?: "link" | "branch" | "brief") => {
    const showCopied = () => {
      if (!target || !mountedRef.current) return;
      setCopiedTarget(target);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopiedTarget(null);
      }, 1500);
    };
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).then(showCopied).catch(() => undefined);
    }
  }, []);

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

  const loadDetail = useCallback(
    async (forceRefresh = false) => {
      const seq = ++requestSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const fetched = await githubGetTaskDetail({
          host: item.host,
          owner: item.owner,
          repo: item.repo,
          kind: item.kind,
          number: item.number,
          accountId,
          forceRefresh,
        });
        if (seq !== requestSeqRef.current) return;
        setDetail(fetched);
        setSelectedCommentKeys(new Set(defaultSelectedCommentKeys(fetched.comments)));
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(parseGitHubError(err));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [item.host, item.owner, item.repo, item.kind, item.number, accountId],
  );

  const itemLiveSignature = [
    item.updatedAt,
    item.headSha ?? "",
    item.checkState ?? "",
    item.state,
    item.isDraft ? "1" : "0",
  ].join("|");
  const lastLiveSignatureRef = useRef(itemLiveSignature);

  useEffect(() => {
    lastLiveSignatureRef.current = itemLiveSignature;
    const seq = ++requestSeqRef.current;
    let active = true;
    void githubGetTaskDetail({
      host: item.host,
      owner: item.owner,
      repo: item.repo,
      kind: item.kind,
      number: item.number,
      accountId,
      forceRefresh: false,
    })
      .then((fetched) => {
        if (!active || seq !== requestSeqRef.current) return;
        setDetail(fetched);
        setSelectedCommentKeys(new Set(defaultSelectedCommentKeys(fetched.comments)));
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only reset detail on item identity or account change
  }, [item.host, item.owner, item.repo, item.kind, item.number, accountId]);

  useEffect(() => {
    if (lastLiveSignatureRef.current === itemLiveSignature) return;
    lastLiveSignatureRef.current = itemLiveSignature;
    const seq = ++requestSeqRef.current;
    let active = true;
    void githubGetTaskDetail({
      host: item.host,
      owner: item.owner,
      repo: item.repo,
      kind: item.kind,
      number: item.number,
      accountId,
      forceRefresh: false,
    })
      .then((fetched) => {
        if (!active || seq !== requestSeqRef.current) return;
        setDetail((prev) => {
          const prevCommentKeys = new Set((prev?.comments ?? []).map((c) => commentSelectionKey(c)));
          const addedTrusted = defaultSelectedCommentKeys(
            fetched.comments.filter((c) => !prevCommentKeys.has(commentSelectionKey(c))),
          );
          if (addedTrusted.length > 0) {
            setSelectedCommentKeys((current) => new Set([...current, ...addedTrusted]));
          }
          return fetched;
        });
      })
      .catch(() => {
        // Keep existing detail on transient background refresh error.
      });
    return () => {
      active = false;
    };
  }, [item.host, item.owner, item.repo, item.kind, item.number, accountId, itemLiveSignature]);

  const currentDetail =
    detail &&
    detail.item.kind === item.kind &&
    detail.item.number === item.number &&
    detail.item.host.toLowerCase() === item.host.toLowerCase() &&
    detail.item.owner.toLowerCase() === item.owner.toLowerCase() &&
    detail.item.repo.toLowerCase() === item.repo.toLowerCase()
      ? detail
      : null;

  const activeItem = currentDetail?.item ?? item;
  const localHeadSha = existingLocalTask?.externalRef?.headSha ?? null;
  const remoteHeadSha = currentDetail?.item.headSha ?? null;
  const hasHeadDrift = Boolean(localHeadSha && remoteHeadSha && localHeadSha !== remoteHeadSha);

  const hasLinkedPr = Boolean(
    existingLocalTask?.externalRef?.linkedPrNumber || (currentDetail && currentDetail.linkedPrs.length > 0),
  );

  const toggleCommentSelection = (commentKey: string) => {
    setSelectedCommentKeys((prev) => {
      const next = new Set(prev);
      if (next.has(commentKey)) {
        next.delete(commentKey);
      } else {
        next.add(commentKey);
      }
      return next;
    });
  };

  const handleSendToAgent = (mode: "develop" | "review") => {
    if (!currentDetail || !isRepoMatched) return;
    if (onOpenAgentDispatch) {
      onOpenAgentDispatch(mode, currentDetail, [...selectedCommentKeys]);
      return;
    }
    const prompt = buildTaskBriefPrompt({
      detail: currentDetail,
      selectedCommentKeys: [...selectedCommentKeys],
      mode,
      attachedEvidence: existingLocalTask?.attachedEvidence ?? null,
    });
    onSendToAgent(prompt, mode, currentDetail);
  };

  const handlePullLatest = async () => {
    if (!currentDetail || !isRepoMatched || reviewPrBusy) return;
    try {
      await Promise.resolve(onReviewPrInCode(currentDetail));
      if (mountedRef.current) {
        void loadDetail(true);
      }
    } catch {
      // Errors are surfaced by onReviewPrInCode.
    }
  };

  const checkStatusLabel = (tone: "success" | "failure" | "pending" | "unknown"): string => {
    if (tone === "success") return t("codeReview.tasks.checkStatusPassing");
    if (tone === "failure") return t("codeReview.tasks.checkStatusFailing");
    if (tone === "pending") return t("codeReview.tasks.checkStatusPending");
    return t("codeReview.tasks.checkStatusUnknown");
  };

  const roleLabel = (association: string): string => {
    const role = classifyAuthorAssociation(association);
    if (role === "owner") return t("codeReview.tasks.authorRoleOwner");
    if (role === "member") return t("codeReview.tasks.authorRoleMember");
    if (role === "collaborator") return t("codeReview.tasks.authorRoleCollaborator");
    return t("codeReview.tasks.authorRoleExternal");
  };

  const stateLabel = (current: GitHubTaskItem): string => {
    if (current.state === "merged") return t("codeReview.tasks.mergedBadge");
    if (current.state !== "open") return t("codeReview.tasks.closedBadge");
    if (current.isDraft) return t("codeReview.tasks.draftBadge");
    return t("codeReview.tasks.openBadge");
  };

  const handleMarkdownLinkClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const anchor = (event.target as HTMLElement | null)?.closest("a");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href || href.startsWith("#")) return;
      event.preventDefault();
      openExternal(href);
    },
    [openExternal],
  );

  const briefBody = currentDetail?.body.trim() ?? "";
  const copyBranchTarget = activeItem.headRef ?? activeItem.baseRef ?? "";

  return (
    <section className="code-task-detail ds-surface" aria-label={`#${activeItem.number} ${activeItem.title}`}>
      <header className="code-task-detail-topbar">
        <div className="code-task-detail-topbar-left">
          <Button
            size="small"
            variant="ghost"
            className="code-task-detail-back-btn"
            title={t("codeReview.tasks.backToFiles")}
            onClick={onBackToFiles}
          >
            <ActionIcon name="chevronLeft" />
            <span>{t("codeReview.tasks.backToFiles")}</span>
          </Button>
          <span className="code-task-detail-topbar-sep" aria-hidden="true" />
          <span className="code-task-detail-breadcrumb" title={`${activeItem.owner}/${activeItem.repo}#${activeItem.number}`}>
            <span className="code-task-detail-breadcrumb-repo">
              {activeItem.owner}/{activeItem.repo}
            </span>
            <span className="code-task-detail-breadcrumb-num">#{activeItem.number}</span>
          </span>
        </div>
        <div className="code-task-detail-topbar-right">
          <button
            type="button"
            className="code-tasks-icon-btn"
            aria-label={t("codeReview.tasks.copyLink")}
            title={copiedTarget === "link" ? t("codeReview.copied") : t("codeReview.tasks.copyLink")}
            onClick={() => copyPlainText(activeItem.url, "link")}
          >
            <ActionIcon name={copiedTarget === "link" ? "check" : "copy"} />
          </button>
          <button
            type="button"
            className="code-tasks-icon-btn"
            data-spinning={loading || undefined}
            disabled={loading}
            aria-label={t("codeReview.tasks.refresh")}
            title={t("codeReview.tasks.refresh")}
            onClick={() => {
              void loadDetail(true);
            }}
          >
            <ActionIcon name="refresh" />
          </button>
          <button
            type="button"
            className="code-tasks-icon-btn"
            aria-label={t("codeReview.tasks.openOnGitHub")}
            title={t("codeReview.tasks.openOnGitHub")}
            onClick={() => openExternal(activeItem.url)}
          >
            <ActionIcon name="externalLink" />
          </button>
        </div>
      </header>

      <div className="code-task-detail-scroll">
        <div className="code-task-detail-inner">
          <div className="code-task-detail-header">
            <div className="code-task-detail-title-row">
              <span
                className="code-task-detail-hero-icon"
                data-state={
                  activeItem.state === "merged"
                    ? "merged"
                    : activeItem.state !== "open"
                      ? "closed"
                      : activeItem.isDraft
                        ? "draft"
                        : "open"
                }
                aria-hidden="true"
              >
                <ActionIcon name={activeItem.kind === "pr" ? "pullRequest" : "issueOpen"} />
              </span>
              <h1 className="code-task-detail-title">
                {activeItem.title}
                <span className="code-task-detail-number">#{activeItem.number}</span>
              </h1>
            </div>

            <div className="code-task-detail-meta">
              <span className="code-tasks-pill" data-tone={stateBadgeTone(activeItem)}>
                {stateLabel(activeItem)}
              </span>
              {activeItem.isFork && (
                <span className="code-tasks-pill" data-tone="warning">
                  {t("codeReview.tasks.forkBadge")}
                </span>
              )}
              {existingLocalTask && (
                <span className="code-tasks-pill" data-tone="accent">
                  {t("codeReview.tasks.localActive")}
                </span>
              )}
              {activeItem.author && <span className="code-task-detail-meta-item">@{activeItem.author}</span>}
              {activeItem.updatedAt && (
                <span className="code-task-detail-meta-item">{formatDateTime(activeItem.updatedAt, locale)}</span>
              )}
              {(activeItem.baseRef || activeItem.headRef) && (
                <button
                  type="button"
                  className="code-task-detail-branches"
                  title={
                    copiedTarget === "branch"
                      ? t("codeReview.copied")
                      : t("codeReview.tasks.copyBranch", { branch: copyBranchTarget })
                  }
                  onClick={() => copyPlainText(copyBranchTarget, "branch")}
                >
                  <span className="code-task-detail-branch-text">
                    {activeItem.baseRef ?? "?"} ← {activeItem.headRef ?? "?"}
                  </span>
                  <ActionIcon name={copiedTarget === "branch" ? "check" : "copy"} />
                </button>
              )}
            </div>

            {currentDetail && isRepoMatched && (
              <div className="code-task-detail-actions">
                {currentDetail.item.kind === "issue" ? (
                  <>
                    {existingLocalTask ? (
                      <Button variant="primary" size="small" onClick={() => onContinueWork(existingLocalTask, currentDetail)}>
                        <ActionIcon name="git" />
                        <span>{t("codeReview.tasks.continueWork")}</span>
                      </Button>
                    ) : (
                      <Button variant="primary" size="small" onClick={() => onStartWork(currentDetail)}>
                        <ActionIcon name="git" />
                        <span>{t("codeReview.tasks.startWork")}</span>
                      </Button>
                    )}
                    <Button size="small" onClick={() => handleSendToAgent("develop")}>
                      <ActionIcon name="ai" />
                      <span>{t("codeReview.tasks.sendToAgent")}</span>
                    </Button>
                    {existingLocalTask && !hasLinkedPr && (
                      <Button size="small" onClick={() => onOpenDraftPr(currentDetail)}>
                        <ActionIcon name="pullRequest" />
                        <span>{t("codeReview.tasks.publishDraftPr")}</span>
                      </Button>
                    )}
                  </>
                ) : (
                  <>
                    <Button
                      variant="primary"
                      size="small"
                      busy={reviewPrBusy}
                      disabled={reviewPrBusy}
                      onClick={() => {
                        void onReviewPrInCode(currentDetail);
                      }}
                    >
                      <ActionIcon name="pullRequest" />
                      <span>{t("codeReview.tasks.reviewInCode")}</span>
                    </Button>
                    <Button size="small" onClick={() => handleSendToAgent("review")}>
                      <ActionIcon name="ai" />
                      <span>{t("codeReview.tasks.reviewWithAgent")}</span>
                    </Button>
                    <Button size="small" onClick={() => onOpenReviewSummary(currentDetail)}>
                      <ActionIcon name="taskCheck" />
                      <span>{t("codeReview.tasks.exportReviewSummary")}</span>
                    </Button>
                  </>
                )}

                {currentDetail.item.state !== "open" && managedWorktree && (
                  <Button size="small" variant="danger" onClick={() => onCleanWorktree(managedWorktree.worktreePath)}>
                    <ActionIcon name="trash" />
                    <span>{t("codeReview.tasks.cleanWorktree")}</span>
                  </Button>
                )}
              </div>
            )}
          </div>

          {!isRepoMatched && (
            <div className="code-tasks-banner" data-tone="warning" role="status">
              <ActionIcon name="warning" />
              <div className="code-tasks-banner-body">
                <strong>
                  {t("codeReview.tasks.noLocalMatchTitle", {
                    owner: activeItem.owner,
                    repo: activeItem.repo,
                  })}
                </strong>
                <span>{t("codeReview.tasks.noLocalMatchBody")}</span>
                <div className="code-tasks-banner-actions">
                  <Button size="small" variant="primary" onClick={() => openExternal(activeItem.url)}>
                    <ActionIcon name="externalLink" />
                    <span>{t("codeReview.tasks.openOnGitHub")}</span>
                  </Button>
                  {onOpenFolder && (
                    <Button size="small" onClick={onOpenFolder}>
                      <ActionIcon name="folderOpen" />
                      <span>{t("codeReview.tasks.openFolderAction")}</span>
                    </Button>
                  )}
                </div>
              </div>
            </div>
          )}

          {hasHeadDrift && localHeadSha && remoteHeadSha && (
            <div className="code-tasks-banner" data-tone="warning" role="status">
              <ActionIcon name="warning" />
              <div className="code-tasks-banner-body">
                <span>
                  {t("codeReview.tasks.headDriftWarning", {
                    remoteSha: remoteHeadSha.slice(0, 7),
                    localSha: localHeadSha.slice(0, 7),
                  })}
                </span>
                {isRepoMatched && currentDetail && activeItem.kind === "pr" && (
                  <div className="code-tasks-banner-actions">
                    <Button
                      size="small"
                      variant="primary"
                      busy={reviewPrBusy}
                      disabled={reviewPrBusy}
                      onClick={() => {
                        void handlePullLatest();
                      }}
                    >
                      <ActionIcon name="refresh" />
                      <span>{t("codeReview.tasks.pullLatestPr")}</span>
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}

          {error && (
            <div className="code-tasks-banner" data-tone="danger" role="alert">
              <ActionIcon name="warning" />
              <div className="code-tasks-banner-body">
                <span>{error.message || t("settings.github.unexpectedError")}</span>
                <div className="code-tasks-banner-actions">
                  {error.code === "sso_required" && error.ssoUrl && (
                    <Button variant="primary" size="small" onClick={() => openExternal(error.ssoUrl!)}>
                      {t("settings.github.ssoAction")}
                    </Button>
                  )}
                  <Button
                    size="small"
                    onClick={() => {
                      void loadDetail(true);
                    }}
                  >
                    {t("codeReview.tasks.refresh")}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {loading && !currentDetail && !error && (
            <div className="code-task-detail-skeleton" role="status" aria-label={t("navigation.loadingWorkspace")}>
              <span className="code-tasks-sr-only">{t("navigation.loadingWorkspace")}</span>
              <div className="code-task-detail-skeleton-line" data-width="wide" aria-hidden="true" />
              <div className="code-task-detail-skeleton-line" data-width="full" aria-hidden="true" />
              <div className="code-task-detail-skeleton-line" data-width="medium" aria-hidden="true" />
            </div>
          )}

          {currentDetail && (
            <>
              <div className="code-task-detail-section">
                <div className="code-task-detail-section-bar">
                  <h2 className="code-task-detail-section-title">{t("codeReview.tasks.taskBrief")}</h2>
                  {briefBody && (
                    <div className="code-task-detail-section-tools">
                      <div className="code-task-mini-segmented" role="group" aria-label={t("codeReview.tasks.taskBrief")}>
                        <button
                          type="button"
                          className="code-task-mini-seg-btn"
                          aria-pressed={briefViewMode === "preview"}
                          onClick={() => setBriefViewMode("preview")}
                        >
                          {t("codeReview.tasks.viewPreview")}
                        </button>
                        <button
                          type="button"
                          className="code-task-mini-seg-btn"
                          aria-pressed={briefViewMode === "source"}
                          onClick={() => setBriefViewMode("source")}
                        >
                          {t("codeReview.tasks.viewSource")}
                        </button>
                      </div>
                      <button
                        type="button"
                        className="code-tasks-icon-btn"
                        aria-label={t("codeReview.copy")}
                        title={copiedTarget === "brief" ? t("codeReview.copied") : t("codeReview.copy")}
                        onClick={() => copyPlainText(briefBody, "brief")}
                      >
                        <ActionIcon name={copiedTarget === "brief" ? "check" : "copy"} />
                      </button>
                    </div>
                  )}
                </div>
                {currentDetail.hasHiddenHtmlComments && (
                  <div className="code-tasks-banner" data-tone="warning" role="status">
                    <ActionIcon name="warning" />
                    <div className="code-tasks-banner-body">
                      <span>{t("codeReview.tasks.hiddenHtmlWarning")}</span>
                    </div>
                  </div>
                )}
                <div className="code-task-brief-card" onClick={handleMarkdownLinkClick}>
                  {!briefBody ? (
                    <p className="code-task-brief-empty">{t("codeReview.tasks.noDescription")}</p>
                  ) : briefViewMode === "source" ? (
                    <pre className="code-task-brief-source">{briefBody}</pre>
                  ) : (
                    <MarkdownContent
                      text={briefBody}
                      onCopy={(code) => copyPlainText(code)}
                      allowRemoteImages={false}
                      className="code-task-markdown"
                    />
                  )}
                </div>
              </div>

              {currentDetail.checks.length > 0 && (
                <div className="code-task-detail-section">
                  <div className="code-task-detail-section-bar">
                    <h2 className="code-task-detail-section-title">
                      {t("codeReview.tasks.checks", { count: currentDetail.checks.length })}
                    </h2>
                  </div>
                  <ul className="code-task-grouped-list">
                    {currentDetail.checks.map((check, idx) => {
                      const tone = checkDotTone(check);
                      const localizedStatus = checkStatusLabel(tone);
                      const checkLinkLabel = t("codeReview.tasks.openCheckOnGitHub", { name: check.name });
                      return (
                        <li key={`${check.name}-${check.status}-${idx}`} className="code-task-grouped-row">
                          <span
                            className="code-tasks-check-dot"
                            role="img"
                            data-check={tone === "unknown" ? undefined : tone}
                            aria-label={localizedStatus}
                            title={localizedStatus}
                          />
                          <span className="code-task-check-name">{check.name}</span>
                          <span className="code-tasks-pill" data-tone={tone === "success" ? "positive" : tone === "failure" ? "danger" : tone === "pending" ? "warning" : undefined}>
                            {localizedStatus}
                          </span>
                          {check.detailsUrl && (
                            <button
                              type="button"
                              className="code-tasks-icon-btn"
                              title={checkLinkLabel}
                              aria-label={checkLinkLabel}
                              onClick={() => openExternal(check.detailsUrl!)}
                            >
                              <ActionIcon name="externalLink" />
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {currentDetail.linkedPrs.length > 0 && (
                <div className="code-task-detail-section">
                  <div className="code-task-detail-section-bar">
                    <h2 className="code-task-detail-section-title">
                      {t("codeReview.tasks.linkedPrs", { count: currentDetail.linkedPrs.length })}
                    </h2>
                  </div>
                  <ul className="code-task-grouped-list">
                    {currentDetail.linkedPrs.map((pr) => (
                      <li key={pr.number} className="code-task-grouped-row">
                        <span className="code-tasks-row-icon" data-state={pr.state === "merged" ? "merged" : pr.state !== "open" ? "closed" : pr.isDraft ? "draft" : "open"}>
                          <ActionIcon name="pullRequest" />
                        </span>
                        <span className="code-tasks-row-number">#{pr.number}</span>
                        <span className="code-task-linked-title">{pr.title}</span>
                        <span className="code-tasks-pill" data-tone={stateBadgeTone(pr)}>
                          {stateLabel(pr)}
                        </span>
                        <button
                          type="button"
                          className="code-tasks-icon-btn"
                          title={t("codeReview.tasks.openLinkedPrOnGitHub", { number: pr.number })}
                          aria-label={t("codeReview.tasks.openLinkedPrOnGitHub", { number: pr.number })}
                          onClick={() => openExternal(pr.url)}
                        >
                          <ActionIcon name="externalLink" />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {currentDetail.comments.length > 0 && (
                <div className="code-task-detail-section">
                  <div className="code-task-detail-section-bar">
                    <h2 className="code-task-detail-section-title">
                      {t("codeReview.tasks.comments", { count: currentDetail.comments.length })}
                    </h2>
                    <span className="code-task-detail-section-hint">
                      {t("codeReview.tasks.commentsSelectHint")}
                    </span>
                  </div>
                  <ul className="code-task-comments-list">
                    {currentDetail.comments.map((comment) => {
                      const trusted = isTrustedCommenter(comment.authorAssociation);
                      const commentKey = commentSelectionKey(comment);
                      const checked = selectedCommentKeys.has(commentKey);
                      const jumpLabel = comment.path
                        ? t("codeReview.tasks.jumpToFileLine", { path: comment.path, line: comment.line ?? 1 })
                        : undefined;
                      return (
                        <li
                          key={commentKey}
                          className="code-task-comment-card"
                          data-external={!trusted || undefined}
                        >
                          <div className="code-task-comment-header">
                            <label className="code-task-comment-select">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleCommentSelection(commentKey)}
                              />
                              <span>@{comment.author}</span>
                            </label>
                            <span className="code-tasks-pill" data-tone={trusted ? "accent" : "warning"}>
                              {roleLabel(comment.authorAssociation)}
                            </span>
                            {comment.isReviewComment && comment.path && (
                              isRepoMatched && onOpenFileAtLine ? (
                                <button
                                  type="button"
                                  className="code-task-comment-location-btn"
                                  title={jumpLabel}
                                  aria-label={jumpLabel}
                                  onClick={() => onOpenFileAtLine(comment.path!, comment.line)}
                                >
                                  {comment.path}
                                  {comment.line ? `:${comment.line}` : ""}
                                </button>
                              ) : (
                                <span className="code-task-comment-location">
                                  {comment.path}
                                  {comment.line ? `:${comment.line}` : ""}
                                </span>
                              )
                            )}
                            <span className="code-task-comment-time">{formatDateTime(comment.createdAt, locale)}</span>
                            {comment.url && (
                              <button
                                type="button"
                                className="code-tasks-icon-btn"
                                title={t("codeReview.tasks.openCommentOnGitHub")}
                                aria-label={t("codeReview.tasks.openCommentOnGitHub")}
                                onClick={() => openExternal(comment.url)}
                              >
                                <ActionIcon name="externalLink" />
                              </button>
                            )}
                          </div>
                          <div className="code-task-comment-content" onClick={handleMarkdownLinkClick}>
                            {!trusted && (
                              <p className="code-task-comment-hint">{t("codeReview.tasks.externalCommentHint")}</p>
                            )}
                            {comment.hasHiddenHtmlComments && (
                              <div className="code-tasks-banner" data-tone="warning" role="status">
                                <ActionIcon name="warning" />
                                <div className="code-tasks-banner-body">
                                  <span>{t("codeReview.tasks.hiddenHtmlWarning")}</span>
                                </div>
                              </div>
                            )}
                            <MarkdownContent
                              text={comment.body}
                              onCopy={(code) => copyPlainText(code)}
                              allowRemoteImages={false}
                              className="code-task-markdown"
                            />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
