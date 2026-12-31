import type {
  ColumnDefinition,
  NetworkCellValue,
  NetworkColumnMeta,
  NetworkExpectedField,
  NetworkFieldUpdate,
  NetworkInsertField,
  NetworkKeyPredicate,
  NetworkTableRowChange,
  QueryCell,
  QueryColumn,
  TableDefinition,
  ViewDefinition,
} from "../../platform/types";

export const CHANGE_LIMIT = 100;

export type NetworkTableEditDisabledReason =
  | "readOnlyLock"
  | "webViewer"
  | "historyPreview"
  | "view"
  | "foreignTable"
  | "inheritedTable"
  | "noUniqueKey";

export type NetworkTableEditability =
  | { editable: true; keyColumns: string[] }
  | { editable: false; reason: NetworkTableEditDisabledReason };

export interface AssessNetworkTableEditabilityInput {
  runtimeKind?: "desktop" | "web";
  historyPreview?: boolean;
  readOnlyLock?: boolean;
  databaseType: "postgreSql" | "mySql" | "sqlite";
  table: TableDefinition | ViewDefinition;
  verifiedUniqueKeys?: readonly (readonly string[])[];
}

export type CellEditBlockReason = "generated" | "binary" | "truncated";

export interface NetworkOriginalRow {
  key: NetworkKeyPredicate[];
  cells: QueryCell[];
  /** Full untruncated cells loaded on demand via fetchNetworkTableRow, keyed by column name. */
  fullCells?: Record<string, QueryCell>;
}

export type NetworkRowDraft =
  | { kind: "insert"; fields: Map<string, NetworkCellValue> }
  | { kind: "update"; original: NetworkOriginalRow; fields: Map<string, NetworkCellValue> }
  | { kind: "delete"; original: NetworkOriginalRow; previousFields?: Map<string, NetworkCellValue> };

export interface NetworkDraftCounts {
  insertCount: number;
  updateCount: number;
  deleteCount: number;
  total: number;
}

function normalizeDatabaseType(databaseType: string): string {
  return databaseType.trim().toLowerCase().replace(/\s+/g, " ");
}

export function isFloatDatabaseType(databaseType: string): boolean {
  const normalized = normalizeDatabaseType(databaseType);
  return /^(?:float|float4|float8|double|double precision|real)(?:\s*\([^)]*\))?(?:\s+unsigned)?$/.test(normalized);
}

export function isNumericDatabaseType(databaseType: string): boolean {
  const normalized = normalizeDatabaseType(databaseType);
  return /^(?:tinyint|smallint|mediumint|int|integer|bigint|int2|int4|int8|decimal|numeric|dec|fixed|float|float4|float8|double|double precision|real|year)(?:\s*\([^)]*\))?(?:\s+unsigned)?$/.test(normalized);
}

export function isBinaryDatabaseType(databaseType: string): boolean {
  const normalized = normalizeDatabaseType(databaseType);
  return /^(?:bytea|binary|varbinary|tinyblob|blob|mediumblob|longblob|bit|geometry|point|linestring|polygon|multipoint|multilinestring|multipolygon|geometrycollection)(?:\s*\([^)]*\))?$/.test(normalized);
}

export function isJsonDatabaseType(databaseType: string): boolean {
  const normalized = normalizeDatabaseType(databaseType);
  return normalized === "json" || normalized === "jsonb";
}

export function isBooleanDatabaseType(databaseType: string): boolean {
  const normalized = normalizeDatabaseType(databaseType);
  return normalized === "bool" || normalized === "boolean";
}

export function defaultValueKindForType(databaseType: string): "boolean" | "number" | "json" | "text" {
  if (isBooleanDatabaseType(databaseType)) return "boolean";
  if (isNumericDatabaseType(databaseType)) return "number";
  if (isJsonDatabaseType(databaseType)) return "json";
  return "text";
}

export function assessNetworkTableEditability({
  runtimeKind,
  historyPreview = false,
  readOnlyLock = false,
  databaseType,
  table,
  verifiedUniqueKeys,
}: AssessNetworkTableEditabilityInput): NetworkTableEditability {
  if (runtimeKind !== "desktop") {
    return { editable: false, reason: "webViewer" };
  }
  if (historyPreview) {
    return { editable: false, reason: "historyPreview" };
  }
  if (readOnlyLock) {
    return { editable: false, reason: "readOnlyLock" };
  }
  if (!("columns" in table)) {
    return { editable: false, reason: "view" };
  }
  if (databaseType !== "postgreSql" && databaseType !== "mySql") {
    return { editable: false, reason: "noUniqueKey" };
  }
  if (table.tableKind === "foreign") {
    return { editable: false, reason: "foreignTable" };
  }
  if (databaseType === "postgreSql" && table.includesInheritedRows) {
    return { editable: false, reason: "inheritedTable" };
  }

  const columnsByName = new Map(table.columns.map((column) => [column.name, column]));
  const isUsableKey = (keyColumns: readonly string[]): boolean =>
    keyColumns.length > 0 && keyColumns.every((columnName) => {
      const column = columnsByName.get(columnName);
      return column !== undefined
        && !column.nullable
        && !column.generated
        && !isBinaryDatabaseType(column.formattedType || column.typeName);
    });

  if (table.primaryKey && isUsableKey(table.primaryKey.columns)) {
    return { editable: true, keyColumns: [...table.primaryKey.columns] };
  }

  for (const index of table.indexes) {
    if (index.unique && !index.predicate && isUsableKey(index.columns)) {
      return { editable: true, keyColumns: [...index.columns] };
    }
  }

  if (verifiedUniqueKeys) {
    for (const candidate of verifiedUniqueKeys) {
      if (isUsableKey(candidate)) {
        return { editable: true, keyColumns: [...candidate] };
      }
    }
  }

  return { editable: false, reason: "noUniqueKey" };
}

