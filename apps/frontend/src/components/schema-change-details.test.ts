import { describe, expect, it } from "vitest";
import { createTranslator } from "../i18n";
import type { DatabaseSnapshot, SchemaOperation, TableDefinition } from "../platform";
import { operationProperties, propertyLabel, propertyValue } from "./schema-change-details";

const table: TableDefinition = {
  key: { kind: "table", schema: "public", name: "orders" }, tableKind: "ordinary", comment: "Order data",
  columns: [], primaryKey: { name: "orders_pk", columns: ["id"] },
  foreignKeys: [{ name: "orders_fk", columns: ["account_id"], referencedSchema: "crm", referencedTable: "accounts",
    referencedColumns: ["id"], onUpdate: "CASCADE", onDelete: "RESTRICT", matchType: "SIMPLE", deferrable: true, initiallyDeferred: false }],
  indexes: [{ name: "orders_idx", method: "btree", columns: ["id"], unique: true, primary: false, predicate: "id > 0" }],
  constraints: [{ name: "orders_check", constraintType: "check", definition: "CHECK (total > 0)" }],
};
const snapshot: DatabaseSnapshot = {
  id: "after", sourceId: "source", capturedAt: "2026-10-13T00:00:00Z", fingerprint: "test",
  database: { name: "app", databaseType: "postgreSql", version: "17" },
  schemas: [{ name: "public", tables: [table],
    views: [{ key: { kind: "view", schema: "public", name: "recent_orders" }, definition: "SELECT * FROM orders", materialized: true, comment: "Recent orders" }],
    enums: [{ key: { kind: "enum", schema: "public", name: "order_status" }, values: ["pending", "ready"] }] }],
};

describe("snapshot change details", () => {
  it.each([
    { kind: "table", schema: "public", name: "orders", properties: { schema: "public", name: "orders", comment: "Order data", primaryKey: table.primaryKey } },
    { kind: "primaryKey", schema: "public.orders", name: "orders_pk", properties: { name: "orders_pk", columns: ["id"] } },
    { kind: "foreignKey", schema: "public.orders", name: "orders_fk", properties: { referencedSchema: "crm", onDelete: "RESTRICT", deferrable: true } },
    { kind: "index", schema: "public.orders", name: "orders_idx", properties: { predicate: "id > 0", unique: true } },
    { kind: "constraint", schema: "public.orders", name: "orders_check", properties: { constraintType: "check", definition: "CHECK (total > 0)" } },
    { kind: "view", schema: "public", name: "recent_orders", properties: { definition: "SELECT * FROM orders", materialized: true, comment: "Recent orders" } },
    { kind: "enum", schema: "public", name: "order_status", properties: { values: ["pending", "ready"] } },
  ])("retrieves $kind properties omitted by operation summaries", ({ kind, schema, name, properties }) => {
    const operation: SchemaOperation = { operationType: "addTable", object: { kind, schema, name }, risk: "low", before: null, after: "Summary" };
    expect(operationProperties(snapshot, operation, "after")).toMatchObject(properties);
  });

  it("resolves PostgreSQL sequence, extension and custom type details by their full keys", () => {
    const key = (kind: string) => ({ kind, schema: "public", name: "same" });
    const project = { ...snapshot, schemas: [{ ...snapshot.schemas[0],
      sequences: [{ key: key("sequence"), dataType: "bigint", startValue: 1, minValue: 1, maxValue: "9223372036854775807", incrementBy: 2, cycle: false, cacheSize: 1 }],
      extensions: [{ key: key("extension"), version: "2.0", relocatable: false }],
      customTypes: [{ key: key("customType"), typeKind: "domain", definition: "price > 0" }],
    }] };
    const extract = (kind: string, operationType: SchemaOperation["operationType"]) => operationProperties(project,
      { object: key(kind), operationType, before: null, after: "new", risk: "low" }, "after");
    expect(extract("sequence", "alterSequence")).toMatchObject({ incrementBy: 2, maxValue: "9223372036854775807" });
    expect(extract("extension", "addExtension")).toMatchObject({ version: "2.0" });
    expect(extract("customType", "addCustomType")).toMatchObject({ definition: "price > 0" });
  });

  it("does not take a same-name object from another schema", () => {
    const operation: SchemaOperation = { operationType: "addIndex", object: { kind: "index", schema: "crm.orders", name: "orders_idx" }, risk: "low", before: null, after: "Summary" };
    expect(operationProperties(snapshot, operation, "after")).toBeUndefined();
  });

  it("does not guess when qualified child keys are ambiguous", () => {
    const ambiguous = { ...snapshot, schemas: [{ ...snapshot.schemas[0], tables: [
      { ...table, key: { ...table.key, schema: "tenant.eu", name: "orders" } },
      { ...table, key: { ...table.key, schema: "tenant", name: "eu.orders" } },
    ] }] };
    const operation: SchemaOperation = { operationType: "dropPrimaryKey", object: { kind: "primaryKey", schema: "tenant.eu.orders", name: "orders_pk" }, risk: "high", before: "id", after: null };
    expect(operationProperties(ambiguous, operation, "before")).toBeUndefined();
  });

  it("resolves MySQL event properties and formats Event status labels instead of Trigger status", () => {
    const eventSnap: DatabaseSnapshot = {
      ...snapshot,
      database: { name: "app", databaseType: "mySql", version: "8.0.36" },
      schemas: [
        {
          ...snapshot.schemas[0],
          programs: [
            {
              key: { kind: "event", schema: "public", name: "nightly_cleanup" },
              definition: "DELETE FROM logs;",
              arguments: "",
              language: "SQL",
              resultType: null,
              owner: "ops@%",
              table: null,
              enabled: "DISABLED",
            },
          ],
        },
      ],
    };
    const operation: SchemaOperation = {
      operationType: "alterProgram",
      object: { kind: "event", schema: "public", name: "nightly_cleanup" },
      risk: "medium",
      before: "ENABLED",
      after: "DISABLED",
    };
    expect(operationProperties(eventSnap, operation, "after")).toMatchObject({
      schema: "public",
      name: "nightly_cleanup",
      enabled: "DISABLED",
    });
    const en = createTranslator("en");
    const zh = createTranslator("zh-CN");
    expect(propertyLabel("enabled", "event", en)).toBe("Event status");
    expect(propertyLabel("enabled", "event", zh)).toBe("事件状态");
    expect(propertyLabel("enabled", "trigger", en)).toBe("Trigger status");
    expect(propertyLabel("enabled", "trigger", zh)).toBe("触发器状态");
    expect(propertyValue("DISABLED", en, "enabled")).toBe("Disabled");
    expect(propertyValue("SLAVESIDE_DISABLED", zh, "enabled")).toBe("从库禁用");
  });
});
