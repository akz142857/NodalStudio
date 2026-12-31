import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EditorView } from "@codemirror/view";
import { redoDepth, undo, undoDepth } from "@codemirror/commands";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import { defaultEffectiveSettings, getPlatform, type DatabaseSnapshot, type DataSourceProfile, type QueryExecutionResult, type SemanticBundle } from "../../platform";
import type { SchemaDdlReceipt } from "../../platform/schema-ddl";
import type { SqliteTableData } from "../../platform/sqlite-table";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import { reportSnapshot } from "../../test/schema-report-fixture";
import { clearQuerySessions, loadQuerySession, queryWorkspaceKey } from "../query/query-state";
import { DatabaseWorkbench, type DatabaseWorkbenchProps } from "./DatabaseWorkbench";
import { clearDatabaseWorkbenchStorage, createDatabaseWorkbenchStore } from "./database-workbench-store";

const emptySemantics: SemanticBundle = {
  annotations: [],
  orphanedAnnotations: [],
  domainGroups: [],
  savedViews: [],
  layout: null,
  logicalRelationships: [],
  ignoredRelationshipInferences: [],
};

const snapshotWithView: DatabaseSnapshot = {
  ...reportSnapshot,
  schemas: [
    {
      ...reportSnapshot.schemas[0],
      views: [
        {
          key: { kind: "view", schema: "public", name: "recent_orders" },
          definition: "SELECT id FROM public.orders;",
          materialized: false,
          comment: null,
        },
      ],
    },
    ...reportSnapshot.schemas.slice(1),
  ],
};

const activeProfile: DataSourceProfile = {
  id: reportSnapshot.sourceId, displayName: "Primary", database: reportSnapshot.database.name,
  databaseType: "postgreSql", host: "a.invalid", port: 5432, sslMode: "prefer", username: "editor",
  createdAt: reportSnapshot.capturedAt, updatedAt: reportSnapshot.capturedAt,
};

function networkPage(value = "original"): QueryExecutionResult {
  return {
    queryId: "customers", columns: [{ name: "id", databaseType: "uuid" }, { name: "name", databaseType: "text" }],
    rows: [[{ kind: "text", value: "customer-key", truncated: false }, { kind: "text", value, truncated: false }]],
    rowCount: 1, durationMs: 1, truncated: false, notices: [],
  };
}

const sqliteSnapshot: DatabaseSnapshot = {
  ...reportSnapshot, database: { ...reportSnapshot.database, databaseType: "sqlite" },
  schemas: [{ ...reportSnapshot.schemas[0], name: "main", tables: reportSnapshot.schemas[0].tables.map(
    (table) => ({ ...table, key: { ...table.key, schema: "main" } }),
  ) }],
};

function sqlitePage(revision: string): SqliteTableData {
  return {
    version: "schema-v1",
    columns: [
      { name: "id", declaredType: "INTEGER", generated: false, primaryKey: true },
      { name: "name", declaredType: "TEXT", generated: false, primaryKey: false },
    ],
    rows: [{
      cells: [{ kind: "integer", value: "1" }, { kind: "text", value: revision }],
      identity: { key: [{ kind: "integer", value: "1" }], revision },
    }],
    nextOffset: null,
  };
}

