import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import {
  codeReviewGitPushBranch,
  codeReviewReadPrTemplate,
  githubCreateDraftPr,
  parseGitHubError,
  type GitHubDraftPrResult,
  type GitHubTaskDetail,
  type ParsedGitHubError,
  type PrTemplateInfo,
} from "../../../platform/github";
import { ActionIcon } from "../../ActionIcon";
import { composeDraftPrBody } from "../../github/github-evidence";
import { saveAgentTask } from "../agents/agent-storage";
import type { AgentTaskRecord, GitHubExternalRef } from "../agents/agent-types";
import "./code-tasks.css";

export interface CodeDraftPrModalProps {
  projectId: string;
  repoKey: string;
  owner: string;
  repo: string;
  host: string;
  remoteName?: string;
  accountId?: string | null;
  accountLogin?: string | null;
  defaultBaseBranch?: string;
  defaultHeadBranch?: string;
  task?: AgentTaskRecord | null;
  detail?: GitHubTaskDetail | null;
  gitNetworkCliAvailable?: boolean;
  onPublished: (result: GitHubDraftPrResult, updatedTask?: AgentTaskRecord | null) => void;
  onDismiss: () => void;
  onOpenExternalUrl?: (url: string) => void;
}

export function CodeDraftPrModal({
  projectId,
  owner,
  repo,
  host,
  remoteName = "origin",
  accountId = null,
  accountLogin = null,
  defaultBaseBranch,
  defaultHeadBranch,
  task = null,
  detail = null,
  gitNetworkCliAvailable = true,
  onPublished,
  onDismiss,
  onOpenExternalUrl,
}: CodeDraftPrModalProps) {
  const { t } = useI18n();

  const issueRef = useMemo<Pick<GitHubExternalRef, "kind" | "number" | "url"> | null>(() => {
    if (task?.externalRef?.kind === "issue") {
      return {
        kind: "issue",
        number: task.externalRef.number,
        url: task.externalRef.url,
      };
    }
    if (detail?.item.kind === "issue") {
      return {
        kind: "issue",
        number: detail.item.number,
        url: detail.item.url,
      };
    }
    return null;
  }, [task, detail]);

  const initialSummary = task?.goal?.trim() || detail?.item.title || "";

  const [templateInfo, setTemplateInfo] = useState<PrTemplateInfo | null>(null);
  const [title, setTitle] = useState(() => detail?.item.title ?? task?.title ?? "");
  const [baseBranch, setBaseBranch] = useState(() => defaultBaseBranch ?? detail?.item.baseRef ?? "main");
  const [headBranch, setHeadBranch] = useState(() => defaultHeadBranch ?? detail?.item.headRef ?? "");
  const [closesIssue, setClosesIssue] = useState(Boolean(issueRef));
  const [pushBeforeCreate, setPushBeforeCreate] = useState(gitNetworkCliAvailable);
  const [sandboxPushRequired, setSandboxPushRequired] = useState(!gitNetworkCliAvailable);
  const [bodyEdited, setBodyEdited] = useState(false);

  const composeBody = useCallback(
    (nextTemplate: string | null, nextClosesIssue: boolean) =>
      composeDraftPrBody({
        template: nextTemplate,
        summary: initialSummary,
        issueRef,
        closesIssue: nextClosesIssue,
        commitSha: task?.attachedEvidence?.testedCommitSha ?? task?.targetCommit ?? task?.baseCommit ?? null,
        testSummary: task?.attachedEvidence?.testSummary ?? null,
        unverifiedItems: task?.attachedEvidence?.unverifiedItems ?? [],
        modelEvidenceMarkdown: task?.attachedEvidence?.modelMigrationMarkdown ?? null,
      }),
    [initialSummary, issueRef, task],
  );

  const [body, setBody] = useState(() => composeBody(null, Boolean(issueRef)));
  const [copiedPushCmd, setCopiedPushCmd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ParsedGitHubError | null>(null);
  const [publishedResult, setPublishedResult] = useState<GitHubDraftPrResult | null>(null);

  useEffect(() => {
    let active = true;
    void codeReviewReadPrTemplate(projectId)
      .then((loaded) => {
        if (!active || !loaded) return;
        setTemplateInfo(loaded);
        setBody((prev) => (bodyEdited ? prev : composeBody(loaded.content, closesIssue)));
      })
      .catch(() => {
        // Template is optional; ignore read errors.
      });
    return () => {
      active = false;
    };
  }, [projectId, bodyEdited, composeBody, closesIssue]);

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

  const trimmedTitle = title.trim();
  const trimmedBase = baseBranch.trim();
  const trimmedHead = headBranch.trim();
  const pushCommand = `git push -u ${remoteName || "origin"} ${trimmedHead || "<branch>"}`;
  const modalTitle = t("codeReview.tasks.draftPrModalTitle");

  const handleCopyPushCommand = async () => {
    try {
      await navigator.clipboard?.writeText(pushCommand);
      setCopiedPushCmd(true);
      window.setTimeout(() => setCopiedPushCmd(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  const handleToggleClosesIssue = (checked: boolean) => {
    setClosesIssue(checked);
    if (!bodyEdited) {
      setBody(composeBody(templateInfo?.content ?? null, checked));
    }
  };

  const handleSubmit = async () => {
    if (!trimmedTitle || !trimmedBase || !trimmedHead || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      if (pushBeforeCreate && !sandboxPushRequired) {
        try {
          await codeReviewGitPushBranch(projectId, remoteName || "origin", trimmedHead, true);
        } catch (pushErr) {
          const parsedPushErr = parseGitHubError(pushErr);
          if (parsedPushErr.code === "sandbox_git_unavailable") {
            setSandboxPushRequired(true);
            setPushBeforeCreate(false);
            return;
          }
          setError(parsedPushErr);
          return;
        }
      }

      const result = await githubCreateDraftPr({
        host,
        owner,
        repo,
        title: trimmedTitle,
        body,
        head: trimmedHead,
        base: trimmedBase,
        accountId,
      });

      let updatedTask: AgentTaskRecord | null = task;
      if (task) {
        const nextExternalRef: GitHubExternalRef | null = task.externalRef
          ? {
              ...task.externalRef,
              linkedPrNumber: result.number,
              linkedPrUrl: result.url,
              headSha: result.headSha ?? task.externalRef.headSha,
            }
          : detail
            ? {
                provider: "github",
                host: detail.item.host,
                repoId: detail.item.repoId,
                owner: detail.item.owner,
                repo: detail.item.repo,
                kind: detail.item.kind,
                number: detail.item.number,
                url: detail.item.url,
                baseSha: detail.item.baseSha,
                headSha: result.headSha ?? detail.item.headSha,
                linkedPrNumber: result.number,
                linkedPrUrl: result.url,
              }
            : null;
        updatedTask = {
          ...task,
          externalRef: nextExternalRef,
          updatedAt: new Date().toISOString(),
        };
        await saveAgentTask(updatedTask);
      }

      setPublishedResult(result);
      onPublished(result, updatedTask);
    } catch (err) {
      setError(parseGitHubError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalSurface
      label={modalTitle}
      onDismiss={() => {
        if (!submitting) onDismiss();
      }}
    >
      <form
        className="code-task-modal ds-surface"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        <div className="code-task-modal-header">
          <h2 className="code-task-modal-title">{modalTitle}</h2>
          <button
            type="button"
            className="code-tasks-icon-btn"
            aria-label={t("codeReview.cancel")}
            disabled={submitting}
            onClick={onDismiss}
          >
            <ActionIcon name="close" />
          </button>
        </div>

        <div className="code-tasks-banner" data-tone="accent" role="status">
          <ActionIcon name="pullRequest" />
          <div className="code-tasks-banner-body">
            <span>
              {t("codeReview.tasks.draftPrTarget", {
                owner,
                repo,
                base: trimmedBase || "main",
                head: trimmedHead || "HEAD",
                account: accountLogin || accountId || "default",
              })}
            </span>
          </div>
        </div>

        {templateInfo && (
          <div className="code-tasks-banner" role="status">
            <ActionIcon name="check" />
            <div className="code-tasks-banner-body">
              <span>{t("codeReview.tasks.draftPrTemplateLoaded", { path: templateInfo.path })}</span>
            </div>
          </div>
        )}

        {publishedResult && (
          <div className="code-tasks-banner" data-tone="positive" role="status">
            <ActionIcon name="check" />
            <div className="code-tasks-banner-body">
              <span>
                {publishedResult.reusedExisting
                  ? t("codeReview.tasks.draftPrReused", { number: publishedResult.number })
                  : t("codeReview.tasks.draftPrCreated", { number: publishedResult.number })}
              </span>
              <div className="code-tasks-banner-actions">
                <Button size="small" onClick={() => openExternal(publishedResult.url)}>
                  <ActionIcon name="externalLink" />
                  <span>{t("codeReview.tasks.openOnGitHub")}</span>
                </Button>
              </div>
            </div>
          </div>
        )}

        <label className="code-task-modal-field">
          <span>{t("codeReview.tasks.draftPrTitleLabel")}</span>
          <input
            type="text"
            value={title}
            data-modal-focus
            disabled={submitting}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>

        <div className="code-task-modal-row">
          <label className="code-task-modal-field">
            <span>{t("codeReview.tasks.draftPrBaseLabel")}</span>
            <input
              type="text"
              value={baseBranch}
              disabled={submitting}
              onChange={(event) => setBaseBranch(event.target.value)}
            />
          </label>
          <label className="code-task-modal-field">
            <span>{t("codeReview.tasks.draftPrHeadLabel")}</span>
            <input
              type="text"
              value={headBranch}
              disabled={submitting}
              onChange={(event) => setHeadBranch(event.target.value)}
            />
          </label>
        </div>

        {issueRef && (
          <label className="code-task-modal-checkbox">
            <input
              type="checkbox"
              checked={closesIssue}
              disabled={submitting}
              onChange={(event) => handleToggleClosesIssue(event.target.checked)}
            />
            <span>{t("codeReview.tasks.draftPrClosesIssue", { number: issueRef.number })}</span>
          </label>
        )}

        {sandboxPushRequired ? (
          <div className="code-tasks-banner" data-tone="warning" role="status">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>{t("codeReview.tasks.draftPrSandboxPushHint")}</span>
              <div className="code-task-modal-codebox">
                <code>{pushCommand}</code>
                <Button
                  size="small"
                  onClick={() => {
                    void handleCopyPushCommand();
                  }}
                >
                  <ActionIcon name="copy" />
                  <span>{copiedPushCmd ? t("codeReview.copied") : t("codeReview.tasks.draftPrCopyPushCmd")}</span>
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <label className="code-task-modal-checkbox">
            <input
              type="checkbox"
              checked={pushBeforeCreate}
              disabled={submitting}
              onChange={(event) => setPushBeforeCreate(event.target.checked)}
            />
            <span>{t("codeReview.tasks.draftPrPushStep")}</span>
          </label>
        )}

        <label className="code-task-modal-field">
          <span>{t("codeReview.tasks.draftPrBodyLabel")}</span>
          <textarea
            value={body}
            disabled={submitting}
            onChange={(event) => {
              setBodyEdited(true);
              setBody(event.target.value);
            }}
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
          <Button disabled={submitting} onClick={onDismiss}>
            {t("codeReview.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            busy={submitting}
            disabled={!trimmedTitle || !trimmedBase || !trimmedHead}
          >
            {t("codeReview.tasks.draftPrConfirm")}
          </Button>
        </div>
      </form>
    </ModalSurface>
  );
}
