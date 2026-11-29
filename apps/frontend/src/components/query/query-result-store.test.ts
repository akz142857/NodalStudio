import { describe, expect, it } from "vitest";
import type { QueryExecutionResult } from "../../platform";
import { QueryResultStore, type ExecutionResultRef } from "./query-result-store";

function makeResult(id: string, rows = 3): QueryExecutionResult {
  return {
    queryId: id,
    columns: [{ name: "id", databaseType: "INT" }, { name: "label", databaseType: "TEXT" }],
    rows: Array.from({ length: rows }, (_, i) => [
      { kind: "number", value: i + 1 },
      { kind: "text", value: `row-${id}-${i}`, truncated: false },
    ]),
    rowCount: rows,
    durationMs: 12,
    truncated: false,
    notices: [],
  };
}

function makeRef(sourceId: string, id: string, statementIndex = 0): ExecutionResultRef {
  return {
    resultId: `${id}:${statementIndex}`,
    queryId: id,
    statementIndex,
    sourceId,
    snapshotId: "snap-1",
    origin: "agentDraft",
    executedSql: `SELECT * FROM t_${id};`,
    executedAt: "2026-11-28T00:00:00Z",
  };
}

describe("QueryResultStore isolation and pin-aware eviction", () => {
  it("isolates stored results strictly by sourceId", () => {
    const store = new QueryResultStore();
    const refA = makeRef("source-a", "q1");
    store.store(refA, makeResult("q1"));
    expect(store.get("source-a", refA.resultId)?.result?.queryId).toBe("q1");
    expect(store.get("source-b", refA.resultId)).toBeUndefined();
  });

  it("evicts oldest unpinned results while preserving pinned editor and canvas results", () => {
    const store = new QueryResultStore({ maxResultsPerSource: 2, maxBytesPerSource: 1024 * 1024 });
    const r1 = makeRef("src", "q1");
    const r2 = makeRef("src", "q2");
    const r3 = makeRef("src", "q3");

    store.store(r1, makeResult("q1", 5));
    store.pinResults("sql-editor-output", [r1.resultId]);
    store.store(r2, makeResult("q2", 4));
    store.store(r3, makeResult("q3", 3));

    // r1 is pinned so r2 must be evicted instead, retaining its metadata summary.
    expect(store.get("src", r1.resultId)?.evicted).toBe(false);
    expect(store.get("src", r1.resultId)?.result).toBeDefined();
    expect(store.get("src", r2.resultId)?.evicted).toBe(true);
    expect(store.get("src", r2.resultId)?.result).toBeUndefined();
    expect(store.get("src", r2.resultId)?.summary.rowCount).toBe(4);
    expect(store.get("src", r3.resultId)?.evicted).toBe(false);
  });
});
