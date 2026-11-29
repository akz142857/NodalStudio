import type { NoteStatus } from "./CodeFileReview";

export type TabGroupColor = "blue" | "purple" | "green" | "amber" | "red";

export const TAB_GROUP_COLORS: readonly TabGroupColor[] = ["blue", "purple", "green", "amber", "red"];

export interface CodeTabGroup {
  id: string;
  name: string;
  color: TabGroupColor;
  collapsed: boolean;
}

export interface CodeTabState {
  tabs: string[];
  pinned: string[];
  previewTab?: string;
  groups: CodeTabGroup[];
  tabGroupByPath: Record<string, string>;
  previewMode: boolean;
}

export interface TabReviewStatusInfo {
  staged?: boolean;
  reviewStatus?: NoteStatus;
  hasErrors?: boolean;
  hasWarnings?: boolean;
  hasNote?: boolean;
}

export interface DisambiguatedLabel {
  basename: string;
  disambiguator?: string;
}

export type TabBarSegment =
  | { kind: "tab"; path: string }
  | { kind: "group"; group: CodeTabGroup; paths: string[] };

export interface TabBarLayout {
  pinnedPaths: string[];
  segments: TabBarSegment[];
}

export const PREVIEW_MODE_STORAGE_KEY = "nodalstudio:code-review:preview-tab";

export function loadPreviewModePreference(): boolean {
  try {
    const raw = localStorage.getItem(PREVIEW_MODE_STORAGE_KEY);
    if (raw === "false") return false;
    if (raw === "true") return true;
  } catch {
    // ignore storage failures
  }
  return true;
}

export function savePreviewModePreference(enabled: boolean): void {
  try {
    localStorage.setItem(PREVIEW_MODE_STORAGE_KEY, String(enabled));
  } catch {
    // ignore storage failures
  }
}

export function createInitialTabState(tabs: string[] = [], previewMode = true): CodeTabState {
  return {
    tabs,
    pinned: [],
    previewTab: undefined,
    groups: [],
    tabGroupByPath: {},
    previewMode,
  };
}

export function normalizePath(path: string): string {
  return path.replaceAll("\\", "/");
}

export function pathBasename(path: string): string {
  const clean = normalizePath(path);
  return clean.split("/").at(-1) ?? clean;
}

/**
 * Computes minimal distinguishing parent folder suffixes when two or more open tabs
 * share the same basename (e.g. `ai-context/src` vs `src-tauri/src` for `discovery.rs`).
 */
export function disambiguateTabLabels(
  entries: readonly { key: string; displayPath: string }[],
): Map<string, DisambiguatedLabel> {
  const result = new Map<string, DisambiguatedLabel>();
  const byName = new Map<string, { key: string; segments: string[]; basename: string }[]>();

  for (const entry of entries) {
    const normalized = normalizePath(entry.displayPath);
    const segments = normalized.split("/").filter(Boolean);
    const basename = segments.at(-1) ?? entry.displayPath;
    const list = byName.get(basename) ?? [];
    list.push({ key: entry.key, segments, basename });
    byName.set(basename, list);
  }

  for (const group of byName.values()) {
    if (group.length === 1) {
      result.set(group[0].key, { basename: group[0].basename });
      continue;
    }
    const parents = group.map((item) => item.segments.slice(0, -1));
    for (let index = 0; index < group.length; index++) {
      const item = group[index];
      const ownParents = parents[index];
      if (!ownParents.length) {
        result.set(item.key, { basename: item.basename });
        continue;
      }
      // Find the shortest suffix of ownParents that uniquely identifies this path among siblings.
      let chosen = ownParents.join("/");
      for (let depth = 1; depth <= ownParents.length; depth++) {
        const candidate = ownParents.slice(-depth).join("/");
        const collision = parents.some((other, otherIndex) =>
          otherIndex !== index && other.slice(-depth).join("/") === candidate);
        if (!collision) {
          chosen = candidate;
          break;
        }
      }
      result.set(item.key, { basename: item.basename, disambiguator: chosen });
    }
  }
  return result;
}

