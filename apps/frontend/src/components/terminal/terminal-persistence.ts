import { collectPaneIds } from "./terminal-tree";
import {
  TERMINAL_TAB_COLORS,
  type SplitNode,
  type TerminalPaneModel,
  type TerminalSessionTab,
  type TerminalTabColor,
  type TerminalTabModel,
} from "./terminal-types";

export const TERMINAL_WORKSPACE_LAYOUT_KEY = "nodalstudio:terminal:workspace-layout-v1";
const CURRENT_VERSION = 1;
const MAX_PERSISTED_TABS = 32;
const MAX_PERSISTED_PANES = 64;

interface PersistedPaneIntent {
  paneId: string;
  kind: "local" | "ssh";
  requestedCwd?: string;
  requestedRelativePath?: string;
  requestedShell?: string;
  sshHostId?: string;
  sshHostName?: string;
  shellName: string;
}

interface PersistedTabIntent {
  id: string;
  customTitle?: string;
  pinned: boolean;
  color: TerminalTabColor;
  root: SplitNode;
  activePaneId: string;
  zoomedPaneId?: string;
}

export interface PersistedTerminalWorkspaceV1 {
  version: 1;
  activeTabId?: string;
  tabs: PersistedTabIntent[];
  panes: Record<string, PersistedPaneIntent>;
}

export interface HydratedTerminalWorkspace {
  tabs: TerminalSessionTab[];
  activeTabId?: string;
  panes: Record<string, TerminalPaneModel>;
}

const VALID_COLORS = new Set<string>(TERMINAL_TAB_COLORS);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Sanitizes a split tree while enforcing two global structural invariants:
 * 1. Every `paneId` appears at most once across the entire workspace (`claimedPaneIds`).
 * 2. Every `splitId` appears at most once across the entire workspace (`claimedSplitIds`).
 */
function sanitizeSplitNode(
  node: unknown,
  validPaneIds: Set<string>,
  claimedPaneIds: Set<string>,
  claimedSplitIds: Set<string>,
  depth = 0,
): SplitNode | undefined {
  if (!node || typeof node !== "object" || depth > 16) return undefined;
  const candidate = node as Record<string, unknown>;
  if (candidate.kind === "pane") {
    if (
      !isNonEmptyString(candidate.paneId)
      || !validPaneIds.has(candidate.paneId)
      || claimedPaneIds.has(candidate.paneId)
    ) {
      return undefined;
    }
    claimedPaneIds.add(candidate.paneId);
    return { kind: "pane", paneId: candidate.paneId };
  }
  if (candidate.kind === "split") {
    const direction = candidate.direction === "horizontal" || candidate.direction === "vertical"
      ? candidate.direction
      : undefined;
    if (!direction || !isNonEmptyString(candidate.splitId) || claimedSplitIds.has(candidate.splitId)) {
      return undefined;
    }
    const first = sanitizeSplitNode(candidate.first, validPaneIds, claimedPaneIds, claimedSplitIds, depth + 1);
    const second = sanitizeSplitNode(candidate.second, validPaneIds, claimedPaneIds, claimedSplitIds, depth + 1);
    if (!first && !second) return undefined;
    if (!first) return second;
    if (!second) return first;
    claimedSplitIds.add(candidate.splitId);
    const rawRatio = typeof candidate.ratio === "number" && Number.isFinite(candidate.ratio)
      ? candidate.ratio
      : 0.5;
    const ratio = Math.min(0.85, Math.max(0.15, rawRatio));
    return {
      kind: "split",
      splitId: candidate.splitId,
      direction,
      ratio,
      first,
      second,
    };
  }
  return undefined;
}

/**
 * Extracts only layout geometry and non-sensitive session intent.
 * Never persists scrollback, environment variables, credentials, or markdown previews.
 */
