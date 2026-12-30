import { DialogGrip } from "../../../design-system/DialogGrip";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import {
  parseGitHubError,
  type GitHubManagedWorktreeRecord,
  type GitHubTaskDetail,
} from "../../../platform/github";
import { ActionIcon } from "../../ActionIcon";
import {
  buildTaskBriefPrompt,
  commentSelectionKey,
  isTrustedCommenter,
  suggestTaskBranchName,
} from "../../github/github-evidence";
import type { AgentTaskRecord } from "../agents/agent-types";
import "./code-tasks.css";

export interface CodeAgentDispatchModalProps {
  detail: GitHubTaskDetail;
  mode: "develop" | "review";
  selectedCommentKeys: readonly string[];
  existingLocalTask?: AgentTaskRecord | null;
  managedWorktree?: GitHubManagedWorktreeRecord | null;
  branchPattern?: string | null;
  defaultBaseBranch?: string;
  onPreparePrWorktree: (
    detail: GitHubTaskDetail,
  ) => Promise<{ worktreePath: string | null; task: AgentTaskRecord | null }>;
  onPrepareIssueWorktree: (input: {
    detail: GitHubTaskDetail;
    baseRef: string;
    branchName: string;
  }) => Promise<{ worktreePath: string; task: AgentTaskRecord }>;
  onDispatch: (payload: {
    prompt: string;
    mode: "develop" | "review";
    detail: GitHubTaskDetail;
    task: AgentTaskRecord | null;
    worktreePath: string | null;
    autoStart: boolean;
  }) => void;
  onDismiss: () => void;
}

