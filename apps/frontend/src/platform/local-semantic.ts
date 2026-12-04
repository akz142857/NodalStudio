import { createContext, useContext, useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { invoke } from "./desktop-invoke";

export interface SemanticIndexStatus {
  enabled: boolean;
  installed: boolean;
  modelId: string;
  indexedTables: number;
  storageBytes: number;
}

export interface SemanticSyncResult {
  indexedTables: number;
  skippedTables: number;
  removedTables: number;
}

export interface SemanticRecallHit {
  tableKey: string;
  score: number;
}

export const SEMANTIC_RECALL_DEBOUNCE_MS = 45;
export const DEFAULT_SEMANTIC_STATUS: SemanticIndexStatus = Object.freeze({
  enabled: false,
  installed: false,
  modelId: "",
  indexedTables: 0,
  storageBytes: 0,
});

export const LocalSemanticEnabled = createContext(false);

const emptyHits: readonly SemanticRecallHit[] = [];
const inFlightSyncs = new Map<string, { sourceId: string; epoch: number; promise: Promise<SemanticSyncResult | undefined> }>();
const completedSyncs = new Map<string, string>();
const statusListeners = new Set<() => void>();
const MAX_COMPLETED_SYNCS = 128;
let syncEpoch = 0;

function syncKey(sourceId: string, snapshotId: string) {
  return JSON.stringify([sourceId, snapshotId]);
}

function defaultStatus(): SemanticIndexStatus {
  return { ...DEFAULT_SEMANTIC_STATUS };
}

export function subscribeSemanticStatus(listener: () => void) {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
}

export function notifySemanticStatusChanged() {
  for (const listener of statusListeners) listener();
}

export function resetSemanticSyncState(sourceId?: string) {
  if (!sourceId) {
    syncEpoch += 1;
    completedSyncs.clear();
    inFlightSyncs.clear();
    return;
  }
  for (const [key, owner] of completedSyncs) {
    if (owner === sourceId) completedSyncs.delete(key);
  }
  for (const [key, entry] of inFlightSyncs) {
    if (entry.sourceId === sourceId) inFlightSyncs.delete(key);
  }
}

export function syncSemanticIndex(
  sourceId: string | undefined,
  snapshotId: string | undefined,
): Promise<SemanticSyncResult | undefined> {
  if (!isTauri() || !sourceId || !snapshotId) return Promise.resolve(undefined);
  const key = syncKey(sourceId, snapshotId);
  if (completedSyncs.has(key)) return Promise.resolve(undefined);
  const active = inFlightSyncs.get(key);
  if (active) return active.promise;
  const epoch = syncEpoch;
  const promise = invoke<SemanticSyncResult>("semantic_index_sync", {
    input: { sourceId, snapshotId },
  }).then((result) => {
    const current = inFlightSyncs.get(key);
    const stillCurrent = current?.promise === promise && epoch === syncEpoch;
    if (current?.promise === promise) inFlightSyncs.delete(key);
    if (stillCurrent) {
      completedSyncs.set(key, sourceId);
      if (completedSyncs.size > MAX_COMPLETED_SYNCS) {
        const oldest = completedSyncs.keys().next().value;
        if (oldest !== undefined) completedSyncs.delete(oldest);
      }
      notifySemanticStatusChanged();
    }
    return result;
  }).catch(() => {
    const current = inFlightSyncs.get(key);
    if (current?.promise === promise) inFlightSyncs.delete(key);
    return undefined;
  });
  inFlightSyncs.set(key, { sourceId, epoch, promise });
  return promise;
}

export async function getSemanticIndexStatus(): Promise<SemanticIndexStatus> {
  if (!isTauri()) return defaultStatus();
  try {
    const status = await invoke<SemanticIndexStatus>("semantic_index_status");
    return status ?? defaultStatus();
  } catch {
    return defaultStatus();
  }
}

export async function clearSemanticIndex(): Promise<SemanticIndexStatus> {
  resetSemanticSyncState();
  if (!isTauri()) return defaultStatus();
  const status = await invoke<SemanticIndexStatus>("semantic_index_clear");
  resetSemanticSyncState();
  notifySemanticStatusChanged();
  return status ?? defaultStatus();
}

export function useSemanticRecall(
  sourceId: string | undefined,
  snapshotId: string | undefined,
  query: string,
  shouldQuery: boolean,
  limit = 10,
): readonly SemanticRecallHit[] {
  const enabled = useContext(LocalSemanticEnabled) && isTauri();
  const trimmed = query.trim();
  const boundedLimit = Math.max(1, Math.floor(limit));
  const active = Boolean(enabled && shouldQuery && sourceId && snapshotId && trimmed.length >= 2);
  const requestKey = active ? JSON.stringify([sourceId, snapshotId, trimmed, boundedLimit]) : "";
  const [state, setState] = useState<{ key: string; hits: readonly SemanticRecallHit[] }>({
    key: "",
    hits: emptyHits,
  });
  const generationRef = useRef(0);

  useEffect(() => {
    const generation = ++generationRef.current;
    if (!active || !sourceId || !snapshotId) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void invoke<SemanticRecallHit[]>("semantic_index_search", {
        input: { sourceId, snapshotId, query: trimmed, limit: boundedLimit },
      }).then((result) => {
        if (cancelled || generationRef.current !== generation) return;
        const hits = Array.isArray(result)
          ? result.filter(
            (item): item is SemanticRecallHit =>
              Boolean(item)
              && typeof item.tableKey === "string"
              && item.tableKey.length > 0
              && typeof item.score === "number"
              && Number.isFinite(item.score)
              && item.score > 0,
          )
          : emptyHits;
        setState({ key: requestKey, hits: hits.length ? hits : emptyHits });
      }).catch(() => {
        if (cancelled || generationRef.current !== generation) return;
        setState({ key: requestKey, hits: emptyHits });
      });
    }, SEMANTIC_RECALL_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      generationRef.current += 1;
    };
  }, [active, boundedLimit, requestKey, snapshotId, sourceId, trimmed]);

  return active && state.key === requestKey ? state.hits : emptyHits;
}