export function serializeTerminalWorkspaceLayout(state: {
  tabs: TerminalTabModel[];
  activeTabId?: string;
  panes: Record<string, TerminalPaneModel>;
}): PersistedTerminalWorkspaceV1 | null {
  const sessionTabs = state.tabs
    .filter((tab): tab is TerminalSessionTab => tab.kind === "terminal")
    .slice(0, MAX_PERSISTED_TABS);

  if (sessionTabs.length === 0) return null;

  const panes: Record<string, PersistedPaneIntent> = {};
  const tabs: PersistedTabIntent[] = [];
  const claimedPaneIds = new Set<string>();
  const claimedSplitIds = new Set<string>();
  let paneCount = 0;

  for (const tab of sessionTabs) {
    const tabPaneIds = collectPaneIds(tab.root);
    const validForTab = new Set<string>();
    for (const paneId of tabPaneIds) {
      if (paneCount >= MAX_PERSISTED_PANES) break;
      if (claimedPaneIds.has(paneId)) continue;
      const pane = state.panes[paneId];
      if (!pane) continue;
      validForTab.add(paneId);
      paneCount += 1;
    }
    const sanitizedRoot = sanitizeSplitNode(tab.root, validForTab, claimedPaneIds, claimedSplitIds);
    if (!sanitizedRoot) continue;
    const livePaneIds = collectPaneIds(sanitizedRoot);
    for (const paneId of livePaneIds) {
      const pane = state.panes[paneId];
      if (!pane) continue;
      const isRemote = Boolean(pane.sshHostId);
      panes[paneId] = {
        paneId,
        kind: isRemote ? "ssh" : "local",
        requestedCwd: isRemote ? undefined : (pane.cwd ?? pane.requestedCwd),
        requestedRelativePath: isRemote ? undefined : pane.requestedRelativePath,
        requestedShell: isRemote ? undefined : pane.requestedShell,
        sshHostId: isRemote ? pane.sshHostId : undefined,
        sshHostName: isRemote ? pane.sshHostName : undefined,
        shellName: pane.shellName || (isRemote ? pane.sshHostName ?? "SSH" : "shell"),
      };
    }
    const activePaneId = livePaneIds.includes(tab.activePaneId) ? tab.activePaneId : livePaneIds[0];
    const zoomedPaneId = tab.zoomedPaneId && livePaneIds.includes(tab.zoomedPaneId) ? tab.zoomedPaneId : undefined;
    tabs.push({
      id: tab.id,
      customTitle: tab.customTitle,
      pinned: Boolean(tab.pinned),
      color: VALID_COLORS.has(tab.color) ? tab.color : "none",
      root: sanitizedRoot,
      activePaneId,
      zoomedPaneId,
    });
  }

  if (tabs.length === 0) return null;
  const activeTabId = tabs.some((tab) => tab.id === state.activeTabId) ? state.activeTabId : tabs[0].id;
  return {
    version: CURRENT_VERSION,
    activeTabId,
    tabs,
    panes,
  };
}

