import { describe, expect, it } from "vitest";
import type { ProgramDefinition } from "../../platform/types";
import {
  buildRoutineActionSql,
  buildRoutineAlterCharacteristicsSql,
  buildRoutineDdlInput,
  buildRoutineDropSql,
  buildRoutineTemplate,
  deriveRoutineIdentityArguments,
  detectMySqlCharacteristicOnlyEdit,
  formatRoutineDdl,
  parseRoutineHeader,
  splitRoutineKeyName,
} from "./routine-sql";

describe("routine-sql", () => {
  it("splits PostgreSQL routine key names with embedded identity arguments cleanly", () => {
    expect(splitRoutineKeyName("calc_tax(amount numeric)")).toEqual({
      baseName: "calc_tax",
      identityArgs: "amount numeric",
    });
    expect(splitRoutineKeyName("calc_tax()")).toEqual({
      baseName: "calc_tax",
      identityArgs: "",
    });
    expect(splitRoutineKeyName("calc_tax")).toEqual({
      baseName: "calc_tax",
      identityArgs: undefined,
    });
  });

  it("derives PG identity arguments from key.name instead of DEFAULT/OUT arguments and never doubles parens in DROP/format", () => {
    const pgDefaultArgFunc: ProgramDefinition = {
      key: { kind: "function", schema: "public", name: "calc_discount(price numeric, currency text)" },
      definition: "SELECT price;",
      arguments: "price numeric DEFAULT 0, currency text DEFAULT 'USD', OUT result numeric",
      language: "sql",
      resultType: "numeric",
      owner: "postgres",
      table: null,
      enabled: null,
    };

    expect(deriveRoutineIdentityArguments(pgDefaultArgFunc)).toBe("price numeric, currency text");
    expect(
      buildRoutineDropSql(
        "postgreSql",
        "function",
        "public",
        pgDefaultArgFunc.key.name,
        deriveRoutineIdentityArguments(pgDefaultArgFunc),
        false,
      ),
    ).toBe('DROP FUNCTION "public"."calc_discount"(price numeric, currency text);');

    // Also works for zero-arg PG function key "ping()"
    const pgZeroArg: ProgramDefinition = {
      ...pgDefaultArgFunc,
      key: { kind: "function", schema: "public", name: "ping()" },
      arguments: "OUT status text",
    };
    expect(deriveRoutineIdentityArguments(pgZeroArg)).toBe("");
    expect(buildRoutineDropSql("postgreSql", "function", "public", pgZeroArg.key.name, "")).toBe(
      'DROP FUNCTION "public"."ping"();',
    );

    // formatRoutineDdl uses bare name without duplicating signature in identifier
    const formatted = formatRoutineDdl("postgreSql", pgDefaultArgFunc);
    expect(formatted).toContain('CREATE OR REPLACE FUNCTION "public"."calc_discount"(price numeric DEFAULT 0, currency text DEFAULT \'USD\', OUT result numeric)');
  });

  it("builds PostgreSQL and MySQL templates for functions and procedures", () => {
    const pgFunc = buildRoutineTemplate({
      dialect: "postgreSql",
      routineKind: "function",
      schema: "public",
      name: "calc_tax",
      parameters: "amount numeric",
      returnType: "numeric",
      language: "plpgsql",
      securityType: "DEFINER",
      deterministic: true,
      dataAccess: "READS SQL DATA",
    });
    expect(pgFunc).toContain('CREATE OR REPLACE FUNCTION "public"."calc_tax"(amount numeric)');
    expect(pgFunc).toContain("RETURNS numeric");
    expect(pgFunc).toContain("LANGUAGE plpgsql");

    const mysqlProc = buildRoutineTemplate({
      dialect: "mySql",
      routineKind: "procedure",
      schema: "shop",
      name: "archive_orders",
      parameters: "IN cutoff_days INT",
      returnType: "",
      language: "SQL",
      securityType: "INVOKER",
      deterministic: false,
      dataAccess: "MODIFIES SQL DATA",
    });
    expect(mysqlProc).toContain("CREATE PROCEDURE `shop`.`archive_orders`(IN cutoff_days INT)");
    expect(mysqlProc).toContain("SQL SECURITY INVOKER");
  });

  it("formats existing PostgreSQL and MySQL routines cleanly", () => {
    const pgProgram: ProgramDefinition = {
      key: { kind: "function", schema: "public", name: "double_it(x integer)" },
      definition: 'CREATE OR REPLACE FUNCTION public.double_it(x integer)\n RETURNS integer\n LANGUAGE sql\nAS $function$ SELECT x * 2; $function$',
      arguments: "x integer",
      language: "sql",
      resultType: "integer",
      owner: "postgres",
      table: null,
      enabled: null,
    };
    expect(formatRoutineDdl("postgreSql", pgProgram)).toBe(pgProgram.definition);

    const mysqlProgram: ProgramDefinition = {
      key: { kind: "function", schema: "shop", name: "full_name" },
      definition: "RETURN CONCAT(first_name, ' ', last_name);",
      arguments: "first_name VARCHAR(50), last_name VARCHAR(50)",
      language: "SQL",
      resultType: "VARCHAR(101)",
      owner: "app@%",
      table: null,
      enabled: null,
      routineMeta: {
        securityType: "INVOKER",
        deterministic: true,
        sqlDataAccess: "NO SQL",
        comment: "Joins first and last name",
      },
    };
    const formatted = formatRoutineDdl("mySql", mysqlProgram);
    expect(formatted).toContain("CREATE DEFINER = `app`@`%` FUNCTION `shop`.`full_name`(first_name VARCHAR(50), last_name VARCHAR(50))");
    expect(formatted).toContain("RETURNS VARCHAR(101)");
    expect(formatted).toContain("DETERMINISTIC");
    expect(formatted).toContain("NO SQL");
    expect(formatted).toContain("SQL SECURITY INVOKER");
    expect(formatted).toContain("COMMENT 'Joins first and last name'");
  });

  it("parses routine headers across PG and MySQL dialects for create-mode drift checks", () => {
    expect(parseRoutineHeader('-- comment\nCREATE OR REPLACE FUNCTION "public"."net_amount"(gross numeric) RETURNS numeric')).toEqual({
      routineKind: "function",
      schema: "public",
      name: "net_amount",
    });
    expect(parseRoutineHeader("CREATE DEFINER = `app`@`%` PROCEDURE IF NOT EXISTS `shop`.`sync_all`() BEGIN END")).toEqual({
      routineKind: "procedure",
      schema: "shop",
      name: "sync_all",
    });
    expect(parseRoutineHeader("SELECT 1")).toBeUndefined();
  });

  it("renders MySQL DROP + CREATE preview on replace and PostgreSQL signature DROP with CASCADE", () => {
    const mysqlReplace = buildRoutineActionSql("mySql", {
      kind: "replace",
      routineKind: "procedure",
      schema: "shop",
      name: "sync_stock",
      ddlSql: "CREATE PROCEDURE `shop`.`sync_stock`()\nBEGIN\n  SELECT 1;\nEND",
    });
    expect(mysqlReplace).toContain("DROP PROCEDURE IF EXISTS `shop`.`sync_stock`;");
    expect(mysqlReplace).toContain("CREATE PROCEDURE `shop`.`sync_stock`()");

    const pgDrop = buildRoutineActionSql("postgreSql", {
      kind: "drop",
      routineKind: "function",
      schema: "public",
      name: "calc_tax(amount numeric)",
      identityArguments: "amount numeric",
      cascade: true,
    });
    expect(pgDrop).toBe('DROP FUNCTION "public"."calc_tax"(amount numeric) CASCADE;');

    const input = buildRoutineDdlInput(
      {
        databaseType: "postgreSql",
        sourceId: "src-pg",
        host: "localhost",
        port: 5432,
        database: "app",
        username: "postgres",
        profileUpdatedAt: "2026-12-03T00:00:00Z",
      },
      {
        kind: "drop",
        routineKind: "function",
        schema: "public",
        name: "calc_tax(amount numeric)",
        identityArguments: "amount numeric",
      },
    );
    expect(input.databaseType).toBe("postgreSql");
    expect(input.action.kind).toBe("drop");
  });

  it("detects MySQL metadata-only characteristic edits for ALTER fast path and falls back to replace for body/signature changes", () => {
    const baseline = [
      "CREATE DEFINER = `app`@`%` PROCEDURE `shop`.`reconcile_orders`(IN batch_size INT)",
      "NOT DETERMINISTIC",
      "READS SQL DATA",
      "SQL SECURITY DEFINER",
      "COMMENT 'Nightly reconciliation'",
      "BEGIN",
      "  SELECT COUNT(*) FROM orders;",
      "END",
    ].join("\n");

    const metadataOnlyEdit = baseline
      .replace("SQL SECURITY DEFINER", "SQL SECURITY INVOKER")
      .replace("COMMENT 'Nightly reconciliation'", "COMMENT 'Hourly reconciliation'");

    expect(detectMySqlCharacteristicOnlyEdit(baseline, metadataOnlyEdit)).toEqual({
      sqlSecurity: "INVOKER",
      comment: "Hourly reconciliation",
    });

    const alterSql = buildRoutineAlterCharacteristicsSql("procedure", "shop", "reconcile_orders", {
      sqlSecurity: "INVOKER",
      comment: "Hourly reconciliation",
    });
    expect(alterSql).toBe(
      "ALTER PROCEDURE `shop`.`reconcile_orders` SQL SECURITY INVOKER COMMENT 'Hourly reconciliation';",
    );

    // Body change must NOT use ALTER fast path.
    const bodyEdit = baseline.replace("SELECT COUNT(*) FROM orders;", "SELECT 1;");
    expect(detectMySqlCharacteristicOnlyEdit(baseline, bodyEdit)).toBeUndefined();

    // DETERMINISTIC change is NOT supported by MySQL ALTER and must fall back to replace.
    const detEdit = baseline.replace("NOT DETERMINISTIC", "DETERMINISTIC");
    expect(detectMySqlCharacteristicOnlyEdit(baseline, detEdit)).toBeUndefined();

    // Parameter signature change must fall back to replace.
    const sigEdit = baseline.replace("IN batch_size INT", "IN batch_size BIGINT");
    expect(detectMySqlCharacteristicOnlyEdit(baseline, sigEdit)).toBeUndefined();
  });
});
