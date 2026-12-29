import { workspaceStorage } from "../../platform/workspace-storage";
import { useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { deleteWorkspaceRecordInBackground, syncWorkspaceRecordInBackground } from "../../platform/workspace-records";

const savedQuery = z.object({ id: z.string(), name: z.string(), sql: z.string() });
export type SavedQuery = z.infer<typeof savedQuery>;
export type SaveQueryOutcome = { query: SavedQuery } | { error: "nameTaken" | "storageError" };

export const SAVED_QUERIES_CHANGED_EVENT = "nodalstudio:saved-queries-changed";

const prefix = "nodalstudio.saved-queries.v1:";
const emptySavedQueries: readonly SavedQuery[] = [];
const keyFor = (sourceId: string) => prefix + encodeURIComponent(sourceId);

function dispatchSavedQueriesChanged() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SAVED_QUERIES_CHANGED_EVENT));
  }
}

function read(sourceId: string): SavedQuery[] {
  return z.array(savedQuery).parse(JSON.parse(workspaceStorage.getItem(keyFor(sourceId)) ?? "[]"));
}

export function listSavedQueries(sourceId: string): SavedQuery[] {
  try { return read(sourceId); } catch { return []; }
}

export function saveNamedQuery(sourceId: string, name: string, sql: string, id?: string): SaveQueryOutcome {
  try {
    const queries = read(sourceId);
    const cleanName = name.trim();
    if (queries.some((query) => query.id !== id && query.name.toLocaleLowerCase() === cleanName.toLocaleLowerCase())) {
      return { error: "nameTaken" };
    }
    const query = { id: id ?? crypto.randomUUID(), name: cleanName, sql };
    const index = queries.findIndex((entry) => entry.id === query.id);
    if (index < 0) queries.push(query);
    else queries[index] = query;
    const raw = JSON.stringify(queries);
    workspaceStorage.setItem(keyFor(sourceId), raw);
    syncWorkspaceRecordInBackground({
      entityType: "saved_query",
      scopeKey: sourceId,
      recordKey: "list",
      payloadJson: raw,
    });
    dispatchSavedQueriesChanged();
    return { query };
  } catch {
    return { error: "storageError" };
  }
}

export function deleteNamedQuery(sourceId: string, id: string): boolean {
  try {
    const key = keyFor(sourceId);
    const queries = read(sourceId).filter((query) => query.id !== id);
    if (queries.length) {
      const raw = JSON.stringify(queries);
      workspaceStorage.setItem(key, raw);
      syncWorkspaceRecordInBackground({
        entityType: "saved_query",
        scopeKey: sourceId,
        recordKey: "list",
        payloadJson: raw,
      });
    } else {
      workspaceStorage.removeItem(key);
      deleteWorkspaceRecordInBackground("saved_query", sourceId, "list");
    }
    dispatchSavedQueriesChanged();
    return true;
  } catch {
    return false;
  }
}

export function clearSavedQueries(sourceId?: string): void {
  try {
    if (sourceId !== undefined) {
      workspaceStorage.removeItem(keyFor(sourceId));
      dispatchSavedQueriesChanged();
      return;
    }
    for (const key of workspaceStorage.keys()) {
      if (key?.startsWith(prefix)) workspaceStorage.removeItem(key);
    }
    dispatchSavedQueriesChanged();
  } catch { /* Storage may be unavailable when clearing a source or workspace. */ }
}

export function useSavedQueries(sourceId: string | undefined, enabled = true): readonly SavedQuery[] {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled || !sourceId || typeof window === "undefined") return;
    const onChange = () => setRevision((value) => value + 1);
    window.addEventListener(SAVED_QUERIES_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(SAVED_QUERIES_CHANGED_EVENT, onChange);
  }, [enabled, sourceId]);
  return useMemo(() => {
    void revision;
    if (!enabled || !sourceId) return emptySavedQueries;
    return listSavedQueries(sourceId);
  }, [enabled, revision, sourceId]);
}
