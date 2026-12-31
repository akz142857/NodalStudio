import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import type { CodeFileOpenRequest } from "../../platform/code-review";
import {
  buildTiledSplitTree,
  collectPaneIds,
  containsPane,
  excludePanes,
  findAdjacentPane,
  type SplitViewport,
  removePaneFromTree,
  splitPaneInTree,
  updateSplitRatioInTree,
} from "./terminal-tree";
import type {
  FocusDirection,
  SplitSide,
  TerminalPaneModel,
  TerminalTabColor,
  TerminalTabModel,
} from "./terminal-types";

let idCounter = 0;

function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

export interface CreateTabOptions {
  cwd?: string;
  relativePath?: string;
  shell?: string;
  sshHostId?: string;
  sshHostName?: string;
  customTitle?: string;
  color?: TerminalTabColor;
  pendingStartupCommand?: string;
}

export interface TerminalWorkspaceState {
  tabs: TerminalTabModel[];
  activeTabId: string | undefined;
  panes: Record<string, TerminalPaneModel>;
  renamingTabId: string | undefined;
  searchPaneId: string | undefined;
  createTab: (options?: CreateTabOptions) => { tabId: string; paneId: string };
  openMarkdownTab: (fromTabId: string, paneId: string, document: CodeFileOpenRequest) => void;
  selectTab: (tabId: string) => void;
  cycleTab: (delta: 1 | -1, tabs?: readonly TerminalTabModel[]) => void;
  splitPane: (
    tabId: string,
    targetPaneId: string,
    side: SplitSide,
    options?: { cwd?: string; shell?: string; sshHostId?: string; sshHostName?: string },
  ) => string | undefined;
  closePane: (tabId: string, paneId: string) => string[];
  closeTab: (tabId: string, options?: { includePinned?: boolean }) => string[];
  closeOtherTabs: (keepTabId: string) => string[];
  togglePinTab: (tabId: string) => void;
  setTabColor: (tabId: string, color: TerminalTabColor) => void;
  setTabAttention: (tabId: string, attention: boolean) => void;
  setTabUnreadOutput: (tabId: string, unreadOutput: boolean) => void;
  setTabCustomTitle: (tabId: string, title: string) => void;
  reorderTab: (draggedTabId: string, targetTabId: string, position: "before" | "after") => void;
  setActivePane: (tabId: string, paneId: string) => void;
  focusAdjacentPane: (direction: FocusDirection, viewport?: SplitViewport) => string | undefined;
  toggleZoomPane: (tabId: string, paneId: string) => void;
  setSplitRatio: (tabId: string, splitId: string, ratio: number) => void;
  updatePane: (paneId: string, patch: Partial<TerminalPaneModel>) => void;
  restartPane: (paneId: string) => string | undefined;
  restoreLayout: (snapshot: { tabs: TerminalTabModel[]; activeTabId?: string; panes: Record<string, TerminalPaneModel> }) => boolean;
  restoreDisconnectedPanesInTab: (tabId: string) => void;
  tileOpenTerminals: (tabIds?: readonly string[], title?: string) => string | undefined;
  setRenamingTabId: (tabId: string | undefined) => void;
  setSearchPaneId: (paneId: string | undefined) => void;
}

function sortPinnedFirst(tabs: TerminalTabModel[]): TerminalTabModel[] {
  const pinned = tabs.filter((tab) => tab.pinned);
  const unpinned = tabs.filter((tab) => !tab.pinned);
  return [...pinned, ...unpinned];
}

function nextSshSessionNumber(panes: Record<string, TerminalPaneModel>, hostId?: string) {
  if (!hostId) return undefined;
  let last = 0;
  for (const pane of Object.values(panes)) {
    if (pane.sshHostId === hostId) last = Math.max(last, pane.sshSessionNumber ?? 1);
  }
  return last + 1;
}

