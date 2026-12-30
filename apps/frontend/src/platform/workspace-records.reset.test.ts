import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reportSnapshot } from "../test/schema-report-fixture";
import type { UpsertWorkspaceRecordInput, WorkspaceRecord } from "./workspace-records";

interface RecordArgs {
  workspaceResetGeneration?: string | null;
  records?: UpsertWorkspaceRecordInput[];
}

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn<(command: string, args?: RecordArgs) => Promise<unknown>>() }));
vi.mock("./desktop-invoke", () => ({ invoke }));

const draftKey = "nodalstudio.query-draft.v1:query-workspace%3Adb";
const lineCommentsKey = "nodalstudio:code-review:line-comments:v1";
const preflightKey = `nodalstudio:preflight-reviews:v1:${JSON.stringify([reportSnapshot.sourceId, reportSnapshot.fingerprint])}`;
const pendingOrder = "nodalstudio:navigation-order:modes:pending";
const noteKey = "nodalstudio:code-review:project:a.ts";
const codeRecoveryKey = "nodalstudio.code-recovery.v1:tree%3Aproject:local-draft";

function seedLegacyCache() {
  localStorage.setItem(codeRecoveryKey, JSON.stringify({ text: "local-only-draft" }));
  localStorage.setItem(draftKey, JSON.stringify({ draft: "SELECT old" }));
  localStorage.setItem("nodalstudio.saved-queries.v1:db", JSON.stringify([{ id: "1", name: "saved", sql: "SELECT old" }]));
  localStorage.setItem(lineCommentsKey, JSON.stringify({ project: { "a.ts": [{ id: "1", line: 1, text: "old" }] } }));
  localStorage.setItem(noteKey, JSON.stringify([{ note: "old", evidence: "e", status: "reviewed", at: "2026-11-27" }]));
  localStorage.setItem(preflightKey, JSON.stringify({ rule: { reason: "old", evidence: "e" } }));
  localStorage.setItem("nodalstudio:code-review:last-project-id", "old");
  sessionStorage.setItem(JSON.stringify([noteKey, "e"]), "old");
  localStorage.setItem("unrelated", "keep");
  localStorage.setItem("nodalstudio:code-review:confirm-finder-paste", "false");
  sessionStorage.setItem("unrelated", "keep");
}

async function start(generation: string | null) {
  // Simulate a new WebView process without clearing either Storage instance.
  vi.resetModules();
  invoke.mockReset().mockImplementation((command) => {
    if (command === "workspace_reset_generation") return Promise.resolve(generation);
    if (command === "list_workspace_records") return Promise.resolve([]);
    return Promise.resolve(null);
  });
  const records = await import("./workspace-records");
  await records.initializeWorkspaceStorage();
  return records;
}

async function readVisibleData() {
  const { loadQuerySession } = await import("../components/query/query-state");
  const { listSavedQueries } = await import("../components/query/saved-queries");
  const { loadLineComments } = await import("../components/code-view/code-review-line-comments");
  const { reviewNoteDraft, listProjectReviewNotes } = await import("../components/code-view/code-review-notes");
  const { loadPreflightReviews } = await import("../preflight/preflight-reviews");
  const { createDatabaseWorkbenchStore } = await import("../components/database/database-workbench-store");
  return {
    draft: loadQuerySession("query-workspace:db").draft,
    saved: listSavedQueries("db"),
    comments: loadLineComments("project", "a.ts"),
    notes: listProjectReviewNotes("project"),
    noteDraft: reviewNoteDraft("project", "a.ts", "e"),
    reviews: loadPreflightReviews(reportSnapshot),
    tabs: createDatabaseWorkbenchStore().getState().ensureSource("db").tabs.length,
  };
}

const empty = { draft: "", saved: [], comments: [], notes: [], noteDraft: null, reviews: {}, tabs: 0 };

beforeEach(() => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
  seedLegacyCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  localStorage.clear();
  sessionStorage.clear();
});

it("migrates all legacy records once when the desktop has never been reset", async () => {
  const records = await start(null);
  await records.hydrateWorkspaceRecordsFromSqlite();
  await records.hydrateWorkspaceRecordsFromSqlite();
  const writes = invoke.mock.calls.filter(([command]) => command === "batch_upsert_workspace_records");
  expect(writes).toHaveLength(1);
  expect(JSON.stringify(writes)).not.toContain("local-only-draft");
  expect(writes[0][1]?.workspaceResetGeneration).toBeNull();
  expect(writes[0][1]?.records?.map((record) => record.entityType).sort()).toEqual([
    "code_review_line_comment", "code_review_note", "preflight_review", "query_draft", "saved_query", "user_preference",
  ]);
  expect(await readVisibleData()).toMatchObject({
    draft: "SELECT old", saved: [{ sql: "SELECT old" }], comments: [{ text: "old" }],
    notes: [{ latest: { note: "old" } }], noteDraft: "old", reviews: { rule: { reason: "old" } }, tabs: 1,
  });
});

