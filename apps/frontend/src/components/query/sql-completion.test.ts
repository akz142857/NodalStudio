import { acceptCompletion, autocompletion, CompletionContext, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { createTranslator } from "../../i18n";
import { objectId } from "../../graph/snapshot-search-index";
import { diagramColumn, diagramTable } from "../../test/diagram-comparison-fixture";
import { reportSnapshot } from "../../test/schema-report-fixture";
import { sqlLanguage } from "./sql-validation";
import { buildSqlCompletionCatalog, compareSqlCompletions, sqlCompletionContext, sqlCompletionSource } from "./sql-completion";

const t = createTranslator("en");
const catalog = buildSqlCompletionCatalog(reportSnapshot, t);
const mysqlCatalog = buildSqlCompletionCatalog({
  ...reportSnapshot,
  database: { ...reportSnapshot.database, databaseType: "mySql" },
}, t);
const orders = reportSnapshot.schemas[0].tables[1];
const customers = reportSnapshot.schemas[0].tables[0];
const state = (doc: string, dialect: "postgreSql" | "mySql" | "sqlite" = "postgreSql") => {
  const s = EditorState.create({ doc, extensions: [sqlLanguage(dialect)] });
  ensureSyntaxTree(s, doc.length, 500);
  return s;
};

async function acceptTopCompletion(doc: string, activeCatalog = catalog, pos = doc.length) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: pos },
      extensions: [
        sqlLanguage(activeCatalog.dialect),
        autocompletion({ interactionDelay: 0, override: [sqlCompletionSource(activeCatalog)] }),
      ],
    }),
    parent: host,
  });
  try {
    ensureSyntaxTree(view.state, doc.length, 500);
    view.focus();
    startCompletion(view);
    for (let i = 0; i < 10 && currentCompletions(view.state).length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const options = currentCompletions(view.state).map((option) => option.label);
    const accepted = acceptCompletion(view);
    return { doc: view.state.doc.toString(), options, accepted };
  } finally {
    view.destroy();
    host.remove();
  }
}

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

  it("replaces common SQL keyword/type/builtin prefixes without corrupting SQL", async () => {
    const fromOrder = "SELECT * FROM order";
    expect(sqlCompletionContext(state(fromOrder), fromOrder.length, catalog)).toMatchObject({
      mode: "tables",
      from: fromOrder.indexOf("order"),
      join: false,
    });
    const acceptedOrder = await acceptTopCompletion(fromOrder);
    expect(acceptedOrder.accepted).toBe(true);
    expect(acceptedOrder.doc).toBe('SELECT * FROM "orders"');
    expect(acceptedOrder.doc).not.toContain('order"orders"');

    const joinOrder = "SELECT * FROM public.customers JOIN order";
    expect(sqlCompletionContext(state(joinOrder), joinOrder.length, catalog)).toMatchObject({
      mode: "tables",
      join: true,
      from: joinOrder.indexOf("order"),
      tableKey: objectId(customers.key),
    });

    const fromGroup = "SELECT * FROM group";
    expect(sqlCompletionContext(state(fromGroup), fromGroup.length, catalog)).toMatchObject({
      mode: "tables",
      from: fromGroup.indexOf("group"),
    });

    const richSnapshot = {
      ...reportSnapshot,
      schemas: [{
        ...reportSnapshot.schemas[0],
        tables: [
          ...reportSnapshot.schemas[0].tables,
          diagramTable("events", [
            diagramColumn("user_id"),
            diagramColumn("date_created"),
            diagramColumn("name"),
            diagramColumn("count_total"),
          ]),
        ],
      }],
    };
    const richCatalog = buildSqlCompletionCatalog(richSnapshot, t);
    for (const [prefix, expectedCol] of [["user", "user_id"], ["date", "date_created"], ["name", "name"], ["count", "count_total"]] as const) {
      const sql = `SELECT * FROM public.events WHERE ${prefix}`;
      const ctx = sqlCompletionContext(state(sql), sql.length, richCatalog);
      expect(ctx).toMatchObject({ mode: "columns", from: sql.length - prefix.length });
      const accepted = await acceptTopCompletion(sql, richCatalog);
      expect(accepted.accepted).toBe(true);
      expect(accepted.doc).toBe(`SELECT * FROM public.events WHERE "${expectedCol}"`);
    }
  });

  it("completes inside parentheses and subqueries using inner scope", async () => {
    const parenCol = "SELECT * FROM public.orders WHERE (tot";
    expect(sqlCompletionContext(state(parenCol), parenCol.length, catalog)).toMatchObject({
      mode: "columns",
      from: parenCol.indexOf("tot"),
      tableKey: objectId(orders.key),
    });
    expect((await acceptTopCompletion(parenCol)).doc).toBe('SELECT * FROM public.orders WHERE ("total"');

    const joinOnParen = "SELECT * FROM public.orders o JOIN public.customers c ON (o.customer_id = c.";
    expect(sqlCompletionContext(state(joinOnParen), joinOnParen.length, catalog)).toMatchObject({
      mode: "columns",
      from: joinOnParen.length,
      tableKey: objectId(customers.key),
    });
    const joinResult = sqlCompletionSource(catalog)(new CompletionContext(state(joinOnParen), joinOnParen.length, true));
    expect(joinResult?.options.map((column) => column.label)).toEqual(customers.columns.map((column) => column.name));

    const subquery = "SELECT * FROM public.orders WHERE id IN (SELECT customer_id FROM public.customers WHERE ";
    expect(sqlCompletionContext(state(subquery), subquery.length, catalog)).toMatchObject({
      mode: "columns",
      from: subquery.length,
      tableKey: objectId(customers.key),
    });
    const subResult = sqlCompletionSource(catalog)(new CompletionContext(state(subquery), subquery.length, true));
    expect(subResult?.options.map((column) => column.label)).toEqual(customers.columns.map((column) => column.name));

    const subqueryName = "SELECT * FROM public.orders WHERE id IN (SELECT customer_id FROM public.customers WHERE name";
    expect((await acceptTopCompletion(subqueryName)).doc).toBe(
      'SELECT * FROM public.orders WHERE id IN (SELECT customer_id FROM public.customers WHERE "name"',
    );
  });

  it("handles quoted schemas and unclosed quote prefixes safely", async () => {
    const quotedPgSchema = 'SELECT * FROM "public".';
    const pgSchemaCtx = sqlCompletionContext(state(quotedPgSchema), quotedPgSchema.length, catalog);
    expect(pgSchemaCtx).toMatchObject({ mode: "tables", from: quotedPgSchema.length, schema: "public" });
    const pgSchemaResult = sqlCompletionSource(catalog)(new CompletionContext(state(quotedPgSchema), quotedPgSchema.length, true));
    expect(pgSchemaResult?.options.map((option) => option.label)).toEqual(["customers", "orders"]);

    const quotedMysqlSchema = "SELECT * FROM `public`.";
    const mysqlSchemaCtx = sqlCompletionContext(state(quotedMysqlSchema, "mySql"), quotedMysqlSchema.length, mysqlCatalog);
    expect(mysqlSchemaCtx).toMatchObject({ mode: "tables", from: quotedMysqlSchema.length, schema: "public" });
    const mysqlSchemaResult = sqlCompletionSource(mysqlCatalog)(new CompletionContext(state(quotedMysqlSchema, "mySql"), quotedMysqlSchema.length, true));
    expect(mysqlSchemaResult?.options.map((option) => option.label)).toEqual(["customers", "orders"]);
    expect((await acceptTopCompletion("SELECT * FROM `public`.ord", mysqlCatalog)).doc).toBe("SELECT * FROM `public`.`orders`");

    const unclosedTable = 'SELECT * FROM "ord';
    expect(sqlCompletionContext(state(unclosedTable), unclosedTable.length, catalog)).toMatchObject({
      mode: "tables",
      from: unclosedTable.indexOf("ord"),
      replaceFrom: unclosedTable.indexOf('"ord'),
    });
    expect((await acceptTopCompletion(unclosedTable)).doc).toBe('SELECT * FROM "orders"');

    const unclosedCol = 'SELECT * FROM public.orders o WHERE o."tot';
    expect(sqlCompletionContext(state(unclosedCol), unclosedCol.length, catalog)).toMatchObject({
      mode: "columns",
      from: unclosedCol.indexOf("tot"),
      replaceFrom: unclosedCol.indexOf('"tot'),
      tableKey: objectId(orders.key),
    });
    expect((await acceptTopCompletion(unclosedCol)).doc).toBe('SELECT * FROM public.orders o WHERE o."total"');

    const unclosedSchemaTable = 'SELECT * FROM "public"."ord';
    expect((await acceptTopCompletion(unclosedSchemaTable)).doc).toBe('SELECT * FROM "public"."orders"');
  });

  it("stops comma-join detection at ORDER BY / GROUP BY and other FROM-ending clauses", () => {
    const orderByComma = "SELECT * FROM public.orders ORDER BY id, ";
    expect(sqlCompletionContext(state(orderByComma), orderByComma.length, catalog)).toMatchObject({
      mode: "columns",
      from: orderByComma.length,
      tableKey: objectId(orders.key),
    });

    const groupByComma = "SELECT * FROM public.orders GROUP BY id, ";
    expect(sqlCompletionContext(state(groupByComma), groupByComma.length, catalog)).toMatchObject({
      mode: "columns",
      from: groupByComma.length,
      tableKey: objectId(orders.key),
    });

    const commaJoin = "SELECT * FROM public.orders, public.customers ORDER BY id, ";
    expect(sqlCompletionContext(state(commaJoin), commaJoin.length, catalog)).toMatchObject({
      mode: "all",
      from: commaJoin.length,
    });
  });

  it("short-circuits token scanning on huge VALUES statements", () => {
    const rows = Array.from({ length: 3000 }, (_, i) => `(${i}, ${i}, ${i * 10})`).join(", ");
    const huge = `INSERT INTO public.orders VALUES ${rows}; SELECT * FROM public.orders WHERE tot`;
    const start = performance.now();
    const ctx = sqlCompletionContext(state(huge), huge.length, catalog);
    const elapsed = performance.now() - start;
    expect(ctx).toMatchObject({ mode: "columns", from: huge.length - 3, tableKey: objectId(orders.key) });
    expect(elapsed).toBeLessThan(1_000);

    const hugeSingle = `INSERT INTO public.orders VALUES ${rows}`;
    const singleCtx = sqlCompletionContext(state(hugeSingle), hugeSingle.length, catalog);
    expect(singleCtx.mode).toBe("all");
  });
});