export function isCellTruncated(cell: QueryCell | undefined): boolean {
  return Boolean(cell && (cell.kind === "text" || cell.kind === "json") && cell.truncated);
}

export function getCellEditBlockReason(
  cell: QueryCell | undefined,
  column: { generated?: boolean; databaseType: string },
): CellEditBlockReason | undefined {
  if (column.generated) return "generated";
  if (cell?.kind === "binary" || isBinaryDatabaseType(column.databaseType)) return "binary";
  if (isCellTruncated(cell)) return "truncated";
  return undefined;
}

export function isCellDirectlyEditable(
  cell: QueryCell | undefined,
  column: { generated?: boolean; databaseType: string },
): boolean {
  return getCellEditBlockReason(cell, column) === undefined;
}

export function isCellEligibleForFullFetch(
  cell: QueryCell | undefined,
  column: { generated?: boolean; databaseType: string },
): boolean {
  return !column.generated
    && !isBinaryDatabaseType(column.databaseType)
    && isCellTruncated(cell);
}

export function queryCellToNetworkValue(
  cell: QueryCell | undefined,
  databaseType: string,
): NetworkCellValue | undefined {
  if (!cell) return undefined;
  switch (cell.kind) {
    case "null":
      return { kind: "null" };
    case "boolean":
      return { kind: "boolean", value: cell.value };
    case "number":
      return { kind: "number", value: String(cell.value) };
    case "text": {
      if (cell.truncated) return undefined;
      if (isNumericDatabaseType(databaseType) && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(cell.value.trim())) {
        return { kind: "number", value: cell.value };
      }
      if (isJsonDatabaseType(databaseType)) {
        return { kind: "json", value: cell.value };
      }
      return { kind: "text", value: cell.value };
    }
    case "json": {
      if (cell.truncated) return undefined;
      return { kind: "json", value: cell.raw ?? JSON.stringify(cell.value) };
    }
    case "binary":
      return undefined;
  }
}

export function networkValuesEqual(
  a: NetworkCellValue,
  b: NetworkCellValue | undefined,
): boolean {
  if (!b || a.kind !== b.kind) return false;
  if (a.kind === "null" || a.kind === "default") return true;
  if (a.kind === "boolean" && b.kind === "boolean") return a.value === b.value;
  if (a.kind === "number" && b.kind === "number") return a.value === b.value;
  if (a.kind === "text" && b.kind === "text") return a.value === b.value;
  if (a.kind === "json" && b.kind === "json") return a.value === b.value;
  return false;
}

export function networkCellValueToDisplayQueryCell(value: NetworkCellValue): QueryCell {
  switch (value.kind) {
    case "null":
      return { kind: "null" };
    case "default":
      return { kind: "text", value: "DEFAULT", truncated: false };
    case "boolean":
      return { kind: "boolean", value: value.value };
    case "number":
      return { kind: "text", value: value.value, truncated: false };
    case "text":
      return { kind: "text", value: value.value, truncated: false };
    case "json":
      return { kind: "text", value: value.value, truncated: false };
  }
}

export function buildNetworkColumnMetas(
  queryColumns: readonly QueryColumn[],
  tableColumns?: readonly ColumnDefinition[],
): NetworkColumnMeta[] {
  const byName = new Map(tableColumns?.map((column) => [column.name, column]));
  return queryColumns.map((column) => {
    const def = byName.get(column.name);
    return {
      name: column.name,
      databaseType: column.databaseType || def?.formattedType || def?.typeName || "text",
      nullable: def ? def.nullable : true,
      generated: def ? def.generated : false,
    };
  });
}

export function buildRowKeyPredicates(
  keyColumns: readonly string[],
  columns: readonly Pick<NetworkColumnMeta, "name" | "databaseType">[],
  cells: readonly QueryCell[],
): NetworkKeyPredicate[] | undefined {
  if (keyColumns.length === 0) return undefined;
  const indexByName = new Map(columns.map((column, index) => [column.name, index]));
  const predicates: NetworkKeyPredicate[] = [];

  for (const keyColumn of keyColumns) {
    const columnIndex = indexByName.get(keyColumn);
    if (columnIndex === undefined) return undefined;
    const column = columns[columnIndex];
    const cell = cells[columnIndex];
    if (!cell || cell.kind === "null" || cell.kind === "binary" || isCellTruncated(cell)) {
      return undefined;
    }
    const value = queryCellToNetworkValue(cell, column.databaseType);
    if (!value || value.kind === "null" || value.kind === "default") {
      return undefined;
    }
    predicates.push({
      column: column.name,
      databaseType: column.databaseType,
      value,
    });
  }

  return predicates;
}