export function CodeAgentDispatchModal({
  detail,
  mode,
  selectedCommentKeys,
  existingLocalTask = null,
  managedWorktree = null,
  branchPattern = null,
  defaultBaseBranch = "main",
  onPreparePrWorktree,
  onPrepareIssueWorktree,
  onDispatch,
  onDismiss,
}: CodeAgentDispatchModalProps) {
  const { t } = useI18n();
  const isPr = detail.item.kind === "pr";
  const existingWorktreePath =
    existingLocalTask?.deviceWorktreePath ?? managedWorktree?.worktreePath ?? null;
  const binding = JSON.stringify([existingLocalTask?.id, existingLocalTask?.revision, existingWorktreePath]);
  const [openedBinding] = useState(binding);
  const bindingChanged = openedBinding !== binding;

  const [prepareWorktree, setPrepareWorktree] = useState(!existingWorktreePath);
  const [baseRef, setBaseRef] = useState(defaultBaseBranch || "main");
  const [branchName, setBranchName] = useState(() =>
    suggestTaskBranchName(detail.item, branchPattern),
  );
  const [busyMode, setBusyMode] = useState<"start" | "fill" | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sessionLabel = useMemo(() => {
    const raw = `#${detail.item.number} ${detail.item.title.trim()}`;
    return raw.length > 42 ? `${raw.slice(0, 41)}…` : raw;
  }, [detail.item.number, detail.item.title]);

  const commentCounts = useMemo(() => {
    const selectedSet = new Set(selectedCommentKeys);
    let included = 0;
    let excludedExternal = 0;
    let includesHiddenHtml = detail.hasHiddenHtmlComments || detail.item.title.includes("<!--");
    for (const comment of detail.comments) {
      const key = commentSelectionKey(comment);
      if (selectedSet.has(key)) {
        included += 1;
        includesHiddenHtml ||= comment.hasHiddenHtmlComments;
      } else if (!isTrustedCommenter(comment.authorAssociation)) {
        excludedExternal += 1;
      }
    }
    return { included, excludedExternal, includesHiddenHtml };
  }, [detail.comments, detail.hasHiddenHtmlComments, detail.item.title, selectedCommentKeys]);

  const modalTitle = isPr
    ? t("codeReview.tasks.dispatchModalTitlePr", { number: detail.item.number })
    : t("codeReview.tasks.dispatchModalTitleIssue", { number: detail.item.number });

  const canSubmit =
    busyMode === null && !bindingChanged &&
    (Boolean(existingWorktreePath) ||
      !prepareWorktree ||
      isPr ||
      (Boolean(baseRef.trim()) && Boolean(branchName.trim())));

  const runDispatch = async (autoStart: boolean) => {
    if (submittingRef.current || !canSubmit) return;
    submittingRef.current = true;
    setBusyMode(autoStart ? "start" : "fill");
    setErrorMessage(null);
    try {
      let resolvedTask: AgentTaskRecord | null = existingLocalTask;
      let resolvedWorktreePath: string | null = existingWorktreePath;

      if (isPr && (resolvedWorktreePath || prepareWorktree)) {
        const prepared = await onPreparePrWorktree(detail);
        resolvedWorktreePath = prepared.worktreePath;
        resolvedTask = prepared.task ?? resolvedTask;
      } else if (!resolvedWorktreePath && prepareWorktree) {
        const prepared = await onPrepareIssueWorktree({
          detail,
          baseRef: baseRef.trim(),
          branchName: branchName.trim(),
        });
        resolvedWorktreePath = prepared.worktreePath;
        resolvedTask = prepared.task;
      }

      const prompt = buildTaskBriefPrompt({
        detail,
        selectedCommentKeys,
        mode,
        attachedEvidence: resolvedTask?.attachedEvidence ?? null,
      });

      if (mountedRef.current) {
        onDispatch({
          prompt,
          mode,
          detail,
          task: resolvedTask,
          worktreePath: resolvedWorktreePath,
          autoStart,
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        const parsed = parseGitHubError(err);
        setErrorMessage(parsed.message || t("settings.github.unexpectedError"));
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setBusyMode(null);
      }
    }
  };

  return (
    <ModalSurface
      label={modalTitle}
      onDismiss={() => {
        if (busyMode === null) onDismiss();
      }}
    >
      <form
        className="code-task-modal ds-surface"
        onKeyDown={(event) => {
          if (
            (event.metaKey || event.ctrlKey) &&
            event.key === "Enter" &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            void runDispatch(true);
          }
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void runDispatch(true);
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
            disabled={busyMode !== null}
            onClick={onDismiss}
          >
            <ActionIcon name="close" />
          </button>
        </div>

        <div className="code-task-dispatch-summary">
          <div className="code-task-dispatch-title">{detail.item.title}</div>
          <div className="code-task-dispatch-pills">
            <span className="code-tasks-pill" data-tone={mode === "review" ? "logical" : "accent"}>
              {t(mode === "review" ? "activeTask.reviewMode" : "activeTask.developMode")}
            </span>
            {mode === "review" && (
              <span className="code-tasks-pill" data-tone="positive">
                {t("codeReview.tasks.dispatchReadOnlyBadge")}
              </span>
            )}
          </div>
          <p className="code-task-modal-hint">
            {t("codeReview.tasks.dispatchSessionHint", { label: sessionLabel })}
          </p>
          {detail.comments.length > 0 && (
            <p className="code-task-modal-hint">
              {t("codeReview.tasks.dispatchCommentSummary", {
                included: commentCounts.included,
                excluded: commentCounts.excludedExternal,
              })}
            </p>
          )}
        </div>

        {existingWorktreePath ? (
          <div className="code-tasks-banner" data-tone="accent" role="status">
            <ActionIcon name="git" />
            <div className="code-tasks-banner-body">
              <span>
                {t("codeReview.tasks.dispatchReuseWorktree", { path: existingWorktreePath })}
              </span>
            </div>
          </div>
        ) : (
          <>
            <label className="code-task-modal-checkbox">
              <input
                type="checkbox"
                checked={prepareWorktree}
                disabled={busyMode !== null}
                onChange={(event) => setPrepareWorktree(event.target.checked)}
              />
              <span>
                {isPr
                  ? t("codeReview.tasks.dispatchAutoPrWorktree")
                  : t("codeReview.tasks.dispatchAutoIssueWorktree")}
              </span>
            </label>

            {!isPr && prepareWorktree && (
              <div className="code-task-modal-row">
                <label className="code-task-modal-field">
                  <span>{t("codeReview.tasks.baseBranchLabel")}</span>
                  <input
                    type="text"
                    value={baseRef}
                    disabled={busyMode !== null}
                    onChange={(event) => setBaseRef(event.target.value)}
                    required
                  />
                </label>
                <label className="code-task-modal-field">
                  <span>{t("codeReview.tasks.branchNameLabel")}</span>
                  <input
                    type="text"
                    value={branchName}
                    disabled={busyMode !== null}
                    onChange={(event) => setBranchName(event.target.value)}
                    required
                  />
                </label>
              </div>
            )}
          </>
        )}

        {commentCounts.includesHiddenHtml && (
          <div className="code-tasks-banner" data-tone="warning" role="status">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>{t("codeReview.tasks.hiddenHtmlWarning")}</span>
            </div>
          </div>
        )}

        {(errorMessage || (bindingChanged && !busyMode)) && (
          <div className="code-tasks-banner" data-tone="danger" role="alert">
            <ActionIcon name="warning" />
            <div className="code-tasks-banner-body">
              <span>{errorMessage || t("codeParallel.stale")}</span>
            </div>
          </div>
        )}

        <div className="code-task-modal-actions">
          <Button size="small" disabled={busyMode !== null} onClick={onDismiss}>
            {t("codeReview.cancel")}
          </Button>
          <Button
            size="small"
            busy={busyMode === "fill"}
            disabled={!canSubmit}
            onClick={() => {
              void runDispatch(false);
            }}
          >
            {t("codeReview.tasks.dispatchFillOnly")}
          </Button>
          <Button
            variant="primary"
            size="small"
            type="submit"
            busy={busyMode === "start"}
            disabled={!canSubmit}
          >
            <ActionIcon name="ai" />
            <span>
              {busyMode === "start"
                ? t("codeReview.tasks.dispatchPreparing")
                : t("codeReview.tasks.dispatchStartNow")}
            </span>
          </Button>
        </div>
        <DialogGrip windowKey="code-dispatch" titleSelector=".code-task-modal-header" />
      </form>
    </ModalSurface>
  );
}
