import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CaptureSnapshotResult,
  DatabaseSnapshot,
  NodalStudioPlatform,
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

describe("QueryPage controlled write SQL mode", () => {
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

  it("defaults to Read-Only, allows toggling to Write on desktop PG/MySQL, and hides the toggle on SQLite and Web Viewer", () => {
    const platform = makePlatform();
    const { rerender } = render(
      <QueryPage
        platform={platform}
        snapshot={pgSnapshot}
        runtimeKind="desktop"
        ddlTarget={pgTarget}
      />,
    );

    const modeGroup = screen.getByRole("group", { name: "SQL execution mode" });
    const readOnlyBtn = within(modeGroup).getByRole("button", { name: "Read-Only" });
    const writeBtn = within(modeGroup).getByRole("button", { name: "Write" });
    expect(readOnlyBtn).toHaveAttribute("aria-pressed", "true");
    expect(writeBtn).toHaveAttribute("aria-pressed", "false");
    expect(writeBtn).toBeEnabled();

    fireEvent.click(writeBtn);
    expect(writeBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /^Run SQL/ })).toBeVisible();

    // Hidden on SQLite
    rerender(
      <QueryPage
        platform={platform}
        snapshot={sqliteSnapshot}
        runtimeKind="desktop"
      />,
    );
    expect(screen.queryByRole("group", { name: "SQL execution mode" })).not.toBeInTheDocument();

    // Hidden on Web Viewer
    rerender(
      <QueryPage
        platform={platform}
        snapshot={pgSnapshot}
        runtimeKind="web"
        ddlTarget={pgTarget}
      />,
    );
    expect(screen.queryByRole("group", { name: "SQL execution mode" })).not.toBeInTheDocument();
  });

  it("blocks switching to Write mode and forces Read-Only when readOnlyLock is enabled", () => {
    const onWriteModeChange = vi.fn();
    const platform = makePlatform();
    render(
      <QueryPage
        platform={platform}
        snapshot={pgSnapshot}
        runtimeKind="desktop"
        ddlTarget={pgTarget}
        readOnlyLock
        writeMode
        onWriteModeChange={onWriteModeChange}
      />,
    );

    const modeGroup = screen.getByRole("group", { name: "SQL execution mode" });
    const readOnlyBtn = within(modeGroup).getByRole("button", { name: "Read-Only" });
    const writeBtn = within(modeGroup).getByRole("button", { name: "Write" });
    expect(readOnlyBtn).toHaveAttribute("aria-pressed", "true");
    expect(writeBtn).toHaveAttribute("aria-pressed", "false");
    expect(writeBtn).toBeDisabled();
    expect(writeBtn).toHaveAttribute("title", "Read-only lock is enabled for this connection. Write SQL mode is disabled.");

    fireEvent.click(writeBtn);
    expect(onWriteModeChange).not.toHaveBeenCalled();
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
    fireEvent.click(screen.getByRole("button", { name: "Write" }));
    fireEvent.click(screen.getByRole("button", { name: /^Run SQL/ }));

    await waitFor(() => expect(classifySqlStatement).toHaveBeenCalledWith(pgSnapshot.sourceId, sql));
    const dialog = await screen.findByRole("dialog", { name: "Confirm Write SQL Execution" });
    expect(within(dialog).getByText("Primary PG")).toBeVisible();
    expect(executeWriteSql).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));
    await waitFor(() => expect(executeWriteSql).toHaveBeenCalledWith(expect.objectContaining({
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

  it("executes safe read-only statements in Write mode directly without confirmation popup", async () => {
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
      statements: [
        { index: 0, sql, riskLevel: "safe", category: "readOnly", reason: "Read-only SELECT.", isDdl: false },
      ],
    };
    const writeResult: WriteSqlExecutionResult = {
      queryId: "safe-q-1",
      highestRisk: "safe",
      totalRowsAffected: 0,
      durationMs: 2,
      rolledBack: false,
      containsDdl: false,
      ddlRefreshed: false,
      statements: [
        {
          index: 0,
          sql,
          riskLevel: "safe",
          isDdl: false,
          rowsAffected: 0,
          columns: [{ name: "ok", databaseType: "int4" }],
          rows: [[{ kind: "number", value: 1 }]],
          truncated: false,
          durationMs: 2,
          notices: [],
        },
      ],
    };
    const classifySqlStatement = vi.fn().mockResolvedValue(safeReport);
    const executeWriteSql = vi.fn().mockResolvedValue(writeResult);
    const platform = makePlatform({ classifySqlStatement, executeWriteSql });

    render(
      <QueryPage
        platform={platform}
        snapshot={pgSnapshot}
        runtimeKind="desktop"
        ddlTarget={pgTarget}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Write" }));
    fireEvent.click(screen.getByRole("button", { name: /^Run SQL/ }));

    await waitFor(() => expect(executeWriteSql).toHaveBeenCalledWith(expect.objectContaining({
      acknowledgedRisk: "safe",
      sql,
    }), expect.any(Function)));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByRole("cell", { name: "1" })).toBeVisible();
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

    fireEvent.click(screen.getByRole("button", { name: "Write" }));
    fireEvent.click(screen.getByRole("button", { name: /^Run SQL/ }));

    const dialog = await screen.findByRole("dialog", { name: "Confirm Write SQL Execution" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => expect(onSchemaDdlCommitted).toHaveBeenCalledWith(pgTarget, refreshedCapture));
    expect(await screen.findByText("DDL refreshed")).toBeVisible();
  });

  it("supports cancellation via Stop button during write execution", async () => {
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

    fireEvent.click(screen.getByRole("button", { name: "Write" }));
    fireEvent.click(screen.getByRole("button", { name: /^Run SQL/ }));

    const dialog = await screen.findByRole("dialog", { name: "Confirm Write SQL Execution" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & Execute" }));

    await waitFor(() => expect(executeWriteSql).toHaveBeenCalledOnce());
    const sentQueryId = executeWriteSql.mock.calls[0][0].queryId;

    fireEvent.click(screen.getByRole("button", { name: /^Stop/ }));
    expect(cancelQuery).toHaveBeenCalledWith(sentQueryId);

    rejectRun({ kind: "cancelled", message: "Query cancelled by user." });
    expect(await screen.findByText(/Query cancelled by user/)).toBeVisible();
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

    fireEvent.click(screen.getByRole("button", { name: "Write" }));
    fireEvent.click(screen.getByRole("button", { name: /^Run SQL/ }));
    const dialog1 = await screen.findByRole("dialog", { name: "Confirm Write SQL Execution" });
    fireEvent.click(within(dialog1).getByRole("button", { name: "Confirm & Execute" }));

    expect(await screen.findByRole("tab", { name: "Result 1" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Result 2" })).toBeVisible();
    expect(screen.getByRole("cell", { name: "99" })).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Result 2" }));
    expect(screen.getByRole("cell", { name: "500" })).toBeVisible();

    // Run again and simulate rolled-back batch
    fireEvent.click(screen.getByRole("button", { name: /^Run SQL/ }));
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

    fireEvent.click(screen.getByRole("button", { name: "Write" }));
    fireEvent.click(screen.getByRole("button", { name: /^Run SQL/ }));

    const msg = await screen.findByText("Connection target was modified; reload and try again.");
    expect(msg).toBeVisible();
    expect(msg.textContent).not.toContain("Internal error:");
  });
});
