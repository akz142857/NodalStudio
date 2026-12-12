import type { DatabaseSnapshot, SchemaChangeSet, SchemaOperation, TableDefinition } from "../platform";
import type { ChangeStatus } from "./schema-comparison";

const TABLE_CHILDREN = new Set(["column", "primaryKey", "foreignKey", "index", "constraint"]);

export function modelTableKey({ schema, name }: Pick<TableDefinition["key"], "schema" | "name">): string {
  return JSON.stringify([schema, name]);
}

export interface ModelTableChange {
  key: TableDefinition["key"];
  status: ChangeStatus;
  operations: SchemaOperation[];
}

export interface AttributionDiagnostics {
  ambiguous: number;
}

/** Index the latest operations once, while leaving the live graph's tables intact. */
export function collectModelTableChanges(snapshot: DatabaseSnapshot, changeSet: SchemaChangeSet, diagnostics?: AttributionDiagnostics) {
  if (changeSet.afterSnapshotId !== snapshot.id) return new Map<string, ModelTableChange>();
  const tables = new Map<string, TableDefinition>();
  for (const schema of snapshot.schemas) {
    for (const table of schema.tables) tables.set(modelTableKey(table.key), table);
  }
  return indexTableChanges(tables, changeSet.operations, diagnostics);
}

export function indexTableChanges(tables: ReadonlyMap<string, TableDefinition>, operations: readonly SchemaOperation[], diagnostics?: AttributionDiagnostics) {
  const result = new Map<string, ModelTableChange>();
  const qualifiedTables = new Map<string, string | null>();
  for (const [id, { key }] of tables) {
    const qualified = `${key.schema}.${key.name}`;
    // Child ownership has no escaping. Never guess between dotted identifiers.
    qualifiedTables.set(qualified, qualifiedTables.has(qualified) ? null : id);
  }

  for (const operation of operations) {
    const object = operation.object;
    const id = object.kind === "table" ? modelTableKey(object)
      : TABLE_CHILDREN.has(object.kind) ? qualifiedTables.get(object.schema) : undefined;
    if (id === null && diagnostics) diagnostics.ambiguous++;
    if (!id) continue;
    const table = tables.get(id);
    if (!table) continue;
    const entry: ModelTableChange = result.get(id) ?? { key: table.key, status: "modified", operations: [] };
    if (operation.operationType === "addTable") entry.status = "added";
    entry.operations.push(operation);
    result.set(id, entry);
  }
  return result;
}
