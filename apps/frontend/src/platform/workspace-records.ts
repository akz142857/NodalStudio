import { workspaceStorage, purgeOldWorkspaceCaches, selectWorkspaceGeneration, workspaceGeneration } from "./workspace-storage";
import { invoke } from "./desktop-invoke";

export { workspaceStorage } from "./workspace-storage";

export type WorkspaceEntityType =
  | "user_preference"
  | "saved_query"
  | "query_draft"
  | "preflight_review"
  | "code_review_note"
  | "code_review_line_comment"
  | "agent_connection"
  | "agent_role"
  | "agent_task"
  | "agent_task_archive"
  | "agent_discussion"
  | "agent_proposal"
  | "agent_run"
  | "agent_compare_run";

export type WorkspaceRecordStatus = "open" | "resolved" | "committed" | "outdated";

export interface WorkspaceRecord {
  id: string;
  entityType: WorkspaceEntityType;
  scopeKey: string;
  recordKey: string;
  workspaceId: string;
  ownerId: string;
  visibility: "personal" | "team";
  status: WorkspaceRecordStatus;
  version: number;
  payloadJson: string;
  externalRefJson: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface UpsertWorkspaceRecordInput {
  id?: string;
  entityType: WorkspaceEntityType;
  scopeKey: string;
  recordKey: string;
  workspaceId?: string;
  ownerId?: string;
  visibility?: "personal" | "team";
  status?: WorkspaceRecordStatus;
  payloadJson: string;
  externalRefJson?: string | null;
}

export function isDesktopRecordStoreAvailable(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

// Invalidate work already awaiting IPC even if the reset receipt is incomplete.
let workspaceEpoch = 0;

function changeWorkspaceGeneration(next: string | null | undefined) {
  workspaceEpoch++;
  startupHydration = undefined;
  for (const pending of navigationOrderWrites.values()) window.clearTimeout(pending.retry);
  navigationOrderWrites.clear();
  selectWorkspaceGeneration(next);
}

/** Called before mounting the desktop UI or reading legacy WebView data. */
export async function initializeWorkspaceStorage(): Promise<void> {
  if (!isDesktopRecordStoreAvailable()) return;
  changeWorkspaceGeneration(undefined);
  const epoch = workspaceEpoch;
  let generation: string | null;
  try {
    generation = await invoke<string | null>("workspace_reset_generation");
  } catch {
    // Keep the cache unavailable. Never interpret an IPC failure as a fresh install.
    return;
  }
  if (epoch !== workspaceEpoch) return;
  if (generation === null) {
    changeWorkspaceGeneration(null);
  } else if (typeof generation === "string" && generation.trim()) {
    changeWorkspaceGeneration(generation);
    purgeOldWorkspaceCaches(isLegacyWorkspaceKey);
  }
}

/** Only call for a committed reset. A missing generation must not enable legacy migration. */
export function resetWorkspaceStorage(generation?: string | null): boolean {
  const previous = workspaceGeneration();
  const next = typeof generation === "string" && generation.trim() ? generation : undefined;
  changeWorkspaceGeneration(next);
  const cleared = purgeOldWorkspaceCaches(isLegacyWorkspaceKey, previous);
  window.dispatchEvent(new Event("nodalstudio:code-line-comments-changed"));
  window.dispatchEvent(new Event("nodalstudio:code-review-notes-changed"));
  window.dispatchEvent(new Event("nodalstudio:saved-queries-changed"));
  window.dispatchEvent(new Event(NAVIGATION_ORDER_CHANGED));
  window.dispatchEvent(new Event(NAVIGATION_STASH_CHANGED));
  return Boolean(next && cleared);
}

export function listWorkspaceRecords(
  entityType?: WorkspaceEntityType,
  scopeKey?: string,
  includeDeleted = false,
): Promise<WorkspaceRecord[]> {
  if (!isDesktopRecordStoreAvailable() || workspaceGeneration() === undefined) return Promise.resolve([]);
  const epoch = workspaceEpoch;
  return invoke<WorkspaceRecord[]>("list_workspace_records", {
    input: {
      entityType: entityType ?? null,
      scopeKey: scopeKey ?? null,
      includeDeleted,
    },
  }).then((records) => epoch === workspaceEpoch ? records : []);
}

export function upsertWorkspaceRecord(input: UpsertWorkspaceRecordInput): Promise<WorkspaceRecord | null> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve(null);
  const workspaceResetGeneration = workspaceGeneration();
  if (workspaceResetGeneration === undefined) return Promise.reject(new Error("Workspace reset status unavailable."));
  return invoke<WorkspaceRecord>("upsert_workspace_record", { input, workspaceResetGeneration });
}

export function batchUpsertWorkspaceRecords(records: UpsertWorkspaceRecordInput[]): Promise<number> {
  if (!isDesktopRecordStoreAvailable() || !records.length) return Promise.resolve(0);
  const workspaceResetGeneration = workspaceGeneration();
  if (workspaceResetGeneration === undefined) return Promise.reject(new Error("Workspace reset status unavailable."));
  return invoke<number>("batch_upsert_workspace_records", { records, workspaceResetGeneration });
}

export function deleteWorkspaceRecord(
  entityType: WorkspaceEntityType,
  scopeKey: string,
  recordKey: string,
  workspaceId?: string,
): Promise<boolean> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve(false);
  const workspaceResetGeneration = workspaceGeneration();
  if (workspaceResetGeneration === undefined) return Promise.reject(new Error("Workspace reset status unavailable."));
  return invoke<boolean>("delete_workspace_record", {
    workspaceResetGeneration,
    input: {
      entityType,
      scopeKey,
      recordKey,
      workspaceId: workspaceId ?? null,
    },
  });
}

