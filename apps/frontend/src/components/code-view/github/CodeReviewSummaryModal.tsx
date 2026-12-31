import { DialogGrip } from "../../../design-system/DialogGrip";
import { useCallback, useLayoutEffect, useId, useRef, useState } from "react";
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
import { currentPublicationEvidence, shareableModel } from "../../github/publication-evidence";
import { evidenceTaskSession } from "../../agents/task-evidence";
import { prReviewKey } from "../code-review-scope";
import type { AgentTaskRecord } from "../agents/agent-types";
import "./code-tasks.css";

export interface CodeReviewSummaryModalProps {
  detail: GitHubTaskDetail;
  localHeadSha?: string | null;
  localComments: readonly ReviewCommentExcerpt[];
  additionalComments?: readonly ReviewCommentExcerpt[];
  initialOverviewSelected?: boolean;
  initialModelSelected?: boolean;
  modelEvidenceMarkdown?: string | null;
  modelEvidenceTask?: AgentTaskRecord | null;
  initialTestSummary?: string | null;
  initialOverviewNote?: string | null;
  accountId?: string | null;
  onDismiss: () => void;
  onPosted?: (comment: GitHubCommentItem) => void;
  onOpenExternalUrl?: (url: string) => void;
}

export function CodeReviewSummaryModal(props: CodeReviewSummaryModalProps) {
  const pr = props.detail.item;
  const key = JSON.stringify([pr.host, pr.owner, pr.repo, pr.number, pr.baseSha, pr.headSha, props.accountId,
    props.modelEvidenceTask && evidenceTaskSession(props.modelEvidenceTask)]);
  return <ReviewDraft key={key} {...props} />;
}

