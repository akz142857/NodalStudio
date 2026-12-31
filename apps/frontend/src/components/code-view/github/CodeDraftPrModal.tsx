import { DialogGrip } from "../../../design-system/DialogGrip";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getPlatform } from "../../../platform";
import { computeWorkspaceDiffFingerprint } from "../../../platform/agent-cli-driver";
import { getAgentPipelineHandoff, type PipelineDraftPrProof } from "../../../platform/agent-pipeline";
import { evidenceTaskSession } from "../../agents/task-evidence";
import { currentPublicationEvidence, shareableModel, verifiedMigration } from "../../github/publication-evidence";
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
import { listAgentRuns, listAgentTasks, saveAgentTask } from "../agents/agent-storage";
import type { AgentTaskRecord, GitHubExternalRef } from "../agents/agent-types";
import "./code-tasks.css";

function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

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
  pipelineProof?: PipelineDraftPrProof;
  detail?: GitHubTaskDetail | null;
  gitNetworkCliAvailable?: boolean;
  onPublished: (result: GitHubDraftPrResult, updatedTask?: AgentTaskRecord | null) => void;
  onDismiss: () => void;
  onOpenExternalUrl?: (url: string) => void;
}

export function CodeDraftPrModal(props: CodeDraftPrModalProps) {
  const { host, owner, repo, task, detail, projectId, accountId } = props;
  const scope = JSON.stringify([projectId, props.repoKey, host, owner, repo, accountId, props.remoteName,
    props.defaultHeadBranch, props.defaultBaseBranch, props.pipelineProof?.headSha, detail?.item.kind, detail?.item.number,
    detail?.item.baseSha, detail?.item.headSha, task && evidenceTaskSession(task)]);
  return <DraftSession key={scope} {...props} />;
}

