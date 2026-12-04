import { useContext, useMemo } from "react";
import { useSavedQueries, type SavedQuery } from "../components/query/saved-queries";
import { extractSavedQueryAssetLinks } from "../graph/asset-links";
import { objectLabel, snapshotSearchIndex } from "../graph/snapshot-search-index";
import { databaseAdaptation, LocalAdaptationEnabled, useAdaptation } from "./local-adaptation";
import type { DatabaseSnapshot } from "./types";
import { useWorkingSetTables } from "./working-set";

export interface LocalJoinHabit {
  tableA: string;
  tableB: string;
  score: number;
}

export interface LocalContextSummary {
  workingTables: string[];
  frequentTables: string[];
  frequentJoins: LocalJoinHabit[];
  savedQueryTables: string[];
  hasAny: boolean;
}

export interface LocalCooccurrenceInput {
  tableA: string;
  tableB: string;
  score: number;
}

export interface BuildLocalContextSummaryInput {
  enabled?: boolean;
  workingSetScores?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  tableScores?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  cooccurrences?: readonly LocalCooccurrenceInput[];
  savedQueryTableKeys?: readonly string[];
  savedQueries?: readonly SavedQuery[];
}

const MAX_ITEMS_PER_BUCKET = 6;
const MAX_COOCCURRENCE_ANCHORS = 3;

export const EMPTY_LOCAL_CONTEXT_SUMMARY: LocalContextSummary = {
  workingTables: [],
  frequentTables: [],
  frequentJoins: [],
  savedQueryTables: [],
  hasAny: false,
};

function isReadonlyMap(
  value: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): value is ReadonlyMap<string, number> {
  return value instanceof Map;
}

function scoreEntries(
  source: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined,
): Array<[string, number]> {
  if (!source) return [];
  if (isReadonlyMap(source)) return [...source.entries()];
  return Object.entries(source);
}

/**
 * Build a strictly read-only, schema-verified summary of local working habits.
 *
 * Privacy & integrity guarantees:
 * - Every returned table and JOIN pair is verified to exist in the current `DatabaseSnapshot`.
 * - Never includes personal aliases, raw search terms, private code comments, SQL text, or row data.
 * - Returns an empty summary immediately when `!enabled` or when `snapshot` is absent.
 */
export function buildLocalContextSummary(
  snapshot: DatabaseSnapshot | undefined,
  input?: BuildLocalContextSummaryInput,
): LocalContextSummary {
  if (!snapshot || input?.enabled === false) {
    return EMPTY_LOCAL_CONTEXT_SUMMARY;
  }

  const index = snapshotSearchIndex(snapshot);
  if (index.tables.length === 0) {
    return EMPTY_LOCAL_CONTEXT_SUMMARY;
  }

  const byObjectId = new Map<string, string>();
  const byQualified = new Map<string, string>();
  for (const entry of index.tables) {
    const qualified = objectLabel(entry.table.key);
    byObjectId.set(entry.id, qualified);
    byQualified.set(qualified, qualified);
  }

  const resolvePhysicalTable = (rawKey: string | undefined): string | undefined => {
    if (!rawKey) return undefined;
    return byObjectId.get(rawKey) ?? byQualified.get(rawKey);
  };

  // 1. Active working set physical tables (up to 6, descending score).
  const workingScoreMap = new Map<string, number>();
  for (const [rawKey, score] of scoreEntries(input?.workingSetScores)) {
    if (!Number.isFinite(score) || score <= 0) continue;
    const qualified = resolvePhysicalTable(rawKey);
    if (!qualified) continue;
    const prev = workingScoreMap.get(qualified) ?? -Infinity;
    if (score > prev) workingScoreMap.set(qualified, score);
  }
  const workingTables = [...workingScoreMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_ITEMS_PER_BUCKET)
    .map(([table]) => table);
  const workingSet = new Set(workingTables);

  // 2. Frequent core physical tables (up to 6, deduplicated against workingTables).
  const frequentScoreMap = new Map<string, number>();
  for (const [rawKey, score] of scoreEntries(input?.tableScores)) {
    if (!Number.isFinite(score) || score <= 0) continue;
    const qualified = resolvePhysicalTable(rawKey);
    if (!qualified || workingSet.has(qualified)) continue;
    const prev = frequentScoreMap.get(qualified) ?? -Infinity;
    if (score > prev) frequentScoreMap.set(qualified, score);
  }
  const frequentTables = [...frequentScoreMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_ITEMS_PER_BUCKET)
    .map(([table]) => table);

  // 3. Verified frequent JOIN pairs (up to 6, canonical tableA < tableB, no self-pairs or ghosts).
  const joinMap = new Map<string, LocalJoinHabit>();
  for (const pair of input?.cooccurrences ?? []) {
    if (!Number.isFinite(pair.score) || pair.score <= 0) continue;
    const resolvedA = resolvePhysicalTable(pair.tableA);
    const resolvedB = resolvePhysicalTable(pair.tableB);
    if (!resolvedA || !resolvedB || resolvedA === resolvedB) continue;
    const [tableA, tableB] = resolvedA < resolvedB ? [resolvedA, resolvedB] : [resolvedB, resolvedA];
    const key = `${tableA}\0${tableB}`;
    const existing = joinMap.get(key);
    if (!existing || pair.score > existing.score) {
      joinMap.set(key, { tableA, tableB, score: pair.score });
    }
  }
  const frequentJoins = [...joinMap.values()]
    .sort((a, b) => b.score - a.score || a.tableA.localeCompare(b.tableA) || a.tableB.localeCompare(b.tableB))
    .slice(0, MAX_ITEMS_PER_BUCKET);

  // 4. Physical tables referenced by SavedQueries (up to 6, never exposing query names or SQL text).
  const savedQueryCounts = new Map<string, number>();
  const bumpSavedQueryTable = (rawKey: string | undefined) => {
    const qualified = resolvePhysicalTable(rawKey);
    if (!qualified) return;
    savedQueryCounts.set(qualified, (savedQueryCounts.get(qualified) ?? 0) + 1);
  };
  for (const rawKey of input?.savedQueryTableKeys ?? []) {
    bumpSavedQueryTable(rawKey);
  }
  if (input?.savedQueries?.length) {
    for (const link of extractSavedQueryAssetLinks(snapshot, input.savedQueries)) {
      bumpSavedQueryTable(link.tableKey);
    }
  }
  const savedQueryTables = [...savedQueryCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_ITEMS_PER_BUCKET)
    .map(([table]) => table);

  const hasAny = workingTables.length > 0
    || frequentTables.length > 0
    || frequentJoins.length > 0
    || savedQueryTables.length > 0;

  if (!hasAny) {
    return EMPTY_LOCAL_CONTEXT_SUMMARY;
  }

  return {
    workingTables,
    frequentTables,
    frequentJoins,
    savedQueryTables,
    hasAny: true,
  };
}

