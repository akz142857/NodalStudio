import { invoke } from "@tauri-apps/api/core";
import { afterEach, expect, it, vi } from "vitest";
import { TauriPlatform } from "./tauri-platform";
import type { NetworkTableChangesInput } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => vi.clearAllMocks());

const input: NetworkTableChangesInput = {
  sourceId: "db", databaseType: "mySql", host: "db.invalid", port: 3306, database: "example",
  username: "tester", profileUpdatedAt: "2026-12-02T09:00:00Z", schema: "example", table: "orders",
  keyColumns: ["id"], columns: [], changes: [],
};

it.each(["failed", "rolledBack", "outcomeUnknown", "partialWritePossible"])("preserves the native table save outcome %s", async (kind) => {
  const error = { kind, message: "Specific cause", operationId: "f380aa55-a308-4514-822c-dbed77753687" };
  vi.mocked(invoke).mockRejectedValueOnce(error);
  await expect(new TauriPlatform().saveNetworkTableChanges(input)).rejects.toEqual(error);
  expect(invoke).toHaveBeenCalledWith("save_network_table_changes", { input });
});

it.each([new Error("IPC interrupted"), "older host error"])("requires verification on an untyped IPC failure", async (error) => {
  vi.mocked(invoke).mockRejectedValueOnce(error);
  await expect(new TauriPlatform().saveNetworkTableChanges(input)).rejects.toMatchObject({ kind: "outcomeUnknown" });
  expect(invoke).toHaveBeenCalledTimes(1);
});