function pruneGroups(state: CodeTabState): CodeTabState {
  const openSet = new Set(state.tabs);
  const pinnedSet = new Set(state.pinned.filter((p) => openSet.has(p)));
  const tabGroupByPath: Record<string, string> = {};
  const usedGroupIds = new Set<string>();
  const validGroupIds = new Set(state.groups.map((g) => g.id));

  for (const [path, groupId] of Object.entries(state.tabGroupByPath)) {
    if (openSet.has(path) && !pinnedSet.has(path) && validGroupIds.has(groupId)) {
      tabGroupByPath[path] = groupId;
      usedGroupIds.add(groupId);
    }
  }

  const groups = state.groups.filter((g) => usedGroupIds.has(g.id));
  const previewTab = state.previewTab && openSet.has(state.previewTab) && !pinnedSet.has(state.previewTab)
    ? state.previewTab
    : undefined;

  return {
    ...state,
    pinned: state.pinned.filter((p) => pinnedSet.has(p)),
    previewTab,
    groups,
    tabGroupByPath,
  };
}

export function openTabInState(
  state: CodeTabState,
  path: string,
  options?: { preview?: boolean },
): CodeTabState {
  const wantPreview = Boolean(options?.preview && state.previewMode && !path.startsWith("\0"));
  if (state.tabs.includes(path)) {
    const groupId = state.tabGroupByPath[path];
    const groups = groupId
      ? state.groups.map((g) => g.id === groupId && g.collapsed ? { ...g, collapsed: false } : g)
      : state.groups;
    const previewTab = !wantPreview && state.previewTab === path ? undefined : state.previewTab;
    if (groups === state.groups && previewTab === state.previewTab) return state;
    return { ...state, groups, previewTab };
  }

  if (wantPreview && state.previewTab && state.tabs.includes(state.previewTab) && !state.pinned.includes(state.previewTab)) {
    const replaced = state.previewTab;
    const tabs = state.tabs.map((item) => item === replaced ? path : item);
    const tabGroupByPath = { ...state.tabGroupByPath };
    delete tabGroupByPath[replaced];
    return pruneGroups({ ...state, tabs, previewTab: path, tabGroupByPath });
  }

  return {
    ...state,
    tabs: [...state.tabs, path],
    previewTab: wantPreview ? path : state.previewTab,
  };
}

export function promotePreviewTab(state: CodeTabState, path: string): CodeTabState {
  if (state.previewTab !== path) return state;
  return { ...state, previewTab: undefined };
}

export function togglePinTab(state: CodeTabState, path: string): CodeTabState {
  if (!state.tabs.includes(path)) return state;
  const isPinned = state.pinned.includes(path);
  if (isPinned) {
    return { ...state, pinned: state.pinned.filter((p) => p !== path) };
  }
  const tabGroupByPath = { ...state.tabGroupByPath };
  delete tabGroupByPath[path];
  return pruneGroups({
    ...state,
    pinned: [...state.pinned, path],
    previewTab: state.previewTab === path ? undefined : state.previewTab,
    tabGroupByPath,
  });
}

export function closeTabsInState(
  state: CodeTabState,
  pathsToClose: readonly string[],
  options?: { includePinned?: boolean },
): { nextState: CodeTabState; closedPaths: string[] } {
  const includePinned = options?.includePinned ?? true;
  const pinnedSet = new Set(state.pinned);
  const closeSet = new Set(pathsToClose.filter((p) => includePinned || !pinnedSet.has(p)));
  const closedPaths = state.tabs.filter((t) => closeSet.has(t));
  if (!closedPaths.length) return { nextState: state, closedPaths: [] };
  const tabs = state.tabs.filter((t) => !closeSet.has(t));
  return {
    nextState: pruneGroups({ ...state, tabs }),
    closedPaths,
  };
}

