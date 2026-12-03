import { invoke } from "./desktop-invoke";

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
  | "agent_run";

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

export function listWorkspaceRecords(
  entityType?: WorkspaceEntityType,
  scopeKey?: string,
  includeDeleted = false,
): Promise<WorkspaceRecord[]> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve([]);
  return invoke<WorkspaceRecord[]>("list_workspace_records", {
    input: {
      entityType: entityType ?? null,
      scopeKey: scopeKey ?? null,
      includeDeleted,
    },
  });
}

export function upsertWorkspaceRecord(input: UpsertWorkspaceRecordInput): Promise<WorkspaceRecord | null> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve(null);
  return invoke<WorkspaceRecord>("upsert_workspace_record", { input });
}

export function batchUpsertWorkspaceRecords(records: UpsertWorkspaceRecordInput[]): Promise<number> {
  if (!isDesktopRecordStoreAvailable() || !records.length) return Promise.resolve(0);
  return invoke<number>("batch_upsert_workspace_records", { records });
}

export function deleteWorkspaceRecord(
  entityType: WorkspaceEntityType,
  scopeKey: string,
  recordKey: string,
  workspaceId?: string,
): Promise<boolean> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve(false);
  return invoke<boolean>("delete_workspace_record", {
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

const PREF_KEYS = [
  "nodalstudio.code.markdownPreview",
  "nodalstudio:code-review:compact-folders",
  "nodalstudio:code-review:last-project-id",
  "nodalstudio:code-review:preview-tab",
  "nodalstudio:table-data:row-panel-width",
] as const;

const LINE_COMMENTS_STORAGE_KEY = "nodalstudio:code-review:line-comments:v1";
const NON_NOTE_CODE_REVIEW_KEYS = new Set<string>([
  LINE_COMMENTS_STORAGE_KEY,
  "nodalstudio:code-review:compact-folders",
  "nodalstudio:code-review:last-project-id",
  "nodalstudio:code-review:preview-tab",
]);

let hydrationStarted = false;

/**
 * Hydrates frontend caches from SQLite on desktop startup and migrates any
 * legacy `localStorage` records into `workspace_records` (idempotent).
 */
export async function hydrateWorkspaceRecordsFromSqlite(): Promise<void> {
  if (hydrationStarted || !isDesktopRecordStoreAvailable()) return;
  hydrationStarted = true;
  try {
    const existing = await listWorkspaceRecords(undefined, undefined, true);
    const existingKeys = new Set(existing.map((r) => `${r.entityType}\0${r.scopeKey}\0${r.recordKey}`));

    // 1. Hydrate localStorage from SQLite for active records missing in this WebView origin,
    //    and prune stale localStorage keys for tombstoned (deleted) records.
    const hydratedLineComments: Record<string, Record<string, unknown[]>> = {};
    let hasHydratedLineComments = false;
    const deletedLineCommentKeys = new Set<string>();
    for (const record of existing) {
      const deleted = Boolean(record.deletedAt);
      if (record.entityType === "user_preference") {
        if (!(PREF_KEYS as readonly string[]).includes(record.recordKey)) continue;
        if (deleted) {
          window.localStorage.removeItem(record.recordKey);
        } else if (window.localStorage.getItem(record.recordKey) === null) {
          try {
            const parsed = JSON.parse(record.payloadJson) as { value?: string };
            if (typeof parsed.value === "string") window.localStorage.setItem(record.recordKey, parsed.value);
          } catch { /* ignore malformed */ }
        }
      } else if (record.entityType === "saved_query") {
        const key = `nodalstudio.saved-queries.v1:${encodeURIComponent(record.scopeKey)}`;
        if (deleted) window.localStorage.removeItem(key);
        else if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "query_draft") {
        const key = `nodalstudio.query-draft.v1:${encodeURIComponent(record.scopeKey)}`;
        if (deleted) window.localStorage.removeItem(key);
        else if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "preflight_review") {
        const key = `nodalstudio:preflight-reviews:v1:${record.scopeKey}`;
        if (deleted) window.localStorage.removeItem(key);
        else if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "code_review_note") {
        const key = `nodalstudio:code-review:${record.scopeKey}:${record.recordKey}`;
        if (deleted) window.localStorage.removeItem(key);
        else if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, record.payloadJson);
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
      const existingLineCommentsRaw = window.localStorage.getItem(LINE_COMMENTS_STORAGE_KEY);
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
                window.localStorage.setItem(LINE_COMMENTS_STORAGE_KEY, JSON.stringify(byScope));
              } else {
                window.localStorage.removeItem(LINE_COMMENTS_STORAGE_KEY);
              }
            }
          }
        } catch { /* ignore malformed */ }
      }
    }
    if (hasHydratedLineComments && window.localStorage.getItem(LINE_COMMENTS_STORAGE_KEY) === null) {
      window.localStorage.setItem(LINE_COMMENTS_STORAGE_KEY, JSON.stringify(hydratedLineComments));
    }

    // 2. Migrate any legacy localStorage items that are not yet in SQLite.
    const toMigrate: UpsertWorkspaceRecordInput[] = [];
    for (const prefKey of PREF_KEYS) {
      const value = window.localStorage.getItem(prefKey);
      if (value !== null && !existingKeys.has(`user_preference\0global\0${prefKey}`)) {
        toMigrate.push({
          entityType: "user_preference",
          scopeKey: "global",
          recordKey: prefKey,
          payloadJson: JSON.stringify({ value }),
        });
      }
    }

    const lineCommentsRaw = window.localStorage.getItem(LINE_COMMENTS_STORAGE_KEY);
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

    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key) continue;
      const raw = window.localStorage.getItem(key);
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
        const sep = rest.indexOf(":");
        if (sep > 0 && sep < rest.length - 1) {
          const scopeKey = rest.slice(0, sep);
          const recordKey = rest.slice(sep + 1);
          if (!existingKeys.has(`code_review_note\0${scopeKey}\0${recordKey}`)) {
            toMigrate.push({ entityType: "code_review_note", scopeKey, recordKey, payloadJson: raw });
          }
        }
      }
    }

    if (toMigrate.length > 0) {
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
  if (!isDesktopRecordStoreAvailable()) return;
  try {
    const all = await listWorkspaceRecords(undefined, undefined, true);
    const syncedLineComments: Record<string, Record<string, unknown[]>> = {};
    let touchedLineComments = false;

    for (const record of all) {
      const deleted = Boolean(record.deletedAt);
      if (record.entityType === "user_preference") {
        if (!(PREF_KEYS as readonly string[]).includes(record.recordKey)) continue;
        if (deleted) {
          window.localStorage.removeItem(record.recordKey);
        } else {
          try {
            const parsed = JSON.parse(record.payloadJson) as { value?: string };
            if (typeof parsed.value === "string") window.localStorage.setItem(record.recordKey, parsed.value);
          } catch { /* ignore malformed */ }
        }
      } else if (record.entityType === "saved_query") {
        const key = `nodalstudio.saved-queries.v1:${encodeURIComponent(record.scopeKey)}`;
        if (deleted) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "query_draft") {
        const key = `nodalstudio.query-draft.v1:${encodeURIComponent(record.scopeKey)}`;
        if (deleted) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "preflight_review") {
        const key = `nodalstudio:preflight-reviews:v1:${record.scopeKey}`;
        if (deleted) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, record.payloadJson);
      } else if (record.entityType === "code_review_note") {
        const key = `nodalstudio:code-review:${record.scopeKey}:${record.recordKey}`;
        if (deleted) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, record.payloadJson);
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
        window.localStorage.setItem(LINE_COMMENTS_STORAGE_KEY, JSON.stringify(syncedLineComments));
      } else {
        window.localStorage.removeItem(LINE_COMMENTS_STORAGE_KEY);
      }
    }

    window.dispatchEvent(new Event("nodalstudio:agent-records-changed"));
    window.dispatchEvent(new Event("nodalstudio:code-line-comments-changed"));
    window.dispatchEvent(new Event("nodalstudio:code-review-notes-changed"));
  } catch {
    // Non-fatal: keep UI responsive.
  }
}
