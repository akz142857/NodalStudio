import { describe, expect, it } from "vitest";
import type { DatabaseSnapshot, TableDefinition } from "../platform";
import type { PersonalAlias } from "../platform/search-aliases";
import { discoverTables } from "./business-discovery";
import type { SearchAssetLink } from "./asset-links";
import { localDiscoveryOrder } from "./personalized-discovery";
import { searchSchema } from "./schema-search";
import { indexedText, objectId } from "./snapshot-search-index";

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

it("splits camelCase and NFKC identifiers into searchable tokens", () => {
  expect(indexedText("orderItems")).toEqual({
    lower: "orderitems",
    tokens: ["order", "items"],
    stems: ["order", "item"],
  });
  expect(indexedText("customerId")).toEqual({
    lower: "customerid",
    tokens: ["customer", "id"],
    stems: ["customer", "id"],
  });
  expect(indexedText("ｏｒｄｅｒＩｔｅｍｓ").tokens).toEqual(["order", "items"]);
});

it("only promotes qualified name prefixes to tier 2 when the query contains a dot", () => {
  const ordersTable = table("orders", ["id"]);
  const publishersTable = table("publishers", ["id"]);
  const fixture = { ...snapshot, schemas: [{ ...snapshot.schemas[0], tables: [ordersTable, publishersTable] }] };
  const tableScores = new Map([[objectId(ordersTable.key), 100]]);
  // Without a dot, "pub" should put publishers in tier 2 ahead of public.orders (tier 3) even if orders has higher frecency.
  expect(searchSchema(fixture, "pub", 5, { includeComments: false, tableScores }).map(({ table }) => table.key.name))
    .toEqual(["publishers", "orders"]);
  // With a dot, "public.ord" matches qualified prefix in tier 2.
  expect(searchSchema(fixture, "public.ord", 5, { includeComments: false }).map(({ table }) => table.key.name))
    .toEqual(["orders"]);
});

it("uses aliasScores only when two candidates share the same scored normalized alias", () => {
  const summary = table("sales_summary", []);
  const firstAlias = table("purchases", []);
  const secondAlias = table("invoices", []);
  const fixture = { ...snapshot, schemas: [{ ...snapshot.schemas[0], tables: [firstAlias, secondAlias, summary] }] };
  const aliases = [
    { alias: "sales_report", normalizedAlias: "sales_report", tableKey: objectId(firstAlias.key), enabled: true },
    { alias: "sales_report", normalizedAlias: "sales_report", tableKey: objectId(secondAlias.key), enabled: true },
  ];
  const tableScores = new Map([
    [objectId(summary.key), 50],
    [objectId(firstAlias.key), 1],
    [objectId(secondAlias.key), 1],
  ]);
  const aliasScores = new Map([
    [objectId(secondAlias.key), 10],
    [objectId(firstAlias.key), 2],
  ]);
  // In tier 2 ("sales"), high-frecency table prefix sales_summary must not be overtaken by alias prefix sales_report,
  // while invoices vs purchases share the same scored alias and disambiguate via aliasScores.
  expect(searchSchema(fixture, "sales", 5, {
    includeComments: false,
    aliases,
    tableScores,
    aliasScores,
    scoredAlias: "sales_report",
  }).map(({ table }) => table.key.name)).toEqual(["sales_summary", "invoices", "purchases"]);

  // In tier 1 ("sales_report"), both share the exact alias and disambiguate via aliasScores ahead of tier-4 discovery.
  expect(searchSchema(fixture, "sales_report", 5, {
    includeComments: false,
    aliases,
    tableScores,
    aliasScores,
    scoredAlias: "sales_report",
  }).map(({ table }) => table.key.name)).toEqual(["invoices", "purchases", "sales_summary"]);
});

