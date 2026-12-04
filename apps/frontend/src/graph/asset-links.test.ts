import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearSavedQueries,
  deleteNamedQuery,
  SAVED_QUERIES_CHANGED_EVENT,
  saveNamedQuery,
  useSavedQueries,
  type SavedQuery,
} from "../components/query/saved-queries";
import type { DatabaseSnapshot, TableDefinition } from "../platform";
import type { CodeTableLink } from "../platform/code-table-links";
import { extractSavedQueryAssetLinks, matchAssetLinks, mergeAssetLinks } from "./asset-links";
import { objectId } from "./snapshot-search-index";

type DatabaseType = DatabaseSnapshot["database"]["databaseType"];

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function table(schema: string, name: string, columns: string[] = ["id"]): TableDefinition {
  return {
    key: { kind: "table", schema, name },
    tableKind: "ordinary",
    columns: columns.map((column, index) => ({
      name: column,
      ordinalPosition: index + 1,
      formattedType: "text",
      typeSchema: "pg_catalog",
      typeName: "text",
      nullable: true,
      defaultValue: null,
      identity: null,
      generated: false,
      comment: null,
    })),
    primaryKey: null,
    foreignKeys: [],
    indexes: [],
    constraints: [],
    comment: null,
  };
}

function makeSnapshot(databaseType: DatabaseType = "postgreSql"): DatabaseSnapshot {
  return {
    id: "snap-1",
    sourceId: "src-1",
    capturedAt: "2026-12-01T00:00:00Z",
    fingerprint: "fp-1",
    database: { name: "commerce", databaseType, version: "17" },
    schemas: [
      {
        name: "public",
        tables: [
          table("public", "influencer_sale_goods", ["id", "order_id"]),
          table("public", "orders", ["id", "customer_id"]),
          table("public", "customers", ["id", "email"]),
          table("public", "audit", ["id"]),
          table("public", "payout_record", ["id"]),
        ],
        views: [],
        enums: [],
      },
      {
        name: "archive",
        tables: [table("archive", "audit", ["id"])],
        views: [],
        enums: [],
      },
    ],
  };
}

describe("extractSavedQueryAssetLinks", () => {
  it("extracts real tables from FROM/JOIN/INTO/UPDATE and strips comments, string literals, and CTEs", () => {
    const snapshot = makeSnapshot("postgreSql");
    const queries: SavedQuery[] = [
      {
        id: "q1",
        name: "达人商品退货日报",
        sql: `
          -- SELECT * FROM customers
          /* JOIN payout_record /* nested comment FROM customers */ */
          WITH orders AS (
            SELECT id FROM public.influencer_sale_goods WHERE note = 'FROM customers JOIN payout_record'
          )
          SELECT EXTRACT(DAY FROM created_at), o.id
          FROM orders o
          JOIN public.orders real_o ON real_o.id = o.id
          WHERE note <> $$FROM customers$$
          FOR UPDATE;
          INSERT INTO payout_record (id) VALUES (1);
          UPDATE customers SET email = 'a@b.com' WHERE id = 1;
        `,
      },
    ];

    const links = extractSavedQueryAssetLinks(snapshot, queries);
    expect(links.map((link) => link.tableKey)).toEqual([
      objectId({ kind: "table", schema: "public", name: "influencer_sale_goods" }),
      objectId({ kind: "table", schema: "public", name: "orders" }),
      objectId({ kind: "table", schema: "public", name: "payout_record" }),
      objectId({ kind: "table", schema: "public", name: "customers" }),
    ]);
    expect(links[0]).toMatchObject({
      kind: "savedQuery",
      label: "达人商品退货日报",
    });
    expect(links[0].normalizedTerms).toContain("达人商品退货日报");
  });

  it("drops ghost tables and ambiguous unqualified tables while validating against snapshotSearchIndex", () => {
    const snapshot = makeSnapshot("postgreSql");
    const links = extractSavedQueryAssetLinks(snapshot, [
      {
        id: "q2",
        name: "Ghost & Ambiguous",
        sql: "SELECT * FROM non_existent_table JOIN audit ON true JOIN archive.audit a ON true",
      },
    ]);
    expect(links.map((link) => link.tableKey)).toEqual([
      objectId({ kind: "table", schema: "archive", name: "audit" }),
    ]);
  });

  it("handles MySQL and SQLite case-insensitive CTE shadowing and skips ON CONFLICT DO UPDATE", () => {
    const mysql = makeSnapshot("mySql");
    const mysqlLinks = extractSavedQueryAssetLinks(mysql, [
      {
        id: "q3",
        name: "MySQL Report",
        sql: "WITH `Orders` AS (SELECT id FROM customers) SELECT * FROM orders # FROM payout_record",
      },
    ]);
    expect(mysqlLinks.map((link) => link.tableKey)).toEqual([
      objectId({ kind: "table", schema: "public", name: "customers" }),
    ]);

    const pg = makeSnapshot("postgreSql");
    const upsertLinks = extractSavedQueryAssetLinks(pg, [
      {
        id: "q4",
        name: "Upsert Payout",
        sql: "INSERT INTO payout_record (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id",
      },
    ]);
    expect(upsertLinks.map((link) => link.tableKey)).toEqual([
      objectId({ kind: "table", schema: "public", name: "payout_record" }),
    ]);
  });
});