export function syncWorkspaceRecordInBackground(input: UpsertWorkspaceRecordInput): void {
  if (!isDesktopRecordStoreAvailable()) return;
  void upsertWorkspaceRecord(input).catch(() => {
    // Keep local UI responsive if desktop SQLite write fails transiently.
  });
}

export function deleteWorkspaceRecordInBackground(
  entityType: WorkspaceEntityType,
  scopeKey: string,
  recordKey: string,
): void {
  if (!isDesktopRecordStoreAvailable()) return;
  void deleteWorkspaceRecord(entityType, scopeKey, recordKey).catch(() => {
    // Ignore transient desktop storage errors.
  });
}

export const NAVIGATION_ORDER_KEYS = {
  modes: "nodalstudio:navigation-order:modes",
  code: "nodalstudio:navigation-order:code",
  agents: "nodalstudio:navigation-order:agents",
} as const;

export const NAVIGATION_ORDER_SCOPE = "nodalstudio:navigation-order";
export const NAVIGATION_ORDER_CHANGED = "nodalstudio:navigation-order-changed";
export const NAVIGATION_STASH_KEY = "nodalstudio:navigation-stash:modes";
export const NAVIGATION_STASH_CHANGED = "nodalstudio:navigation-stash-changed";
export type NavigationOrderGroup = keyof typeof NAVIGATION_ORDER_KEYS;

type NavigationOrderWrite = {
  version: number;
  savedVersion: number;
  value?: string;
  writing?: Promise<void>;
  retry?: number;
  failures: number;
};
const navigationOrderWrites = new Map<NavigationOrderGroup, NavigationOrderWrite>();

function pendingOrderKey(group: NavigationOrderGroup) {
  return `${NAVIGATION_ORDER_KEYS[group]}:pending`;
}

