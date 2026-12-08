import { useEffect, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { CodeBranchChanges, CodeReviewGit, CodeReviewWorktree } from "../../platform/code-review";
import { ActionIcon } from "../ActionIcon";
import { isKeyboardComposing } from "../keyboard-composition";
import { isCodeContextMenuKey, useCodeContextMenu } from "./use-code-context-menu";

export type CodeChangesView = "local" | "branch";

function worktreeRevision(worktree: CodeReviewWorktree, detachedLabel: string) {
  return worktree.branch ?? [detachedLabel, worktree.head?.slice(0, 8)].filter(Boolean).join(" · ");
}

export function CodeWorktreeSwitcher({ worktrees, busy, ahead = 0, behind = 0, localBranches, onSwitch, onSwitchBranch, onRevealInFinder }: {
  worktrees: CodeReviewWorktree[];
  busy: boolean;
  ahead?: number;
  behind?: number;
  localBranches?: readonly string[];
  onSwitch: (path: string) => void;
  onSwitchBranch?: (branch: string, create?: boolean) => void;
  onRevealInFinder?: (path: string) => void;
}) {
  const { t, formatNumber } = useI18n();
  const menu = useRef<HTMLDetailsElement>(null);
  const [newBranchName, setNewBranchName] = useState("");
  const contextMenu = useCodeContextMenu();
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (menu.current?.open && event.target instanceof Node && !menu.current.contains(event.target)) menu.current.open = false;
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, []);
  const current = worktrees.find((worktree) => worktree.current);
  if (!current) return null;
  const detached = t("codeReview.gitReview.detached");
  const revision = (worktree: CodeReviewWorktree) => worktreeRevision(worktree, detached);
  const closeMenu = () => {
    if (menu.current) {
      menu.current.open = false;
      menu.current.querySelector("summary")?.focus();
    }
  };
  const handleCreateBranch = () => {
    const trimmed = newBranchName.trim();
    if (!trimmed || !onSwitchBranch || busy) return;
    setNewBranchName("");
    closeMenu();
    onSwitchBranch(trimmed, true);
  };
  return <><details ref={menu} className="code-worktree-switcher" onKeyDown={(event) => {
    if (event.key !== "Escape" || !event.currentTarget.open) return;
    event.stopPropagation();
    closeMenu();
  }}>
    <summary title={current.path} aria-label={t("codeReview.worktrees.current", { name: current.name, branch: revision(current) })}
      onContextMenu={onRevealInFinder ? (event) => contextMenu.showFinder(event, current.name, () => onRevealInFinder(current.path)) : undefined}
      onKeyDown={onRevealInFinder ? (event) => {
        if (isCodeContextMenuKey(event)) contextMenu.showFinder(event, current.name, () => onRevealInFinder(current.path));
      } : undefined}
      aria-busy={busy || undefined}>
      <ActionIcon name="folder" />
      <span className="code-worktree-label">
        <strong>{current.name}</strong>
        <span className="code-worktree-branch-row">
          <span className="code-worktree-branch">{revision(current)}</span>
          {behind > 0 && (
            <span className="code-git-sync-pill" data-direction="behind">
              {t("codeReview.gitSync.behindBadge", { count: formatNumber(behind) })}
            </span>
          )}
          {ahead > 0 && (
            <span className="code-git-sync-pill" data-direction="ahead">
              {t("codeReview.gitSync.aheadBadge", { count: formatNumber(ahead) })}
            </span>
          )}
        </span>
      </span>
      <ActionIcon name="chevronDown" />
    </summary>
    <div className="code-worktree-menu ds-menu-surface" role="group" aria-label={t("codeReview.worktrees.title")}>
      <span className="code-worktree-menu-title">{t("codeReview.worktrees.title")}</span>
      {worktrees.map((worktree) => <button key={worktree.path} type="button" aria-current={worktree.current || undefined}
        aria-haspopup={onRevealInFinder ? "menu" : undefined} aria-keyshortcuts={onRevealInFinder ? "Shift+F10" : undefined}
        onContextMenu={onRevealInFinder ? (event) => contextMenu.showFinder(event, worktree.name, () => onRevealInFinder(worktree.path)) : undefined}
        onKeyDown={onRevealInFinder ? (event) => {
          if (isCodeContextMenuKey(event)) contextMenu.showFinder(event, worktree.name, () => onRevealInFinder(worktree.path));
        } : undefined}
        disabled={busy} onClick={() => {
          closeMenu();
          if (!worktree.current) onSwitch(worktree.path);
        }}>
        {worktree.current ? <ActionIcon name="check" /> : <span />}
        <span className="code-worktree-option">
          <span><strong>{worktree.name}</strong> {worktree.primary && <small>{t("codeReview.worktrees.primary")}</small>}</span>
          <span>
            {revision(worktree)}
            {(worktree.behind ?? 0) > 0 ? ` · ${t("codeReview.gitSync.behindBadge", { count: formatNumber(worktree.behind ?? 0) })}` : ""}
            {(worktree.ahead ?? 0) > 0 ? ` · ${t("codeReview.gitSync.aheadBadge", { count: formatNumber(worktree.ahead ?? 0) })}` : ""}
          </span>
          <span>{worktree.path}</span>
        </span>
      </button>)}
      {onSwitchBranch && localBranches && localBranches.length > 0 && (
        <div className="code-branch-menu-section">
          <span className="code-worktree-menu-title">{t("codeReview.gitSync.branchesTitle")}</span>
          {localBranches.slice(0, 16).map((branchName) => {
            const isCurrent = branchName === current.branch;
            return (
              <button
                key={branchName}
                type="button"
                className="code-branch-menu-item"
                aria-current={isCurrent || undefined}
                disabled={busy}
                onClick={() => {
                  closeMenu();
                  if (!isCurrent) onSwitchBranch(branchName, false);
                }}
              >
                {isCurrent ? <ActionIcon name="check" /> : <ActionIcon name="git" />}
                <span>{branchName}</span>
              </button>
            );
          })}
          <div className="code-branch-create-row">
            <input
              type="text"
              className="code-branch-create-input"
              value={newBranchName}
              placeholder={t("codeReview.gitSync.newBranchPlaceholder")}
              aria-label={t("codeReview.gitSync.newBranchPlaceholder")}
              onChange={(event) => setNewBranchName(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (isKeyboardComposing(event.nativeEvent, event.currentTarget)) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  handleCreateBranch();
                }
              }}
            />
            <Button
              size="small"
              variant="secondary"
              disabled={busy || !newBranchName.trim()}
              onClick={handleCreateBranch}
            >
              {t("codeReview.gitSync.createBranch")}
            </Button>
          </div>
        </div>
      )}
    </div>
  </details>{contextMenu.surface}</>;
}

