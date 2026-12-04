import type { DatabaseSnapshot, KnowledgeState, ObjectKey, TableDefinition } from "../platform";

export const objectId = (key: ObjectKey) => JSON.stringify([key.schema, key.name]);
export const objectLabel = (key: ObjectKey) => `${key.schema}.${key.name}`;

export function normalizeSearchText(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export function splitIdentifierTokens(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)
    .filter(Boolean);
}

export function stemEnglish(word: string): string {
  const lower = word.toLowerCase();
  if (lower.length > 4 && lower.endsWith("ies")) return `${lower.slice(0, -3)}y`;
  if (lower.length > 4 && /(?:ses|xes|zes|ches|shes)$/.test(lower)) return lower.slice(0, -2);
  if (lower.length > 3 && lower.endsWith("s") && !lower.endsWith("ss") && !lower.endsWith("us")) return lower.slice(0, -1);
  return lower;
}

export function indexedText(value: string) {
  const folded = value.normalize("NFKC");
  const tokens = splitIdentifierTokens(folded);
  const lower = normalizeSearchText(folded);
  return { lower, tokens, stems: tokens.map(stemEnglish) };
}

export type IndexedText = ReturnType<typeof indexedText>;

function indexTable(table: TableDefinition) {
  return {
    table,
    id: objectId(table.key),
    name: indexedText(table.key.name),
    qualified: indexedText(objectLabel(table.key)),
    comment: indexedText(table.comment ?? ""),
    columns: table.columns.map((column) => ({
      column,
      name: indexedText(column.name),
      comment: indexedText(column.comment ?? ""),
    })),
  };
}

function makeSnapshotSearchIndex(snapshot: DatabaseSnapshot) {
  const tables = snapshot.schemas.flatMap((schema) => schema.tables.map(indexTable));
  const byTable = new Map(tables.map((entry) => [entry.table, entry]));
  const owners = new Map<string, TableDefinition | null>();
  function addOwner(key: string, table: TableDefinition) {
    if (!owners.has(key)) owners.set(key, table);
    else if (owners.get(key) !== table) owners.set(key, null);
  }
  for (const { table, id, columns } of tables) {
    addOwner(`table:${id}`, table);
    for (const { column } of columns) {
      addOwner(`column:${JSON.stringify([objectLabel(table.key), column.name])}`, table);
    }
  }
  function knowledgeOwner(state: KnowledgeState) {
    return owners.get(`${state.objectKey.kind}:${objectId(state.objectKey)}`);
  }
  return { tables, byTable, knowledgeOwner };
}

type SnapshotSearchIndex = ReturnType<typeof makeSnapshotSearchIndex>;
const indexes = new WeakMap<DatabaseSnapshot, SnapshotSearchIndex>();

export function snapshotSearchIndex(snapshot: DatabaseSnapshot): SnapshotSearchIndex {
  const existing = indexes.get(snapshot);
  if (existing) return existing;
  const index = makeSnapshotSearchIndex(snapshot);
  indexes.set(snapshot, index);
  return index;
}
