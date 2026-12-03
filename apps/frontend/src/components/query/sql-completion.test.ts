import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { createTranslator } from "../../i18n";
import { objectId } from "../../graph/snapshot-search-index";
import { reportSnapshot } from "../../test/schema-report-fixture";
import { sqlLanguage } from "./sql-validation";
import { buildSqlCompletionCatalog, compareSqlCompletions, sqlCompletionContext, sqlCompletionSource } from "./sql-completion";

const catalog = buildSqlCompletionCatalog(reportSnapshot, createTranslator("en"));
const orders = reportSnapshot.schemas[0].tables[1];
const customers = reportSnapshot.schemas[0].tables[0];
const state = (doc: string) => EditorState.create({ doc, extensions: [sqlLanguage("postgreSql")] });

describe("SQL completion context", () => {
  it("completes a qualified alias as columns of the referenced table", () => {
    const sql = "SELECT * FROM public.orders AS o WHERE o.";
    const context = sqlCompletionContext(state(sql), sql.length, catalog);
    expect(context).toMatchObject({ mode: "columns", from: sql.length, tableKey: objectId(orders.key) });
    const result = sqlCompletionSource(catalog)(new CompletionContext(state(sql), sql.length, true));
    expect(result?.options.map((column) => column.label)).toEqual(orders.columns.map((column) => column.name));
  });

  it("handles FROM, JOIN and ORDER BY using the active dialect and ignores comments", () => {
    const from = "SELECT * FROM ";
    expect(sqlCompletionContext(state(from), from.length, catalog)).toMatchObject({ mode: "tables" });
    const join = "SELECT * FROM public.orders JOIN ";
    expect(sqlCompletionContext(state(join), join.length, catalog)).toMatchObject({ mode: "tables", join: true, tableKey: objectId(orders.key) });
    const order = 'SELECT * FROM public.orders AS "O" ORDER BY "O".';
    expect(sqlCompletionContext(state(order), order.length, catalog)).toMatchObject({ mode: "columns", tableKey: objectId(orders.key) });
    const comment = "SELECT * FROM public.orders -- o.";
    expect(sqlCompletionContext(state(comment), comment.length, catalog)).toMatchObject({ mode: "none" });
  });

  it("uses cooccurrence as a same-score comparison without adding a matcher boost", () => {
    const [a, b] = [orders, customers].map((table) => catalog.namespaceAndTables.find((option) => option.tableKey === objectId(table.key))!);
    expect([a, b].every((candidate) => candidate.boost === undefined)).toBe(true);
    const join = { from: 0, mode: "tables", join: true, tableKey: objectId(orders.key) } as const;
    expect(compareSqlCompletions(a, b, new Map([[a.tableKey!, 64]]), new Map([[b.tableKey!, 1]]), new Map(), join)).toBeGreaterThan(0);
  });
});
