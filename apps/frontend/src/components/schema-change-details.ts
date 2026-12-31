import { translateUiLabel } from "../i18n/business-labels";
import { createTranslator, type Translate } from "../i18n";
import type { DatabaseSnapshot, ObjectKey, SchemaOperation, TableDefinition } from "../platform";

export type ObjectProperties = Record<string, unknown>;

export function changeLabel(value: string): string {
  const label = value.replace(/([a-z])([A-Z])/g, "$1 $2");
  return label.charAt(0).toUpperCase() + label.slice(1).toLowerCase();
}

export function snapshotDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function tableForChild(snapshot: DatabaseSnapshot, key: ObjectKey): TableDefinition | undefined {
  // Child keys use the qualified table as their schema. Match the whole key:
  // splitting on a dot breaks database identifiers that themselves contain dots.
  const matches = snapshot.schemas.flatMap((schema) => schema.tables)
    .filter((table) => `${table.key.schema}.${table.key.name}` === key.schema);
  return matches.length === 1 ? matches[0] : undefined;
}

function flattenKey(object: { key: ObjectKey }): ObjectProperties {
  const { key, ...properties } = object;
  return { schema: key.schema, name: key.name, ...properties };
}

/** Resolve the actual snapshot definition, rather than the lossy diff summary. */
export function operationProperties(
  snapshot: DatabaseSnapshot,
  operation: SchemaOperation,
  side: "before" | "after",
): ObjectProperties | undefined {
  const key = operation.object;
  if (operation.operationType === "alterDependencies") {
    return { dependencies: snapshot.schemas.flatMap(s => s.dependencies ?? []).filter(d => d.source.kind === key.kind && d.source.schema === key.schema && d.source.name === key.name).map(d => d.target) };
  }
  if (["table", "view", "enum", "sequence", "customType", "extension", "function", "procedure", "trigger", "event"].includes(key.kind)) {
    const objects = snapshot.schemas.flatMap((schema) => {
      if (key.kind === "table") return schema.tables.map(flattenKey);
      if (key.kind === "view") return schema.views.map(flattenKey);
      if (key.kind === "enum") return schema.enums.map(flattenKey);
      if (key.kind === "sequence") return (schema.sequences ?? []).map(flattenKey);
      if (key.kind === "customType") return (schema.customTypes ?? []).map(flattenKey);
      if (key.kind === "extension") return (schema.extensions ?? []).map(flattenKey);
      return (schema.programs ?? []).filter(p => p.key.kind === key.kind).map(flattenKey);
    });
    return objects.find((object) => object.schema === key.schema && object.name === key.name);
  }
  const table = tableForChild(snapshot, key);
  if (!table) return undefined;
  switch (key.kind) {
    case "column": {
      if (operation.operationType === "renameColumn" && side === "after") {
        // The engine writes "name: type nullable|not null" for inferred renames.
        // Match the full string so names containing colons remain unambiguous.
        const matches = table.columns.filter((column) => operation.after ===
          `${column.name}: ${column.formattedType}${column.nullable ? " nullable" : " not null"}`);
        return matches.length === 1 ? { ...matches[0] } : undefined;
      }
      const column = table.columns.find((item) => item.name === key.name);
      return column ? { ...column } : undefined;
    }
    case "primaryKey":
      return table.primaryKey?.name === key.name ? { ...table.primaryKey } : undefined;
    case "foreignKey": {
      const item = table.foreignKeys.find((item) => item.name === key.name);
      return item ? { ...item } : undefined;
    }
    case "index": {
      const item = table.indexes.find((item) => item.name === key.name);
      return item ? { ...item } : undefined;
    }
    case "constraint": {
      const item = table.constraints.find((item) => item.name === key.name);
      return item ? { ...item } : undefined;
    }
    default:
      return undefined;
  }
}

export const PROPERTY_LABELS: Record<string, string> = {
  name: "Name", schema: "Schema", tableKind: "Table kind", ordinalPosition: "Position",
  formattedType: "Data type", typeSchema: "Type schema", typeName: "Type name",
  nullable: "Nullable", defaultValue: "Default value", identity: "Identity",
  generated: "Generated", comment: "Comment", columns: "Columns", primaryKey: "Primary key",
  foreignKeys: "Foreign keys", indexes: "Indexes", constraints: "Constraints",
  referencedSchema: "Referenced schema", referencedTable: "Referenced table",
  referencedColumns: "Referenced columns", onUpdate: "On update", onDelete: "On delete",
  matchType: "Match type", deferrable: "Deferrable", initiallyDeferred: "Initially deferred",
  method: "Method", unique: "Unique", primary: "Primary", predicate: "Predicate",
  constraintType: "Constraint type", definition: "Definition", materialized: "Materialized",
  values: "Values", arguments: "Arguments", language: "Language", owner: "Owner", resultType: "Result type", enabled: "Enabled", table: "Attached relation", dependencies: "Dependencies",
};

export function propertyLabel(key: string, objectKind: string, t: Translate = createTranslator("en")): string {
  if (objectKind === "event" && key === "enabled") {
    return t("objects.eventStatus");
  }
  return translateUiLabel(PROPERTY_LABELS[key] ?? changeLabel(key), t);
}

export function propertyValue(value: unknown, t: Translate = createTranslator("en"), property?: string): string {
  if (property === "enabled") {
    if (value === "O") return t("objects.enabledO");
    if (value === "D") return t("objects.enabledD");
    if (value === "R") return t("objects.enabledR");
    if (value === "A" || value === "enabled") return t("objects.enabledA");
    if (value === "ENABLED") return t("objects.eventStatusEnabled");
    if (value === "DISABLED") return t("objects.eventStatusDisabled");
    if (value === "SLAVESIDE_DISABLED") return t("objects.eventStatusSlavesideDisabled");
  }
  if (value === undefined) return t("business.notPresent");
  if (value === null) return translateUiLabel("None", t);
  if (value === "") return translateUiLabel('"" (empty string)', t);
  if (typeof value === "boolean") return translateUiLabel(value ? "Yes" : "No", t);
  if (typeof value === "string" || typeof value === "number") return String(value);
  return JSON.stringify(value, null, 2);
}