/**
 * Subscribe to the current database's structured, auditable local context summary.
 * Safely short-circuits (no IPC, no localStorage writes) when disabled, on historical snapshots,
 * or outside desktop mode where LocalAdaptationEnabled is false.
 */
export function useLocalContextSummary(
  snapshot: DatabaseSnapshot | undefined,
  enabled = true,
): LocalContextSummary {
  const adaptationEnabled = useContext(LocalAdaptationEnabled);
  const active = Boolean(enabled && adaptationEnabled && snapshot);
  const sourceId = snapshot?.sourceId;
  const scope = useMemo(() => (active ? databaseAdaptation(sourceId) : undefined), [active, sourceId]);

  const workingSetScores = useWorkingSetTables(sourceId, undefined, undefined, active);
  const { scores: tableScores } = useAdaptation(scope, "table", undefined, active);
  const savedQueries = useSavedQueries(sourceId, active);

  const coreTableKeys = useMemo(() => {
    if (!active || !snapshot) return [] as string[];
    const validIds = new Set(snapshotSearchIndex(snapshot).tables.map((entry) => entry.id));
    const ordered: string[] = [];
    const seen = new Set<string>();
    const collect = (scores: ReadonlyMap<string, number>) => {
      const sorted = [...scores.entries()]
        .filter(([key, score]) => validIds.has(key) && Number.isFinite(score) && score > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      for (const [key] of sorted) {
        if (seen.has(key)) continue;
        seen.add(key);
        ordered.push(key);
        if (ordered.length >= MAX_COOCCURRENCE_ANCHORS) return;
      }
    };
    collect(workingSetScores);
    if (ordered.length < MAX_COOCCURRENCE_ANCHORS) collect(tableScores);
    return ordered;
  }, [active, snapshot, tableScores, workingSetScores]);

  const anchor0 = coreTableKeys[0];
  const anchor1 = coreTableKeys[1];
  const anchor2 = coreTableKeys[2];
  const cooc0 = useAdaptation(scope, "cooccurrence", anchor0, active && Boolean(anchor0));
  const cooc1 = useAdaptation(scope, "cooccurrence", anchor1, active && Boolean(anchor1));
  const cooc2 = useAdaptation(scope, "cooccurrence", anchor2, active && Boolean(anchor2));

  return useMemo(() => {
    if (!active || !snapshot) return EMPTY_LOCAL_CONTEXT_SUMMARY;
    const cooccurrences: LocalCooccurrenceInput[] = [];
    const pairs: ReadonlyArray<readonly [string | undefined, ReadonlyMap<string, number>]> = [
      [anchor0, cooc0.scores],
      [anchor1, cooc1.scores],
      [anchor2, cooc2.scores],
    ];
    for (const [anchor, scores] of pairs) {
      if (!anchor || !scores.size) continue;
      for (const [other, score] of scores) {
        cooccurrences.push({ tableA: anchor, tableB: other, score });
      }
    }
    return buildLocalContextSummary(snapshot, {
      enabled: active,
      workingSetScores,
      tableScores,
      cooccurrences,
      savedQueries,
    });
  }, [
    active,
    anchor0,
    anchor1,
    anchor2,
    cooc0.scores,
    cooc1.scores,
    cooc2.scores,
    savedQueries,
    snapshot,
    tableScores,
    workingSetScores,
  ]);
}
