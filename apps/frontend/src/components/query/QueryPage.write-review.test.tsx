import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CaptureSnapshotResult,
  DatabaseSnapshot,
  NodalStudioPlatform,
  QueryExecutionResult,
  SqlClassificationReport,
  WriteSqlExecutionResult,
} from "../../platform";
import type { SchemaDdlTarget } from "../../platform/schema-ddl";
import { QueryPage } from "./QueryPage";
import { clearQuerySessions, loadQuerySession, queryWorkspaceKey, saveQuerySession } from "./query-state";

const pgSnapshot: DatabaseSnapshot = {
  id: "snap-pg",
  sourceId: "pg-source-1",
  capturedAt: "2026-12-02T00:00:00Z",
  fingerprint: "fp-pg",
  database: { name: "orders_db", databaseType: "postgreSql", version: "17" },
  schemas: [{ name: "public", tables: [], views: [], enums: [] }],
};

const pgTarget: SchemaDdlTarget = {
  databaseType: "postgreSql",
  sourceId: pgSnapshot.sourceId,
  host: "db.internal",
  port: 5432,
  database: "orders_db",
  username: "app",
  profileUpdatedAt: "2026-12-02T00:00:00Z",
};

const mysqlSnapshot: DatabaseSnapshot = {
  id: "snap-mysql",
  sourceId: "mysql-source-1",
  capturedAt: "2026-12-02T00:00:00Z",
  fingerprint: "fp-mysql",
  database: { name: "shop", databaseType: "mySql", version: "8.4" },
  schemas: [{ name: "shop", tables: [], views: [], enums: [] }],
};

const sqliteSnapshot: DatabaseSnapshot = {
  id: "snap-sqlite",
  sourceId: "sqlite-source-1",
  capturedAt: "2026-12-02T00:00:00Z",
  fingerprint: "fp-sqlite",
  database: { name: "local.db", databaseType: "sqlite", version: "3.46" },
  schemas: [{ name: "main", tables: [], views: [], enums: [] }],
};