export function CodeGitSyncBar({
  git,
  busy,
  syncAction,
  divergedNotice,
  onPull,
  onPush,
  onOpenTerminal,
}: {
  git: CodeReviewGit;
  busy: boolean;
  syncAction: "fetch" | "pull" | "push" | null;
  divergedNotice: string | null;
  onPull?: (strategy: "ff_only" | "rebase") => void;
  onPush?: () => void;
  onOpenTerminal?: () => void;
}) {
  const { t, formatNumber } = useI18n();
  const ahead = git.ahead ?? 0;
  const behind = git.behind ?? 0;
  const canRemote = Boolean(git.canSyncRemote && git.branch);
  const canPublish = Boolean(canRemote && !git.upstream && git.head);
  if (!divergedNotice && (!canRemote || (ahead === 0 && behind === 0 && !canPublish))) return null;

  return (
    <div className="code-git-sync-bar" role="region" aria-label={t("codeReview.gitSync.fetch")}>
      {canRemote && (behind > 0 || ahead > 0 || canPublish) && (
        <div className="code-git-sync-actions">
          {behind > 0 && onPull && (
            <Button
              size="small"
              variant="primary"
              disabled={busy}
              onClick={() => onPull(ahead > 0 ? "rebase" : "ff_only")}
            >
              <ActionIcon name="gitPull" />
              <span>
                {syncAction === "pull"
                  ? t("codeReview.gitSync.pulling")
                  : ahead > 0
                    ? t("codeReview.gitSync.pullRebase")
                    : t("codeReview.gitSync.pullCount", { count: formatNumber(behind) })}
              </span>
            </Button>
          )}
          {(ahead > 0 || canPublish) && onPush && (
            <Button
              size="small"
              variant={behind > 0 ? "secondary" : "primary"}
              disabled={busy}
              onClick={onPush}
            >
              <ActionIcon name="gitPush" />
              <span>
                {syncAction === "push"
                  ? t("codeReview.gitSync.pushing")
                  : ahead > 0
                    ? t("codeReview.gitSync.pushCount", { count: formatNumber(ahead) })
                    : t("codeReview.gitSync.push")}
              </span>
            </Button>
          )}
        </div>
      )}
      {divergedNotice && (
        <div className="code-git-sync-notice" role="status">
          <p>{divergedNotice}</p>
          <div className="code-git-sync-notice-actions">
            {onPull && canRemote && (
              <Button size="small" variant="secondary" disabled={busy} onClick={() => onPull("rebase")}>
                {t("codeReview.gitSync.pullRebase")}
              </Button>
            )}
            {onOpenTerminal && (
              <Button size="small" variant="ghost" onClick={onOpenTerminal}>
                {t("codeReview.gitSync.openTerminal")}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function CodeGitCommitBox({
  stagedCount,
  totalCount,
  busy,
  onCommit,
}: {
  stagedCount: number;
  totalCount: number;
  busy: boolean;
  onCommit: (message: string, stageAll: boolean) => Promise<boolean>;
}) {
  const { t, formatNumber } = useI18n();
  const [message, setMessage] = useState("");
  if (totalCount <= 0) return null;

  const stageAll = stagedCount === 0;
  const count = stageAll ? totalCount : stagedCount;
  const submit = async () => {
    const trimmed = message.trim();
    if (!trimmed || busy) return;
    const ok = await onCommit(trimmed, stageAll);
    if (ok) setMessage("");
  };

  return (
    <div className="code-git-commit-box">
      <textarea
        rows={2}
        className="code-git-commit-input"
        value={message}
        placeholder={t("codeReview.gitSync.commitPlaceholder")}
        aria-label={t("codeReview.gitSync.commitPlaceholder")}
        onChange={(event) => setMessage(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (isKeyboardComposing(event.nativeEvent, event.currentTarget)) return;
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <Button
        size="small"
        variant="primary"
        className="code-git-commit-submit"
        disabled={busy || !message.trim()}
        onClick={() => { void submit(); }}
      >
        {stageAll
          ? t("codeReview.gitSync.commitAll", { count: formatNumber(count) })
          : t("codeReview.gitSync.commitStaged", { count: formatNumber(count) })}
      </Button>
    </div>
  );
}

function CodeWorktreesSection({ worktrees, busy, onSwitch, onRevealInFinder }: {
  worktrees: CodeReviewWorktree[];
  busy: boolean;
  onSwitch: (path: string) => void;
  onRevealInFinder?: (path: string) => void;
}) {
  const { t, formatNumber } = useI18n();
  const contextMenu = useCodeContextMenu();
  const detached = t("codeReview.gitReview.detached");
  return <><details className="code-worktrees-section" open>
    <summary className="code-worktrees-summary" aria-label={`${t("codeReview.worktrees.title")} · ${formatNumber(worktrees.length)}`}>
      <ActionIcon name="chevronDown" />
      <span>{t("codeReview.worktrees.title")}</span>
      <span className="code-worktrees-count">{formatNumber(worktrees.length)}</span>
    </summary>
    <div className="code-worktrees-list" role="region" aria-label={t("codeReview.worktrees.title")} aria-busy={busy || undefined}>
      {worktrees.map((worktree) => {
        const revision = worktreeRevision(worktree, detached);
        return <button key={worktree.path} type="button" className="code-worktrees-item"
          aria-current={worktree.current ? "true" : undefined}
          title={worktree.path}
          aria-haspopup={onRevealInFinder ? "menu" : undefined}
          aria-keyshortcuts={onRevealInFinder ? "Shift+F10" : undefined}
          onContextMenu={onRevealInFinder ? (event) => contextMenu.showFinder(event, worktree.name, () => onRevealInFinder(worktree.path)) : undefined}
          onKeyDown={onRevealInFinder ? (event) => {
            if (isCodeContextMenuKey(event)) contextMenu.showFinder(event, worktree.name, () => onRevealInFinder(worktree.path));
          } : undefined}
          disabled={busy}
          onClick={() => { if (!worktree.current) onSwitch(worktree.path); }}>
          <span className="code-worktrees-item-head">
            <ActionIcon name="folder" />
            <strong>{worktree.name}</strong>
            {worktree.primary && <span className="code-worktrees-badge">{t("codeReview.worktrees.primary")}</span>}
            {worktree.current && <ActionIcon name="check" className="code-worktrees-check" />}
          </span>
          <span className="code-worktrees-item-branch">
            <ActionIcon name="git" />
            <span>{revision}</span>
          </span>
        </button>;
      })}
    </div>
  </details>{contextMenu.surface}</>;
}

export function CodeChangesNavigation({ view, branch, localCount, localLimited, head, behindMain = 0, previous, onView, worktrees, worktreeBusy = false, onSwitchWorktree, onRevealWorktreeInFinder }: {
  view: CodeChangesView;
  branch?: CodeBranchChanges | null;
  localCount: number;
  localLimited: boolean;
  head?: string | null;
  behindMain?: number;
  previous: boolean;
  onView: (view: CodeChangesView) => void;
  worktrees?: CodeReviewWorktree[];
  worktreeBusy?: boolean;
  onSwitchWorktree?: (path: string) => void;
  onRevealWorktreeInFinder?: (path: string) => void;
}) {
  const { t, formatNumber } = useI18n();
  const branchLabel = branch ? t("codeReview.worktrees.against", { ref: branch.target }) : t("codeReview.worktrees.noMainBranch");
  const localTitle = head ? t("codeReview.compareBase", { commit: head.slice(0, 10) }) : t("codeReview.gitReview.emptyBase");
  const branchTitle = branch ? t("codeReview.worktrees.branchRange", { base: branch.base.slice(0, 10), head: branch.head.slice(0, 10) }) : undefined;
  const formatCount = (count: number, limited: boolean) => formatNumber(count) + (limited ? "+" : "");
  const showWorktrees = Boolean(onSwitchWorktree && worktrees && (worktrees.length > 1 || worktrees.some((worktree) => !worktree.primary)));
  return <>
    <nav className="code-changes-sources" aria-label={t("codeReview.worktrees.views")}>
      <button type="button" aria-pressed={view === "local" && !previous} title={localTitle} onClick={() => onView("local")}>
        <ActionIcon name="documents" /><span>{t("codeReview.worktrees.local")}</span>
        <span>{formatCount(localCount, localLimited)}</span>
      </button>
      <button type="button" disabled={!branch} aria-pressed={view === "branch"} title={branchTitle} onClick={() => onView("branch")}>
        <ActionIcon name="git" /><span>{branchLabel}</span>
        <span className="code-changes-source-counts">
          {behindMain > 0 && (
            <span className="code-git-sync-pill" data-direction="behind">
              {t("codeReview.gitSync.behindMainHint", { count: formatNumber(behindMain) })}
            </span>
          )}
          <span>{branch ? formatCount(branch.files.length, branch.limited) : "–"}</span>
        </span>
      </button>
    </nav>
    {showWorktrees && worktrees && onSwitchWorktree && <CodeWorktreesSection worktrees={worktrees} busy={worktreeBusy}
      onSwitch={onSwitchWorktree} onRevealInFinder={onRevealWorktreeInFinder} />}
  </>;
}
