import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { CodeBranchChanges, CodeReviewGit, CodeReviewWorktree } from "../../platform/code-review";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { isKeyboardComposing } from "../keyboard-composition";
import { CodePanelDivider } from "./CodePanelDivider";
import { isCodeContextMenuKey, useCodeContextMenu } from "./use-code-context-menu";

export type CodeChangesView = "local" | "branch";
export type CodeGitSyncAction = "fetch" | "pull" | "push" | "branch" | "commit" | "undo" | null;

function worktreeRevision(worktree: CodeReviewWorktree, detachedLabel: string) {
  return worktree.branch ?? [detachedLabel, worktree.head?.slice(0, 8)].filter(Boolean).join(" · ");
}

function gitRevisionLabel(git: Pick<CodeReviewGit, "branch" | "head">, detachedLabel: string) {
  return git.branch ?? [detachedLabel, git.head?.slice(0, 8)].filter(Boolean).join(" · ");
}

function CodeBranchWorktreeMenuBody({
  currentBranch,
  localBranches,
  worktrees,
  showWorktrees,
  busy,
  query,
  onQueryChange,
  inputRef,
  onSwitchBranch,
  onSwitchWorktree,
  onRevealInFinder,
  closeMenu,
  contextMenu,
}: {
  currentBranch: string | null | undefined;
  localBranches?: readonly string[];
  worktrees?: readonly CodeReviewWorktree[];
  showWorktrees: boolean;
  busy: boolean;
  query: string;
  onQueryChange: (next: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  onSwitchBranch?: (branch: string, create?: boolean) => void;
  onSwitchWorktree?: (path: string) => void;
  onRevealInFinder?: (path: string) => void;
  closeMenu: () => void;
  contextMenu: ReturnType<typeof useCodeContextMenu>;
}) {
  const { t, formatNumber } = useI18n();
  const detached = t("codeReview.gitReview.detached");
  const revision = (worktree: CodeReviewWorktree) => worktreeRevision(worktree, detached);
  const branches = localBranches ?? [];
  const trimmed = query.trim();
  const lowered = trimmed.toLocaleLowerCase();
  const filteredBranches = lowered
    ? branches.filter((branch) => branch.toLocaleLowerCase().includes(lowered))
    : branches;
  const exactMatch = trimmed
    ? branches.find((branch) => branch.toLocaleLowerCase() === lowered)
    : undefined;
  const showSearchInput = Boolean(onSwitchBranch || branches.length > 4);
  const showBranchSection = Boolean(onSwitchBranch && (branches.length > 0 || trimmed));
  const showWorktreeGroup = Boolean(showWorktrees && worktrees && worktrees.length > 0 && onSwitchWorktree);

  const commitQuery = () => {
    if (!trimmed || !onSwitchBranch || busy) return;
    onQueryChange("");
    closeMenu();
    if (exactMatch) {
      if (exactMatch !== currentBranch) onSwitchBranch(exactMatch, false);
    } else {
      onSwitchBranch(trimmed, true);
    }
  };

  return <>
    {showSearchInput && (
      <div className="code-branch-search-row">
        <ActionIcon name="search" />
        <input
          ref={inputRef}
          type="search"
          className="code-branch-search-input"
          value={query}
          placeholder={t(onSwitchBranch ? "codeReview.gitSync.filterOrCreateBranch" : "codeReview.gitSync.branchesTitle")}
          aria-label={t(onSwitchBranch ? "codeReview.gitSync.filterOrCreateBranch" : "codeReview.gitSync.branchesTitle")}
          onChange={(event) => onQueryChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (isKeyboardComposing(event.nativeEvent, event.currentTarget)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              commitQuery();
            }
          }}
        />
      </div>
    )}
    {trimmed && !exactMatch && onSwitchBranch && (
      <button
        type="button"
        className="code-branch-create-action"
        disabled={busy}
        onClick={commitQuery}
      >
        <ActionIcon name="add" />
        <span>{t("codeReview.gitSync.createNamedBranch", { name: trimmed })}</span>
      </button>
    )}
    {showBranchSection && (
      <div className="code-branch-menu-section">
        <span className="code-worktree-menu-title">{t("codeReview.gitSync.branchesTitle")}</span>
        <div className="code-branch-menu-list">
          {filteredBranches.length > 0 ? filteredBranches.map((branchName) => {
            const isCurrent = branchName === currentBranch;
            return (
              <button
                key={branchName}
                type="button"
                className="code-branch-menu-item"
                aria-current={isCurrent || undefined}
                disabled={busy}
                onClick={() => {
                  onQueryChange("");
                  closeMenu();
                  if (!isCurrent && onSwitchBranch) onSwitchBranch(branchName, false);
                }}
              >
                {isCurrent ? <ActionIcon name="check" /> : <ActionIcon name="git" />}
                <span>{branchName}</span>
              </button>
            );
          }) : (
            <span className="code-branch-menu-empty">{t("codeReview.gitSync.noMatchingBranches")}</span>
          )}
        </div>
      </div>
    )}
    {showWorktreeGroup && worktrees && onSwitchWorktree && (
      <div className="code-worktree-menu-group" role="group" aria-label={t("codeReview.worktrees.title")}>
        <span className="code-worktree-menu-title">{t("codeReview.worktrees.title")}</span>
        {worktrees.map((worktree) => <button key={worktree.path} type="button" aria-current={worktree.current || undefined}
          aria-haspopup={onRevealInFinder ? "menu" : undefined} aria-keyshortcuts={onRevealInFinder ? "Shift+F10" : undefined}
          onContextMenu={onRevealInFinder ? (event) => contextMenu.showFinder(event, worktree.name, () => onRevealInFinder(worktree.path)) : undefined}
          onKeyDown={onRevealInFinder ? (event) => {
            if (isCodeContextMenuKey(event)) contextMenu.showFinder(event, worktree.name, () => onRevealInFinder(worktree.path));
          } : undefined}
          disabled={busy} onClick={() => {
            onQueryChange("");
            closeMenu();
            if (!worktree.current) onSwitchWorktree(worktree.path);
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
      </div>
    )}
  </>;
}

export function CodeGitSyncPills({
  git,
  canRemote,
  busy,
  syncAction,
  onPull,
  onPush,
}: {
  git: CodeReviewGit;
  canRemote: boolean;
  busy: boolean;
  switching?: boolean;
  syncAction: CodeGitSyncAction;
  onPull?: (strategy: "ff_only" | "rebase") => void;
  onPush?: () => void;
}) {
  const { t, formatNumber } = useI18n();
  if (!canRemote || !git.branch) return null;
  const ahead = git.ahead ?? 0;
  const behind = git.behind ?? 0;
  const canPublish = Boolean(!git.upstream && git.head);
  if (behind === 0 && ahead === 0 && !canPublish) return null;

  const pullLabel = syncAction === "pull"
    ? t("codeReview.gitSync.pulling")
    : t("codeReview.gitSync.pullCount", { count: formatNumber(behind) });
  const pushLabel = syncAction === "push"
    ? t("codeReview.gitSync.pushing")
    : ahead > 0
      ? t("codeReview.gitSync.pushCount", { count: formatNumber(ahead) })
      : t("codeReview.gitSync.publish");

  return <>
    {behind > 0 && onPull && (
      <button
        type="button"
        className="code-git-inline-pill"
        data-direction="behind"
        data-busy={syncAction === "pull" ? "true" : undefined}
        aria-busy={syncAction === "pull" || undefined}
        title={pullLabel}
        aria-label={pullLabel}
        disabled={busy}
        onClick={() => onPull("ff_only")}
      >
        {syncAction === "pull" ? <span className="ds-icon-spinner code-git-pill-spinner" aria-hidden="true" /> : <ActionIcon name="gitPull" />}
        <span>{formatNumber(behind)}</span>
      </button>
    )}
    {(ahead > 0 || canPublish) && onPush && (
      <button
        type="button"
        className="code-git-inline-pill"
        data-direction="ahead"
        data-busy={syncAction === "push" ? "true" : undefined}
        aria-busy={syncAction === "push" || undefined}
        title={pushLabel}
        aria-label={pushLabel}
        disabled={busy}
        onClick={onPush}
      >
        {syncAction === "push" ? <span className="ds-icon-spinner code-git-pill-spinner" aria-hidden="true" /> : <ActionIcon name="gitPush" />}
        {ahead > 0 && <span>{formatNumber(ahead)}</span>}
      </button>
    )}
  </>;
}

export function CodeWorktreeSwitcher({ worktrees, busy, switching = false, localBranches, onSwitch, onSwitchBranch, onRevealInFinder }: {
  worktrees: CodeReviewWorktree[];
  busy: boolean;
  switching?: boolean;
  localBranches?: readonly string[];
  onSwitch: (path: string) => void;
  onSwitchBranch?: (branch: string, create?: boolean) => void;
  onRevealInFinder?: (path: string) => void;
}) {
  const { t } = useI18n();
  const menu = useRef<HTMLDetailsElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const contextMenu = useCodeContextMenu();
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    const closeOutside = (event: PointerEvent) => {
      if (menu.current && event.target instanceof Node && !menu.current.contains(event.target)) {
        setOpen(false);
        setQuery("");
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", closeOutside);
    };
  }, [open]);
  const current = worktrees.find((worktree) => worktree.current);
  if (!current) return null;
  const detached = t("codeReview.gitReview.detached");
  const currentBranchLabel = worktreeRevision(current, detached);
  const closeMenu = () => {
    setOpen(false);
    setQuery("");
    menu.current?.querySelector("summary")?.focus();
  };
  return <><details ref={menu} className="code-worktree-switcher" open={open}
    onKeyDown={(event) => {
      if (event.key !== "Escape" || !open) return;
      if (event.target instanceof HTMLInputElement && event.target.value) return;
      event.stopPropagation();
      closeMenu();
    }}>
    <summary title={`${current.name} · ${currentBranchLabel}\n${current.path}`}
      aria-label={t("codeReview.worktrees.current", { name: current.name, branch: currentBranchLabel })}
      onClick={(event) => {
        event.preventDefault();
        setOpen((prev) => {
          if (prev) setQuery("");
          return !prev;
        });
      }}
      onContextMenu={onRevealInFinder ? (event) => contextMenu.showFinder(event, current.name, () => onRevealInFinder(current.path)) : undefined}
      onKeyDown={onRevealInFinder ? (event) => {
        if (isCodeContextMenuKey(event)) contextMenu.showFinder(event, current.name, () => onRevealInFinder(current.path));
      } : undefined}
      aria-busy={switching || undefined}
      data-busy={switching ? "true" : undefined}>
      {switching ? <span className="ds-icon-spinner code-git-branch-spinner" aria-hidden="true" /> : <ActionIcon name="git" />}
      <span className="code-worktree-inline">
        {!current.primary && <span className="code-worktree-chip">{current.name}</span>}
        <strong className="code-worktree-current-branch">{currentBranchLabel}</strong>
      </span>
      <ActionIcon name="chevronDown" />
    </summary>
    {open && (
      <div className="code-worktree-menu ds-menu-surface">
        <CodeBranchWorktreeMenuBody
          currentBranch={current.branch}
          localBranches={localBranches}
          worktrees={worktrees}
          showWorktrees
          busy={busy}
          query={query}
          onQueryChange={setQuery}
          inputRef={inputRef}
          onSwitchBranch={onSwitchBranch}
          onSwitchWorktree={onSwitch}
          onRevealInFinder={onRevealInFinder}
          closeMenu={closeMenu}
          contextMenu={contextMenu}
        />
      </div>
    )}
  </details>{contextMenu.surface}</>;
}

export function CodeFilesGitFooter({
  git,
  worktrees,
  canRemote,
  busy,
  switching = false,
  syncAction,
  divergedNotice,
  onDismissDiverged,
  onSwitchBranch,
  onSwitchWorktree,
  onRevealWorktreeInFinder,
  onFetch,
  onPull,
  onPush,
  onOpenTerminal,
}: {
  git: CodeReviewGit;
  worktrees?: CodeReviewWorktree[];
  canRemote: boolean;
  busy: boolean;
  switching?: boolean;
  syncAction: CodeGitSyncAction;
  divergedNotice: string | null;
  onDismissDiverged?: () => void;
  onSwitchBranch?: (branch: string, create?: boolean) => void;
  onSwitchWorktree?: (path: string) => void;
  onRevealWorktreeInFinder?: (path: string) => void;
  onFetch?: () => void;
  onPull?: (strategy: "ff_only" | "rebase") => void;
  onPush?: () => void;
  onOpenTerminal?: () => void;
}) {
  const { t } = useI18n();
  const menu = useRef<HTMLDetailsElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const contextMenu = useCodeContextMenu();
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    const closeOutside = (event: PointerEvent) => {
      if (menu.current && event.target instanceof Node && !menu.current.contains(event.target)) {
        setOpen(false);
        setQuery("");
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", closeOutside);
    };
  }, [open]);

  const detached = t("codeReview.gitReview.detached");
  const branchLabel = gitRevisionLabel(git, detached);
  const multiWorktree = Boolean(onSwitchWorktree && worktrees && (worktrees.length > 1 || worktrees.some((w) => !w.primary)));
  const canOpenPopover = Boolean(onSwitchBranch || multiWorktree);
  const fetchLabel = syncAction === "fetch" ? t("codeReview.gitSync.fetching") : t("codeReview.gitSync.fetch");
  const closeMenu = () => {
    setOpen(false);
    setQuery("");
    menu.current?.querySelector("summary")?.focus();
  };

  const branchSwitching = switching || syncAction === "branch";
  const dockActive = Boolean(syncAction !== null || switching);

  return <div className="code-files-git-dock" data-busy={dockActive ? "true" : undefined}>
    {divergedNotice && (
      <CodeGitSyncBar
        git={canRemote ? git : { ...git, canSyncRemote: false }}
        busy={busy}
        pulling={syncAction === "pull"}
        divergedNotice={divergedNotice}
        onDismiss={onDismissDiverged}
        onPull={canRemote ? onPull : undefined}
        onOpenTerminal={onOpenTerminal}
      />
    )}
    {syncAction === "fetch" && <p className="code-git-scope-notice" role="status">{fetchLabel}</p>}
    <footer className="code-files-git-footer" role="region" aria-label={t("codeReview.gitSync.statusBar")}>
      {canOpenPopover ? (
        <details ref={menu} className="code-branch-popover" open={open}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !open) return;
            if (event.target instanceof HTMLInputElement && event.target.value) return;
            event.stopPropagation();
            closeMenu();
          }}>
          <summary
            className="code-files-git-trigger"
            title={git.upstream ? `${branchLabel} → ${git.upstream}` : branchLabel}
            aria-label={t("codeReview.gitSync.switchBranch", { branch: branchLabel })}
            aria-busy={branchSwitching || undefined}
            data-busy={branchSwitching ? "true" : undefined}
            onClick={(event) => {
              event.preventDefault();
              setOpen((prev) => {
                if (prev) setQuery("");
                return !prev;
              });
            }}
          >
            {branchSwitching ? <span className="ds-icon-spinner code-git-branch-spinner" aria-hidden="true" /> : <ActionIcon name="git" />}
            <span className="code-files-git-branch">{branchLabel}</span>
            <ActionIcon name="chevronDown" className="code-files-git-caret" />
          </summary>
          {open && (
            <div className="code-branch-menu ds-menu-surface">
              <CodeBranchWorktreeMenuBody
                currentBranch={git.branch}
                localBranches={git.localBranches}
                worktrees={worktrees}
                showWorktrees={multiWorktree}
                busy={busy}
                query={query}
                onQueryChange={setQuery}
                inputRef={inputRef}
                onSwitchBranch={onSwitchBranch}
                onSwitchWorktree={onSwitchWorktree}
                onRevealInFinder={onRevealWorktreeInFinder}
                closeMenu={closeMenu}
                contextMenu={contextMenu}
              />
            </div>
          )}
        </details>
      ) : (
        <span className="code-files-git-static" title={branchLabel}>
          <ActionIcon name="git" />
          <span className="code-files-git-branch">{branchLabel}</span>
        </span>
      )}
      <div className="code-files-git-actions">
        <CodeGitSyncPills
          git={git}
          canRemote={canRemote}
          busy={busy}
          syncAction={syncAction}
          onPull={onPull}
          onPush={onPush}
        />
        {canRemote && onFetch && (
          <IconButton
            icon="gitFetch"
            className="code-review-tool code-files-git-fetch"
            busy={syncAction === "fetch"}
            label={fetchLabel}
            floatingTooltip={fetchLabel}
            disabled={busy}
            onClick={onFetch}
          />
        )}
      </div>
    </footer>
    {contextMenu.surface}
  </div>;
}

