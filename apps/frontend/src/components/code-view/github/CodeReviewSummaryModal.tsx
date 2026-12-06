import { useCallback, useState } from "react";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import {
  githubPostPrSummaryComment,
  parseGitHubError,
  type GitHubCommentItem,
  type GitHubTaskDetail,
  type ParsedGitHubError,
} from "../../../platform/github";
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
  accountId = null,
  onDismiss,
  onPosted,
  onOpenExternalUrl,
}: CodeReviewSummaryModalProps) {
  const { t } = useI18n();
  const hasModelEvidence = Boolean(modelEvidenceMarkdown?.trim());

  const [includeComments, setIncludeComments] = useState(localComments.length > 0);
  const [includeModel, setIncludeModel] = useState(hasModelEvidence);
  const [overviewNote, setOverviewNote] = useState("");
  const [testSummary, setTestSummary] = useState(initialTestSummary ?? "");

  const compose = useCallback(
    (next: {
      includeComments: boolean;
      includeModel: boolean;
      overviewNote: string;
      testSummary: string;
    }) =>
      composePrReviewSummaryMarkdown({
        prNumber: detail.item.number,
        headSha: localHeadSha ?? detail.item.headSha,
        remoteHeadSha: detail.item.headSha,
        comments: next.includeComments ? localComments : [],
        testSummary: next.testSummary,
        modelEvidenceMarkdown: next.includeModel ? modelEvidenceMarkdown : null,
        overviewNote: next.overviewNote,
      }),
    [detail.item.number, detail.item.headSha, localHeadSha, localComments, modelEvidenceMarkdown],
  );

  const [markdown, setMarkdown] = useState(() =>
    compose({
      includeComments: localComments.length > 0,
      includeModel: hasModelEvidence,
      overviewNote: "",
      testSummary: initialTestSummary ?? "",
    }),
  );

  const [copied, setCopied] = useState(false);
  const [posting, setPosting] = useState(false);
  const [postedComment, setPostedComment] = useState<GitHubCommentItem | null>(null);
  const [error, setError] = useState<ParsedGitHubError | null>(null);

  const modalTitle = t("codeReview.tasks.reviewSummaryModalTitle");
  const hasHeadDrift = Boolean(
    localHeadSha && detail.item.headSha && localHeadSha !== detail.item.headSha,
  );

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

  const updateAndRecompose = (patch: Partial<{
    includeComments: boolean;
    includeModel: boolean;
    overviewNote: string;
    testSummary: string;
  }>) => {
    const nextState = {
      includeComments: patch.includeComments ?? includeComments,
      includeModel: patch.includeModel ?? includeModel,
      overviewNote: patch.overviewNote ?? overviewNote,
      testSummary: patch.testSummary ?? testSummary,
    };
    if (patch.includeComments !== undefined) setIncludeComments(patch.includeComments);
    if (patch.includeModel !== undefined) setIncludeModel(patch.includeModel);
    if (patch.overviewNote !== undefined) setOverviewNote(patch.overviewNote);
    if (patch.testSummary !== undefined) setTestSummary(patch.testSummary);
    setMarkdown(compose(nextState));
  };

  const handleCopyMarkdown = async () => {
    try {
      await navigator.clipboard?.writeText(markdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  const handlePost = async () => {
    if (!markdown.trim() || posting) return;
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
      setPostedComment(comment);
      onPosted?.(comment);
      openExternal(comment.url || detail.item.url);
    } catch (err) {
      setError(parseGitHubError(err));
    } finally {
      setPosting(false);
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
        onSubmit={(event) => {
          event.preventDefault();
          void handlePost();
        }}
      >
        <div className="code-task-modal-header">
          <h2 className="code-task-modal-title">{modalTitle}</h2>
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
            checked={includeComments}
            disabled={posting || localComments.length === 0}
            onChange={(event) => updateAndRecompose({ includeComments: event.target.checked })}
          />
          <span>{t("codeReview.tasks.reviewSummaryIncludeComments", { count: localComments.length })}</span>
        </label>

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

        <label className="code-task-modal-field">
          <span>Overview note</span>
          <input
            type="text"
            value={overviewNote}
            data-modal-focus
            disabled={posting}
            onChange={(event) => updateAndRecompose({ overviewNote: event.target.value })}
          />
        </label>

        <label className="code-task-modal-field">
          <span>Local test verification summary</span>
          <input
            type="text"
            value={testSummary}
            disabled={posting}
            onChange={(event) => updateAndRecompose({ testSummary: event.target.value })}
          />
        </label>

        <label className="code-task-modal-field">
          <span>{t("codeReview.tasks.exportReviewSummary")}</span>
          <textarea
            value={markdown}
            disabled={posting}
            onChange={(event) => setMarkdown(event.target.value)}
          />
        </label>

        {error && (
          <div className="code-tasks-banner" data-tone="danger" role="alert">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>{error.message}</span>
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
          <Button type="submit" variant="primary" busy={posting} disabled={!markdown.trim()}>
            <ActionIcon name="externalLink" />
            <span>{t("codeReview.tasks.reviewSummaryPost")}</span>
          </Button>
        </div>
      </form>
    </ModalSurface>
  );
}