export function createTerminalStore() {
  return createStore<TerminalWorkspaceState>((set, get) => ({
    tabs: [],
    activeTabId: undefined,
    panes: {},
    renamingTabId: undefined,
    searchPaneId: undefined,

    createTab(options) {
      const tabId = makeId("term");
      const paneId = makeId("pane");
      const pane: TerminalPaneModel = {
        paneId,
        requestedCwd: options?.cwd,
        requestedRelativePath: options?.relativePath,
        requestedShell: options?.shell,
        pendingStartupCommand: options?.pendingStartupCommand?.trim() || undefined,
        sshHostId: options?.sshHostId,
        sshHostName: options?.sshHostName,
        sshSessionNumber: nextSshSessionNumber(get().panes, options?.sshHostId),
        shellName: options?.sshHostName ?? options?.shell ?? "shell",
        status: "starting",
        connectionState: options?.sshHostId ? "connecting" : undefined,
        restartNonce: 0,
      };
      const tab: TerminalTabModel = {
        kind: "terminal",
        id: tabId,
        customTitle: options?.customTitle?.trim() || undefined,
        pinned: false,
        color: options?.color ?? "none",
        root: { kind: "pane", paneId },
        activePaneId: paneId,
        createdAt: Date.now(),
      };
      set((state) => ({
        tabs: [...state.tabs, tab],
        activeTabId: tabId,
        panes: { ...state.panes, [paneId]: pane },
        renamingTabId: undefined,
      }));
      return { tabId, paneId };
    },

    openMarkdownTab(fromTabId, paneId, document) {
      set((state) => {
        const source = state.tabs.find(tab => tab.id === fromTabId);
        if (state.activeTabId !== fromTabId || source?.kind !== "terminal" || !containsPane(source.root, paneId)) return state;
        const existing = state.tabs.find((tab) => tab.kind === "markdown"
          && tab.document.projectId === document.projectId && tab.document.path === document.path);
        const preview: TerminalTabModel = {
          ...existing,
          kind: "markdown",
          id: existing?.id ?? makeId("markdown"),
          pinned: existing?.pinned ?? false,
          color: existing?.color ?? "none",
          createdAt: existing?.createdAt ?? Date.now(),
          returnTabId: fromTabId,
          document,
        };
        const tabs = state.tabs.map((tab) => {
          if (tab.id === preview.id) return preview;
          return tab.id === fromTabId && tab.kind === "terminal" ? { ...tab, activePaneId: paneId, zoomedPaneId: tab.zoomedPaneId === paneId ? paneId : undefined } : tab;
        });
        if (!existing) tabs.push(preview);
        return { tabs, activeTabId: preview.id, searchPaneId: undefined };
      });
    },

    selectTab(tabId) {
      set((state) => {
        const target = state.tabs.find((tab) => tab.id === tabId);
        if (!target || (state.activeTabId === tabId && !target.attention && !target.unreadOutput && !state.searchPaneId)) return state;
        return {
          tabs: state.tabs.map((tab) =>
            tab.id === tabId && (tab.attention || tab.unreadOutput)
              ? { ...tab, attention: false, unreadOutput: false }
              : tab,
          ),
          activeTabId: tabId,
          searchPaneId: undefined,
        };
      });
    },

    cycleTab(delta, tabs = get().tabs) {
      if (tabs.length <= 1) return;
      const { activeTabId, selectTab } = get();
      const index = tabs.findIndex((tab) => tab.id === activeTabId);
      if (index < 0) return;
      selectTab(tabs[(index + delta + tabs.length) % tabs.length].id);
    },

    splitPane(tabId, targetPaneId, side, options) {
      const state = get();
      const tab = state.tabs.find((item) => item.id === tabId);
      if (tab?.kind !== "terminal") return undefined;
      const sourcePane = state.panes[targetPaneId];
      const newPaneId = makeId("pane");
      const splitId = makeId("split");
      const nextRoot = splitPaneInTree(tab.root, targetPaneId, newPaneId, side, splitId);
      if (nextRoot === tab.root) return undefined;

      const inheritedCwd = options?.cwd ?? sourcePane?.cwd ?? sourcePane?.requestedCwd;
      const inheritedShell = options?.shell ?? sourcePane?.requestedShell;
      const inheritedSshHostId = options?.sshHostId ?? sourcePane?.sshHostId;
      const inheritedSshHostName = options?.sshHostName ?? sourcePane?.sshHostName;
      const newPane: TerminalPaneModel = {
        paneId: newPaneId,
        requestedCwd: inheritedSshHostId ? undefined : inheritedCwd,
        requestedShell: inheritedSshHostId ? undefined : inheritedShell,
        sshHostId: inheritedSshHostId,
        sshHostName: inheritedSshHostName,
        sshSessionNumber: nextSshSessionNumber(state.panes, inheritedSshHostId),
        shellName: inheritedSshHostName ?? inheritedShell ?? sourcePane?.shellName ?? "shell",
        status: "starting",
        connectionState: inheritedSshHostId ? "connecting" : undefined,
        restartNonce: 0,
      };

      set((current) => ({
        panes: { ...current.panes, [newPaneId]: newPane },
        tabs: current.tabs.map((item) =>
          item.id === tabId && item.kind === "terminal"
            ? { ...item, root: nextRoot, activePaneId: newPaneId, zoomedPaneId: undefined }
            : item,
        ),
        activeTabId: tabId,
      }));
      return newPaneId;
    },

    closePane(tabId, paneId) {
      const state = get();
      const tabIndex = state.tabs.findIndex((item) => item.id === tabId);
      if (tabIndex < 0) return [];
      const tab = state.tabs[tabIndex];
      if (tab.kind !== "terminal" || !containsPane(tab.root, paneId)) return [];
      const pane = state.panes[paneId];
      const sessionIds = pane?.sessionId ? [pane.sessionId] : [];
      const removed = removePaneFromTree(tab.root, paneId);

      if (!removed.nextRoot) {
        // Removing the sole pane closes the tab (unless pinned? Explicit pane close closes it).
        const nextTabs = state.tabs.filter((item) => item.id !== tabId);
        const nextPanes = { ...state.panes };
        delete nextPanes[paneId];
        const nextActiveTabId =
          state.activeTabId === tabId
            ? nextTabs[Math.min(tabIndex, nextTabs.length - 1)]?.id
            : state.activeTabId;
        set({
          tabs: nextTabs,
          panes: nextPanes,
          activeTabId: nextActiveTabId,
          renamingTabId: state.renamingTabId === tabId ? undefined : state.renamingTabId,
          searchPaneId: state.searchPaneId === paneId ? undefined : state.searchPaneId,
        });
        return sessionIds;
      }

      const nextPanes = { ...state.panes };
      delete nextPanes[paneId];
      const nextActivePaneId =
        tab.activePaneId === paneId
          ? (removed.fallbackPaneId ?? collectPaneIds(removed.nextRoot)[0])
          : tab.activePaneId;
      const nextZoomed = removed.nextRoot.kind === "pane" || tab.zoomedPaneId === paneId ? undefined : tab.zoomedPaneId;

      set({
        panes: nextPanes,
        tabs: state.tabs.map((item) =>
          item.id === tabId && item.kind === "terminal"
            ? {
                ...item,
                root: removed.nextRoot!,
                activePaneId: nextActivePaneId,
                zoomedPaneId: nextZoomed,
              }
            : item,
        ),
        searchPaneId: state.searchPaneId === paneId ? undefined : state.searchPaneId,
      });
      return sessionIds;
    },

    closeTab(tabId, options) {
      const state = get();
      const tabIndex = state.tabs.findIndex((item) => item.id === tabId);
      if (tabIndex < 0) return [];
      const tab = state.tabs[tabIndex];
      if (tab.pinned && !options?.includePinned) return [];

      const paneIds = tab.kind === "terminal" ? collectPaneIds(tab.root) : [];
      const sessionIds: string[] = [];
      const nextPanes = { ...state.panes };
      for (const paneId of paneIds) {
        const sessionId = nextPanes[paneId]?.sessionId;
        if (sessionId) sessionIds.push(sessionId);
        delete nextPanes[paneId];
      }

      const nextTabs = state.tabs.filter((item) => item.id !== tabId);
      const returnTab = tab.kind === "markdown" ? nextTabs.find((item) => item.id === tab.returnTabId) : undefined;
      const nextActiveTabId =
        state.activeTabId === tabId
          ? (returnTab ?? nextTabs[Math.min(tabIndex, nextTabs.length - 1)])?.id
          : state.activeTabId;

      set({
        tabs: nextTabs,
        panes: nextPanes,
        activeTabId: nextActiveTabId,
        renamingTabId: state.renamingTabId === tabId ? undefined : state.renamingTabId,
        searchPaneId:
          state.searchPaneId && paneIds.includes(state.searchPaneId)
            ? undefined
            : state.searchPaneId,
      });
      return sessionIds;
    },

    closeOtherTabs(keepTabId) {
      const state = get();
      const keep = state.tabs.find((item) => item.id === keepTabId);
      if (!keep) return [];

      const sessionIds: string[] = [];
      const nextPanes = { ...state.panes };
      const removedPaneIds = new Set<string>();
      const nextTabs: TerminalTabModel[] = [];

      for (const tab of state.tabs) {
        if (tab.id === keepTabId || tab.pinned) {
          nextTabs.push(tab);
          continue;
        }
        if (tab.kind !== "terminal") continue;
        for (const paneId of collectPaneIds(tab.root)) {
          removedPaneIds.add(paneId);
          const sessionId = nextPanes[paneId]?.sessionId;
          if (sessionId) sessionIds.push(sessionId);
          delete nextPanes[paneId];
        }
      }

      set({
        tabs: nextTabs,
        panes: nextPanes,
        activeTabId: keepTabId,
        renamingTabId:
          state.renamingTabId && nextTabs.some((t) => t.id === state.renamingTabId)
            ? state.renamingTabId
            : undefined,
        searchPaneId:
          state.searchPaneId && removedPaneIds.has(state.searchPaneId)
            ? undefined
            : state.searchPaneId,
      });
      return sessionIds;
    },

    togglePinTab(tabId) {
      set((state) => {
        const updated = state.tabs.map((tab) =>
          tab.id === tabId ? { ...tab, pinned: !tab.pinned } : tab,
        );
        return { tabs: sortPinnedFirst(updated) };
      });
    },

    setTabColor(tabId, color) {
      set((state) => ({
        tabs: state.tabs.map((tab) => (tab.id === tabId ? { ...tab, color } : tab)),
      }));
    },

    setTabAttention(tabId, attention) {
      const { tabs } = get();
      const target = tabs.find(tab => tab.id === tabId);
      if (!target || Boolean(target.attention) === attention) return;
      set({ tabs: tabs.map(tab => tab === target ? { ...tab, attention } : tab) });
    },

    setTabUnreadOutput(tabId, unreadOutput) {
      set((state) => {
        if (unreadOutput && state.activeTabId === tabId) return state;
        const target = state.tabs.find((tab) => tab.id === tabId);
        if (!target || Boolean(target.unreadOutput) === unreadOutput) return state;
        return {
          tabs: state.tabs.map((tab) =>
            tab.id === tabId ? { ...tab, unreadOutput } : tab,
          ),
        };
      });
    },

    setTabCustomTitle(tabId, title) {
      const trimmed = title.trim();
      set((state) => ({
        tabs: state.tabs.map((tab) =>
          tab.id === tabId ? { ...tab, customTitle: trimmed || undefined } : tab,
        ),
        renamingTabId: state.renamingTabId === tabId ? undefined : state.renamingTabId,
      }));
    },

    reorderTab(draggedTabId, targetTabId, position) {
      if (draggedTabId === targetTabId) return;
      set((state) => {
        const dragged = state.tabs.find((tab) => tab.id === draggedTabId);
        const target = state.tabs.find((tab) => tab.id === targetTabId);
        if (!dragged || !target || dragged.pinned !== target.pinned) return state;

        const remaining = state.tabs.filter((tab) => tab.id !== draggedTabId);
        const targetIndex = remaining.findIndex((tab) => tab.id === targetTabId);
        if (targetIndex < 0) return state;
        const insertIndex = position === "after" ? targetIndex + 1 : targetIndex;
        remaining.splice(insertIndex, 0, dragged);
        return { tabs: sortPinnedFirst(remaining) };
      });
    },

    setActivePane(tabId, paneId) {
      const { tabs } = get();
      const tab = tabs.find(item => item.id === tabId);
      if (tab?.kind !== "terminal" || tab.activePaneId === paneId || !containsPane(tab.root, paneId)) return;
      set({ tabs: tabs.map(item => item === tab ? { ...tab, activePaneId: paneId, zoomedPaneId: undefined } : item) });
    },

    focusAdjacentPane(direction, viewport) {
      const state = get();
      const tab = state.tabs.find((item) => item.id === state.activeTabId);
      if (tab?.kind !== "terminal" || tab.zoomedPaneId) return undefined;
      const nextPaneId = findAdjacentPane(tab.root, tab.activePaneId, direction, viewport);
      if (!nextPaneId) return undefined;
      set({
        tabs: state.tabs.map((item) =>
          item.id === tab.id && item.kind === "terminal" ? { ...item, activePaneId: nextPaneId } : item,
        ),
      });
      return nextPaneId;
    },

    toggleZoomPane(tabId, paneId) {
      const { tabs } = get();
      const tab = tabs.find(item => item.id === tabId);
      if (tab?.kind !== "terminal" || tab.root.kind === "pane" || !containsPane(tab.root, paneId)) return;
      const zoomedPaneId = tab.zoomedPaneId === paneId ? undefined : paneId;
      set({ tabs: tabs.map(item => item === tab ? { ...tab, activePaneId: paneId, zoomedPaneId } : item) });
    },

    setSplitRatio(tabId, splitId, ratio) {
      set((state) => ({
        tabs: state.tabs.map((tab) =>
          tab.id === tabId && tab.kind === "terminal"
            ? { ...tab, root: updateSplitRatioInTree(tab.root, splitId, ratio) }
            : tab,
        ),
      }));
    },

    updatePane(paneId, patch) {
      set((state) => {
        const existing = state.panes[paneId];
        if (!existing) return state;
        const changed = (Object.keys(patch) as (keyof TerminalPaneModel)[]).some(
          // OSC 9 creates a fresh object even for a repeated progress frame.
          // Compare its two observable fields to avoid rerendering every tab.
          (key) => key === "progress"
            ? existing.progress?.state !== patch.progress?.state || existing.progress?.value !== patch.progress?.value
            : !Object.is(existing[key], patch[key]),
        );
        if (!changed) return state;
        return {
          panes: {
            ...state.panes,
            [paneId]: { ...existing, ...patch },
          },
        };
      });
    },

    restartPane(paneId) {
      const existing = get().panes[paneId];
      if (!existing) return undefined;
      const oldSessionId = existing.sessionId;
      set((state) => ({
        panes: {
          ...state.panes,
          [paneId]: {
            ...existing,
            sessionId: undefined,
            status: "starting",
            connectionState: existing.sshHostId ? (existing.restored ? "connecting" : "reconnecting") : undefined,
            disconnectReason: undefined,
            restored: false,
            exitCode: undefined,
            exitSignal: undefined,
            errorCode: undefined,
            errorMessage: undefined,
            requestedCwd: existing.cwd ?? existing.requestedCwd,
            restartNonce: existing.restartNonce + 1,
            lastCommandExitCode: undefined,
          },
        },
      }));
      return oldSessionId;
    },

    restoreLayout(snapshot) {
      if (get().tabs.length > 0 || snapshot.tabs.length === 0) return false;
      const tabs = sortPinnedFirst(snapshot.tabs);
      set({
        tabs,
        activeTabId: snapshot.activeTabId ?? tabs[0]?.id,
        panes: snapshot.panes,
        renamingTabId: undefined,
        searchPaneId: undefined,
      });
      return true;
    },

    restoreDisconnectedPanesInTab(tabId) {
      const state = get();
      const tab = state.tabs.find((item) => item.id === tabId);
      if (tab?.kind !== "terminal") return;
      const paneIds = collectPaneIds(tab.root);
      let changed = false;
      const nextPanes = { ...state.panes };
      for (const paneId of paneIds) {
        const existing = nextPanes[paneId];
        if (!existing || existing.status !== "disconnected") continue;
        changed = true;
        nextPanes[paneId] = {
          ...existing,
          sessionId: undefined,
          status: "starting",
          connectionState: existing.sshHostId ? "connecting" : undefined,
          disconnectReason: undefined,
          restored: false,
          exitCode: undefined,
          exitSignal: undefined,
          errorCode: undefined,
          errorMessage: undefined,
          restartNonce: existing.restartNonce + 1,
        };
      }
      if (changed) {
        set({ panes: nextPanes });
      }
    },

    setRenamingTabId(tabId) {
      set({ renamingTabId: tabId });
    },

    tileOpenTerminals(tabIds, title) {
      const state = get();
      const requested = tabIds && new Set(tabIds);
      const sourceTabs = state.tabs.filter((tab) => (
        tab.kind === "terminal" && (!requested || requested.has(tab.id))
      ));
      const collectedPaneIds = new Set<string>();
      for (const tab of sourceTabs) {
        if (tab.kind !== "terminal") continue;
        for (const paneId of collectPaneIds(tab.root)) {
          if (state.panes[paneId]) collectedPaneIds.add(paneId);
        }
      }
      if (collectedPaneIds.size < 2) return undefined;
      const previous = sourceTabs.find(tab => tab.id === state.activeTabId);
      const tiledPaneIds = [...collectedPaneIds].slice(0, 16);
      // When the grid is capped, the user's current shell still owns input.
      if (previous?.kind === "terminal" && !tiledPaneIds.includes(previous.activePaneId)
        && collectedPaneIds.has(previous.activePaneId)) {
        tiledPaneIds[tiledPaneIds.length - 1] = previous.activePaneId;
      }
      const tiledSet = new Set(tiledPaneIds);
      const root = buildTiledSplitTree(tiledPaneIds, () => makeId("split"));
      if (!root) return undefined;

      const tiledTabId = makeId("term");
      const newTab: TerminalTabModel = {
        kind: "terminal",
        id: tiledTabId,
        customTitle: title?.trim() || `Tiled (${tiledPaneIds.length})`,
        pinned: false,
        color: "none",
        root,
        activePaneId: previous?.kind === "terminal" && tiledSet.has(previous.activePaneId)
          ? previous.activePaneId : tiledPaneIds[0],
        createdAt: Date.now(),
      };

      const remainingTabs: TerminalTabModel[] = [];
      const replaced = new Set<string>();
      for (const tab of state.tabs) {
        const nextRoot = tab.kind === "terminal" ? excludePanes(tab.root, tiledSet) : null;
        if (tab.kind !== "terminal" || nextRoot === tab.root) {
          remainingTabs.push(tab);
          continue;
        }
        if (tab.pinned) newTab.pinned = true;
        if (!nextRoot) {
          replaced.add(tab.id);
          continue;
        }
        remainingTabs.push({
          ...tab,
          root: nextRoot,
          activePaneId: tiledSet.has(tab.activePaneId) ? collectPaneIds(nextRoot)[0] : tab.activePaneId,
          zoomedPaneId: nextRoot.kind === "split" && tab.zoomedPaneId && !tiledSet.has(tab.zoomedPaneId)
            ? tab.zoomedPaneId : undefined,
        });
      }
      const tabs = remainingTabs.map(tab => tab.kind === "markdown" && replaced.has(tab.returnTabId)
        ? { ...tab, returnTabId: tiledTabId } : tab);
      set({
        tabs: sortPinnedFirst([...tabs, newTab]),
        activeTabId: tiledTabId,
        renamingTabId: undefined,
        searchPaneId: undefined,
      });
      return tiledTabId;
    },

    setSearchPaneId(paneId) {
      set({ searchPaneId: paneId });
    },
  }));
}

export type TerminalStore = ReturnType<typeof createTerminalStore>;

export function useTerminalStore<T>(
  store: TerminalStore,
  selector: (state: TerminalWorkspaceState) => T,
): T {
  return useStore(store, selector);
}
