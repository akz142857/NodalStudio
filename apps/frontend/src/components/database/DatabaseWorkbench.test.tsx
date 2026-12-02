import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import { defaultEffectiveSettings, getPlatform, type DatabaseSnapshot, type SemanticBundle } from "../../platform";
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
    readOnlyLock: false,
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
    expect(screen.getByRole("region", { name: "Object document" })).toHaveTextContent("recent_orders");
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

  it("syncs per-SQL-tab Write mode with the workbench store, displays the W tab badge, and suppresses it when readOnlyLock is active", async () => {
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
      store.getState().openSqlTab(snapshotWithView.sourceId, { title: "Migration SQL" });
    });

    expect(await screen.findByRole("textbox", { name: "SQL editor" })).toBeVisible();
    const tablist = screen.getByRole("tablist", { name: "Open database tabs" });
    const sqlTab = within(tablist).getByRole("tab", { name: "Migration SQL" });
    expect(sqlTab.parentElement).not.toHaveAttribute("data-write-mode");
    expect(within(sqlTab.parentElement!).queryByLabelText("Write mode enabled")).not.toBeInTheDocument();

    // Toggle to Write mode inside QueryPage
    fireEvent.click(screen.getByRole("button", { name: "Write" }));
    expect(sqlTab.parentElement).toHaveAttribute("data-write-mode", "true");
    expect(within(sqlTab.parentElement!).getByLabelText("Write mode enabled")).toHaveTextContent("W");

    const storedTab = store.getState().stacksBySource[snapshotWithView.sourceId]?.tabs[0];
    expect(storedTab?.kind === "sql" && storedTab.writeMode).toBe(true);

    // Enabling readOnlyLock forces effective Read-Only and hides the W badge
    rerenderWith({ ddlTarget, readOnlyLock: true });
    expect(sqlTab.parentElement).not.toHaveAttribute("data-write-mode");
    expect(within(sqlTab.parentElement!).queryByLabelText("Write mode enabled")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Write" })).toBeDisabled();

    // Project-origin and unavailable-origin SQL tabs also suppress the W badge
    rerenderWith({ ddlTarget, readOnlyLock: false });
    act(() => {
      store.getState().openSqlTab(snapshotWithView.sourceId, {
        title: "Project SQL",
        writeMode: true,
        origin: { kind: "unavailable" },
      });
    });
    const projectTab = within(tablist).getByRole("tab", { name: "Project SQL" });
    expect(projectTab.parentElement).not.toHaveAttribute("data-write-mode");
    expect(within(projectTab.parentElement!).queryByLabelText("Write mode enabled")).not.toBeInTheDocument();
  });
});