function flushNavigationOrder(group: NavigationOrderGroup, state: NavigationOrderWrite) {
  const value = state.value;
  if (value === undefined || state.writing) return;
  const complete = (saved: boolean) => {
    if (navigationOrderWrites.get(group) !== state) return;
    state.writing = undefined;
    if (state.value !== value) {
      flushNavigationOrder(group, state);
    } else if (saved) {
      state.value = undefined;
      state.failures = 0;
      state.savedVersion++;
      try { workspaceStorage.removeItem(pendingOrderKey(group)); } catch { /* No durable cache. */ }
    } else {
      const delay = Math.min(30_000, 500 * 2 ** Math.min(state.failures++, 6));
      state.retry = window.setTimeout(() => {
        state.retry = undefined;
        flushNavigationOrder(group, state);
      }, delay);
    }
  };
  // Older clients preserve records in this wire format while compacting a shared folder.
  state.writing = Promise.resolve().then(() => {
    if (navigationOrderWrites.get(group) !== state) return;
    return upsertWorkspaceRecord({
      entityType: "code_review_note",
      scopeKey: NAVIGATION_ORDER_SCOPE,
      recordKey: group,
      payloadJson: JSON.stringify({ value }),
    });
  }).then(() => complete(true), () => complete(false));
}

export function upsertNavigationOrder(group: NavigationOrderGroup, value: string) {
  if (!isDesktopRecordStoreAvailable() || workspaceGeneration() === undefined) return;
  const state = navigationOrderWrites.get(group) ?? { version: 0, savedVersion: 0, failures: 0 };
  navigationOrderWrites.set(group, state);
  window.clearTimeout(state.retry);
  state.retry = undefined;
  state.value = value;
  state.version++;
  state.failures = 0;
  try { workspaceStorage.setItem(pendingOrderKey(group), value); } catch { /* Keep the in-memory queue. */ }
  flushNavigationOrder(group, state);
}

let navigationRead = 0;
let lastNavigationRead = 0;

async function listWorkspaceRecordsForHydration() {
  const request = ++navigationRead;
  const writes = [...navigationOrderWrites];
  const versions = new Map(writes.map(([group, state]) => [group, { local: state.version, saved: state.savedVersion }]));
  await Promise.all(writes.flatMap(([, state]) => state.writing ? [state.writing] : []));
  for (const [group, state] of writes) {
    const version = versions.get(group);
    if (version) version.saved = state.savedVersion;
  }
  const records = await listWorkspaceRecords(undefined, undefined, true);
  const current = request > lastNavigationRead;
  if (current) lastNavigationRead = request;
  return { records, versions: current ? versions : null };
}

const PREF_KEYS = [
  "nodalstudio.code.markdownPreview",
  "nodalstudio.code.yamlPreview",
  NAVIGATION_STASH_KEY,
  "nodalstudio:code-review:compact-folders",
  "nodalstudio:code-review:hide-git-ignored",
  "nodalstudio:code-review:auto-save",
  "nodalstudio:code-review:word-wrap",
  "nodalstudio:code-review:last-project-id",
  "nodalstudio:code-review:preview-tab",
  "nodalstudio:table-data:row-panel-width",
] as const;

const LINE_COMMENTS_STORAGE_KEY = "nodalstudio:code-review:line-comments:v1";
const GLOBAL_NOTE_SCOPE = "nodalstudio:personal-note";
const NON_NOTE_CODE_REVIEW_KEYS = new Set<string>([
  LINE_COMMENTS_STORAGE_KEY,
  "nodalstudio:code-review:compact-folders",
  "nodalstudio:code-review:hide-git-ignored",
  "nodalstudio:code-review:auto-save",
  "nodalstudio:code-review:word-wrap",
  "nodalstudio:code-review:last-project-id",
  "nodalstudio:code-review:preview-tab",
]);
const RESERVED_CODE_REVIEW_SCOPES = new Set<string>([
  GLOBAL_NOTE_SCOPE,
  NAVIGATION_ORDER_SCOPE,
]);

const LEGACY_WORKSPACE_KEYS = new Set<string>([
  ...PREF_KEYS,
  "nodalstudio.code-rounds.v1",
  ...Object.values(NAVIGATION_ORDER_KEYS).flatMap((key) => [key, `${key}:pending`]),
  "nodalstudio.db-workbench-tabs.v1",
  "nodalstudio.agents.providerSessions.v1",
  "nodalstudio:global-note:selected-page",
]);

