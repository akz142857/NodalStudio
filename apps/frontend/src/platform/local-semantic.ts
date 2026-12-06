import { createContext, useContext, useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "./desktop-invoke";

export type SemanticPackState = "ready" | "downloading" | "builtinFallback" | "notInstalled";
export type SemanticPackSource = "downloaded" | "builtin";

export interface SemanticIndexStatus {
  enabled: boolean;
  installed: boolean;
  modelId: string;
  indexedTables: number;
  storageBytes: number;
  packState: SemanticPackState;
  packSource: SemanticPackSource;
  downloadProgress: number | null;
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
export const SEMANTIC_STATUS_CHANGED_EVENT = "local-semantic-status-changed";
export const DEFAULT_SEMANTIC_STATUS: SemanticIndexStatus = Object.freeze({
  enabled: false,
  installed: false,
  modelId: "",
  indexedTables: 0,
  storageBytes: 0,
  packState: "notInstalled",
  packSource: "builtin",
  downloadProgress: null,
});

export const LocalSemanticEnabled = createContext(false);

const PACK_STATES: ReadonlySet<string> = new Set<SemanticPackState>([
  "ready",
  "downloading",
  "builtinFallback",
  "notInstalled",
]);
const PACK_SOURCES: ReadonlySet<string> = new Set<SemanticPackSource>([
  "downloaded",
  "builtin",
]);
const emptyHits: readonly SemanticRecallHit[] = [];
const inFlightSyncs = new Map<string, { sourceId: string; epoch: number; promise: Promise<SemanticSyncResult | undefined> }>();
const completedSyncs = new Map<string, string>();
const statusListeners = new Set<() => void>();
const modelRevisionListeners = new Set<() => void>();
const syncCompletedListeners = new Set<(sourceId: string, snapshotId: string) => void>();
const MAX_COMPLETED_SYNCS = 128;
let syncEpoch = 0;
let activeModelId = "";
let semanticModelRevision = 0;

function syncKey(sourceId: string, snapshotId: string, modelId = activeModelId) {
  return JSON.stringify([sourceId, snapshotId, modelId]);
}

function bumpSemanticModelRevision() {
  semanticModelRevision += 1;
  for (const listener of modelRevisionListeners) listener();
}

function observeSemanticStatus(raw?: Partial<SemanticIndexStatus> | null): SemanticIndexStatus {
  const status = normalizeSemanticStatus(raw);
  const nextModelId = status.modelId.trim();
  if (nextModelId && nextModelId !== activeModelId) {
    const hadPreviousModel = activeModelId !== "";
    const hadPriorSyncs = completedSyncs.size > 0 || inFlightSyncs.size > 0;
    const switchedToDownloaded = status.packState !== "downloading" && status.packSource === "downloaded" && hadPriorSyncs;
    const switchedActiveModel = status.packState !== "downloading" && hadPreviousModel;
    if (switchedActiveModel || switchedToDownloaded) {
      resetSemanticSyncState();
      activeModelId = nextModelId;
      bumpSemanticModelRevision();
    } else if (!hadPreviousModel) {
      activeModelId = nextModelId;
    }
  }
  return status;
}

function defaultStatus(): SemanticIndexStatus {
  return { ...DEFAULT_SEMANTIC_STATUS };
}

function normalizeSemanticStatus(raw?: Partial<SemanticIndexStatus> | null): SemanticIndexStatus {
  if (!raw) return defaultStatus();
  const enabled = Boolean(raw.enabled);
  const installed = Boolean(raw.installed);
  const modelId = typeof raw.modelId === "string" ? raw.modelId : "";
  const indexedTables = typeof raw.indexedTables === "number" && Number.isFinite(raw.indexedTables)
    ? raw.indexedTables
    : 0;
  const storageBytes = typeof raw.storageBytes === "number" && Number.isFinite(raw.storageBytes)
    ? raw.storageBytes
    : 0;
  const packState: SemanticPackState = typeof raw.packState === "string" && PACK_STATES.has(raw.packState)
    ? raw.packState
    : (installed ? "ready" : "notInstalled");
  const packSource: SemanticPackSource = typeof raw.packSource === "string" && PACK_SOURCES.has(raw.packSource)
    ? raw.packSource
    : "builtin";
  const downloadProgress = typeof raw.downloadProgress === "number" && Number.isFinite(raw.downloadProgress)
    ? raw.downloadProgress
    : null;
  return {
    enabled,
    installed,
    modelId,
    indexedTables,
    storageBytes,
    packState,
    packSource,
    downloadProgress,
  };
}

export function subscribeSemanticStatus(listener: () => void) {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
}

export function getSemanticModelRevision(): number {
  return semanticModelRevision;
}

export function subscribeSemanticModelRevision(listener: () => void) {
  modelRevisionListeners.add(listener);
  return () => { modelRevisionListeners.delete(listener); };
}

export function notifySemanticStatusChanged() {
  for (const listener of statusListeners) listener();
}

export function listenForSemanticStatus(): () => void {
  if (!isTauri()) return () => undefined;
  let disposed = false;
  const listener = listen<Partial<SemanticIndexStatus> | null | undefined>(
    SEMANTIC_STATUS_CHANGED_EVENT,
    (event) => {
      if (disposed) return;
      if (event && typeof event === "object" && "payload" in event) {
        observeSemanticStatus(event.payload);
      }
      notifySemanticStatusChanged();
    },
  );
  void listener.catch(() => undefined);
  return () => {
    disposed = true;
    void listener.then((unlisten) => unlisten()).catch(() => undefined);
  };
}

export function useSemanticStatusRevision(enabled = true): number {
  const [revision, setRevision] = useState(getSemanticModelRevision);

  useEffect(() => {
    if (!enabled || !isTauri()) return;
    const unlisten = listenForSemanticStatus();
    const unsubscribe = subscribeSemanticModelRevision(() => {
      setRevision(getSemanticModelRevision());
    });
    return () => {
      unsubscribe();
      unlisten();
    };
  }, [enabled]);

  return revision;
}

export function resetSemanticSyncState(sourceId?: string) {
  if (!sourceId) {
    syncEpoch += 1;
    activeModelId = "";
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
  const key = syncKey(sourceId, snapshotId, activeModelId);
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
      for (const listener of syncCompletedListeners) listener(sourceId, snapshotId);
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
    const status = await invoke<Partial<SemanticIndexStatus>>("semantic_index_status");
    return observeSemanticStatus(status);
  } catch {
    return defaultStatus();
  }
}

export function invalidateSemanticIndex() {
  resetSemanticSyncState();
  bumpSemanticModelRevision();
}

export async function clearSemanticIndex(): Promise<SemanticIndexStatus> {
  resetSemanticSyncState();
  if (!isTauri()) {
    bumpSemanticModelRevision();
    return defaultStatus();
  }
  const status = await invoke<Partial<SemanticIndexStatus>>("semantic_index_clear");
  resetSemanticSyncState();
  const normalized = observeSemanticStatus(status);
  bumpSemanticModelRevision();
  notifySemanticStatusChanged();
  return normalized;
}

export async function redownloadSemanticPack(): Promise<SemanticIndexStatus> {
  if (!isTauri()) return defaultStatus();
  const status = await invoke<Partial<SemanticIndexStatus>>("semantic_index_redownload");
  resetSemanticSyncState();
  const normalized = observeSemanticStatus(status);
  notifySemanticStatusChanged();
  return normalized;
}

export async function uninstallSemanticPack(): Promise<SemanticIndexStatus> {
  if (!isTauri()) return defaultStatus();
  const status = await invoke<Partial<SemanticIndexStatus>>("semantic_index_uninstall_pack");
  resetSemanticSyncState();
  const normalized = observeSemanticStatus(status);
  notifySemanticStatusChanged();
  return normalized;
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
  const [refreshTick, setRefreshTick] = useState(0);
  const [state, setState] = useState<{ key: string; hits: readonly SemanticRecallHit[] }>({
    key: "",
    hits: emptyHits,
  });
  const generationRef = useRef(0);

  useEffect(() => {
    if (!enabled || !sourceId || !snapshotId) return;
    const bump = () => setRefreshTick((tick) => tick + 1);
    const onModelChanged = () => {
      setState({ key: "", hits: emptyHits });
      bump();
    };
    const unsubModel = subscribeSemanticModelRevision(onModelChanged);
    const onSync = (syncedSourceId: string, syncedSnapshotId: string) => {
      if (syncedSourceId === sourceId && syncedSnapshotId === snapshotId) bump();
    };
    syncCompletedListeners.add(onSync);
    return () => {
      unsubModel();
      syncCompletedListeners.delete(onSync);
    };
  }, [enabled, snapshotId, sourceId]);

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
  }, [active, boundedLimit, refreshTick, requestKey, snapshotId, sourceId, trimmed]);

  return active && state.key === requestKey ? state.hits : emptyHits;
}
