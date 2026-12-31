import { describe, expect, it } from "vitest";
import type { QueryExecutionResult } from "../../platform";
import { estimateResultBytes, QueryResultStore, type ExecutionResultRef } from "./query-result-store";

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

it("reclaims an over-budget result as soon as its last owner unpins it", () => {
  const store = new QueryResultStore({ maxResultsPerSource: 1, maxBytesPerSource: 100 });
  const ref = makeRef("src", "large");
  store.store(ref, makeResult("large"));
  store.pinResults("editor", [ref.resultId]);
  store.pinResults("canvas", [ref.resultId]);
  store.unpinOwner("editor");
  expect(store.get("src", ref.resultId)?.result).toBeDefined();
  store.unpinOwner("canvas");
  expect(store.get("src", ref.resultId)).toMatchObject({ result: undefined, evicted: true });
});

it("clears pins belonging to a deleted source without disturbing the other sources", () => {
  const store = new QueryResultStore();
  store.store(makeRef("first", "a"), makeResult("a"));
  store.store(makeRef("second", "b"), makeResult("b"));
  store.pinResults("owner", ["a:0", "b:0"]);
  store.clearSource("first");
  expect(store.isPinned("a:0")).toBe(false);
  expect(store.isPinned("b:0")).toBe(true);
});

it("bounds recent IDs over long sessions but preserves summaries held by older canvas turns", () => {
  const store = new QueryResultStore();
  const original = makeRef("src", "first");
  store.store(original, makeResult("first", 7));
  for (let i = 0; i < 2_000; i++) {
    store.store(makeRef("src", String(i)), makeResult(String(i)));
    store.pinResults("editor", [i + ":0"]);
  }
  const byId = Array.from({ length: 2_000 }, (_, i) => store.get("src", i + ":0"));
  expect(byId.filter((entry) => entry?.result)).toHaveLength(20);
  expect(byId.filter((entry) => entry?.evicted)).toHaveLength(128);
  expect(store.get("src", original.resultId)).toBeUndefined();
  expect(store.get("src", original)).toMatchObject({
    evicted: true, estimatedBytes: 0, result: undefined, summary: { rowCount: 7, columnCount: 2 },
  });
  expect(store.getMany("src", [original, makeRef("src", "1999")]).map((e) => e.evicted)).toEqual([true, false]);
  expect(store.get("other", original)).toBeUndefined();
  store.clearSource("src");
  store.store(makeRef("src", "new"), makeResult("new"));
  expect(store.get("src", original)).toBeUndefined();
  expect(store.isPinned("1999:0")).toBe(false);
});

it("limits SQL storage independently of entry count and keeps other summaries when one SQL is oversized", () => {
  const store = new QueryResultStore({ maxResultsPerSource: 1, maxBytesPerSource: 1024 * 1024 });
  const a = { ...makeRef("src", "a"), executedSql: "a".repeat(300_000) };
  const b = { ...makeRef("src", "b"), executedSql: "b".repeat(300_000) };
  const c = { ...makeRef("src", "c"), executedSql: "c".repeat(600_000) };
  for (const ref of [a, b, c, makeRef("src", "d")]) store.store(ref, makeResult(ref.queryId));
  expect(store.get("src", a.resultId)).toBeUndefined();
  expect(store.get("src", b.resultId)?.evicted).toBe(true);
  expect(store.get("src", c.resultId)).toBeUndefined();
  expect(store.getMany("src", [a, b, c]).every((entry) => entry.evicted && !entry.result)).toBe(true);
});

it("charges large JSON without raw text, SQL, column names and notices to the byte budget", () => {
  const large = "x".repeat(5_000);
  const result = makeResult("q");
  const ref = makeRef("src", "q");
  const store = new QueryResultStore({ maxResultsPerSource: 5, maxBytesPerSource: 4096 });
  const json: QueryExecutionResult = { ...result, rows: [[{ kind: "json", value: { large }, truncated: false }]] };
  expect(estimateResultBytes(json)).toBeGreaterThan(10_000);
  expect(estimateResultBytes(result, large)).toBeGreaterThan(10_000);
  expect(estimateResultBytes({ ...result, notices: [large] })).toBeGreaterThan(10_000);
  expect(estimateResultBytes({ ...result, columns: [{ name: large, databaseType: "text" }] })).toBeGreaterThan(10_000);
  store.store(ref, json);
  store.store(makeRef("src", "next"), result);
  expect(store.get("src", ref)?.evicted).toBe(true);
});

it("moves replacements to the end of FIFO and removes their previous byte charge", () => {
  const small = makeResult("a", 1);
  const store = new QueryResultStore({ maxResultsPerSource: 2, maxBytesPerSource: estimateResultBytes(small, makeRef("src", "a").executedSql) * 2 });
  const a = makeRef("src", "a");
  const b = makeRef("src", "b");
  const c = makeRef("src", "c");
  store.store(a, makeResult("a", 200));
  store.store(a, small);
  store.store(b, makeResult("b", 1));
  expect(store.get("src", a.resultId)?.result).toBe(small);
  store.store(a, small);
  store.store(c, makeResult("c", 1));
  expect(store.getMany("src", [a, b, c]).map((e) => e.evicted)).toEqual([false, true, false]);
  store.store(b, makeResult("b", 1));
  expect(store.getMany("src", [a, b, c]).map((e) => e.evicted)).toEqual([true, false, false]);
});

it("keeps colliding IDs isolated when one source is cleared and shared pins are released", () => {
  const store = new QueryResultStore({ maxResultsPerSource: 1, maxBytesPerSource: 100 });
  const a = makeRef("first", "shared");
  const b = makeRef("second", "shared");
  store.store(a, makeResult("shared", 1));
  store.store(b, makeResult("shared", 2));
  store.pinResults("editor", [a.resultId, a.resultId]);
  store.pinResults("canvas", [b.resultId]);
  expect(store.get("first", a.resultId)?.result?.rowCount).toBe(1);
  expect(store.get("first", b)).toBeUndefined();
  store.clearSource("first");
  expect(store.get("second", b.resultId)?.result?.rowCount).toBe(2);
  expect(store.isPinned(b.resultId)).toBe(true);
  const version = store.getVersion();
  store.unpinOwner("editor");
  expect(store.getVersion()).toBe(version);
  store.unpinOwner("canvas");
  expect(store.getVersion()).toBe(version + 1);
  expect(store.get("second", b)?.evicted).toBe(true);
  expect(store.isPinned(b.resultId)).toBe(false);
});

it("keeps a pinned summary available by ID until the last owner releases it", () => {
  const store = new QueryResultStore({ maxResultsPerSource: 1, maxBytesPerSource: 1024 * 1024 });
  const old = makeRef("src", "old");
  store.store(old, makeResult("old"));
  store.store(makeRef("src", "recent"), makeResult("recent"));
  store.pinResults("canvas", [old.resultId]);
  for (let i = 0; i < 200; i++) store.store(makeRef("src", String(i)), makeResult(String(i)));
  expect(store.get("src", old.resultId)?.evicted).toBe(true);
  store.unpinOwner("canvas");
  store.store(makeRef("src", "new"), makeResult("new"));
  expect(store.get("src", old.resultId)).toBeUndefined();
  expect(store.get("src", old)?.evicted).toBe(true);
  store.clearAll();
  expect(store.get("src", old)).toBeUndefined();
});
