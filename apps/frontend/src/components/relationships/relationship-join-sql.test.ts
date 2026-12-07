import { describe, expect, it } from "vitest";
import { buildRelationshipJoinSql } from "./relationship-join-sql";

describe("buildRelationshipJoinSql", () => {
  it("generates a PostgreSQL INNER JOIN for a non-null foreign key", () => {
    const sql = buildRelationshipJoinSql({
      sourceSchema: "public",
      sourceTable: "employee",
      sourceColumns: ["dept_id"],
      targetSchema: "public",
      targetTable: "department",
      targetColumns: ["dept_id"],
      nullable: false,
      dialect: "postgreSql",
    });

    expect(sql).toContain('FROM "public"."employee" AS e');
    expect(sql).toContain('INNER JOIN "public"."department" AS d');
    expect(sql).toContain('ON e."dept_id" = d."dept_id"');
    expect(sql).toContain("LIMIT 100;");
  });

  it("generates a MySQL LEFT JOIN for nullable composite keys and self-references", () => {
    const sql = buildRelationshipJoinSql({
      sourceTable: "app.employee",
      sourceColumns: ["tenant_id", "manager_id"],
      targetTable: "app.employee",
      targetColumns: ["tenant_id", "emp_id"],
      nullable: true,
      dialect: "mySql",
    });

    expect(sql).toContain("FROM `app`.`employee` AS e1");
    expect(sql).toContain("LEFT JOIN `app`.`employee` AS e2");
    expect(sql).toContain("ON e1.`tenant_id` = e2.`tenant_id`");
    expect(sql).toContain("AND e1.`manager_id` = e2.`emp_id`");
  });

  it("avoids generating reserved 2-letter SQL keywords as table aliases", () => {
    const sql = buildRelationshipJoinSql({
      sourceSchema: "public",
      sourceTable: "orders",
      sourceColumns: ["owner_id"],
      targetSchema: "public",
      targetTable: "owners",
      targetColumns: ["id"],
      nullable: false,
      dialect: "postgreSql",
    });

    expect(sql).not.toContain(" AS or");
    expect(sql).toContain('FROM "public"."orders" AS o1');
    expect(sql).toContain('INNER JOIN "public"."owners" AS o2');
  });
});
