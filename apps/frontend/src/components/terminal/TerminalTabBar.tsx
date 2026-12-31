import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n";
import type { TerminalShellProfile } from "../../platform/terminal";
import { isKeyboardComposing } from "../keyboard-composition";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { SchemaObjectMenu } from "../SchemaObjectMenu";
import { collectPaneIds, formatTabTitle } from "./terminal-tree";
import { useLocalPreviewPorts } from "./terminal-preview-ports";
import type { SavedLocalTerminalProfile } from "./terminal-local-profiles";
import type { TerminalPaneModel, TerminalTabModel } from "./terminal-types";

export interface TabScopeOption {
  value: string;
  label: string;
}

export interface TerminalTabBarProps {
  tabs: TerminalTabModel[];
  width?: number;
  preferVertical?: boolean;
  showShortcutBadges?: boolean;
  tabScope?: string;
  tabScopeOptions?: TabScopeOption[];
  onChangeTabScope?: (scope: string) => void;
  onTileOpenTerminals?: () => void;
  activeTabId: string | undefined;
  panes: Record<string, TerminalPaneModel>;
  profiles: TerminalShellProfile[];
  savedProfiles?: SavedLocalTerminalProfile[];
  renamingTabId: string | undefined;
  activeProjectName?: string;
  onSelectTab: (tabId: string) => void;
  onCreateTab: (shell?: string) => void;
  onLaunchSavedProfile?: (profile: SavedLocalTerminalProfile) => void;
  onManageLocalProfiles?: () => void;
  onCloseTab: (tabId: string) => void;
  onOpenTabMenu: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, tab: TerminalTabModel) => void;
  onStartRename: (tabId: string) => void;
  onCommitRename: (tabId: string, title: string) => void;
  onCancelRename: () => void;
  onReorderTab: (draggedTabId: string, targetTabId: string, position: "before" | "after") => void;
  onSplitRight: () => void;
  onSplitDown: () => void;
  onOpenSearch: () => void;
  onOpenPreviewUrl?: (url: string) => void;
  quickBarOpen?: boolean;
  onToggleQuickBar?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenRemotePorts?: () => void;
  broadcastActiveCount?: number;
  onToggleBroadcastForTab?: () => void;
  remoteFilesButtonRef?: Ref<HTMLButtonElement>;
  remoteFiles?: { expanded: boolean; transferring?: boolean; controls: string; onToggle: (event: MouseEvent<HTMLButtonElement>) => void };
}

function TabRenameInput({
  initialValue,
  label,
  onCommit,
  onCancel,
}: {
  initialValue: string;
  label: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, []);

  return (
    <input
      ref={inputRef}
      type="text"
      className="terminal-tab-rename-input"
      value={draft}
      aria-label={label}
      onClick={(event) => event.stopPropagation()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => onCommit(draft)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isKeyboardComposing(event.nativeEvent)) return;
        if (event.key === "Enter") {
          event.preventDefault();
          onCommit(draft);
        } else if (event.key === "Escape") {
          event.preventDefault();
          onCancel();
        }
      }}
    />
  );
}

interface DragGhostState {
  tabId: string;
  label: string;
  color: TerminalTabModel["color"];
  left: number;
  top: number;
  width: number;
  height: number;
}