export function hydrateTerminalWorkspaceLayout(raw: unknown): HydratedTerminalWorkspace | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Partial<PersistedTerminalWorkspaceV1>;
  if (data.version !== CURRENT_VERSION || !Array.isArray(data.tabs) || !data.panes || typeof data.panes !== "object") {
    return null;
  }

  const rawPanes = data.panes as Record<string, unknown>;
  const validPaneMap = new Map<string, PersistedPaneIntent>();
  for (const [paneId, entry] of Object.entries(rawPanes)) {
    if (validPaneMap.size >= MAX_PERSISTED_PANES) break;
    if (!isNonEmptyString(paneId) || !entry || typeof entry !== "object") continue;
    const item = entry as Partial<PersistedPaneIntent>;
    const kind = item.kind === "ssh" && isNonEmptyString(item.sshHostId) ? "ssh" : "local";
    validPaneMap.set(paneId, {
      paneId,
      kind,
      requestedCwd: kind === "local" && isNonEmptyString(item.requestedCwd) ? item.requestedCwd : undefined,
      requestedRelativePath: kind === "local" && isNonEmptyString(item.requestedRelativePath)
        ? item.requestedRelativePath
        : undefined,
      requestedShell: kind === "local" && isNonEmptyString(item.requestedShell) ? item.requestedShell : undefined,
      sshHostId: kind === "ssh" ? item.sshHostId : undefined,
      sshHostName: kind === "ssh" && isNonEmptyString(item.sshHostName) ? item.sshHostName : undefined,
      shellName: isNonEmptyString(item.shellName)
        ? item.shellName
        : (kind === "ssh" ? (item.sshHostName ?? "SSH") : "shell"),
    });
  }

  const validPaneIds = new Set(validPaneMap.keys());
  const claimedPaneIds = new Set<string>();
  const claimedSplitIds = new Set<string>();
  const tabs: TerminalSessionTab[] = [];
  const panes: Record<string, TerminalPaneModel> = {};
  const sshCounters = new Map<string, number>();
  const seenTabIds = new Set<string>();
  const now = Date.now();

  for (const rawTab of data.tabs.slice(0, MAX_PERSISTED_TABS)) {
    if (!rawTab || typeof rawTab !== "object") continue;
    const tabItem = rawTab as Partial<PersistedTabIntent>;
    if (!isNonEmptyString(tabItem.id) || seenTabIds.has(tabItem.id)) continue;
    const root = sanitizeSplitNode(tabItem.root, validPaneIds, claimedPaneIds, claimedSplitIds);
    if (!root) continue;
    const tabPaneIds = collectPaneIds(root);
    if (tabPaneIds.length === 0) continue;

    seenTabIds.add(tabItem.id);
    const activePaneId = isNonEmptyString(tabItem.activePaneId) && tabPaneIds.includes(tabItem.activePaneId)
      ? tabItem.activePaneId
      : tabPaneIds[0];
    const zoomedPaneId = isNonEmptyString(tabItem.zoomedPaneId) && tabPaneIds.includes(tabItem.zoomedPaneId)
      ? tabItem.zoomedPaneId
      : undefined;

    for (const paneId of tabPaneIds) {
      const intent = validPaneMap.get(paneId);
      if (!intent) continue;
      let sshSessionNumber: number | undefined;
      if (intent.sshHostId) {
        sshSessionNumber = (sshCounters.get(intent.sshHostId) ?? 0) + 1;
        sshCounters.set(intent.sshHostId, sshSessionNumber);
      }
      panes[paneId] = {
        paneId,
        requestedCwd: intent.requestedCwd,
        requestedRelativePath: intent.requestedRelativePath,
        requestedShell: intent.requestedShell,
        sshHostId: intent.sshHostId,
        sshHostName: intent.sshHostName,
        sshSessionNumber,
        shellName: intent.shellName,
        sessionKind: intent.sshHostId ? "ssh" : undefined,
        status: "disconnected",
        connectionState: intent.sshHostId ? "disconnected" : undefined,
        disconnectReason: "restored",
        restored: true,
        restartNonce: 0,
      };
    }

    tabs.push({
      kind: "terminal",
      id: tabItem.id,
      customTitle: isNonEmptyString(tabItem.customTitle) ? tabItem.customTitle : undefined,
      pinned: Boolean(tabItem.pinned),
      color: typeof tabItem.color === "string" && VALID_COLORS.has(tabItem.color)
        ? tabItem.color
        : "none",
      createdAt: now,
      root,
      activePaneId,
      zoomedPaneId,
    });
  }

  if (tabs.length === 0) return null;
  const activeTabId = isNonEmptyString(data.activeTabId) && tabs.some((tab) => tab.id === data.activeTabId)
    ? data.activeTabId
    : tabs[0].id;
  return { tabs, activeTabId, panes };
}

export function loadTerminalWorkspaceLayout(): HydratedTerminalWorkspace | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(TERMINAL_WORKSPACE_LAYOUT_KEY);
    if (!raw) return null;
    return hydrateTerminalWorkspaceLayout(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Serializes and writes only when the canonical JSON actually changed,
 * preventing synchronous `localStorage` disk flushes on unrelated store updates
 * (e.g. OSC progress bars, titles, exit codes, or search toggles).
 */
export function saveTerminalWorkspaceLayout(
  state: {
    tabs: TerminalTabModel[];
    activeTabId?: string;
    panes: Record<string, TerminalPaneModel>;
  },
  previousJson?: string | null,
): string | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return previousJson ?? null;
    const serialized = serializeTerminalWorkspaceLayout(state);
    if (!serialized) {
      if (previousJson !== null) {
        window.localStorage.removeItem(TERMINAL_WORKSPACE_LAYOUT_KEY);
      }
      return null;
    }
    const nextJson = JSON.stringify(serialized);
    if (nextJson !== previousJson) {
      window.localStorage.setItem(TERMINAL_WORKSPACE_LAYOUT_KEY, nextJson);
    }
    return nextJson;
  } catch {
    return previousJson ?? null;
  }
}

export function clearSavedTerminalWorkspaceLayout(): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.removeItem(TERMINAL_WORKSPACE_LAYOUT_KEY);
  } catch {
    // ignore
  }
}