it.each([false, true])("never restores an old cache across restarts and repeated resets (deletions denied: %s)", async (denied) => {
  const records = await start(null);
  const { createDatabaseWorkbenchStore } = await import("../components/database/database-workbench-store");
  createDatabaseWorkbenchStore().getState().openSqlTab("db", { title: "old tab", sql: "SELECT old" });
  localStorage.setItem(pendingOrder, "old");
  if (denied) {
    const fail = () => { throw new DOMException("Denied", "SecurityError"); };
    vi.spyOn(localStorage, "removeItem").mockImplementation(fail);
    vi.spyOn(sessionStorage, "removeItem").mockImplementation(fail);
  }
  expect(records.resetWorkspaceStorage("first")).toBe(!denied);
  expect(await readVisibleData()).toEqual(empty);
  for (const key of [draftKey, lineCommentsKey, preflightKey, noteKey, pendingOrder, codeRecoveryKey]) {
    expect(localStorage.getItem(key) !== null).toBe(denied);
  }

  const restarted = await start("first");
  await restarted.hydrateWorkspaceRecordsFromSqlite();
  expect(await readVisibleData()).toEqual(empty);
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(["workspace_reset_generation", "list_workspace_records"]);
  const { saveQuerySession, loadQuerySession } = await import("../components/query/query-state");
  const { addLineComment } = await import("../components/code-view/code-review-line-comments");
  const { savePreflightReviews } = await import("../preflight/preflight-reviews");
  saveQuerySession("query-workspace:db", { ...loadQuerySession("query-workspace:db"), draft: "SELECT fresh" });
  addLineComment("project", "a.ts", 1, "fresh");
  savePreflightReviews(reportSnapshot, { rule: { reason: "fresh", evidence: "e" } });
  await restarted.deleteWorkspaceRecord("saved_query", "db", "list");
  expect(invoke.mock.calls.slice(2)).toHaveLength(4);
  for (const [, args] of invoke.mock.calls.slice(2)) expect(args?.workspaceResetGeneration).toBe("first");

  const sameGeneration = await start("first");
  await sameGeneration.hydrateWorkspaceRecordsFromSqlite();
  const migrated = invoke.mock.calls.find(([command]) => command === "batch_upsert_workspace_records")?.[1];
  expect(migrated?.workspaceResetGeneration).toBe("first");
  expect(migrated?.records).toHaveLength(3);
  for (const record of migrated?.records ?? []) expect(record.payloadJson).toContain("fresh");
  expect(await readVisibleData()).toMatchObject({ draft: "SELECT fresh", comments: [{ text: "fresh" }], tabs: 1 });

  // The process may exit after SQLite commits, before the receipt can be handled.
  const next = await start("second");
  await next.hydrateWorkspaceRecordsFromSqlite();
  expect(await readVisibleData()).toEqual(empty);
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(["workspace_reset_generation", "list_workspace_records"]);
  expect(localStorage.getItem("unrelated")).toBe("keep");
  expect(localStorage.getItem("nodalstudio:code-review:confirm-finder-paste")).toBe("false");
  expect(sessionStorage.getItem("unrelated")).toBe("keep");
});

it("preserves newer caches when a delayed window initializes and processes consecutive resets", async () => {
  const future = await start("future");
  const { workspaceSessionStorage: futureSession } = await import("./workspace-storage");
  future.workspaceStorage.setItem(draftKey, "fresh");
  futureSession.setItem(noteKey, "fresh");

  const stale = await start("old");
  const { workspaceSessionStorage: staleSession } = await import("./workspace-storage");
  for (const generation of ["middle", "next"]) {
    stale.workspaceStorage.setItem(draftKey, "retired");
    staleSession.setItem(noteKey, "retired");
    expect(stale.resetWorkspaceStorage(generation)).toBe(true);
    expect(stale.workspaceStorage.getItem(draftKey)).toBeNull();
    expect(staleSession.getItem(noteKey)).toBeNull();
    expect(Object.values(localStorage)).not.toContain("retired");
    expect(Object.values(sessionStorage)).not.toContain("retired");
    expect(future.workspaceStorage.getItem(draftKey)).toBe("fresh");
    expect(futureSession.getItem(noteKey)).toBe("fresh");
  }
});

