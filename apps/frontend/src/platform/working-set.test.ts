import { createElement, type ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodeTableLink } from "./code-table-links";
import { LocalAdaptationEnabled } from "./local-adaptation";
import {
  clearWorkingSet,
  getWorkingSetFiles,
  getWorkingSetTables,
  recordWorkingFile,
  recordWorkingTable,
  useWorkingSetFiles,
  useWorkingSetTables,
  WORKING_SET_BRIDGE_WEIGHT,
  WORKING_SET_HALF_LIFE_MS,
  WORKING_SET_NEIGHBOR_WEIGHT,
} from "./working-set";

afterEach(() => {
  cleanup();
  clearWorkingSet();
  vi.useRealTimers();
});

const ordersKey = JSON.stringify(["public", "orders"]);
const customersKey = JSON.stringify(["public", "customers"]);
const payoutsKey = JSON.stringify(["public", "payout_record"]);

const sampleCodeLinks: CodeTableLink[] = [
  {
    tableKey: ordersKey,
    filePath: "src/services/orderService.ts",
    terms: ["OrderService"],
    symbol: "OrderService",
  },
  {
    tableKey: ordersKey,
    filePath: "src/services/orderService.ts",
    terms: ["OrderRepo"],
    symbol: "OrderRepo",
  },
  {
    tableKey: payoutsKey,
    filePath: "src/services/payoutService.ts",
    terms: ["PayoutService"],
    symbol: "PayoutService",
  },
];

function adaptationWrapper(enabled: boolean) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(LocalAdaptationEnabled.Provider, { value: enabled }, children);
  };
}

describe("working-set", () => {
  it("records direct tables and 1-hop neighbors with 0.35 weight and decays with 20-minute half-life", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T00:00:00Z"));
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    try {
      recordWorkingTable("db-1", ordersKey, [customersKey, ordersKey, customersKey]);
      const initial = getWorkingSetTables("db-1");
      expect(initial.get(ordersKey)).toBeCloseTo(1, 5);
      expect(initial.get(customersKey)).toBeCloseTo(WORKING_SET_NEIGHBOR_WEIGHT, 5);
      expect(setItemSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(WORKING_SET_HALF_LIFE_MS);
      const half = getWorkingSetTables("db-1");
      expect(half.get(ordersKey)).toBeCloseTo(0.5, 5);
      expect(half.get(customersKey)).toBeCloseTo(WORKING_SET_NEIGHBOR_WEIGHT * 0.5, 5);

      // After 6 half-lives (120 minutes), entries decay below threshold and disappear.
      vi.advanceTimersByTime(WORKING_SET_HALF_LIFE_MS * 6);
      expect(getWorkingSetTables("db-1").size).toBe(0);
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("bridges active code files into database working set tables and active tables into code files without double counting", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T00:00:00Z"));

    recordWorkingFile("proj-1", "src/services/orderService.ts");
    const tables = getWorkingSetTables("db-1", sampleCodeLinks, "proj-1");
    // Two links from the same file to the same table count once at bridge weight.
    expect(tables.get(ordersKey)).toBeCloseTo(WORKING_SET_BRIDGE_WEIGHT, 5);
    expect(tables.has(payoutsKey)).toBe(false);

    recordWorkingTable("db-1", payoutsKey);
    const files = getWorkingSetFiles("proj-1", "db-1", sampleCodeLinks);
    expect(files.get("src/services/orderService.ts")).toBeCloseTo(1, 5);
    expect(files.get("src/services/payoutService.ts")).toBeCloseTo(WORKING_SET_BRIDGE_WEIGHT, 5);
  });

  it("isolates scopes and supports targeted or full clearWorkingSet", () => {
    recordWorkingTable("db-1", ordersKey);
    recordWorkingTable("db-2", customersKey);
    recordWorkingFile("proj-1", "src/a.ts");
    recordWorkingFile("proj-2", "src/b.ts");

    expect(getWorkingSetTables("db-1").has(customersKey)).toBe(false);
    expect(getWorkingSetTables("db-2").has(ordersKey)).toBe(false);

    clearWorkingSet({ type: "database", sourceId: "db-1" });
    expect(getWorkingSetTables("db-1").size).toBe(0);
    expect(getWorkingSetTables("db-2").has(customersKey)).toBe(true);

    clearWorkingSet({ type: "project", projectId: "proj-1" });
    expect(getWorkingSetFiles("proj-1").size).toBe(0);
    expect(getWorkingSetFiles("proj-2").has("src/b.ts")).toBe(true);

    clearWorkingSet();
    expect(getWorkingSetTables("db-2").size).toBe(0);
    expect(getWorkingSetFiles("proj-2").size).toBe(0);
  });

  it("reacts to mutations in hooks and strictly short-circuits when adaptation is disabled", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const enabledTables = renderHook(
      () => useWorkingSetTables("db-1", sampleCodeLinks, "proj-1"),
      { wrapper: adaptationWrapper(true) },
    );
    const disabledTables = renderHook(
      () => useWorkingSetTables("db-1", sampleCodeLinks, "proj-1"),
      { wrapper: adaptationWrapper(false) },
    );
    const enabledFiles = renderHook(
      () => useWorkingSetFiles("proj-1", "db-1", sampleCodeLinks),
      { wrapper: adaptationWrapper(true) },
    );
    const disabledFiles = renderHook(
      () => useWorkingSetFiles("proj-1", "db-1", sampleCodeLinks),
      { wrapper: adaptationWrapper(false) },
    );

    act(() => {
      recordWorkingFile("proj-1", "src/services/orderService.ts");
      recordWorkingTable("db-1", payoutsKey);
    });

    expect(enabledTables.result.current.get(ordersKey)).toBeCloseTo(WORKING_SET_BRIDGE_WEIGHT, 5);
    expect(enabledTables.result.current.get(payoutsKey)).toBeCloseTo(1, 5);
    expect(disabledTables.result.current.size).toBe(0);

    expect(enabledFiles.result.current.get("src/services/orderService.ts")).toBeCloseTo(1, 5);
    expect(enabledFiles.result.current.get("src/services/payoutService.ts")).toBeCloseTo(WORKING_SET_BRIDGE_WEIGHT, 5);
    expect(disabledFiles.result.current.size).toBe(0);
  });
});
