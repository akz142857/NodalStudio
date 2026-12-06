import { useState } from "react";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import {
  codeReviewCreateManagedWorktree,
  githubAssignIssue,
  githubRecordManagedWorktree,
  parseGitHubError,
  type GitHubTaskDetail,
} from "../../../platform/github";
import { ActionIcon } from "../../ActionIcon";
import { suggestTaskBranchName } from "../../github/github-evidence";
import { githubExternalKey } from "../../github/github-url";
import { generateAgentRecordId, saveAgentTask } from "../agents/agent-storage";
import type { AgentTaskRecord, GitHubExternalRef } from "../agents/agent-types";
import "./code-tasks.css";

export interface CodeStartWorkModalProps {
  projectId: string;
  repoKey: string;
  detail: GitHubTaskDetail;
  accountId?: string | null;
  viewerLogin?: string | null;
  branchPattern?: string | null;
  defaultBaseBranch?: string;
  existingLocalTask?: AgentTaskRecord | null;
  onStarted: (task: AgentTaskRecord, worktreePath: string) => void;
  onDismiss: () => void;
}

function deriveWorktreeName(issueNumber: number, branchName: string): string {
  const sanitized = branchName
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return sanitized ? `task-${issueNumber}-${sanitized}` : `task-${issueNumber}`;
}

export function CodeStartWorkModal({
  projectId,
  repoKey,
  detail,
  accountId = null,
  viewerLogin = null,
  branchPattern = null,
  defaultBaseBranch,
  existingLocalTask = null,
  onStarted,
  onDismiss,
}: CodeStartWorkModalProps) {
  const { t } = useI18n();
  const { item, linkedPrs } = detail;

  const [baseRef, setBaseRef] = useState(defaultBaseBranch ?? item.baseRef ?? "main");
  const [branchName, setBranchName] = useState(() => suggestTaskBranchName(item, branchPattern));
  const [assignToMe, setAssignToMe] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const title = t("codeReview.tasks.startModalTitle", { number: item.number });
  const openLinkedPrs = linkedPrs.filter((pr) => pr.state === "open");
  const displayLinkedPrs = openLinkedPrs.length > 0 ? openLinkedPrs : linkedPrs;
  const hasCollision = item.assignees.length > 0 || linkedPrs.length > 0;

  const canAssignToMe = Boolean(
    item.kind === "issue" &&
      viewerLogin?.trim() &&
      !item.assignees.some((assignee) => assignee.toLowerCase() === viewerLogin.trim().toLowerCase()),
  );

  const trimmedBase = baseRef.trim();
  const trimmedBranch = branchName.trim();

  const handleSubmit = async () => {
    if (!trimmedBase || !trimmedBranch || submitting) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const worktreeName = deriveWorktreeName(item.number, trimmedBranch);
      const wt = await codeReviewCreateManagedWorktree(projectId, {
        branchName: trimmedBranch,
        baseRef: trimmedBase,
        detached: false,
        worktreeName,
      });

      const now = new Date().toISOString();
      const externalKey = githubExternalKey(item.host, item.owner, item.repo, item.kind, item.number);
      await githubRecordManagedWorktree({
        repoKey,
        externalKey,
        worktreePath: wt.path,
        branch: wt.branch ?? trimmedBranch,
        purpose: "develop",
        headSha: wt.head ?? item.headSha,
        updatedAt: now,
      });

      if (canAssignToMe && assignToMe && viewerLogin?.trim()) {
        try {
          await githubAssignIssue({
            host: item.host,
            owner: item.owner,
            repo: item.repo,
            number: item.number,
            assignees: [viewerLogin.trim()],
            accountId,
          });
        } catch {
          // Do not block local worktree creation if GitHub assign fails due to scope limits.
        }
      }

      const externalRef: GitHubExternalRef = {
        provider: "github",
        host: item.host,
        repoId: item.repoId,
        owner: item.owner,
        repo: item.repo,
        kind: item.kind,
        number: item.number,
        url: item.url,
        baseSha: item.baseSha,
        headSha: wt.head ?? item.headSha,
        linkedPrNumber: existingLocalTask?.externalRef?.linkedPrNumber ?? linkedPrs[0]?.number ?? null,
        linkedPrUrl: existingLocalTask?.externalRef?.linkedPrUrl ?? linkedPrs[0]?.url ?? null,
      };

      const task: AgentTaskRecord = existingLocalTask
        ? {
            ...existingLocalTask,
            deviceWorktreePath: wt.path,
            baseCommit: wt.head ?? existingLocalTask.baseCommit,
            externalRef,
            interactionMode: "develop",
            stage: existingLocalTask.stage === "done" ? "develop" : existingLocalTask.stage,
            revision: existingLocalTask.revision + 1,
            updatedAt: now,
          }
        : {
            id: generateAgentRecordId("task"),
            repoKey,
            title: `#${item.number} ${item.title}`,
            goal: detail.body.trim() || item.title,
            acceptanceCriteria: "",
            stage: "develop",
            revision: 1,
            deviceWorktreePath: wt.path,
            baseCommit: wt.head,
            targetCommit: null,
            isWorktreeSnapshot: false,
            diffFingerprint: null,
            contextPaths: [],
            externalRef,
            interactionMode: "develop",
            attachedEvidence: null,
            createdAt: now,
            updatedAt: now,
          };

      await saveAgentTask(task);
      onStarted(task, wt.path);
    } catch (err) {
      setErrorMessage(parseGitHubError(err).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalSurface
      label={title}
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
          <h2 className="code-task-modal-title">{title}</h2>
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

        {hasCollision && (
          <div className="code-tasks-banner" data-tone="warning" role="status">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <strong>{t("codeReview.tasks.collisionWarning")}</strong>
              {item.assignees.length > 0 && (
                <span>
                  {t("codeReview.tasks.existingAssignees", {
                    assignees: item.assignees.map((assignee) => `@${assignee}`).join(", "),
                  })}
                </span>
              )}
              {displayLinkedPrs.length > 0 && (
                <span>
                  {t("codeReview.tasks.existingLinkedPrs", {
                    prs: displayLinkedPrs.map((pr) => `#${pr.number} ${pr.title}`).join(", "),
                  })}
                </span>
              )}
            </div>
          </div>
        )}

        <label className="code-task-modal-field">
          <span>{t("codeReview.tasks.baseBranchLabel")}</span>
          <input
            type="text"
            value={baseRef}
            disabled={submitting}
            onChange={(event) => setBaseRef(event.target.value)}
          />
        </label>

        <label className="code-task-modal-field">
          <span>{t("codeReview.tasks.branchNameLabel")}</span>
          <input
            type="text"
            value={branchName}
            data-modal-focus
            disabled={submitting}
            onChange={(event) => setBranchName(event.target.value)}
          />
        </label>

        {canAssignToMe && (
          <label className="code-task-modal-checkbox">
            <input
              type="checkbox"
              checked={assignToMe}
              disabled={submitting}
              onChange={(event) => setAssignToMe(event.target.checked)}
            />
            <span>{t("codeReview.tasks.assignToMe")}</span>
          </label>
        )}

        {errorMessage && (
          <div className="code-tasks-banner" data-tone="danger" role="alert">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>{errorMessage}</span>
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
            disabled={!trimmedBase || !trimmedBranch}
          >
            {t("codeReview.tasks.createWorktreeConfirm")}
          </Button>
        </div>
      </form>
    </ModalSurface>
  );
}
