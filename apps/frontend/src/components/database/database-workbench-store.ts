import { workspaceStorage } from "../../platform/workspace-storage";
import { createStore, useStore, type StoreApi } from "zustand";
import type { ObjectKey } from "../../platform";
import { forgetClosedQuerySession, loadQuerySession, queryWorkspaceKey, saveQuerySession, type DraftOrigin } from "../query/query-state";
import type { SavedQuery } from "../query/saved-queries";
import { createTableEditSession, type TableEditSession } from "./table-edit-session";
import { createViewEditSession, type ViewDraft, type ViewEditSession } from "./view-edit-session";

export const WORKBENCH_TABS_STORAGE_KEY = "nodalstudio.db-workbench-tabs.v1";
const MAX_RECENTLY_CLOSED = 20;

export type DatabaseTableTab = {
  id: string;
  kind: "table";
  edits: TableEditSession;
  schema: string;
  name: string;
  preview: boolean;
  dirty?: boolean;
};

export type DatabaseObjectTab = {
  id: string;
  kind: "object";
  key: ObjectKey;
  viewEdits?: ViewEditSession;
  showDefinition?: boolean;
  createEvent?: boolean;
  createView?: boolean;
  createViewMaterialized?: boolean;
  createRoutine?: "function" | "procedure";
  preview: boolean;
  dirty?: boolean;
};

export type DatabaseSqlTab = {
  id: string;
  kind: "sql";
  title: string;
  sessionId: string;
  origin?: DraftOrigin;
  savedQuery?: Pick<SavedQuery, "id" | "name">;
  preview: false;
  dirty: boolean;
};

export type DatabaseAiCanvasTab = {
  id: string;
  kind: "ai-canvas";
  title: string;
  preview: false;
};

export type DatabaseWorkbenchTab =
  | DatabaseTableTab
  | DatabaseObjectTab
  | DatabaseSqlTab
  | DatabaseAiCanvasTab;

export interface SourceTabStack {
  tabs: DatabaseWorkbenchTab[];
  activeTabId: string | undefined;
  recentlyClosed: DatabaseWorkbenchTab[];
  sqlCounter: number;
}

export interface OpenSqlTabOptions {
  title?: string;
  sql?: string;
  origin?: DraftOrigin;
  savedQuery?: Pick<SavedQuery, "id" | "name">;
  sessionId?: string;
}

interface CloseOptions {
  reviewedDrafts?: ReadonlyMap<string, ViewDraft | undefined>;
}

export interface DatabaseWorkbenchState {
  stacksBySource: Record<string, SourceTabStack>;
  ensureSource: (sourceId: string) => SourceTabStack;
  openTableTab: (sourceId: string, schema: string, name: string, options?: { pin?: boolean }) => DatabaseTableTab;
  openObjectTab: (sourceId: string, key: ObjectKey, options?: { showDefinition?: boolean; pin?: boolean }) => DatabaseObjectTab;
  openNewMySqlEventTab: (sourceId: string, schema: string, options?: { title?: string }) => DatabaseObjectTab;
  openNewViewTab: (sourceId: string, schema: string, options?: { title?: string; materialized?: boolean }) => DatabaseObjectTab;
  openNewRoutineTab: (sourceId: string, schema: string, routineKind: "function" | "procedure", options?: { title?: string }) => DatabaseObjectTab;
  openSqlTab: (sourceId: string, options?: OpenSqlTabOptions) => DatabaseSqlTab;
  openAiCanvasTab: (sourceId: string, options?: { title?: string }) => DatabaseAiCanvasTab;
  activateTab: (sourceId: string, tabId: string) => void;
  activateTabByIndex: (sourceId: string, index: number, last?: boolean) => void;
  cycleTab: (sourceId: string, delta: 1 | -1) => void;
  pinTab: (sourceId: string, tabId: string) => void;
  setTabDirty: (sourceId: string, tabId: string, dirty: boolean) => void;
  updateSqlTab: (
    sourceId: string,
    tabId: string,
    patch: Partial<Pick<DatabaseSqlTab, "title" | "origin" | "savedQuery" | "dirty">>,
  ) => void;
  updateObjectTab: (
    sourceId: string,
    tabId: string,
    patch: Partial<Pick<DatabaseObjectTab, "key" | "showDefinition" | "createEvent" | "createView" | "createViewMaterialized" | "createRoutine" | "preview" | "dirty">>,
  ) => void;
  closeTab: (sourceId: string, tabId: string, options?: CloseOptions & { recordHistory?: boolean }) => void;
  closeOtherTabs: (sourceId: string, keepTabId: string, options?: CloseOptions) => void;
  closeTabsToRight: (sourceId: string, tabId: string, options?: CloseOptions) => void;
  reopenLastClosedTab: (sourceId: string) => DatabaseWorkbenchTab | undefined;
  detachSavedQuery: (sourceId: string, savedQueryId: string) => void;
  removeSource: (sourceId: string) => void;
  clearAll: () => void;
}

