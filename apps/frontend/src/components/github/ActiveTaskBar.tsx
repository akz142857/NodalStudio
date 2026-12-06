import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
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
  if (!activeTask || !ref) {
    return null;
  }

  const isReviewMode = activeTask.interactionMode === "review";
  const hasModelEvidence = Boolean(activeTask.attachedEvidence?.modelMigrationMarkdown);
  const showDraftPr = ref.kind === "issue" && !ref.linkedPrNumber;
  const showReviewSummary = ref.kind === "pr";
  const showCleanWorktree = Boolean(canCleanWorktree && activeTask.deviceWorktreePath);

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