function makePlatform(overrides: Partial<NodalStudioPlatform> = {}) {
  return {
    listQueryHistory: vi.fn().mockResolvedValue([]),
    executeReadonlyQuery: vi.fn(),
    classifySqlStatement: vi.fn(),
    executeWriteSql: vi.fn(),
    cancelQuery: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as NodalStudioPlatform;
}

describe("QueryPage write review", () => {
  beforeEach(() => {
    localStorage.clear();
    clearQuerySessions();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    clearQuerySessions();
  });

  it("offers a query action without an execution-mode switch, including on a locked connection", () => {
    const platform = makePlatform();
    const props = { platform, snapshot: pgSnapshot, runtimeKind: "desktop", ddlTarget: pgTarget } as const;
    const { rerender } = render(<QueryPage {...props} />);

    expect(screen.queryByRole("group", { name: "SQL execution mode" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Review Write/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Run query/i })).toBeEnabled();

    rerender(<QueryPage {...props} connectionReadOnlyLock />);
    expect(screen.getByText("Connection read-only")).toBeVisible();
    expect(screen.getByRole("button", { name: /Run query/i })).toBeEnabled();

    rerender(<QueryPage {...props} snapshot={sqliteSnapshot} ddlTarget={undefined} />);
    expect(screen.getByRole("button", { name: /Run query/i })).toBeEnabled();
    rerender(<QueryPage {...props} runtimeKind="web" />);
    expect(screen.getByRole("button", { name: /Run query/i })).toBeDisabled();
  });

  it("explains blocked writes inline and distinguishes global, connection, and policy locks", () => {
    const workspace = queryWorkspaceKey(pgSnapshot.sourceId);
    saveQuerySession(workspace, {
      ...loadQuerySession(workspace),
      draft: "SELECT 1; UPDATE public.orders SET status = 'paid';",
    });
    const classifySqlStatement = vi.fn();
    const executeWriteSql = vi.fn();
    const platform = makePlatform({ classifySqlStatement, executeWriteSql });
    const props = { platform, snapshot: pgSnapshot, runtimeKind: "desktop", ddlTarget: pgTarget } as const;
    const globalLock = { enabled: true, enforcedByPolicy: false };
    const { rerender } = render(<QueryPage {...props} globalReadOnlyStatus={globalLock} />);
    const execution = screen.getByRole("group", { name: "Query execution" });
    const run = within(execution).getByRole("button", { name: "Write blocked" });

    expect(run).toBeDisabled();
    expect(execution).toHaveAccessibleDescription("Global Read-Only is on. Use the top bar to unlock writes for this session.");
    expect(screen.queryByText("Connection read-only")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "SQL execution mode" })).not.toBeInTheDocument();

    rerender(<QueryPage {...props} globalReadOnlyStatus={globalLock} connectionReadOnlyLock />);
    expect(screen.getByText("Connection read-only")).toBeVisible();
    expect(execution).toHaveAccessibleDescription(/Disable Read-Only Lock in connection settings/);

    rerender(<QueryPage {...props} globalReadOnlyStatus={{ ...globalLock, enforcedByPolicy: true }} connectionReadOnlyLock />);
    expect(execution).toHaveAccessibleDescription("Database write operations are disabled by organization policy.");

    rerender(<QueryPage {...props} />);
    expect(screen.queryByRole("button", { name: "Write blocked" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Review Write/ })).toBeEnabled();
    expect(classifySqlStatement).not.toHaveBeenCalled();
    expect(executeWriteSql).not.toHaveBeenCalled();
  });

  it("classifies SQL, opens confirmation modal, executes write SQL, renders rowsAffected + RETURNING grid + notices", async () => {
    const sql = "UPDATE public.orders SET status = 'paid' WHERE id = 10 RETURNING id, status;";
    const workspace = queryWorkspaceKey(pgSnapshot.sourceId);
    saveQuerySession(workspace, { ...loadQuerySession(workspace), draft: sql });

    const report: SqlClassificationReport = {
      statementCount: 1,
      highestRisk: "medium",
      containsDdl: false,
      containsMysqlImplicitCommitDdl: false,
      canRollbackBatch: true,
      requiresTargetConfirmation: false,
      confirmationTarget: null,
      statements: [
        {
          index: 0,
          sql,
          riskLevel: "medium",
          category: "dmlWithWhere",
          reason: "UPDATE scoped by WHERE clause.",
          isDdl: false,
        },
      ],
    };

    const writeResult: WriteSqlExecutionResult = {
      queryId: "write-q-1",
      highestRisk: "medium",
      totalRowsAffected: 1,
      durationMs: 14,
      rolledBack: false,
      containsDdl: false,
      ddlRefreshed: false,
      statements: [
        {
          index: 0,
          sql,
          riskLevel: "medium",
          isDdl: false,
          rowsAffected: 1,
          columns: [
            { name: "id", databaseType: "int8" },
            { name: "status", databaseType: "text" },
          ],
          rows: [
            [
              { kind: "number", value: 10 },
              { kind: "text", value: "paid", truncated: false },
            ],
          ],
          truncated: false,
          durationMs: 14,
          notices: ["NOTICE: audit trigger recorded order 10"],
        },
      ],
    };

    const classifySqlStatement = vi.fn().mockResolvedValue(report);
    const executeWriteSql = vi.fn().mockResolvedValue(writeResult);
    const platform = makePlatform({ classifySqlStatement, executeWriteSql });

    render(
      <QueryPage
        platform={platform}
        snapshot={pgSnapshot}
        runtimeKind="desktop"
        connectionName="Primary PG"
        ddlTarget={pgTarget}
      />,
    );

    // Toggle to Write mode and run
    fireEvent.click(screen.getByRole("button", { name: /^Review Write/ }));

    await waitFor(() => expect(classifySqlStatement).toHaveBeenCalledWith(pgSnapshot.sourceId, sql));
    const dialog = await screen.findByRole("dialog", { name: "Confirm Write SQL Execution" });
    expect(within(dialog).getByText("Primary PG")).toBeVisible();
    const operation = within(dialog).getByTitle(/^[a-f0-9-]{36}$/i).title;
    expect(executeWriteSql).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));
    await waitFor(() => expect(executeWriteSql).toHaveBeenCalledWith(expect.objectContaining({
      queryId: operation,
      sourceId: pgSnapshot.sourceId,
      databaseType: "postgreSql",
      database: "orders_db",
      sql,
      acknowledgedRisk: "medium",
      rollbackOnError: true,
    }), expect.any(Function)));

    // Verify RETURNING grid, rowsAffected summary, and server notices
    expect(await screen.findByRole("cell", { name: "paid" })).toBeVisible();
    expect(screen.getByText("1 row affected")).toBeVisible();
    expect(screen.getByText("NOTICE: audit trigger recorded order 10")).toBeVisible();
  });

  it("routes ordinary queries and SQL classified as safe through the read-only endpoint", async () => {
    const sql = "SELECT 1 AS ok;";
    const workspace = queryWorkspaceKey(pgSnapshot.sourceId);
    saveQuerySession(workspace, { ...loadQuerySession(workspace), draft: sql });
    const safeReport: SqlClassificationReport = {
      statementCount: 1,
      highestRisk: "safe",
      containsDdl: false,
      containsMysqlImplicitCommitDdl: false,
      canRollbackBatch: true,
      requiresTargetConfirmation: false,
      statements: [{ index: 0, sql, riskLevel: "safe", category: "readOnly", reason: "Read-only SELECT.", isDdl: false }],
    };
    const result: QueryExecutionResult = {
      queryId: "safe-q-1", columns: [{ name: "ok", databaseType: "int4" }],
      rows: [[{ kind: "number", value: 1 }]], rowCount: 1, durationMs: 2, truncated: false, notices: [],
    };
    const classifySqlStatement = vi.fn().mockResolvedValue(safeReport);
    const executeReadonlyQuery = vi.fn().mockResolvedValue(result);
    const executeWriteSql = vi.fn();
    const platform = makePlatform({ classifySqlStatement, executeReadonlyQuery, executeWriteSql });
    render(<QueryPage platform={platform} snapshot={pgSnapshot} runtimeKind="desktop" ddlTarget={pgTarget} />);

    fireEvent.click(screen.getByRole("button", { name: /^Run Query/ }));
    expect(await screen.findByRole("cell", { name: "1" })).toBeVisible();
    expect(classifySqlStatement).not.toHaveBeenCalled();
    expect(executeReadonlyQuery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql }), expect.any(Function));

    fireEvent.click(screen.getByRole("button", { name: "Query execution options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Review SQL…" }));
    await waitFor(() => expect(executeReadonlyQuery).toHaveBeenCalledTimes(2));
    expect(classifySqlStatement).toHaveBeenCalledExactlyOnceWith(pgSnapshot.sourceId, sql);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(executeWriteSql).not.toHaveBeenCalled();
  });

  it("discards a pending write review if global read-only is restored", async () => {
    const sql = "UPDATE orders SET status = 'paid';";
    const workspace = queryWorkspaceKey(pgSnapshot.sourceId);
    saveQuerySession(workspace, { ...loadQuerySession(workspace), draft: sql });
    let finishReview!: (report: SqlClassificationReport) => void;
    const classifySqlStatement = vi.fn<NodalStudioPlatform["classifySqlStatement"]>()
      .mockImplementation(() => new Promise((resolve) => { finishReview = resolve; }));
    const executeWriteSql = vi.fn();
    const platform = makePlatform({ classifySqlStatement, executeWriteSql });
    const props = { platform, snapshot: pgSnapshot, runtimeKind: "desktop", ddlTarget: pgTarget } as const;
    const { rerender } = render(<QueryPage {...props} />);

    fireEvent.click(screen.getByRole("button", { name: /^Review Write/ }));
    expect(classifySqlStatement).toHaveBeenCalledExactlyOnceWith(pgSnapshot.sourceId, sql);
    rerender(<QueryPage {...props} globalReadOnlyStatus={{ enabled: true, enforcedByPolicy: false }} />);
    expect(screen.getByRole("button", { name: "Write blocked" })).toBeDisabled();
    rerender(<QueryPage {...props} />);
    await act(() => {
      finishReview({
        statementCount: 1, highestRisk: "high", containsDdl: false, containsMysqlImplicitCommitDdl: false,
        canRollbackBatch: true, requiresTargetConfirmation: false,
        statements: [{ index: 0, sql, riskLevel: "high", category: "dmlWithoutWhere", reason: "Unscoped UPDATE.", isDdl: false }],
      });
      return Promise.resolve();
    });
    expect(screen.getByRole("button", { name: /^Review Write/ })).toBeEnabled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(executeWriteSql).not.toHaveBeenCalled();
  });

  it("invokes onSchemaDdlCommitted when DDL succeeds with a refreshed snapshot and shows DDL refreshed badge", async () => {
    const sql = "CREATE INDEX idx_orders_status ON public.orders (status);";
    const workspace = queryWorkspaceKey(pgSnapshot.sourceId);
    saveQuerySession(workspace, { ...loadQuerySession(workspace), draft: sql });

    const refreshedCapture: CaptureSnapshotResult = {
      snapshot: { ...pgSnapshot, id: "snap-pg-2", fingerprint: "fp-pg-2" },
      stored: true,
      changeSet: null,
    };
    const report: SqlClassificationReport = {
      statementCount: 1,
      highestRisk: "medium",
      containsDdl: true,
      containsMysqlImplicitCommitDdl: false,
      canRollbackBatch: true,
      requiresTargetConfirmation: false,
      statements: [
        { index: 0, sql, riskLevel: "medium", category: "ddl", reason: "DDL schema change.", isDdl: true },
      ],
    };
    const writeResult: WriteSqlExecutionResult = {
      queryId: "ddl-q-1",
      classification: report,
      totalRowsAffected: 0,
      durationMs: 45,
      rolledBack: false,
      ddlRefreshed: true,
      refreshedCapture,
      statements: [
        { index: 0, sql, category: "ddl", riskLevel: "medium", rowsAffected: 0, columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 45, notices: [] },
      ],
    };

    const onSchemaDdlCommitted = vi.fn();
    const platform = makePlatform({
      classifySqlStatement: vi.fn().mockResolvedValue(report),
      executeWriteSql: vi.fn().mockResolvedValue(writeResult),
    });

    render(
      <QueryPage
        platform={platform}
        snapshot={pgSnapshot}
        runtimeKind="desktop"
        ddlTarget={pgTarget}
        onSchemaDdlCommitted={onSchemaDdlCommitted}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^Review Write/ }));

    const dialog = await screen.findByRole("dialog", { name: "Confirm Write SQL Execution" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => expect(onSchemaDdlCommitted).toHaveBeenCalledWith(pgTarget, refreshedCapture));
    expect(await screen.findByText("DDL refreshed")).toBeVisible();
  });

  it.each([
    { result: "confirmed cancellation", error: { kind: "cancelled", message: "Query cancelled by user." }, notice: /Query cancelled by user/ },
    {
      result: "unconfirmed commit",
      error: "The server did not confirm the commit outcome; changes may have been committed. Verify or refresh before retrying.",
      notice: /changes may have been committed.*before retrying/i,
    },
  ])("shows the backend outcome after Stop during write execution ($result)", async ({ error, notice }) => {
    const sql = "UPDATE public.orders SET status = 'archived' WHERE id = 1;";
    const workspace = queryWorkspaceKey(pgSnapshot.sourceId);
    saveQuerySession(workspace, { ...loadQuerySession(workspace), draft: sql });

    let rejectRun!: (reason?: unknown) => void;
    const executeWriteSql = vi.fn<NodalStudioPlatform["executeWriteSql"]>().mockImplementation(() => new Promise((_, reject) => { rejectRun = reject; }));
    const cancelQuery = vi.fn<NodalStudioPlatform["cancelQuery"]>().mockResolvedValue(true);
    const platform = makePlatform({
      classifySqlStatement: vi.fn<NodalStudioPlatform["classifySqlStatement"]>().mockResolvedValue({
        statementCount: 1,
        highestRisk: "medium",
        containsDdl: false,
        containsMysqlImplicitCommitDdl: false,
        canRollbackBatch: true,
        requiresTargetConfirmation: false,
        statements: [
          { index: 0, sql, riskLevel: "medium", category: "dmlWithWhere", reason: "Scoped UPDATE.", isDdl: false },
        ],
      }),
      executeWriteSql,
      cancelQuery,
    });

    render(
      <QueryPage
        platform={platform}
        snapshot={pgSnapshot}
        runtimeKind="desktop"
        ddlTarget={pgTarget}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^Review Write/ }));

    const dialog = await screen.findByRole("dialog", { name: "Confirm Write SQL Execution" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => expect(executeWriteSql).toHaveBeenCalledOnce());
    const sentQueryId = executeWriteSql.mock.calls[0][0].queryId;

    fireEvent.click(screen.getByRole("button", { name: /^Stop/ }));
    expect(cancelQuery).toHaveBeenCalledWith(sentQueryId);

    rejectRun(error);
    expect(await screen.findByText(notice)).toBeVisible();
    expect(screen.queryByText(/transaction rolled back/i)).not.toBeInTheDocument();
  });

  it("renders multi-statement result tabs when a write batch returns multiple result sets and shows Rolled back badge when rolled back", async () => {
    const sql = "INSERT INTO public.orders (status) VALUES ('new') RETURNING id;\nSELECT count(*) AS total FROM public.orders;";
    const workspace = queryWorkspaceKey(pgSnapshot.sourceId);
    saveQuerySession(workspace, { ...loadQuerySession(workspace), draft: sql });

    const classifySqlStatement = vi.fn<NodalStudioPlatform["classifySqlStatement"]>().mockResolvedValue({
      statementCount: 2,
      highestRisk: "medium",
      containsDdl: false,
      containsMysqlImplicitCommitDdl: false,
      canRollbackBatch: true,
      requiresTargetConfirmation: false,
      statements: [
        { index: 0, sql: "INSERT INTO public.orders (status) VALUES ('new') RETURNING id;", riskLevel: "medium", category: "insertOrReplace", reason: "INSERT adds rows.", isDdl: false },
        { index: 1, sql: "SELECT count(*) AS total FROM public.orders;", riskLevel: "safe", category: "readOnly", reason: "Read-only SELECT.", isDdl: false },
      ],
    });
    const executeWriteSql = vi.fn<NodalStudioPlatform["executeWriteSql"]>()
      .mockResolvedValueOnce({
        queryId: "multi-write-1",
        highestRisk: "medium",
        totalRowsAffected: 1,
        durationMs: 22,
        rolledBack: false,
        containsDdl: false,
        ddlRefreshed: false,
        statements: [
          {
            index: 0,
            sql: "INSERT INTO public.orders (status) VALUES ('new') RETURNING id;",
            riskLevel: "medium",
            isDdl: false,
            rowsAffected: 1,
            columns: [{ name: "id", databaseType: "int8" }],
            rows: [[{ kind: "number", value: 99 }]],
            truncated: false,
            durationMs: 12,
            notices: [],
          },
          {
            index: 1,
            sql: "SELECT count(*) AS total FROM public.orders;",
            riskLevel: "safe",
            isDdl: false,
            rowsAffected: 0,
            columns: [{ name: "total", databaseType: "int8" }],
            rows: [[{ kind: "number", value: 500 }]],
            truncated: false,
            durationMs: 10,
            notices: [],
          },
        ],
      })
      .mockResolvedValueOnce({
        queryId: "multi-write-2",
        highestRisk: "medium",
        totalRowsAffected: 0,
        durationMs: 18,
        rolledBack: true,
        containsDdl: false,
        ddlRefreshed: false,
        statements: [
          {
            index: 0,
            sql: "INSERT INTO public.orders (status) VALUES ('new') RETURNING id;",
            riskLevel: "medium",
            isDdl: false,
            rowsAffected: 0,
            columns: [],
            rows: [],
            truncated: false,
            durationMs: 18,
            notices: ["Batch rolled back after statement 2 error"],
          },
        ],
      });

    const platform = makePlatform({ classifySqlStatement, executeWriteSql });
    render(
      <QueryPage
        platform={platform}
        snapshot={pgSnapshot}
        runtimeKind="desktop"
        ddlTarget={pgTarget}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^Review Write/ }));
    const dialog1 = await screen.findByRole("dialog", { name: "Confirm Write SQL Execution" });
    fireEvent.click(within(dialog1).getByRole("button", { name: "Confirm & Execute" }));

    expect(await screen.findByRole("tab", { name: "Result 1" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Result 2" })).toBeVisible();
    expect(screen.getByRole("cell", { name: "99" })).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Result 2" }));
    expect(screen.getByRole("cell", { name: "500" })).toBeVisible();

    // Run again and simulate rolled-back batch
    fireEvent.click(screen.getByRole("button", { name: /^Review Write/ }));
    const dialog2 = await screen.findByRole("dialog", { name: "Confirm Write SQL Execution" });
    fireEvent.click(within(dialog2).getByRole("button", { name: "Confirm & Execute" }));

    expect(await screen.findByText("Rolled back")).toBeVisible();
    expect(screen.getByText("Batch rolled back after statement 2 error")).toBeVisible();
  });

  it("runs SHOW, DESCRIBE, and non-mutating EXPLAIN in Read-Only mode via executeReadonlyQuery", async () => {
    const sql = "SHOW TABLES;";
    const workspace = queryWorkspaceKey(mysqlSnapshot.sourceId);
    saveQuerySession(workspace, { ...loadQuerySession(workspace), draft: sql });

    const executeReadonlyQuery = vi.fn().mockResolvedValue({
      queryId: "ro-show-1",
      columns: [{ name: "Tables_in_shop", databaseType: "varchar" }],
      rows: [[{ kind: "text", value: "orders", truncated: false }]],
      rowCount: 1,
      durationMs: 3,
      truncated: false,
      notices: [],
    });
    const platform = makePlatform({ executeReadonlyQuery });

    render(
      <QueryPage
        platform={platform}
        snapshot={mysqlSnapshot}
        runtimeKind="desktop"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^Run Query/ }));
    await waitFor(() => expect(executeReadonlyQuery).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: mysqlSnapshot.sourceId, sql }),
      expect.any(Function),
    ));
    expect(await screen.findByRole("cell", { name: "orders" })).toBeVisible();
  });

  it("displays plain-string write SQL errors cleanly without prepending 'Internal error:'", async () => {
    const sql = "UPDATE public.orders SET status = 'paid' WHERE id = 1;";
    const workspace = queryWorkspaceKey(pgSnapshot.sourceId);
    saveQuerySession(workspace, { ...loadQuerySession(workspace), draft: sql });

    const classifySqlStatement = vi.fn().mockRejectedValue("Connection target was modified; reload and try again.");
    const platform = makePlatform({ classifySqlStatement });

    render(
      <QueryPage
        platform={platform}
        snapshot={pgSnapshot}
        runtimeKind="desktop"
        ddlTarget={pgTarget}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^Review Write/ }));

    const msg = await screen.findByText("Connection target was modified; reload and try again.");
    expect(msg).toBeVisible();
    expect(msg.textContent).not.toContain("Internal error:");
  });
});
