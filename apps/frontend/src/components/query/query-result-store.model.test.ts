import { expect, it } from "vitest";
import { QueryResultStore } from "./query-result-store";

// The first letter identifies a source, the second a result. AX and BX
// deliberately have the same result ID. A later put uses a new duration as
// a version marker so returning the previous result or summary is observable.
const keys = ["ax", "ay", "bx"] as const;
type Key = typeof keys[number];
type Owner = "editor" | "canvas";
type Action = ["put", Key] | ["clear", "a" | "b"] | ["limit", number] | [Owner, Key?];

function put(store: QueryResultStore, key: Key, durationMs: number) {
  store.store({
    sourceId: key[0], resultId: key[1], queryId: key[1], statementIndex: 0,
    snapshotId: "snapshot", origin: "manual", executedSql: "SELECT 1", executedAt: "2026-01-01T00:00:00Z",
  }, { queryId: key[1], rowCount: 0, rows: [], columns: [], durationMs, truncated: false, notices: [] });
}

function checkTrace(trace: Action[]) {
  let limit = 1;
  const store = new QueryResultStore({ maxResultsPerSource: limit, maxBytesPerSource: 4096 });
  // The reference model scans its full list and the two owners. It does not
  // use the store's reverse indexes, counters or Map insertion order.
  let records: { key: Key; generation: number; live: boolean }[] = [];
  const pins: Partial<Record<Owner, Key>> = {};
  const pinned = (key: Key) => pins.editor === key || pins.canvas === key;
  const trim = (source: string, newest?: Key) => {
    const live = records.filter((r) => r.live && r.key[0] === source);
    let excess = live.length - limit;
    for (const row of live) {
      if (excess <= 0) break;
      if (row.key !== newest && !pinned(row.key)) {
        row.live = false;
        excess--;
      }
    }
  };
  for (const [index, action] of trace.entries()) {
    const [op, value] = action;
    if (op === "put") {
      put(store, value, index + 1);
      records = records.filter((r) => r.key !== value);
      records.push({ key: value, generation: index + 1, live: true });
      trim(value[0], value);
    } else if (op === "limit") {
      store.setLimits({ maxResultsPerSource: value });
      const shrink = value < limit;
      limit = value;
      if (shrink) {
        trim("a");
        trim("b");
      }
    } else if (op === "clear") {
      store.clearSource(value);
      records = records.filter((r) => r.key[0] !== value);
      if (pins.editor?.[0] === value) delete pins.editor;
      if (pins.canvas?.[0] === value) delete pins.canvas;
    } else {
      const previous = pins[op];
      if (value) store.pinResults(op, [value[1]], value[0]);
      else store.unpinOwner(op);
      pins[op] = value;
      if (previous && !pinned(previous) && records.some((r) => r.key === previous)) trim(previous[0]);
    }
    for (const key of keys) {
      const expected = records.find((r) => r.key === key);
      const entry = store.get(key[0], key[1]);
      const isPinned = store.isPinned(key[1], key[0]);
      if (isPinned !== pinned(key) || entry?.summary.durationMs !== expected?.generation
        || entry?.result?.durationMs !== (expected?.live ? expected.generation : undefined)
        || entry?.evicted !== (expected ? !expected.live : undefined)) {
        throw new Error(JSON.stringify({ trace: trace.slice(0, index + 1), key, expected, pinned: pinned(key), entry, isPinned }));
      }
    }
  }
}

function enumerate(actions: Action[], depth: number) {
  const path: Action[] = [];
  let checked = 0;
  function visit() {
    if (path.length === depth) {
      checkTrace(path);
      checked++;
      return;
    }
    for (const action of actions) {
      path.push(action);
      visit();
      path.pop();
    }
  }
  visit();
  return checked;
}

it("matches FIFO isolation, replacement, owner moves, pending pins, clear and quota changes over 10^4 traces", () => {
  expect(enumerate([
    ["put", "ax"], ["put", "ay"], ["put", "bx"], ["editor", "ax"], ["editor", "bx"],
    ["editor"], ["clear", "a"], ["clear", "b"], ["limit", 0], ["limit", 2],
  ], 4)).toBe(10_000);
});

it("matches the last-owner rule including replacements while over quota over 6^6 traces", () => {
  expect(enumerate([
    ["put", "ax"], ["editor", "ax"], ["editor"], ["canvas", "ax"], ["canvas"], ["limit", 0],
  ], 6)).toBe(46_656);
});

it("applies tighter byte limits immediately across all sources and notifies once", () => {
  const store = new QueryResultStore();
  put(store, "ax", 1);
  put(store, "ay", 2);
  put(store, "bx", 3);
  store.pinResults("editor", ["x"], "a");
  const before = store.getVersion();
  store.setLimits({ maxBytesPerSource: 0 });
  expect(store.getVersion()).toBe(before + 1);
  expect(store.get("a", "x")?.result).toBeDefined();
  expect(store.get("a", "y")?.evicted).toBe(true);
  expect(store.get("b", "x")?.evicted).toBe(true);
  store.unpinOwner("editor");
  expect(store.get("a", "x")?.evicted).toBe(true);
});

it("preserves pending legacy pins when a different source is cleared", () => {
  const store = new QueryResultStore();
  put(store, "ay", 1);
  store.pinResults("legacy", ["x", "y"]);
  store.clearSource("a");
  expect(store.isPinned("x")).toBe(true);
  expect(store.isPinned("y")).toBe(false);
  put(store, "bx", 2);
  store.setLimits({ maxBytesPerSource: 0 });
  expect(store.get("b", "x")?.result).toBeDefined();
  store.unpinOwner("legacy");
  expect(store.get("b", "x")?.evicted).toBe(true);
});
