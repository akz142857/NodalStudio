import { createElement, type ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearSavedQueries, saveNamedQuery, type SavedQuery } from "../components/query/saved-queries";
import { objectId } from "../graph/snapshot-search-index";
import { diagramColumn, diagramTable } from "../test/diagram-comparison-fixture";
import { reportSnapshot } from "../test/schema-report-fixture";
import { LocalAdaptationEnabled } from "./local-adaptation";
import {
  buildLocalContextSummary,
  EMPTY_LOCAL_CONTEXT_SUMMARY,
  useLocalContextSummary,
} from "./local-context-summary";
import type { DatabaseSnapshot } from "./types";
import { clearWorkingSet, recordWorkingTable } from "./working-set";

function makeSnapshot(tableNames: string[], sourceId = "src-ctx"): DatabaseSnapshot {
  return {
    ...reportSnapshot,
    sourceId,
    id: `snap-${sourceId}`,
    schemas: [
      {
        name: "public",
        views: [],
        enums: [],
        tables: tableNames.map((name) => diagramTable(name, [diagramColumn("id")])),
      },
    ],
  };
}

function adaptationWrapper(enabled: boolean) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(LocalAdaptationEnabled.Provider, { value: enabled }, children);
  };
}

afterEach(() => {
  cleanup();
  clearWorkingSet();
  clearSavedQueries();
  vi.restoreAllMocks();
});

