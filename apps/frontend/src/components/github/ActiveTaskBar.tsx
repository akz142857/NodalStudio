import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import {
  normalizeGitHubCheckTone,
  useGitHubTaskStatusSync,
  useOptionalQueryClient,
} from "../../lib/github-sync";
import { isGitHubDesktopAvailable } from "../../platform/github";
import { sanitizeExternalHttpUrl } from "../../platform/open-external-url";
import { ActionIcon } from "../ActionIcon";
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
  });

  if (!activeTask || !ref) {
    return null;
  }

  const isReviewMode = activeTask.interactionMode === "review";
  const hasModelEvidence = Boolean(activeTask.attachedEvidence?.modelMigrationMarkdown);
  const showDraftPr = ref.kind === "issue" && !ref.linkedPrNumber;
  const showReviewSummary = ref.kind === "pr";
  const showCleanWorktree = Boolean(canCleanWorktree && activeTask.deviceWorktreePath);
  const liveRemoteState =
    liveStatus?.state === "merged" || liveStatus?.state === "closed"
      ? liveStatus.state
      : null;
  const liveCiTone =
    ref.kind === "pr" ? normalizeGitHubCheckTone(liveStatus?.checkState ?? null) : null;
  const liveCiLabel =
    liveCiTone === "success"
      ? t("activeTask.ciPassing")
      : liveCiTone === "failure"
        ? t("activeTask.ciFailing")
        : liveCiTone === "pending"
          ? t("activeTask.ciPending")
          : null;

  return (
    <div
      className="active-task-bar ds-surface"
      role="region"
      aria-label={t("activeTask.label")}
    >
      <div className="active-task-bar-identity">
        <span className="active-task-bar-icon" data-kind={ref.kind} aria-hidden="true">
          <ActionIcon name={ref.kind === "pr" ? "pullRequest" : "issueOpen"} />
        </span>
        <span className="active-task-bar-number">{`#${ref.number}`}</span>
        <span className="active-task-bar-title" title={activeTask.title}>
          {activeTask.title}
        </span>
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
        {liveCiTone && liveCiTone !== "unknown" && liveCiLabel && (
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
          <Button
            size="small"
            variant="ghost"
            onClick={() => cleanWorktree(activeTask)}
          >
            {t("codeReview.tasks.cleanWorktree")}
          </Button>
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
        <Button
          size="small"
          variant="ghost"
          className="active-task-bar-dismiss"
          aria-label={t("activeTask.dismiss")}
          title={t("activeTask.dismiss")}
          onClick={dismissActiveTask}
        >
          <ActionIcon name="close" />
        </Button>
      </div>
    </div>
  );
}