describe("mergeAssetLinks and matchAssetLinks", () => {
  it("validates code links against snapshot tables, drops ghost tables, and merges with savedQuery links", () => {
    const snapshot = makeSnapshot("postgreSql");
    const savedLinks = extractSavedQueryAssetLinks(snapshot, [
      { id: "q1", name: "结算打款汇总", sql: "SELECT * FROM payout_record" },
    ]);
    const codeLinks: CodeTableLink[] = [
      {
        tableKey: objectId({ kind: "table", schema: "public", name: "payout_record" }),
        filePath: "src/services/settlementPayout.ts",
        terms: ["结算打款服务", "SettlementPayout"],
        symbol: "PayoutService",
      },
      {
        tableKey: JSON.stringify(["public", "deleted_legacy_table"]),
        filePath: "src/legacy/deleted.ts",
        terms: ["legacy"],
        symbol: "DeletedModel",
      },
    ];

    const merged = mergeAssetLinks(savedLinks, codeLinks, snapshot);
    expect(merged).toHaveLength(2);
    expect(merged.some((link) => link.tableKey.includes("deleted_legacy_table"))).toBe(false);
    expect(merged[1]).toMatchObject({
      kind: "code",
      tableKey: objectId({ kind: "table", schema: "public", name: "payout_record" }),
      label: "src/services/settlementPayout.ts",
      symbol: "PayoutService",
    });

    const matches = matchAssetLinks(merged, "payoutservice");
    expect(matches.get(objectId({ kind: "table", schema: "public", name: "payout_record" }))?.match).toEqual({
      kind: "code",
      label: "src/services/settlementPayout.ts",
      symbol: "PayoutService",
    });
    expect(mergeAssetLinks(savedLinks, codeLinks, undefined)).toEqual([]);
  });
});

describe("saved-queries change event and useSavedQueries", () => {
  it("dispatches nodalstudio:saved-queries-changed on mutations and short-circuits when disabled", () => {
    const onChanged = vi.fn();
    window.addEventListener(SAVED_QUERIES_CHANGED_EVENT, onChanged);
    try {
      const { result, rerender } = renderHook(
        ({ sourceId, enabled }) => useSavedQueries(sourceId, enabled),
        { initialProps: { sourceId: "src-1", enabled: true } },
      );
      expect(result.current).toEqual([]);

      let savedId = "";
      act(() => {
        const outcome = saveNamedQuery("src-1", "日报", "SELECT * FROM orders");
        if ("query" in outcome) savedId = outcome.query.id;
      });
      expect(onChanged).toHaveBeenCalledTimes(1);
      expect(result.current).toHaveLength(1);
      expect(result.current[0].name).toBe("日报");

      // Disabled hook short-circuits and returns empty without exposing data.
      rerender({ sourceId: "src-1", enabled: false });
      expect(result.current).toEqual([]);

      rerender({ sourceId: "src-1", enabled: true });
      expect(result.current).toHaveLength(1);

      act(() => {
        deleteNamedQuery("src-1", savedId);
      });
      expect(onChanged).toHaveBeenCalledTimes(2);
      expect(result.current).toEqual([]);

      act(() => {
        saveNamedQuery("src-1", "测试", "SELECT * FROM customers");
        clearSavedQueries("src-1");
      });
      expect(onChanged).toHaveBeenCalledTimes(4);
      expect(result.current).toEqual([]);
    } finally {
      window.removeEventListener(SAVED_QUERIES_CHANGED_EVENT, onChanged);
    }
  });
});
