import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodalStudioPlatform } from "../platform";
import { WebPlatform } from "../platform/web-platform";
import { reportSnapshot } from "../test/schema-report-fixture";
import { QueryPage } from "./query/QueryPage";
import { queryWorkspaceKey, saveQuerySession } from "./query/query-state";
import { SqliteTableWorkspace } from "./SqliteTableWorkspace";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("ConnectionSafetyGuards", () => {
  it("disables SQLite row editing, inserting, deleting, and saving when readOnlyLock is enabled", async () => {
    const saveSqliteTable = vi.fn().mockResolvedValue(undefined);
    const loadSqliteTable = vi.fn().mockResolvedValue({
      version: "v1",
      columns: [
        { name: "id", declaredType: "INTEGER", generated: false, primaryKey: true },
        { name: "email", declaredType: "TEXT", generated: false, primaryKey: false },
      ],
      rows: [
        {
          identity: { kind: "primaryKey", key: [{ kind: "integer", value: "1" }] },
          cells: [{ kind: "integer", value: "1" }, { kind: "text", value: "alice@example.com" }],
        },
      ],
      nextOffset: null,
    });
    const platform = { loadSqliteTable, saveSqliteTable } as unknown as NodalStudioPlatform;

    render(
      <QueryClientProvider client={new QueryClient()}>
        <SqliteTableWorkspace
          platform={platform}
          target={{ sourceId: "sqlite-prod", table: "users" }}
          binding="/tmp/prod.sqlite"
          activeTable
          readOnlyLock
          panelWidth={320}
          onPanelWidthChange={() => {}}
        />
      </QueryClientProvider>,
    );

    await screen.findByRole("cell", { name: "alice@example.com" });
    expect(screen.getByText("Read-only locked")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Read-only lock is enabled for this connection. Table editing and saving are disabled.",
    );
    const editButton = screen.getByRole("button", { name: "Edit data" });
    expect(editButton).toBeDisabled();
    expect(editButton).toHaveAttribute(
      "title",
      "Read-only lock is enabled for this connection. Table editing and saving are disabled.",
    );
    expect(screen.getByRole("button", { name: "Add row" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete row" })).toBeDisabled();
    expect(saveSqliteTable).not.toHaveBeenCalled();
  });

  it("shows PROD and RO badges in QueryPage and blocks DDL execution when readOnlyLock is enabled", () => {
    const executeSchemaDdl = vi.fn();
    const listQueryHistory = vi.fn().mockResolvedValue([]);
    const platform = { executeSchemaDdl, listQueryHistory } as unknown as NodalStudioPlatform;

    saveQuerySession(queryWorkspaceKey(reportSnapshot.sourceId), {
      draft: "CREATE TABLE audit_test (id INT PRIMARY KEY);",
      rowLimit: 100,
      activeTab: "results",
      outputCollapsed: false,
      resultHeight: 260,
      outputResized: false,
    });

    render(
      <QueryPage
        platform={platform}
        snapshot={reportSnapshot}
        runtimeKind="desktop"
        connectionEnvironment="production"
        readOnlyLock
        ddlTarget={{
          databaseType: "postgreSql",
          sourceId: reportSnapshot.sourceId,
          host: "prod.db.internal",
          port: 5432,
          database: reportSnapshot.database.name,
          username: "readonly",
          profileUpdatedAt: "2026-12-02T00:00:00Z",
        }}
      />,
    );

    const toolbar = screen.getByRole("region", { name: "Query workspace" });
    expect(within(toolbar).getByText("PROD")).toBeVisible();
    expect(within(toolbar).getByText("RO")).toBeVisible();
    expect(within(toolbar).getByText("Read-only locked")).toBeVisible();

    const runButton = screen.getByRole("button", { name: /Check SQL/ });
    expect(runButton).toBeDisabled();
    expect(runButton).toHaveAttribute(
      "title",
      "Read-only lock is enabled for this connection. Schema DDL changes are disabled.",
    );

    fireEvent.click(runButton);
    expect(executeSchemaDdl).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("returns empty defaults for WebPlatform write audit APIs", async () => {
    const webPlatform: NodalStudioPlatform = new WebPlatform();
    await expect(webPlatform.listWriteAuditLog("source-1", 50)).resolves.toEqual([]);
    await expect(webPlatform.clearWriteAuditLog("source-1")).resolves.toBe(0);
  });
});
