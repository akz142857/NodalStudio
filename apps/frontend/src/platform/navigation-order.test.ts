import { afterEach, expect, it, vi } from "vitest";
import { moveNavigationItem, normalizeNavigationOrder, readNavigationOrder } from "./navigation-order";
import { hydrateWorkspaceRecordsFromSqlite, NAVIGATION_ORDER_KEYS, NAVIGATION_ORDER_SCOPE, rehydrateWorkspaceRecordsFromSqlite, type WorkspaceRecord } from "./workspace-records";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("./desktop-invoke", () => ({ invoke }));

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  localStorage.clear();
  invoke.mockReset();
  vi.useRealTimers();
});

it("keeps failed saves during sync refreshes and retries the latest preference", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
  vi.useFakeTimers();
  invoke.mockRejectedValueOnce(new Error("SQLite busy")).mockResolvedValueOnce([orderRecord(modes)]);

  expect(moveNavigationItem("modes", modes, "code", "terminal", true)).toBe(true);
  const intended = readNavigationOrder("modes");
  await rehydrateWorkspaceRecordsFromSqlite();
  expect(readNavigationOrder("modes")).toBe(intended);
  expect(localStorage.getItem(`${NAVIGATION_ORDER_KEYS.modes}:pending`)).toBe(intended);

  invoke.mockResolvedValueOnce(null);
  await vi.advanceTimersByTimeAsync(500);
  const retry = invoke.mock.calls.at(-1);
  expect(retry?.[0]).toBe("upsert_workspace_record");
  expect(retry?.[1]).toMatchObject({ input: { payloadJson: JSON.stringify({ value: intended }) } });
  expect(localStorage.getItem(`${NAVIGATION_ORDER_KEYS.modes}:pending`)).toBeNull();
});

it("resumes a pending save on startup", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
  const pending = JSON.stringify({ items: ["sessions", "projects"], savedAt: 1 });
  localStorage.setItem(`${NAVIGATION_ORDER_KEYS.agents}:pending`, pending);
  invoke.mockResolvedValueOnce(null).mockResolvedValueOnce([]);

  await hydrateWorkspaceRecordsFromSqlite();
  expect(readNavigationOrder("agents")).toBe(pending);
  expect(localStorage.getItem(`${NAVIGATION_ORDER_KEYS.agents}:pending`)).toBeNull();
  expect(invoke.mock.calls[0][1]).toMatchObject({ input: { recordKey: "agents", payloadJson: JSON.stringify({ value: pending }) } });
});

const modes = ["code", "agents", "terminal", "explore", "database"];

function orderRecord(items: string[]): WorkspaceRecord {
  return {
    id: "fixture", entityType: "code_review_note", scopeKey: NAVIGATION_ORDER_SCOPE, recordKey: "modes",
    workspaceId: "personal", ownerId: "local", visibility: "personal", status: "open", version: 1,
    payloadJson: JSON.stringify({ value: JSON.stringify({ items, savedAt: 1 }) }),
    createdAt: "", updatedAt: "", deletedAt: null, externalRefJson: null,
  };
}

it("keeps a drop made during an older SQLite refresh and accepts a subsequent remote refresh", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
  let finishRead!: (value: WorkspaceRecord[]) => void;
  const oldSnapshot = new Promise<WorkspaceRecord[]>((resolve) => { finishRead = resolve; });
  invoke.mockReturnValueOnce(oldSnapshot).mockResolvedValueOnce(null);

  const refresh = rehydrateWorkspaceRecordsFromSqlite();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("list_workspace_records", expect.anything()));
  moveNavigationItem("modes", modes, "code", "terminal", true);
  finishRead([orderRecord(modes)]);
  await refresh;
  expect(normalizeNavigationOrder("modes", readNavigationOrder("modes")))
    .toEqual(["agents", "terminal", "code", "explore", "database", "docs"]);
  const write = invoke.mock.calls.find(([command]) => command === "upsert_workspace_record");
  expect(write?.[1]).toMatchObject({ input: { scopeKey: NAVIGATION_ORDER_SCOPE, recordKey: "modes" } });

  const remoteOrder = ["explore", "code", "agents", "terminal", "database"];
  invoke.mockResolvedValueOnce([orderRecord(remoteOrder)]);
  await rehydrateWorkspaceRecordsFromSqlite();
  expect(normalizeNavigationOrder("modes", readNavigationOrder("modes"))).toEqual([...remoteOrder, "docs"]);
});
