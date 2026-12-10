import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EditorView } from "@codemirror/view";
import { undoDepth } from "@codemirror/commands";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import { defaultEffectiveSettings, getPlatform, type DatabaseSnapshot, type QueryExecutionResult, type SemanticBundle } from "../../platform";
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
