import type { Translate } from "../i18n";
import type {
  CustomTypeDefinition,
  DatabaseSnapshot,
  EnumDefinition,
  ExtensionDefinition,
  IndexDefinition,
  ObjectKey,
  ProgramDefinition,
  SequenceDefinition,
  ViewDefinition,
} from "../platform/types";

export interface SchemaIndexObject {
  key: ObjectKey;
  ownerName: string;
  ownerKind: "table" | "view";
  index: IndexDefinition;
}

export type DocumentObject =
  | ProgramDefinition
  | ViewDefinition
  | EnumDefinition
  | SequenceDefinition
  | CustomTypeDefinition
  | ExtensionDefinition
  | SchemaIndexObject;

export function formatSequenceDdl(seq: SequenceDefinition): string {
  const quote = (s: string) => `"${s.replaceAll('"', '""')}"`;
  const lines = [
    `CREATE SEQUENCE ${quote(seq.key.schema)}.${quote(seq.key.name)}`,
    `  AS ${seq.dataType}`,
    `  INCREMENT BY ${seq.incrementBy}`,
    `  MINVALUE ${seq.minValue}`,
    `  MAXVALUE ${seq.maxValue}`,
    `  START WITH ${seq.startValue}`,
    `  CACHE ${seq.cacheSize}`,
    `  ${seq.cycle ? "CYCLE" : "NO CYCLE"}`,
  ];
  if (seq.ownedBy) {
    lines.push(`  OWNED BY ${seq.ownedBy}`);
  }
  return `${lines.join("\n")};`;
}

export function formatExtensionDdl(ext: ExtensionDefinition): string {
  const quote = (s: string) => `"${s.replaceAll('"', '""')}"`;
  const esc = (s: string) => s.replaceAll("'", "''");
  const targetSchema = ext.installedSchema || ext.key.schema;
  return `CREATE EXTENSION IF NOT EXISTS ${quote(ext.key.name)}\n  SCHEMA ${quote(targetSchema)}\n  VERSION '${esc(ext.version)}';`;
}

export function formatSchemaIndexDdl(item: SchemaIndexObject): string {
  if (item.index.definition) return item.index.definition;
  const quote = (s: string) => `"${s.replaceAll('"', '""')}"`;
  const unique = item.index.unique ? "UNIQUE " : "";
  const cols = item.index.columns.join(", ");
  const whereClause = item.index.predicate ? ` WHERE ${item.index.predicate}` : "";
  return `CREATE ${unique}INDEX ${quote(item.index.name)} ON ${quote(item.key.schema)}.${quote(item.ownerName)} USING ${item.index.method} (${cols})${whereClause};`;
}

export function collectSchemaIndexes(
  schema: DatabaseSnapshot["schemas"][number],
): SchemaIndexObject[] {
  const items: SchemaIndexObject[] = [];
  for (const table of schema.tables) {
    for (const index of table.indexes) {
      items.push({
        key: { kind: "index", schema: schema.name, name: index.name },
        ownerName: table.key.name,
        ownerKind: "table",
        index,
      });
    }
  }
  for (const view of schema.views) {
    for (const index of view.indexes ?? []) {
      items.push({
        key: { kind: "index", schema: schema.name, name: index.name },
        ownerName: view.key.name,
        ownerKind: "view",
        index,
      });
    }
  }
  items.sort((a, b) => a.key.name.localeCompare(b.key.name));
  return items;
}

export function findDocumentObject(
  snapshot: DatabaseSnapshot | undefined,
  key: ObjectKey,
): DocumentObject | undefined {
  const schema = snapshot?.schemas.find((item) => item.name === key.schema);
  if (!schema) return undefined;
  if (key.kind === "view") return schema.views.find((item) => item.key.name === key.name);
  if (key.kind === "enum") return schema.enums.find((item) => item.key.name === key.name);
  if (key.kind === "sequence") return schema.sequences?.find((item) => item.key.name === key.name);
  if (key.kind === "customType") return schema.customTypes?.find((item) => item.key.name === key.name);
  if (key.kind === "extension") return schema.extensions?.find((item) => item.key.name === key.name);
  if (key.kind === "index") return collectSchemaIndexes(schema).find((item) => item.key.name === key.name);
  return schema.programs?.find((item) => item.key.kind === key.kind && item.key.name === key.name);
}

export function formatProgramStatus(
  enabled: string | null | undefined,
  t: Translate,
): string | null {
  if (!enabled) return null;
  switch (enabled) {
    case "O":
      return t("objects.enabledO");
    case "D":
      return t("objects.enabledD");
    case "R":
      return t("objects.enabledR");
    case "A":
    case "enabled":
      return t("objects.enabledA");
    case "ENABLED":
      return t("objects.eventStatusEnabled");
    case "DISABLED":
      return t("objects.eventStatusDisabled");
    case "SLAVESIDE_DISABLED":
      return t("objects.eventStatusSlavesideDisabled");
    default:
      return enabled;
  }
}
