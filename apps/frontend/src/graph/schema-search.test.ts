import { describe, expect, it } from "vitest";
import type { DatabaseSnapshot, TableDefinition } from "../platform";
import { searchSchema } from "./schema-search";

function table(name: string, columns: string[]): TableDefinition {
  return {
    key: { kind: "table", schema: "public", name }, tableKind: "ordinary",
    columns: columns.map((column, index) => ({ name: column, ordinalPosition: index + 1, formattedType: "text", typeSchema: "pg_catalog", typeName: "text", nullable: true, defaultValue: null, identity: null, generated: false, comment: null })),
    primaryKey: null, foreignKeys: [], indexes: [], constraints: [], comment: null,
  };
}

const snapshot: DatabaseSnapshot = {
  id: "snapshot", sourceId: "source", capturedAt: "2026-07-12T00:00:00Z", fingerprint: "fp",
  database: { name: "app", databaseType: "postgreSql", version: "17" },
  schemas: [{ name: "public", tables: [table("orders", ["id", "customer_id"]), table("customers", ["id", "email"])], views: [], enums: [] }],
};

describe("searchSchema", () => {
  it("finds tables by table and field name", () => {
    expect(searchSchema(snapshot, "orders").map((result) => result.table.key.name)).toEqual(["orders"]);
    expect(searchSchema(snapshot, "email")).toMatchObject([{ table: { key: { name: "customers" } }, matchingColumns: ["email"] }]);
  });

  it("is case insensitive and bounded", () => {
    expect(searchSchema(snapshot, "CUSTOM", 1)).toHaveLength(1);
    expect(searchSchema(snapshot, "  ")).toEqual([]);
  });
});

it("keeps table names, aliases, prefixes, substrings and fields in separate ranking tiers", () => {
  const exact = table("sales", ["sales_note"]);
  const aliasTarget = table("purchases", []);
  const prefix = table("sales_summary", []);
  const contains = table("all_sales", []);
  const columnOnly = table("metrics", ["sales"]);
  const fixture = { ...snapshot, schemas: [{ ...snapshot.schemas[0], tables: [columnOnly, contains, prefix, aliasTarget, exact] }] };
  const scores = new Map([[JSON.stringify(["public", "metrics"]), 64], [JSON.stringify(["public", "all_sales"]), 32]]);
  const aliases = [{ alias: "Ｓａｌｅｓ", normalizedAlias: "sales", tableKey: JSON.stringify(["public", "purchases"]), enabled: true }];
  const result = searchSchema(fixture, " ＳＡＬＥＳ ", 5, { includeComments: false, aliases, tableScores: scores });
  expect(result.map(({ table }) => table.key.name)).toEqual(["sales", "purchases", "sales_summary", "all_sales", "metrics"]);
  expect(result[1].alias).toBe("Ｓａｌｅｓ");
  expect(searchSchema(fixture, "sales", 3, { includeComments: false, aliases, tableScores: scores }).map(({ table }) => table.key.name))
    .toEqual(["sales", "purchases", "sales_summary"]);
});

it("returns at most five scoped frequent tables and restores empty results when usage is cleared", () => {
  const tables = Array.from({ length: 12 }, (_, i) => table(`table_${i}`, ["id"]));
  const fixture = { ...snapshot, schemas: [{ ...snapshot.schemas[0], tables }] };
  const tableScores = new Map(tables.map(({ key }, i) => [JSON.stringify([key.schema, key.name]), i + 1]));
  tableScores.set('["another_schema","missing"]', 100);
  expect(searchSchema(fixture, "", 10, { includeComments: false, tableScores }).map(({ table }) => table.key.name))
    .toEqual(["table_11", "table_10", "table_9", "table_8", "table_7"]);
  expect(searchSchema(fixture, "", 10, { includeComments: false })).toEqual([]);
});

it.skipIf(process.env.NODAL_SEARCH_BENCH !== "1")("measures warm personalization overhead on 1,200 tables and 14,400 columns", () => {
  const tables = Array.from({ length: 1200 }, (_, i) => {
    const entry = table(`commerce_${i}_orders`, Array.from({ length: 12 }, (_, j) => `field_${j}_customer_${i}`));
    return { ...entry, comment: i % 2 ? "商品与客户购买日志" : "Payment settlement detail" };
  });
  const fixture = { ...snapshot, schemas: [{ ...snapshot.schemas[0], tables }] };
  const aliases = tables.slice(0, 500).map(({ key }, i) => ({ alias: `达人商品${i}`, normalizedAlias: `达人商品${i}`, tableKey: JSON.stringify([key.schema, key.name]), enabled: true }));
  const tableScores = new Map(tables.map(({ key }, i) => [JSON.stringify([key.schema, key.name]), (i % 64) + 1]));
  const baseline = { includeComments: true };
  const personalized = { ...baseline, tableScores, aliases };
  const queries = ["commerce_596_orders", "commerce_1", "order", "field_10", "达人商品1", "达人商品102", "结算", "商品", "payment", "商户不存在"];
  const duration = (query: string, context: typeof baseline) => {
    const start = performance.now();
    searchSchema(fixture, query, 10, context);
    return performance.now() - start;
  };
  for (let i = 0; i < 80; i++) duration(queries[i % queries.length], personalized);
  const samples = Array.from({ length: 300 }, (_, i) => {
    const query = queries[i % queries.length];
    if (i % 2) {
      const warm = duration(query, personalized);
      return { warm, overhead: warm - duration(query, baseline) };
    }
    const base = duration(query, baseline);
    const warm = duration(query, personalized);
    return { warm, overhead: warm - base };
  });
  const p95 = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
  const overhead = p95(samples.map((sample) => sample.overhead));
  console.info(`warm search p95 ${p95(samples.map((sample) => sample.warm)).toFixed(3)} ms, paired overhead p95 ${overhead.toFixed(3)} ms`);
  expect(overhead).toBeLessThanOrEqual(5);
}, 15_000);