it("ranks full personal aliases in tier 1 and prefix-only aliases in tier 2 in localDiscoveryOrder", () => {
  const salesSummary = table("sales_summary", ["id"]);
  const exactAliasTable = table("purchases", ["id"]);
  const prefixAliasTable = table("invoices", ["id"]);
  const fixture = { ...snapshot, schemas: [{ ...snapshot.schemas[0], tables: [prefixAliasTable, salesSummary, exactAliasTable] }] };
  const aliases: PersonalAlias[] = [
    { alias: "sales", normalizedAlias: "sales", tableKey: objectId(exactAliasTable.key), recordKey: "r1", enabled: true, sourceDisplayName: "app" },
    { alias: "sales_report", normalizedAlias: "sales_report", tableKey: objectId(prefixAliasTable.key), recordKey: "r2", enabled: true, sourceDisplayName: "app" },
  ];
  const base = discoverTables(fixture, "sales", [], false);
  const ordered = localDiscoveryOrder(fixture, "sales", base, aliases, new Map());
  expect(ordered.map(({ table }) => table.key.name)).toEqual(["purchases", "sales_summary", "invoices"]);
});

it("places asset-link matches in tier 4 without ever overtaking tiers 0-3 and ranks ahead of column-only hits", () => {
  const exact = table("sales", []);
  const aliasTarget = table("purchases", []);
  const prefix = table("sales_summary", []);
  const contains = table("all_sales", []);
  const assetTarget = table("influencer_sale_goods", []);
  const columnOnly = table("metrics", ["sales"]);
  const fixture = {
    ...snapshot,
    schemas: [{ ...snapshot.schemas[0], tables: [columnOnly, assetTarget, contains, prefix, aliasTarget, exact] }],
  };
  const aliases = [{ alias: "sales", normalizedAlias: "sales", tableKey: objectId(aliasTarget.key), enabled: true }];
  const assetLinks: SearchAssetLink[] = [
    {
      kind: "savedQuery",
      tableKey: objectId(assetTarget.key),
      label: "sales daily report",
      normalizedTerms: ["sales daily report", "sales", "daily", "report"],
    },
  ];
  const result = searchSchema(fixture, "sales", 10, {
    includeComments: false,
    aliases,
    assetLinks,
  });
  expect(result.map(({ table }) => table.key.name)).toEqual([
    "sales",
    "purchases",
    "sales_summary",
    "all_sales",
    "influencer_sale_goods",
    "metrics",
  ]);
  expect(result[4].assetMatch).toEqual({ kind: "savedQuery", label: "sales daily report" });
});

it("orders same-tier ties as aliasScores > workingSetScores > tableScores and fuses workingSetScores on empty query", () => {
  const highFrecency = table("sales_a", []);
  const activeWorking = table("sales_b", []);
  const aliasFirst = table("alias_target_a", []);
  const aliasSecond = table("alias_target_b", []);
  const fixture = {
    ...snapshot,
    schemas: [{ ...snapshot.schemas[0], tables: [highFrecency, activeWorking, aliasFirst, aliasSecond] }],
  };
  const aliases = [
    { alias: "sales_group", normalizedAlias: "sales_group", tableKey: objectId(aliasFirst.key), enabled: true },
    { alias: "sales_group", normalizedAlias: "sales_group", tableKey: objectId(aliasSecond.key), enabled: true },
  ];
  const tableScores = new Map([
    [objectId(highFrecency.key), 100],
    [objectId(activeWorking.key), 1],
    [objectId(aliasFirst.key), 50],
  ]);
  const workingSetScores = new Map([
    [objectId(activeWorking.key), 0.7],
    [objectId(aliasFirst.key), 2],
    [objectId(aliasSecond.key), 0.5],
    [JSON.stringify(["public", "ghost"]), 99],
  ]);
  const aliasScores = new Map([
    [objectId(aliasSecond.key), 10],
    [objectId(aliasFirst.key), 2],
  ]);

  // Same prefix tier 2: workingSetScores beats historical tableScores; never crosses tiers.
  expect(searchSchema(fixture, "sales_", 5, {
    includeComments: false,
    tableScores,
    workingSetScores,
  }).map(({ table }) => table.key.name)).toEqual(["sales_b", "sales_a"]);

  // Same exact alias tier 1: aliasScores beats workingSetScores, and tier 1 stays ahead of tier-4 discovery.
  expect(searchSchema(fixture, "sales_group", 5, {
    includeComments: false,
    aliases,
    tableScores,
    workingSetScores,
    aliasScores,
    scoredAlias: "sales_group",
  }).map(({ table }) => table.key.name)).toEqual(["alias_target_b", "alias_target_a", "sales_b", "sales_a"]);

  // Empty query fuses workingSetScores ahead of historical tableScores and drops ghost keys.
  expect(searchSchema(fixture, "", 5, {
    includeComments: false,
    tableScores,
    workingSetScores,
  }).map(({ table }) => table.key.name)).toEqual(["alias_target_a", "sales_b", "alias_target_b", "sales_a"]);
});

