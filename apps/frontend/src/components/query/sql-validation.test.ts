import { describe, expect, it } from "vitest";
import { planSqlExecution, currentSqlStatement, validateSqlText, currentPostgresStatement, validatePostgresSqlText } from "./sql-validation";

describe("PostgreSQL syntax validation", () => {
  it("accepts a complete select and reports an incomplete expression", () => {
    expect(validatePostgresSqlText("SELECT id FROM public.users WHERE active = true;")).toEqual([]);
    expect(validatePostgresSqlText("SELECT (")).not.toEqual([]);
  });
});

describe("current statement execution", () => {
  it("uses the cursor statement, including a final statement without a delimiter", () => {
    const sql = "SELECT 1;\n\nSELECT 2";
    expect(currentPostgresStatement(sql, 3)).toBe("SELECT 1;");
    expect(currentPostgresStatement(sql, sql.indexOf("2"))).toBe("SELECT 2");
    expect(currentPostgresStatement(sql, sql.length)).toBe("SELECT 2");
    expect(currentPostgresStatement(" -- no SQL;\n/* yet; */", 10)).toBe("");
  });
  it.each([
    "SELECT 'value; still one';",
    'SELECT "semi;colon" FROM public.t;',
    "SELECT $$dollar;literal$$;",
    "SELECT $tag$dollar;literal$tag$;",
    "SELECT E'escaped\\'; still one';",
    "SELECT 1 /* outer; /* inner; */ end; */;",
    "SELECT 1 -- comment;\n + 2;",
  ])("keeps a complete statement with embedded delimiters: %s", (first) => {
    const sql = `${first}\nSELECT 9;`;
    expect(currentPostgresStatement(sql, 4)).toBe(first);
    expect(currentPostgresStatement(sql, sql.indexOf("9"))).toBe("SELECT 9;");
  });
});


describe("MySQL lexical boundaries", () => {
  it.each(["SELECT `semi;colon` FROM `order``item`;", "SELECT 'escaped\\';still one';", "SELECT 1 # comment;\n + 2;"])("keeps literals, quoted names and comments together: %s", (first) => {
    const sql = `${first}\nSELECT 9;`;
    expect(currentSqlStatement(sql, 1, "mySql")).toBe(first);
    expect(currentSqlStatement(sql, sql.indexOf("9"), "mySql")).toBe("SELECT 9;");
    expect(validateSqlText(first, "mySql")).toEqual([]);
  });
});

it("uses SQLite lexical boundaries for quoted identifiers and accepts SQLite expressions", () => {
  const text = "SELECT [a;b], 'x;y' FROM main.t; SELECT json_extract('{}', '$.x');";
  expect(currentSqlStatement(text, 5, "sqlite")).toBe("SELECT [a;b], 'x;y' FROM main.t;");
  expect(validateSqlText("SELECT strftime('%Y', 'now'), 1 || 'x'", "sqlite")).toEqual([]);
});