export function createTabGroup(
  state: CodeTabState,
  name: string,
  color: TabGroupColor,
  memberPaths: readonly string[],
): { nextState: CodeTabState; group?: CodeTabGroup } {
  const trimmed = name.trim();
  const validMembers = memberPaths.filter((p) => state.tabs.includes(p) && !state.pinned.includes(p));
  if (!trimmed || !validMembers.length) return { nextState: state };
  const id = `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const group: CodeTabGroup = { id, name: trimmed, color, collapsed: false };
  const tabGroupByPath = { ...state.tabGroupByPath };
  for (const path of validMembers) tabGroupByPath[path] = id;
  const previewTab = state.previewTab && validMembers.includes(state.previewTab) ? undefined : state.previewTab;
  return {
    nextState: pruneGroups({
      ...state,
      groups: [...state.groups, group],
      tabGroupByPath,
      previewTab,
    }),
    group,
  };
}

export function assignTabToGroup(state: CodeTabState, path: string, groupId: string | undefined): CodeTabState {
  if (!state.tabs.includes(path) || state.pinned.includes(path)) return state;
  const tabGroupByPath = { ...state.tabGroupByPath };
  if (groupId && state.groups.some((g) => g.id === groupId)) {
    tabGroupByPath[path] = groupId;
  } else {
    delete tabGroupByPath[path];
  }
  const previewTab = groupId && state.previewTab === path ? undefined : state.previewTab;
  return pruneGroups({ ...state, tabGroupByPath, previewTab });
}

export function toggleGroupCollapsed(state: CodeTabState, groupId: string): CodeTabState {
  return {
    ...state,
    groups: state.groups.map((g) => g.id === groupId ? { ...g, collapsed: !g.collapsed } : g),
  };
}

export function updateTabGroup(
  state: CodeTabState,
  groupId: string,
  patch: Partial<Pick<CodeTabGroup, "name" | "color">>,
): CodeTabState {
  return {
    ...state,
    groups: state.groups.map((g) => g.id === groupId ? {
      ...g,
      name: patch.name !== undefined ? (patch.name.trim() || g.name) : g.name,
      color: patch.color ?? g.color,
    } : g),
  };
}

export function ungroupTabGroup(state: CodeTabState, groupId: string): CodeTabState {
  const tabGroupByPath = { ...state.tabGroupByPath };
  for (const [path, assigned] of Object.entries(tabGroupByPath)) {
    if (assigned === groupId) delete tabGroupByPath[path];
  }
  return pruneGroups({
    ...state,
    groups: state.groups.filter((g) => g.id !== groupId),
    tabGroupByPath,
  });
}

export function ungroupAllTabs(state: CodeTabState): CodeTabState {
  return { ...state, groups: [], tabGroupByPath: {} };
}

function moduleFolderLabel(path: string, rootLabel: string): string {
  const segments = normalizePath(path).split("/").filter(Boolean);
  if (segments.length <= 1) return rootLabel;
  if (segments[0] === "crates" && segments.length >= 2) return segments[1];
  if (segments[0] === "apps" && segments[1] === "desktop") return "desktop";
  if (segments[0] === "apps" && segments[1] === "frontend" && segments[2] === "src" && segments.length >= 5) {
    return segments[4];
  }
  return segments[segments.length - 2];
}

/** Auto-groups unpinned tabs by their logical module/folder (groups with >= 2 tabs, or all when >= 3 tabs exist). */
export function autoGroupTabsByFolder(state: CodeTabState, rootLabel: string): CodeTabState {
  const pinnedSet = new Set(state.pinned);
  const buckets = new Map<string, string[]>();
  for (const path of state.tabs) {
    if (pinnedSet.has(path) || path.startsWith("\0")) continue;
    const label = moduleFolderLabel(path, rootLabel);
    const list = buckets.get(label) ?? [];
    list.push(path);
    buckets.set(label, list);
  }
  const groups: CodeTabGroup[] = [];
  const tabGroupByPath: Record<string, string> = {};
  let colorIndex = 0;
  for (const [label, paths] of buckets) {
    if (paths.length < 2 && buckets.size > 1) continue;
    const id = `auto_dir_${label}`;
    groups.push({ id, name: label, color: TAB_GROUP_COLORS[colorIndex % TAB_GROUP_COLORS.length], collapsed: false });
    for (const p of paths) tabGroupByPath[p] = id;
    colorIndex += 1;
  }
  if (!groups.length) return state;
  return pruneGroups({ ...state, groups, tabGroupByPath, previewTab: undefined });
}

export interface RoleGroupLabels {
  source: string;
  tests: string;
  styles: string;
  docs: string;
}

function classifyRole(path: string): keyof RoleGroupLabels {
  const lower = normalizePath(path).toLocaleLowerCase();
  if (/(?:^|\/)tests?\/|\.(?:test|spec)\.[a-z]+$|_tests?\.[a-z]+$/i.test(lower)) return "tests";
  if (/\.(?:css|scss|less)$|(?:^|\/)i18n\/messages\//i.test(lower)) return "styles";
  if (/\.(?:md|txt|json|toml|ya?ml|lock)$/i.test(lower)) return "docs";
  return "source";
}

const ROLE_COLORS: Record<keyof RoleGroupLabels, TabGroupColor> = {
  source: "blue",
  tests: "green",
  styles: "purple",
  docs: "amber",
};

/** Auto-groups unpinned tabs by Code Review role: Source, Tests, Styles & Copy, Docs & Config. */
export function autoGroupTabsByRole(state: CodeTabState, labels: RoleGroupLabels): CodeTabState {
  const pinnedSet = new Set(state.pinned);
  const buckets = new Map<keyof RoleGroupLabels, string[]>();
  for (const path of state.tabs) {
    if (pinnedSet.has(path) || path.startsWith("\0")) continue;
    const role = classifyRole(path);
    const list = buckets.get(role) ?? [];
    list.push(path);
    buckets.set(role, list);
  }
  const order: (keyof RoleGroupLabels)[] = ["source", "tests", "styles", "docs"];
  const groups: CodeTabGroup[] = [];
  const tabGroupByPath: Record<string, string> = {};
  for (const role of order) {
    const paths = buckets.get(role);
    if (!paths?.length) continue;
    const id = `auto_role_${role}`;
    groups.push({ id, name: labels[role], color: ROLE_COLORS[role], collapsed: false });
    for (const p of paths) tabGroupByPath[p] = id;
  }
  if (!groups.length) return state;
  return pruneGroups({ ...state, groups, tabGroupByPath, previewTab: undefined });
}

/**
 * Builds visual layout: pinned tabs fixed at left, unpinned tabs organized into contiguous
 * Chrome-style collapsible groups and standalone tabs in their first-seen order.
 */
export function buildTabBarLayout(state: CodeTabState): TabBarLayout {
  const openSet = new Set(state.tabs);
  const pinnedPaths = state.pinned.filter((p) => openSet.has(p));
  const pinnedSet = new Set(pinnedPaths);
  const groupById = new Map(state.groups.map((g) => [g.id, g]));
  const emittedGroups = new Set<string>();
  const segments: TabBarSegment[] = [];

  for (const path of state.tabs) {
    if (pinnedSet.has(path)) continue;
    const groupId = state.tabGroupByPath[path];
    const group = groupId ? groupById.get(groupId) : undefined;
    if (!group) {
      segments.push({ kind: "tab", path });
      continue;
    }
    if (emittedGroups.has(group.id)) continue;
    emittedGroups.add(group.id);
    const members = state.tabs.filter((candidate) => !pinnedSet.has(candidate) && state.tabGroupByPath[candidate] === group.id);
    if (members.length) {
      segments.push({ kind: "group", group, paths: members });
    }
  }
  return { pinnedPaths, segments };
}

/** Returns tabs in visual order (pinned first, then unpinned/grouped order) for Ctrl+Tab / arrow navigation. */
export function visualTabOrder(state: CodeTabState): string[] {
  const layout = buildTabBarLayout(state);
  const ordered: string[] = [...layout.pinnedPaths];
  for (const segment of layout.segments) {
    if (segment.kind === "tab") ordered.push(segment.path);
    else ordered.push(...segment.paths);
  }
  return ordered;
}
