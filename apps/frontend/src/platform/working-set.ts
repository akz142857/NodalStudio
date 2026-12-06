import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
import type { CodeTableLink } from "./code-table-links";
import { LocalAdaptationEnabled } from "./local-adaptation";

export const WORKING_SET_HALF_LIFE_MS = 20 * 60 * 1_000;
export const WORKING_SET_NEIGHBOR_WEIGHT = 0.35;
export const WORKING_SET_BRIDGE_WEIGHT = 0.7;

const DECAY_LAMBDA = Math.LN2 / WORKING_SET_HALF_LIFE_MS;
const MIN_DECAYED_SCORE = 0.05;
const MAX_ENTRY_SCORE = 12;
const MAX_ENTRIES_PER_SCOPE = 64;
const MAX_SCOPES = 64;

interface WorkingEntry {
  score: number;
  updatedAt: number;
}

export type WorkingSetScope =
  | { type: "database"; sourceId: string }
  | { type: "project"; projectId: string };

export interface WorkingSetBridge {
  projectId?: string;
  codeLinks?: readonly CodeTableLink[];
}

export const WorkingSetBridgeContext = createContext<WorkingSetBridge | undefined>(undefined);

const emptyScores: ReadonlyMap<string, number> = new Map();
const tableScopes = new Map<string, Map<string, WorkingEntry>>();
const suppressedTableBridges = new Map<string, Set<string>>();
const fileScopes = new Map<string, Map<string, WorkingEntry>>();
const listeners = new Set<() => void>();
let version = 0;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify() {
  version += 1;
  for (const listener of listeners) listener();
}

function decayedScore(entry: WorkingEntry, now: number): number {
  const elapsed = Math.max(0, now - entry.updatedAt);
  return entry.score * Math.exp(-DECAY_LAMBDA * elapsed);
}

function pruneEntries(scopeMap: Map<string, WorkingEntry>, now: number) {
  for (const [key, entry] of scopeMap) {
    if (decayedScore(entry, now) < MIN_DECAYED_SCORE) scopeMap.delete(key);
  }
  if (scopeMap.size <= MAX_ENTRIES_PER_SCOPE) return;
  const sorted = [...scopeMap.entries()]
    .map(([key, entry]) => [key, decayedScore(entry, now)] as const)
    .sort((a, b) => a[1] - b[1]);
  for (const [key] of sorted.slice(0, scopeMap.size - MAX_ENTRIES_PER_SCOPE)) {
    scopeMap.delete(key);
  }
}

function ensureScope(scopes: Map<string, Map<string, WorkingEntry>>, id: string): Map<string, WorkingEntry> {
  let scopeMap = scopes.get(id);
  if (scopeMap) {
    // Refresh insertion order so active scopes stay retained.
    scopes.delete(id);
    scopes.set(id, scopeMap);
    return scopeMap;
  }
  scopeMap = new Map<string, WorkingEntry>();
  scopes.set(id, scopeMap);
  if (scopes.size > MAX_SCOPES) {
    const oldest = scopes.keys().next().value;
    if (oldest !== undefined) scopes.delete(oldest);
  }
  return scopeMap;
}

function bumpEntry(scopeMap: Map<string, WorkingEntry>, key: string, weight: number, now: number) {
  const existing = scopeMap.get(key);
  const current = existing ? decayedScore(existing, now) : 0;
  scopeMap.set(key, { score: Math.min(MAX_ENTRY_SCORE, current + weight), updatedAt: now });
}

export function recordWorkingTable(
  sourceId: string | undefined,
  tableKey: string | undefined,
  neighborKeys?: readonly string[],
) {
  if (!sourceId || !tableKey) return;
  suppressedTableBridges.get(sourceId)?.delete(tableKey);
  const now = Date.now();
  const scopeMap = ensureScope(tableScopes, sourceId);
  bumpEntry(scopeMap, tableKey, 1, now);
  if (neighborKeys?.length) {
    const seen = new Set<string>([tableKey]);
    for (const neighbor of neighborKeys) {
      if (!neighbor || seen.has(neighbor)) continue;
      seen.add(neighbor);
      if (suppressedTableBridges.get(sourceId)?.has(neighbor)) continue;
      bumpEntry(scopeMap, neighbor, WORKING_SET_NEIGHBOR_WEIGHT, now);
    }
  }
  pruneEntries(scopeMap, now);
  notify();
}

export function forgetWorkingTable(sourceId: string | undefined, tableKey: string | undefined) {
  if (!sourceId || !tableKey) return;
  const scopeMap = tableScopes.get(sourceId);
  const removed = scopeMap?.delete(tableKey) ?? false;
  if (scopeMap?.size === 0) tableScopes.delete(sourceId);
  let suppressed = suppressedTableBridges.get(sourceId);
  if (!suppressed) {
    suppressed = new Set<string>();
    suppressedTableBridges.set(sourceId, suppressed);
  }
  const newlySuppressed = !suppressed.has(tableKey);
  suppressed.add(tableKey);
  if (removed || newlySuppressed) notify();
}

export function recordWorkingFile(projectId: string | undefined, filePath: string | undefined) {
  if (!projectId || !filePath || filePath.startsWith("\0")) return;
  const now = Date.now();
  const scopeMap = ensureScope(fileScopes, projectId);
  bumpEntry(scopeMap, filePath, 1, now);
  pruneEntries(scopeMap, now);
  notify();
}

