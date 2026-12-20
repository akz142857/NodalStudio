import { DialogGrip } from "../../../design-system/DialogGrip";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import { invalidateGitHubRepoSync, useOptionalQueryClient } from "../../../lib/github-sync";
import {
  githubPostPrSummaryComment,
  parseGitHubError,
  type GitHubCommentItem,
  type GitHubTaskDetail,
  type ParsedGitHubError,
} from "../../../platform/github";
import { openPlatformExternalUrl, sanitizeExternalHttpUrl } from "../../../platform/open-external-url";
import { ActionIcon } from "../../ActionIcon";
import {
  composePrReviewSummaryMarkdown,
  type ReviewCommentExcerpt,
} from "../../github/github-evidence";
import "./code-tasks.css";

export interface CodeReviewSummaryModalProps {
  detail: GitHubTaskDetail;
  localHeadSha?: string | null;
  localComments: readonly ReviewCommentExcerpt[];
  modelEvidenceMarkdown?: string | null;
  initialTestSummary?: string | null;
  initialOverviewNote?: string | null;
  accountId?: string | null;
  onDismiss: () => void;
  onPosted?: (comment: GitHubCommentItem) => void;
  onOpenExternalUrl?: (url: string) => void;
}

export function CodeReviewSummaryModal({
  detail,
  localHeadSha = null,
  localComments,
  modelEvidenceMarkdown = null,
  initialTestSummary = null,
  initialOverviewNote = null,
  accountId = null,
  onDismiss,
  onPosted,
  onOpenExternalUrl,
}: CodeReviewSummaryModalProps) {
  const { t } = useI18n();
  const queryClient = useOptionalQueryClient();
  const markdownFieldId = useId();
  const hasModelEvidence = Boolean(modelEvidenceMarkdown?.trim());
  const initialOverview = initialOverviewNote ?? "";

  const [selectedCommentIndices, setSelectedCommentIndices] = useState<Set<number>>(
    () => new Set(localComments.map((_c, idx) => idx)),
  );
  const [includeModel, setIncludeModel] = useState(hasModelEvidence);
  const [includeOverview, setIncludeOverview] = useState(Boolean(initialOverview.trim()));
  const [overviewNote, setOverviewNote] = useState(initialOverview);
  const [testSummary, setTestSummary] = useState(initialTestSummary ?? "");
  const [markdownEdited, setMarkdownEdited] = useState(false);

  const compose = useCallback(
    (next: {
      selectedIndices: ReadonlySet<number>;
      includeModel: boolean;
      includeOverview: boolean;
      overviewNote: string;
      testSummary: string;
    }) =>
      composePrReviewSummaryMarkdown({
        prNumber: detail.item.number,
        headSha: localHeadSha ?? detail.item.headSha,
        remoteHeadSha: detail.item.headSha,
        comments: localComments.filter((_c, idx) => next.selectedIndices.has(idx)),
        testSummary: next.testSummary,
        modelEvidenceMarkdown: next.includeModel ? modelEvidenceMarkdown : null,
        overviewNote: next.includeOverview ? next.overviewNote : "",
      }),
    [detail.item.number, detail.item.headSha, localHeadSha, localComments, modelEvidenceMarkdown],
  );

  const [markdown, setMarkdown] = useState(() =>
    compose({
      selectedIndices: new Set(localComments.map((_c, idx) => idx)),
      includeModel: hasModelEvidence,
      includeOverview: Boolean(initialOverview.trim()),
      overviewNote: initialOverview,
      testSummary: initialTestSummary ?? "",
    }),
  );

  const [copied, setCopied] = useState(false);
  const [posting, setPosting] = useState(false);
  const [postedComment, setPostedComment] = useState<GitHubCommentItem | null>(null);
  const [error, setError] = useState<ParsedGitHubError | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const modalTitle = t("codeReview.tasks.reviewSummaryModalTitle");
  const hasHeadDrift = Boolean(
    localHeadSha && detail.item.headSha && localHeadSha !== detail.item.headSha,
  );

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

  const updateAndRecompose = (patch: Partial<{
    selectedIndices: Set<number>;
    includeModel: boolean;
    includeOverview: boolean;
    overviewNote: string;
    testSummary: string;
  }>) => {
    const nextState = {
      selectedIndices: patch.selectedIndices ?? selectedCommentIndices,
      includeModel: patch.includeModel ?? includeModel,
      includeOverview: patch.includeOverview ?? includeOverview,
      overviewNote: patch.overviewNote ?? overviewNote,
      testSummary: patch.testSummary ?? testSummary,
    };
    if (patch.selectedIndices !== undefined) setSelectedCommentIndices(patch.selectedIndices);
    if (patch.includeModel !== undefined) setIncludeModel(patch.includeModel);
    if (patch.includeOverview !== undefined) setIncludeOverview(patch.includeOverview);
    if (patch.overviewNote !== undefined) setOverviewNote(patch.overviewNote);
    if (patch.testSummary !== undefined) setTestSummary(patch.testSummary);
    if (!markdownEdited) {
      setMarkdown(compose(nextState));
    }
  };

  const handleRegenerateMarkdown = () => {
    setMarkdownEdited(false);
    setMarkdown(
      compose({
        selectedIndices: selectedCommentIndices,
        includeModel,
        includeOverview,
        overviewNote,
        testSummary,
      }),
    );
  };

  const handleToggleAllComments = (checked: boolean) => {
    const next = checked ? new Set(localComments.map((_c, idx) => idx)) : new Set<number>();
    updateAndRecompose({ selectedIndices: next });
  };

  const handleToggleCommentIndex = (idx: number) => {
    const next = new Set(selectedCommentIndices);
    if (next.has(idx)) {
      next.delete(idx);
    } else {
      next.add(idx);
    }
    updateAndRecompose({ selectedIndices: next });
  };

  const handleCopyMarkdown = async () => {
    try {
      await navigator.clipboard?.writeText(markdown);
      if (mountedRef.current) {
        setCopied(true);
        window.setTimeout(() => {
          if (mountedRef.current) setCopied(false);
        }, 1800);
      }
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  const handlePost = async () => {
    if (!markdown.trim() || posting || submittingRef.current || postedComment) return;
    submittingRef.current = true;
    setPosting(true);
    setError(null);
    try {
      const comment = await githubPostPrSummaryComment({
        host: detail.item.host,
        owner: detail.item.owner,
        repo: detail.item.repo,
        number: detail.item.number,
        body: markdown,
        accountId,
      });
      void invalidateGitHubRepoSync(queryClient, {
        host: detail.item.host,
        owner: detail.item.owner,
        repo: detail.item.repo,
      });
      if (mountedRef.current) {
        setPostedComment(comment);
        onPosted?.(comment);
        openExternal(comment.url || detail.item.url);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(parseGitHubError(err));
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setPosting(false);
      }
    }
  };

  return (
    <ModalSurface
      label={modalTitle}
      onDismiss={() => {
        if (!posting) onDismiss();
      }}
    >
      <form
        className="code-task-modal ds-surface"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void handlePost();
          }
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void handlePost();
        }}
      >
        <div className="code-task-modal-header">
          <div className="code-task-modal-title-group">
            <h2 className="code-task-modal-title">{modalTitle}</h2>
            <span className="code-task-modal-subtitle">
              {detail.item.owner}/{detail.item.repo} · #{detail.item.number}
            </span>
          </div>
          <button
            type="button"
            className="code-tasks-icon-btn"
            aria-label={t("codeReview.cancel")}
            disabled={posting}
            onClick={onDismiss}
          >
            <ActionIcon name="close" />
          </button>
        </div>

        {hasHeadDrift && localHeadSha && detail.item.headSha && (
          <div className="code-tasks-banner" data-tone="warning" role="status">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>
                {t("codeReview.tasks.headDriftWarning", {
                  remoteSha: detail.item.headSha.slice(0, 7),
                  localSha: localHeadSha.slice(0, 7),
                })}
              </span>
            </div>
          </div>
        )}

        {postedComment && (
          <div className="code-tasks-banner" data-tone="positive" role="status">
            <ActionIcon name="check" />
            <div className="code-tasks-banner-body">
              <span>{t("codeReview.tasks.reviewSummaryPosted", { number: detail.item.number })}</span>
            </div>
          </div>
        )}

        <label className="code-task-modal-checkbox">
          <input
            type="checkbox"
            checked={localComments.length > 0 && selectedCommentIndices.size === localComments.length}
            disabled={posting || localComments.length === 0}
            onChange={(event) => handleToggleAllComments(event.target.checked)}
          />
          <span>
            {t("codeReview.tasks.summaryIncludeComments", {
              selected: selectedCommentIndices.size,
              total: localComments.length,
            })}
          </span>
        </label>

        {localComments.length > 0 && (
          <div className="code-task-modal-comment-list">
            {localComments.map((comment, idx) => {
              const loc = comment.line ? `${comment.path}:${comment.line}` : comment.path;
              return (
                <label key={`${comment.path}-${comment.line ?? 0}-${idx}`} className="code-task-modal-comment-item">
                  <input
                    type="checkbox"
                    checked={selectedCommentIndices.has(idx)}
                    disabled={posting}
                    onChange={() => handleToggleCommentIndex(idx)}
                  />
                  <span className="code-task-modal-comment-text" title={`${loc}: ${comment.text}`}>
                    <code>{loc}</code> — {comment.text}
                  </span>
                </label>
              );
            })}
          </div>
        )}

        {hasModelEvidence && (
          <label className="code-task-modal-checkbox">
            <input
              type="checkbox"
              checked={includeModel}
              disabled={posting}
              onChange={(event) => updateAndRecompose({ includeModel: event.target.checked })}
            />
            <span>{t("codeReview.tasks.reviewSummaryIncludeModel")}</span>
          </label>
        )}

        <label className="code-task-modal-checkbox">
          <input
            type="checkbox"
            checked={includeOverview}
            disabled={posting}
            onChange={(event) => updateAndRecompose({ includeOverview: event.target.checked })}
          />
          <span>{t("codeReview.tasks.summaryIncludeOverview")}</span>
        </label>

        <label className="code-task-modal-field">
          <span>{t("codeReview.tasks.summaryOverviewLabel")}</span>
          <input
            type="text"
            value={overviewNote}
            data-modal-focus
            disabled={posting || !includeOverview}
            onChange={(event) => updateAndRecompose({ overviewNote: event.target.value })}
          />
        </label>

        <label className="code-task-modal-field">
          <span>{t("codeReview.tasks.summaryTestLabel")}</span>
          <input
            type="text"
            value={testSummary}
            disabled={posting}
            onChange={(event) => updateAndRecompose({ testSummary: event.target.value })}
          />
        </label>

        <div className="code-task-modal-field">
          <div className="code-task-modal-field-header">
            <label htmlFor={markdownFieldId}>{t("codeReview.tasks.exportReviewSummary")}</label>
            {markdownEdited && (
              <Button size="small" variant="ghost" disabled={posting} onClick={handleRegenerateMarkdown}>
                <ActionIcon name="refresh" />
                <span>{t("codeReview.tasks.summaryRegenerate")}</span>
              </Button>
            )}
          </div>
          <textarea
            id={markdownFieldId}
            value={markdown}
            disabled={posting}
            onChange={(event) => {
              setMarkdownEdited(true);
              setMarkdown(event.target.value);
            }}
          />
        </div>

        {error && (
          <div className="code-tasks-banner" data-tone="danger" role="alert">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>{error.message || t("settings.github.unexpectedError")}</span>
              {error.code === "sso_required" && error.ssoUrl && (
                <div className="code-tasks-banner-actions">
                  <Button size="small" variant="primary" onClick={() => openExternal(error.ssoUrl!)}>
                    {t("settings.github.ssoAction")}
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="code-task-modal-actions">
          <Button disabled={posting} onClick={onDismiss}>
            {t("codeReview.cancel")}
          </Button>
          <Button
            disabled={posting || !markdown.trim()}
            onClick={() => {
              void handleCopyMarkdown();
            }}
          >
            <ActionIcon name="copy" />
            <span>{copied ? t("codeReview.copied") : t("codeReview.tasks.reviewSummaryCopy")}</span>
          </Button>
          <Button
            type="submit"
            variant="primary"
            busy={posting}
            disabled={Boolean(postedComment) || !markdown.trim()}
          >
            <ActionIcon name={postedComment ? "check" : "externalLink"} />
            <span>{postedComment ? t("codeReview.tasks.summaryPostedDone") : t("codeReview.tasks.reviewSummaryPost")}</span>
          </Button>
        </div>
        <DialogGrip windowKey="code-review-summary" titleSelector=".code-task-modal-header" />
      </form>
    </ModalSurface>
  );
}