export function CodeGitSyncBar({
  git,
  busy,
  pulling = false,
  divergedNotice,
  onDismiss,
  onPull,
  onOpenTerminal,
}: {
  git: CodeReviewGit;
  busy: boolean;
  pulling?: boolean;
  divergedNotice: string | null;
  onDismiss?: () => void;
  onPull?: (strategy: "ff_only" | "rebase") => void;
  onOpenTerminal?: () => void;
}) {
  const { t } = useI18n();
  const canRemote = Boolean(git.canSyncRemote && git.branch);
  if (!divergedNotice) return null;

  return (
    <div className="code-git-sync-bar" role="region" aria-label={t("codeReview.gitSync.fetch")}>
      <div className="code-git-sync-notice" role="status">
        <div className="code-git-sync-notice-head">
          <p>{divergedNotice}</p>
          {onDismiss && (
            <IconButton
              icon="close"
              className="code-review-tool code-git-notice-close"
              label={t("codeReview.gitSync.dismissNotice")}
              onClick={onDismiss}
            />
          )}
        </div>
        <div className="code-git-sync-notice-actions">
          {onPull && canRemote && (
            <Button size="small" variant="secondary" busy={pulling} disabled={busy} onClick={() => onPull("rebase")}>
              {pulling && <span className="ds-icon-spinner code-git-pill-spinner" aria-hidden="true" />}
              {pulling ? t("codeReview.gitSync.pulling") : t("codeReview.gitSync.pullRebase")}
            </Button>
          )}
          {onOpenTerminal && (
            <Button size="small" variant="ghost" onClick={onOpenTerminal}>
              {t("codeReview.gitSync.openTerminal")}
            </Button>
          )}
        </div>
      </div>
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
          title={`${worktree.name} · ${revision}\n${worktree.path}`}
          aria-haspopup={onRevealInFinder ? "menu" : undefined}
          aria-keyshortcuts={onRevealInFinder ? "Shift+F10" : undefined}
          onContextMenu={onRevealInFinder ? (event) => contextMenu.showFinder(event, worktree.name, () => onRevealInFinder(worktree.path)) : undefined}
          onKeyDown={onRevealInFinder ? (event) => {
            if (isCodeContextMenuKey(event)) contextMenu.showFinder(event, worktree.name, () => onRevealInFinder(worktree.path));
          } : undefined}
          disabled={busy}
          onClick={() => { if (!worktree.current) onSwitch(worktree.path); }}>
          <ActionIcon name="folder" className="code-worktrees-item-icon" />
          <strong className="code-worktrees-item-name">{worktree.name}</strong>
          {worktree.primary && <span className="code-worktrees-badge">{t("codeReview.worktrees.primary")}</span>}
          <span className="code-worktrees-item-branch">{revision}</span>
          {worktree.current && <ActionIcon name="check" className="code-worktrees-check" />}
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
    <div className="code-changes-sources-wrap">
      <nav className="code-changes-sources" aria-label={t("codeReview.worktrees.views")}>
        <button type="button" aria-pressed={view === "local" && !previous} title={localTitle} onClick={() => onView("local")}>
          <span className="code-changes-source-label">{t("codeReview.worktrees.local")}</span>
          <span className="code-changes-source-count">{formatCount(localCount, localLimited)}</span>
        </button>
        <button type="button" disabled={!branch} aria-pressed={view === "branch"} title={branchTitle} onClick={() => onView("branch")}>
          <span className="code-changes-source-label">{branchLabel}</span>
          <span className="code-changes-source-counts">
            {behindMain > 0 && (
              <span className="code-git-sync-pill" data-direction="behind" title={t("codeReview.gitSync.behindMainHint", { count: formatNumber(behindMain) })}>
                {t("codeReview.gitSync.behindBadge", { count: formatNumber(behindMain) })}
              </span>
            )}
            <span className="code-changes-source-count">{branch ? formatCount(branch.files.length, branch.limited) : "–"}</span>
          </span>
        </button>
      </nav>
    </div>
    {showWorktrees && worktrees && onSwitchWorktree && <CodeWorktreesSection worktrees={worktrees} busy={worktreeBusy}
      changesList={changesList} onSwitch={onSwitchWorktree} onRevealInFinder={onRevealWorktreeInFinder} />}
  </>;
}

export function CodeChangesGitFooter({
  git,
  canRemote,
  canCommit,
  canPush,
  stagedCount,
  hiddenStagedCount = 0,
  uncertainCommit,
  onDismissUncertain,
  commitMessage,
  onCommitMessageChange,
  busy,
  syncAction,
  divergedNotice,
  onDismissDiverged,
  onCommit,
  onFetch,
  onPull,
  onPush,
  onOpenTerminal,
  moreOpen,
  onToggleMore,
}: {
  git: CodeReviewGit;
  canRemote: boolean;
  canCommit: boolean;
  canPush: boolean;
  stagedCount: number;
  hiddenStagedCount?: number;
  uncertainCommit?: boolean;
  onDismissUncertain?: () => void;
  commitMessage: string;
  onCommitMessageChange: (next: string) => void;
  busy: boolean;
  switching?: boolean;
  syncAction: CodeGitSyncAction;
  divergedNotice: string | null;
  onDismissDiverged?: () => void;
  onCommit: (pushAfter: boolean, indexRevision: string) => Promise<boolean>;
  onFetch?: () => void;
  onPull?: (strategy: "ff_only" | "rebase") => void;
  onPush?: () => void;
  onOpenTerminal?: () => void;
  moreOpen: boolean;
  onToggleMore?: (anchor: HTMLButtonElement) => void;
}) {
  const { t, formatNumber } = useI18n();
  const dockRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [commitRevision, setCommitRevision] = useState<string>();
  const commitOpen = commitRevision !== undefined;
  const incomplete = Boolean(git.stagedLimited);
  const stale = commitOpen && commitRevision !== git.indexRevision;

  const hasDraft = commitMessage.trim().length > 0;
  const canOpenCommit = canCommit && stagedCount > 0 && !incomplete && Boolean(git.indexRevision);
  const commitInFlight = syncAction === "commit";
  const commitPushInFlight = commitOpen && syncAction === "push";
  const popoverVisible = commitOpen && !uncertainCommit && (canCommit || commitInFlight || commitPushInFlight);
  const canSubmit = hasDraft && !busy && canOpenCommit && !stale;
  const fetchLabel = syncAction === "fetch" ? t("codeReview.gitSync.fetching") : t("codeReview.gitSync.fetch");
  const moreLabel = syncAction === "undo" ? t("codeReview.gitSync.undoingCommit") : t("codeReview.gitSync.moreActions");
  const dockActive = Boolean(syncAction !== null || busy);

  useEffect(() => {
    if (!popoverVisible) return;
    const frame = requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
    const closeOutside = (event: PointerEvent) => {
      if (dockRef.current && event.target instanceof Node && !dockRef.current.contains(event.target)) {
        setCommitRevision(undefined);
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", closeOutside);
    };
  }, [popoverVisible]);

  useEffect(() => {
    if (!popoverVisible) return;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(136, Math.max(58, el.scrollHeight))}px`;
  }, [commitMessage, popoverVisible]);

  const submitCommit = (pushAfter: boolean) => {
    if (!canSubmit || !commitRevision) return;
    void onCommit(pushAfter, commitRevision).then((succeeded) => {
      if (succeeded) {
        setCommitRevision(undefined);
      }
    });
  };

  const hasRightActions = Boolean((canRemote && (onFetch || onPull || onPush)) || onToggleMore);
  if (!canCommit && !hasRightActions && !divergedNotice && !uncertainCommit) return null;

  const placeholder = t("codeReview.gitSync.commitPlaceholderStaged");
  const commitLabel = syncAction === "commit"
    ? t("codeReview.gitSync.committing")
    : syncAction === "push"
      ? t("codeReview.gitSync.pushing")
      : t("codeReview.gitSync.commitCount", { count: formatNumber(stagedCount) });
  const summaryLabel = t("codeReview.gitSync.commitStagedSummary", { count: formatNumber(stagedCount) });

  return (
    <div ref={dockRef} className="code-changes-git-dock" data-busy={dockActive ? "true" : undefined}>
      {syncAction === "fetch" && <p className="code-git-scope-notice" role="status">{fetchLabel}</p>}
      {canCommit && incomplete && <p className="code-git-scope-notice" role="status">
        {t("codeReview.gitSync.incomplete")}
        {hiddenStagedCount > 0 && " " + t("codeReview.gitSync.hiddenCount", { count: formatNumber(hiddenStagedCount) })}
      </p>}
      {uncertainCommit && <CodeGitSyncBar
        git={git} busy={busy} divergedNotice={t("codeReview.gitSync.unknownResult")}
        onDismiss={() => { setCommitRevision(undefined); onDismissUncertain?.(); }} onOpenTerminal={onOpenTerminal}
      />}
      {divergedNotice && (
        <CodeGitSyncBar
          git={canRemote ? git : { ...git, canSyncRemote: false }}
          busy={busy}
          divergedNotice={divergedNotice}
          onDismiss={onDismissDiverged}
          onPull={canRemote ? onPull : undefined}
          onOpenTerminal={onOpenTerminal}
        />
      )}
      {popoverVisible && (
        <section
          className="code-git-commit-popover ds-menu-surface"
          aria-label={t("codeReview.gitSync.commitRegion")}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            setCommitRevision(undefined);
            triggerRef.current?.focus();
          }}
        >
          <div className="code-git-commit-popover-head">
            <span className="code-git-commit-scope" data-scope="staged">
              <span className="code-changes-group-dot" aria-hidden="true" />
              <span>{summaryLabel}</span>
            </span>
            <IconButton
              icon="close"
              className="code-review-tool code-git-commit-close"
              label={t("codeReview.gitSync.dismissNotice")}
              onClick={() => {
                setCommitRevision(undefined);
                triggerRef.current?.focus();
              }}
            />
          </div>
          {stale && !commitInFlight && !commitPushInFlight && (
            <p className="code-git-scope-notice" role="alert">{t("codeReview.gitSync.snapshotChanged")}</p>
          )}
          <textarea
            ref={textareaRef}
            className="code-git-commit-input"
            rows={2}
            value={commitMessage}
            disabled={busy}
            placeholder={placeholder}
            aria-label={t("codeReview.gitSync.commitMessageLabel")}
            onChange={(event) => onCommitMessageChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (isKeyboardComposing(event.nativeEvent, event.currentTarget)) return;
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                submitCommit(event.shiftKey && canPush);
              }
            }}
          />
          <div className="code-git-commit-actions">
            <button
              type="button"
              className="code-git-commit-submit ds-primary"
              disabled={!canSubmit}
              data-busy={commitInFlight || commitPushInFlight ? "true" : undefined}
              aria-busy={commitInFlight || commitPushInFlight || undefined}
              onClick={() => submitCommit(false)}
            >
              {commitInFlight ? <span className="ds-icon-spinner" aria-hidden="true" /> : <ActionIcon name="check" />}
              <span>{commitLabel}</span>
            </button>
            {canPush && (
              <IconButton
                icon="gitPush"
                className="code-git-commit-push"
                busy={commitPushInFlight}
                label={commitPushInFlight ? t("codeReview.gitSync.pushing") : t("codeReview.gitSync.commitAndPush")}
                floatingTooltip={commitPushInFlight ? t("codeReview.gitSync.pushing") : t("codeReview.gitSync.commitAndPush")}
                disabled={!canSubmit}
                onClick={() => submitCommit(true)}
              />
            )}
          </div>
        </section>
      )}
      <footer className="code-changes-git-footer" role="region" aria-label={t("codeReview.gitSync.changesBar")}>
        <div className="code-changes-git-left">
          {canCommit && (
            <button
              ref={triggerRef}
              type="button"
              className="code-git-commit-trigger"
              data-open={popoverVisible ? "true" : undefined}
              data-busy={commitInFlight ? "true" : undefined}
              data-draft={hasDraft && !popoverVisible ? "true" : undefined}
              data-scope={stagedCount > 0 ? "staged" : undefined}
              aria-haspopup="dialog"
              aria-expanded={popoverVisible}
              aria-busy={commitInFlight || undefined}
              title={stagedCount > 0 ? summaryLabel : t("codeReview.gitSync.commitNothingStaged")}
              disabled={!canOpenCommit || busy}
              onClick={() => setCommitRevision(commitOpen ? undefined : git.indexRevision)}
            >
              {commitInFlight ? <span className="ds-icon-spinner code-git-pill-spinner" aria-hidden="true" /> : <ActionIcon name="check" />}
              <span>{commitInFlight ? t("codeReview.gitSync.committing") : t("codeReview.gitSync.commitTrigger")}</span>
              {!commitInFlight && stagedCount > 0 && <span className="code-git-commit-trigger-count">{formatNumber(stagedCount)}</span>}
            </button>
          )}
        </div>
        <div className="code-files-git-actions">
          <CodeGitSyncPills
            git={git}
            canRemote={canRemote}
            busy={busy}
            syncAction={syncAction}
            onPull={onPull}
            onPush={onPush}
          />
          {canRemote && onFetch && (
            <IconButton
              icon="gitFetch"
              className="code-review-tool code-files-git-fetch"
              busy={syncAction === "fetch"}
              label={fetchLabel}
              floatingTooltip={fetchLabel}
              disabled={busy}
              onClick={onFetch}
            />
          )}
          {onToggleMore && (
            <IconButton
              icon="more"
              className="code-review-tool code-files-git-fetch"
              busy={syncAction === "undo"}
              label={moreLabel}
              floatingTooltip={moreLabel}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              disabled={busy}
              onClick={(event) => onToggleMore(event.currentTarget)}
            />
          )}
        </div>
      </footer>
    </div>
  );
}
