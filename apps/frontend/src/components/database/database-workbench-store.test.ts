import type { ViewDraft } from "./view-edit-session";
import { queryResultStore } from "../query/query-result-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearQuerySessions, loadQuerySession, openQuerySession, queryWorkspaceKey, saveQuerySession, stageQuerySession } from "../query/query-state";
import {
  clearDatabaseWorkbenchStorage,
  createDatabaseWorkbenchStore,
  tabIsDirty,
  WORKBENCH_TABS_STORAGE_KEY,
} from "./database-workbench-store";

describe("database-workbench-store", () => {
  beforeEach(() => {
    localStorage.clear();
    clearQuerySessions();
    clearDatabaseWorkbenchStorage();
  });

  afterEach(() => {
    localStorage.clear();
    clearQuerySessions();
    clearDatabaseWorkbenchStorage();
  });

  it("isolates tab stacks per connection source (R05)", () => {
    const store = createDatabaseWorkbenchStore();
    const prodTab = store.getState().openTableTab("prod-db", "public", "orders");
    const devTab = store.getState().openTableTab("dev-db", "public", "users");
    const prodSql = store.getState().openSqlTab("prod-db", { sql: "SELECT 1;" });

    expect(store.getState().stacksBySource["prod-db"].tabs.map((t) => t.id)).toEqual([prodTab.id, prodSql.id]);
    expect(store.getState().stacksBySource["prod-db"].activeTabId).toBe(prodSql.id);
    expect(store.getState().stacksBySource["dev-db"].tabs.map((t) => t.id)).toEqual([devTab.id]);
    expect(store.getState().stacksBySource["dev-db"].activeTabId).toBe(devTab.id);
  });

  it("reuses a single preview tab on single-click, dedupes existing tabs, and pins on double-click or dirty", () => {
    const store = createDatabaseWorkbenchStore();
    const first = store.getState().openTableTab("src-1", "public", "orders");
    expect(first.preview).toBe(true);

    // Single-clicking another table replaces the preview tab.
    const second = store.getState().openTableTab("src-1", "public", "customers");
    expect(store.getState().stacksBySource["src-1"].tabs).toHaveLength(1);
    expect(store.getState().stacksBySource["src-1"].tabs[0].id).toBe(second.id);
    expect(second.preview).toBe(true);

    // Pinning via double-click preserves it so the next single-click opens a new preview tab.
    store.getState().openTableTab("src-1", "public", "customers", { pin: true });
    expect(store.getState().stacksBySource["src-1"].tabs[0].preview).toBe(false);

    const third = store.getState().openTableTab("src-1", "public", "payments");
    expect(store.getState().stacksBySource["src-1"].tabs).toHaveLength(2);
    expect(third.preview).toBe(true);

    // Marking a preview tab dirty automatically pins it.
    store.getState().setTabDirty("src-1", third.id, true);
    expect(store.getState().stacksBySource["src-1"].tabs[1].preview).toBe(false);
    expect(tabIsDirty(store.getState().stacksBySource["src-1"].tabs[1])).toBe(true);

    // Clicking an already-open table activates it instead of duplicating.
    const reactivated = store.getState().openTableTab("src-1", "public", "customers");
    expect(reactivated.id).toBe(second.id);
    expect(store.getState().stacksBySource["src-1"].activeTabId).toBe(second.id);
    expect(store.getState().stacksBySource["src-1"].tabs).toHaveLength(2);
  });

  const viewKey = { kind: "view", schema: "public", name: "recent_orders" } as const;
  const baseline: ViewDraft = {
    schema: viewKey.schema, name: viewKey.name, query: "SELECT 1", materialized: false, algorithm: "UNDEFINED",
    definer: "CURRENT_USER", securityType: "DEFINER", checkOption: "NONE", securityInvoker: false,
    securityBarrier: false, withData: true, comment: "",
  };

  it.each(["single", "others", "right"] as const)("obeys the view lifecycle under %s close", (closeKind) => {
    // Exercise every path through opening → editing → saving → closing → reopening.
    for (const origin of ["preview", "restored", "create"] as const) {
      for (const result of ["success", "failure"] as const) {
        clearDatabaseWorkbenchStorage();
        const source = "a";
        let store = createDatabaseWorkbenchStore();
        const keep = store.getState().openTableTab(source, "public", "customers", { pin: true });
        const opened = origin === "create" ? store.getState().openNewViewTab(source, "public")
          : store.getState().openObjectTab(source, viewKey, { showDefinition: true });
        if (origin === "restored") store = createDatabaseWorkbenchStore();
        const state = store.getState;
        const stack = () => state().stacksBySource[source];
        const current = () => stack().tabs.find((tab) => tab.id === opened.id);
        const tab = current();
        if (tab?.kind !== "object" || !tab.viewEdits) throw new Error("View session was not created");
        const session = tab.viewEdits;
        const close = (reviewed?: ViewDraft) => {
          const options = { reviewedDrafts: reviewed && new Map([[opened.id, reviewed]]) };
          if (closeKind === "single") state().closeTab(source, opened.id, options);
          else if (closeKind === "others") state().closeOtherTabs(source, keep.id, options);
          else state().closeTabsToRight(source, keep.id, options);
        };
        const edit = (query: string) => ({ baseline, draft: { ...baseline, query }, target: source });
        const first = edit("SELECT 'local only'");
        session.setState({ pending: first });
        expect(current()).toMatchObject({ dirty: true, preview: false });
        const beforeTyping = stack();
        const latest = edit("SELECT 'private revision'");
        session.setState({ pending: latest });
        // Further keystrokes do not invalidate the workbench or re-persist metadata.
        expect(stack()).toBe(beforeTyping);
        state().openObjectTab("b", viewKey);
        const other = state().stacksBySource.b;
        state().openTableTab(source, "public", "orders");
        state().activateTab(source, opened.id);
        state().updateObjectTab(source, opened.id, { showDefinition: false });
        session.setState({ executing: true });
        const blocked = stack();
        close(latest.draft);
        expect(stack()).toBe(blocked);
        session.setState({ executing: false, pending: result === "success" ? undefined : latest });
        if (result === "failure") {
          close();
          close(first.draft);
          expect(stack()).toBe(blocked);
          expect(session.getState().pending).toBe(latest);
        }
        expect(current()).toMatchObject({ dirty: result === "failure", preview: false });
        close(result === "failure" ? latest.draft : undefined);
        expect(current()).toBeUndefined();
        expect(stack().recentlyClosed.find((item) => item.id === opened.id)).toMatchObject({ viewEdits: undefined });
        expect(store.getInitialState().stacksBySource[source]).toBeUndefined();
        expect(JSON.stringify(localStorage)).not.toContain("private revision");
        while (stack().recentlyClosed.length) state().reopenLastClosedTab(source);
        const reopened = current();
        if (reopened?.kind !== "object" || !reopened.viewEdits) throw new Error("View was not restored");
        expect(reopened.viewEdits).not.toBe(session);
        expect(reopened.viewEdits.getState().pending).toBeUndefined();
        session.setState({ pending: undefined });
        session.setState({ pending: first });
        expect(current()).toMatchObject({ dirty: false, preview: false });
        reopened.viewEdits.setState({ pending: latest });
        expect(current()).toMatchObject({ dirty: true, preview: false });
        expect(state().stacksBySource.b).toBe(other);
      }
    }
  });

  it("pins a clean executing view and only publishes genuine stack changes", () => {
    const store = createDatabaseWorkbenchStore();
    const state = store.getState;
    const tab = state().openObjectTab("src", viewKey);
    const initial = state();
    state().openObjectTab("src", viewKey);
    expect(state()).toBe(initial);
    tab.viewEdits!.setState({ executing: true });
    state().openTableTab("src", "public", "customers");
    expect(state().stacksBySource.src.tabs).toMatchObject([
      { id: tab.id, dirty: false, preview: false }, { preview: true },
    ]);
    tab.viewEdits!.setState({ executing: false });
    state().closeTab("src", tab.id, { recordHistory: false });
    expect(state().stacksBySource.src.tabs).toHaveLength(1);
  });

  it("distinguishes create tabs from identical object names and dedupes create tabs across locales", () => {
    const state = createDatabaseWorkbenchStore().getState;
    const existing = state().openObjectTab("src", { ...viewKey, name: "New View" });
    state().closeTab("src", existing.id);
    const create = state().openNewViewTab("src", "public");
    expect(state().reopenLastClosedTab("src")?.id).toBe(existing.id);
    state().closeTab("src", create.id);
    const localized = state().openNewViewTab("src", "public", { title: "新建视图" });
    expect(state().reopenLastClosedTab("src")?.id).toBe(localized.id);
    expect(state().stacksBySource.src.tabs).toHaveLength(2);
  });

  it("dedupes saved queries by id while always opening new blank SQL tabs with unique sessionIds", () => {
    const store = createDatabaseWorkbenchStore();
    const blank1 = store.getState().openSqlTab("src-1");
    const blank2 = store.getState().openSqlTab("src-1");
    expect(blank1.id).not.toBe(blank2.id);
    expect(blank1.sessionId).not.toBe(blank2.sessionId);
    expect(blank1.title).toBe("SQL 1");
    expect(blank2.title).toBe("SQL 2");
    expect(blank1.preview).toBe(false);

    const saved = { id: "q-orders", name: "Monthly orders" };
    const savedTab1 = store.getState().openSqlTab("src-1", { savedQuery: saved, sql: "SELECT * FROM orders;" });
    const savedTab2 = store.getState().openSqlTab("src-1", { savedQuery: saved, sql: "SELECT * FROM orders;" });
    expect(savedTab1.id).toBe(savedTab2.id);
    expect(savedTab1.title).toBe("Monthly orders");
    expect(savedTab1.dirty).toBe(false);
    expect(loadQuerySession(savedTab1.sessionId).draft).toBe("SELECT * FROM orders;");
  });

  it("supports closeTab, closeOtherTabs, closeTabsToRight, reopenLastClosedTab, cycleTab, and activateTabByIndex", () => {
    const store = createDatabaseWorkbenchStore();
    const t1 = store.getState().openTableTab("src-1", "public", "orders", { pin: true });
    const t2 = store.getState().openSqlTab("src-1", { title: "Check", sql: "SELECT 1;" });
    store.getState().openObjectTab("src-1", { kind: "view", schema: "public", name: "recent_orders" }, { pin: true });
    const t4 = store.getState().openAiCanvasTab("src-1");

    store.getState().activateTabByIndex("src-1", 0);
    expect(store.getState().stacksBySource["src-1"].activeTabId).toBe(t1.id);
    store.getState().activateTabByIndex("src-1", 8, true);
    expect(store.getState().stacksBySource["src-1"].activeTabId).toBe(t4.id);

    store.getState().cycleTab("src-1", 1);
    expect(store.getState().stacksBySource["src-1"].activeTabId).toBe(t1.id);
    store.getState().cycleTab("src-1", -1);
    expect(store.getState().stacksBySource["src-1"].activeTabId).toBe(t4.id);

    store.getState().closeTabsToRight("src-1", t2.id);
    expect(store.getState().stacksBySource["src-1"].tabs.map((t) => t.id)).toEqual([t1.id, t2.id]);
    expect(store.getState().stacksBySource["src-1"].activeTabId).toBe(t2.id);

    const reopened = store.getState().reopenLastClosedTab("src-1");
    expect(reopened?.id).toBe(t4.id);
    expect(store.getState().stacksBySource["src-1"].activeTabId).toBe(t4.id);

    store.getState().closeOtherTabs("src-1", t2.id);
    expect(store.getState().stacksBySource["src-1"].tabs.map((t) => t.id)).toEqual([t2.id]);

    store.getState().closeTab("src-1", t2.id);
    expect(store.getState().stacksBySource["src-1"].tabs).toHaveLength(0);
    expect(store.getState().stacksBySource["src-1"].activeTabId).toBeUndefined();
  });

  it("migrates legacy single-draft query sessions into Tab #1 without losing SQL or savedQuery metadata", () => {
    const legacyKey = queryWorkspaceKey("legacy-source");
    saveQuerySession(legacyKey, {
      ...loadQuerySession(legacyKey),
      draft: "SELECT count(*) FROM invoices;",
      rowLimit: 500,
    });

    const store = createDatabaseWorkbenchStore();
    const stack = store.getState().ensureSource("legacy-source");
    expect(stack.tabs).toHaveLength(1);
    expect(stack.tabs[0]).toMatchObject({
      kind: "sql",
      sessionId: legacyKey,
      preview: false,
      dirty: true,
    });
    expect(stack.activeTabId).toBe(stack.tabs[0].id);

    // Opening a table afterwards keeps the migrated SQL tab intact alongside the new preview tab.
    store.getState().openTableTab("legacy-source", "public", "invoices");
    expect(store.getState().stacksBySource["legacy-source"].tabs).toHaveLength(2);
    expect(store.getState().stacksBySource["legacy-source"].tabs[0].kind).toBe("sql");
    expect(store.getState().stacksBySource["legacy-source"].tabs[1].kind).toBe("table");
  });

  it("migrates late-hydrated legacy drafts after an initial empty ensureSource and does not re-migrate closed tabs", () => {
    const store = createDatabaseWorkbenchStore();

    // Initial startup before SQLite hydration completes leaves the source untouched and unpersisted.
    const initial = store.getState().ensureSource("late-source");
    expect(initial.tabs).toHaveLength(0);
    expect(localStorage.getItem(WORKBENCH_TABS_STORAGE_KEY)).toBeNull();

    // Late hydration populates the legacy query draft in localStorage.
    const legacyKey = queryWorkspaceKey("late-source");
    saveQuerySession(legacyKey, {
      ...loadQuerySession(legacyKey),
      draft: "SELECT * FROM late_hydrated;",
    });

    // Re-running ensureSource migrates the hydrated legacy draft into Tab #1.
    const migrated = store.getState().ensureSource("late-source");
    expect(migrated.tabs).toHaveLength(1);
    expect(migrated.tabs[0]).toMatchObject({
      kind: "sql",
      sessionId: legacyKey,
      dirty: true,
    });

    // Explicitly closing the migrated tab increments/retains sqlCounter >= 1 so it is never re-migrated.
    store.getState().closeTab("late-source", migrated.tabs[0].id);
    expect(store.getState().stacksBySource["late-source"].tabs).toHaveLength(0);
    expect(store.getState().stacksBySource["late-source"].sqlCounter).toBe(1);

    const afterClose = store.getState().ensureSource("late-source");
    expect(afterClose.tabs).toHaveLength(0);

    // Persisted empty stack with sqlCounter >= 1 also prevents re-migration across reloads.
    const reloadedStore = createDatabaseWorkbenchStore();
    expect(reloadedStore.getState().ensureSource("late-source").tabs).toHaveLength(0);
  });

  it("persists lightweight tab stack metadata across store instances without storing row data", () => {
    const store1 = createDatabaseWorkbenchStore();
    const tableTab = store1.getState().openTableTab("src-persist", "public", "orders", { pin: true });
    const sqlTab = store1.getState().openSqlTab("src-persist", { title: "Audit", sql: "SELECT 42;" });
    store1.getState().activateTab("src-persist", tableTab.id);

    const raw = localStorage.getItem(WORKBENCH_TABS_STORAGE_KEY);
    expect(raw).toBeTruthy();
    expect(raw).not.toContain("SELECT 42;");

    const store2 = createDatabaseWorkbenchStore();
    const restored = store2.getState().stacksBySource["src-persist"];
    expect(restored.tabs.map((t) => t.id)).toEqual([tableTab.id, sqlTab.id]);
    expect(restored.activeTabId).toBe(tableTab.id);
    expect(restored.sqlCounter).toBe(1);
  });

  it("detaches deleted saved queries from SQL tabs and removes deleted sources cleanly", () => {
    const store = createDatabaseWorkbenchStore();
    const saved = { id: "q-1", name: "Daily KPI" };
    const sqlTab = store.getState().openSqlTab("src-1", { savedQuery: saved, sql: "SELECT 1;" });

    store.getState().detachSavedQuery("src-1", "q-1");
    const updated = store.getState().stacksBySource["src-1"].tabs.find((t) => t.id === sqlTab.id);
    expect(updated?.kind === "sql" && updated.savedQuery).toBeUndefined();
    expect(loadQuerySession(sqlTab.sessionId).savedQuery).toBeUndefined();

    store.getState().removeSource("src-1");
    expect(store.getState().stacksBySource["src-1"]).toBeUndefined();
  });

  it("opens a pinned new MySQL event creation tab and transitions it cleanly to the created event object", () => {
    const store = createDatabaseWorkbenchStore();
    const createdTab = store.getState().openNewMySqlEventTab("mysql-1", "flow_prod", { title: "New Event" });
    expect(createdTab.createEvent).toBe(true);
    expect(createdTab.preview).toBe(false);

    // Calling again for the same schema activates the existing creation tab.
    const sameTab = store.getState().openNewMySqlEventTab("mysql-1", "flow_prod", { title: "New Event" });
    expect(sameTab.id).toBe(createdTab.id);

    // Opening an existing event with the same name doesn't collide with createEvent tabs.
    store.getState().updateObjectTab("mysql-1", createdTab.id, {
      key: { kind: "event", schema: "flow_prod", name: "nightly_cleanup" },
      createEvent: false,
      dirty: false,
    });
    const finalTab = store.getState().stacksBySource["mysql-1"].tabs.find((t) => t.id === createdTab.id);
    expect(finalTab).toMatchObject({
      kind: "object",
      key: { kind: "event", schema: "flow_prod", name: "nightly_cleanup" },
      createEvent: false,
      dirty: false,
    });
  });

  it("ignores obsolete write mode flags on restored SQL tabs and keeps their drafts", () => {
    const sourceId = "legacy-write-tab";
    const sql = "UPDATE orders SET status = 'draft';";
    const store = createDatabaseWorkbenchStore();
    const tab = store.getState().openSqlTab(sourceId, { title: "Write Tab", sql });
    const raw = localStorage.getItem(WORKBENCH_TABS_STORAGE_KEY)!;
    const legacy = JSON.stringify({ [sourceId]: { tabs: [{ ...tab, writeMode: true }], activeTabId: tab.id } });
    expect(raw).not.toContain("writeMode");
    localStorage.setItem(WORKBENCH_TABS_STORAGE_KEY, legacy);

    const restored = createDatabaseWorkbenchStore();
    expect(restored.getState().stacksBySource[sourceId]?.tabs[0]).not.toHaveProperty("writeMode");
    expect(loadQuerySession(tab.sessionId).draft).toBe(sql);
  });

  it("supports closeTab({ recordHistory: false }) and strips deleted savedQuery from recentlyClosed", () => {
    const store = createDatabaseWorkbenchStore();
    const saved = { id: "q-del", name: "To Delete" };
    const sqlTab = store.getState().openSqlTab("src-hist", { savedQuery: saved, sql: "SELECT 1;" });
    const eventTab = store.getState().openObjectTab("src-hist", { kind: "event", schema: "app", name: "dropped_ev" });

    // Dropping an event closes its tab without recording history
    store.getState().closeTab("src-hist", eventTab.id, { recordHistory: false });
    expect(store.getState().stacksBySource["src-hist"].recentlyClosed).toHaveLength(0);

    // Closing a saved-query tab records history, and deleting the saved query strips savedQuery from recentlyClosed too
    store.getState().closeTab("src-hist", sqlTab.id);
    expect(store.getState().stacksBySource["src-hist"].recentlyClosed).toHaveLength(1);
    store.getState().detachSavedQuery("src-hist", "q-del");
    const closedEntry = store.getState().stacksBySource["src-hist"].recentlyClosed[0];
    expect(closedEntry?.kind === "sql" && closedEntry.savedQuery).toBeUndefined();
  });
});

