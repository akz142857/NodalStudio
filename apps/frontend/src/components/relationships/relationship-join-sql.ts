import type { DatabaseType } from "../../platform/types";

export interface RelationshipJoinSpec {
  sourceSchema?: string;
  sourceTable: string;
  sourceColumns: readonly string[];
  targetSchema?: string;
  targetTable: string;
  targetColumns: readonly string[];
  nullable?: boolean;
  dialect?: DatabaseType;
  limit?: number;
}

function quoteIdent(name: string, dialect: DatabaseType): string {
  if (dialect === "mySql") return `\`${name.replaceAll("`", "``")}\``;
  return `"${name.replaceAll('"', '""')}"`;
}

function qualifyTable(schema: string | undefined, table: string, dialect: DatabaseType): string {
  if (!schema || (dialect === "sqlite" && schema === "main")) {
    return quoteIdent(table, dialect);
  }
  return `${quoteIdent(schema, dialect)}.${quoteIdent(table, dialect)}`;
}

function splitSchemaTable(qualified: string): { schema?: string; table: string } {
  const dot = qualified.indexOf(".");
  if (dot <= 0) return { table: qualified };
  return { schema: qualified.slice(0, dot), table: qualified.slice(dot + 1) };
}

const RESERVED_TWO_CHAR_SQL_KEYWORDS = new Set([
  "as", "at", "by", "do", "if", "in", "is", "no", "of", "on", "or", "to",
]);

function deriveAliases(sourceTable: string, targetTable: string): [string, string] {
  const s = sourceTable.replace(/^[^A-Za-z]+/, "").charAt(0).toLowerCase() || "a";
  const t = targetTable.replace(/^[^A-Za-z]+/, "").charAt(0).toLowerCase() || "b";
  if (s !== t) return [s, t];
  if (sourceTable === targetTable) return [`${s}1`, `${s}2`];
  const s2 = sourceTable.slice(0, 2).toLowerCase();
  const t2 = targetTable.slice(0, 2).toLowerCase();
  if (
    s2 !== t2
    && /^[a-z][a-z0-9_]*$/.test(s2)
    && /^[a-z][a-z0-9_]*$/.test(t2)
    && !RESERVED_TWO_CHAR_SQL_KEYWORDS.has(s2)
    && !RESERVED_TWO_CHAR_SQL_KEYWORDS.has(t2)
  ) {
    return [s2, t2];
  }
  return [`${s}1`, `${t}2`];
}

export function buildRelationshipJoinSql(spec: RelationshipJoinSpec): string {
  const dialect = spec.dialect ?? "postgreSql";
  const sourceRef = spec.sourceSchema ? { schema: spec.sourceSchema, table: spec.sourceTable } : splitSchemaTable(spec.sourceTable);
  const targetRef = spec.targetSchema ? { schema: spec.targetSchema, table: spec.targetTable } : splitSchemaTable(spec.targetTable);

  const [sourceAlias, targetAlias] = deriveAliases(sourceRef.table, targetRef.table);
  const joinKeyword = spec.nullable ? "LEFT JOIN" : "INNER JOIN";
  const pairs = spec.sourceColumns
    .map((sourceCol, index) => {
      const targetCol = spec.targetColumns[index];
      if (!targetCol) return undefined;
      return `${sourceAlias}.${quoteIdent(sourceCol, dialect)} = ${targetAlias}.${quoteIdent(targetCol, dialect)}`;
    })
    .filter((clause): clause is string => Boolean(clause));

  const onClause = pairs.length > 0 ? pairs.join("\n  AND ") : "1 = 1";
  const limit = spec.limit ?? 100;

  return [
    "SELECT",
    `  ${sourceAlias}.*,`,
    `  ${targetAlias}.*`,
    `FROM ${qualifyTable(sourceRef.schema, sourceRef.table, dialect)} AS ${sourceAlias}`,
    `${joinKeyword} ${qualifyTable(targetRef.schema, targetRef.table, dialect)} AS ${targetAlias}`,
    `  ON ${onClause}`,
    `LIMIT ${limit};`,
  ].join("\n");
}