function ReviewDraft(props: CodeReviewSummaryModalProps) {
  const { onDismiss, onPosted, onOpenExternalUrl, accountId = null } = props;
  const { t } = useI18n();
  const queryClient = useOptionalQueryClient();
  const markdownFieldId = useId();
  // A refresh must never move a selection to another comment or insert new text.
  const [snapshot] = useState(() => ({
    pr: { ...props.detail.item },
    localHeadSha: props.localHeadSha,
    modelEvidenceMarkdown: props.modelEvidenceMarkdown,
    modelEvidenceTask: props.modelEvidenceTask,
    verified: props.localComments.map((entry) => ({ ...entry })),
    additional: (props.additionalComments ?? []).map((entry) => ({ ...entry })),
  }));
  const { pr, localHeadSha, modelEvidenceMarkdown, verified, additional } = snapshot;
  const hasModelEvidence = Boolean(modelEvidenceMarkdown?.trim());
  const initialOverview = props.initialOverviewNote ?? "";
  const [selected, setSelected] = useState(() => new Set(verified));
  const [includeModel, setIncludeModel] = useState(props.initialModelSelected ?? hasModelEvidence);
  const [includeOverview, setIncludeOverview] = useState(props.initialOverviewSelected ?? Boolean(initialOverview.trim()));
  const [overviewNote, setOverviewNote] = useState(initialOverview);
  const [testSummary, setTestSummary] = useState(props.initialTestSummary ?? "");
  const [manual, setManual] = useState<{ text: string; original: string } | null>(null);
  const [previousDraft, setPreviousDraft] = useState("");
  const generated = composePrReviewSummaryMarkdown({
    prNumber: pr.number,
    headSha: localHeadSha ?? pr.headSha,
    remoteHeadSha: pr.headSha,
    comments: [...verified, ...additional].filter((entry) => selected.has(entry)),
    testSummary,
    modelEvidenceMarkdown: includeModel ? modelEvidenceMarkdown : null,
    overviewNote: includeOverview ? overviewNote : "",
  });
  const markdown = manual?.text ?? generated;
  const reconcile = Boolean(manual && manual.original !== generated);
  const stamp = pr.baseSha && pr.headSha ? "Reviewed " + pr.baseSha + " … " + pr.headSha : "";
  const body = stamp ? markdown + "\n\n" + stamp : markdown;

  const [copiedBody, setCopiedBody] = useState<string>();
  const [copyFailed, setCopyFailed] = useState(false);
  const [invalidCopy, setInvalidCopy] = useState(false);
  const [posting, setPosting] = useState(false);
  const [postedComment, setPostedComment] = useState<GitHubCommentItem | null>(null);
  const [error, setError] = useState<ParsedGitHubError | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  const copySequence = useRef(0);
  useLayoutEffect(() => () => { copySequence.current++; }, [body, includeModel]);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const modalTitle = t("codeReview.tasks.reviewSummaryModalTitle");
  const hasHeadDrift = Boolean(
    localHeadSha && pr.headSha && localHeadSha !== pr.headSha,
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

  const revisionBlocked = hasHeadDrift || !stamp || pr.kind !== "pr" || error?.code === "git_branch_head_changed";
  const unconfirmed = error?.code === "comment_unconfirmed";
  const canExport = !reconcile && !posting && Boolean(markdown.trim());
  const handleRegenerateMarkdown = () => {
    if (manual) setPreviousDraft(manual.text);
    setManual(null);
    setCopiedBody(undefined);
  };

  const confirmModel = async () => {
    const task = snapshot.modelEvidenceTask;
    const ref = task?.externalRef;
    if (!task || ref?.kind !== "pr" || !pr.baseSha || !pr.headSha || hasHeadDrift
      || prReviewKey(task.repoKey, ref) !== prReviewKey(task.repoKey, pr)) return false;
    const selected = shareableModel(task, task.attachedEvidence?.schemaComparison?.headCommit === pr.headSha);
    return !!selected && selected.markdown === modelEvidenceMarkdown && currentPublicationEvidence(task, selected);
  };

  const handleCopyMarkdown = async () => {
    if (!canExport) return;
    const request = ++copySequence.current;
    const current = () => mountedRef.current && copySequence.current === request;
    try {
      setCopyFailed(false);
      setInvalidCopy(false);
      if (includeModel && hasModelEvidence && !await confirmModel()) {
        if (current()) setInvalidCopy(true);
        return;
      }
      if (!current()) return;
      await navigator.clipboard.writeText(body);
      if (current()) {
        setCopiedBody(body);
        window.setTimeout(() => {
          if (current()) setCopiedBody(undefined);
        }, 1800);
      }
    } catch {
      if (current()) setCopyFailed(true);
    }
  };

  const handlePost = async () => {
    if (!canExport || revisionBlocked || unconfirmed || !pr.baseSha || !pr.headSha || submittingRef.current || postedComment) return;
    submittingRef.current = true;
    setPosting(true);
    setError(null);
    try {
      if (includeModel && hasModelEvidence && !await confirmModel()) throw new Error(t("modelEvidence.unverified"));
      if (!mountedRef.current) return;
      const comment = await githubPostPrSummaryComment({
        host: pr.host,
        owner: pr.owner,
        repo: pr.repo,
        number: pr.number,
        expectedBaseSha: pr.baseSha,
        expectedHeadSha: pr.headSha,
        body,
        accountId,
      });
      void invalidateGitHubRepoSync(queryClient, {
        host: pr.host,
        owner: pr.owner,
        repo: pr.repo,
      });
      if (mountedRef.current) {
        setPostedComment(comment);
        onPosted?.(comment);
        openExternal(comment.url || pr.url);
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
              {pr.owner}/{pr.repo} · #{pr.number}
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

        {hasHeadDrift && localHeadSha && pr.headSha && (
          <div className="code-tasks-banner" data-tone="warning" role="status">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>
                {t("codeReview.tasks.headDriftWarning", {
                  remoteSha: pr.headSha.slice(0, 7),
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
              <span>{t("codeReview.tasks.reviewSummaryPosted", { number: pr.number })}</span>
            </div>
          </div>
        )}

        {revisionBlocked && <div className="code-tasks-banner" data-tone="warning" role="status">
          {t("codeReview.tasks.summaryRefresh")}
        </div>}
        {[verified, additional].map((entries) => {
          if (!entries.length) return null;
          const isLocal = entries === additional;
          const count = entries.filter((entry) => selected.has(entry)).length;
          const toggle = (items: typeof entries, checked: boolean) => {
            setSelected((previous) => {
              const next = new Set(previous);
              for (const item of items) {
                if (checked) next.add(item);
                else next.delete(item);
              }
              return next;
            });
          };
          return <div key={isLocal ? "local" : "pr"}>
            <label className="code-task-modal-checkbox">
              <input type="checkbox" checked={count === entries.length} disabled={posting}
                onChange={(event) => toggle(entries, event.target.checked)} />
              <span>{t(isLocal ? "codeReview.tasks.summaryAdditional" : "codeReview.tasks.summaryIncludeComments",
                { selected: count, total: entries.length })}</span>
            </label>
            <div className="code-task-modal-comment-list">
              {entries.map((comment, idx) => {
                const loc = comment.line ? comment.path + ":" + comment.line : comment.path;
                return (
                  <label key={idx} className="code-task-modal-comment-item">
                    <input type="checkbox" checked={selected.has(comment)} disabled={posting}
                      onChange={(event) => toggle([comment], event.target.checked)} />
                    <span className="code-task-modal-comment-text" title={loc + ": " + comment.text}>
                      <code>{loc}</code> — {comment.text}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>;
        })}

        {hasModelEvidence && (
          <label className="code-task-modal-checkbox">
            <input
              type="checkbox"
              checked={includeModel}
              disabled={posting}
              onChange={(event) => setIncludeModel(event.target.checked)}
            />
            <span>{t("codeReview.tasks.reviewSummaryIncludeModel")}</span>
          </label>
        )}

        {hasModelEvidence && props.initialModelSelected === false && <details>
          <summary>{t("codeReview.tasks.summaryModelPreview")}</summary>
          <pre className="code-summary-version">{modelEvidenceMarkdown}</pre>
        </details>}
        <label className="code-task-modal-checkbox">
          <input
            type="checkbox"
            checked={includeOverview}
            disabled={posting}
            onChange={(event) => setIncludeOverview(event.target.checked)}
          />
          <span>{t(props.initialOverviewSelected === false && initialOverview ? "codeReview.tasks.summaryLocalOverview" : "codeReview.tasks.summaryIncludeOverview")}</span>
        </label>

        <label className="code-task-modal-field">
          <span>{t("codeReview.tasks.summaryOverviewLabel")}</span>
          <input
            type="text"
            value={overviewNote}
            data-modal-focus
            disabled={posting || !includeOverview}
            onChange={(event) => setOverviewNote(event.target.value)}
          />
        </label>

        <label className="code-task-modal-field">
          <span>{t("codeReview.tasks.summaryTestLabel")}</span>
          <input
            type="text"
            value={testSummary}
            disabled={posting}
            onChange={(event) => setTestSummary(event.target.value)}
          />
        </label>

        <div className="code-task-modal-field">
          <div className="code-task-modal-field-header">
            <label htmlFor={markdownFieldId}>{t("codeReview.tasks.exportReviewSummary")}</label>
            {manual && (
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
              setManual({ text: event.target.value, original: manual?.original ?? generated });
            }}
          />
        </div>

        {stamp && <code className="code-summary-version">{stamp}</code>}
        {reconcile && <div className="code-tasks-banner" data-tone="warning" role="alert">
          <div className="code-tasks-banner-body">
            <span>{t("codeReview.tasks.summaryReconcile")}</span>
            <details><summary>{t("codeReview.tasks.summaryPreview")}</summary><pre className="code-summary-version">{generated}</pre></details>
          </div>
        </div>}
        {previousDraft && <details><summary>{t("codeReview.tasks.summaryPrevious")}</summary>
          <pre className="code-summary-version">{previousDraft}</pre>
        </details>}
        {invalidCopy && includeModel && <div className="code-tasks-banner" data-tone="warning" role="alert">
          {t("modelEvidence.unverified")}
        </div>}
        {copyFailed && <div className="code-tasks-banner" data-tone="warning" role="alert">
          {t("codeReview.tasks.summaryCopyError")}
        </div>}
        {unconfirmed && <div className="code-tasks-banner" data-tone="warning" role="alert">
          {t("codeReview.tasks.summaryUnconfirmed")}
          <Button size="small" onClick={() => openExternal(pr.url)}>{t("codeReview.tasks.openOnGitHub")}</Button>
        </div>}
        {error && !unconfirmed && error.code !== "git_branch_head_changed" && (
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
            disabled={!canExport}
            onClick={() => {
              void handleCopyMarkdown();
            }}
          >
            <ActionIcon name="copy" />
            <span>{copiedBody === body ? t("codeReview.copied") : t("codeReview.tasks.reviewSummaryCopy")}</span>
          </Button>
          <Button
            type="submit"
            variant="primary"
            busy={posting}
            disabled={Boolean(postedComment) || !canExport || revisionBlocked || unconfirmed}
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