describe("Query editor execution routing", () => {
  it.each([
    ["-- structure change\nALTER TABLE `app`.`orders` ADD COLUMN tag BIGINT COMMENT 'example; note', ADD KEY idx_tag (tag);", "ddl"],
    ["CREATE UNIQUE INDEX idx_tag ON orders (tag);", "ddl"],
    ["DROP INDEX idx_tag ON orders;", "ddl"],
    ["SELECT 'one;two'; -- trailing comment;", "query"],
    ["SELECT 'one;two'; WITH ids AS (SELECT 1) SELECT * FROM ids;", "query"],
    ["WITH ids AS (SELECT 1) SELECT * FROM ids;", "query"],
    ["(SELECT 1) UNION ALL SELECT 2;", "query"],
    ["WITH ids AS (SELECT 1) UPDATE orders SET id = 0;", "unsupported"],
    ["UPDATE orders SET tag = 0;", "unsupported"],
    ["CREATE VIEW example AS SELECT 1;", "unsupported"],
    ["SELECT 1; ALTER TABLE orders ADD COLUMN tag INT;", "multiple"],
    [";; -- no statement;\n/* nor here; */", "empty"],
  ])("classifies %s as %s", (sql, expected) => {
    expect(planSqlExecution(sql, "mySql").kind).toBe(expected);
  });

  it.each([
    ["mySql", "SELECT `a;b` FROM orders;", "SELECT 2 # inside; comment\n + 3;"],
    ["postgreSql", "SELECT $tag$a;b$tag$;", "SELECT 2 /* outer; /* inner; */ end; */;"],
    ["sqlite", "SELECT [a;b] FROM orders;", "SELECT 'c;d';"],
  ] as const)("keeps %s statement boundaries and comments", (dialect, first, second) => {
    expect(planSqlExecution(`; -- leading; comment\n${first}\n;;\n${second} -- trailing; comment`, dialect)).toEqual({
      kind: "query",
      statements: [`-- leading; comment\n${first}`, `${second} -- trailing; comment`],
    });
  });

  it("passes MySQL executable comments between statements to native validation", () => {
    expect(planSqlExecution("SELECT 1; /*!40101 SET @value = 1 */; SELECT 2;", "mySql")).toEqual({
      kind: "query",
      statements: ["SELECT 1;", "/*!40101 SET @value = 1 */ SELECT 2;"],
    });
  });

  it.each([
    ["postgreSql", "WITH removed AS (DELETE FROM orders RETURNING id) SELECT id FROM removed;"],
    ["postgreSql", "SELECT id INTO order_ids FROM orders;"],
    ["postgreSql", "SELECT * FROM orders FOR NO KEY UPDATE;"],
    ["mySql", "SELECT * FROM orders LOCK IN SHARE MODE;"],
    ["mySql", "SELECT GET_LOCK('orders', 1);"],
    ["mySql", "EXPLAIN ANALYZE SELECT * FROM orders;"],
  ] as const)("offers write review for %s SQL with write-sensitive clauses: %s", (dialect, sql) => {
    expect(planSqlExecution(sql, dialect)).toMatchObject({ requiresWriteAccess: true });
  });

  it.each([
    ["mySql", "SHOW TABLES;", "query"],
    ["mySql", "SHOW CREATE TABLE orders;", "query"],
    ["mySql", "DESCRIBE orders;", "query"],
    ["mySql", "DESC orders;", "query"],
    ["mySql", "EXPLAIN SELECT * FROM orders;", "query"],
    ["mySql", "EXPLAIN FORMAT=JSON SELECT * FROM orders;", "query"],
    ["mySql", "EXPLAIN orders;", "query"],
    ["mySql", "EXPLAIN ANALYZE SELECT * FROM orders;", "unsupported"],
    ["mySql", "EXPLAIN ANALYZE UPDATE orders SET total = 0;", "unsupported"],
    ["mySql", "EXPLAIN ANALYZE DELETE FROM orders;", "unsupported"],
    ["mySql", "EXPLAIN DELETE FROM orders;", "unsupported"],
    ["mySql", "EXPLAIN UPDATE orders SET total = 0;", "unsupported"],
    ["postgreSql", "SHOW search_path;", "query"],
    ["postgreSql", "EXPLAIN (FORMAT JSON) SELECT * FROM public.orders;", "query"],
    ["postgreSql", "EXPLAIN ANALYZE SELECT * FROM public.orders;", "unsupported"],
    ["postgreSql", "EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM public.orders;", "unsupported"],
    ["postgreSql", "EXPLAIN DELETE FROM public.orders WHERE id = 1;", "unsupported"],
    ["postgreSql", "EXPLAIN UPDATE public.orders SET total = 1;", "unsupported"],
    ["postgreSql", "EXPLAIN ANALYZE DELETE FROM public.orders WHERE id = 1;", "unsupported"],
    ["postgreSql", "EXPLAIN (ANALYZE) UPDATE public.orders SET total = 1;", "unsupported"],
    ["postgreSql", "EXPLAIN ANALYZE WITH d AS (DELETE FROM public.orders RETURNING *) SELECT * FROM d;", "unsupported"],
    ["postgreSql", "EXPLAIN WITH d AS (DELETE FROM public.orders RETURNING *) SELECT * FROM d;", "unsupported"],
    ["sqlite", "SHOW TABLES;", "unsupported"],
    ["sqlite", "EXPLAIN SELECT 1;", "unsupported"],
  ] as const)("classifies diagnostic SQL (%s) %s as %s", (dialect, sql, expected) => {
    expect(planSqlExecution(sql, dialect).kind).toBe(expected);
  });
});
