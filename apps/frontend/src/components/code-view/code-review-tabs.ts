import { workspaceStorage } from "../../platform/workspace-storage";
import { isKeyboardComposing } from "../keyboard-composition";
import type { NoteStatus } from "./CodeFileReview";
import { syncWorkspaceRecordInBackground } from "../../platform/workspace-records";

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

export type TabDropTarget =
  | { kind: "pinned"; targetPath: string; position: "before" | "after" }
  | { kind: "tab"; targetPath: string; position: "before" | "after"; groupId?: string }
  | { kind: "group-pill"; groupId: string }
  | { kind: "group-edge"; groupId: string; position: "before" | "after" }
  | { kind: "rail-start" }
  | { kind: "rail-end" };

export const PREVIEW_MODE_STORAGE_KEY = "nodalstudio:code-review:preview-tab";

export function controlTabDirection(event: KeyboardEvent, count: number) {
  if (count < 2 || event.key !== "Tab" || !event.ctrlKey || event.altKey || event.metaKey ||
    event.defaultPrevented || isKeyboardComposing(event)) return 0;
  return event.shiftKey ? -1 : 1;
}

export function loadPreviewModePreference(): boolean {
  try {
    const raw = workspaceStorage.getItem(PREVIEW_MODE_STORAGE_KEY);
    if (raw === "false") return false;
    if (raw === "true") return true;
  } catch {
    // ignore storage failures
  }
  return true;
}

export function savePreviewModePreference(enabled: boolean): void {
  try {
    workspaceStorage.setItem(PREVIEW_MODE_STORAGE_KEY, String(enabled));
    syncWorkspaceRecordInBackground({
      entityType: "user_preference",
      scopeKey: "global",
      recordKey: PREVIEW_MODE_STORAGE_KEY,
      payloadJson: JSON.stringify({ value: String(enabled) }),
    });
  } catch {
    // ignore storage failures
  }
}

// File names (including "__proto__" and "constructor") are opaque keys.
function pathGroups(source?: Record<string, string>): Record<string, string> {
  return Object.assign(Object.create(null) as Record<string, string>, source);
}

export function createInitialTabState(tabs: string[] = [], previewMode = true): CodeTabState {
  return {
    tabs,
    pinned: [],
    previewTab: undefined,
    groups: [],
    tabGroupByPath: pathGroups(),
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
    // Walk parents from the filename out. Each node counts one suffix,
    // without materializing every longer prefix of a deep path.
    type Suffix = { count: number; parents: Map<string, Suffix> };
    const root: Suffix = { count: 0, parents: new Map() };
    for (const { segments } of group) {
      let node = root;
      for (let start = segments.length - 2; start >= 0; start--) {
        const part = segments[start];
        let parent = node.parents.get(part);
        if (!parent) {
          parent = { count: 0, parents: new Map() };
          node.parents.set(part, parent);
        }
        parent.count++;
        node = parent;
      }
    }
    for (const { key, segments, basename } of group) {
      let node = root;
      let start = segments.length - 1;
      while (start > 0) {
        node = node.parents.get(segments[--start])!;
        if (node.count === 1) break;
      }
      const suffix = segments.slice(start, -1).join("/");
      result.set(key, suffix ? { basename, disambiguator: suffix } : { basename });
    }
  }
  return result;
}

