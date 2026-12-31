// Node 24+. Run from the repository root. No database access or frontend build.
// git show 81b026b9:apps/frontend/src/components/query/query-result-store.ts > /tmp/result-store-before.ts
// node Scripts/benchmark_query_result_store.mjs /tmp/result-store-before.ts
// Optional arguments after the baseline path: history length, timed length, trials.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const [baseline, history = "10000", timed = "1000", trials = "3"] = process.argv.slice(2);
const current = fileURLToPath(new URL("../apps/frontend/src/components/query/query-result-store.ts", import.meta.url));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const sourceId = "benchmark";
const id = (i) => `query-${i}:0`;

// Build identical, fresh inputs in both processes. Holding a fixture array would
// keep references alive after eviction and change what the GC is able to release.
function append(store, i) {
  const queryId = `query-${i}`;
  store.store({
    resultId: id(i), queryId, statementIndex: 0, sourceId, snapshotId: "snapshot", origin: "manual",
    executedSql: `SELECT id, label FROM items WHERE id >= ${i} ORDER BY id LIMIT 3`,
    executedAt: "2026-01-01T00:00:00Z",
  }, {
    queryId, columns: [{ name: "id", databaseType: "INT" }, { name: "label", databaseType: "TEXT" }],
    rows: [0, 1, 2].map((j) => [
      { kind: "number", value: i + j }, { kind: "text", value: `item-${i + j}`, truncated: false },
    ]),
    rowCount: 3, durationMs: 12, truncated: false, notices: [],
  });
  if (i === 0) store.pinResults("canvas", [id(i)], sourceId);
  store.pinResults("editor", [id(i)], sourceId);
}

async function trial(path, history, timed) {
  const { QueryResultStore } = await import(pathToFileURL(resolve(path)).href);
  const store = new QueryResultStore({ maxResultsPerSource: 20, maxBytesPerSource: 32 * 1024 * 1024 });
  for (let i = 0; i < 500; i++) append(store, i);
  store.clearAll();
  global.gc();
  const initialBytes = process.memoryUsage().heapUsed;
  const start = performance.now();
  for (let i = 0; i < history; i++) append(store, i);
  const ready = performance.now();
  const total = history + timed;
  for (let i = history; i < total; i++) append(store, i);
  const end = performance.now();
  global.gc();
  const retainedKiB = (process.memoryUsage().heapUsed - initialBytes) / 1024;
  let summaries = 0;
  for (let i = 0; i < total; i++) {
    const entry = store.get(sourceId, id(i));
    const live = i === 0 || i >= total - 19;
    assert.equal(entry?.result?.queryId, live ? `query-${i}` : undefined);
    if (entry?.evicted) summaries++;
  }
  assert(store.isPinned(id(0)) && store.isPinned(id(total - 1)));
  return { historyMs: ready - start, timedMs: end - ready, retainedKiB, summaries };
}

if (process.argv[2] === "--trial") {
  const [, path, length, count] = process.argv.slice(2);
  console.log(JSON.stringify(await trial(path, Number(length), Number(count))));
} else {
  assert(baseline, "Pass a path to the baseline query-result-store.ts");
  for (const n of [history, timed, trials]) assert(Number.isSafeInteger(+n) && +n > 0);
  assert(+history >= 20);
  const results = { baseline: [], current: [] };
  console.log({ node: process.version, arch: process.arch, history: +history, timed: +timed, trials: +trials });
  for (let i = 0; i < +trials; i++) {
    const runs = Object.entries({ baseline, current });
    for (const [name, path] of i % 2 ? runs.reverse() : runs) {
      const run = spawnSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url),
        "--trial", path, history, timed], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      const sample = JSON.parse(run.stdout);
      console.log(name, i + 1, sample);
      results[name].push(sample);
    }
  }
  const medians = {};
  for (const [name, samples] of Object.entries(results)) {
    medians[name] = Object.fromEntries(Object.keys(samples[0]).map((key) => [key, median(samples.map((s) => s[key]))]));
  }
  console.table(medians);
  console.log("Timed append + pin speedup (ratio of medians):", (medians.baseline.timedMs / medians.current.timedMs).toFixed(1) + "x");
}
