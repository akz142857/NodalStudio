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
import { buildSqlCompletionCatalog, compareSqlCompletions, sqlCompletionContext, sqlCompletionResult, sqlCompletionSource } from "./sql-completion";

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
    const publicTables = buildSqlCompletionCatalog({
      ...reportSnapshot, schemas: [{ ...reportSnapshot.schemas[0], views: [] }],
    }, t);
    const fromOrder = "SELECT * FROM order";
    expect(sqlCompletionContext(state(fromOrder), fromOrder.length, catalog)).toMatchObject({
      mode: "tables",
      from: fromOrder.indexOf("order"),
      join: false,
    });
    const acceptedOrder = await acceptTopCompletion(fromOrder, publicTables);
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
    expect(pgSchemaResult?.options.map((option) => option.label)).toEqual(["customers", "orders", "order_totals"]);

    const quotedMysqlSchema = "SELECT * FROM `public`.";
    const mysqlSchemaCtx = sqlCompletionContext(state(quotedMysqlSchema, "mySql"), quotedMysqlSchema.length, mysqlCatalog);
    expect(mysqlSchemaCtx).toMatchObject({ mode: "tables", from: quotedMysqlSchema.length, schema: "public" });
    const mysqlSchemaResult = sqlCompletionSource(mysqlCatalog)(new CompletionContext(state(quotedMysqlSchema, "mySql"), quotedMysqlSchema.length, true));
    expect(mysqlSchemaResult?.options.map((option) => option.label)).toEqual(["customers", "orders", "order_totals"]);
    expect((await acceptTopCompletion("SELECT * FROM `public`.orders", mysqlCatalog)).doc).toBe("SELECT * FROM `public`.`orders`");

    const unclosedTable = 'SELECT * FROM "ord';
    expect(sqlCompletionContext(state(unclosedTable), unclosedTable.length, catalog)).toMatchObject({
      mode: "tables",
      from: unclosedTable.indexOf("ord"),
      replaceFrom: unclosedTable.indexOf('"ord'),
    });
    const publicTables = buildSqlCompletionCatalog({
      ...reportSnapshot, schemas: [{ ...reportSnapshot.schemas[0], views: [] }],
    }, t);
    expect((await acceptTopCompletion(unclosedTable, publicTables)).doc).toBe('SELECT * FROM "orders"');

    const unclosedCol = 'SELECT * FROM public.orders o WHERE o."tot';
    expect(sqlCompletionContext(state(unclosedCol), unclosedCol.length, catalog)).toMatchObject({
      mode: "columns",
      from: unclosedCol.indexOf("tot"),
      replaceFrom: unclosedCol.indexOf('"tot'),
      tableKey: objectId(orders.key),
    });
    expect((await acceptTopCompletion(unclosedCol)).doc).toBe('SELECT * FROM public.orders o WHERE o."total"');

    const unclosedSchemaTable = 'SELECT * FROM "public"."ord';
    expect((await acceptTopCompletion(unclosedSchemaTable, publicTables)).doc).toBe('SELECT * FROM "public"."orders"');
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
      mode: "columns",
      from: commaJoin.length,
    });
    const result = sqlCompletionSource(catalog)(new CompletionContext(state(commaJoin), commaJoin.length, true));
    expect(result?.options.map((option) => option.label)).toEqual(["id", "customer_id", "total", "id", "name"]);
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
    expect(singleCtx.mode).toBe("none");
  });

  it.each(["postgreSql", "mySql", "sqlite"] as const)("keeps literals and parameters out of %s completion", (dialect) => {
    const activeCatalog = buildSqlCompletionCatalog({
      ...reportSnapshot, database: { ...reportSnapshot.database, databaseType: dialect },
    }, t);
    const cases = [
      "LIMIT 10", "LIMIT 10, 20", "LIMIT 10 OFFSET ", "OFFSET 1",
      "WHERE total = 1.2e-7", "WHERE total = .5", "WHERE total = 0x10", "WHERE total = NULL", "WHERE total = TRUE",
      "WHERE total = 10 ", "WHERE total = 0b", "WHERE total = b'100'", "WHERE total = b'tot", "WHERE total = x'tot", "WHERE total = 1. ",
      "WHERE total = :total", "WHERE total = :tot", "WHERE total = $1", "WHERE total = ?",
      "WHERE total = @tot", "WHERE total = 'tot", "WHERE total = 'tot'",
      "WHERE total = 1 -- tot", "WHERE total = 1 /* tot",
    ];
    for (const suffix of cases) {
      const sql = `SELECT * FROM public.orders ${suffix}`;
      const completion = sqlCompletionSource(activeCatalog);
      expect(completion(new CompletionContext(state(sql, dialect), sql.length, false)), sql).toBeNull();
      expect(completion(new CompletionContext(state(sql, dialect), sql.length, true)), sql).toBeNull();
    }
  });

  it("keeps automatic options local and requires a typed prefix for unscoped explicit completion", () => {
    const source = sqlCompletionSource(catalog);
    for (const sql of ["SELECT ", "SELECT total", "SELECT * FROM missing."]) {
      expect(source(new CompletionContext(state(sql), sql.length, false)), sql).toBeNull();
    }
    expect(source(new CompletionContext(state(""), 0, true))).toBeNull();
    const unscoped = "SELECT total";
    expect(source(new CompletionContext(state(unscoped), unscoped.length, true))?.options.map((option) => option.label)).toContain("total");
  });

  it("qualifies JOIN candidates and blocks columns from unknown qualifiers and other SELECTs", async () => {
    const join = "SELECT * FROM public.orders o JOIN public.customers c ON na";
    expect((await acceptTopCompletion(join)).doc).toBe('SELECT * FROM public.orders o JOIN public.customers c ON "c"."name"');
    const hidden = "SELECT * FROM public.orders o WHERE orders.";
    expect((await acceptTopCompletion(hidden)).accepted).toBe(false);
    const compound = "SELECT * FROM public.orders o UNION SELECT * FROM public.customers c WHERE na";
    expect((await acceptTopCompletion(compound)).doc).toBe('SELECT * FROM public.orders o UNION SELECT * FROM public.customers c WHERE "name"');
  });

  it("derives explicit CTE and subquery projections without inventing wildcard columns", async () => {
    const cte = "WITH report(order_total) AS (SELECT total FROM public.orders) SELECT * FROM report r WHERE r.ord";
    expect((await acceptTopCompletion(cte)).doc).toBe('WITH report(order_total) AS (SELECT total FROM public.orders) SELECT * FROM report r WHERE r."order_total"');
    const subquery = "SELECT * FROM (SELECT total AS projected FROM public.orders) q WHERE q.pro";
    expect((await acceptTopCompletion(subquery)).doc).toBe('SELECT * FROM (SELECT total AS projected FROM public.orders) q WHERE q."projected"');
    const unknownProjection = "WITH orders AS (SELECT * FROM public.customers) SELECT * FROM orders WHERE orders.";
    expect((await acceptTopCompletion(unknownProjection)).accepted).toBe(false);
  });

  it("replaces a partial identifier including its existing suffix and closing quote", async () => {
    const prefix = 'SELECT * FROM public.orders WHERE "tot';
    expect((await acceptTopCompletion(prefix + 'zzz"', catalog, prefix.length)).doc).toBe('SELECT * FROM public.orders WHERE "total"');
  });

  it("bounds the candidate list before CodeMirror sorts it and keeps a specific prefix searchable", () => {
    const large = buildSqlCompletionCatalog({
      ...reportSnapshot, schemas: [{ ...reportSnapshot.schemas[0], tables: Array.from({ length: 500 }, (_, index) => diagramTable(`orders_${index}`)) }],
    }, t);
    const broad = "SELECT * FROM orders_";
    const exact = "SELECT * FROM orders_499";
    const options = (sql: string) => sqlCompletionSource(large)(new CompletionContext(state(sql), sql.length, false))?.options ?? [];
    expect(options(broad).length).toBeLessThanOrEqual(120);
    expect(options(exact).map((option) => option.label)).toContain("orders_499");

    const targetTableKey = large.namespaceAndTables.find((option) => option.label === "orders_499")?.tableKey;
    expect(targetTableKey).toBeTruthy();
    const ranking = {
      tables: new Map([[targetTableKey!, 50]]),
      related: new Map<string, number>(),
      columns: new Map<string, number>(),
    };
    const rankedResult = sqlCompletionResult(
      large,
      new CompletionContext(state(broad), broad.length, false),
      sqlCompletionContext(state(broad), broad.length, large),
      () => true,
      ranking,
    );
    expect(rankedResult?.options.length).toBeLessThanOrEqual(120);
    expect(rankedResult?.options[0]?.label).toBe("orders_499");
  });
});