export function TerminalTabBar({
  tabs,
  width = Infinity,
  preferVertical,
  showShortcutBadges,
  tabScope = "all",
  tabScopeOptions = [],
  onChangeTabScope,
  onTileOpenTerminals,
  activeTabId,
  panes,
  profiles,
  savedProfiles = [],
  renamingTabId,
  activeProjectName,
  onSelectTab,
  onCreateTab,
  onLaunchSavedProfile,
  onManageLocalProfiles,
  onCloseTab,
  onOpenTabMenu,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onReorderTab,
  onSplitRight,
  onSplitDown,
  onOpenSearch,
  onOpenPreviewUrl,
  quickBarOpen = false,
  onToggleQuickBar,
  onOpenCommandPalette,
  onOpenRemotePorts,
  broadcastActiveCount = 0,
  onToggleBroadcastForTab,
  remoteFilesButtonRef,
  remoteFiles,
}: TerminalTabBarProps) {
  const { t } = useI18n();
  const previewPorts = useLocalPreviewPorts();
  const visiblePreviewPorts = previewPorts.filter((item) => item.alive).slice(0, 3);
  const [profileMenuAnchor, setProfileMenuAnchor] = useState<HTMLButtonElement>();
  const [dragGhost, setDragGhost] = useState<DragGhostState | undefined>(undefined);
  const barRef = useRef<HTMLDivElement>(null);
  const onReorderTabRef = useRef(onReorderTab);
  const cleanupDragRef = useRef<(() => void) | undefined>(undefined);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    onReorderTabRef.current = onReorderTab;
  }, [onReorderTab]);

  useEffect(() => () => cleanupDragRef.current?.(), []);

  function startTabDrag(event: ReactPointerEvent<HTMLDivElement>, tab: TerminalTabModel, title: string) {
    if (event.button !== 0 || event.isPrimary === false) return;
    if (renamingTabId === tab.id) return;
    if (event.target instanceof Element && event.target.closest("button, input")) return;

    cleanupDragRef.current?.();
    const tabEl = event.currentTarget;
    const initialRect = tabEl.getBoundingClientRect();
    const scale = tabEl.offsetWidth ? initialRect.width / tabEl.offsetWidth || 1 : 1;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const offsetX = startX - initialRect.left;
    let dragging = false;

    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("keydown", onKey);
      cleanupDragRef.current = undefined;
      if (dragging) {
        suppressClickRef.current = true;
        requestAnimationFrame(() => {
          suppressClickRef.current = false;
        });
      }
      setDragGhost(undefined);
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!dragging) {
        if (Math.hypot(dx, dy) < 5) return;
        dragging = true;
        onSelectTab(tab.id);
      }

      const nextLeft = (moveEvent.clientX - offsetX) / scale;
      const nextTop = initialRect.top / scale;
      setDragGhost({
        tabId: tab.id,
        label: title,
        color: tab.color,
        left: nextLeft,
        top: nextTop,
        width: initialRect.width / scale,
        height: initialRect.height / scale,
      });

      const bar = barRef.current;
      if (!bar) return;
      const groupSelector = tab.pinned
        ? '[data-terminal-tab-id][data-pinned="true"]'
        : '[data-terminal-tab-id]:not([data-pinned="true"])';
      const siblings = Array.from(bar.querySelectorAll<HTMLElement>(groupSelector));
      const draggedIndex = siblings.findIndex((el) => el.dataset.terminalTabId === tab.id);
      if (draggedIndex < 0 || siblings.length <= 1) return;

      for (let i = 0; i < siblings.length; i += 1) {
        if (i === draggedIndex) continue;
        const candidate = siblings[i];
        const candidateId = candidate.dataset.terminalTabId;
        if (!candidateId) continue;
        const rect = candidate.getBoundingClientRect();
        const midpoint = rect.left + rect.width / 2;
        if (i < draggedIndex && moveEvent.clientX < midpoint) {
          onReorderTabRef.current(tab.id, candidateId, "before");
          break;
        }
        if (i > draggedIndex && moveEvent.clientX > midpoint) {
          onReorderTabRef.current(tab.id, candidateId, "after");
          break;
        }
      }
    };

    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      finish();
    };

    const onKey = (keyEvent: globalThis.KeyboardEvent) => {
      if (keyEvent.key === "Escape") {
        finish();
      }
    };

    cleanupDragRef.current = finish;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("keydown", onKey);
  }

  const compact = width < 1080;
  const narrow = width < 740;
  const [menu, setMenu] = useState<{ anchor: HTMLButtonElement; kind: "more" | "split" }>();
  useLayoutEffect(() => {
    const scroller = barRef.current?.querySelector<HTMLElement>(".terminal-tabbar-scroll");
    const tab = scroller?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!scroller || !tab) return;
    const bounds = scroller.getBoundingClientRect();
    const selected = tab.getBoundingClientRect();
    if (selected.left < bounds.left) scroller.scrollLeft += selected.left - bounds.left;
    else if (selected.right > bounds.right) scroller.scrollLeft += selected.right - bounds.right;
  }, [activeTabId, width, tabs.length, tabScope]);

  const pinnedTabs = tabs.filter((tab) => tab.pinned);
  const regularTabs = tabs.filter((tab) => !tab.pinned);
  const activeSession = tabs.some((tab) => tab.id === activeTabId && tab.kind === "terminal");

  function actionMenu(kind: "more" | "split") {
    const split = kind === "split";
    const label = t(split ? "terminal.splitActions" : "terminal.moreActions");
    const open = menu?.kind === kind;
    const directions = [
      { label: t("terminal.menu.splitRight"), leading: <ActionIcon name="splitRight" />, run: onSplitRight },
      { label: t("terminal.menu.splitDown"), leading: <ActionIcon name="splitDown" />, run: onSplitDown,
        description: preferVertical ? t("terminal.preferVertical") : undefined },
    ];
    return (
      <>
        <button type="button" className="terminal-bar-button" disabled={split && !activeSession}
          aria-haspopup="menu" aria-expanded={open} aria-label={label} title={label}
          onClick={(event) => setMenu(open ? undefined : { anchor: event.currentTarget, kind })}>
          <ActionIcon name={split ? (preferVertical ? "splitDown" : "splitRight") : "more"} />
        </button>
        {open && <SchemaObjectMenu anchor={menu.anchor} name={label} showName={false}
          actions={split ? (preferVertical ? directions.reverse() : directions) : [
            ...(onOpenCommandPalette ? [{ label: t("terminal.palette.title"), leading: <ActionIcon name="keyboard" />, run: onOpenCommandPalette }] : []),
            ...(onTileOpenTerminals ? [{ label: t("terminal.tile.action"), leading: <ActionIcon name="grid" />, run: onTileOpenTerminals }] : []),
            ...(onToggleQuickBar ? [{ label: t("terminal.quickCommands.toggleBar"), checked: quickBarOpen, checkbox: true, run: onToggleQuickBar }] : []),
            ...(onToggleBroadcastForTab && !broadcastActiveCount ? [{ label: t("terminal.sync.toggleButton"), leading: <ActionIcon name="relationships" />, run: onToggleBroadcastForTab }] : []),
            ...(narrow && onOpenRemotePorts ? [{ label: t("terminal.remotePorts.title"), leading: <ActionIcon name="tunnel" />, run: onOpenRemotePorts }] : []),
            ...(narrow && onChangeTabScope && tabScopeOptions.length > 1 ? [{
              label: t("terminal.scope.label"),
              children: [{ value: "all", label: t("terminal.scope.showAll") }, ...tabScopeOptions].map(({ value, label }) =>
                ({ label, checked: value === tabScope, run: () => onChangeTabScope(value) })),
            }] : []),
            ...(narrow && onOpenPreviewUrl ? visiblePreviewPorts.map(({ url }) =>
              ({ label: t("agentsWorkspace.browserBridge.openUrlTitle", { url }), run: () => onOpenPreviewUrl(url) })) : []),
          ]}
          onClose={(restoreFocus) => {
            setMenu(undefined);
            if (restoreFocus) menu.anchor.focus({ preventScroll: true });
          }} />}
      </>
    );
  }

  function renderTab(tab: TerminalTabModel, index: number) {
    const digit = index + 1;
    const selected = tab.id === activeTabId;
    const title = formatTabTitle(tab, panes);
    const paneIds = tab.kind === "terminal" ? collectPaneIds(tab.root) : [];
    const activePane = tab.kind === "terminal" ? panes[tab.activePaneId] : undefined;
    const progress =
      activePane?.progress ?? paneIds.map((id) => panes[id]?.progress).find(Boolean);
    const oscColor = activePane?.oscColor;
    const isRenaming = renamingTabId === tab.id;
    const isDragging = dragGhost?.tabId === tab.id;
    const tabStyle = oscColor
      ? ({ "--terminal-osc-color": oscColor } as CSSProperties)
      : undefined;

    return (
      <div
        key={tab.id}
        role="tab"
        id={`terminal-tab-${tab.id}`}
        aria-controls={tab.kind === "terminal" ? "terminal-shell-panel" : `terminal-panel-${tab.id}`}
        tabIndex={selected ? 0 : -1}
        aria-selected={selected}
        aria-keyshortcuts={showShortcutBadges && digit <= 9 ? "Meta+" + digit : undefined}
        className="terminal-tab"
        data-terminal-tab-id={tab.id}
        data-active={selected || undefined}
        data-pinned={tab.pinned ? "true" : undefined}
        data-color={oscColor ? "osc" : tab.color !== "none" ? tab.color : undefined}
        data-status={activePane?.status}
        data-progress-state={progress?.state}
        data-attention={tab.attention || undefined}
        data-unread={(!tab.attention && tab.unreadOutput && !selected) || undefined}
        data-dragging={isDragging || undefined}
        style={tabStyle}
        title={tab.kind === "markdown" ? tab.document.path : activePane?.cwd ? `${title} — ${activePane.cwd}` : title}
        onPointerDown={(event) => startTabDrag(event, tab, title)}
        onClick={() => {
          if (suppressClickRef.current) return;
          onSelectTab(tab.id);
        }}
        onDoubleClick={() => onStartRename(tab.id)}
        onAuxClick={(event) => {
          if (event.button === 1 && !tab.pinned) {
            event.preventDefault();
            onCloseTab(tab.id);
          }
        }}
        onContextMenu={(event) => onOpenTabMenu(event, tab)}
        onKeyDown={(event) => {
          if (isRenaming || event.target !== event.currentTarget || isKeyboardComposing(event.nativeEvent)) return;
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            onOpenTabMenu(event, tab);
          } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelectTab(tab.id);
          } else if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") {
            const tabElements = Array.from(barRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []);
            const currentIndex = tabElements.indexOf(event.currentTarget);
            if (currentIndex < 0 || tabElements.length < 2) return;
            event.preventDefault();
            const nextIndex = event.key === "Home"
              ? 0
              : event.key === "End"
                ? tabElements.length - 1
                : (currentIndex + (event.key === "ArrowRight" ? 1 : -1) + tabElements.length) % tabElements.length;
            const nextElement = tabElements[nextIndex];
            nextElement?.focus();
            const nextId = nextElement?.dataset.terminalTabId;
            if (nextId) onSelectTab(nextId);
          }
        }}
      >
        {showShortcutBadges && digit <= 9 && <kbd className="terminal-tab-shortcut" aria-hidden="true">⌘{digit}</kbd>}
        <span className="terminal-tab-icon" aria-hidden="true">
          <ActionIcon name={tab.kind === "markdown" ? "document" : activePane?.sshHostId ? "server" : "terminal"} />
        </span>

        {(oscColor || tab.color !== "none") && (
          <span
            className="terminal-tab-color-dot"
            data-color={oscColor ? "osc" : tab.color}
            aria-hidden="true"
          />
        )}

        {isRenaming ? (
          <TabRenameInput
            key={tab.id}
            initialValue={tab.customTitle ?? title}
            label={t("terminal.menu.changeTitle")}
            onCommit={(value) => onCommitRename(tab.id, value)}
            onCancel={onCancelRename}
          />
        ) : (
          <span className="terminal-tab-label">{title}</span>
        )}

        {tab.attention && !selected && !isRenaming && (
          <span className="terminal-tab-attention-dot" aria-hidden="true" />
        )}

        {!tab.attention && tab.unreadOutput && !selected && !isRenaming && (
          <span className="terminal-tab-unread-dot" aria-hidden="true" />
        )}

        {paneIds.length > 1 && !isRenaming && (
          <span className="terminal-tab-pane-count" aria-label={t("terminal.paneCount", { value0: paneIds.length })}>
            {paneIds.length}
          </span>
        )}

        {tab.pinned ? (
          <span className="terminal-tab-pin-badge" aria-label={t("terminal.pinned")}>
            <ActionIcon name="pin" />
          </span>
        ) : (
          <button
            type="button"
            className="terminal-tab-close"
            aria-label={t("terminal.closeTab", { value0: title })}
            title={t("terminal.menu.close")}
            onClick={(event) => {
              event.stopPropagation();
              onCloseTab(tab.id);
            }}
          >
            <ActionIcon name="close" />
          </button>
        )}

        {progress && (
          <span className="terminal-tab-progress" data-state={progress.state} aria-hidden="true">
            <span
              className="terminal-tab-progress-bar"
              style={
                progress.state === "indeterminate"
                  ? undefined
                  : { width: `${progress.value ?? 100}%` }
              }
            />
          </span>
        )}
      </div>
    );
  }

  return (
    <div
      ref={barRef}
      className="terminal-tabbar"
      role={tabs.length ? "tablist" : undefined}
      aria-label={tabs.length ? t("terminal.tabsLabel") : undefined}
    >
      {!narrow && onChangeTabScope && tabScopeOptions.length > 1 && (
        <div className="terminal-tab-groups" role="group" aria-label={t("terminal.scope.label")}>
          {tabScopeOptions.map(({ value, label }) => {
            const selected = tabScope === value;
            return (
              <button
                type="button"
                key={value}
                className="terminal-tab-group"
                aria-pressed={selected}
                title={selected ? t("terminal.scope.showAll") : label}
                onClick={(event) => {
                  // WebKit does not focus buttons on a mouse click.
                  event.currentTarget.focus({ preventScroll: true });
                  onChangeTabScope(selected ? "all" : value);
                }}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}
      <div
        className="terminal-tabbar-scroll"
        onDoubleClick={(event) => {
          if (event.target === event.currentTarget) onCreateTab();
        }}
      >
        {pinnedTabs.length > 0 && (
          <div className="terminal-tabbar-pinned">{pinnedTabs.map(renderTab)}</div>
        )}
        {regularTabs.map((tab, index) => renderTab(tab, pinnedTabs.length + index))}
      </div>

      <div className="terminal-tabbar-actions">
        <div className="terminal-new-tab-group">
          <button
            type="button"
            className="terminal-bar-button"
            aria-label={t("terminal.newTab")}
            title={
              activeProjectName
                ? t("terminal.newTabInProject", { value0: activeProjectName })
                : t("terminal.newTab")
            }
            onClick={() => onCreateTab()}
          >
            <ActionIcon name="add" />
          </button>

          {profiles.length > 1 && (
            <>
              <button
                type="button"
                className="terminal-bar-button terminal-profile-toggle"
                aria-label={t("terminal.chooseShellProfile")}
                aria-haspopup="menu"
                aria-expanded={Boolean(profileMenuAnchor)}
                title={t("terminal.chooseShellProfile")}
                onClick={(event) => {
                  const anchor = event.currentTarget;
                  setProfileMenuAnchor((current) => current ? undefined : anchor);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowDown") return;
                  event.preventDefault();
                  setProfileMenuAnchor(event.currentTarget);
                }}
              >
                <ActionIcon name="chevronDown" />
              </button>

              {profileMenuAnchor && (
                <SchemaObjectMenu anchor={profileMenuAnchor} name={t("terminal.chooseShellProfile")} showName={false}
                  className="terminal-profile-popover"
                  actions={[
                    ...profiles.map((profile) => ({
                      id: profile.id,
                      label: profile.label,
                      leading: <ActionIcon name="terminal" />,
                      trailing: profile.isDefault ? <span className="terminal-profile-default">{t("terminal.defaultBadge")}</span> : undefined,
                      run: () => onCreateTab(profile.path),
                    })),
                    ...savedProfiles.map((saved, index) => ({
                      id: saved.id,
                      label: saved.name,
                      description: saved.cwd,
                      leading: <ActionIcon name="folder" />,
                      separatorBefore: index === 0 && profiles.length > 0,
                      run: () => onLaunchSavedProfile?.(saved),
                    })),
                    ...(onManageLocalProfiles ? [{
                      id: "__manage_local_profiles__",
                      label: t("terminal.localProfiles.manage"),
                      leading: <ActionIcon name="edit" />,
                      separatorBefore: true,
                      run: onManageLocalProfiles,
                    }] : []),
                  ]}
                  onClose={(restoreFocus) => {
                    setProfileMenuAnchor(undefined);
                    if (restoreFocus) profileMenuAnchor.focus({ preventScroll: true });
                  }} />
              )}
            </>
          )}
        </div>

        {!narrow && onOpenPreviewUrl && visiblePreviewPorts.length > 0 && (
          <div className="terminal-preview-ports" aria-label={t("agentsWorkspace.browserBridge.detectedPorts")}>
            {visiblePreviewPorts.map((entry) => (
              <button
                key={entry.key}
                type="button"
                className="terminal-preview-port-pill"
                title={t("agentsWorkspace.browserBridge.openUrlTitle", { url: entry.url })}
                onClick={() => onOpenPreviewUrl(entry.url)}
              >
                <span className="terminal-preview-port-dot" aria-hidden="true" />
                <span>:{entry.port}</span>
              </button>
            ))}
          </div>
        )}

        {tabs.length > 0 && (
          <>
            {!narrow && onOpenRemotePorts && (
              <button
                type="button"
                className="terminal-bar-button"
                aria-label={t("terminal.remotePorts.title")}
                title={t("terminal.remotePorts.title")}
                onClick={onOpenRemotePorts}
              >
                <ActionIcon name="tunnel" />
              </button>
            )}
            {(!compact || broadcastActiveCount > 0) && onToggleBroadcastForTab && (
              <button
                type="button"
                className="terminal-bar-button"
                data-active={broadcastActiveCount > 0 || undefined}
                aria-pressed={broadcastActiveCount > 0}
                aria-label={t("terminal.sync.toggleButton")}
                title={broadcastActiveCount > 0
                  ? t("terminal.sync.activeCount", { count: broadcastActiveCount })
                  : t("terminal.sync.toggleButton")}
                onClick={onToggleBroadcastForTab}
              >
                <ActionIcon name="relationships" />
                {broadcastActiveCount > 0 && (
                  <span className="terminal-bar-count-badge">{broadcastActiveCount}</span>
                )}
              </button>
            )}
            {!compact && onToggleQuickBar && (
              <button
                type="button"
                className="terminal-bar-button"
                data-active={quickBarOpen || undefined}
                aria-pressed={quickBarOpen}
                aria-label={t("terminal.quickCommands.toggleBar")}
                title={t("terminal.quickCommands.toggleBar")}
                onClick={onToggleQuickBar}
              >
                <ActionIcon name="bolt" />
              </button>
            )}
            {!compact && onTileOpenTerminals && (
              <button
                type="button"
                className="terminal-bar-button"
                aria-label={t("terminal.tile.action")}
                title={t("terminal.tile.action")}
                onClick={onTileOpenTerminals}
              >
                <ActionIcon name="grid" />
              </button>
            )}
            {!compact && onOpenCommandPalette && (
              <button
                type="button"
                className="terminal-bar-button"
                aria-label={t("terminal.palette.title")}
                title={t("terminal.palette.title")}
                onClick={onOpenCommandPalette}
              >
                <ActionIcon name="keyboard" />
              </button>
            )}
            {remoteFiles && (
              <IconButton
                ref={remoteFilesButtonRef}
                icon={remoteFiles.expanded ? "folderOpen" : "folder"}
                className="terminal-bar-button"
                label={t("terminal.remoteFiles.title")}
                busy={remoteFiles.transferring}
                aria-expanded={remoteFiles.expanded}
                aria-controls={remoteFiles.expanded ? remoteFiles.controls : undefined}
                onClick={remoteFiles.onToggle}
              />
            )}
            {narrow ? actionMenu("split") : <>
              <button
                type="button"
                className="terminal-bar-button"
                aria-label={t("terminal.menu.splitRight")}
                title={t("terminal.menu.splitRight")}
                onClick={onSplitRight}
                disabled={!activeSession}
              >
                <ActionIcon name="splitRight" />
              </button>

              <button
                type="button"
                className="terminal-bar-button"
                aria-label={t("terminal.menu.splitDown")}
                title={t("terminal.menu.splitDown")}
                onClick={onSplitDown}
                disabled={!activeSession}
              >
                <ActionIcon name="splitDown" />
              </button>
            </>}

            <button
              type="button"
              className="terminal-bar-button"
              aria-label={t("terminal.find")}
              title={t("terminal.find")}
              onClick={onOpenSearch}
              disabled={!activeSession}
            >
              <ActionIcon name="search" />
            </button>
            {compact && actionMenu("more")}
          </>
        )}
      </div>

      {dragGhost &&
        createPortal(
          <div
            className="terminal-tab terminal-tab-ghost"
            data-active="true"
            data-color={dragGhost.color !== "none" ? dragGhost.color : undefined}
            aria-hidden="true"
            style={{
              left: `${dragGhost.left}px`,
              top: `${dragGhost.top}px`,
              width: `${dragGhost.width}px`,
              height: `${dragGhost.height}px`,
            }}
          >
            <span className="terminal-tab-icon">
              <ActionIcon name="terminal" />
            </span>
            {dragGhost.color !== "none" && (
              <span className="terminal-tab-color-dot" data-color={dragGhost.color} />
            )}
            <span className="terminal-tab-label">{dragGhost.label}</span>
          </div>,
          document.body,
        )}
    </div>
  );
}