function isLegacyWorkspaceKey(key: string): boolean {
  return LEGACY_WORKSPACE_KEYS.has(key)
    || key.startsWith("nodalstudio.saved-queries.v1:")
    || key.startsWith("nodalstudio.query-draft.v1:")
    || key.startsWith("nodalstudio-global-note-draft:")
    || key.startsWith("nodalstudio.code-recovery.v1:")
    || key.startsWith("nodalstudio:preflight-reviews:v1:")
    || /^nodalstudio:code-review:[^:]+:.+/.test(key)
    || /^nodalstudio:table-data:(column-widths|filter|sort|page-size|page-number):/.test(key);
}

function isGhostGlobalNoteRecord(record: WorkspaceRecord): boolean {
  return (
    record.entityType === "code_review_note"
    && record.scopeKey === "nodalstudio"
    && record.recordKey.startsWith("personal-note:")
  );
}

let startupHydration: Promise<void> | undefined;

function cacheNavigationOrder(record: WorkspaceRecord, versions: ReadonlyMap<NavigationOrderGroup, { local: number; saved: number }> | null): boolean {
  if (record.entityType !== "code_review_note" || record.scopeKey !== NAVIGATION_ORDER_SCOPE) return false;
  if (record.workspaceId !== "personal" || record.visibility !== "personal" || !Object.hasOwn(NAVIGATION_ORDER_KEYS, record.recordKey)) return true;
  const group = record.recordKey as NavigationOrderGroup;
  const write = navigationOrderWrites.get(group);
  const version = versions?.get(group);
  if (!versions || write?.value !== undefined || version?.local !== write?.version || version?.saved !== write?.savedVersion) return true;
  const key = NAVIGATION_ORDER_KEYS[group];
  if (record.deletedAt) {
    workspaceStorage.removeItem(key);
  } else {
    try {
      const payload = JSON.parse(record.payloadJson) as { value?: string };
      if (typeof payload.value === "string") workspaceStorage.setItem(key, payload.value);
    } catch { /* Ignore a malformed preference. */ }
  }
  return true;
}

/**
 * Hydrates frontend caches from SQLite on desktop startup and migrates any
 * legacy `localStorage` records into `workspace_records` (idempotent).
 */
export function hydrateWorkspaceRecordsFromSqlite(): Promise<void> {
  if (!isDesktopRecordStoreAvailable() || workspaceGeneration() === undefined) return Promise.resolve();
  return startupHydration ??= hydrateStartupRecords();
}

