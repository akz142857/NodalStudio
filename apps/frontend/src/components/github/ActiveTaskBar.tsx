import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import {

  useGitHubTaskStatusSync,
  useOptionalQueryClient,
} from "../../lib/github-sync";
import { checkResult } from "../../lib/github-sync/checks";
import { isGitHubDesktopAvailable } from "../../platform/github";
import { sanitizeExternalHttpUrl } from "../../platform/open-external-url";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { useActiveTask } from "./ActiveTaskContext";
import "./github.css";

export function ActiveTaskBar() {
  const { t } = useI18n();
  const {
    activeTask,
    dismissActiveTask,
    openTaskBrief,
    openCodeChanges,
    openDraftPr,
    openReviewSummary,
    cleanWorktree,
    canCleanWorktree,
    openExternalUrl,
  } = useActiveTask();

  const ref = activeTask?.externalRef;
  const optionalQueryClient = useOptionalQueryClient();
  const {
    data: liveStatus,
    error: statusError,
    isFetching: statusFetching,
    refreshNow: refreshStatusNow,
  } = useGitHubTaskStatusSync({
    host: ref?.host,
    owner: ref?.owner,
    repo: ref?.repo,
    kind: ref?.kind,
    number: ref?.number,
    enabled: Boolean(ref && isGitHubDesktopAvailable() && optionalQueryClient),
    visible: true,
    pollChecks: ref?.kind === "pr",
  });

  if (!activeTask || !ref) {
    return null;
  }

  const isReviewMode = activeTask.interactionMode === "review";
  const taskNumber = `#${ref.number}`;
  const titlePrefix = `${taskNumber} `;
  const taskTitle = activeTask.title.startsWith(titlePrefix)
    ? activeTask.title.slice(titlePrefix.length).trimStart()
    : activeTask.title;
  const hasModelEvidence = Boolean(activeTask.attachedEvidence?.modelMigrationMarkdown || activeTask.attachedEvidence?.modelPreflightMarkdown);
  const showDraftPr = ref.kind === "issue" && !ref.linkedPrNumber;
  const showReviewSummary = ref.kind === "pr";
  const showCleanWorktree = Boolean(canCleanWorktree && activeTask.deviceWorktreePath);
  const liveRemoteState =
    liveStatus?.state === "merged" || liveStatus?.state === "closed"
      ? liveStatus.state
      : null;
  const result = ref.kind === "pr" && liveStatus?.headSha && !statusError
    ? checkResult(liveStatus, ref.number, liveStatus.headSha) : null;
  const liveCiTone = result === "passed" ? "success" : result === "failed" ? "failure" : result;
  const liveCiLabel = liveCiTone === "success" ? t("activeTask.ciPassing")
    : liveCiTone === "failure" ? t("activeTask.ciFailing")
    : liveCiTone === "pending" ? t("activeTask.ciPending")
    : liveCiTone ? t(`codeDelivery.ci.${liveCiTone}`) : null;

  return (
    <div
      className="active-task-bar ds-surface"
      role="region"
      aria-label={t("activeTask.label")}
    >
      <div className="active-task-bar-identity">
        <div className="active-task-bar-heading">
          <span className="active-task-bar-icon" data-kind={ref.kind} aria-hidden="true">
            <ActionIcon name={ref.kind === "pr" ? "pullRequest" : "issueOpen"} />
          </span>
          <span className="active-task-bar-number">{taskNumber}</span>
          <span className="active-task-bar-title" title={taskTitle}>{taskTitle}</span>
        </div>
        <span
          className="active-task-bar-pill"
          data-mode={isReviewMode ? "review" : "develop"}
        >
          {t(isReviewMode ? "activeTask.reviewMode" : "activeTask.developMode")}
        </span>
        {liveRemoteState && (
          <span
            className="active-task-bar-status-pill"
            data-tone={liveRemoteState === "merged" ? "logical" : "danger"}
          >
            {t(
              liveRemoteState === "merged"
                ? "codeReview.tasks.mergedBadge"
                : "codeReview.tasks.closedBadge",
            )}
          </span>
        )}
        {liveCiTone && liveCiLabel && (
          <button
            type="button"
            className="active-task-bar-ci-pill"
            data-tone={liveCiTone}
            data-syncing={statusFetching || undefined}
            title={t("activeTask.refreshLiveStatus")}
            aria-label={`${liveCiLabel} · ${t("activeTask.refreshLiveStatus")}`}
            onClick={() => {
              void refreshStatusNow();
            }}
          >
            <span className="active-task-bar-ci-dot" data-tone={liveCiTone} aria-hidden="true" />
            <span>{liveCiLabel}</span>
          </button>
        )}
        {hasModelEvidence && (
          <span
            className="active-task-bar-badge"
            title={activeTask.attachedEvidence?.modelSummaryLabel ?? undefined}
          >
            <ActionIcon name="taskCheck" />
            <span>{t("activeTask.modelEvidenceAttached")}</span>
          </span>
        )}
      </div>

      <div className="active-task-bar-actions">
        <Button
          size="small"
          variant="ghost"
          onClick={() => openTaskBrief(activeTask)}
        >
          {t("activeTask.openBrief")}
        </Button>
        <Button
          size="small"
          variant="ghost"
          onClick={() => openCodeChanges()}
        >
          {t("activeTask.openChanges")}
        </Button>
        {showDraftPr && (
          <Button
            size="small"
            variant="ghost"
            onClick={() => openDraftPr(activeTask)}
          >
            {t("activeTask.publishPr")}
          </Button>
        )}
        {showReviewSummary && (
          <Button
            size="small"
            variant="ghost"
            onClick={() => openReviewSummary(activeTask)}
          >
            {t("activeTask.reviewSummary")}
          </Button>
        )}
        {showCleanWorktree && (
          <IconButton
            className="active-task-bar-tool"
            icon="trash"
            label={t("codeReview.tasks.cleanWorktree")}
            floatingTooltip={t("codeReview.tasks.cleanWorktree")}
            onClick={() => cleanWorktree(activeTask)}
          />
        )}
        {(() => {
          const safeRefUrl = sanitizeExternalHttpUrl(ref.url);
          if (!safeRefUrl) return null;
          return (
            <a
              className="active-task-bar-ext-link"
              href={safeRefUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={t("codeReview.tasks.openOnGitHub")}
              aria-label={t("codeReview.tasks.openOnGitHub")}
              onClick={(event) => {
                event.preventDefault();
                openExternalUrl(safeRefUrl);
              }}
            >
              <ActionIcon name="externalLink" />
            </a>
          );
        })()}
        <IconButton
          className="active-task-bar-tool"
          icon="close"
          label={t("activeTask.dismiss")}
          floatingTooltip={t("activeTask.dismiss")}
          onClick={dismissActiveTask}
        />
      </div>
    </div>
  );
}