function acknowledgeSavingTab() {
  const dialog = within(screen.getByRole("dialog", { name: "Database change in progress" }));
  expect(dialog.getByText(/customers.*finish saving/)).toBeVisible();
  expect(dialog.queryByRole("button", { name: "Close Anyway" })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Keep Open" }));
}

function Harness(props: Omit<DatabaseWorkbenchProps, "platform" | "settings" | "semantics" | "rowPanelWidth" | "onRowPanelWidthChange" | "onOpenAiSettings" | "onLocateTable" | "onLocateColumn" | "onCreateRelationship">) {
  const i18n = useI18n("en");
  return (
    <I18nProvider value={i18n}>
      <DatabaseWorkbench
        platform={getPlatform()}
        settings={defaultEffectiveSettings()}
        semantics={emptySemantics}
        rowPanelWidth={360}
        onRowPanelWidthChange={vi.fn()}
        onOpenAiSettings={vi.fn()}
        onLocateTable={vi.fn()}
        onLocateColumn={vi.fn()}
        onCreateRelationship={vi.fn()}
        {...props}
      />
    </I18nProvider>
  );
}

function renderWorkbench(overrides: Partial<Parameters<typeof Harness>[0]> = {}) {
  const store = overrides.store ?? createDatabaseWorkbenchStore();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const props: Parameters<typeof Harness>[0] = {
    store,
    visible: true,
    snapshot: snapshotWithView,
    runtimeKind: "desktop",
    historyPreview: false,
    querySupported: true,
    liveSqlite: false,
    connectionReadOnlyLock: false,
    savedQueries: [],
    ...overrides,
  };
  const view = render(
    <QueryClientProvider client={client}>
      <Harness {...props} />
    </QueryClientProvider>,
  );
  return { ...view, store, rerenderWith: (next: Partial<Parameters<typeof Harness>[0]>) => view.rerender(
    <QueryClientProvider client={client}>
      <Harness {...props} {...next} />
    </QueryClientProvider>,
  ) };
}

describe("DatabaseWorkbench", () => {
  beforeEach(() => {
    localStorage.clear();
    clearQuerySessions();
    clearDatabaseWorkbenchStorage();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    clearQuerySessions();
    clearDatabaseWorkbenchStorage();
  });

  it("hosts multiple parallel tabs (table, object, multiple SQL tabs, AI canvas) with preview/pin and context menu", async () => {
    const platform = getPlatform();
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue({
      queryId: "q-table",
      columns: [{ name: "id", databaseType: "int8" }],
      rows: [[{ kind: "text", value: "101", truncated: false }]],
      rowCount: 1,
      durationMs: 1,
      truncated: false,
      notices: [],
    });

    const { store } = renderWorkbench();
    act(() => {
      store.getState().openTableTab(snapshotWithView.sourceId, "public", "orders");
    });

    const tablist = screen.getByRole("tablist", { name: "Open database tabs" });
    const ordersTab = within(tablist).getByRole("tab", { name: "orders" });
    expect(ordersTab.parentElement).toHaveAttribute("data-preview", "true");
    expect(await screen.findByRole("cell", { name: "101" })).toBeVisible();

    // Double-clicking the preview tab pins it.
    fireEvent.doubleClick(ordersTab);
    expect(ordersTab.parentElement).not.toHaveAttribute("data-preview");

    // Open a new SQL tab from the toolbar action.
    fireEvent.click(screen.getByRole("button", { name: "New SQL" }));
    expect(within(tablist).getByRole("tab", { name: "SQL 1" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("textbox", { name: "SQL editor" })).toBeVisible();

    // Open a second SQL tab and an AI Canvas tab.
    fireEvent.click(screen.getByRole("button", { name: "New SQL" }));
    expect(within(tablist).getByRole("tab", { name: "SQL 2" })).toHaveAttribute("aria-selected", "true");

    fireEvent.click(screen.getByRole("button", { name: "AI Canvas" }));
    expect(within(tablist).getByRole("tab", { name: "AI Canvas" })).toHaveAttribute("aria-selected", "true");

    // Right-click SQL 1 -> Close to the Right removes SQL 2 and AI Canvas.
    const sql1Tab = within(tablist).getByRole("tab", { name: "SQL 1" });
    fireEvent.contextMenu(sql1Tab.parentElement!, { clientX: 120, clientY: 40 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Close to the Right" }));
    expect(within(tablist).queryByRole("tab", { name: "SQL 2" })).not.toBeInTheDocument();
    expect(within(tablist).queryByRole("tab", { name: "AI Canvas" })).not.toBeInTheDocument();

    // Reopen closed tab via context menu restores AI Canvas.
    fireEvent.contextMenu(sql1Tab.parentElement!, { clientX: 120, clientY: 40 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Reopen Closed Tab" }));
    expect(within(tablist).getByRole("tab", { name: "AI Canvas" })).toHaveAttribute("aria-selected", "true");
  });

  it("keeps the recent writes log local to the current desktop connection", async () => {
    const list = vi.spyOn(getPlatform(), "listWriteAuditLog").mockResolvedValue([]);
    const { rerenderWith } = renderWorkbench({ activeProfile, connectionEnvironment: "production" });
    const audit = screen.getByRole("button", { name: "Recent writes" });
    const tabbar = audit.closest(".db-workbench-tabbar")!;
    expect(tabbar).toHaveAttribute("data-connection-environment", "production");
    expect(tabbar).not.toHaveTextContent("PROD");
    expect(list).not.toHaveBeenCalled();
    fireEvent.click(audit);
    expect(await screen.findByText(/No local records/)).toBeVisible();
    expect(list).toHaveBeenCalledWith(activeProfile.id, 500);
    rerenderWith({ snapshot: { ...reportSnapshot, sourceId: "other" } });
    expect(screen.queryByRole("dialog")).toBeNull();
    rerenderWith({ historyPreview: true });
    expect(screen.queryByRole("button", { name: "Recent writes" })).toBeNull();
    rerenderWith({ runtimeKind: "web" });
    expect(screen.queryByRole("button", { name: "Recent writes" })).toBeNull();
    expect(list).toHaveBeenCalledOnce();
  });

  it("protects a background SQL write against single and batch closes, then links to its exact audit record", async () => {
    const platform = getPlatform();
    const sql = "UPDATE public.orders SET total = 1 WHERE id = 1";
    vi.spyOn(platform, "classifySqlStatement").mockResolvedValue({
      statementCount: 1, highestRisk: "medium", containsDdl: false, containsMysqlImplicitCommitDdl: false,
      canRollbackBatch: true, requiresTargetConfirmation: false,
      statements: [{ index: 0, sql, category: "dmlWithWhere", riskLevel: "medium", reason: "Scoped update", isDdl: false }],
    });
    let reject!: (err: Error) => void;
    const execute = vi.spyOn(platform, "executeWriteSql").mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    const cancel = vi.spyOn(platform, "cancelQuery");
    const sourceId = activeProfile.id;
    const { store } = renderWorkbench({ activeProfile, ddlTarget: {
      databaseType: "postgreSql", sourceId, host: activeProfile.host, port: activeProfile.port,
      database: activeProfile.database, username: activeProfile.username, profileUpdatedAt: activeProfile.updatedAt,
    } });
    act(() => {
      store.getState().openSqlTab(sourceId, { title: "Other" });
      store.getState().openSqlTab(sourceId, { title: "Updating", sql });
    });
    fireEvent.click(await screen.findByRole("button", { name: /^Review Write/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm & Execute" }));
    await waitFor(() => expect(execute).toHaveBeenCalledOnce());
    const checkBlocked = () => {
      const modal = within(screen.getByRole("dialog", { name: "Database change in progress" }));
      expect(modal.getByText(/Updating.*finish/)).toBeVisible();
      expect(modal.queryByRole("button", { name: "Close Anyway" })).toBeNull();
      fireEvent.click(modal.getByRole("button", { name: "Keep Open" }));
    };
    act(() => { window.dispatchEvent(new Event("nodalstudio:database-close-tab")); });
    checkBlocked();
    fireEvent.click(screen.getByRole("tab", { name: "Other" }));
    fireEvent.click(screen.getByRole("button", { name: "Close Updating" }));
    checkBlocked();
    for (const name of ["Close Others", "Close to the Right"]) {
      fireEvent.contextMenu(screen.getByRole("tab", { name: "Other" }).parentElement!);
      fireEvent.click(screen.getByRole("menuitem", { name }));
      checkBlocked();
    }
    expect(store.getState().stacksBySource[sourceId].tabs).toHaveLength(2);
    expect(cancel).not.toHaveBeenCalled();
    const { queryId } = execute.mock.calls[0][0];
    vi.spyOn(platform, "listWriteAuditLog").mockResolvedValue([
      { sourceId, id: "entry", summary: "Write SQL on Commerce (1 statement) · " + queryId,
        executedAt: "2026-12-31T10:10:00Z", operationKind: "writeSql", riskLevel: "medium",
        durationMs: 1, status: "failed", errorMessage: "Outcome unknown" },
    ]);
    await act(() => { reject(new Error("Outcome unknown")); return Promise.resolve(); });
    fireEvent.click(screen.getByRole("tab", { name: "Updating" }));
    fireEvent.click(await screen.findByText("Recent writes"));
    const dialog = within(screen.getByRole("dialog", { name: "Recent writes" }));
    expect(await dialog.findByText("Outcome unknown")).toBeVisible();
    expect(dialog.getByText(queryId)).toBeVisible();
    expect(execute).toHaveBeenCalledOnce();
  });

  it("prompts for confirmation before closing a dirty SQL tab", async () => {
    const { store } = renderWorkbench();
    act(() => {
      store.getState().openSqlTab(snapshotWithView.sourceId, { title: "Draft report", sql: "SELECT 1;" });
    });

    const tablist = screen.getByRole("tablist", { name: "Open database tabs" });
    const tab = within(tablist).getByRole("tab", { name: "Draft report" });
    expect(tab.parentElement).toHaveAttribute("data-dirty", "true");
    expect(within(tab.parentElement!).getByLabelText("Unsaved changes")).toBeVisible();

    // Clicking close opens dirty confirmation modal instead of closing immediately.
    fireEvent.click(within(tab.parentElement!).getByRole("button", { name: "Close Draft report" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Close tab with unsaved changes?" }));
    expect(dialog.getByText(/Draft report/)).toBeVisible();

    // Keeping open leaves the tab intact.
    fireEvent.click(dialog.getByRole("button", { name: "Keep Open" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(tablist).getByRole("tab", { name: "Draft report" })).toBeVisible();

    // Closing via event and confirming removes the tab.
    act(() => { window.dispatchEvent(new Event("nodalstudio:database-close-tab")); });
    const confirmDialog = within(await screen.findByRole("dialog", { name: "Close tab with unsaved changes?" }));
    fireEvent.click(confirmDialog.getByRole("button", { name: "Close Anyway" }));
    expect(within(tablist).queryByRole("tab", { name: "Draft report" })).not.toBeInTheDocument();
  });

  it.each(["history", "local"])("pauses existing SQL tabs in %s, discards late reads and preserves drafts", async (reason) => {
    const platform = getPlatform();
    let finish!: (value: QueryExecutionResult) => void;
    const run = vi.spyOn(platform, "executeReadonlyQuery").mockImplementationOnce(() => new Promise(resolve => {
      finish = resolve;
    })).mockResolvedValue(networkPage("after-return"));
    const cancel = vi.spyOn(platform, "cancelQuery").mockResolvedValue(true);
    const { store, rerenderWith } = renderWorkbench();
    act(() => { store.getState().openSqlTab(snapshotWithView.sourceId, { title: "My draft", sql: "SELECT 1;" }); });
    const textbox = await screen.findByRole("textbox", { name: "SQL editor" });
    const execute = () => screen.getByRole("button", { name: /^Run Query/ });
    fireEvent.click(execute());
    expect(run).toHaveBeenCalledOnce();
    rerenderWith({ historyPreview: reason === "history", querySupported: reason === "history", snapshot: { ...snapshotWithView, id: "older" } });
    expect(execute()).toBeDisabled();
    expect(cancel).toHaveBeenCalledOnce();
    fireEvent.keyDown(textbox, { key: "Enter", ctrlKey: true });
    await act(async () => { finish(networkPage("outdated-row")); await Promise.resolve(); });
    expect(screen.queryByText("outdated-row")).toBeNull();
    rerenderWith({});
    expect(textbox).toHaveTextContent("SELECT 1;");
    expect(run).toHaveBeenCalledOnce();
    fireEvent.click(execute());
    expect(await screen.findByText("after-return")).toBeVisible();
  });

  it("keeps SQL editing state and a running query through tab and mode switches", async () => {
    const platform = getPlatform();
    let finish!: (value: QueryExecutionResult) => void;
    const run = vi.spyOn(platform, "executeReadonlyQuery").mockImplementation(({ queryId }) => new Promise(resolve => {
      finish = (result) => resolve({ ...result, queryId });
    }));
    const cancel = vi.spyOn(platform, "cancelQuery").mockResolvedValue(true);
    const { store, rerenderWith } = renderWorkbench();
    act(() => { store.getState().openSqlTab(snapshotWithView.sourceId, { title: "First Query", sql: "SELECT 1;" }); });
    const textbox = await screen.findByRole("textbox", { name: "SQL editor" });
    const editor = EditorView.findFromDOM(textbox.closest<HTMLElement>(".cm-editor")!)!;
    act(() => editor.dispatch({ changes: { from: 7, to: 8, insert: "2" }, selection: { anchor: 6 }, userEvent: "input.type" }));
    const historyDepth = undoDepth(editor.state);
    expect(historyDepth).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /^Run Query/ }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("tab", { name: "First Query" })).toHaveAccessibleDescription("Query running");

    act(() => { store.getState().openSqlTab(snapshotWithView.sourceId, { title: "Second Query", sql: "SELECT 3;" }); });
    expect(textbox).not.toBeVisible();
    rerenderWith({ visible: false });
    expect(cancel).not.toHaveBeenCalled();
    await act(() => {
      finish({ queryId: "query", columns: [{ name: "value", databaseType: "int8" }], rows: [[{ kind: "number", value: 2 }]], rowCount: 1, durationMs: 1, truncated: false, notices: [] });
      return Promise.resolve();
    });
    expect(textbox.closest(".db-sql-tab-panel")?.querySelector(".query-result-table")).toBeNull();

    rerenderWith({ visible: true });
    expect(screen.getByRole("tab", { name: "First Query" })).toHaveAccessibleDescription("Execution completed");
    fireEvent.click(screen.getByRole("tab", { name: "First Query" }));
    expect(screen.getByRole("textbox", { name: "SQL editor" })).toBe(textbox);
    expect(editor.state.doc.toString()).toBe("SELECT 2;");
    expect(editor.state.selection.main.head).toBe(6);
    expect(undoDepth(editor.state)).toBe(historyDepth);
    expect(await screen.findByRole("cell", { name: "2" })).toBeVisible();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("retains the active table preview and completes its read while Database is hidden", async () => {
    const platform = getPlatform();
    let complete!: () => void;
    const execute = vi.spyOn(platform, "executeReadonlyQuery").mockImplementation(({ queryId }) => new Promise((resolve) => {
      complete = () => resolve({ queryId, columns: [{ name: "id", databaseType: "int8" }], rows: [[{ kind: "number", value: 42 }]],
        rowCount: 1, durationMs: 1, truncated: false, notices: [] });
    }));
    const cancel = vi.spyOn(platform, "cancelQuery").mockResolvedValue(true);
    const { store, rerenderWith } = renderWorkbench();
    act(() => { store.getState().openTableTab(snapshotWithView.sourceId, "public", "orders"); });
    await waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const preview = screen.getByRole("region", { name: "Table data" });
    const tabs = screen.getByRole("tablist", { name: "Open database tabs" });
    rerenderWith({ visible: false });
    expect(preview).toBeInTheDocument();
    expect(preview).not.toBeVisible();
    await act(() => {
      complete();
      return Promise.resolve();
    });
    rerenderWith({ visible: true });
    expect(screen.getByRole("tablist", { name: "Open database tabs" })).toBe(tabs);
    expect(screen.getByRole("region", { name: "Table data" })).toBe(preview);
    expect(await within(preview).findByRole("cell", { name: "42" })).toBeVisible();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("isolates open tabs per connection source when switching snapshots", () => {
    const store = createDatabaseWorkbenchStore();
    const sourceA = snapshotWithView;
    const sourceB: DatabaseSnapshot = {
      ...snapshotWithView,
      id: "snap-b",
      sourceId: "source-b",
      database: { ...snapshotWithView.database, name: "staging_db" },
    };

    const { rerenderWith } = renderWorkbench({ store, snapshot: sourceA });
    act(() => {
      store.getState().openSqlTab(sourceA.sourceId, { title: "Prod SQL" });
    });
    expect(screen.getByRole("tab", { name: "Prod SQL" })).toBeVisible();

    rerenderWith({ snapshot: sourceB });
    expect(screen.queryByRole("tab", { name: "Prod SQL" })).not.toBeInTheDocument();
    act(() => {
      store.getState().openSqlTab(sourceB.sourceId, { title: "Staging SQL" });
    });
    expect(screen.getByRole("tab", { name: "Staging SQL" })).toBeVisible();

    // Switching back to Source A restores its isolated tab stack.
    rerenderWith({ snapshot: sourceA });
    expect(screen.getByRole("tab", { name: "Prod SQL" })).toBeVisible();
    expect(screen.queryByRole("tab", { name: "Staging SQL" })).not.toBeInTheDocument();
  });

  it.each(["source", "history", "comparison", "tab"])("retains in-memory edits and their originals across a %s switch", async (change) => {
    const platform = getPlatform();
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValueOnce(networkPage()).mockResolvedValue(networkPage("changed"));
    const preview = vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ["UPDATE customers"], insertCount: 0, updateCount: 1, deleteCount: 0,
    });
    const { store, rerenderWith } = renderWorkbench({ activeProfile });
    const source = activeProfile.id;
    act(() => { store.getState().openTableTab(source, "public", "customers"); });
    fireEvent.doubleClick(await screen.findByRole("cell", { name: "original" }));
    fireEvent.change(screen.getByRole("textbox", { name: "name" }), { target: { value: "in-memory-only" } });
    const dirtyTab = () => screen.getByRole("tab", { name: "customers" }).parentElement;
    expect(dirtyTab()).toHaveAttribute("data-dirty", "true");
    if (change === "tab") {
      act(() => { store.getState().openTableTab(source, "public", "orders"); });
      fireEvent.click(screen.getByRole("tab", { name: "customers" }));
    } else {
      if (change === "source") {
        rerenderWith({ snapshot: { ...reportSnapshot, sourceId: "B", id: "b" }, activeProfile: { ...activeProfile, id: "B" } });
        act(() => { store.getState().openTableTab("B", "public", "customers"); });
        expect(await screen.findByRole("cell", { name: "changed" })).toBeVisible();
        expect(screen.queryByText("in-memory-only")).toBeNull();
      } else {
        rerenderWith({ visible: false, snapshot: { ...reportSnapshot, id: change }, historyPreview: true });
      }
      rerenderWith({});
    }
    expect(await screen.findByRole("cell", { name: "in-memory-only" })).toBeVisible();
    expect(dirtyTab()).toHaveAttribute("data-dirty", "true");
    expect(JSON.stringify(localStorage)).not.toContain("in-memory-only");
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    await screen.findByRole("dialog", { name: "Preview SQL & Save Table Changes" });
    expect(preview.mock.calls[0][0]).toMatchObject({
      host: "a.invalid", changes: [{ kind: "update", fields: [{ originalValue: { value: "original" }, value: { value: "in-memory-only" } }] }],
    });
  });

  it("keeps an insert bound to its original host and drops it when its tab is closed", async () => {
    const platform = getPlatform();
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(networkPage());
    const preview = vi.spyOn(platform, "previewNetworkTableChanges");
    const { store, rerenderWith } = renderWorkbench({ activeProfile });
    const source = activeProfile.id;
    act(() => { store.getState().openTableTab(source, "public", "customers"); });
    await screen.findByRole("cell", { name: "original" });
    fireEvent.click(screen.getByRole("button", { name: "+ Add Row" }));
    fireEvent.change(screen.getByRole("textbox", { name: "name" }), { target: { value: "only-on-a" } });
    rerenderWith({ activeProfile: { ...activeProfile, host: "b.invalid", updatedAt: "2026-12-02T00:00:00Z" } });
    await screen.findByRole("cell", { name: "original" });
    expect(screen.getByRole("alert")).toHaveTextContent("a.invalid:5432");
    expect(screen.getByRole("button", { name: "Preview SQL & Save" })).toBeDisabled();
    expect(screen.queryByText("only-on-a")).toBeNull();
    expect(preview).not.toHaveBeenCalled();
    rerenderWith({ activeProfile: { ...activeProfile, host: "b.invalid" }, historyPreview: true });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("region", { name: "Table data" })).toBeNull();
    rerenderWith({});
    expect(await screen.findByRole("cell", { name: "only-on-a" })).toBeVisible();
    const id = store.getState().stacksBySource[source].activeTabId!;
    act(() => { store.getState().closeTab(source, id); });
    act(() => { store.getState().reopenLastClosedTab(source); });
    await screen.findByRole("cell", { name: "original" });
    expect(screen.queryByText("only-on-a")).toBeNull();
    expect(screen.getByRole("button", { name: "Preview SQL & Save" })).toBeDisabled();
  });

  it("shows the same previously loaded full value in the grid and editor after undo and a history round trip", async () => {
    const platform = getPlatform();
    const customers = reportSnapshot.schemas[0].tables[0];
    const table = { ...customers, columns: [...customers.columns, { ...customers.columns[1], name: "details", ordinalPosition: 3 }] };
    const snapshot = { ...reportSnapshot, schemas: [{ ...reportSnapshot.schemas[0], tables: [table] }] };
    const original = networkPage();
    original.columns.push({ name: "details", databaseType: "text" });
    original.rows[0].push({ kind: "text", value: "partial", truncated: true });
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(original);
    vi.spyOn(platform, "fetchNetworkTableRow").mockResolvedValue({
      columns: [original.columns[2]], cells: [{ kind: "text", value: "partial-completed", truncated: false }],
    });
    const { store, rerenderWith } = renderWorkbench({ snapshot, activeProfile });
    act(() => { store.getState().openTableTab(snapshot.sourceId, "public", "customers"); });
    fireEvent.doubleClick(await screen.findByRole("cell", { name: "original" }));
    fireEvent.change(screen.getByRole("textbox", { name: "name" }), { target: { value: "draft-name" } });
    fireEvent.click(screen.getByRole("button", { name: "Load full value" }));
    expect(await screen.findByRole("cell", { name: "partial-completed" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    rerenderWith({ historyPreview: true });
    rerenderWith({});
    await screen.findByRole("cell", { name: "original" });
    fireEvent.click(screen.getByRole("button", { name: "Undo Discard" }));
    fireEvent.doubleClick(await screen.findByRole("cell", { name: "partial-completed" }));
    expect(screen.getByRole("textbox", { name: "details" })).toHaveValue("partial-completed");
    expect(screen.getByRole("textbox", { name: "name" })).toHaveValue("draft-name");
  });

  it.each(["source", "history", "file"])("preserves SQLite revision and staged data across a %s switch without saving it to disk", async (change) => {
    const platform = getPlatform();
    const snapshot = sqliteSnapshot;
    vi.spyOn(platform, "loadSqliteTable").mockResolvedValueOnce(sqlitePage("v1")).mockResolvedValue(sqlitePage("v2"));
    const save = vi.spyOn(platform, "saveSqliteTable").mockResolvedValue(undefined);
    const { store, rerenderWith } = renderWorkbench({ snapshot, liveSqlite: true, sqliteBinding: "/a.db" });
    act(() => { store.getState().openTableTab(snapshot.sourceId, "main", "customers"); });
    await screen.findByText("v1");
    fireEvent.click(screen.getByRole("button", { name: "Edit data" }));
    fireEvent.change(screen.getByRole("textbox", { name: "name" }), { target: { value: "sqlite-draft" } });
    if (change === "source") rerenderWith({ snapshot: { ...snapshot, sourceId: "B" }, sqliteBinding: "/b.db" });
    if (change === "history") rerenderWith({ visible: false, liveSqlite: false, historyPreview: true });
    if (change === "file") {
      rerenderWith({ sqliteBinding: "/b.db" });
      expect(await screen.findByText("v2")).toBeVisible();
      expect(screen.getByRole("alert")).toHaveTextContent("/a.db");
      expect(screen.queryByText("sqlite-draft")).toBeNull();
      expect(screen.getByRole("button", { name: "Edit data" })).toBeDisabled();
    }
    rerenderWith({});
    expect(await screen.findByText("sqlite-draft")).toBeVisible();
    expect(screen.getByText("Pending changes: 1")).toBeVisible();
    expect(JSON.stringify(localStorage)).not.toContain("sqlite-draft");
    expect(save).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0][0]).toMatchObject({
      version: "schema-v1", changes: [{ kind: "update", identity: { revision: "v1" }, fields: [{ value: { value: "sqlite-draft" } }] }],
    });
  });

  it.each([
    ["outcomeUnknown", "Commit outcome unknown.", "Outcome unknown"],
    ["partialWritePossible", "Operation failed; rollback incomplete or unconfirmed (partial write possible).", "Partial write possible"],
  ])("links a %s table save to its own audit record without unlocking the draft", async (kind, errorMessage, label) => {
    const platform = getPlatform();
    const operationId = "f380aa55-a308-4514-822c-dbed77753687";
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(networkPage());
    vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ["UPDATE customers"], insertCount: 0, updateCount: 1, deleteCount: 0,
    });
    const save = vi.spyOn(platform, "saveNetworkTableChanges").mockRejectedValue({ kind, message: "Unconfirmed", operationId });
    const entry = {
      sourceId: activeProfile.id, id: operationId, summary: "Table public.customers: +0 / ~1 / -0",
      executedAt: "2026-12-31T10:10:00Z", operationKind: "networkTableSave", riskLevel: "medium",
      durationMs: 1, status: "failed", errorMessage,
    } as const;
    const list = vi.spyOn(platform, "listWriteAuditLog").mockResolvedValue([{ ...entry, id: "other-entry" }, entry]);
    const { store, rerenderWith } = renderWorkbench({ activeProfile });
    act(() => { store.getState().openTableTab(activeProfile.id, "public", "customers"); });
    fireEvent.doubleClick(await screen.findByRole("cell", { name: "original" }));
    fireEvent.change(screen.getByRole("textbox", { name: "name" }), { target: { value: "network-draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Save" }));
    await screen.findByRole("button", { name: "Refresh to verify" });
    rerenderWith({ historyPreview: true });
    rerenderWith({});
    expect(list).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText("Recent writes"));
    const dialog = within(screen.getByRole("dialog", { name: "Recent writes" }));
    expect(await dialog.findByText(label)).toBeVisible();
    expect(dialog.getByText(operationId)).toBeVisible();
    expect(dialog.getAllByRole("listitem")).toHaveLength(1);
    expect(list).toHaveBeenCalledWith(activeProfile.id, 500);
    fireEvent.click(dialog.getByRole("button", { name: "Close recent writes" }));
    expect(screen.getByRole("button", { name: /return to draft/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh to verify" }));
    const resume = screen.getByRole("button", { name: /return to draft/ });
    await waitFor(() => expect(resume).toBeEnabled());
    fireEvent.click(resume);
    expect(screen.getByRole("cell", { name: "network-draft" })).toBeVisible();
    expect(save).toHaveBeenCalledOnce();
  });

  it("protects an unmounted network editor from the close shortcut and restores the rejected draft", async () => {
    const platform = getPlatform();
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(networkPage());
    vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ["UPDATE customers"], insertCount: 0, updateCount: 1, deleteCount: 0,
    });
    let fail!: (error: Error) => void;
    const save = vi.spyOn(platform, "saveNetworkTableChanges").mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    const { store, rerenderWith } = renderWorkbench({ activeProfile });
    act(() => { store.getState().openTableTab(activeProfile.id, "public", "customers"); });
    fireEvent.doubleClick(await screen.findByRole("cell", { name: "original" }));
    fireEvent.change(screen.getByRole("textbox", { name: "name" }), { target: { value: "network-draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Save" }));
    expect(save).toHaveBeenCalledOnce();

    rerenderWith({ historyPreview: true });
    act(() => { window.dispatchEvent(new Event("nodalstudio:database-close-tab")); });
    acknowledgeSavingTab();
    expect(screen.getByRole("tab", { name: "customers" })).toBeVisible();
    await act(() => { fail(new Error("Concurrent change")); return Promise.resolve(); });
    rerenderWith({});
    expect(await screen.findByRole("cell", { name: "network-draft" })).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("Concurrent change");
    fireEvent.click(screen.getByRole("button", { name: "Close customers" }));
    fireEvent.click(screen.getByRole("button", { name: "Close Anyway" }));
    expect(screen.queryByRole("tab", { name: "customers" })).toBeNull();
  });

  it.each(["Close customers", "Close Others", "Close to the Right"])("blocks %s while SQLite is saving, including a stale confirmation", async (command) => {
    const platform = getPlatform();
    vi.spyOn(platform, "loadSqliteTable").mockResolvedValue(sqlitePage("v1"));
    let finish!: () => void;
    const save = vi.spyOn(platform, "saveSqliteTable").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { store } = renderWorkbench({ snapshot: sqliteSnapshot, liveSqlite: true, sqliteBinding: "/a.db" });
    const source = sqliteSnapshot.sourceId;
    act(() => {
      store.getState().openTableTab(source, "main", "orders", { pin: true });
      store.getState().openAiCanvasTab(source);
      store.getState().openTableTab(source, "main", "customers");
    });
    await screen.findByText("v1");
    fireEvent.click(screen.getByRole("button", { name: "Edit data" }));
    fireEvent.change(screen.getByRole("textbox", { name: "name" }), { target: { value: "saving" } });
    function requestClose() {
      if (command === "Close customers") {
        fireEvent.click(screen.getByRole("button", { name: command }));
      } else {
        fireEvent.contextMenu(screen.getByRole("tab", { name: "orders" }).parentElement!);
        fireEvent.click(screen.getByRole("menuitem", { name: command }));
      }
    }
    // The same tab may enter saving after the initial dirty prompt was shown.
    const saveButton = screen.getByRole("button", { name: "Save changes" });
    requestClose();
    const confirm = screen.getByRole("button", { name: "Close Anyway" });
    fireEvent.click(saveButton);
    expect(save).toHaveBeenCalledOnce();
    fireEvent.click(confirm);
    acknowledgeSavingTab();
    requestClose();
    acknowledgeSavingTab();
    expect(store.getState().stacksBySource[source].tabs).toHaveLength(3);
    expect(store.getState().stacksBySource[source].recentlyClosed).toHaveLength(0);

    await act(() => { finish(); return Promise.resolve(); });
    expect(await screen.findByText("Saved 1 row changes.")).toBeVisible();
    await waitFor(() => expect(screen.getByRole("tab", { name: "customers" }).parentElement).not.toHaveAttribute("data-dirty"));
    requestClose();
    expect(screen.queryByRole("tab", { name: "customers" })).toBeNull();
    expect(store.getState().stacksBySource[source].tabs).toHaveLength(command === "Close customers" ? 2 : 1);
  });

  it("degrades cleanly to read-only object inspection in Web Viewer without SQL or write controls", () => {
    const platform = getPlatform();
    const execute = vi.spyOn(platform, "executeReadonlyQuery");
    const { store } = renderWorkbench({ runtimeKind: "web", querySupported: false });

    expect(screen.queryByRole("button", { name: "New SQL" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "AI Canvas" })).not.toBeInTheDocument();

    act(() => {
      store.getState().openObjectTab(snapshotWithView.sourceId, { kind: "view", schema: "public", name: "recent_orders" });
    });
    const viewDesigner = screen.getByRole("region", { name: "View designer" });
    expect(viewDesigner).toHaveTextContent("recent_orders");
    expect(within(viewDesigner).getByText(/Web Viewer is read-only/i)).toBeVisible();
    expect(within(viewDesigner).queryByRole("button", { name: "Save View" })).not.toBeInTheDocument();
    expect(within(viewDesigner).queryByRole("button", { name: "Drop View" })).not.toBeInTheDocument();
    expect(execute).not.toHaveBeenCalled();

    act(() => {
      store.getState().openTableTab(snapshotWithView.sourceId, "public", "orders");
    });
    expect(screen.getByText("Table data browsing and SQL execution require the Desktop app.")).toBeVisible();
    expect(execute).not.toHaveBeenCalled();
  });

  it("opens a new pinned SQL tab when choosing a confirmed ontology definition inside AI Canvas", async () => {
    const platform = getPlatform();
    const tableKey = snapshotWithView.schemas[0].tables[0].key;
    const definition: ConfirmedDefinition = {
      id: "paid-orders",
      revision: 3,
      confirmedSnapshotId: snapshotWithView.id,
      definition: {
        name: "Paid orders",
        timeZone: "UTC",
        order: { name: "Order", table: tableKey, idColumn: "id" },
        payment: {
          name: "Payment",
          table: tableKey,
          orderIdColumn: "id",
          statusColumn: "status",
          successValue: "paid",
          paidAtColumn: "paid_at",
        },
      },
      impacts: [],
    };
    const draftedSql = "SELECT id FROM public.orders WHERE status = 'paid';";
    vi.spyOn(platform, "draftOntologyLastMonth").mockResolvedValue({
      sourceId: snapshotWithView.sourceId,
      snapshotId: snapshotWithView.id,
      definitionName: definition.definition.name,
      revision: definition.revision,
      timeZone: "UTC",
      startsAt: "2026-10-01T00:00:00Z",
      endsBefore: "2026-11-01T00:00:00Z",
      sql: draftedSql,
    });

    const { store } = renderWorkbench({
      ontology: {
        entries: [definition],
        loading: false,
        reload: vi.fn(),
        review: vi.fn(),
      },
    });
    act(() => {
      store.getState().openAiCanvasTab(snapshotWithView.sourceId, { title: "AI Canvas" });
    });

    fireEvent.click(await screen.findByRole("button", { name: "Use a business definition" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Use a business definition" }));
    fireEvent.click(dialog.getByRole("button", { name: "Preview SQL" }));
    fireEvent.click(await dialog.findByRole("button", { name: "Open in SQL Editor" }));

    const tablist = screen.getByRole("tablist", { name: "Open database tabs" });
    const sqlTabButton = await within(tablist).findByRole("tab", { name: "Paid orders" });
    expect(sqlTabButton).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("textbox", { name: "SQL editor" })).toHaveTextContent(draftedSql);

    const stack = store.getState().stacksBySource[snapshotWithView.sourceId];
    const activeTab = stack.tabs.find((tab) => tab.id === stack.activeTabId);
    expect(activeTab).toMatchObject({
      kind: "sql",
      title: "Paid orders",
      preview: false,
      origin: { kind: "ontology", target: { id: "paid-orders", revision: 3 }, sql: draftedSql },
    });
    // Ensure the hidden :ai-canvas session was NOT mutated.
    expect(loadQuerySession(`${queryWorkspaceKey(snapshotWithView.sourceId)}:ai-canvas`).draft).toBe("");
  });

  it("renders MySqlEventDesigner for MySQL events and new-event tabs, and protects dirty edits on close", async () => {
    const platform = getPlatform();
    vi.spyOn(platform, "getMySqlEventSchedulerStatus").mockResolvedValue({ status: "ON" });
    const mysqlSnapshot: DatabaseSnapshot = {
      id: "snap-mysql",
      sourceId: "src-mysql",
      capturedAt: "2026-12-03T00:00:00Z",
      fingerprint: "fp-mysql",
      database: { name: "app", databaseType: "mySql", version: "8.0.36" },
      schemas: [
        {
          name: "app",
          tables: [],
          views: [],
          enums: [],
          programs: [
            {
              key: { kind: "event", schema: "app", name: "nightly_sync" },
              definition: "CALL sync_all();",
              arguments: "",
              language: "SQL",
              resultType: null,
              owner: "ops@%",
              table: null,
              enabled: "ENABLED",
              eventMeta: {
                definer: "ops@%",
                status: "ENABLED",
                onCompletion: "PRESERVE",
                scheduleType: "RECURRING",
                intervalValue: "1",
                intervalField: "DAY",
                timeZone: "UTC",
                comment: "",
                body: "CALL sync_all();",
              },
            },
          ],
          dependencies: [],
        },
      ],
    };

    const { store } = renderWorkbench({
      snapshot: mysqlSnapshot,
      ddlTarget: {
        databaseType: "mySql",
        sourceId: "src-mysql",
        host: "127.0.0.1",
        port: 3306,
        database: "app",
        username: "root",
        profileUpdatedAt: "2026-12-03T00:00:00Z",
      },
    });

    act(() => {
      store.getState().openNewMySqlEventTab("src-mysql", "app", { title: "New Event" });
    });

    expect(screen.getByRole("region", { name: "MySQL Event designer" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("Event name"), { target: { value: "fresh_event" } });

    // Closing the dirty new-event tab must trigger the dirty close confirmation dialog.
    const tablist = screen.getByRole("tablist", { name: "Open database tabs" });
    fireEvent.click(within(tablist).getByRole("button", { name: "Close New Event" }));
    expect(screen.getByText("Close tab with unsaved changes?")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close Anyway" }));
    expect(screen.queryByRole("region", { name: "MySQL Event designer" })).not.toBeInTheDocument();

    // Open existing MySQL event in designer
    act(() => {
      store.getState().openObjectTab("src-mysql", { kind: "event", schema: "app", name: "nightly_sync" });
    });
    expect(await screen.findByText(/event_scheduler: ON/i)).toBeVisible();
    expect(screen.getByRole("heading", { name: "nightly_sync" })).toBeVisible();
  });

  it("shows one write review action for the active SQL tab and updates it when the lock changes", async () => {
    const ddlTarget = {
      databaseType: "postgreSql" as const,
      sourceId: snapshotWithView.sourceId,
      host: "127.0.0.1",
      port: 5432,
      database: snapshotWithView.database.name,
      username: "postgres",
      profileUpdatedAt: "2026-12-03T00:00:00Z",
    };
    const { store, rerenderWith } = renderWorkbench({ ddlTarget });
    act(() => {
      store.getState().openSqlTab(snapshotWithView.sourceId, {
        title: "Migration SQL",
        sql: "CREATE TABLE migration_example (id INT);",
      });
    });

    expect(await screen.findByRole("button", { name: /^Review Write/ })).toBeEnabled();
    expect(screen.queryByRole("group", { name: "SQL execution mode" })).not.toBeInTheDocument();

    rerenderWith({ ddlTarget, globalReadOnlyStatus: { enabled: true, enforcedByPolicy: false } });
    expect(screen.getByRole("button", { name: "Write blocked" })).toBeDisabled();
    expect(screen.queryByText("Connection read-only")).not.toBeInTheDocument();

    rerenderWith({ ddlTarget, connectionReadOnlyLock: true });
    expect(screen.getByRole("button", { name: "Write blocked" })).toBeDisabled();
    expect(screen.getByText("Connection read-only")).toBeVisible();

    rerenderWith({ ddlTarget });
    act(() => { store.getState().openSqlTab(snapshotWithView.sourceId, { title: "Read SQL", sql: "SELECT 1;" }); });
    expect(await screen.findByRole("button", { name: /^Run Query/ })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /^Review Write/ })).not.toBeInTheDocument();
  });

  it("retains dirty MySQL Event designer drafts across tab switches and preserves positive feedback across create -> edit", async () => {
    const platform = getPlatform();
    vi.spyOn(platform, "getMySqlEventSchedulerStatus").mockResolvedValue({ status: "ON" });
    const mysqlSnapshot: DatabaseSnapshot = {
      id: "snap-mysql-retain-1",
      sourceId: "src-mysql-retain",
      capturedAt: "2026-12-03T00:00:00Z",
      fingerprint: "fp-mysql-retain-1",
      database: { name: "app", databaseType: "mySql", version: "8.0.36" },
      schemas: [
        {
          name: "app",
          tables: [],
          views: [],
          enums: [],
          programs: [],
          dependencies: [],
        },
      ],
    };
    const createdEventSnapshot: DatabaseSnapshot = {
      ...mysqlSnapshot,
      id: "snap-mysql-retain-2",
      schemas: [
        {
          ...mysqlSnapshot.schemas[0],
          programs: [
            {
              key: { kind: "event", schema: "app", name: "hourly_rollup" },
              definition: "BEGIN\n  \nEND",
              arguments: "",
              language: "SQL",
              resultType: null,
              owner: "root@%",
              table: null,
              enabled: "ENABLED",
              eventMeta: {
                definer: "root@%",
                status: "ENABLED",
                onCompletion: "NOT PRESERVE",
                scheduleType: "RECURRING",
                intervalValue: "1",
                intervalField: "DAY",
                timeZone: "SYSTEM",
                comment: "",
                body: "BEGIN\n  \nEND",
              },
            },
          ],
        },
      ],
    };
    vi.spyOn(platform, "executeMySqlEventDdl").mockResolvedValue({
      kind: "refreshed",
      capture: { snapshot: createdEventSnapshot, stored: true, changeSet: null },
    });

    const ddlTarget = {
      databaseType: "mySql" as const,
      sourceId: "src-mysql-retain",
      host: "127.0.0.1",
      port: 3306,
      database: "app",
      username: "root",
      profileUpdatedAt: "2026-12-03T00:00:00Z",
    };

    let currentSnapshot = mysqlSnapshot;
    const { store, rerenderWith } = renderWorkbench({
      snapshot: currentSnapshot,
      ddlTarget,
      onSchemaDdlCommitted: (_target, capture) => {
        if (capture) {
          currentSnapshot = capture.snapshot;
        }
      },
    });

    act(() => {
      store.getState().openNewMySqlEventTab("src-mysql-retain", "app");
    });

    fireEvent.change(screen.getByLabelText("Event name"), { target: { value: "hourly_rollup" } });

    // Switch to a SQL tab and back: dirty event draft must be preserved!
    act(() => {
      store.getState().openSqlTab("src-mysql-retain", { title: "Scratch SQL" });
    });
    const tablist = screen.getByRole("tablist", { name: "Open database tabs" });
    fireEvent.click(within(tablist).getByRole("tab", { name: "New Event" }));
    expect(screen.getByLabelText("Event name")).toHaveValue("hourly_rollup");

    // Submit Create Event -> transitions create -> edit without wiping the creation banner!
    fireEvent.click(screen.getByRole("button", { name: "Create Event" }));
    const confirmRegion = screen.getByRole("region", { name: "Create MySQL Event" });
    fireEvent.click(within(confirmRegion).getByRole("button", { name: "Confirm & Execute" }));

    await screen.findByText(/Event “hourly_rollup” created and snapshot refreshed\./i);
    rerenderWith({ snapshot: currentSnapshot, ddlTarget });
    expect(screen.getByText(/Event “hourly_rollup” created and snapshot refreshed\./i)).toBeVisible();
    expect(screen.getByRole("heading", { name: "hourly_rollup" })).toBeVisible();
  });

  it("supports DatabaseTabBar keyboard navigation, Shift+F10 context menu Escape focus restore, and close focus restoration", async () => {
    const { store } = renderWorkbench();
    act(() => {
      store.getState().openSqlTab(snapshotWithView.sourceId, { title: "Tab A" });
      store.getState().openSqlTab(snapshotWithView.sourceId, { title: "Tab B" });
    });

    const tablist = screen.getByRole("tablist", { name: "Open database tabs" });
    const tabA = within(tablist).getByRole("tab", { name: "Tab A" });
    const tabB = within(tablist).getByRole("tab", { name: "Tab B" });

    // Wire aria-controls <-> tabpanel aria-labelledby
    const panel = screen.getByRole("tabpanel", { name: "Tab B" });
    expect(tabB).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveAttribute("aria-labelledby", tabB.id);

    // Inactive tab close button has tabIndex=-1; active tab close button has tabIndex=0
    expect(within(tabA.parentElement!).getByRole("button", { name: "Close Tab A" })).toHaveAttribute("tabindex", "-1");
    expect(within(tabB.parentElement!).getByRole("button", { name: "Close Tab B" })).toHaveAttribute("tabindex", "0");

    // Modifier-key ArrowLeft is ignored
    tabB.focus();
    fireEvent.keyDown(tablist, { key: "ArrowLeft", metaKey: true });
    expect(tabB).toHaveAttribute("aria-selected", "true");

    // Plain ArrowLeft switches to Tab A and focuses it
    fireEvent.keyDown(tablist, { key: "ArrowLeft" });
    expect(tabA).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(tabA);

    // Shift+F10 opens context menu; Escape closes it and restores focus to the <button role="tab">
    fireEvent.keyDown(tabA, { key: "F10", shiftKey: true });
    const menuItem = await screen.findByRole("menuitem", { name: "Close" });
    expect(menuItem).toBeVisible();
    fireEvent.keyDown(menuItem, { key: "Escape" });
    expect(document.activeElement).toBe(tabA);

    // Closing Tab A via its close button restores focus to remaining Tab B
    const closeTabA = within(tabA.parentElement!).getByRole("button", { name: "Close Tab A" });
    closeTabA.focus();
    fireEvent.click(closeTabA);
    expect(document.activeElement).toBe(tabB);

    // Closing last remaining Tab B restores focus to New SQL button in the tab bar
    const closeTabB = within(tabB.parentElement!).getByRole("button", { name: "Close Tab B" });
    closeTabB.focus();
    fireEvent.click(closeTabB);
    expect(document.activeElement).toBe(
      within(tablist.closest<HTMLElement>(".db-workbench-tabbar")!).getByRole("button", { name: "New SQL" }),
    );
  });

  it("provides a Code-style tab count overview popover with search filtering, activation, and Escape focus restore", () => {
    const { store } = renderWorkbench();
    act(() => {
      store.getState().openSqlTab(snapshotWithView.sourceId, { title: "Orders Query" });
      store.getState().openSqlTab(snapshotWithView.sourceId, { title: "Invoices Report" });
      store.getState().openTableTab(snapshotWithView.sourceId, "public", "users");
    });

    const trigger = screen.getByRole("button", { name: "3 open tabs" });
    expect(trigger).toHaveTextContent("3");
    fireEvent.click(trigger);

    const popover = screen.getByRole("dialog", { name: "Open database tabs" });
    const search = within(popover).getByPlaceholderText("Filter open tabs…");
    fireEvent.change(search, { target: { value: "Orders" } });

    expect(within(popover).getByRole("button", { name: /^Orders Query/i })).toBeVisible();
    expect(within(popover).queryByRole("button", { name: /^Invoices Report/i })).not.toBeInTheDocument();

    fireEvent.click(within(popover).getByRole("button", { name: /^Orders Query/i }));
    expect(screen.queryByRole("dialog", { name: "Open database tabs" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Orders Query" })).toHaveAttribute("aria-selected", "true");

    // Reopen and press Escape to close and restore focus to overview trigger
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Open database tabs" })).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Open database tabs" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  function openViewDraft(afterInput?: (store: DatabaseWorkbenchProps["store"]) => void) {
    const ddlTarget = {
      databaseType: "postgreSql" as const, sourceId: activeProfile.id, database: activeProfile.database,
      host: activeProfile.host, port: activeProfile.port, username: activeProfile.username, profileUpdatedAt: activeProfile.updatedAt,
    };
    const harness = renderWorkbench({ activeProfile, ddlTarget });
    const key = snapshotWithView.schemas[0].views[0].key;
    act(() => { harness.store.getState().openObjectTab(activeProfile.id, key, { showDefinition: true }); });
    const editor = () => EditorView.findFromDOM(screen.getByRole("textbox", { name: "View SELECT query" }))!;
    const initial = editor().state.doc.toString();
    const sql = "SELECT id, 'draft-only' AS note FROM public.orders";
    act(() => {
      editor().dispatch({ changes: { from: 0, to: initial.length, insert: sql }, selection: { anchor: 12 }, userEvent: "input.type" });
      afterInput?.(harness.store);
    });
    return { ...harness, ddlTarget, key, editor, initial, sql };
  }

  it("protects the first edit from preview replacement or close before React commits", () => {
    const source = activeProfile.id;
    const { store, editor, sql } = openViewDraft((workbench) => {
      window.dispatchEvent(new Event("nodalstudio:database-close-tab"));
      workbench.getState().openObjectTab(source, { kind: "view", schema: "public", name: "next" });
    });
    const [first, second] = store.getState().stacksBySource[source].tabs;
    expect(first).toMatchObject({ dirty: true, preview: false });
    expect(second.preview).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Keep Open" }));
    act(() => { store.getState().activateTab(source, first.id); });
    expect(editor().state.doc.toString()).toBe(sql);
  });

  it("invalidates a save or discard confirmation if the reviewed draft has changed", () => {
    const write = vi.spyOn(getPlatform(), "executeViewDdl");
    const { editor, sql, store } = openViewDraft();
    const view = editor();
    const append = () => act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: " " } }));
    fireEvent.click(screen.getByRole("button", { name: "Save View" }));
    expect(screen.getByRole("region", { name: "Update View" })).toBeVisible();
    append();
    expect(screen.queryByRole("region", { name: "Update View" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    append();
    expect(screen.queryByRole("dialog", { name: "Discard view changes?" })).toBeNull();
    act(() => { window.dispatchEvent(new Event("nodalstudio:database-close-tab")); });
    append();
    fireEvent.click(screen.getByRole("button", { name: "Close Anyway" }));
    expect(store.getState().stacksBySource[activeProfile.id].tabs).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Keep Open" }));
    expect(editor().state.doc.toString()).toBe(sql + "   ");
    expect(write).not.toHaveBeenCalled();
  });

  it("retains an in-flight save and its failure even after switching sources", async () => {
    let rejectSave!: (reason: Error) => void;
    vi.spyOn(getPlatform(), "executeViewDdl").mockReturnValue(new Promise((_, reject) => { rejectSave = reject; }));
    const { store, rerenderWith, editor, sql } = openViewDraft();
    fireEvent.click(screen.getByRole("button", { name: "Save View" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm & Execute" }));
    rerenderWith({ snapshot: { ...snapshotWithView, sourceId: "another" }, ddlTarget: undefined });
    await act(async () => { rejectSave(new Error("view save rejected")); await Promise.resolve(); });
    rerenderWith({});
    expect(store.getState().stacksBySource[activeProfile.id].tabs[0]).toMatchObject({ dirty: true });
    expect(editor().state.doc.toString()).toBe(sql);
    expect(screen.getByText("view save rejected")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save View" })).toBeEnabled();
  });

  it("uses a background save receipt only for its exact source, target and original snapshot", async () => {
    let resolveSave!: (receipt: SchemaDdlReceipt) => void;
    vi.spyOn(getPlatform(), "executeViewDdl").mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
    const { store, rerenderWith, editor, sql, initial, ddlTarget, key } = openViewDraft();
    fireEvent.click(screen.getByRole("button", { name: "Save View" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm & Execute" }));
    rerenderWith({ snapshot: { ...snapshotWithView, sourceId: "b" }, ddlTarget: { ...ddlTarget, sourceId: "b" } });
    act(() => { store.getState().openObjectTab("b", key, { showDefinition: true }); });
    const schema = snapshotWithView.schemas[0];
    const after = (definition: string) => ({ ...snapshotWithView, id: "updated",
      schemas: [{ ...schema, views: [{ ...schema.views[0], definition }] }] });
    await act(async () => {
      resolveSave({ kind: "refreshed", capture: { snapshot: after(sql), changeSet: null, stored: true } });
      await Promise.resolve();
    });
    expect(editor().state.doc.toString()).toBe(initial);
    rerenderWith({});
    expect(editor().state.doc.toString()).toBe(sql);
    expect(store.getState().stacksBySource[activeProfile.id].tabs[0]).toMatchObject({ dirty: false });
    expect(undoDepth(editor().state)).toBe(0);
    rerenderWith({ ddlTarget: { ...ddlTarget, host: "new.invalid" } });
    expect(editor().state.doc.toString()).toBe(initial);
    rerenderWith({ snapshot: after("SELECT 42 AS latest") });
    expect(editor().state.doc.toString()).toBe("SELECT 42 AS latest");
  });

  it("preserves the edit when the save receipt belongs to a different source", async () => {
    vi.spyOn(getPlatform(), "executeViewDdl").mockResolvedValue({
      kind: "refreshed", capture: { snapshot: { ...snapshotWithView, sourceId: "other" }, changeSet: null, stored: true },
    });
    const { store, editor, sql } = openViewDraft();
    fireEvent.click(screen.getByRole("button", { name: "Save View" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm & Execute" }));
    expect(await screen.findByText(/snapshot does not match the selected source/i)).toBeVisible();
    expect(editor().state.doc.toString()).toBe(sql);
    expect(undoDepth(editor().state)).toBe(1);
    expect(store.getState().stacksBySource[activeProfile.id].tabs[0]).toMatchObject({ dirty: true });
  });

  it("does not push a replacement snapshot into the user undo stack", () => {
    const { editor, rerenderWith } = openViewDraft();
    act(() => { undo(editor()); });
    const schema = snapshotWithView.schemas[0];
    const changed = { ...schema.views[0], definition: "SELECT 2 AS changed" };
    rerenderWith({ snapshot: { ...snapshotWithView, id: "changed", schemas: [{ ...schema, views: [changed] }] } });
    expect(editor().state.doc.toString()).toBe(changed.definition);
    expect(undoDepth(editor().state)).toBe(0);
    expect(redoDepth(editor().state)).toBe(0);
  });

  it("retains the view draft, SQL selection, history and dirty flag across published data, tabs and sources", async () => {
    const platform = getPlatform();
    const read = vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(networkPage("published"));
    const write = vi.spyOn(platform, "executeViewDdl");
    const { store, rerenderWith, editor, initial, sql, key, ddlTarget } = openViewDraft();
    const dirtyTab = () => screen.getByRole("tab", { name: "recent_orders" }).parentElement;
    expect(dirtyTab()).toHaveAttribute("data-dirty", "true");
    expect(screen.queryByRole("button", { name: "Drop View" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByRole("button", { name: "Drop View" })).toBeDisabled();
    fireEvent.click(screen.getByLabelText("Security barrier"));
    fireEvent.click(screen.getByRole("button", { name: "SQL Editor" }));
    fireEvent.click(screen.getByRole("button", { name: "View published data" }));
    expect(screen.getByText(/rows come from the published view/)).toBeVisible();
    expect(await screen.findByRole("cell", { name: "published" })).toBeVisible();
    expect(read.mock.calls[0][0].sql).toContain('"public"."recent_orders"');
    expect(read.mock.calls[0][0].sql).not.toContain("draft-only");
    expect(dirtyTab()).toHaveAttribute("data-dirty", "true");
    fireEvent.click(screen.getByRole("button", { name: "Return to draft" }));
    act(() => { store.getState().openNewViewTab(activeProfile.id, "public"); });
    fireEvent.click(screen.getByRole("tab", { name: "recent_orders" }));
    rerenderWith({ snapshot: { ...snapshotWithView, sourceId: "B" }, ddlTarget: { ...ddlTarget, sourceId: "B" } });
    act(() => { store.getState().openObjectTab("B", key, { showDefinition: true }); });
    expect(editor().state.doc.toString()).toBe(initial);
    rerenderWith({ historyPreview: true });
    expect(editor().state.doc.toString()).toBe(initial);
    rerenderWith({ connectionReadOnlyLock: true, ddlTarget: undefined });
    expect(dirtyTab()).toHaveAttribute("data-dirty", "true");
    rerenderWith({});
    expect(editor().state.doc.toString()).toBe(sql);
    expect(editor().state.selection.main.head).toBe(12);
    expect(undoDepth(editor().state)).toBe(1);
    act(() => { undo(editor()); });
    expect(editor().state.doc.toString()).toBe(initial);
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByLabelText("Security barrier")).toBeChecked();
    expect(dirtyTab()).toHaveAttribute("data-dirty", "true");
    expect(write).not.toHaveBeenCalled();
    expect(JSON.stringify(localStorage)).not.toContain("draft-only");
  });

  it("keeps a draft through unrelated refreshes, invalidates confirmations on changes and resets to the latest definition", () => {
    const write = vi.spyOn(getPlatform(), "executeViewDdl");
    const { rerenderWith, editor, ddlTarget, sql } = openViewDraft();
    rerenderWith({ snapshot: { ...snapshotWithView, id: "unrelated" } });
    fireEvent.click(screen.getByRole("button", { name: "Save View" }));
    expect(screen.getByRole("region", { name: "Update View" })).toBeVisible();
    rerenderWith({ ddlTarget: { ...ddlTarget, host: "other.invalid" } });
    expect(screen.queryByRole("region", { name: "Update View" })).toBeNull();
    expect(screen.getByRole("button", { name: "Save View" })).toBeDisabled();
    const schema = snapshotWithView.schemas[0];
    const changed = { ...schema.views[0], definition: "SELECT 333 AS published" };
    rerenderWith({ snapshot: { ...snapshotWithView, id: "changed", schemas: [{ ...schema, views: [changed] }] } });
    expect(editor().state.doc.toString()).toBe(sql);
    expect(screen.getByRole("alert")).toHaveTextContent(/published definition changed/);
    expect(screen.getByRole("button", { name: "Save View" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Discard view changes?" })).getByRole("button", { name: "Reset" }));
    expect(editor().state.doc.toString()).toBe(changed.definition);
    expect(undoDepth(editor().state)).toBe(0);
    expect(write).not.toHaveBeenCalled();
  });

  it("retains a missing view draft until explicit close and clears it from reopened tabs", () => {
    const { rerenderWith, store, sql, initial, editor } = openViewDraft();
    const schema = snapshotWithView.schemas[0];
    rerenderWith({ snapshot: { ...snapshotWithView, id: "deleted", schemas: [{ ...schema, views: [] }] } });
    expect(screen.getByRole("alert")).toHaveTextContent(/missing from the current snapshot/);
    expect(editor().state.doc.toString()).toBe(sql);
    expect(screen.queryByRole("button", { name: "Save View" })).toBeNull();
    act(() => { window.dispatchEvent(new Event("nodalstudio:database-close-tab")); });
    fireEvent.click(screen.getByRole("button", { name: "Close Anyway" }));
    rerenderWith({});
    act(() => { store.getState().reopenLastClosedTab(activeProfile.id); });
    expect(editor().state.doc.toString()).toBe(initial);
    expect(undoDepth(editor().state)).toBe(0);
  });

  it("routes create-view and create-routine tabs to ViewDesigner and RoutineDesigner and retains dirty drafts across tab switches", () => {
    const ddlTarget = {
      databaseType: "postgreSql" as const,
      sourceId: snapshotWithView.sourceId,
      host: "127.0.0.1",
      port: 5432,
      database: snapshotWithView.database.name,
      username: "postgres",
      profileUpdatedAt: "2026-12-03T00:00:00Z",
    };

    const { store } = renderWorkbench({ ddlTarget });
    act(() => {
      store.getState().openNewViewTab(snapshotWithView.sourceId, "public");
    });

    expect(screen.getByRole("region", { name: "View designer" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("View name"), { target: { value: "draft_summary" } });

    // Open New Function tab and edit name
    act(() => {
      store.getState().openNewRoutineTab(snapshotWithView.sourceId, "public", "function");
    });
    expect(screen.getByRole("region", { name: "Routine designer" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("Routine name"), { target: { value: "calc_score" } });

    // Switch back to New View tab — dirty draft must survive!
    const tablist = screen.getByRole("tablist", { name: "Open database tabs" });
    fireEvent.click(within(tablist).getByRole("tab", { name: "New View" }));
    expect(screen.getByLabelText("View name")).toHaveValue("draft_summary");

    // Switch back to New Function tab — dirty draft must survive!
    fireEvent.click(within(tablist).getByRole("tab", { name: "New Function" }));
    expect(screen.getByLabelText("Routine name")).toHaveValue("calc_score");
  });
});