export function networkRowDraftId(key: readonly NetworkKeyPredicate[]): string {
  return `pk:${JSON.stringify(key.map((part) => [part.column, part.value]))}`;
}

export function rowHasTruncatedCells(
  cells: readonly QueryCell[],
  columns: readonly NetworkColumnMeta[],
  fullCells?: Record<string, QueryCell>,
): boolean {
  return columns.some((column, index) => {
    const effectiveCell = fullCells?.[column.name] ?? cells[index];
    return isCellEligibleForFullFetch(effectiveCell, column);
  });
}

export function countNetworkDraftChanges(
  drafts: ReadonlyMap<string, NetworkRowDraft>,
): NetworkDraftCounts {
  let insertCount = 0;
  let updateCount = 0;
  let deleteCount = 0;
  for (const draft of drafts.values()) {
    if (draft.kind === "insert") insertCount += 1;
    else if (draft.kind === "update") updateCount += 1;
    else deleteCount += 1;
  }
  return {
    insertCount,
    updateCount,
    deleteCount,
    total: insertCount + updateCount + deleteCount,
  };
}

/** Resolve the intended key, including explicit inserts and updates that change a key.
 * Generated/default keys cannot be inferred from the preview. */
export function reviewRowKey(change: NetworkTableRowChange, keyColumns: string[]): NetworkKeyPredicate[] | undefined {
  if (change.kind === "delete") return change.key;
  const key: NetworkKeyPredicate[] = [];
  for (const column of keyColumns) {
    const field = change.fields.find((item) => item.column === column)
      ?? (change.kind === "update" ? change.key.find((item) => item.column === column) : undefined);
    if (!field || field.value.kind === "null" || field.value.kind === "default") return undefined;
    key.push({ column, databaseType: field.databaseType, value: field.value });
  }
  return key.length ? key : undefined;
}

export function buildNetworkTableChanges(
  drafts: ReadonlyMap<string, NetworkRowDraft>,
  columns: readonly NetworkColumnMeta[],
): NetworkTableRowChange[] {
  if (drafts.size > CHANGE_LIMIT) {
    throw new Error(`Too many pending row changes (${drafts.size}); maximum is ${CHANGE_LIMIT} per batch.`);
  }

  const columnByName = new Map(columns.map((column, index) => [column.name, { meta: column, index }]));
  const changes: NetworkTableRowChange[] = [];

  for (const draft of drafts.values()) {
    if (draft.kind === "insert") {
      const fields: NetworkInsertField[] = [];
      for (const [columnName, value] of draft.fields) {
        const entry = columnByName.get(columnName);
        if (!entry || entry.meta.generated) continue;
        fields.push({
          column: columnName,
          databaseType: entry.meta.databaseType,
          value,
        });
      }
      changes.push({ kind: "insert", fields });
      continue;
    }

    if (draft.original.key.length === 0) {
      throw new Error("Cannot serialize row mutation without a valid non-null row key.");
    }

    if (draft.kind === "update") {
      const fields: NetworkFieldUpdate[] = [];
      for (const [columnName, value] of draft.fields) {
        const entry = columnByName.get(columnName);
        if (!entry || entry.meta.generated) continue;
        const originalCell = draft.original.fullCells?.[columnName] ?? draft.original.cells[entry.index];
        const originalValue = queryCellToNetworkValue(originalCell, entry.meta.databaseType);
        const skipOptimisticCheck = isFloatDatabaseType(entry.meta.databaseType);
        const update: NetworkFieldUpdate = {
          column: columnName,
          databaseType: entry.meta.databaseType,
          value,
          ...(originalValue !== undefined ? { originalValue } : {}),
          ...(skipOptimisticCheck ? { skipOptimisticCheck: true } : {}),
        };
        fields.push(update);
      }
      if (fields.length > 0) {
        changes.push({
          kind: "update",
          key: draft.original.key,
          fields,
        });
      }
      continue;
    }

    // delete
    const keyColumnNames = new Set(draft.original.key.map((part) => part.column));
    const expectedOriginalFields: NetworkExpectedField[] = [];
    for (const [index, column] of columns.entries()) {
      if (column.generated || keyColumnNames.has(column.name)) continue;
      if (isFloatDatabaseType(column.databaseType) || isBinaryDatabaseType(column.databaseType)) continue;
      const originalCell = draft.original.fullCells?.[column.name] ?? draft.original.cells[index];
      if (!originalCell || originalCell.kind === "binary" || isCellTruncated(originalCell)) continue;
      const value = queryCellToNetworkValue(originalCell, column.databaseType);
      if (!value) continue;
      expectedOriginalFields.push({
        column: column.name,
        databaseType: column.databaseType,
        value,
      });
    }
    changes.push({
      kind: "delete",
      key: draft.original.key,
      ...(expectedOriginalFields.length > 0 ? { expectedOriginalFields } : {}),
    });
  }

  return changes;
}