async function hydrateStartupRecords(): Promise<void> {
  const epoch = workspaceEpoch;
  try {
    for (const group of Object.keys(NAVIGATION_ORDER_KEYS) as NavigationOrderGroup[]) {
      const pending = workspaceStorage.getItem(pendingOrderKey(group));
      if (pending === null || navigationOrderWrites.has(group)) continue;
      workspaceStorage.setItem(NAVIGATION_ORDER_KEYS[group], pending);
      upsertNavigationOrder(group, pending);
    }
    window.dispatchEvent(new Event(NAVIGATION_ORDER_CHANGED));
    const { records: existing, versions } = await listWorkspaceRecordsForHydration();
    if (epoch !== workspaceEpoch) return;
    const existingKeys = new Set(existing.map((r) => `${r.entityType}\0${r.scopeKey}\0${r.recordKey}`));

    // 1. Hydrate localStorage from SQLite for active records missing in this WebView origin,
    //    and prune stale localStorage keys for tombstoned (deleted) records.
    const hydratedLineComments: Record<string, Record<string, unknown[]>> = {};
    let hasHydratedLineComments = false;
    const deletedLineCommentKeys = new Set<string>();
    const ghostGlobalNotes: WorkspaceRecord[] = [];
    for (const record of existing) {
      if (cacheNavigationOrder(record, versions)) continue;
      if (record.entityType === "code_review_note" && RESERVED_CODE_REVIEW_SCOPES.has(record.scopeKey)) {
        workspaceStorage.removeItem(`nodalstudio:code-review:${record.scopeKey}:${record.recordKey}`);
        continue;
      }
      if (isGhostGlobalNoteRecord(record)) {
        workspaceStorage.removeItem(`nodalstudio:code-review:${record.scopeKey}:${record.recordKey}`);
        if (!record.deletedAt) ghostGlobalNotes.push(record);
        continue;
      }
      const deleted = Boolean(record.deletedAt);
      if (record.entityType === "user_preference") {
        if (!(PREF_KEYS as readonly string[]).includes(record.recordKey)) continue;
        if (deleted) {
          workspaceStorage.removeItem(record.recordKey);
        } else if (workspaceStorage.getItem(record.recordKey) === null) {
          try {
            const parsed = JSON.parse(record.payloadJson) as { value?: string };
            if (typeof parsed.value === "string") workspaceStorage.setItem(record.recordKey, parsed.value);
          } catch { /* ignore malformed */ }
        }
      } else if (record.entityType === "saved_query") {
        const key = `nodalstudio.saved-queries.v1:${encodeURIComponent(record.scopeKey)}`;
        if (deleted) workspaceStorage.removeItem(key);
        else if (workspaceStorage.getItem(key) === null) workspaceStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "query_draft") {
        const key = `nodalstudio.query-draft.v1:${encodeURIComponent(record.scopeKey)}`;
        if (deleted) workspaceStorage.removeItem(key);
        else if (workspaceStorage.getItem(key) === null) workspaceStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "preflight_review") {
        const key = `nodalstudio:preflight-reviews:v1:${record.scopeKey}`;
        if (deleted) workspaceStorage.removeItem(key);
        else if (workspaceStorage.getItem(key) === null) workspaceStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "code_review_note") {
        const key = `nodalstudio:code-review:${record.scopeKey}:${record.recordKey}`;
        if (deleted) workspaceStorage.removeItem(key);
        else if (workspaceStorage.getItem(key) === null) workspaceStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "code_review_line_comment") {
        if (deleted) {
          deletedLineCommentKeys.add(`${record.scopeKey}\0${record.recordKey}`);
        } else {
          try {
            const parsed: unknown = JSON.parse(record.payloadJson);
            if (Array.isArray(parsed) && parsed.length > 0) {
              hydratedLineComments[record.scopeKey] ??= {};
              hydratedLineComments[record.scopeKey][record.recordKey] = parsed;
              hasHydratedLineComments = true;
            }
          } catch { /* ignore malformed */ }
        }
      }
    }
    if (deletedLineCommentKeys.size > 0) {
      const existingLineCommentsRaw = workspaceStorage.getItem(LINE_COMMENTS_STORAGE_KEY);
      if (existingLineCommentsRaw) {
        try {
          const parsed: unknown = JSON.parse(existingLineCommentsRaw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const byScope = parsed as Record<string, Record<string, unknown>>;
            let changed = false;
            for (const entry of deletedLineCommentKeys) {
              const [scopeKey, recordKey] = entry.split("\0");
              if (byScope[scopeKey] && recordKey in byScope[scopeKey]) {
                delete byScope[scopeKey][recordKey];
                if (Object.keys(byScope[scopeKey]).length === 0) delete byScope[scopeKey];
                changed = true;
              }
            }
            if (changed) {
              if (Object.keys(byScope).length > 0) {
                workspaceStorage.setItem(LINE_COMMENTS_STORAGE_KEY, JSON.stringify(byScope));
              } else {
                workspaceStorage.removeItem(LINE_COMMENTS_STORAGE_KEY);
              }
            }
          }
        } catch { /* ignore malformed */ }
      }
    }
    if (hasHydratedLineComments && workspaceStorage.getItem(LINE_COMMENTS_STORAGE_KEY) === null) {
      workspaceStorage.setItem(LINE_COMMENTS_STORAGE_KEY, JSON.stringify(hydratedLineComments));
    }

    // 2. Migrate any legacy localStorage items that are not yet in SQLite.
    const toMigrate: UpsertWorkspaceRecordInput[] = [];
    for (const prefKey of PREF_KEYS) {
      const value = workspaceStorage.getItem(prefKey);
      if (value !== null && !existingKeys.has(`user_preference\0global\0${prefKey}`)) {
        toMigrate.push({
          entityType: "user_preference",
          scopeKey: "global",
          recordKey: prefKey,
          payloadJson: JSON.stringify({ value }),
        });
      }
    }

    const lineCommentsRaw = workspaceStorage.getItem(LINE_COMMENTS_STORAGE_KEY);
    if (lineCommentsRaw) {
      try {
        const parsed: unknown = JSON.parse(lineCommentsRaw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [scopeKey, byPath] of Object.entries(parsed as Record<string, unknown>)) {
            if (!byPath || typeof byPath !== "object" || Array.isArray(byPath)) continue;
            for (const [path, list] of Object.entries(byPath as Record<string, unknown>)) {
              if (!Array.isArray(list) || list.length === 0) continue;
              if (!existingKeys.has(`code_review_line_comment\0${scopeKey}\0${path}`)) {
                toMigrate.push({
                  entityType: "code_review_line_comment",
                  scopeKey,
                  recordKey: path,
                  payloadJson: JSON.stringify(list),
                });
              }
            }
          }
        }
      } catch { /* ignore malformed */ }
    }

    const pollutedLocalKeys: string[] = [];
    for (const key of workspaceStorage.keys()) {
      if (!key) continue;
      const raw = workspaceStorage.getItem(key);
      if (!raw) continue;

      if (key.startsWith("nodalstudio.saved-queries.v1:")) {
        const scopeKey = decodeURIComponent(key.slice("nodalstudio.saved-queries.v1:".length));
        if (scopeKey && !existingKeys.has(`saved_query\0${scopeKey}\0list`)) {
          toMigrate.push({ entityType: "saved_query", scopeKey, recordKey: "list", payloadJson: raw });
        }
      } else if (key.startsWith("nodalstudio.query-draft.v1:")) {
        const scopeKey = decodeURIComponent(key.slice("nodalstudio.query-draft.v1:".length));
        if (scopeKey && !existingKeys.has(`query_draft\0${scopeKey}\0draft`)) {
          toMigrate.push({ entityType: "query_draft", scopeKey, recordKey: "draft", payloadJson: raw });
        }
      } else if (key.startsWith("nodalstudio:preflight-reviews:v1:")) {
        const scopeKey = key.slice("nodalstudio:preflight-reviews:v1:".length);
        if (scopeKey && !existingKeys.has(`preflight_review\0${scopeKey}\0reviews`)) {
          toMigrate.push({ entityType: "preflight_review", scopeKey, recordKey: "reviews", payloadJson: raw });
        }
      } else if (key.startsWith("nodalstudio:code-review:") && !NON_NOTE_CODE_REVIEW_KEYS.has(key)) {
        const rest = key.slice("nodalstudio:code-review:".length);
        if (rest.startsWith(`${GLOBAL_NOTE_SCOPE}:`) || rest.startsWith(`${NAVIGATION_ORDER_SCOPE}:`)) {
          pollutedLocalKeys.push(key);
          continue;
        }
        const sep = rest.indexOf(":");
        if (sep > 0 && sep < rest.length - 1) {
          const scopeKey = rest.slice(0, sep);
          const recordKey = rest.slice(sep + 1);
          if (scopeKey === "nodalstudio" && recordKey.startsWith("personal-note:")) {
            pollutedLocalKeys.push(key);
            continue;
          }
          if (!existingKeys.has(`code_review_note\0${scopeKey}\0${recordKey}`)) {
            toMigrate.push({ entityType: "code_review_note", scopeKey, recordKey, payloadJson: raw });
          }
        }
      }
    }
    for (const key of pollutedLocalKeys) {
      workspaceStorage.removeItem(key);
    }

    window.dispatchEvent(new Event(NAVIGATION_ORDER_CHANGED));
    window.dispatchEvent(new Event(NAVIGATION_STASH_CHANGED));
    if (ghostGlobalNotes.length > 0) {
      await Promise.allSettled(
        ghostGlobalNotes.map((ghost) =>
          deleteWorkspaceRecord("code_review_note", ghost.scopeKey, ghost.recordKey, ghost.workspaceId),
        ),
      );
    }
    if (epoch === workspaceEpoch && toMigrate.length > 0) {
      await batchUpsertWorkspaceRecords(toMigrate);
    }
  } catch {
    // Non-fatal: localStorage fallback remains usable.
  }
}