describe("local-context-summary", () => {
  it("returns an empty summary when disabled or when snapshot is missing", () => {
    const snapshot = makeSnapshot(["orders", "payments"]);
    expect(buildLocalContextSummary(undefined, {
      workingSetScores: { "public.orders": 5 },
    })).toEqual(EMPTY_LOCAL_CONTEXT_SUMMARY);

    expect(buildLocalContextSummary(snapshot, {
      enabled: false,
      workingSetScores: { "public.orders": 5 },
      tableScores: { "public.payments": 10 },
      cooccurrences: [{ tableA: "public.orders", tableB: "public.payments", score: 3 }],
      savedQueryTableKeys: ["public.orders"],
    })).toEqual(EMPTY_LOCAL_CONTEXT_SUMMARY);
  });

  it("filters ghost tables, deduplicates frequentTables against workingTables, and canonicalizes JOIN pairs", () => {
    const snapshot = makeSnapshot([
      "orders",
      "payments",
      "customers",
      "shipments",
      "invoices",
      "refunds",
      "coupons",
      "audit_logs",
    ]);

    const ordersId = objectId({ kind: "table", schema: "public", name: "orders" });
    const paymentsId = objectId({ kind: "table", schema: "public", name: "payments" });
    const customersId = objectId({ kind: "table", schema: "public", name: "customers" });
    const ghostId = objectId({ kind: "table", schema: "public", name: "dropped_legacy_table" });

    const savedQueries: SavedQuery[] = [
      {
        id: "q1",
        name: "私密代号星图日报 SELECT secret_row_123",
        sql: "SELECT * FROM public.orders o JOIN public.customers c ON c.id = o.id WHERE o.note = 'TOP_SECRET_LITERAL'",
      },
      {
        id: "q2",
        name: "Archived lookup",
        sql: "SELECT * FROM public.dropped_legacy_table",
      },
    ];

    const summary = buildLocalContextSummary(snapshot, {
      workingSetScores: new Map([
        [ordersId, 4],
        [ghostId, 99],
        ["星图主表", 100], // personal alias / non-physical key must never pass through
        ["public.payments", 2],
      ]),
      tableScores: new Map([
        [ordersId, 20], // already in workingTables -> must be deduplicated out of frequentTables
        [customersId, 15],
        [ghostId, 50],
        ["public.shipments", 12],
        ["public.invoices", 10],
        ["public.refunds", 8],
        ["public.coupons", 6],
        ["public.audit_logs", 4],
        ["public.payments", 9], // already in workingTables
      ]),
      cooccurrences: [
        { tableA: paymentsId, tableB: ordersId, score: 3 },
        { tableA: ordersId, tableB: paymentsId, score: 7 }, // duplicate reverse pair -> keep max score & tableA < tableB
        { tableA: ordersId, tableB: ordersId, score: 10 }, // self-pair -> ignored
        { tableA: ordersId, tableB: ghostId, score: 99 }, // ghost endpoint -> ignored
        { tableA: customersId, tableB: ordersId, score: 5 },
      ],
      savedQueries,
    });

    expect(summary.hasAny).toBe(true);
    expect(summary.workingTables).toEqual(["public.orders", "public.payments"]);
    expect(summary.frequentTables).toEqual([
      "public.customers",
      "public.shipments",
      "public.invoices",
      "public.refunds",
      "public.coupons",
      "public.audit_logs",
    ]);
    expect(summary.frequentTables).not.toContain("public.orders");
    expect(summary.frequentTables).not.toContain("public.payments");
    expect(summary.frequentTables).toHaveLength(6);

    expect(summary.frequentJoins).toEqual([
      { tableA: "public.orders", tableB: "public.payments", score: 7 },
      { tableA: "public.customers", tableB: "public.orders", score: 5 },
    ]);

    expect(summary.savedQueryTables).toEqual(["public.customers", "public.orders"]);

    // Privacy check: serialized summary never leaks aliases, query titles, SQL text, or ghost tables.
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("dropped_legacy_table");
    expect(serialized).not.toContain("星图主表");
    expect(serialized).not.toContain("私密代号");
    expect(serialized).not.toContain("TOP_SECRET_LITERAL");
    expect(serialized).not.toContain("secret_row_123");
  });

  it("enforces the 6-item cap per bucket", () => {
    const names = Array.from({ length: 10 }, (_, idx) => `t_${String(idx).padStart(2, "0")}`);
    const snapshot = makeSnapshot(names);
    const workingScores = new Map(names.map((name, idx) => [`public.${name}`, 100 - idx]));
    const summary = buildLocalContextSummary(snapshot, {
      workingSetScores: workingScores,
      savedQueryTableKeys: names.map((name) => `public.${name}`),
    });

    expect(summary.workingTables).toHaveLength(6);
    expect(summary.savedQueryTables).toHaveLength(6);
    expect(summary.workingTables[0]).toBe("public.t_00");
    expect(summary.workingTables[5]).toBe("public.t_05");
  });

  it("hook returns live working-set and saved-query tables when enabled, and stays empty without writing localStorage when disabled", () => {
    const snapshot = makeSnapshot(["orders", "customers", "payments"], "src-hook");
    const ordersKey = objectId({ kind: "table", schema: "public", name: "orders" });
    const ghostKey = objectId({ kind: "table", schema: "public", name: "ghost_tbl" });
    saveNamedQuery("src-hook", "Daily Orders", "SELECT * FROM public.customers");

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    const enabledHook = renderHook(
      ({ active }) => useLocalContextSummary(snapshot, active),
      { initialProps: { active: true }, wrapper: adaptationWrapper(true) },
    );
    const disabledByProp = renderHook(
      () => useLocalContextSummary(snapshot, false),
      { wrapper: adaptationWrapper(true) },
    );
    const disabledByContext = renderHook(
      () => useLocalContextSummary(snapshot, true),
      { wrapper: adaptationWrapper(false) },
    );

    act(() => {
      recordWorkingTable("src-hook", ordersKey, [ghostKey]);
    });

    expect(enabledHook.result.current.hasAny).toBe(true);
    expect(enabledHook.result.current.workingTables).toEqual(["public.orders"]);
    expect(enabledHook.result.current.savedQueryTables).toEqual(["public.customers"]);
    expect(disabledByProp.result.current).toEqual(EMPTY_LOCAL_CONTEXT_SUMMARY);
    expect(disabledByContext.result.current).toEqual(EMPTY_LOCAL_CONTEXT_SUMMARY);

    enabledHook.rerender({ active: false });
    expect(enabledHook.result.current).toEqual(EMPTY_LOCAL_CONTEXT_SUMMARY);
    expect(setItemSpy).not.toHaveBeenCalled();
  });
});
