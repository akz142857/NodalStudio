import { createElement, type ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: tauriMocks.isTauri,
  invoke: tauriMocks.invoke,
}));

import {
  clearSemanticIndex,
  DEFAULT_SEMANTIC_STATUS,
  getSemanticIndexStatus,
  LocalSemanticEnabled,
  resetSemanticSyncState,
  SEMANTIC_RECALL_DEBOUNCE_MS,
  subscribeSemanticStatus,
  syncSemanticIndex,
  useSemanticRecall,
  type SemanticIndexStatus,
  type SemanticRecallHit,
  type SemanticSyncResult,
} from "./local-semantic";

function semanticWrapper(enabled: boolean) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(LocalSemanticEnabled.Provider, { value: enabled }, children);
  };
}

afterEach(() => {
  cleanup();
  resetSemanticSyncState();
  tauriMocks.isTauri.mockReset();
  tauriMocks.isTauri.mockReturnValue(false);
  tauriMocks.invoke.mockReset();
  vi.useRealTimers();
});

describe("local-semantic", () => {
  it("guards all operations in Web mode and never writes to localStorage", async () => {
    vi.useFakeTimers();
    tauriMocks.isTauri.mockReturnValue(false);
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    try {
      await expect(getSemanticIndexStatus()).resolves.toEqual(DEFAULT_SEMANTIC_STATUS);
      await expect(syncSemanticIndex("src-1", "snap-1")).resolves.toBeUndefined();
      await expect(clearSemanticIndex()).resolves.toEqual(DEFAULT_SEMANTIC_STATUS);

      const { result } = renderHook(
        () => useSemanticRecall("src-1", "snap-1", "达人商品", true),
        { wrapper: semanticWrapper(true) },
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SEMANTIC_RECALL_DEBOUNCE_MS + 20);
      });
      expect(result.current).toEqual([]);
      expect(tauriMocks.invoke).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("deduplicates syncSemanticIndex by (sourceId, snapshotId), retries after errors, and re-syncs after reset/clear", async () => {
    tauriMocks.isTauri.mockReturnValue(true);
    const statusListener = vi.fn();
    const unsubscribe = subscribeSemanticStatus(statusListener);
    try {
      let resolveFirst!: (value: SemanticSyncResult) => void;
      tauriMocks.invoke.mockImplementationOnce(
        () => new Promise<SemanticSyncResult>((resolve) => { resolveFirst = resolve; }),
      );

      const first = syncSemanticIndex("src-1", "snap-1");
      const duplicate = syncSemanticIndex("src-1", "snap-1");
      expect(tauriMocks.invoke).toHaveBeenCalledTimes(1);
      expect(tauriMocks.invoke).toHaveBeenCalledWith("semantic_index_sync", {
        input: { sourceId: "src-1", snapshotId: "snap-1" },
      });

      resolveFirst({ indexedTables: 12, skippedTables: 2, removedTables: 0 });
      await expect(Promise.all([first, duplicate])).resolves.toEqual([
        { indexedTables: 12, skippedTables: 2, removedTables: 0 },
        { indexedTables: 12, skippedTables: 2, removedTables: 0 },
      ]);
      expect(statusListener).toHaveBeenCalledTimes(1);

      // Already completed (src-1, snap-1) should not re-trigger IPC.
      await expect(syncSemanticIndex("src-1", "snap-1")).resolves.toBeUndefined();
      expect(tauriMocks.invoke).toHaveBeenCalledTimes(1);

      // Failed sync should degrade silently and allow a later retry.
      tauriMocks.invoke.mockRejectedValueOnce(new Error("busy"));
      await expect(syncSemanticIndex("src-1", "snap-2")).resolves.toBeUndefined();
      tauriMocks.invoke.mockResolvedValueOnce({ indexedTables: 4, skippedTables: 0, removedTables: 1 });
      await expect(syncSemanticIndex("src-1", "snap-2")).resolves.toEqual({
        indexedTables: 4,
        skippedTables: 0,
        removedTables: 1,
      });

      // Clearing semantic index resets sync dedup state and notifies subscribers.
      const clearedStatus: SemanticIndexStatus = {
        enabled: true,
        installed: true,
        modelId: "bge-small-zh-int8",
        indexedTables: 0,
        storageBytes: 0,
      };
      tauriMocks.invoke.mockResolvedValueOnce(clearedStatus);
      await expect(clearSemanticIndex()).resolves.toEqual(clearedStatus);
      expect(tauriMocks.invoke).toHaveBeenLastCalledWith("semantic_index_clear");

      tauriMocks.invoke.mockResolvedValueOnce({ indexedTables: 12, skippedTables: 0, removedTables: 0 });
      await expect(syncSemanticIndex("src-1", "snap-1")).resolves.toEqual({
        indexedTables: 12,
        skippedTables: 0,
        removedTables: 0,
      });
    } finally {
      unsubscribe();
    }
  });

  it("debounces useSemanticRecall, enforces preconditions, prevents out-of-order responses, and fails silently", async () => {
    vi.useFakeTimers();
    tauriMocks.isTauri.mockReturnValue(true);

    const { result } = renderHook(
      () => useSemanticRecall("src-1", "snap-1", "达人商品", true, 10),
      {
        wrapper: ({ children }: { children: ReactNode }) => children,
      },
    );

    // Disabled context -> no IPC.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(result.current).toEqual([]);
    expect(tauriMocks.invoke).not.toHaveBeenCalled();

    // Test with LocalSemanticEnabled provider toggled via custom harness.
    cleanup();
    const pending: Array<{ query: string; resolve: (hits: SemanticRecallHit[]) => void; reject: (reason: Error) => void }> = [];
    tauriMocks.invoke.mockImplementation((_command: string, args: { input: { query: string } }) =>
      new Promise<SemanticRecallHit[]>((resolve, reject) => {
        pending.push({ query: args.input.query, resolve, reject });
      }));

    let contextEnabled = true;
    const hook = renderHook(
      ({ query, shouldQuery, snapshotId }: { query: string; shouldQuery: boolean; snapshotId: string }) =>
        useSemanticRecall("src-1", snapshotId, query, shouldQuery, 10),
      {
        initialProps: { query: "达", shouldQuery: true, snapshotId: "snap-1" },
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(LocalSemanticEnabled.Provider, { value: contextEnabled }, children),
      },
    );

    // Query shorter than 2 chars -> no IPC.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEMANTIC_RECALL_DEBOUNCE_MS + 10);
    });
    expect(tauriMocks.invoke).not.toHaveBeenCalled();

    // shouldQuery = false -> no IPC.
    hook.rerender({ query: "达人商品", shouldQuery: false, snapshotId: "snap-1" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEMANTIC_RECALL_DEBOUNCE_MS + 10);
    });
    expect(tauriMocks.invoke).not.toHaveBeenCalled();

    // Rapid typing before 45ms debounce -> only latest query fires.
    hook.rerender({ query: "达人", shouldQuery: true, snapshotId: "snap-1" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    hook.rerender({ query: "达人商", shouldQuery: true, snapshotId: "snap-1" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEMANTIC_RECALL_DEBOUNCE_MS);
    });
    expect(pending.map((item) => item.query)).toEqual(["达人商"]);

    // Fire a second query before the first resolves; resolve second first, then stale first.
    hook.rerender({ query: "客诉工单", shouldQuery: true, snapshotId: "snap-1" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEMANTIC_RECALL_DEBOUNCE_MS);
    });
    expect(pending.map((item) => item.query)).toEqual(["达人商", "客诉工单"]);

    await act(async () => {
      pending[1].resolve([{ tableKey: JSON.stringify(["public", "support_tickets"]), score: 0.88 }]);
      await Promise.resolve();
    });
    expect(hook.result.current).toEqual([{ tableKey: JSON.stringify(["public", "support_tickets"]), score: 0.88 }]);

    // Stale response from query 1 arrives late -> ignored.
    await act(async () => {
      pending[0].resolve([{ tableKey: JSON.stringify(["public", "kol_goods"]), score: 0.99 }]);
      await Promise.resolve();
    });
    expect(hook.result.current).toEqual([{ tableKey: JSON.stringify(["public", "support_tickets"]), score: 0.88 }]);

    // Snapshot change immediately clears previous snapshot hits.
    hook.rerender({ query: "客诉工单", shouldQuery: true, snapshotId: "snap-2" });
    expect(hook.result.current).toEqual([]);

    // Rejecting IPC degrades silently to [].
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEMANTIC_RECALL_DEBOUNCE_MS);
    });
    await act(async () => {
      pending[2].reject(new Error("timeout"));
      await Promise.resolve();
    });
    expect(hook.result.current).toEqual([]);

    // Context disabled suppresses results immediately.
    contextEnabled = false;
    hook.rerender({ query: "客诉工单", shouldQuery: true, snapshotId: "snap-2" });
    expect(hook.result.current).toEqual([]);
  });

  it("reads semantic_index_status and degrades to default status on IPC error", async () => {
    tauriMocks.isTauri.mockReturnValue(true);
    const activeStatus: SemanticIndexStatus = {
      enabled: true,
      installed: true,
      modelId: "bge-small-zh-int8",
      indexedTables: 42,
      storageBytes: 65536,
    };
    tauriMocks.invoke.mockResolvedValueOnce(activeStatus);
    await expect(getSemanticIndexStatus()).resolves.toEqual(activeStatus);
    expect(tauriMocks.invoke).toHaveBeenCalledWith("semantic_index_status");

    tauriMocks.invoke.mockRejectedValueOnce(new Error("unavailable"));
    await expect(getSemanticIndexStatus()).resolves.toEqual(DEFAULT_SEMANTIC_STATUS);
  });
});
