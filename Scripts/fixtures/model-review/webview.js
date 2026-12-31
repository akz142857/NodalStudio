import { createRoot } from "react-dom/client";
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getPlatform } from "/src/platform/index.ts";
import { App } from "/src/App.tsx";
import { initializeWorkspaceStorage } from "/src/platform/workspace-records.ts";
import { prepareEvidence } from "/src/components/github/migration-evidence.ts";
import "/src/styles.css";
import "/src/components/inspector.css";

const platform = getPlatform();
const query = { view: "structure" };
const post = async (type, data = {}) => {
  const result = await fetch(endpoint, { method: "POST", body: JSON.stringify({ type, ...data }) });
  if (!result.ok) throw new Error("Fixture operation failed");
  return result.json();
};
function check(p, msg) { if (!p) throw new Error(msg); }
async function until(read, reason) {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (value) return value;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(reason + " " + document.body.innerText.slice(0, 400));
}
async function reject(fn, label) {
  let rejected = false;
  try { await fn(); } catch { rejected = true; }
  check(rejected, label);
}
function decide(w, action, itemKey = null, text = null) {
  return platform.applyChangeReview({ sourceId: w.sourceId, revision: w.revision, preparedAt: new Date().toISOString(),
    operationId: crypto.randomUUID(), action, itemKey, text }, query);
}
async function measure(sourceId, tables) {
  const read = () => platform.getChangeReview(sourceId, query);
  const start = performance.now();
  const first = await read();
  await post("first", { ms: performance.now() - start, total: first.total, rows: first.items.length, ops:first.items.slice(0,5).map(i => [i.operationType,i.title]) });
  check(first.total === 5 * tables && first.items.length === 50, "Incorrect large schema diff");
  for (const [name, request] of [
    ["summary", () => platform.getChangeReviewSummary(sourceId)],
    ["firstPage", read],
    ["nextPage", () => platform.getChangeReview(sourceId, { ...query, cursor: first.nextCursor })],
    ["search", () => platform.getChangeReview(sourceId, { ...query, search: "bench_931" })],
  ]) {
    const expected = await request();
    if (name === "summary") check(expected.pendingCount === first.total, "Stale summary");
    else check(expected.total === (name === "search" ? 5 : first.total), "Wrong count " + name);
    const times = [];
    for (let i = 0; i < 30; i++) {
      const start = performance.now();
      const response = await request();
      times.push(performance.now() - start);
      check(JSON.stringify(expected) === JSON.stringify(response), "Unequal " + name);
    }
    const samples = [...times];
    times.sort((a, b) => a - b);
    await post("timing", { name, p50: times[14], p95: times[28], max: times[29], samples });
  }
}
async function run(input, perf, tables) {
  const kind = input.databaseType;
  const id = crypto.randomUUID();
  const read = () => platform.getChangeReview(id, query);
  await post("connecting", { kind });
  if (kind === "mySql") {
    // The fresh fixture has no prior login. The configured driver requires TLS.
    const failure = await platform.testPostgresConnection({ ...input, sslMode: "disable" }).then(() => null, e => e);
    check(failure?.stage === "tls" && failure.code === "mysqlLoginRequiresTls", "Missing TLS guidance");
    await post("tlsRetry", { kind, code: failure.code });
  }
  const test = await platform.testPostgresConnection(input);
  check(test.database.databaseType === kind, "Wrong engine");
  if (kind === "mySql") check(test.sslActive === true, "Missing MySQL TLS");
  const { profile, capture } = await platform.saveAndMapDataSource(input, id);
  try {
    check(profile.id === id && capture.snapshot.sourceId === id, "Wrong source");
    const base = capture.snapshot.id;
    let w = await read();
    if (!w.initialized) w = await decide(w, "start");
    check(w.baseline === base && w.target === base, "Incorrect baseline");
    await post("advance", { kind });
    const second = await platform.capturePostgresSnapshot(id);
    check(second.snapshot.id !== base, "Capture did not observe metadata change");
    if (perf) return await measure(id, tables);
    w = await read();
    await post("review", { kind, version: test.database.version, operations: w.items.map(i => [i.operationType, i.title]) });
    for (const op of ["addForeignKey", "dropForeignKey"]) {
      check(w.items.some(i => i.operationType === op && i.title.endsWith(".fk_owner")), "Missing FK operation " + op);
    }
    check(w.target === second.snapshot.id && w.pendingCount > 0 && !w.blockedCoverage, "Missing review");
    check(w.items.some(i => i.title.includes("priority")), "Added column missing");
    check(w.items.some(i => i.title.includes("total")), "Changed default missing");
    await reject(() => decide(w, "complete"), "Premature completion");
    const preview = await prepareEvidence({ kind: "review", platform, sourceId: id, data: w, snapshot: second.snapshot });
    await preview.validate();
    const { app } = await platform.getSettings();
    await platform.updateAppSettings({
      ...app,
      general: { ...app.general, startPage: "lastDataSource", lastSourceId: id, reopenLastWorkspace: true,
        language: kind === "sqlite" ? "zhCn" : "en", lastViewMode: "explore" },
      privacy: { ...app.privacy, offlineMode: true },
      updates: { ...app.updates, automaticChecks: false },
    });
    localStorage.setItem("nodalstudio:last-workspace-mode", "explore");
    const root = createRoot(document.getElementById("root"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 30000 } } });
    root.render(createElement(QueryClientProvider, { client }, createElement(App)));
    const find = selector => document.querySelector(selector);
    const click = async selector => {
      const button = await until(() => {
        const el = find(selector);
        return el && !el.disabled && el.getBoundingClientRect().width && el;
      }, "Unavailable " + selector);
      button.click();
    };
    await until(() => find(".react-flow__node"), "No ER diagram");
    await click(".model-subview-toolbar > .segmented button:nth-child(2)");
    await click(".review-tabs button:first-child");
    await click('.review-row button:has(code[title$=".priority"])');
    await until(() => find(".review-subject h3")?.textContent.includes("priority"), "Wrong review subject");
    const note = find(".review-decision textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(note, "priority only");
    note.dispatchEvent(new Event("input", { bubbles: true }));
    await click('.review-row button:has(code[title$=".total"])');
    await until(() => find(".review-subject h3")?.textContent.includes("total"), "Selection did not move");
    check(!find(".review-decision textarea").value, "Draft leaked to another item");
    await click('.review-row button:has(code[title$=".priority"])');
    await until(() => find(".review-decision textarea")?.value === "priority only", "Draft was lost");
    await click(".review-locate");
    await until(() => find('[data-column-focus="true"]')?.textContent?.includes("priority"), "Column not focused");
    await click(".model-subview-toolbar .ds-surface button");
    await until(() => find(".review-subject h3")?.textContent.includes("priority"), "Lost selection");
    check(find(".review-decision textarea").value === "priority only", "Draft lost after canvas navigation");
    check(find(".change-review").scrollWidth <= find(".change-review").clientWidth + 1, "Review overflow");
    await click(".review-decision button:last-child");
    await click(".review-dialog[open] .review-actions button:last-child");
    await until(() => !find(".review-dialog[open]"), "Failed confirmation");
    const updated = await read();
    check(updated.pendingCount === w.pendingCount - 1, "Unexpected review progress");
    check((await platform.getChangeReviewSummary(id)).pendingCount === updated.pendingCount, "Stale decision count");
    const resolved = updated.items.find(item => item.status === "resolved");
    await reject(() => decide(updated, "seen", resolved.key), "Duplicate decision with a new operation ID");
    await reject(() => decide(updated, "defer", resolved.key, "old dialog"), "Reopened resolved decision");
    root.unmount();
    client.clear();
    await reject(() => preview.validate(), "Stale preview still exportable");
    const total = updated.items.find(i => i.title.endsWith(".total"));
    const reviewed = await decide(updated, "seen", total.key);
    check(reviewed.items.find(i => i.key === total.key)?.status === "resolved", "Default not reviewed");
    await post("advance", { kind });
    const third = await platform.capturePostgresSnapshot(id);
    const old = reviewed.items.find(i => i.status !== "resolved");
    await reject(() => decide(reviewed, "seen", old.key), "Accepted stale decision");
    w = await read();
    check(w.target === third.snapshot.id && w.items.some(i => i.title.includes("plan_code")), "Stale target");
    const changed = w.items.find(i => i.title === total.title);
    check(changed.status === "open" && changed.evidence !== total.evidence, "Reused obsolete default decision");
    check(w.items.find(i => i.key === resolved.key)?.status === "resolved", "Unrelated decision lost");
    for (let i = 0; i < 20 && w.pendingCount; i++) {
      const next = w.items.find(item => item.status !== "resolved");
      w = await decide(w, "seen", next.key);
    }
    w = await decide(w, "complete");
    const saved = await read();
    check(w.completed && saved.completed && saved.completedComparison.beforeSnapshotId === base &&
      saved.completedComparison.afterSnapshotId === third.snapshot.id && saved.pendingCount === 0, "Lost completed comparison");
    const final = await prepareEvidence({ kind: "review", platform, sourceId: id, data: saved, snapshot: third.snapshot });
    await final.validate();
    check(final.comparison.beforeId === base && final.comparison.afterId === third.snapshot.id &&
      final.changes.operations.length > 0, "Incorrect evidence");
    const schema = third.snapshot.schemas.find(s => s.tables.some(t => t.key.name === "orders")).name;
    const link = {
      sourceId: id, name: "Approver", cardinality: "manyToOne",
      source: { schema, table: "orders", columns: ["priority"] },
      target: { schema, table: "users", columns: ["id"] },
    };
    await reject(() => platform.createLogicalRelationship(link, base), "Historical write succeeded");
    const relationship = await platform.createLogicalRelationship(link, third.snapshot.id);
    const current = async () => (await platform.getSemantics(id)).logicalRelationships.find(r => r.id === relationship.id);
    const previous = (await current()).editVersion;
    check(Number.isInteger(previous), "Missing relationship version");
    const edit = { ...link, id: relationship.id, expectedVersion: previous, name: "Reviewer" };
    await platform.updateLogicalRelationship(edit, third.snapshot.id);
    const latest = await current();
    check(latest.editVersion !== previous, "Unchanged edit version");
    await reject(() => platform.updateLogicalRelationship(edit, third.snapshot.id), "Accepted stale update");
    await reject(() => platform.deleteLogicalRelationship(id, relationship.id, third.snapshot.id, previous), "Accepted stale delete");
    await reject(() => platform.deleteLogicalRelationship(id, relationship.id, base, latest.editVersion), "Historical delete succeeded");
    check((await current()).name === "Reviewer", "Rejected mutations affected current state");
    await platform.deleteLogicalRelationship(id, relationship.id, third.snapshot.id, latest.editVersion);
    check(!await current(), "Current delete failed");
    await post("verified", { kind, width: innerWidth, height: innerHeight });
  } finally {
    if (kind !== "sqlite") await platform.clearCredentials(id, { database: true, ai: false, cloud: false });
    await platform.deleteSourceData(id, { deleteConnection: true, deleteHistory: true, deleteSemantics: true,
      removeDatabaseCredential: false });
  }
}
async function main() {
  const runtime = await platform.getRuntimeInfo();
  check(runtime.kind === "desktop", "Native IPC required");
  const { inputs, perf, tables } = await post("init");
  if (!perf) await initializeWorkspaceStorage();
  for (const input of inputs) await run(input, perf, tables);
  await post("pass");
}
main().catch(error => post("fail", { error: String(error?.message ?? error), stage: error?.stage, stack: error?.stack?.slice(0, 500) }));