it("enforces strict 6-tier ranking so semantic recall stays in tier 5, never overrides tiers 0-4, and skips when limit is full", () => {
  const exact = table("sales", []);
  const aliasTarget = table("purchases", []);
  const prefix = table("sales_summary", []);
  const contains = table("all_sales", []);
  const assetTarget = table("influencer_sale_goods", []);
  const columnOnly = table("metrics", ["sales"]);
  const semanticHigh = table("kol_goods", []);
  const semanticWorking = table("creator_sku", []);
  const semanticFrecency = table("merchant_item", []);
  const semanticTieLow = table("merchant_item_archive", []);
  const fixture = {
    ...snapshot,
    schemas: [{
      ...snapshot.schemas[0],
      tables: [
        semanticTieLow,
        semanticFrecency,
        semanticWorking,
        semanticHigh,
        columnOnly,
        assetTarget,
        contains,
        prefix,
        aliasTarget,
        exact,
      ],
    }],
  };
  const aliases = [{ alias: "sales", normalizedAlias: "sales", tableKey: objectId(aliasTarget.key), enabled: true }];
  const assetLinks: SearchAssetLink[] = [
    {
      kind: "savedQuery",
      tableKey: objectId(assetTarget.key),
      label: "sales report",
      normalizedTerms: ["sales report", "sales"],
    },
  ];
  const semanticHits = [
    // Duplicate of tier-0/tier-4 tables and non-existent ghost table must not pollute tier 5.
    { tableKey: objectId(exact.key), score: 0.99 },
    { tableKey: objectId(assetTarget.key), score: 0.98 },
    { tableKey: JSON.stringify(["public", "ghost_table"]), score: 0.99 },
    { tableKey: objectId(semanticHigh.key), score: 0.92 },
    { tableKey: objectId(semanticWorking.key), score: 0.65 },
    { tableKey: objectId(semanticTieLow.key), score: 0.7 },
    { tableKey: objectId(semanticFrecency.key), score: 0.7 },
  ];
  const workingSetScores = new Map([[objectId(semanticWorking.key), 1.0]]);
  const tableScores = new Map([
    [objectId(semanticHigh.key), 100],
    [objectId(semanticFrecency.key), 40],
    [objectId(semanticTieLow.key), 5],
  ]);

  const results = searchSchema(fixture, "sales", 10, {
    includeComments: false,
    aliases,
    assetLinks,
    semanticHits,
    workingSetScores,
    tableScores,
  });

  // Tiers 0-4 come strictly before Tier 5; inside Tier 5 order is workingSet > semantic score > frecency.
  expect(results.map(({ table }) => table.key.name)).toEqual([
    "sales",
    "purchases",
    "sales_summary",
    "all_sales",
    "influencer_sale_goods",
    "metrics",
    "creator_sku",
    "kol_goods",
    "merchant_item",
    "merchant_item_archive",
  ]);
  expect(results[0].semanticMatch).toBeUndefined();
  expect(results[4].assetMatch).toEqual({ kind: "savedQuery", label: "sales report" });
  expect(results[4].semanticMatch).toBeUndefined();
  expect(results[6].semanticMatch).toEqual({ score: 0.65 });
  expect(results[7].semanticMatch).toEqual({ score: 0.92 });
  expect(results[8].semanticMatch).toEqual({ score: 0.7 });
  expect(results[9].semanticMatch).toEqual({ score: 0.7 });

  // When tiers 0-4 already fill `limit`, semantic hits are never added.
  const capped = searchSchema(fixture, "sales", 6, {
    includeComments: false,
    aliases,
    assetLinks,
    semanticHits,
    workingSetScores,
    tableScores,
  });
  expect(capped.map(({ table }) => table.key.name)).toEqual([
    "sales",
    "purchases",
    "sales_summary",
    "all_sales",
    "influencer_sale_goods",
    "metrics",
  ]);
  expect(capped.every((entry) => entry.semanticMatch === undefined)).toBe(true);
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
