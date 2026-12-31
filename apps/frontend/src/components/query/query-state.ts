import { workspaceStorage, onWorkspaceStorageReset } from "../../platform/workspace-storage";
import { z } from "zod";
import { codeQueryHandoffSchema } from "../../platform/code-view";
import type { QueryExecutionResult, WriteSqlExecutionResult } from "../../platform";
import { setUpdateBlocker } from "../../platform/update-guard";
import { deleteWorkspaceRecordInBackground, syncWorkspaceRecordInBackground } from "../../platform/workspace-records";
import type { SavedQuery } from "./saved-queries";
import { queryAgentStore } from "./query-agent-store";
import { queryResultStore } from "./query-result-store";

const draftOriginSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("project"), handoff: codeQueryHandoffSchema, sql: z.string() }),
  z.object({ kind: z.literal("ontology"), target: z.object({ id: z.string(), revision: z.number().int() }), sql: z.string() }),
  z.object({ kind: z.literal("unavailable") }),
]);
export type DraftOrigin = z.infer<typeof draftOriginSchema>;

function readOrigin(raw: unknown): DraftOrigin | undefined {
  if (raw === undefined) return undefined;
  const result = draftOriginSchema.safeParse(raw);
  return result.success ? result.data : { kind: "unavailable" };
}

export type QueryTab = "results" | "message" | "history" | number;

// Only the result cache owns the executed SQL. Remember which editor action
// produced these rows without retaining a second copy of the full document.
export interface QueryResultOrigin {
  scope: "document" | "selection" | "statement" | "explain";
  edited: boolean;
}

export interface QuerySession {
  draft: string;
  previousDraft?: { sql: string; rowLimit: number; origin?: DraftOrigin };
  origin?: DraftOrigin;
  savedQuery?: Pick<SavedQuery, "id" | "name">;
  outputSourceId?: string;
  outputConnectionRevision?: string;
  outputSnapshotId?: string;
  executedAt?: string;
  writeOperationId?: string;
  // A missing slot is an evicted result. Keep its index so later statement
  // numbers do not change when reopening a partially evicted batch.
  output?: { results: (QueryExecutionResult | undefined)[]; numbered: boolean; cachedIds?: string[]; origin?: QueryResultOrigin };
  writeExecution?: WriteSqlExecutionResult;
  // A blocked attempt has no database outcome. Its label belongs to this
  // message, even if the editor selection or read-only lock changes later.
  message?: string | { kind: "writeBlocked"; text: string };
  activeTab: QueryTab;
  rowLimit: number;
  resultHeight: number;
  outputCollapsed: boolean;
  outputResized?: boolean;
  outcome?: "succeeded" | "failed" | "cancelled" | "timedOut";
}

// The editor owns the displayed rows while mounted. An inactive source or a
// closed tab must not keep an independent strong reference after cache eviction.
type StoredSession = QuerySession & {
  cachedOutput?: { ids: string[]; numbered: boolean; origin?: QueryResultOrigin };
};

const sessions = new Map<string, StoredSession>();
const unsavedDrafts = new Set<string>();

export function queryOutputIds(output: QuerySession["output"]): string[] {
  return output?.cachedIds ?? output?.results.flatMap((result, index) => result ? [`${result.queryId}:${index}`] : []) ?? [];
}

function sessionWithoutRows(session: QuerySession): StoredSession {
  const { output, writeExecution } = session;
  if (!output && !writeExecution) return session;
  return {
    ...session,
    output: undefined,
    ...(output && { cachedOutput: { ids: queryOutputIds(output), numbered: output.numbered, origin: output.origin } }),
    // RETURNING rows are also referenced by the write receipt. Preserve counts
    // and notices for the summary, without retaining rows or the DDL snapshot.
    writeExecution: writeExecution && {
      ...writeExecution,
      refreshedCapture: undefined,
      statements: writeExecution.statements.map((statement) => ({
        ...statement, rowCount: statement.rowCount ?? statement.rows.length, rows: [],
      })),
    },
  };
}

/** Rehydrate only when an editor opens. Metadata reads must never pin result rows. */
export function openQuerySession(workspace: string, sourceId: string): QuerySession {
  const { cachedOutput, ...session }: StoredSession = loadQuerySession(workspace);
  if (!cachedOutput || session.outputSourceId !== sourceId) return session;
  return { ...session, output: cachedQueryOutput(sourceId, cachedOutput.ids, cachedOutput.numbered, cachedOutput.origin) };
}