export function clearWorkingSet(scope?: WorkingSetScope) {
  if (!scope) {
    if (!tableScopes.size && !fileScopes.size && !suppressedTableBridges.size) return;
    tableScopes.clear();
    suppressedTableBridges.clear();
    fileScopes.clear();
    notify();
    return;
  }
  if (scope.type === "database") {
    const removed = tableScopes.delete(scope.sourceId);
    const removedSuppressed = suppressedTableBridges.delete(scope.sourceId);
    if (removed || removedSuppressed) notify();
    return;
  }
  if (fileScopes.delete(scope.projectId)) notify();
}

export function getWorkingSetTables(
  sourceId: string | undefined,
  codeLinks?: readonly CodeTableLink[],
  projectId?: string,
  now = Date.now(),
): ReadonlyMap<string, number> {
  if (!sourceId) return emptyScores;
  const scores = new Map<string, number>();
  const directMap = tableScopes.get(sourceId);
  if (directMap?.size) {
    for (const [tableKey, entry] of directMap) {
      const score = decayedScore(entry, now);
      if (score >= MIN_DECAYED_SCORE) scores.set(tableKey, score);
    }
  }
  if (projectId && codeLinks?.length) {
    const activeFiles = fileScopes.get(projectId);
    if (activeFiles?.size) {
      const seenBridges = new Set<string>();
      const suppressed = suppressedTableBridges.get(sourceId);
      for (const link of codeLinks) {
        if (!link.tableKey || !link.filePath || suppressed?.has(link.tableKey)) continue;
        const pairKey = `${link.filePath}\0${link.tableKey}`;
        if (seenBridges.has(pairKey)) continue;
        const fileEntry = activeFiles.get(link.filePath);
        if (!fileEntry) continue;
        const fileScore = decayedScore(fileEntry, now);
        if (fileScore < MIN_DECAYED_SCORE) continue;
        seenBridges.add(pairKey);
        const bridged = fileScore * WORKING_SET_BRIDGE_WEIGHT;
        scores.set(link.tableKey, Math.min(MAX_ENTRY_SCORE, (scores.get(link.tableKey) ?? 0) + bridged));
      }
    }
  }
  return scores.size ? scores : emptyScores;
}

export function getWorkingSetFiles(
  projectId: string | undefined,
  sourceId?: string,
  codeLinks?: readonly CodeTableLink[],
  now = Date.now(),
): ReadonlyMap<string, number> {
  if (!projectId) return emptyScores;
  const scores = new Map<string, number>();
  const directMap = fileScopes.get(projectId);
  if (directMap?.size) {
    for (const [filePath, entry] of directMap) {
      const score = decayedScore(entry, now);
      if (score >= MIN_DECAYED_SCORE) scores.set(filePath, score);
    }
  }
  if (sourceId && codeLinks?.length) {
    const activeTables = tableScopes.get(sourceId);
    if (activeTables?.size) {
      const seenBridges = new Set<string>();
      const suppressed = suppressedTableBridges.get(sourceId);
      for (const link of codeLinks) {
        if (!link.tableKey || !link.filePath || suppressed?.has(link.tableKey)) continue;
        const pairKey = `${link.tableKey}\0${link.filePath}`;
        if (seenBridges.has(pairKey)) continue;
        const tableEntry = activeTables.get(link.tableKey);
        if (!tableEntry) continue;
        const tableScore = decayedScore(tableEntry, now);
        if (tableScore < MIN_DECAYED_SCORE) continue;
        seenBridges.add(pairKey);
        const bridged = tableScore * WORKING_SET_BRIDGE_WEIGHT;
        scores.set(link.filePath, Math.min(MAX_ENTRY_SCORE, (scores.get(link.filePath) ?? 0) + bridged));
      }
    }
  }
  return scores.size ? scores : emptyScores;
}

export function useWorkingSetTables(
  sourceId: string | undefined,
  codeLinks?: readonly CodeTableLink[],
  projectId?: string,
  enabled?: boolean,
): ReadonlyMap<string, number> {
  const contextEnabled = useContext(LocalAdaptationEnabled);
  const bridge = useContext(WorkingSetBridgeContext);
  const resolvedCodeLinks = codeLinks ?? (projectId === undefined ? bridge?.codeLinks : undefined);
  const resolvedProjectId = projectId ?? (codeLinks === undefined ? bridge?.projectId : undefined);
  const active = (enabled ?? contextEnabled) && Boolean(sourceId);
  const rev = useSyncExternalStore(subscribe, () => version, () => 0);
  return useMemo(() => {
    void rev;
    if (!active || !sourceId) return emptyScores;
    return getWorkingSetTables(sourceId, resolvedCodeLinks, resolvedProjectId);
  }, [active, resolvedCodeLinks, resolvedProjectId, rev, sourceId]);
}

export function useWorkingSetFiles(
  projectId: string | undefined,
  sourceId?: string,
  codeLinks?: readonly CodeTableLink[],
  enabled?: boolean,
): ReadonlyMap<string, number> {
  const contextEnabled = useContext(LocalAdaptationEnabled);
  const active = (enabled ?? contextEnabled) && Boolean(projectId);
  const rev = useSyncExternalStore(subscribe, () => version, () => 0);
  return useMemo(() => {
    void rev;
    if (!active || !projectId) return emptyScores;
    return getWorkingSetFiles(projectId, sourceId, codeLinks);
  }, [active, codeLinks, projectId, rev, sourceId]);
}
