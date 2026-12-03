import { describe, expect, it } from "vitest";
import type { ViewDefinition } from "../../platform/types";
import {
  buildViewDdl,
  buildViewDdlInput,
  extractViewQueryBody,
  formatViewDdlFromDefinition,
} from "./view-sql";

describe("view-sql", () => {
  it("extracts SELECT/WITH query body from SQLite CREATE VIEW definitions", () => {
    expect(
      extractViewQueryBody(
        'CREATE VIEW "main"."active_users" AS SELECT id, email FROM users WHERE active = 1;',
        "sqlite",
      ),
    ).toBe("SELECT id, email FROM users WHERE active = 1");

    expect(
      extractViewQueryBody(
        '-- leading comment\nCREATE TEMP VIEW IF NOT EXISTS "as_view" ("a", "b") AS\nWITH cte AS (SELECT 1 AS a, 2 AS b)\nSELECT a, b FROM cte;',
        "sqlite",
      ),
    ).toBe("WITH cte AS (SELECT 1 AS a, 2 AS b)\nSELECT a, b FROM cte");

    expect(
      extractViewQueryBody("SELECT 1 AS order_id;", "postgreSql"),
    ).toBe("SELECT 1 AS order_id");
  });

  it("renders PostgreSQL regular view, materialized view, refresh, and drop DDL deterministically", () => {
    expect(
      buildViewDdl("postgreSql", {
        kind: "replace",
        spec: {
          schema: "public",
          name: "recent_orders",
          selectSql: "SELECT id, total FROM orders WHERE total > 0;",
          materialized: false,
          securityInvoker: true,
          securityBarrier: true,
          checkOption: "LOCAL",
          comment: "Positive orders",
        },
      }),
    ).toBe(
      [
        'CREATE OR REPLACE VIEW "public"."recent_orders" WITH (security_invoker = true, security_barrier = true) AS',
        "SELECT id, total FROM orders WHERE total > 0",
        "WITH LOCAL CHECK OPTION;",
        "COMMENT ON VIEW \"public\".\"recent_orders\" IS 'Positive orders';",
      ].join("\n"),
    );

    expect(
      buildViewDdl("postgreSql", {
        kind: "create",
        spec: {
          schema: "analytics",
          name: "monthly_sales",
          selectSql: "SELECT date_trunc('month', created_at) AS month, SUM(total) FROM orders GROUP BY 1",
          materialized: true,
          withData: false,
        },
      }),
    ).toBe(
      [
        'CREATE MATERIALIZED VIEW "analytics"."monthly_sales" AS',
        "SELECT date_trunc('month', created_at) AS month, SUM(total) FROM orders GROUP BY 1",
        "WITH NO DATA;",
      ].join("\n"),
    );

    expect(
      buildViewDdl("postgreSql", {
        kind: "refreshMaterialized",
        schema: "analytics",
        name: "monthly_sales",
        concurrently: true,
      }),
    ).toBe('REFRESH MATERIALIZED VIEW CONCURRENTLY "analytics"."monthly_sales";');

    expect(
      buildViewDdl("postgreSql", {
        kind: "drop",
        schema: "analytics",
        name: "monthly_sales",
        materialized: true,
        cascade: true,
      }),
    ).toBe('DROP MATERIALIZED VIEW "analytics"."monthly_sales" CASCADE;');
  });

  it("renders MySQL view DDL with algorithm, definer, sql security, and check option", () => {
    expect(
      buildViewDdl("mySql", {
        kind: "replace",
        spec: {
          schema: "shop",
          name: "vip_users",
          selectSql: "SELECT id, name FROM users WHERE tier = 'vip'",
          algorithm: "MERGE",
          definer: "app@%",
          sqlSecurity: "INVOKER",
          checkOption: "CASCADED",
        },
      }),
    ).toBe(
      [
        "CREATE OR REPLACE ALGORITHM = MERGE DEFINER = `app`@`%` SQL SECURITY INVOKER VIEW `shop`.`vip_users` AS",
        "SELECT id, name FROM users WHERE tier = 'vip'",
        "WITH CASCADED CHECK OPTION;",
      ].join("\n"),
    );

    expect(
      buildViewDdl("mySql", {
        kind: "create",
        spec: {
          schema: "shop",
          name: "simple_v",
          selectSql: "SELECT 1",
          definer: "CURRENT_USER",
        },
      }),
    ).toBe("CREATE VIEW `shop`.`simple_v` AS\nSELECT 1;");

    expect(
      buildViewDdl("mySql", {
        kind: "drop",
        schema: "shop",
        name: "vip_users",
      }),
    ).toBe("DROP VIEW `shop`.`vip_users`;");
  });

  it("renders SQLite create, transactional replace, and drop DDL and builds sqlite/network inputs", () => {
    expect(
      buildViewDdl("sqlite", {
        kind: "replace",
        spec: {
          schema: "main",
          name: "active_items",
          selectSql: "SELECT id FROM items WHERE active = 1",
        },
      }),
    ).toBe(
      [
        "BEGIN TRANSACTION;",
        'DROP VIEW IF EXISTS "main"."active_items";',
        'CREATE VIEW "main"."active_items" AS',
        "SELECT id FROM items WHERE active = 1;",
        "COMMIT;",
      ].join("\n"),
    );

    const sqliteInput = buildViewDdlInput(
      { databaseType: "sqlite", sourceId: "src-sqlite", filePath: "/tmp/app.db" },
      { kind: "drop", schema: "main", name: "active_items" },
    );
    expect(sqliteInput).toEqual({
      sourceId: "src-sqlite",
      databaseType: "sqlite",
      sqliteFilePath: "/tmp/app.db",
      action: { kind: "drop", schema: "main", name: "active_items" },
    });

    const viewDef: ViewDefinition = {
      key: { kind: "view", schema: "shop", name: "vip_users" },
      definition: "SELECT id FROM users",
      materialized: false,
      comment: null,
      viewMeta: {
        algorithm: "TEMPTABLE",
        definer: "CURRENT_USER",
        sqlSecurity: "INVOKER",
        checkOption: "LOCAL",
      },
    };
    expect(formatViewDdlFromDefinition("mySql", viewDef)).toContain(
      "CREATE ALGORITHM = TEMPTABLE SQL SECURITY INVOKER VIEW `shop`.`vip_users` AS",
    );
  });
});