function pruneGroups(state: CodeTabState): CodeTabState {
  const openSet = new Set(state.tabs);
  const pinnedSet = new Set(state.pinned.filter((p) => openSet.has(p)));
  const tabGroupByPath = pathGroups();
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

// Only restore layout metadata for files the current workspace actually opened.
export function restoreFileTabLayout(state: CodeTabState, saved?: Partial<CodeTabState>): CodeTabState {
  if (!saved) return state;
  const groups = Array.isArray(saved.groups) ? saved.groups.filter((group) =>
    group && typeof group.id === "string" && typeof group.name === "string"
    && TAB_GROUP_COLORS.includes(group.color) && typeof group.collapsed === "boolean") : [];
  const pinned = Array.isArray(saved.pinned) ? [...new Set(saved.pinned)] : [];
  return pruneGroups({ ...state, pinned, groups,
    tabGroupByPath: pathGroups(saved.tabGroupByPath ?? {}),
  });
}

export function renameFileTabs(state: CodeTabState, rename: (key: string) => string): CodeTabState {
  return {
    ...state,
    tabs: state.tabs.map(rename),
    pinned: state.pinned.map(rename),
    previewTab: state.previewTab ? rename(state.previewTab) : undefined,
    tabGroupByPath: pathGroups(Object.fromEntries(
      Object.entries(state.tabGroupByPath).map(([path, id]) => [rename(path), id]),
    )),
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
    const tabGroupByPath = pathGroups(state.tabGroupByPath);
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
  const tabGroupByPath = pathGroups(state.tabGroupByPath);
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

export function closeFileTabs(
  state: CodeTabState,
  active: string | undefined,
  paths: readonly string[],
  options?: { includePinned?: boolean },
) {
  const { nextState, closedPaths } = closeTabsInState(state, paths, options);
  const closingActive = active !== undefined && closedPaths.includes(active);
  if (!closingActive) return { closedPaths, closingActive, next: active, finalState: nextState };
  const remaining = visualTabOrder(nextState);
  const next = remaining[Math.min(visualTabOrder(state).indexOf(active), remaining.length - 1)];
  return { closedPaths, closingActive, next, finalState: next ? openTabInState(nextState, next) : nextState };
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
  const tabGroupByPath = pathGroups(state.tabGroupByPath);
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
  const tabGroupByPath = pathGroups(state.tabGroupByPath);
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
  const tabGroupByPath = pathGroups(state.tabGroupByPath);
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
  return { ...state, groups: [], tabGroupByPath: pathGroups() };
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
  const tabGroupByPath = pathGroups();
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
  const tabGroupByPath = pathGroups();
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
  const membersByGroup = new Map<string, string[]>();
  const segments: TabBarSegment[] = [];

  for (const path of state.tabs) {
    if (pinnedSet.has(path)) continue;
    const groupId = state.tabGroupByPath[path];
    const group = groupId ? groupById.get(groupId) : undefined;
    if (!group) {
      segments.push({ kind: "tab", path });
      continue;
    }
    let members = membersByGroup.get(group.id);
    if (!members) {
      members = [];
      membersByGroup.set(group.id, members);
      segments.push({ kind: "group", group, paths: members });
    }
    members.push(path);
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

/**
 * Moves a tab via drag-and-drop: supports horizontal reordering, pinning/unpinning,
 * dragging into a group (onto the group pill or beside a grouped tab), and dragging out of a group.
 */
export function moveTabInState(
  state: CodeTabState,
  draggedPath: string,
  target: TabDropTarget,
): CodeTabState {
  if (!state.tabs.includes(draggedPath)) return state;
  if (target.kind === "pinned" && target.targetPath === draggedPath) return state;
  if (
    target.kind === "tab"
    && target.targetPath === draggedPath
    && !state.pinned.includes(draggedPath)
    && (state.tabGroupByPath[draggedPath] ?? undefined) === target.groupId
  ) {
    return state;
  }

  const layout = buildTabBarLayout(state);
  const pinned = [...layout.pinnedPaths];
  type MutableSegment =
    | { kind: "tab"; path: string }
    | { kind: "group"; group: CodeTabGroup; paths: string[] };
  const segments: MutableSegment[] = layout.segments.map((segment) =>
    segment.kind === "tab"
      ? { kind: "tab", path: segment.path }
      : { kind: "group", group: { ...segment.group }, paths: [...segment.paths] },
  );

  // Remove draggedPath from its current slot (keep empty groups until after insertion so group-edge/group-pill stay resolvable).
  const pinnedIndex = pinned.indexOf(draggedPath);
  if (pinnedIndex !== -1) {
    pinned.splice(pinnedIndex, 1);
  } else {
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (segment.kind === "tab" && segment.path === draggedPath) {
        segments.splice(i, 1);
        break;
      }
      if (segment.kind === "group") {
        const memberIdx = segment.paths.indexOf(draggedPath);
        if (memberIdx !== -1) {
          segment.paths.splice(memberIdx, 1);
          break;
        }
      }
    }
  }

  let previewTab = state.previewTab;

  if (target.kind === "pinned") {
    const idx = pinned.indexOf(target.targetPath);
    if (idx === -1) {
      pinned.push(draggedPath);
    } else {
      pinned.splice(target.position === "before" ? idx : idx + 1, 0, draggedPath);
    }
    if (previewTab === draggedPath) previewTab = undefined;
  } else if (target.kind === "group-pill") {
    const groupSeg = segments.find((seg): seg is Extract<MutableSegment, { kind: "group" }> =>
      seg.kind === "group" && seg.group.id === target.groupId);
    if (!groupSeg) return state;
    groupSeg.group.collapsed = false;
    groupSeg.paths.unshift(draggedPath);
    if (previewTab === draggedPath) previewTab = undefined;
  } else if (target.kind === "group-edge") {
    const idx = segments.findIndex((seg) => seg.kind === "group" && seg.group.id === target.groupId);
    if (idx === -1) {
      segments.push({ kind: "tab", path: draggedPath });
    } else {
      segments.splice(target.position === "before" ? idx : idx + 1, 0, { kind: "tab", path: draggedPath });
    }
  } else if (target.kind === "tab") {
    if (target.groupId) {
      const groupSeg = segments.find((seg): seg is Extract<MutableSegment, { kind: "group" }> =>
        seg.kind === "group" && seg.group.id === target.groupId);
      if (groupSeg) {
        groupSeg.group.collapsed = false;
        const memberIdx = groupSeg.paths.indexOf(target.targetPath);
        if (memberIdx === -1) {
          groupSeg.paths.push(draggedPath);
        } else {
          groupSeg.paths.splice(target.position === "before" ? memberIdx : memberIdx + 1, 0, draggedPath);
        }
        if (previewTab === draggedPath) previewTab = undefined;
      } else {
        segments.push({ kind: "tab", path: draggedPath });
      }
    } else {
      const idx = segments.findIndex((seg) => seg.kind === "tab" && seg.path === target.targetPath);
      if (idx === -1) {
        segments.push({ kind: "tab", path: draggedPath });
      } else {
        segments.splice(target.position === "before" ? idx : idx + 1, 0, { kind: "tab", path: draggedPath });
      }
    }
  } else if (target.kind === "rail-start") {
    segments.unshift({ kind: "tab", path: draggedPath });
  } else {
    segments.push({ kind: "tab", path: draggedPath });
  }

  const nextTabs: string[] = [...pinned];
  const nextTabGroupByPath = pathGroups();
  const updatedGroupMap = new Map<string, CodeTabGroup>();

  for (const segment of segments) {
    if (segment.kind === "tab") {
      nextTabs.push(segment.path);
    } else if (segment.paths.length > 0) {
      updatedGroupMap.set(segment.group.id, segment.group);
      for (const member of segment.paths) {
        nextTabs.push(member);
        nextTabGroupByPath[member] = segment.group.id;
      }
    }
  }

  const nextGroups = state.groups
    .map((group) => updatedGroupMap.get(group.id))
    .filter((group): group is CodeTabGroup => Boolean(group));

  const candidate = pruneGroups({
    ...state,
    tabs: nextTabs,
    pinned,
    groups: nextGroups,
    tabGroupByPath: nextTabGroupByPath,
    previewTab,
  });

  const unchanged =
    candidate.previewTab === state.previewTab
    && candidate.tabs.length === state.tabs.length
    && candidate.tabs.every((item, index) => item === state.tabs[index])
    && candidate.pinned.length === state.pinned.length
    && candidate.pinned.every((item, index) => item === state.pinned[index])
    && candidate.groups.length === state.groups.length
    && candidate.groups.every((group, index) =>
      group.id === state.groups[index].id && group.collapsed === state.groups[index].collapsed)
    && Object.keys(candidate.tabGroupByPath).length === Object.keys(state.tabGroupByPath).length
    && Object.entries(candidate.tabGroupByPath).every(([key, value]) => state.tabGroupByPath[key] === value);

  return unchanged ? state : candidate;
}

export function scrollFileTabs(event: React.WheelEvent<HTMLDivElement>) {
  const node = event.currentTarget;
  if (node.scrollWidth > node.clientWidth && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
    node.scrollLeft += event.deltaY;
  }
}
