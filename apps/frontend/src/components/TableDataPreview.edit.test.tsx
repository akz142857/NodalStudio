import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../i18n";
import {
  getPlatform,
  type DatabaseSnapshot,
  type QueryExecutionResult,
  type TableDefinition,
} from "../platform";
import type { NetworkRowData, NetworkTableChangesPreview, ViewDefinition } from "../platform/types";
import { createTableEditSession } from "./database/table-edit-session";
import { TableDataPreview, type NetworkTableEditTarget } from "./TableDataPreview";

const ordersTable: TableDefinition = {
  key: { kind: "table", schema: "public", name: "orders" },
  tableKind: "ordinary",
  columns: [
    {
      name: "id",
      ordinalPosition: 1,
      formattedType: "bigint",
      typeSchema: "pg_catalog",
      typeName: "int8",
      nullable: false,
      defaultValue: null,
      identity: "byDefault",
      generated: false,
      comment: null,
    },
    {
      name: "note",
      ordinalPosition: 2,
      formattedType: "text",
      typeSchema: "pg_catalog",
      typeName: "text",
      nullable: true,
      defaultValue: null,
      identity: null,
      generated: false,
      comment: null,
    },
    {
      name: "payload",
      ordinalPosition: 3,
      formattedType: "bytea",
      typeSchema: "pg_catalog",
      typeName: "bytea",
      nullable: true,
      defaultValue: null,
      identity: null,
      generated: false,
      comment: null,
    },
    {
      name: "summary_gen",
      ordinalPosition: 4,
      formattedType: "text",
      typeSchema: "pg_catalog",
      typeName: "text",
      nullable: true,
      defaultValue: null,
      identity: null,
      generated: true,
      comment: null,
    },
  ],
  primaryKey: { name: "orders_pkey", columns: ["id"] },
  foreignKeys: [],
  indexes: [],
  constraints: [],
  comment: null,
};

const noPkTable: TableDefinition = {
  ...ordersTable,
  key: { kind: "table", schema: "public", name: "audit_events" },
  primaryKey: null,
  indexes: [],
};

const ordersView: ViewDefinition = {
  key: { kind: "view", schema: "public", name: "recent_orders" },
  definition: "SELECT id, note FROM public.orders;",
  materialized: false,
  comment: null,
};

const pgSnapshot: DatabaseSnapshot = {
  id: "snap-pg-1",
  sourceId: "src-pg-1",
  capturedAt: "2026-12-02T10:00:00Z",
  fingerprint: "fp-pg-1",
  database: { name: "flow_prod", databaseType: "postgreSql", version: "17.2" },
  schemas: [
    {
      name: "public",
      tables: [ordersTable, noPkTable],
      views: [ordersView],
      enums: [],
    },
  ],
};

const defaultEditTarget: NetworkTableEditTarget = {
  host: "db.internal",
  port: 5432,
  database: "flow_prod",
  username: "ops",
  profileUpdatedAt: "2026-12-02T09:00:00Z",
  connectionName: "RDS Flow Prod",
  environment: "production",
  readOnlyLock: false,
};

function makePageResult(rows: QueryExecutionResult["rows"], queryId = "q-1"): QueryExecutionResult {
  return {
    queryId,
    columns: [
      { name: "id", databaseType: "int8" },
      { name: "note", databaseType: "text" },
      { name: "payload", databaseType: "bytea" },
      { name: "summary_gen", databaseType: "text" },
    ],
    rows,
    rowCount: rows.length,
    durationMs: 4,
    truncated: false,
    notices: [],
  };
}

function Harness(props: Parameters<typeof TableDataPreview>[0]) {
  const i18n = useI18n("en");
  return (
    <I18nProvider value={i18n}>
      <TableDataPreview {...props} />
    </I18nProvider>
  );
}