// Resolve rows only when the batch completes. In-flight statements must not
// keep an independent array of large results that have already been released.
export function cachedQueryOutput(sourceId: string, ids: string[], numbered: boolean, origin?: QueryResultOrigin) {
  const results = ids.map((id) => queryResultStore.get(sourceId, id)?.result);
  return { results, numbered, cachedIds: ids, origin };
}

/** Once a tab falls out of the reopen list, its persisted draft is sufficient. */
export function forgetClosedQuerySession(workspace: string) {
  flushQueryDraft(workspace);
  if (!unsavedDrafts.has(workspace)) sessions.delete(workspace);
}

const pendingDraftWrites = new Map<string, ReturnType<typeof setTimeout>>();
// A failed WebView cleanup can leave pre-reset drafts readable. New edits
// remain available from sessions until the next startup.
let restoreStoredDrafts = true;
const DRAFT_SAVE_DELAY_MS = 240;
const draftPrefix = "nodalstudio.query-draft.v1:";
const draftKey = (workspace: string) => `${draftPrefix}${encodeURIComponent(workspace)}`;
export const legacyQueryWorkspaceKey = "query-workspace";
export const queryWorkspaceKey = (sourceId: string) => `${legacyQueryWorkspaceKey}:${sourceId}`;
export const unboundQueryWorkspaceKey = queryWorkspaceKey("no-source");

export const MIN_QUERY_RESULT_HEIGHT = 120;
export const MAX_QUERY_RESULT_HEIGHT = 650;

export function resizedQueryResultHeight(startHeight: number, startY: number, currentY: number): number {
  return Math.max(
    MIN_QUERY_RESULT_HEIGHT,
    Math.min(MAX_QUERY_RESULT_HEIGHT, startHeight + startY - currentY),
  );
}

export function loadQuerySession(sourceId: string): QuerySession {
  const existing = sessions.get(sourceId);
  if (existing) return existing;
  let draft = "";
  let previousDraft: QuerySession["previousDraft"];
  let savedQuery: QuerySession["savedQuery"];
  let restoreFailed = false;
  let origin: DraftOrigin | undefined;
  try {
    const stored: unknown = restoreStoredDrafts ? JSON.parse(workspaceStorage.getItem(draftKey(sourceId)) ?? "null") : null;
    if (stored && typeof stored === "object" && "draft" in stored && typeof stored.draft === "string") draft = stored.draft;
    if (stored && typeof stored === "object" && "origin" in stored) origin = readOrigin(stored.origin);
    if (stored && typeof stored === "object" && "previousDraft" in stored) {
      const previous = stored.previousDraft;
      if (previous && typeof previous === "object" && "sql" in previous && typeof previous.sql === "string"
        && "rowLimit" in previous && typeof previous.rowLimit === "number" && Number.isInteger(previous.rowLimit)
        && previous.rowLimit >= 1 && previous.rowLimit <= 5000) {
        previousDraft = { sql: previous.sql, rowLimit: previous.rowLimit };
        if ("origin" in previous) previousDraft.origin = readOrigin(previous.origin);
      }
    }
    if (stored && typeof stored === "object" && "savedQuery" in stored) {
      const saved = stored.savedQuery;
      if (saved && typeof saved === "object" && "id" in saved && "name" in saved
        && typeof saved.id === "string" && typeof saved.name === "string") savedQuery = { id: saved.id, name: saved.name };
    }
  } catch { restoreFailed = true; }
  return {
    draft,
    previousDraft,
    origin,
    savedQuery,
    message: restoreFailed ? "The saved SQL draft could not be restored from local storage." : undefined,
    activeTab: restoreFailed ? "message" : "results",
    rowLimit: 100,
    resultHeight: 310,
    outputCollapsed: false,
  };
}

function persistQueryDraft(sourceId: string, session: QuerySession): boolean {
  // Persist only the editor draft, never query results or database row contents.
  // The blocker survives QueryPage unmounting when Settings is opened.
  try {
    if (session.draft || session.previousDraft || session.savedQuery) {
      const raw = JSON.stringify({ draft: session.draft, previousDraft: session.previousDraft, savedQuery: session.savedQuery, origin: session.origin });
      workspaceStorage.setItem(draftKey(sourceId), raw);
      syncWorkspaceRecordInBackground({
        entityType: "query_draft",
        scopeKey: sourceId,
        recordKey: "draft",
        payloadJson: raw,
      });
    } else {
      workspaceStorage.removeItem(draftKey(sourceId));
      deleteWorkspaceRecordInBackground("query_draft", sourceId, "draft");
    }
    unsavedDrafts.delete(sourceId);
    setUpdateBlocker(`query-draft:${sourceId}`, undefined);
    return true;
  } catch {
    unsavedDrafts.add(sourceId);
    setUpdateBlocker(`query-draft:${sourceId}`, "save your SQL draft locally (open Query and edit it to retry, or copy and clear it)");
    return false;
  }
}