/**
 * Re-applies synced SQLite `workspace_records` (including tombstones) into frontend
 * caches and notifies active views after a cross-device sync merge completes.
 */
export async function rehydrateWorkspaceRecordsFromSqlite(): Promise<void> {
  if (!isDesktopRecordStoreAvailable() || workspaceGeneration() === undefined) return;
  const epoch = workspaceEpoch;
  try {
    const { records: all, versions } = await listWorkspaceRecordsForHydration();
    if (epoch !== workspaceEpoch) return;
    const syncedLineComments: Record<string, Record<string, unknown[]>> = {};
    let touchedLineComments = false;

    for (const record of all) {
      if (cacheNavigationOrder(record, versions)) continue;
      if (record.entityType === "code_review_note" && (RESERVED_CODE_REVIEW_SCOPES.has(record.scopeKey) || isGhostGlobalNoteRecord(record))) {
        workspaceStorage.removeItem(`nodalstudio:code-review:${record.scopeKey}:${record.recordKey}`);
        continue;
      }
      const deleted = Boolean(record.deletedAt);
      if (record.entityType === "user_preference") {
        if (!(PREF_KEYS as readonly string[]).includes(record.recordKey)) continue;
        if (deleted) {
          workspaceStorage.removeItem(record.recordKey);
        } else {
          try {
            const parsed = JSON.parse(record.payloadJson) as { value?: string };
            if (typeof parsed.value === "string") workspaceStorage.setItem(record.recordKey, parsed.value);
          } catch { /* ignore malformed */ }
        }
      } else if (record.entityType === "saved_query") {
        const key = `nodalstudio.saved-queries.v1:${encodeURIComponent(record.scopeKey)}`;
        if (deleted) workspaceStorage.removeItem(key);
        else workspaceStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "query_draft") {
        const key = `nodalstudio.query-draft.v1:${encodeURIComponent(record.scopeKey)}`;
        if (deleted) workspaceStorage.removeItem(key);
        else workspaceStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "preflight_review") {
        const key = `nodalstudio:preflight-reviews:v1:${record.scopeKey}`;
        if (deleted) workspaceStorage.removeItem(key);
        else workspaceStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "code_review_note") {
        const key = `nodalstudio:code-review:${record.scopeKey}:${record.recordKey}`;
        if (deleted) workspaceStorage.removeItem(key);
        else workspaceStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "code_review_line_comment") {
        touchedLineComments = true;
        if (!deleted) {
          try {
            const parsed: unknown = JSON.parse(record.payloadJson);
            if (Array.isArray(parsed) && parsed.length > 0) {
              syncedLineComments[record.scopeKey] ??= {};
              syncedLineComments[record.scopeKey][record.recordKey] = parsed;
            }
          } catch { /* ignore malformed */ }
        }
      }
    }

    if (touchedLineComments) {
      if (Object.keys(syncedLineComments).length > 0) {
        workspaceStorage.setItem(LINE_COMMENTS_STORAGE_KEY, JSON.stringify(syncedLineComments));
      } else {
        workspaceStorage.removeItem(LINE_COMMENTS_STORAGE_KEY);
      }
    }

    window.dispatchEvent(new Event("nodalstudio:agent-records-changed"));
    window.dispatchEvent(new Event("nodalstudio:code-line-comments-changed"));
    window.dispatchEvent(new Event("nodalstudio:code-review-notes-changed"));
    window.dispatchEvent(new Event(NAVIGATION_ORDER_CHANGED));
    window.dispatchEvent(new Event(NAVIGATION_STASH_CHANGED));
  } catch {
    // Non-fatal: keep UI responsive.
  }
}