function renderPreview(overrides: Partial<Parameters<typeof TableDataPreview>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const platform = getPlatform();
  const element = (editTarget: NetworkTableEditTarget, table = overrides.table ?? ordersTable) => (
    <QueryClientProvider client={client}>
      <Harness
        platform={platform}
        snapshot={pgSnapshot}
        runtimeKind="desktop"
        historyPreview={false}
        {...overrides}
        table={table}
        editTarget={editTarget}
      />
    </QueryClientProvider>
  );
  const view = render(element(overrides.editTarget ?? defaultEditTarget));
  return {
    ...view,
    changeTarget: (target: NetworkTableEditTarget) => view.rerender(element(target)),
    changeTable: (table: TableDefinition) => view.rerender(element(overrides.editTarget ?? defaultEditTarget, table)),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("TableDataPreview network row editing", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("stages insert, update, and delete on a PK table, tracks dirty state, previews SQL, saves, and reloads", async () => {
    const platform = getPlatform();
    const querySpy = vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(
      makePageResult([
        [
          { kind: "text", value: "101", truncated: false },
          { kind: "text", value: "alpha", truncated: false },
          { kind: "binary", byteLength: 16 },
          { kind: "text", value: "computed-101", truncated: false },
        ],
        [
          { kind: "text", value: "102", truncated: false },
          { kind: "text", value: "beta", truncated: false },
          { kind: "binary", byteLength: 8 },
          { kind: "text", value: "computed-102", truncated: false },
        ],
      ]),
    );

    const previewSpy = vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: [
        'UPDATE "public"."orders" SET "note" = \'alpha-updated\' WHERE "id" = 101 AND "note" IS NOT DISTINCT FROM \'alpha\';',
        'DELETE FROM "public"."orders" WHERE "id" = 102 AND "note" IS NOT DISTINCT FROM \'beta\';',
        'INSERT INTO "public"."orders" ("note") VALUES (\'new-order\');',
      ],
      insertCount: 1,
      updateCount: 1,
      deleteCount: 1,
    });

    const saveSpy = vi.spyOn(platform, "saveNetworkTableChanges").mockResolvedValue({
      inserted: 1,
      updated: 1,
      deleted: 1,
      totalAffected: 3,
      durationMs: 12,
    });

    const onDirtyChange = vi.fn();
    renderPreview({ onDirtyChange });

    // Wait for rows to load
    const alphaCell = await screen.findByRole("cell", { name: "alpha" });
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    // Double-click row 101 to open drawer and update note
    fireEvent.doubleClick(alphaCell);
    const drawer = await screen.findByRole("region", { name: "Row Editor" });
    // Generated and binary columns are protected read-only in the drawer
    expect(within(drawer).getByText("Generated column — managed by the database and read-only.")).toBeVisible();
    expect(within(drawer).getByText("Binary column — cannot be edited inline.")).toBeVisible();
    expect(within(drawer).getByText("Binary (16 bytes)")).toBeVisible();
    expect(within(drawer).queryByLabelText("summary_gen")).toBeNull();
    expect(within(drawer).queryByLabelText("payload")).toBeNull();

    const noteInput = within(drawer).getByLabelText("note");
    fireEvent.change(noteInput, { target: { value: "alpha-updated" } });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

    // Select row 102 and mark it for deletion
    fireEvent.click(screen.getByRole("cell", { name: "beta" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete Row" }));

    // Add a new row and fill note
    fireEvent.click(screen.getByRole("button", { name: "+ Add Row" }));
    const newRowNote = within(screen.getByRole("region", { name: "Row Editor" })).getByLabelText("note");
    fireEvent.change(newRowNote, { target: { value: "new-order" } });

    // Pending badge reflects +1 / ~1 / -1
    expect(screen.getByText("+1 / ~1 / -1")).toBeVisible();

    // Preview SQL & Save -> opens confirmation dialog with PROD warning
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    const dialog = await screen.findByRole("dialog", { name: "Preview SQL & Save Table Changes" });
    expect(previewSpy).toHaveBeenCalledTimes(1);
    const previewInput = previewSpy.mock.calls[0][0];
    expect(previewInput.schema).toBe("public");
    expect(previewInput.table).toBe("orders");
    expect(previewInput.keyColumns).toEqual(["id"]);
    expect(previewInput.changes).toHaveLength(3);

    expect(within(dialog).getByText("RDS Flow Prod")).toBeVisible();
    expect(within(dialog).getByText("db.internal:5432")).toBeVisible();
    expect(within(dialog).getByText("flow_prod")).toBeVisible();
    expect(within(dialog).getByText("PROD")).toBeVisible();
    expect(within(dialog).getByText(/alpha-updated/)).toBeVisible();

    // Confirm Save -> calls saveNetworkTableChanges, clears drafts, reloads page
    const callsBeforeSave = querySpy.mock.calls.length;
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm Save" }));

    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Preview SQL & Save Table Changes" })).toBeNull());
    expect(await screen.findByText("Saved: +1 / ~1 / -1")).toBeVisible();
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    await waitFor(() => expect(querySpy.mock.calls.length).toBeGreaterThan(callsBeforeSave));
  });

  it.each(["postgreSql", "mySql"] as const)("keeps %s optimistic originals when a long field is loaded after editing", async (databaseType) => {
    const platform = getPlatform();
    const table = { ...ordersTable, columns: [...ordersTable.columns, { ...ordersTable.columns[1], name: "status", ordinalPosition: 5 }] };
    const page = makePageResult([[
      { kind: "text", value: "801", truncated: false },
      { kind: "text", value: "short", truncated: true },
      { kind: "null" }, { kind: "null" },
      { kind: "text", value: "v1", truncated: false },
    ]]);
    page.columns.push({ name: "status", databaseType: "text" });
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(page);
    vi.spyOn(platform, "fetchNetworkTableRow").mockResolvedValue({
      columns: page.columns,
      cells: [page.rows[0][0], { kind: "text", value: "short and long", truncated: false },
        { kind: "null" }, { kind: "null" }, { kind: "text", value: "v2", truncated: false }],
    });
    const preview = vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ["UPDATE orders"], insertCount: 0, updateCount: 1, deleteCount: 0,
    });
    const save = vi.spyOn(platform, "saveNetworkTableChanges").mockRejectedValue(new Error("Concurrent edit. Rolled back."));
    renderPreview({ table, snapshot: { ...pgSnapshot, database: { ...pgSnapshot.database, databaseType } } });
    fireEvent.doubleClick(await screen.findByRole("cell", { name: "v1" }));
    const drawer = within(screen.getByRole("region", { name: "Row Editor" }));
    fireEvent.change(drawer.getByLabelText("status"), { target: { value: "local" } });
    fireEvent.click(drawer.getByRole("button", { name: "Load full value" }));
    expect(await drawer.findByLabelText("note")).toHaveValue("short and long");
    expect(drawer.getByRole("alert")).toHaveTextContent(/row changed/i);
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    const dialog = await screen.findByRole("dialog", { name: "Preview SQL & Save Table Changes" });
    expect(preview.mock.calls[0][0].changes).toMatchObject([{
      kind: "update", fields: [{ column: "status", originalValue: { value: "v1" }, value: { value: "local" } }],
    }]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm Save" }));
    expect(await within(dialog).findByText(/Concurrent edit/)).toBeVisible();
    expect(save).toHaveBeenCalledWith(preview.mock.calls[0][0]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(drawer.getByLabelText("status")).toHaveValue("local");
  });

  it("merges partial full-row responses without replacing a field completed on an earlier load", async () => {
    const platform = getPlatform();
    const table = { ...ordersTable, columns: [...ordersTable.columns, { ...ordersTable.columns[1], name: "details", ordinalPosition: 5 }] };
    const page = makePageResult([[
      { kind: "text", value: "802", truncated: false }, { kind: "text", value: "note", truncated: true },
      { kind: "null" }, { kind: "null" }, { kind: "text", value: "details", truncated: true },
    ]]);
    page.columns.push({ name: "details", databaseType: "text" });
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(page);
    vi.spyOn(platform, "fetchNetworkTableRow")
      .mockResolvedValueOnce({ columns: [page.columns[1]], cells: [{ kind: "text", value: "note-v1", truncated: false }] })
      .mockResolvedValueOnce({ columns: [page.columns[4], page.columns[1]], cells: [
        { kind: "text", value: "details-v1", truncated: false }, { kind: "text", value: "note-v2", truncated: false },
      ] });
    const preview = vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ["UPDATE orders"], insertCount: 0, updateCount: 1, deleteCount: 0,
    });
    renderPreview({ table });
    fireEvent.doubleClick(await screen.findByRole("cell", { name: "802" }));
    const drawer = within(screen.getByRole("region", { name: "Row Editor" }));
    fireEvent.click(drawer.getByRole("button", { name: "Load Full Row" }));
    expect(await drawer.findByLabelText("note")).toHaveValue("note-v1");
    expect(screen.getByRole("cell", { name: "note-v1" })).toBeVisible();
    fireEvent.change(drawer.getByLabelText("note"), { target: { value: "edited-note" } });
    fireEvent.click(drawer.getByRole("button", { name: "Load full value" }));
    expect(await drawer.findByLabelText("details")).toHaveValue("details-v1");
    expect(screen.getByRole("cell", { name: "details-v1" })).toBeVisible();
    expect(drawer.getByLabelText("note")).toHaveValue("edited-note");
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    await screen.findByRole("dialog", { name: "Preview SQL & Save Table Changes" });
    expect(preview.mock.calls[0][0].changes).toMatchObject([{
      fields: [{ column: "note", originalValue: { value: "note-v1" }, value: { value: "edited-note" } }],
    }]);
  });

  it.each(["reordered", "missing", "retyped"])("locks the original MySQL batch when SELECT * columns are %s", async (change) => {
    const platform = getPlatform();
    const table = { ...ordersTable, columns: [
      { ...ordersTable.columns[0], typeName: "int" }, { ...ordersTable.columns[1], name: "status" },
      { ...ordersTable.columns[1], ordinalPosition: 3 },
    ] };
    const page = (names: string[], status = "v2"): QueryExecutionResult => ({
      ...makePageResult([]),
      columns: names.map((name) => ({ name, databaseType: name === "id" ? "int" : "text" })),
      rows: [names.map((name) => ({ kind: "text", value: name === "id" ? "10" : name === "status" ? status : "v2", truncated: false }))],
      rowCount: 1,
    });
    const original = ["id", "status", "note"];
    const changed = page(change === "missing" ? ["id", "note"] : change === "reordered" ? ["id", "note", "status"] : original);
    if (change === "retyped") changed.columns[1].databaseType = "varchar";
    const pending = deferred<QueryExecutionResult>();
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValueOnce(page(original, "v1"))
      .mockReturnValueOnce(pending.promise).mockResolvedValue(page(original));
    const preview = vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ["UPDATE orders"], insertCount: 0, updateCount: 1, deleteCount: 0,
    });
    const save = vi.spyOn(platform, "saveNetworkTableChanges");
    const onDirtyChange = vi.fn();
    renderPreview({ table, onDirtyChange, snapshot: { ...pgSnapshot, database: { ...pgSnapshot.database, databaseType: "mySql" } } });
    fireEvent.doubleClick(await screen.findByRole("cell", { name: "v1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "status" }), { target: { value: "local" } });
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => { pending.resolve(changed); await pending.promise; });
    expect(await screen.findByRole("alert")).toHaveTextContent(/columns or row key changed/);
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(screen.queryByRole("cell", { name: "local" })).toBeNull();
    expect(screen.getByRole("button", { name: "+ Add Row" })).toBeDisabled();
    const submit = () => screen.getByRole("button", { name: "Preview SQL & Save" });
    expect(submit()).toBeDisabled();
    fireEvent.click(submit());
    expect(preview).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(await screen.findByRole("cell", { name: "local" })).toBeVisible();
    fireEvent.click(submit());
    expect(preview.mock.calls[0][0].changes).toMatchObject([{
      fields: [{ column: "status", originalValue: { value: "v1" }, value: { value: "local" } }],
    }]);
    await screen.findByRole("dialog");
  });

  it.each(["generated", "key"])("protects Undo Discard across a %s metadata change until explicit discard", async (change) => {
    const table = { ...ordersTable, columns: ordersTable.columns.map((column) => ({ ...column, nullable: false })) };
    vi.spyOn(getPlatform(), "executeReadonlyQuery").mockResolvedValue(makePageResult([]));
    const { changeTable } = renderPreview({ table });
    const add = () => screen.getByRole("button", { name: "+ Add Row" });
    await waitFor(() => expect(add()).toBeEnabled());
    fireEvent.click(add());
    fireEvent.change(screen.getByRole("textbox", { name: "note" }), { target: { value: "local" } });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    const changed = change === "key"
      ? { ...table, primaryKey: { name: "pk", columns: ["note"] } }
      : { ...table, columns: table.columns.map((column) => column.name === "note" ? { ...column, generated: true } : column) };
    changeTable(changed);
    expect(screen.getByRole("alert")).toHaveTextContent(/columns or row key changed/);
    expect(screen.queryByRole("button", { name: "Undo Discard" })).toBeNull();
    expect(add()).toBeDisabled();
    changeTable(table);
    fireEvent.click(screen.getByRole("button", { name: "Undo Discard" }));
    expect(screen.getByRole("cell", { name: "local" })).toBeVisible();
    changeTable(changed);
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Permanently discard draft" }));
    expect(add()).toBeEnabled();
    changeTable(table);
    expect(screen.queryByRole("cell", { name: "local" })).toBeNull();
  });

  it.each(["layout", "read-only lock"])("ignores late row and preview responses after restoring the original %s", async (change) => {
    const platform = getPlatform();
    const row = deferred<NetworkRowData>();
    const preview = deferred<NetworkTableChangesPreview>();
    const page = makePageResult([[
      { kind: "text", value: "501", truncated: false }, { kind: "text", value: "short", truncated: true },
      { kind: "null" }, { kind: "null" },
    ]]);
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(page);
    vi.spyOn(platform, "fetchNetworkTableRow").mockReturnValue(row.promise);
    vi.spyOn(platform, "previewNetworkTableChanges").mockReturnValue(preview.promise);
    const save = vi.spyOn(platform, "saveNetworkTableChanges");
    const { changeTable, changeTarget } = renderPreview();
    function roundTrip() {
      if (change === "layout") {
        changeTable({ ...ordersTable, columns: ordersTable.columns.slice(0, 3) });
        changeTable(ordersTable);
      } else {
        changeTarget({ ...defaultEditTarget, readOnlyLock: true, lockSource: "global" });
        expect(screen.queryByRole("button", { name: "Preview SQL & Save" })).toBeNull();
        changeTarget(defaultEditTarget);
      }
    }
    fireEvent.doubleClick(await screen.findByRole("cell", { name: /short/ }));
    fireEvent.click(screen.getByRole("button", { name: "Delete Row" }));
    fireEvent.click(screen.getByRole("button", { name: "Load full value" }));
    roundTrip();
    await act(async () => {
      row.resolve({ columns: [page.columns[1]], cells: [{ kind: "text", value: "stale", truncated: false }] });
      await row.promise;
    });
    expect(screen.getByRole("button", { name: "Load full value" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    roundTrip();
    await act(async () => {
      preview.resolve({ statements: ["DELETE"], insertCount: 0, updateCount: 0, deleteCount: 1 });
      await preview.promise;
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Preview SQL & Save" })).toBeEnabled();
    expect(save).not.toHaveBeenCalled();
  });

  it("isolates a discarded insert and blocks a late preview, even if the host changes without a revision bump", async () => {
    const platform = getPlatform();
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(makePageResult([]));
    const delayed = deferred<NetworkTableChangesPreview>();
    const preview = vi.spyOn(platform, "previewNetworkTableChanges").mockReturnValue(delayed.promise);
    const save = vi.spyOn(platform, "saveNetworkTableChanges");
    const { changeTarget } = renderPreview();
    const other = { ...defaultEditTarget, host: "another.invalid" };
    const add = () => screen.getByRole("button", { name: "+ Add Row" });
    await waitFor(() => expect(add()).toBeEnabled());
    fireEvent.click(add());
    fireEvent.change(screen.getByRole("textbox", { name: "note" }), { target: { value: "for-original" } });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    changeTarget(other);
    expect(screen.queryByRole("button", { name: "Undo Discard" })).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("db.internal:5432/flow_prod");
    expect(add()).toBeDisabled();
    changeTarget(defaultEditTarget);
    fireEvent.click(await screen.findByRole("button", { name: "Undo Discard" }));
    await screen.findByRole("cell", { name: "for-original" });
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ host: "db.internal" }));
    changeTarget(other);
    await act(async () => {
      delayed.resolve({ statements: ["INSERT"], insertCount: 1, updateCount: 0, deleteCount: 0 });
      await delayed.promise;
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("for-original")).toBeNull();
    expect(screen.getByRole("button", { name: "Preview SQL & Save" })).toBeDisabled();
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Permanently discard draft" }));
    await waitFor(() => expect(add()).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Undo Discard" })).toBeNull();
  });

  it("ignores a full-row response from a previous visit to the same target", async () => {
    const platform = getPlatform();
    const delayed = deferred<NetworkRowData>();
    const page = makePageResult([[
      { kind: "text", value: "501", truncated: false }, { kind: "text", value: "short", truncated: true },
      { kind: "null" }, { kind: "null" },
    ]]);
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(page);
    vi.spyOn(platform, "fetchNetworkTableRow").mockReturnValue(delayed.promise);
    const { changeTarget } = renderPreview();
    fireEvent.doubleClick(await screen.findByRole("cell", { name: /short/ }));
    fireEvent.click(screen.getByRole("button", { name: "Load full value" }));
    changeTarget({ ...defaultEditTarget, profileUpdatedAt: "2026-12-03T00:00:00Z" });
    changeTarget(defaultEditTarget);
    fireEvent.doubleClick(await screen.findByRole("cell", { name: /short/ }));
    fireEvent.click(screen.getByRole("button", { name: "Delete Row" }));
    await act(async () => {
      delayed.resolve({ columns: page.columns, cells: [
        page.rows[0][0], { kind: "text", value: "stale-long-value", truncated: false }, { kind: "null" }, { kind: "null" },
      ] });
      await delayed.promise;
    });
    expect(screen.getByRole("button", { name: "Load full value" })).toBeEnabled();
    expect(screen.queryByText("stale-long-value")).toBeNull();
  });

  it("blocks editing truncated cells until full row is fetched via fetchNetworkTableRow", async () => {
    const platform = getPlatform();
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(
      makePageResult([
        [
          { kind: "text", value: "501", truncated: false },
          { kind: "text", value: "truncated-preview...", truncated: true },
          { kind: "null" },
          { kind: "text", value: "gen", truncated: false },
        ],
      ]),
    );
    const fetchRowSpy = vi.spyOn(platform, "fetchNetworkTableRow").mockResolvedValue({
      columns: [
        { name: "id", databaseType: "int8" },
        { name: "note", databaseType: "text" },
        { name: "payload", databaseType: "bytea" },
        { name: "summary_gen", databaseType: "text" },
      ],
      cells: [
        { kind: "text", value: "501", truncated: false },
        { kind: "text", value: "complete-untruncated-note-content", truncated: false },
        { kind: "null" },
        { kind: "text", value: "gen", truncated: false },
      ],
    });
    const previewSpy = vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ['UPDATE "public"."orders" SET "note" = \'edited-full\' WHERE "id" = 501;'],
      insertCount: 0,
      updateCount: 1,
      deleteCount: 0,
    });

    renderPreview();
    const cell = await screen.findByRole("cell", { name: /truncated-preview/ });
    fireEvent.doubleClick(cell);

    const drawer = await screen.findByRole("region", { name: "Row Editor" });
    // Locked before full fetch
    expect(within(drawer).queryByLabelText("note")).toBeNull();
    expect(within(drawer).getByText("Truncated")).toBeVisible();

    // Load full value unlocks the field with untruncated text
    fireEvent.click(within(drawer).getByRole("button", { name: "Load full value" }));
    await waitFor(() => expect(fetchRowSpy).toHaveBeenCalledTimes(1));
    expect(fetchRowSpy).toHaveBeenCalledWith({
      sourceId: "src-pg-1",
      schema: "public",
      table: "orders",
      profileUpdatedAt: defaultEditTarget.profileUpdatedAt,
      key: [{ column: "id", databaseType: "int8", value: { kind: "number", value: "501" } }],
    });

    const unlockedNote = await within(drawer).findByLabelText("note");
    expect(unlockedNote).toHaveValue("complete-untruncated-note-content");

    fireEvent.change(unlockedNote, { target: { value: "edited-full" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));

    await waitFor(() => expect(previewSpy).toHaveBeenCalledTimes(1));
    // Verify originalValue sent for optimistic locking is the full untruncated content!
    expect(previewSpy.mock.calls[0][0].changes).toEqual([
      {
        kind: "update",
        key: [{ column: "id", databaseType: "int8", value: { kind: "number", value: "501" } }],
        fields: [
          {
            column: "note",
            databaseType: "text",
            value: { kind: "text", value: "edited-full" },
            originalValue: { kind: "text", value: "complete-untruncated-note-content" },
          },
        ],
      },
    ]);
  });

  it("displays specific read-only reasons for tables without a unique key, views, and Read-Only Lock connections", async () => {
    const platform = getPlatform();
    vi.spyOn(platform, "executeReadonlyQuery").mockImplementation(({ sql, queryId }) => {
      if (sql.includes("pg_catalog.pg_index")) {
        return Promise.resolve({ queryId, columns: [], rows: [], rowCount: 0, durationMs: 1, truncated: false, notices: [] });
      }
      return Promise.resolve(makePageResult([], queryId));
    });

    // 1. Table with no PK / non-null unique key
    const noPkView = renderPreview({ table: noPkTable });
    expect(await screen.findByText("No primary key or non-null unique key")).toBeVisible();
    expect(screen.queryByRole("button", { name: "+ Add Row" })).toBeNull();
    noPkView.unmount();

    // 2. View
    const viewRender = renderPreview({ table: ordersView, onShowDefinition: vi.fn() });
    expect(await screen.findByText("View is read-only")).toBeVisible();
    expect(screen.getByRole("button", { name: "Definition" })).toBeVisible();
    viewRender.changeTarget({ ...defaultEditTarget, readOnlyLock: true });
    expect(screen.getByRole("button", { name: "Definition (read-only)" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "+ Add Row" })).toBeNull();
    viewRender.unmount();

    // 3. Connection with Read-Only Lock
    renderPreview({
      table: ordersTable,
      editTarget: { ...defaultEditTarget, readOnlyLock: true },
    });
    expect(screen.queryByText("Read-only lock enabled")).toBeNull();
    expect(screen.getByText(/Read-only lock is enabled for this connection/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: "+ Add Row" })).toBeNull();
  });

  it.each([
    ["global", "Global Read-Only is on."],
    ["parent", "The parent server is locked."],
    ["missing", "The parent server is unavailable."],
  ] as const)("explains a %s lock without suggesting the child can override it", async (lockSource, message) => {
    vi.spyOn(getPlatform(), "executeReadonlyQuery").mockResolvedValue(makePageResult([], "q-lock"));
    renderPreview({ table: ordersTable, editTarget: { ...defaultEditTarget, readOnlyLock: true, lockSource } });
    expect(await screen.findByText(message, { exact: false })).toBeVisible();
    expect(screen.queryByText(/Read-only lock is enabled for this connection/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "+ Add Row" })).toBeNull();
  });

  it("keeps the confirmation dialog open with rollback error and preserves staged drafts on concurrency conflict", async () => {
    const platform = getPlatform();
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(
      makePageResult([
        [
          { kind: "text", value: "701", truncated: false },
          { kind: "text", value: "stale", truncated: false },
          { kind: "null" },
          { kind: "text", value: "gen", truncated: false },
        ],
      ]),
    );
    vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ['UPDATE "public"."orders" SET "note" = \'fresh\' WHERE "id" = 701 AND "note" IS NOT DISTINCT FROM \'stale\';'],
      insertCount: 0,
      updateCount: 1,
      deleteCount: 0,
    });
    vi.spyOn(platform, "saveNetworkTableChanges").mockRejectedValue(
      new Error("Row conflict on public.orders: expected 1 row affected, got 0. Transaction rolled back."),
    );

    renderPreview();
    fireEvent.doubleClick(await screen.findByRole("cell", { name: "stale" }));
    const drawer = await screen.findByRole("region", { name: "Row Editor" });
    fireEvent.change(within(drawer).getByLabelText("note"), { target: { value: "fresh" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));

    const dialog = await screen.findByRole("dialog", { name: "Preview SQL & Save Table Changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm Save" }));

    expect(await within(dialog).findByText(/expected 1 row affected, got 0/i)).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    // Draft remains staged after cancelling failed save
    expect(screen.getByText("+0 / ~1 / -0")).toBeVisible();
  });

  it.each(["outcomeUnknown", "partialWritePossible"] as const)(
    "freezes the attempted batch on %s until a successful refresh and explicit review",
    async (kind) => {
      const platform = getPlatform();
      const page = (note: string) => makePageResult([[
        { kind: "text", value: "1", truncated: false },
        { kind: "text", value: note, truncated: false },
        { kind: "null" }, { kind: "null" },
      ]]);
      const read = vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(page("before"));
      const preview = vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
        statements: ["INSERT INTO orders (note) VALUES ('draft')"], insertCount: 1, updateCount: 0, deleteCount: 0,
      });
      const save = vi.spyOn(platform, "saveNetworkTableChanges").mockRejectedValue({ kind, message: "driver details" });
      const editSession = createTableEditSession();
      const view = renderPreview({ editSession, onOpenWriteAudit: vi.fn() });
      await screen.findByRole("cell", { name: "before" });
      fireEvent.click(screen.getByRole("button", { name: "+ Add Row" }));
      fireEvent.change(within(screen.getByRole("region", { name: "Row Editor" })).getByLabelText("note"), { target: { value: "draft" } });
      fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
      fireEvent.click(await screen.findByRole("button", { name: "Confirm Save" }));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(kind === "outcomeUnknown" ? /did not confirm/ : /may have been saved/));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByRole("button", { name: "Preview SQL & Save" })).toBeNull();
      expect(screen.queryByRole("cell", { name: "draft" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Clear selection" })).toBeNull();
      // An older host supplied no operation ID. Never link to a guessed record.
      expect(screen.queryByRole("button", { name: "Recent writes" })).toBeNull();
      expect(editSession.getState().drafts.size).toBe(1);
      fireEvent.click(screen.getByText("Review attempted SQL (1)"));
      expect(screen.getByText(/INSERT INTO orders/)).toBeVisible();
      expect(screen.getByText(/row key is unknown/)).toBeVisible();

      // A hidden editor or history round trip must not unlock the batch.
      view.unmount();
      renderPreview({ editSession });
      await screen.findByRole("cell", { name: "before" });
      const refresh = screen.getByRole("button", { name: "Refresh to verify" });
      const resume = screen.getByRole("button", { name: /return to draft/ });
      const clear = screen.getByRole("button", { name: /clear draft/ });
      expect(resume).toBeDisabled();
      expect(clear).toBeDisabled();
      read.mockRejectedValueOnce(new Error("Read failed"));
      fireEvent.click(refresh);
      await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
      expect(resume).toBeDisabled();
      expect(clear).toBeDisabled();
      read.mockResolvedValue(page("server value"));
      fireEvent.click(refresh);
      expect(await screen.findByRole("cell", { name: "server value" })).toBeVisible();
      expect(resume).toBeEnabled();
      expect(clear).toBeEnabled();

      if (kind === "outcomeUnknown") {
        fireEvent.click(resume);
        expect(screen.getByRole("cell", { name: "draft" })).toBeVisible();
        expect(screen.queryByRole("dialog")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
        expect(await screen.findByRole("button", { name: "Confirm Save" })).toBeVisible();
        expect(preview).toHaveBeenCalledTimes(2);
      } else {
        fireEvent.click(clear);
        expect(editSession.getState().drafts.size).toBe(0);
        expect(screen.getByRole("button", { name: "Preview SQL & Save" })).toBeDisabled();
      }
      expect(save).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps an unknown write on its original target and lets a globally locked connection verify it read-only", async () => {
    const platform = getPlatform();
    const page = makePageResult([[
      { kind: "text", value: "101", truncated: false }, { kind: "text", value: "original", truncated: false },
      { kind: "null" }, { kind: "null" },
    ]]);
    const read = vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(page);
    vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ["UPDATE orders SET note = 'pending' WHERE id = 101"], insertCount: 0, updateCount: 1, deleteCount: 0,
    });
    const readRow = vi.spyOn(platform, "fetchNetworkTableRow").mockResolvedValue({
      columns: [{ name: "note", databaseType: "text" }], cells: [{ kind: "text", value: "confirmed", truncated: false }],
    });
    let reject!: (error: unknown) => void;
    const save = vi.spyOn(platform, "saveNetworkTableChanges").mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    const editSession = createTableEditSession();
    const openAudit = vi.fn();
    const { changeTarget } = renderPreview({ editSession, onOpenWriteAudit: openAudit });
    fireEvent.doubleClick(await screen.findByRole("cell", { name: "original" }));
    fireEvent.change(screen.getByRole("textbox", { name: "note" }), { target: { value: "pending" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Save" }));
    changeTarget({ ...defaultEditTarget, host: "another.invalid" });
    await act(() => { reject({ kind: "outcomeUnknown", operationId: "attempt-a", message: "unknown" }); return Promise.resolve(); });
    expect(screen.queryByText(/Review attempted SQL/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Recent writes" })).toBeNull();
    expect(screen.getByRole("button", { name: "+ Add Row" })).toBeDisabled();

    changeTarget({ ...defaultEditTarget, readOnlyLock: true, lockSource: "global" });
    await screen.findByRole("cell", { name: "original" });
    expect(screen.queryByRole("button", { name: "+ Add Row" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Recent writes" }));
    expect(openAudit).toHaveBeenCalledWith("attempt-a");
    fireEvent.click(screen.getByText("Review attempted SQL (1)"));
    const lookup = screen.getByRole("button", { name: "Read current row by key" });
    expect(lookup).toBeEnabled();
    fireEvent.click(lookup);
    expect(await screen.findByText("confirmed")).toBeVisible();
    expect(readRow).toHaveBeenCalledWith(expect.objectContaining({ profileUpdatedAt: defaultEditTarget.profileUpdatedAt }));
    const clear = screen.getByRole("button", { name: /clear draft/ });
    expect(clear).toBeDisabled();
    read.mockResolvedValue({ ...page, queryId: "refreshed" });
    fireEvent.click(screen.getByRole("button", { name: "Refresh to verify" }));
    await waitFor(() => expect(clear).toBeEnabled());
    fireEvent.click(clear);
    expect(editSession.getState().owner).toBeUndefined();
    expect(screen.queryByRole("button", { name: "+ Add Row" })).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it.each(["pending", "completed"])("invalidates a %s verification if the table layout changes and returns", async (phase) => {
    const platform = getPlatform();
    const page = makePageResult([]);
    const refresh = deferred<QueryExecutionResult>();
    const read = vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(page);
    vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ["INSERT INTO orders DEFAULT VALUES"], insertCount: 1, updateCount: 0, deleteCount: 0,
    });
    const save = vi.spyOn(platform, "saveNetworkTableChanges").mockRejectedValue({ kind: "outcomeUnknown" });
    const { changeTable } = renderPreview();
    const add = screen.getByRole("button", { name: "+ Add Row" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Save" }));
    const verify = () => screen.getByRole("button", { name: "Refresh to verify" });
    const resume = () => screen.getByRole("button", { name: /return to draft/ });
    await waitFor(() => expect(verify()).toBeEnabled());
    read.mockReturnValueOnce(refresh.promise);
    fireEvent.click(verify());
    if (phase === "completed") {
      refresh.resolve(page);
      await waitFor(() => expect(resume()).toBeEnabled());
    }
    changeTable({ ...ordersTable, columns: ordersTable.columns.slice(0, 3) });
    expect(screen.getByRole("alert")).toHaveTextContent(/columns or row key changed/);
    changeTable(ordersTable);
    if (phase === "pending") refresh.resolve(page);
    await waitFor(() => expect(verify()).toBeEnabled());
    expect(resume()).toBeDisabled();
    expect(screen.getByRole("button", { name: /clear draft/ })).toBeDisabled();
    fireEvent.click(verify());
    await waitFor(() => expect(resume()).toBeEnabled());
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("uses the original connection revision to check one row by key without exposing draft values as database values", async () => {
    const platform = getPlatform();
    const before = makePageResult([[
      { kind: "text", value: "101", truncated: false }, { kind: "text", value: "before", truncated: false },
      { kind: "null" }, { kind: "null" },
    ]]);
    const read = vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(before);
    vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ["UPDATE orders SET note = 'draft' WHERE id = 101"], insertCount: 0, updateCount: 1, deleteCount: 0,
    });
    const save = vi.spyOn(platform, "saveNetworkTableChanges").mockRejectedValue({ kind: "outcomeUnknown", message: "unknown" });
    const readRow = vi.spyOn(platform, "fetchNetworkTableRow")
      .mockRejectedValueOnce(new Error("row missing"))
      .mockResolvedValue({ columns: [{ name: "note", databaseType: "text" }], cells: [{ kind: "text", value: "current", truncated: false }] });
    renderPreview();
    fireEvent.doubleClick(await screen.findByRole("cell", { name: "before" }));
    const drawer = screen.getByRole("region", { name: "Row Editor" });
    fireEvent.change(within(drawer).getByLabelText("note"), { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    const confirm = await screen.findByRole("button", { name: "Confirm Save" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.click(await screen.findByText("Review attempted SQL (1)"));
    expect(screen.getByRole("cell", { name: "before" })).toBeVisible();
    expect(readRow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Read current row by key" }));
    expect(await screen.findByText(/Verify the change manually/)).toBeVisible();
    expect(readRow).toHaveBeenCalledWith({
      sourceId: pgSnapshot.sourceId, schema: "public", table: "orders", profileUpdatedAt: defaultEditTarget.profileUpdatedAt,
      key: [{ column: "id", databaseType: "int8", value: { kind: "number", value: "101" } }],
    });
    fireEvent.click(screen.getByRole("button", { name: "Read current row by key" }));
    expect(await screen.findByText("current")).toBeVisible();
    read.mockRejectedValueOnce(new Error("Read failed"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh to verify" }));
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    expect(screen.queryByText("current")).toBeNull();
    expect(screen.getByRole("button", { name: /return to draft/ })).toBeDisabled();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("preserves pre-reload original cell values for optimistic locking across reload + second edit, and supports Escape focus restore", async () => {
    const multiColTable: TableDefinition = {
      ...ordersTable,
      columns: [
        ...ordersTable.columns,
        {
          name: "status",
          ordinalPosition: 5,
          formattedType: "text",
          typeSchema: "pg_catalog",
          typeName: "text",
          nullable: true,
          defaultValue: null,
          identity: null,
          generated: false,
          comment: null,
        },
      ],
    };
    const makeFiveColResult = (noteVal: string, statusVal: string, queryId: string): QueryExecutionResult => ({
      queryId,
      columns: [
        { name: "id", databaseType: "int8" },
        { name: "note", databaseType: "text" },
        { name: "payload", databaseType: "bytea" },
        { name: "summary_gen", databaseType: "text" },
        { name: "status", databaseType: "text" },
      ],
      rows: [
        [
          { kind: "text", value: "801", truncated: false },
          { kind: "text", value: noteVal, truncated: false },
          { kind: "null" },
          { kind: "text", value: "gen", truncated: false },
          { kind: "text", value: statusVal, truncated: false },
        ],
      ],
      rowCount: 1,
      durationMs: 3,
      truncated: false,
      notices: [],
    });

    const platform = getPlatform();
    let dataReadCount = 0;
    const querySpy = vi.spyOn(platform, "executeReadonlyQuery").mockImplementation(({ sql, queryId }) => {
      if (sql.includes("pg_catalog.pg_index")) {
        return Promise.resolve({ queryId, columns: [], rows: [], rowCount: 0, durationMs: 1, truncated: false, notices: [] });
      }
      dataReadCount += 1;
      if (dataReadCount === 1) {
        return Promise.resolve(makeFiveColResult("v1-note", "v1-status", "q-initial"));
      }
      return Promise.resolve(makeFiveColResult("server-v2-note", "server-v2-status", "q-reloaded"));
    });

    const previewSpy = vi.spyOn(platform, "previewNetworkTableChanges").mockResolvedValue({
      statements: ['UPDATE "public"."orders" SET "note" = \'local-note\', "status" = \'local-status\' WHERE "id" = 801;'],
      insertCount: 0,
      updateCount: 1,
      deleteCount: 0,
    });

    renderPreview({ table: multiColTable });
    const noteCell = await screen.findByRole("cell", { name: "v1-note" });
    fireEvent.doubleClick(noteCell);

    const drawer = await screen.findByRole("region", { name: "Row Editor" });
    fireEvent.change(within(drawer).getByLabelText("note"), { target: { value: "local-note" } });

    // Trigger reload -> server returns concurrent v2 values
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(dataReadCount).toBe(2));
    expect(querySpy).toHaveBeenCalled();

    // Edit a second column on the same row after reload
    fireEvent.change(within(drawer).getByLabelText("status"), { target: { value: "local-status" } });

    // Preview SQL & Save must still carry pre-reload v1 originals for BOTH columns so optimistic locking catches the concurrent write!
    fireEvent.click(screen.getByRole("button", { name: "Preview SQL & Save" }));
    await waitFor(() => expect(previewSpy).toHaveBeenCalledTimes(1));
    expect(previewSpy.mock.calls[0][0].changes).toEqual([
      {
        kind: "update",
        key: [{ column: "id", databaseType: "int8", value: { kind: "number", value: "801" } }],
        fields: [
          {
            column: "note",
            databaseType: "text",
            value: { kind: "text", value: "local-note" },
            originalValue: { kind: "text", value: "v1-note" },
          },
          {
            column: "status",
            databaseType: "text",
            value: { kind: "text", value: "local-status" },
            originalValue: { kind: "text", value: "v1-status" },
          },
        ],
      },
    ]);

    // Dismiss preview modal, then press Escape inside the Row Editor drawer -> closes drawer and restores focus to Edit Row toggle button
    const dialog = await screen.findByRole("dialog", { name: "Preview SQL & Save Table Changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(drawer, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Row Editor" })).toBeNull();
    const editRowButton = screen.getByRole("button", { name: "Edit Row" });
    expect(editRowButton).not.toHaveAttribute("aria-controls");
  });

  it("renders environment badge in TableDataPreview header even when read-only on PROD/locked connections", async () => {
    const platform = getPlatform();
    vi.spyOn(platform, "executeReadonlyQuery").mockResolvedValue(makePageResult([], "q-ro-prod"));

    renderPreview({
      table: ordersTable,
      editTarget: { ...defaultEditTarget, environment: "production", readOnlyLock: true },
    });

    await waitFor(() => expect(screen.getByText("PROD")).toBeVisible());
    expect(screen.queryByText("RO")).toBeNull();
    expect(screen.getByText(/Read-only lock is enabled for this connection/i)).toBeVisible();
  });
});