function cancelDraftWrite(workspace: string) {
  clearTimeout(pendingDraftWrites.get(workspace));
  pendingDraftWrites.delete(workspace);
}

export function flushQueryDraft(workspace: string) {
  if (!pendingDraftWrites.has(workspace)) return;
  cancelDraftWrite(workspace);
  const session = sessions.get(workspace);
  if (session) persistQueryDraft(workspace, session);
}

export function stageQuerySession(workspace: string, session: QuerySession) {
  const previous = sessions.get(workspace) ?? loadQuerySession(workspace);
  sessions.set(workspace, sessionWithoutRows(session));
  if (previous.draft === session.draft && previous.previousDraft === session.previousDraft
    && previous.savedQuery === session.savedQuery && previous.origin === session.origin) return;
  cancelDraftWrite(workspace);
  setUpdateBlocker(`query-draft:${workspace}`, "save your SQL draft locally");
  pendingDraftWrites.set(workspace, setTimeout(() => flushQueryDraft(workspace), DRAFT_SAVE_DELAY_MS));
}

export function saveQuerySession(sourceId: string, session: QuerySession): boolean {
  cancelDraftWrite(sourceId);
  sessions.set(sourceId, sessionWithoutRows(session));
  return persistQueryDraft(sourceId, session);
}

export function recoverQueryDraft(fromWorkspace: string, workspace: string, current: QuerySession): QuerySession {
  const previous = loadQuerySession(fromWorkspace);
  if (current.draft || current.previousDraft || (!previous.draft && !previous.previousDraft)) return current;
  const recovered = { ...current, draft: previous.draft, previousDraft: previous.previousDraft, savedQuery: undefined, origin: previous.origin };
  if (saveQuerySession(workspace, recovered)) {
    saveQuerySession(fromWorkspace, { ...previous, draft: "", previousDraft: undefined, savedQuery: undefined, origin: undefined });
  }
  return recovered;
}

/** Clears all in-memory and persisted SQL drafts/results associated with a removed data source. */
export function clearQuerySessionsForSource(sourceId: string): void {
  const base = queryWorkspaceKey(sourceId);
  const matchesSource = (workspace: string) => workspace === base || workspace.startsWith(`${base}:`);

  for (const key of workspaceStorage.keys()) {
    if (!key?.startsWith(draftPrefix)) continue;
    let workspace: string;
    try {
      workspace = decodeURIComponent(key.slice(draftPrefix.length));
    } catch {
      continue;
    }
    if (matchesSource(workspace)) {
      workspaceStorage.removeItem(key);
      deleteWorkspaceRecordInBackground("query_draft", workspace, "draft");
    }
  }

  for (const workspace of Array.from(sessions.keys())) {
    if (matchesSource(workspace)) {
      cancelDraftWrite(workspace);
      setUpdateBlocker(`query-draft:${workspace}`, undefined);
      unsavedDrafts.delete(workspace);
      sessions.delete(workspace);
    }
  }

  queryAgentStore.clearSource(sourceId);
  queryResultStore.clearSource(sourceId);
}

function clearSessionMemory() {
  for (const workspace of pendingDraftWrites.keys()) cancelDraftWrite(workspace);
  for (const workspace of sessions.keys()) setUpdateBlocker(`query-draft:${workspace}`, undefined);
  sessions.clear();
  unsavedDrafts.clear();
  restoreStoredDrafts = true;
  queryAgentStore.clearAll();
  queryResultStore.clearAll();
}

onWorkspaceStorageReset(clearSessionMemory);

/** Always reset memory. Return whether WebView draft cleanup also succeeded. */
export function clearQuerySessions(): boolean {
  clearSessionMemory();
  try {
    for (const key of workspaceStorage.keys()) {
      if (key?.startsWith(draftPrefix)) workspaceStorage.removeItem(key);
    }
  } catch {
    restoreStoredDrafts = false;
  }
  return restoreStoredDrafts;
}