export type DatabaseWorkbenchStore = StoreApi<DatabaseWorkbenchState>;

let idCounter = 0;

function makeTabId(prefix: string): string {
  idCounter += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}_${idCounter.toString(36)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

export function tabIsDirty(tab: DatabaseWorkbenchTab): boolean {
  return tab.kind !== "ai-canvas" && Boolean(tab.dirty);
}

export function tabIsSaving(tab: DatabaseWorkbenchTab): boolean {
  if (tab.kind === "table") return tab.edits.getState().saving;
  return tab.kind === "object" && Boolean(tab.viewEdits?.getState().executing);
}

function canClose(tab: DatabaseWorkbenchTab, options?: CloseOptions) {
  if (tabIsSaving(tab)) return false;
  const draft = tab.kind === "object" && tab.viewEdits?.getState().pending?.draft;
  return !draft || options?.reviewedDrafts?.get(tab.id) === draft;
}

export interface DatabaseTabLabels {
  newEvent?: string;
  newView?: string;
  newMaterializedView?: string;
  newFunction?: string;
  newProcedure?: string;
}

export function formatDatabaseTabTitle(
  tab: DatabaseWorkbenchTab,
  aiCanvasLabel: string,
  labelsOrNewEvent?: string | DatabaseTabLabels,
): string {
  const labels: DatabaseTabLabels = typeof labelsOrNewEvent === "string"
    ? { newEvent: labelsOrNewEvent }
    : (labelsOrNewEvent ?? {});
  switch (tab.kind) {
    case "table":
      return tab.name;
    case "object":
      if (tab.createEvent) return labels.newEvent || tab.key.name;
      if (tab.createView) {
        return tab.createViewMaterialized
          ? (labels.newMaterializedView || labels.newView || tab.key.name)
          : (labels.newView || tab.key.name);
      }
      if (tab.createRoutine === "function") return labels.newFunction || tab.key.name;
      if (tab.createRoutine === "procedure") return labels.newProcedure || tab.key.name;
      return tab.key.name;
    case "sql":
      return tab.savedQuery?.name ?? tab.title;
    case "ai-canvas":
      return aiCanvasLabel;
  }
}

function emptyStack(): SourceTabStack {
  return { tabs: [], activeTabId: undefined, recentlyClosed: [], sqlCounter: 0 };
}

function isUntouchedEmptyStack(stack: SourceTabStack): boolean {
  return stack.tabs.length === 0 && stack.sqlCounter === 0 && stack.recentlyClosed.length === 0;
}

function isObjectKey(value: unknown): value is ObjectKey {
  return Boolean(
    value
    && typeof value === "object"
    && "kind" in value && typeof value.kind === "string"
    && "schema" in value && typeof value.schema === "string"
    && "name" in value && typeof value.name === "string",
  );
}

type ViewSessionFactory = (sourceId: string, tabId: string) => ViewEditSession;

function parsePersistedTab(raw: unknown, sourceId: string, viewSession: ViewSessionFactory): DatabaseWorkbenchTab | undefined {
  if (!raw || typeof raw !== "object" || !("id" in raw) || typeof raw.id !== "string" || !("kind" in raw)) {
    return undefined;
  }
  const entry = raw as Record<string, unknown>;
  switch (entry.kind) {
    case "table":
      if (typeof entry.schema !== "string" || typeof entry.name !== "string") return undefined;
      return {
        id: entry.id as string,
        kind: "table",
        edits: createTableEditSession(),
        schema: entry.schema,
        name: entry.name,
        preview: Boolean(entry.preview),
        dirty: false,
      };
    case "object":
      if (!isObjectKey(entry.key)) return undefined;
      return {
        id: entry.id as string,
        kind: "object",
        key: { kind: entry.key.kind, schema: entry.key.schema, name: entry.key.name },
        viewEdits: entry.key.kind === "view" ? viewSession(sourceId, raw.id) : undefined,
        showDefinition: typeof entry.showDefinition === "boolean" ? entry.showDefinition : undefined,
        createEvent: entry.createEvent === true ? true : undefined,
        createView: entry.createView === true ? true : undefined,
        createViewMaterialized: entry.createViewMaterialized === true ? true : undefined,
        createRoutine: entry.createRoutine === "function" || entry.createRoutine === "procedure" ? entry.createRoutine : undefined,
        preview: Boolean(entry.preview),
        dirty: false,
      };
    case "sql": {
      if (typeof entry.title !== "string" || typeof entry.sessionId !== "string") return undefined;
      const savedRaw = entry.savedQuery;
      const savedQuery = savedRaw && typeof savedRaw === "object"
        && "id" in savedRaw && typeof savedRaw.id === "string"
        && "name" in savedRaw && typeof savedRaw.name === "string"
        ? { id: savedRaw.id, name: savedRaw.name }
        : undefined;
      const session = loadQuerySession(entry.sessionId);
      return {
        id: entry.id as string,
        kind: "sql",
        title: entry.title,
        sessionId: entry.sessionId,
        origin: session.origin,
        savedQuery: savedQuery ?? session.savedQuery,
        preview: false,
        dirty: false,
      };
    }
    case "ai-canvas":
      if (typeof entry.title !== "string") return undefined;
      return {
        id: entry.id as string,
        kind: "ai-canvas",
        title: entry.title,
        preview: false,
      };
    default:
      return undefined;
  }
}

function readPersistedStacks(viewSession: ViewSessionFactory): Record<string, SourceTabStack> {
  try {
    const raw = workspaceStorage.getItem(WORKBENCH_TABS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const stacks: Record<string, SourceTabStack> = {};
    for (const [sourceId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      const tabs = Array.isArray(entry.tabs)
        ? entry.tabs.map((raw) => parsePersistedTab(raw, sourceId, viewSession)).filter((tab): tab is DatabaseWorkbenchTab => Boolean(tab))
        : [];
      const activeTabId = typeof entry.activeTabId === "string" && tabs.some((tab) => tab.id === entry.activeTabId)
        ? entry.activeTabId
        : tabs[0]?.id;
      const sqlCounter = typeof entry.sqlCounter === "number" && Number.isInteger(entry.sqlCounter) && entry.sqlCounter >= 0
        ? entry.sqlCounter
        : tabs.filter((tab) => tab.kind === "sql").length;
      stacks[sourceId] = { tabs, activeTabId, recentlyClosed: [], sqlCounter };
    }
    return stacks;
  } catch {
    return {};
  }
}

function serializeTabForStorage(tab: DatabaseWorkbenchTab) {
  switch (tab.kind) {
    case "table":
      return { id: tab.id, kind: tab.kind, schema: tab.schema, name: tab.name, preview: tab.preview };
    case "object":
      return {
        id: tab.id,
        kind: tab.kind,
        key: tab.key,
        showDefinition: tab.showDefinition,
        ...(tab.createEvent ? { createEvent: true } : {}),
        ...(tab.createView ? { createView: true } : {}),
        ...(tab.createViewMaterialized ? { createViewMaterialized: true } : {}),
        ...(tab.createRoutine ? { createRoutine: tab.createRoutine } : {}),
        preview: tab.preview,
      };
    case "sql":
      return {
        id: tab.id,
        kind: tab.kind,
        title: tab.title,
        sessionId: tab.sessionId,
        savedQuery: tab.savedQuery,
      };
    case "ai-canvas":
      return { id: tab.id, kind: tab.kind, title: tab.title };
  }
}

function writePersistedStacks(stacksBySource: Record<string, SourceTabStack>) {
  try {
    const payload: Record<string, { tabs: ReturnType<typeof serializeTabForStorage>[]; activeTabId?: string; sqlCounter: number }> = {};
    for (const [sourceId, stack] of Object.entries(stacksBySource)) {
      if (isUntouchedEmptyStack(stack)) continue;
      payload[sourceId] = {
        tabs: stack.tabs.map(serializeTabForStorage),
        activeTabId: stack.activeTabId,
        sqlCounter: stack.sqlCounter,
      };
    }
    if (Object.keys(payload).length === 0) {
      workspaceStorage.removeItem(WORKBENCH_TABS_STORAGE_KEY);
    } else {
      workspaceStorage.setItem(WORKBENCH_TABS_STORAGE_KEY, JSON.stringify(payload));
    }
  } catch {
    // Ignore storage failures (e.g. private browsing / quota exceeded); in-memory state remains authoritative.
  }
}

export function clearDatabaseWorkbenchStorage(): void {
  try {
    workspaceStorage.removeItem(WORKBENCH_TABS_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

function buildInitialStackForSource(sourceId: string): SourceTabStack {
  const legacySessionKey = queryWorkspaceKey(sourceId);
  const legacySession = loadQuerySession(legacySessionKey);
  if (legacySession.draft || legacySession.previousDraft || legacySession.savedQuery) {
    const migratedTab: DatabaseSqlTab = {
      id: makeTabId("sql"),
      kind: "sql",
      title: legacySession.savedQuery?.name ?? "SQL 1",
      sessionId: legacySessionKey,
      origin: legacySession.origin,
      savedQuery: legacySession.savedQuery,
      preview: false,
      dirty: Boolean(legacySession.draft.trim() && !legacySession.savedQuery),
    };
    return {
      tabs: [migratedTab],
      activeTabId: migratedTab.id,
      recentlyClosed: [],
      sqlCounter: 1,
    };
  }
  return emptyStack();
}

function getOrSeedStack(
  stacksBySource: Record<string, SourceTabStack>,
  sourceId: string,
): { stack: SourceTabStack; seeded: boolean } {
  const existing = stacksBySource[sourceId];
  if (existing && !isUntouchedEmptyStack(existing)) {
    return { stack: existing, seeded: false };
  }
  const built = buildInitialStackForSource(sourceId);
  if (!isUntouchedEmptyStack(built)) {
    return { stack: built, seeded: true };
  }
  return { stack: existing ?? built, seeded: false };
}

function pushRecentlyClosed(current: DatabaseWorkbenchTab[], closed: DatabaseWorkbenchTab[]): DatabaseWorkbenchTab[] {
  if (closed.length === 0) return current;
  const sanitized = closed.map((tab) => (
    tab.kind === "table" ? { ...tab, dirty: false, edits: createTableEditSession() }
      : tab.kind === "object" && tab.viewEdits ? { ...tab, dirty: false, viewEdits: undefined }
      : tab.kind === "ai-canvas" ? tab : { ...tab, dirty: false }
  ));
  const combined = [...current, ...sanitized];
  for (const tab of combined.slice(0, -MAX_RECENTLY_CLOSED)) {
    if (tab.kind === "sql") forgetClosedQuerySession(tab.sessionId);
  }
  return combined.slice(-MAX_RECENTLY_CLOSED);
}

function sameObjectKey(left: ObjectKey, right: ObjectKey): boolean {
  return left.kind === right.kind && left.schema === right.schema && left.name === right.name;
}

function replacePreviewOrAppend<T extends DatabaseTableTab | DatabaseObjectTab>(
  tabs: DatabaseWorkbenchTab[],
  nextTab: T,
  pin: boolean,
): DatabaseWorkbenchTab[] {
  if (!pin) {
    const previewIndex = tabs.findIndex((tab) => tab.preview && !tabIsDirty(tab));
    if (previewIndex >= 0) {
      return tabs.map((tab, index) => (index === previewIndex ? nextTab : tab));
    }
  }
  return [...tabs, nextTab];
}

export function createDatabaseWorkbenchStore(): DatabaseWorkbenchStore {
  // A preview may be replaced in the very same event as the first keystroke.
  // Track only retention transitions here, independently of React mount/commit.
  const viewSession: ViewSessionFactory = (sourceId, tabId) => {
    const session = createViewEditSession();
    session.subscribe((next, previous) => {
      const changed = Boolean(next.pending) !== Boolean(previous.pending);
      if (!changed && !(next.executing && !previous.executing && !next.pending)) return;
      const state = store.getState();
      const tab = state.stacksBySource[sourceId]?.tabs.find((item) => item.id === tabId);
      // Reopening reuses the id but owns a fresh session.
      if (tab?.kind !== "object" || tab.viewEdits !== session) return;
      if (changed) state.setTabDirty(sourceId, tabId, Boolean(next.pending));
      else state.pinTab(sourceId, tabId);
    });
    return session;
  };
  const store = createStore<DatabaseWorkbenchState>((set, get) => {
    const commitStack = (sourceId: string, nextStack: SourceTabStack, persist = true) => {
      set((state) => {
        const previous = state.stacksBySource[sourceId];
        if (previous?.tabs === nextStack.tabs && previous.activeTabId === nextStack.activeTabId
          && previous.recentlyClosed === nextStack.recentlyClosed && previous.sqlCounter === nextStack.sqlCounter) return state;
        const stacksBySource = { ...state.stacksBySource, [sourceId]: nextStack };
        if (persist) writePersistedStacks(stacksBySource);
        return { stacksBySource };
      });
    };

    return {
      stacksBySource: {},

      ensureSource(sourceId) {
        const { stack, seeded } = getOrSeedStack(get().stacksBySource, sourceId);
        if (seeded) commitStack(sourceId, stack);
        return stack;
      },

      openTableTab(sourceId, schema, name, options) {
        const pin = Boolean(options?.pin);
        const { stack } = getOrSeedStack(get().stacksBySource, sourceId);
        const existing = stack.tabs.find(
          (tab): tab is DatabaseTableTab => tab.kind === "table" && tab.schema === schema && tab.name === name,
        );
        if (existing) {
          const updated: DatabaseTableTab = pin && existing.preview ? { ...existing, preview: false } : existing;
          const nextTabs = updated === existing
            ? stack.tabs
            : stack.tabs.map((tab) => (tab.id === existing.id ? updated : tab));
          commitStack(sourceId, { ...stack, tabs: nextTabs, activeTabId: updated.id });
          return updated;
        }
        const created: DatabaseTableTab = {
          id: makeTabId("tbl"),
          kind: "table",
          edits: createTableEditSession(),
          schema,
          name,
          preview: !pin,
          dirty: false,
        };
        const nextTabs = replacePreviewOrAppend(stack.tabs, created, pin);
        commitStack(sourceId, { ...stack, tabs: nextTabs, activeTabId: created.id });
        return created;
      },

      openObjectTab(sourceId, key, options) {
        const pin = Boolean(options?.pin);
        const { stack } = getOrSeedStack(get().stacksBySource, sourceId);
        const existing = stack.tabs.find(
          (tab): tab is DatabaseObjectTab => tab.kind === "object"
            && !tab.createEvent
            && !tab.createView
            && !tab.createRoutine
            && sameObjectKey(tab.key, key),
        );
        if (existing) {
          const nextShowDefinition = options?.showDefinition !== undefined ? options.showDefinition : existing.showDefinition;
          const nextPreview = pin ? false : existing.preview;
          const updated: DatabaseObjectTab = (nextShowDefinition !== existing.showDefinition || nextPreview !== existing.preview)
            ? { ...existing, showDefinition: nextShowDefinition, preview: nextPreview }
            : existing;
          const nextTabs = updated === existing
            ? stack.tabs
            : stack.tabs.map((tab) => (tab.id === existing.id ? updated : tab));
          commitStack(sourceId, { ...stack, tabs: nextTabs, activeTabId: updated.id });
          return updated;
        }
        const id = makeTabId("obj");
        const created: DatabaseObjectTab = {
          id,
          kind: "object",
          key: { kind: key.kind, schema: key.schema, name: key.name },
          viewEdits: key.kind === "view" ? viewSession(sourceId, id) : undefined,
          showDefinition: options?.showDefinition,
          preview: !pin,
          dirty: false,
        };
        const nextTabs = replacePreviewOrAppend(stack.tabs, created, pin);
        commitStack(sourceId, { ...stack, tabs: nextTabs, activeTabId: created.id });
        return created;
      },

      openNewMySqlEventTab(sourceId, schema, options) {
        const { stack } = getOrSeedStack(get().stacksBySource, sourceId);
        const existing = stack.tabs.find(
          (tab): tab is DatabaseObjectTab => tab.kind === "object" && Boolean(tab.createEvent) && tab.key.schema === schema,
        );
        if (existing) {
          commitStack(sourceId, { ...stack, activeTabId: existing.id });
          return existing;
        }
        const created: DatabaseObjectTab = {
          id: makeTabId("obj"),
          kind: "object",
          key: { kind: "event", schema, name: options?.title?.trim() || "New Event" },
          createEvent: true,
          preview: false,
          dirty: false,
        };
        commitStack(sourceId, {
          ...stack,
          tabs: [...stack.tabs, created],
          activeTabId: created.id,
        });
        return created;
      },

      openNewViewTab(sourceId, schema, options) {
        const { stack } = getOrSeedStack(get().stacksBySource, sourceId);
        const materialized = Boolean(options?.materialized);
        const existing = stack.tabs.find(
          (tab): tab is DatabaseObjectTab => tab.kind === "object"
            && Boolean(tab.createView)
            && Boolean(tab.createViewMaterialized) === materialized
            && tab.key.schema === schema,
        );
        if (existing) {
          commitStack(sourceId, { ...stack, activeTabId: existing.id });
          return existing;
        }
        const id = makeTabId("obj");
        const created: DatabaseObjectTab = {
          id,
          kind: "object",
          key: { kind: "view", schema, name: options?.title?.trim() || (materialized ? "New Materialized View" : "New View") },
          showDefinition: true,
          viewEdits: viewSession(sourceId, id),
          createView: true,
          ...(materialized ? { createViewMaterialized: true } : {}),
          preview: false,
          dirty: false,
        };
        commitStack(sourceId, {
          ...stack,
          tabs: [...stack.tabs, created],
          activeTabId: created.id,
        });
        return created;
      },

      openNewRoutineTab(sourceId, schema, routineKind, options) {
        const { stack } = getOrSeedStack(get().stacksBySource, sourceId);
        const existing = stack.tabs.find(
          (tab): tab is DatabaseObjectTab => tab.kind === "object"
            && tab.createRoutine === routineKind
            && tab.key.schema === schema,
        );
        if (existing) {
          commitStack(sourceId, { ...stack, activeTabId: existing.id });
          return existing;
        }
        const defaultName = routineKind === "procedure" ? "New Procedure" : "New Function";
        const created: DatabaseObjectTab = {
          id: makeTabId("obj"),
          kind: "object",
          key: { kind: routineKind, schema, name: options?.title?.trim() || defaultName },
          createRoutine: routineKind,
          preview: false,
          dirty: false,
        };
        commitStack(sourceId, {
          ...stack,
          tabs: [...stack.tabs, created],
          activeTabId: created.id,
        });
        return created;
      },

      openSqlTab(sourceId, options) {
        const { stack } = getOrSeedStack(get().stacksBySource, sourceId);
        if (options?.savedQuery) {
          const existingSaved = stack.tabs.find(
            (tab): tab is DatabaseSqlTab => tab.kind === "sql" && tab.savedQuery?.id === options.savedQuery!.id,
          );
          if (existingSaved) {
            commitStack(sourceId, { ...stack, activeTabId: existingSaved.id });
            return existingSaved;
          }
        }
        const nextCounter = stack.sqlCounter + 1;
        const tabId = makeTabId("sql");
        const sessionId = options?.sessionId ?? `${queryWorkspaceKey(sourceId)}:tab:${tabId}`;
        const title = options?.savedQuery?.name ?? options?.title?.trim() ?? `SQL ${nextCounter}`;
        if (options?.sql !== undefined || options?.origin !== undefined || options?.savedQuery !== undefined) {
          const baseSession = loadQuerySession(sessionId);
          saveQuerySession(sessionId, {
            ...baseSession,
            draft: options.sql ?? baseSession.draft,
            origin: options.origin ?? baseSession.origin,
            savedQuery: options.savedQuery ?? baseSession.savedQuery,
            outputSourceId: sourceId,
          });
        }
        const initialDirty = Boolean(options?.sql?.trim() && !options?.savedQuery);
        const created: DatabaseSqlTab = {
          id: tabId,
          kind: "sql",
          title,
          sessionId,
          origin: options?.origin,
          savedQuery: options?.savedQuery,
          preview: false,
          dirty: initialDirty,
        };
        commitStack(sourceId, {
          ...stack,
          tabs: [...stack.tabs, created],
          activeTabId: created.id,
          sqlCounter: nextCounter,
        });
        return created;
      },

      openAiCanvasTab(sourceId, options) {
        const { stack } = getOrSeedStack(get().stacksBySource, sourceId);
        const existing = stack.tabs.find((tab): tab is DatabaseAiCanvasTab => tab.kind === "ai-canvas");
        if (existing) {
          commitStack(sourceId, { ...stack, activeTabId: existing.id });
          return existing;
        }
        const created: DatabaseAiCanvasTab = {
          id: makeTabId("ai"),
          kind: "ai-canvas",
          title: options?.title?.trim() || "AI Canvas",
          preview: false,
        };
        commitStack(sourceId, {
          ...stack,
          tabs: [...stack.tabs, created],
          activeTabId: created.id,
        });
        return created;
      },

      activateTab(sourceId, tabId) {
        const stack = get().stacksBySource[sourceId];
        if (!stack || stack.activeTabId === tabId || !stack.tabs.some((tab) => tab.id === tabId)) return;
        commitStack(sourceId, { ...stack, activeTabId: tabId });
      },

      activateTabByIndex(sourceId, index, last = false) {
        const stack = get().stacksBySource[sourceId];
        if (!stack || stack.tabs.length === 0) return;
        const target = last ? stack.tabs[stack.tabs.length - 1] : stack.tabs[index];
        if (!target || target.id === stack.activeTabId) return;
        commitStack(sourceId, { ...stack, activeTabId: target.id });
      },

      cycleTab(sourceId, delta) {
        const stack = get().stacksBySource[sourceId];
        if (!stack || stack.tabs.length <= 1) return;
        const currentIndex = stack.tabs.findIndex((tab) => tab.id === stack.activeTabId);
        const start = currentIndex < 0 ? 0 : currentIndex;
        const nextIndex = (start + delta + stack.tabs.length) % stack.tabs.length;
        commitStack(sourceId, { ...stack, activeTabId: stack.tabs[nextIndex].id });
      },

      pinTab(sourceId, tabId) {
        const stack = get().stacksBySource[sourceId];
        if (!stack) return;
        const target = stack.tabs.find((tab) => tab.id === tabId);
        if (!target || !target.preview) return;
        const nextTabs = stack.tabs.map((tab) => (
          tab.id === tabId && (tab.kind === "table" || tab.kind === "object")
            ? { ...tab, preview: false }
            : tab
        ));
        commitStack(sourceId, { ...stack, tabs: nextTabs });
      },

      setTabDirty(sourceId, tabId, dirty) {
        const stack = get().stacksBySource[sourceId];
        if (!stack) return;
        const target = stack.tabs.find((tab) => tab.id === tabId);
        if (!target || target.kind === "ai-canvas") return;
        if (!dirty && target.kind === "object" && target.viewEdits?.getState().pending) return;
        const alreadySame = Boolean(target.dirty) === dirty && (!dirty || !target.preview);
        if (alreadySame) return;
        const nextTabs = stack.tabs.map((tab) => {
          if (tab.id !== tabId || tab.kind === "ai-canvas") return tab;
          if (tab.kind === "sql") return { ...tab, dirty };
          return { ...tab, dirty, preview: dirty ? false : tab.preview };
        });
        // A dirty flag is memory-only. Pinning is the only persisted change here.
        commitStack(sourceId, { ...stack, tabs: nextTabs }, dirty && target.preview);
      },

      updateSqlTab(sourceId, tabId, patch) {
        const stack = get().stacksBySource[sourceId];
        if (!stack) return;
        const target = stack.tabs.find((tab): tab is DatabaseSqlTab => tab.id === tabId && tab.kind === "sql");
        if (!target) return;
        const next: DatabaseSqlTab = { ...target, ...patch };
        if (
          next.title === target.title
          && next.dirty === target.dirty
          && next.savedQuery?.id === target.savedQuery?.id
          && next.savedQuery?.name === target.savedQuery?.name
          && next.origin === target.origin
        ) {
          return;
        }
        const nextTabs = stack.tabs.map((tab) => (tab.id === tabId ? next : tab));
        commitStack(sourceId, { ...stack, tabs: nextTabs });
      },

      updateObjectTab(sourceId, tabId, patch) {
        const stack = get().stacksBySource[sourceId];
        if (!stack) return;
        const target = stack.tabs.find((tab): tab is DatabaseObjectTab => tab.id === tabId && tab.kind === "object");
        if (!target) return;
        const next: DatabaseObjectTab = { ...target, ...patch };
        if (target.viewEdits?.getState().pending) {
          if (!sameObjectKey(next.key, target.key)) return;
          next.dirty = true;
        }
        if (next.dirty || target.viewEdits?.getState().executing) next.preview = false;
        if (
          sameObjectKey(next.key, target.key)
          && next.showDefinition === target.showDefinition
          && Boolean(next.createEvent) === Boolean(target.createEvent)
          && Boolean(next.createView) === Boolean(target.createView)
          && Boolean(next.createViewMaterialized) === Boolean(target.createViewMaterialized)
          && next.createRoutine === target.createRoutine
          && next.preview === target.preview
          && next.dirty === target.dirty
        ) {
          return;
        }
        const nextTabs = stack.tabs.map((tab) => (tab.id === tabId ? next : tab));
        commitStack(sourceId, { ...stack, tabs: nextTabs });
      },

      closeTab(sourceId, tabId, options) {
        const stack = get().stacksBySource[sourceId];
        if (!stack) return;
        const index = stack.tabs.findIndex((tab) => tab.id === tabId);
        if (index < 0) return;
        const closed = stack.tabs[index];
        if (!canClose(closed, options)) return;
        const nextTabs = stack.tabs.filter((tab) => tab.id !== tabId);
        let nextActive = stack.activeTabId;
        if (stack.activeTabId === tabId) {
          nextActive = nextTabs[index]?.id ?? nextTabs[index - 1]?.id;
        }
        const recordHistory = options?.recordHistory ?? true;
        if (!recordHistory && closed.kind === "sql") forgetClosedQuerySession(closed.sessionId);
        commitStack(sourceId, {
          ...stack,
          tabs: nextTabs,
          activeTabId: nextActive,
          recentlyClosed: recordHistory ? pushRecentlyClosed(stack.recentlyClosed, [closed]) : stack.recentlyClosed,
        });
      },

      closeOtherTabs(sourceId, keepTabId, options) {
        const stack = get().stacksBySource[sourceId];
        if (!stack) return;
        const kept = stack.tabs.find((tab) => tab.id === keepTabId);
        if (!kept) return;
        const closed = stack.tabs.filter((tab) => tab.id !== keepTabId);
        if (closed.length === 0 || closed.some((tab) => !canClose(tab, options))) return;
        commitStack(sourceId, {
          ...stack,
          tabs: [kept],
          activeTabId: kept.id,
          recentlyClosed: pushRecentlyClosed(stack.recentlyClosed, closed),
        });
      },

      closeTabsToRight(sourceId, tabId, options) {
        const stack = get().stacksBySource[sourceId];
        if (!stack) return;
        const index = stack.tabs.findIndex((tab) => tab.id === tabId);
        if (index < 0 || index === stack.tabs.length - 1) return;
        const kept = stack.tabs.slice(0, index + 1);
        const closed = stack.tabs.slice(index + 1);
        if (closed.some((tab) => !canClose(tab, options))) return;
        const nextActive = kept.some((tab) => tab.id === stack.activeTabId)
          ? stack.activeTabId
          : kept[kept.length - 1]?.id;
        commitStack(sourceId, {
          ...stack,
          tabs: kept,
          activeTabId: nextActive,
          recentlyClosed: pushRecentlyClosed(stack.recentlyClosed, closed),
        });
      },

      reopenLastClosedTab(sourceId) {
        const stack = get().stacksBySource[sourceId];
        if (!stack || stack.recentlyClosed.length === 0) return undefined;
        const reopened = stack.recentlyClosed[stack.recentlyClosed.length - 1];
        const remainingClosed = stack.recentlyClosed.slice(0, -1);
        // Dedupe if the same table/object/saved-query/ai-canvas is already open.
        const duplicate = stack.tabs.find((tab) => {
          if (tab.kind !== reopened.kind) return false;
          if (tab.kind === "table" && reopened.kind === "table") {
            return tab.schema === reopened.schema && tab.name === reopened.name;
          }
          if (tab.kind === "object" && reopened.kind === "object") {
            if (tab.key.schema !== reopened.key.schema) return false;
            if (tab.createView || reopened.createView) {
              return Boolean(tab.createView && reopened.createView)
                && Boolean(tab.createViewMaterialized) === Boolean(reopened.createViewMaterialized);
            }
            if (tab.createEvent || reopened.createEvent) return Boolean(tab.createEvent && reopened.createEvent);
            if (tab.createRoutine || reopened.createRoutine) return tab.createRoutine === reopened.createRoutine;
            return sameObjectKey(tab.key, reopened.key);
          }
          if (tab.kind === "sql" && reopened.kind === "sql") {
            return tab.sessionId === reopened.sessionId
              || Boolean(tab.savedQuery && reopened.savedQuery && tab.savedQuery.id === reopened.savedQuery.id);
          }
          return tab.kind === "ai-canvas";
        });
        if (duplicate) {
          if (reopened.kind === "sql" && duplicate.kind === "sql" && duplicate.sessionId !== reopened.sessionId) {
            forgetClosedQuerySession(reopened.sessionId);
          }
          commitStack(sourceId, {
            ...stack,
            activeTabId: duplicate.id,
            recentlyClosed: remainingClosed,
          });
          return duplicate;
        }
        const restored: DatabaseWorkbenchTab = reopened.kind === "table" || reopened.kind === "object"
          ? { ...reopened, preview: false, dirty: false }
          : reopened.kind === "sql"
            ? { ...reopened, dirty: false }
            : reopened;
        if (restored.kind === "object" && restored.key.kind === "view") {
          restored.viewEdits = viewSession(sourceId, restored.id);
        }
        commitStack(sourceId, {
          ...stack,
          tabs: [...stack.tabs, restored],
          activeTabId: restored.id,
          recentlyClosed: remainingClosed,
        });
        return restored;
      },

      detachSavedQuery(sourceId, savedQueryId) {
        const stack = get().stacksBySource[sourceId];
        if (!stack) return;
        let changed = false;
        const stripSavedQuery = (tab: DatabaseWorkbenchTab): DatabaseWorkbenchTab => {
          if (tab.kind === "sql" && tab.savedQuery?.id === savedQueryId) {
            changed = true;
            const session = loadQuerySession(tab.sessionId);
            if (session.savedQuery?.id === savedQueryId) {
              saveQuerySession(tab.sessionId, { ...session, savedQuery: undefined });
            }
            return { ...tab, savedQuery: undefined };
          }
          return tab;
        };
        const nextTabs = stack.tabs.map(stripSavedQuery);
        const nextRecentlyClosed = stack.recentlyClosed.map(stripSavedQuery);
        if (changed) {
          commitStack(sourceId, { ...stack, tabs: nextTabs, recentlyClosed: nextRecentlyClosed });
        }
      },

      removeSource(sourceId) {
        set((state) => {
          if (!(sourceId in state.stacksBySource)) return state;
          const rest = { ...state.stacksBySource };
          delete rest[sourceId];
          writePersistedStacks(rest);
          return { stacksBySource: rest };
        });
      },

      clearAll() {
        clearDatabaseWorkbenchStorage();
        set({ stacksBySource: {} });
      },
    };
  });
  // Zustand holds its initial state for the store lifetime. Hydrate afterwards so
  // closed tabs' mutable sessions (including editor history) are collectible.
  store.setState({ stacksBySource: readPersistedStacks(viewSession) });
  return store;
}

export function useDatabaseWorkbenchStore<T>(
  store: DatabaseWorkbenchStore,
  selector: (state: DatabaseWorkbenchState) => T,
): T {
  return useStore(store, selector);
}