describe("SQL result lifetime in the workbench", () => {
  beforeEach(() => { clearQuerySessions(); clearDatabaseWorkbenchStorage(); });
  afterEach(() => { clearQuerySessions(); clearDatabaseWorkbenchStorage(); });

  function run(store: ReturnType<typeof createDatabaseWorkbenchStore>, id: string, sourceId = "source") {
    const tab = store.getState().openSqlTab(sourceId, { sql: `SELECT '${id}'` });
    const result = {
      queryId: id, columns: [{ name: "value", databaseType: "text" }],
      rows: [[{ kind: "text" as const, value: `row-${id}`, truncated: false }]],
      rowCount: 1, truncated: false, durationMs: 1, notices: [],
    };
    queryResultStore.store({
      resultId: `${id}:0`, queryId: id, sourceId, statementIndex: 0, snapshotId: "snapshot",
      executedAt: "2026-12-01", origin: "manual", executedSql: "SELECT 1",
    }, result);
    stageQuerySession(tab.sessionId, {
      ...loadQuerySession(tab.sessionId), outputSourceId: sourceId,
      output: { results: [result], numbered: false }, outcome: "succeeded",
    });
    return tab;
  }

  it("keeps 30 open-run-close cycles within the cache budget and restores a resident output without replay", () => {
    const store = createDatabaseWorkbenchStore();
    const tabs = Array.from({ length: 30 }, (_, i) => {
      const tab = run(store, String(i));
      if (!i) queryResultStore.pinResults("canvas", ["0:0"]);
      store.getState().closeTab("source", tab.id);
      return tab;
    });
    expect(store.getState().stacksBySource.source.tabs).toHaveLength(0);
    expect(store.getState().stacksBySource.source.recentlyClosed).toHaveLength(20);
    expect(tabs.filter(({ sessionId }) => loadQuerySession(sessionId).output)).toHaveLength(0);
    expect(tabs.filter((_, i) => queryResultStore.get("source", `${i}:0`)?.result)).toHaveLength(20);
    expect(queryResultStore.get("source", "0:0")?.result).toBeDefined();
    expect(loadQuerySession(tabs[0].sessionId).draft).toBe("SELECT '0'");
    expect(store.getState().reopenLastClosedTab("source")?.id).toBe(tabs[29].id);
    expect(openQuerySession(tabs[29].sessionId, "source").output?.results[0]?.queryId).toBe("29");
    expect(openQuerySession(tabs[10].sessionId, "source")).toMatchObject({
      output: { results: [undefined] }, draft: "SELECT '10'",
    });
  });

  it.each(["closeOtherTabs", "closeTabsToRight"] as const)("frees outputs on %s and isolates source switches", (close) => {
    const store = createDatabaseWorkbenchStore();
    const keep = run(store, "keep");
    const first = run(store, "first");
    const second = run(store, "second");
    const other = run(store, "elsewhere", "other");
    store.getState()[close]("source", keep.id);
    for (const tab of [first, second]) expect(loadQuerySession(tab.sessionId).output).toBeUndefined();
    expect(openQuerySession(second.sessionId, "other").output).toBeUndefined();
    queryResultStore.clearSource("source");
    expect(store.getState().reopenLastClosedTab("source")?.id).toBe(second.id);
    expect(openQuerySession(second.sessionId, "source").output?.results).toEqual([undefined]);
    expect(openQuerySession(other.sessionId, "other").output?.results[0]?.queryId).toBe("elsewhere");
  });
});