function DraftSession({
  projectId,
  repoKey,
  owner,
  repo,
  host,
  remoteName = "origin",
  accountId = null,
  accountLogin = null,
  defaultBaseBranch,
  defaultHeadBranch,
  task = null,
  pipelineProof,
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
  const [proof, setProof] = useState<{
    task: AgentTaskRecord;
    test?: "pass" | "fail" | "stale";
    staleSchema: boolean;
  }>();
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
    ]).then(async ([runs, checkout, before, after]) => {
      if (!active) return;
      const latest = runs.filter(run => run.taskId === task.id && run.testEvidence)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
      let test: "pass" | "fail" | "stale" | undefined;
      if (latest?.testEvidence) {
        test = "stale";
        if (checkout?.headCommit && checkout.fingerprint !== "unavailable"
          && latest.targetCommit === checkout.headCommit && latest.diffFingerprint === checkout.fingerprint) {
          test = latest.testEvidence.passed ? "pass" : "fail";
        }
      }
      const staleSchema = !await verifiedMigration(platform, task, checkout, before, after);
      if (active) setProof({ task, test, staleSchema });
    });
    return () => { active = false; };
  }, [task]);
  const current = proof?.task === task ? proof : undefined;
  const test = current?.test;
  const attachedEvidence = task?.attachedEvidence;
  const headChanged = headBranch.trim() !== initialHead.trim();
  const localTestSummary = test && test !== "stale" && !headChanged
    ? `${t("taskEvidence.worktree")} · ${t("taskEvidence.tests")} · ${t(`taskEvidence.${test}`)}`
    : null;
  const wrongRepo = task?.externalRef
    ? task.externalRef.host.toLowerCase() !== host.toLowerCase() || task.externalRef.owner.toLowerCase() !== owner.toLowerCase()
      || task.externalRef.repo.toLowerCase() !== repo.toLowerCase()
    : task && task.repoKey !== repoKey;
  const pr = task?.externalRef?.kind === "pr" ? task.externalRef : null;
  const mismatchedPr = pr && (!pr.headSha || pr.headSha !== attachedEvidence?.schemaComparison?.headCommit
    || (detail?.item.kind === "pr" && (detail.item.number !== pr.number || detail.item.baseSha !== pr.baseSha
      || detail.item.headSha !== pr.headSha)));
  const mismatchedPipeline = pipelineProof && pipelineProof.headSha !== attachedEvidence?.schemaComparison?.headCommit;
  const wrongTarget = wrongRepo || mismatchedPr || mismatchedPipeline || headChanged || baseBranch.trim() !== (defaultBaseBranch ?? detail?.item.baseRef ?? "main").trim();
  const schemaUnverified = Boolean((attachedEvidence?.modelMigrationMarkdown || attachedEvidence?.schemaComparison)
    && (!attachedEvidence?.schemaComparison || !current || current.staleSchema || wrongTarget));
  const selection = task && !wrongRepo ? shareableModel(task, !schemaUnverified) : null;
  const [editedEvidence, setEditedEvidence] = useState<typeof selection>(null);
  const included = bodyEdited ? editedEvidence : selection;
  const evidenceHead = included?.migration ? attachedEvidence?.schemaComparison?.headCommit : null;
  const [editedBody, setBody] = useState("");
  const body = bodyEdited ? editedBody : composeDraftPrBody({
    template: templateInfo?.content ?? null,
    summary: initialSummary,
    issueRef,
    closesIssue,
    commitSha: pipelineProof?.headSha ?? attachedEvidence?.testedCommitSha ?? null,
    testSummary: pipelineProof?.testsPassed ? t("agentPipeline.configuredTestsPassed") : attachedEvidence?.testSummary ?? localTestSummary,
    unverifiedItems: [
      ...(attachedEvidence?.unverifiedItems ?? []),
      ...(schemaUnverified ? [t("modelEvidence.unverified")] : []),
      ...(test && (test === "stale" || headChanged) ? [t("taskEvidence.staleTest")] : []),
    ],
    modelEvidenceMarkdown: selection?.markdown,
  });
  const [copiedPushCmd, setCopiedPushCmd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ParsedGitHubError | null>(null);
  const [taskSaveWarning, setTaskSaveWarning] = useState<string | null>(null);
  const [publishedResult, setPublishedResult] = useState<GitHubDraftPrResult | null>(null);

  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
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
  const pushRemote = remoteName || "origin";
  const pushCommand = pipelineProof
    ? `git push -- ${quoteShellArgument(pushRemote)} ${quoteShellArgument(`${pipelineProof.headSha}:refs/heads/${pipelineProof.branch}`)}`
    : `git push -u ${pushRemote} ${!isDetachedHead ? localBranch : "<branch>"}`;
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

  const confirmPipelineProof = async () => {
    if (!pipelineProof) return;
    if (!task || (trimmedHead !== pipelineProof.branch && trimmedHead !== `${owner}:${pipelineProof.branch}`)) {
      throw new Error(t("agentPipeline.publishStale"));
    }
    const verified = await getAgentPipelineHandoff(pipelineProof.projectPath, task.repoKey, task.id);
    if (verified?.phase !== "ready_for_pr"
      || verified.planId !== pipelineProof.planId || verified.planVersion !== pipelineProof.planVersion
      || verified.headSha !== pipelineProof.headSha || verified.checkout.fingerprint !== pipelineProof.diffFingerprint
      || verified.branch !== pipelineProof.branch) {
      throw new Error(t("agentPipeline.publishStale"));
    }
  };

  // Editing the body freezes its text. Check even when the comparison was
  // valid on opening, since selection, checkout or retention may have changed.
  const confirmSchemaEvidence = async () => {
    if (!included) return;
    if (!task || wrongRepo || (included.migration && schemaUnverified)
      || !await currentPublicationEvidence(task, included)) {
      throw new Error(t("modelEvidence.unverified"));
    }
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
      await confirmPipelineProof();
      await confirmSchemaEvidence();
      if (!mountedRef.current) return;
      if (pushBeforeCreate && !sandboxPushRequired) {
        try {
          if (pipelineProof) {
            await codeReviewGitPushBranch(projectId, pushRemote, localBranch, false, pipelineProof.headSha);
          } else if (evidenceHead) {
            const pushed = await codeReviewGitPushBranch(projectId, pushRemote, localBranch, false, evidenceHead);
            if (pushed.headSha !== evidenceHead) throw new Error(t("modelEvidence.unverified"));
          } else {
            await codeReviewGitPushBranch(projectId, pushRemote, localBranch, true);
          }
          void invalidateGitHubRepoSync(queryClient, { host, owner, repo });
        } catch (pushErr) {
          const parsedPushErr = parseGitHubError(pushErr);
          if (mountedRef.current) {
            if (parsedPushErr.code === "sandbox_git_unavailable") {
              setSandboxPushRequired(true);
              setPushBeforeCreate(false);
            } else if (parsedPushErr.code === "git_branch_head_changed") {
              setError({ ...parsedPushErr, message: t("agentPipeline.publishStale") });
            } else {
              setError(parsedPushErr);
            }
          }
          return;
        }
      }

      if (pushBeforeCreate && !sandboxPushRequired) {
        await confirmPipelineProof();
        await confirmSchemaEvidence();
      }
      if (!mountedRef.current) return;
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
        const priorProof = task.externalRef?.linkedPrNumber === result.number
          ? task.externalRef.pipelineVerifiedHeadSha : null;
        const pipelineVerifiedHeadSha = result.headSha
          && (result.headSha === pipelineProof?.headSha || result.headSha === priorProof)
          ? result.headSha : null;
        const nextExternalRef: GitHubExternalRef | null = task.externalRef
          ? {
              ...task.externalRef,
              linkedPrNumber: result.number,
              linkedPrUrl: result.url,
              pipelineVerifiedHeadSha,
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
                pipelineVerifiedHeadSha,
              }
            : null;
        updatedTask = {
          ...task,
          externalRef: nextExternalRef,
        };
        try {
          // Preserve any attachments saved while GitHub was processing the PR.
          const latest = (await listAgentTasks(task.repoKey)).find(item => item.id === task.id);
          if (latest && evidenceTaskSession(latest) !== evidenceTaskSession(task)) throw new Error("Task changed");
          if (!latest && (task.attachedEvidence?.schemaComparison || task.attachedEvidence?.modelPreflightBinding)) {
            throw new Error("Task removed");
          }
          updatedTask = await saveAgentTask({ ...(latest ?? updatedTask), externalRef: nextExternalRef });
        } catch {
          updatedTask = null;
          if (mountedRef.current) {
            setTaskSaveWarning(t("codeReview.tasks.draftPrTaskSaveWarning", { number: result.number }));
          }
        }
      }

      if (mountedRef.current) {
        setPublishedResult(result);
        if (pipelineProof && result.headSha !== pipelineProof.headSha) {
          setTaskSaveWarning(t("agentPipeline.publishHeadChanged"));
        } else if (evidenceHead && result.headSha !== evidenceHead) {
          setTaskSaveWarning(t("modelEvidence.unverified"));
        }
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
              if (!bodyEdited) setEditedEvidence(selection);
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
        <DialogGrip windowKey="code-draft-pr" titleSelector=".code-task-modal-header" />
      </form>
    </ModalSurface>
  );
}