it.each(["startup", "sync"])("discards a late %s hydration after reset", async (kind) => {
  const records = await start(null);
  let release!: (list: Partial<WorkspaceRecord>[]) => void;
  const pending = new Promise<Partial<WorkspaceRecord>[]>((resolve) => { release = resolve; });
  invoke.mockReturnValueOnce(pending);
  const hydration = kind === "sync" ? records.rehydrateWorkspaceRecordsFromSqlite() : records.hydrateWorkspaceRecordsFromSqlite();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("list_workspace_records", expect.anything()));
  records.resetWorkspaceStorage("next");
  release([{ entityType: "query_draft", scopeKey: "query-workspace:db", recordKey: "draft", payloadJson: '{"draft":"SELECT stale"}' }]);
  await hydration;
  expect(await readVisibleData()).toEqual(empty);
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(["workspace_reset_generation", "list_workspace_records"]);
});

it("hydrates current SQLite records into the new namespace even if old keys remain", async () => {
  vi.spyOn(localStorage, "removeItem").mockImplementation(() => { throw new DOMException("Denied", "SecurityError"); });
  const records = await start("fresh");
  invoke.mockResolvedValueOnce([
    { entityType: "query_draft", scopeKey: "query-workspace:db", recordKey: "draft", payloadJson: '{"draft":"SELECT new"}' },
    { entityType: "saved_query", scopeKey: "db", recordKey: "list", payloadJson: '[{"id":"2","name":"saved","sql":"SELECT new"}]' },
    { entityType: "code_review_line_comment", scopeKey: "project", recordKey: "a.ts", payloadJson: '[{"text":"new"}]' },
    { entityType: "code_review_note", scopeKey: "project", recordKey: "a.ts",
      payloadJson: '[{"note":"new","evidence":"e","status":"reviewed","at":"2026-11-28"}]' },
    { entityType: "preflight_review", scopeKey: JSON.stringify([reportSnapshot.sourceId, reportSnapshot.fingerprint]),
      recordKey: "reviews", payloadJson: '{"rule":{"reason":"new","evidence":"e"}}' },
  ]);
  await records.hydrateWorkspaceRecordsFromSqlite();
  expect(localStorage.getItem(draftKey)).toContain("SELECT old");
  expect(await readVisibleData()).toMatchObject({
    draft: "SELECT new", saved: [{ sql: "SELECT new" }], comments: [{ text: "new" }],
    notes: [{ latest: { note: "new" } }], noteDraft: null, reviews: { rule: { reason: "new" } }, tabs: 1,
  });
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(["workspace_reset_generation", "list_workspace_records"]);
});

it("does not let a delayed startup generation lookup re-enable the pre-reset cache", async () => {
  const records = await start(null);
  let release!: (generation: null) => void;
  invoke.mockReturnValueOnce(new Promise<null>((resolve) => { release = resolve; }));
  const startup = records.initializeWorkspaceStorage();
  expect(records.workspaceStorage.getItem(draftKey)).toBeNull();
  records.resetWorkspaceStorage("fresh");
  records.workspaceStorage.setItem(draftKey, "new");
  release(null);
  await startup;
  expect(records.workspaceStorage.getItem(draftKey)).toBe("new");
});

it("drops old SQL draft timers, queued navigation writes and retry timers", async () => {
  const records = await start(null);
  const { stageQuerySession, loadQuerySession } = await import("../components/query/query-state");
  vi.useFakeTimers();
  invoke.mockRejectedValueOnce(new Error("busy"));
  records.upsertNavigationOrder("code", "retry");
  await vi.advanceTimersByTimeAsync(0);
  stageQuerySession("query-workspace:db", { ...loadQuerySession("query-workspace:db"), draft: "SELECT stale" });
  records.upsertNavigationOrder("agents", "queued");
  records.resetWorkspaceStorage("next");
  invoke.mockClear();
  await vi.advanceTimersByTimeAsync(1000);
  expect(invoke).not.toHaveBeenCalled();
  expect(loadQuerySession("query-workspace:db").draft).toBe("");
  expect(records.workspaceStorage.keys()).toEqual([]);
});

it("fails closed when generation lookup fails or a committed receipt lacks the generation", async () => {
  const records = await start(null);
  invoke.mockRejectedValueOnce(new Error("desktop unavailable"));
  await records.initializeWorkspaceStorage();
  await records.hydrateWorkspaceRecordsFromSqlite();
  expect(localStorage.getItem(draftKey)).toContain("SELECT old");
  expect(await readVisibleData()).toEqual(empty);
  expect(records.resetWorkspaceStorage(null)).toBe(false);
  expect(() => records.workspaceStorage.setItem(draftKey, "unknown")).toThrow();
  await expect(records.batchUpsertWorkspaceRecords([{
    entityType: "query_draft", scopeKey: "db", recordKey: "draft", payloadJson: "{}",
  }])).rejects.toThrow();
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(["workspace_reset_generation", "workspace_reset_generation"]);
});
