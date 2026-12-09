import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { CodeBranchChanges, CodeReviewGit, CodeReviewWorktree } from "../../platform/code-review";
import { ActionIcon } from "../ActionIcon";
import { isKeyboardComposing } from "../keyboard-composition";
import { CodePanelDivider } from "./CodePanelDivider";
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
          <span title={worktree.name}><strong>{worktree.name}</strong> {worktree.primary && <small>{t("codeReview.worktrees.primary")}</small>}</span>
          <span title={revision(worktree)}>
            {revision(worktree)}
            {(worktree.behind ?? 0) > 0 ? ` · ${t("codeReview.gitSync.behindBadge", { count: formatNumber(worktree.behind ?? 0) })}` : ""}
            {(worktree.ahead ?? 0) > 0 ? ` · ${t("codeReview.gitSync.aheadBadge", { count: formatNumber(worktree.ahead ?? 0) })}` : ""}
          </span>
          <span title={worktree.path}>{worktree.path}</span>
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

function CodeWorktreesSection({ worktrees, changesList, busy, onSwitch, onRevealInFinder }: {
  worktrees: CodeReviewWorktree[];
  changesList: RefObject<HTMLDivElement | null>;
  busy: boolean;
  onSwitch: (path: string) => void;
  onRevealInFinder?: (path: string) => void;
}) {
  const { t, formatNumber } = useI18n();
  const contextMenu = useCodeContextMenu();
  const detached = t("codeReview.gitReview.detached");
  const label = t("codeReview.worktrees.title");
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const items = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(true);
  const [height, setHeight] = useState<number>();
  const [bounds, setBounds] = useState({ size: 0, max: 0 });

  useEffect(() => {
    const viewport = list.current;
    const content = items.current;
    const changes = changesList.current;
    if (!expanded || !viewport || !content || !changes) return;
    const measure = () => {
      const size = viewport.offsetHeight;
      const reserved = Math.ceil(parseFloat(getComputedStyle(changes).minHeight) || 0);
      const max = Math.min(viewport.scrollHeight, size + Math.max(0, changes.offsetHeight - reserved));
      setBounds((current) => current.size === size && current.max === max ? current : { size, max });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(content);
    observer.observe(changes);
    return () => observer.disconnect();
  }, [changesList, expanded]);

  return <><div className="code-worktrees-section" data-expanded={expanded || undefined}>
    <button type="button" className="code-worktrees-summary" aria-label={`${label} · ${formatNumber(worktrees.length)}`}
      aria-controls={listId} aria-expanded={expanded} onClick={() => setExpanded((current) => !current)}>
      <ActionIcon name="chevronDown" />
      <span>{label}</span>
      <span className="code-worktrees-count">{formatNumber(worktrees.length)}</span>
    </button>
    <div ref={list} id={listId} className="code-worktrees-list" role="region" aria-label={label}
      hidden={!expanded} aria-busy={busy || undefined} style={{ maxHeight: height }}>
      <div ref={items} className="code-worktrees-items">{worktrees.map((worktree) => {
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
      })}</div>
    </div>
    {expanded && <CodePanelDivider orientation="horizontal" panelId={listId} label={label}
      size={bounds.size} min={46} max={bounds.max} growToward="end" showTooltip={false} onResize={setHeight} />}
  </div>{contextMenu.surface}</>;
}

export function CodeChangesNavigation({ view, branch, localCount, localLimited, head, behindMain = 0, previous, onView, worktrees, changesList, worktreeBusy = false, onSwitchWorktree, onRevealWorktreeInFinder }: {
  view: CodeChangesView;
  branch?: CodeBranchChanges | null;
  localCount: number;
  localLimited: boolean;
  head?: string | null;
  behindMain?: number;
  previous: boolean;
  onView: (view: CodeChangesView) => void;
  worktrees?: CodeReviewWorktree[];
  changesList: RefObject<HTMLDivElement | null>;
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
      changesList={changesList} onSwitch={onSwitchWorktree} onRevealInFinder={onRevealWorktreeInFinder} />}
  </>;
}
