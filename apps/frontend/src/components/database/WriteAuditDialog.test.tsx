import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WriteAuditLogEntry } from "../../platform";
import { WriteAuditDialog } from "./WriteAuditDialog";

function entry(overrides: Partial<WriteAuditLogEntry>): WriteAuditLogEntry {
  return {
    id: "entry", sourceId: "source", executedAt: "2026-12-30T00:00:00Z", operationKind: "writeSql",
    riskLevel: "medium", summary: "SECRET summary", statementPreview: "SELECT 'SECRET'",
    rowsAffected: 0, durationMs: 2, status: "succeeded", ...overrides,
  };
}

function mount(list: (source: string) => Promise<WriteAuditLogEntry[]>, operationId?: string) {
  return render(<WriteAuditDialog sourceId="source" sourceLabel="Orders" parentId="server"
    platform={{ listWriteAuditLog: list }} operationId={operationId} onDismiss={vi.fn()} />);
}

describe("local write audit", () => {
  it("distinguishes uncertain outcomes, preserves zero and omits untrusted SQL, errors and row values", async () => {
    const { container } = mount(() => Promise.resolve([
      entry({ id: "sql" }),
      entry({ id: "edit", operationKind: "networkTableSave", status: "failed", errorMessage: "Commit outcome unknown." }),
      entry({ id: "event", operationKind: "mysqlEventDdl", status: "rolledBack", errorMessage: "SECRET error" }),
      entry({ id: "view", operationKind: "viewDdl", status: "failed", errorMessage: "Outcome unknown" }),
      entry({ id: "routine", operationKind: "routineDdl", status: "cancelled" }),
      entry({ id: "ddl", operationKind: "schemaDdl", status: "failed" }),
      entry({ id: "sqlite", operationKind: "sqliteTableSave", summary: "Table SECRET: +1 / ~2 / -3", rowsAffected: null }),
      entry({ id: "create", operationKind: "createDatabase", status: "failed", errorMessage: "SECRET error" }),
      entry({ id: "next", status: "newState" as WriteAuditLogEntry["status"] }),
      entry({ id: "batch", status: "failed", errorMessage: "Rollback incomplete; partial commit possible" }),
      entry({ id: "table", operationKind: "networkTableSave", status: "failed",
        errorMessage: "Operation failed; rollback incomplete or unconfirmed (partial write possible)." }),
      entry({ id: "SECRET", sourceId: "other" }),
    ]));
    expect(await screen.findAllByRole("listitem")).toHaveLength(11);
    expect(screen.getAllByText("Outcome unknown")).toHaveLength(3);
    expect(screen.getAllByText("Partial write possible")).toHaveLength(2);
    expect(screen.getAllByText("Rows affected 0")).toHaveLength(1);
    expect(screen.getByText("Staged +1 / ~2 / −3")).toBeVisible();
    expect(screen.getByText("Rolled back")).toBeVisible();
    expect(container.innerHTML).not.toMatch(/SECRET|SELECT/);
  });

  it("retries read errors without leaking details or substituting a different operation", async () => {
    const operationId = "00000000-0000-0000-0000-000000000000";
    const list = vi.fn().mockRejectedValueOnce(new Error("SECRET"))
      .mockResolvedValueOnce([entry({ summary: "Other · 00000000-0000-0000-0000-000000000001" })])
      .mockResolvedValueOnce([entry({ id: operationId })]);
    mount(list, operationId);
    expect(await screen.findByRole("alert")).not.toHaveTextContent("SECRET");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/No matching record/)).toBeVisible();
    expect(screen.queryByText("Succeeded")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Succeeded")).toBeVisible();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("drops late responses when switching to the parent server", async () => {
    let finish!: (rows: WriteAuditLogEntry[]) => void;
    const list = vi.fn().mockImplementationOnce(() => new Promise((done) => { finish = done; }))
      .mockResolvedValueOnce([entry({ id: "new", sourceId: "server", operationKind: "createDatabase" })]);
    mount(list);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "server" } });
    expect(await screen.findByText("Database creation")).toBeVisible();
    await act(() => { finish([entry({ id: "old" })]); return Promise.resolve(); });
    expect(screen.queryByText("old")).toBeNull();
    expect(list).toHaveBeenLastCalledWith("server", 500);
  });
});
