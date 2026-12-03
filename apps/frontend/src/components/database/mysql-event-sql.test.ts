import { describe, expect, it } from "vitest";
import type { ProgramDefinition } from "../../platform/types";
import {
  MYSQL_EVENT_INTERVAL_UNITS,
  buildMySqlEventDdl,
  extractDefinerUser,
  formatMySqlDefiner,
  formatMySqlEventFromProgram,
  isValidMySqlDefiner,
  mapMySqlEventStatusToTarget,
  quoteMySqlIdent,
  quoteMySqlString,
} from "./mysql-event-sql";

describe("mysql-event-sql", () => {
  it("exports the complete MySQL event interval unit list", () => {
    expect(MYSQL_EVENT_INTERVAL_UNITS).toEqual([
      "YEAR",
      "QUARTER",
      "MONTH",
      "DAY",
      "HOUR",
      "MINUTE",
      "WEEK",
      "SECOND",
      "MICROSECOND",
      "YEAR_MONTH",
      "DAY_HOUR",
      "DAY_MINUTE",
      "DAY_SECOND",
      "HOUR_MINUTE",
      "HOUR_SECOND",
      "MINUTE_SECOND",
      "DAY_MICROSECOND",
      "HOUR_MICROSECOND",
      "MINUTE_MICROSECOND",
      "SECOND_MICROSECOND",
    ]);
  });

  it("quotes identifiers and escapes strings safely", () => {
    expect(quoteMySqlIdent("my`event")).toBe("`my``event`");
    expect(quoteMySqlString("it's a \\test")).toBe("'it''s a \\\\test'");
  });

  it("omits DEFINER for CURRENT_USER or empty values, formats user@host with backticks, and rejects bare definers without @", () => {
    expect(formatMySqlDefiner("")).toBeUndefined();
    expect(formatMySqlDefiner("CURRENT_USER")).toBeUndefined();
    expect(formatMySqlDefiner("current_user()")).toBeUndefined();
    expect(formatMySqlDefiner("ops_admin@10.0.%")).toBe("`ops_admin`@`10.0.%`");
    expect(formatMySqlDefiner("'ops_admin'@'localhost'")).toBe("`ops_admin`@`localhost`");
    expect(formatMySqlDefiner("`ops_admin`@`%`")).toBe("`ops_admin`@`%`");
    expect(formatMySqlDefiner("bare_user")).toBeUndefined();
    expect(isValidMySqlDefiner("")).toBe(true);
    expect(isValidMySqlDefiner("CURRENT_USER")).toBe(true);
    expect(isValidMySqlDefiner("ops_admin@%")).toBe(true);
    expect(isValidMySqlDefiner("bare_user")).toBe(false);
    expect(isValidMySqlDefiner("'unterminated@localhost")).toBe(false);
    expect(extractDefinerUser("CURRENT_USER")).toBeUndefined();
    expect(extractDefinerUser("'alice'@'%'")).toBe("alice");
    expect(extractDefinerUser("bob@localhost")).toBe("bob");
  });

  it("builds CREATE EVENT with timezone header, CURRENT_USER omission, EVERY schedule, STARTS/ENDS offsets, comment, and compound BEGIN...END body", () => {
    const ddl = buildMySqlEventDdl({
      kind: "create",
      spec: {
        schema: "flow_prod",
        name: "purge_old_logs",
        definer: "CURRENT_USER",
        timeZone: "+08:00",
        schedule: {
          kind: "every",
          intervalValue: "1",
          intervalField: "DAY",
          starts: "2026-12-03T02:00",
          startsInterval: { value: "15", unit: "MINUTE" },
          ends: "2027-12-03 02:00:00",
          endsInterval: { value: "1 06", unit: "DAY_HOUR" },
        },
        onCompletion: "PRESERVE",
        status: "ENABLE",
        comment: "Purge O'Brien's audit logs",
        body: "BEGIN\n  DELETE FROM audit_logs WHERE created_at < NOW() - INTERVAL 90 DAY;\nEND",
      },
    });

    expect(ddl).toBe([
      "SET SESSION time_zone = '+08:00';",
      "CREATE EVENT `flow_prod`.`purge_old_logs`",
      "ON SCHEDULE EVERY 1 DAY STARTS '2026-12-03 02:00:00' + INTERVAL 15 MINUTE ENDS '2027-12-03 02:00:00' + INTERVAL '1 06' DAY_HOUR",
      "ON COMPLETION PRESERVE",
      "ENABLE",
      "COMMENT 'Purge O''Brien''s audit logs'",
      "DO",
      "BEGIN\n  DELETE FROM audit_logs WHERE created_at < NOW() - INTERVAL 90 DAY;\nEND;",
    ].join("\n"));
  });

  it("builds ALTER EVENT with explicit DEFINER, AT schedule with CURRENT_TIMESTAMP + INTERVAL, and empty comment", () => {
    const ddl = buildMySqlEventDdl({
      kind: "alter",
      spec: {
        schema: "app`db",
        name: "run_once",
        definer: "admin@%",
        timeZone: "UTC",
        schedule: {
          kind: "at",
          timestamp: "CURRENT_TIMESTAMP",
          interval: { value: "2", unit: "HOUR" },
        },
        onCompletion: "NOT PRESERVE",
        status: "DISABLE ON SLAVE",
        comment: "",
        body: "CALL refresh_summary();",
      },
    });

    expect(ddl).toBe([
      "SET SESSION time_zone = 'UTC';",
      "ALTER DEFINER = `admin`@`%` EVENT `app``db`.`run_once`",
      "ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 2 HOUR",
      "ON COMPLETION NOT PRESERVE",
      "DISABLE ON SLAVE",
      "COMMENT ''",
      "DO CALL refresh_summary();",
    ].join("\n"));
  });

  it("matches Rust timestamp rules: allows CURRENT_TIMESTAMP, CURRENT_TIMESTAMP(), NOW() unquoted, and quotes CURRENT_TIMESTAMP(3)", () => {
    const baseSpec = {
      schema: "app",
      name: "ts_check",
      definer: "CURRENT_USER",
      onCompletion: "NOT PRESERVE" as const,
      status: "ENABLE" as const,
      body: "DO 1",
    };
    expect(buildMySqlEventDdl({
      kind: "create",
      spec: { ...baseSpec, schedule: { kind: "at", timestamp: "current_timestamp()" } },
    })).toContain("ON SCHEDULE AT CURRENT_TIMESTAMP\n");

    expect(buildMySqlEventDdl({
      kind: "create",
      spec: { ...baseSpec, schedule: { kind: "at", timestamp: "now()" } },
    })).toContain("ON SCHEDULE AT NOW()\n");

    expect(buildMySqlEventDdl({
      kind: "create",
      spec: { ...baseSpec, schedule: { kind: "at", timestamp: "CURRENT_TIMESTAMP(3)" } },
    })).toContain("ON SCHEDULE AT 'CURRENT_TIMESTAMP(3)'\n");
  });

  it("builds SET STATUS and DROP EVENT statements without timezone header", () => {
    expect(buildMySqlEventDdl({
      kind: "setStatus",
      schema: "app",
      name: "nightly_job",
      status: "DISABLE",
    })).toBe("ALTER EVENT `app`.`nightly_job`\nDISABLE;");

    expect(buildMySqlEventDdl({
      kind: "drop",
      schema: "app",
      name: "nightly_job",
    })).toBe("DROP EVENT `app`.`nightly_job`;");
  });

  it("maps event status enums and formats DDL from ProgramDefinition", () => {
    expect(mapMySqlEventStatusToTarget("ENABLED")).toBe("ENABLE");
    expect(mapMySqlEventStatusToTarget("DISABLED")).toBe("DISABLE");
    expect(mapMySqlEventStatusToTarget("SLAVESIDE_DISABLED")).toBe("DISABLE ON SLAVE");

    const program: ProgramDefinition = {
      key: { kind: "event", schema: "shop", name: "expire_carts" },
      definition: "-- legacy",
      arguments: "",
      language: "SQL",
      resultType: null,
      owner: "shop@%",
      table: null,
      enabled: "ENABLED",
      eventMeta: {
        definer: "shop@%",
        status: "ENABLED",
        onCompletion: "PRESERVE",
        scheduleType: "RECURRING",
        intervalValue: "30",
        intervalField: "MINUTE",
        starts: "2026-01-01 00:00:00",
        ends: null,
        timeZone: "+08:00",
        comment: "Clean stale carts",
        body: "DELETE FROM carts WHERE updated_at < NOW() - INTERVAL 1 DAY",
      },
    };
    const ddl = formatMySqlEventFromProgram(program);
    expect(ddl).toContain("SET SESSION time_zone = '+08:00';");
    expect(ddl).toContain("CREATE DEFINER = `shop`@`%` EVENT `shop`.`expire_carts`");
    expect(ddl).toContain("ON SCHEDULE EVERY 30 MINUTE STARTS '2026-01-01 00:00:00'");
    expect(ddl).toContain("DO DELETE FROM carts WHERE updated_at < NOW() - INTERVAL 1 DAY;");
  });
});
