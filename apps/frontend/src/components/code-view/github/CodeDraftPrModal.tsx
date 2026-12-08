import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPlatform } from "../../../platform";
import { computeWorkspaceDiffFingerprint, type WorkspaceFingerprint } from "../../../platform/agent-cli-driver";
import { schemaEvidenceStatus } from "../../agents/task-evidence";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import { invalidateGitHubRepoSync, useOptionalQueryClient } from "../../../lib/github-sync";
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
import { openPlatformExternalUrl, sanitizeExternalHttpUrl } from "../../../platform/open-external-url";
import { ActionIcon } from "../../ActionIcon";
import { composeDraftPrBody } from "../../github/github-evidence";
import { listAgentRuns, saveAgentTask } from "../agents/agent-storage";
import type { AgentRunRecord, AgentTaskRecord, GitHubExternalRef } from "../agents/agent-types";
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
  const queryClient = useOptionalQueryClient();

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

  const initialHead = defaultHeadBranch && defaultHeadBranch !== "HEAD"
    ? defaultHeadBranch
    : detail?.item.headRef && detail.item.headRef !== "HEAD"
      ? detail.item.headRef
      : "";

  const [templateInfo, setTemplateInfo] = useState<PrTemplateInfo | null>(null);
  const [title, setTitle] = useState(() => detail?.item.title ?? task?.title ?? "");
  const [baseBranch, setBaseBranch] = useState(() => defaultBaseBranch ?? detail?.item.baseRef ?? "main");
  const [headBranch, setHeadBranch] = useState(() => initialHead);
  const [closesIssue, setClosesIssue] = useState(Boolean(issueRef));
  const [pushBeforeCreate, setPushBeforeCreate] = useState(gitNetworkCliAvailable);
  const [sandboxPushRequired, setSandboxPushRequired] = useState(!gitNetworkCliAvailable);
  const [bodyEdited, setBodyEdited] = useState(false);
  const [proof, setProof] = useState<{ task: AgentTaskRecord; test?: AgentRunRecord; checkout?: WorkspaceFingerprint; staleSchema: boolean }>();
  useEffect(() => {
    if (!task || !task.deviceWorktreePath) return;
    let active = true;
    const comparison = task.attachedEvidence?.schemaComparison;
    const platform = getPlatform();
    void Promise.all([
      listAgentRuns(task.repoKey).catch(() => []),
      computeWorkspaceDiffFingerprint(task.deviceWorktreePath).catch(() => undefined),
      comparison ? platform.getSnapshot(comparison.beforeId).catch(() => undefined) : undefined,
      comparison ? platform.getSnapshot(comparison.afterId).catch(() => undefined) : undefined,
    ]).then(([runs, checkout, before, after]) => {
      if (!active) return;
      const test = runs.filter(run => run.taskId === task.id && run.testEvidence)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
      setProof({ task, test, checkout, staleSchema: schemaEvidenceStatus(comparison, checkout, before, after) === "review" });
    });
    return () => { active = false; };
  }, [task]);
  const current = proof?.task === task ? proof : undefined;
  const latestTest = current?.test;
  const staleTest = latestTest && (!current?.checkout || !latestTest.diffFingerprint
    || current.checkout.fingerprint !== latestTest.diffFingerprint || current.checkout.headCommit !== latestTest.targetCommit);
  const schema = task?.attachedEvidence?.schemaComparison;

  const composeBody = useCallback(
    (nextTemplate: string | null, nextClosesIssue: boolean) =>
      composeDraftPrBody({
        template: nextTemplate,
        summary: initialSummary,
        issueRef,
        closesIssue: nextClosesIssue,
        commitSha: latestTest?.targetCommit ?? task?.attachedEvidence?.testedCommitSha ?? task?.targetCommit ?? task?.baseCommit ?? null,
        testSummary: latestTest?.testEvidence
          ? `${latestTest.testEvidence.passed ? "PASS" : "FAIL"} · ${latestTest.testEvidence.command}
${latestTest.testEvidence.summary}`.trim()
          : task?.attachedEvidence?.testSummary ?? null,
        unverifiedItems: [
          ...(task?.attachedEvidence?.unverifiedItems ?? []),
          ...(schema && (!current || current.staleSchema) ? [t("taskEvidence.review")] : []),
          ...(staleTest ? [t("taskEvidence.staleTest")] : []),
        ],
        modelEvidenceMarkdown: task?.attachedEvidence?.modelMigrationMarkdown ?? null,
      }),
    [current, initialSummary, issueRef, latestTest, schema, staleTest, t, task],
  );

  const [editedBody, setBody] = useState("");
  const body = bodyEdited ? editedBody : composeBody(templateInfo?.content ?? null, closesIssue);
  const [copiedPushCmd, setCopiedPushCmd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ParsedGitHubError | null>(null);
  const [taskSaveWarning, setTaskSaveWarning] = useState<string | null>(null);
  const [publishedResult, setPublishedResult] = useState<GitHubDraftPrResult | null>(null);

  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void codeReviewReadPrTemplate(projectId)
      .then((loaded) => {
        if (!active || !loaded) return;
        setTemplateInfo(loaded);
      })
      .catch(() => {
        // Template is optional; ignore read errors.
      });
    return () => {
      active = false;
    };
  }, [projectId]);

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

  const trimmedTitle = title.trim();
  const trimmedBase = baseBranch.trim();
  const trimmedHead = headBranch.trim();
  const localBranch = trimmedHead.includes(":") ? trimmedHead.split(":").slice(1).join(":") : trimmedHead;
  const isDetachedHead = !trimmedHead || trimmedHead === "HEAD" || !localBranch || localBranch === "HEAD";
  const isSameBranch = !isDetachedHead && Boolean(trimmedBase) && trimmedHead === trimmedBase;
  const pushCommand = `git push -u ${remoteName || "origin"} ${!isDetachedHead ? localBranch : "<branch>"}`;
  const modalTitle = t("codeReview.tasks.draftPrModalTitle");
  const accountDisplay = accountLogin ? `@${accountLogin}` : t("settings.github.defaultAccount");
  const targetBannerText = t("codeReview.tasks.draftPrTarget", {
    owner,
    repo,
    base: trimmedBase || "main",
    head: !isDetachedHead ? trimmedHead : "—",
    account: accountDisplay,
  }).replace(`@${accountDisplay}`, accountDisplay);

  const handleCopyPushCommand = async () => {
    try {
      await navigator.clipboard?.writeText(pushCommand);
      if (mountedRef.current) {
        setCopiedPushCmd(true);
        window.setTimeout(() => {
          if (mountedRef.current) setCopiedPushCmd(false);
        }, 1800);
      }
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  const handleToggleClosesIssue = (checked: boolean) => {
    setClosesIssue(checked);
  };

  const handleSubmit = async () => {
    if (
      publishedResult ||
      !trimmedTitle ||
      !trimmedBase ||
      isDetachedHead ||
      isSameBranch ||
      submitting ||
      submittingRef.current
    ) {
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    setTaskSaveWarning(null);
    try {
      if (pushBeforeCreate && !sandboxPushRequired) {
        try {
          await codeReviewGitPushBranch(projectId, remoteName || "origin", localBranch, true);
          void invalidateGitHubRepoSync(queryClient, { host, owner, repo });
        } catch (pushErr) {
          const parsedPushErr = parseGitHubError(pushErr);
          if (mountedRef.current) {
            if (parsedPushErr.code === "sandbox_git_unavailable") {
              setSandboxPushRequired(true);
              setPushBeforeCreate(false);
            } else {
              setError(parsedPushErr);
            }
          }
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
      void invalidateGitHubRepoSync(queryClient, { host, owner, repo });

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
        try {
          await saveAgentTask(updatedTask);
        } catch {
          if (mountedRef.current) {
            setTaskSaveWarning(t("codeReview.tasks.draftPrTaskSaveWarning", { number: result.number }));
          }
        }
      }

      if (mountedRef.current) {
        setPublishedResult(result);
        onPublished(result, updatedTask);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(parseGitHubError(err));
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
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
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void handleSubmit();
          }
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        <div className="code-task-modal-header">
          <div className="code-task-modal-title-group">
            <h2 className="code-task-modal-title">{modalTitle}</h2>
            <span className="code-task-modal-subtitle">
              {owner}/{repo}
              {issueRef ? ` · #${issueRef.number}` : ""}
            </span>
          </div>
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
            <span>{targetBannerText}</span>
          </div>
        </div>

        {isDetachedHead && (
          <div className="code-tasks-banner" data-tone="warning" role="alert">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>{t("codeReview.tasks.draftPrDetachedHeadError")}</span>
            </div>
          </div>
        )}

        {isSameBranch && (
          <div className="code-tasks-banner" data-tone="warning" role="alert">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>{t("codeReview.tasks.draftPrSameBranchError", { branch: trimmedBase })}</span>
            </div>
          </div>
        )}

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

        {taskSaveWarning && (
          <div className="code-tasks-banner" data-tone="warning" role="status">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>{taskSaveWarning}</span>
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
          <Button disabled={submitting} onClick={onDismiss}>
            {t("codeReview.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            busy={submitting}
            disabled={Boolean(publishedResult) || !trimmedTitle || !trimmedBase || isDetachedHead || isSameBranch}
          >
            {publishedResult ? t("codeReview.tasks.draftPrPublishedDone") : t("codeReview.tasks.draftPrConfirm")}
          </Button>
        </div>
      </form>
    </ModalSurface>
  );
}
