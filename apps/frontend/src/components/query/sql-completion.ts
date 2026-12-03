import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { objectId } from "../../graph/snapshot-search-index";
import type { Translate } from "../../i18n";
import type { DatabaseSnapshot, TableDefinition } from "../../platform";
import { quoteIdentifier } from "./query-format";

interface SqlCompletion extends Completion {
  tableKey?: string;
  column?: string;
}

export interface SqlCompletionCatalog {
  tables: readonly TableDefinition[];
  namespaceAndTables: readonly SqlCompletion[];
  columns: ReadonlyMap<string, readonly SqlCompletion[]>;
  all: readonly SqlCompletion[];
  dialect: DatabaseSnapshot["database"]["databaseType"];
}

export function buildSqlCompletionCatalog(snapshot: DatabaseSnapshot | undefined, t: Translate): SqlCompletionCatalog {
  const dialect = snapshot?.database.databaseType ?? "postgreSql";
  const quote = (value: string) => quoteIdentifier(value, dialect);
  const tables = snapshot?.schemas.flatMap((schema) => schema.tables) ?? [];
  const namespaceAndTables = snapshot?.schemas.flatMap((schema): SqlCompletion[] => [
    { label: schema.name, apply: quote(schema.name), type: "namespace", detail: t("business.schemas") },
    ...schema.tables.flatMap((table) => [
      { label: `${schema.name}.${table.key.name}`, apply: `${quote(schema.name)}.${quote(table.key.name)}`, type: "class", detail: t("business.table"), tableKey: objectId(table.key) },
      { label: table.key.name, apply: quote(table.key.name), type: "class", detail: schema.name, tableKey: objectId(table.key) },
    ]),
  ]) ?? [];
  const columns = new Map(tables.map((table) => {
    const key = objectId(table.key);
    return [key, table.columns.map((column): SqlCompletion => ({
      label: column.name,
      apply: quote(column.name),
      type: "property",
      detail: `${table.key.name} · ${column.formattedType}`,
      tableKey: key,
      column: column.name,
    }))];
  }));
  return { tables, namespaceAndTables, columns, all: [...namespaceAndTables, ...[...columns.values()].flat()], dialect };
}

type Identifier = { value: string; quoted: boolean };
type SqlNode = ReturnType<typeof syntaxTree>["topNode"];
interface SqlContext {
  from: number;
  mode: "all" | "columns" | "tables" | "none";
  tableKey?: string;
  join?: boolean;
}

const identifierNodes = new Set(["Identifier", "QuotedIdentifier", "CompositeIdentifier"]);
const relationWords = new Set(["FROM", "JOIN"]);
const columnWords = new Set(["SELECT", "WHERE", "ORDER", "GROUP", "HAVING", "ON"]);
const clauseWords = new Set([...relationWords, ...columnWords, "LIMIT", "OFFSET", "UNION", "INTERSECT", "EXCEPT", "VALUES", "RETURNING"]);

function identifierParts(state: EditorState, node: SqlNode): Identifier[] {
  if (node.name === "CompositeIdentifier") {
    const children = [];
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (identifierNodes.has(child.name)) children.push(...identifierParts(state, child));
    }
    return children;
  }
  if (node.name === "Identifier") return [{ value: state.sliceDoc(node.from, node.to), quoted: false }];
  if (node.name !== "QuotedIdentifier") return [];
  const text = state.sliceDoc(node.from, node.to);
  const unquoted = text.slice(1, -1).replaceAll(text[0] + text[0], text[0]);
  return [{ value: unquoted, quoted: true }];
}

function identifierEquals(actual: string, requested: Identifier, dialect: SqlCompletionCatalog["dialect"]) {
  if (dialect === "sqlite") return actual.toLowerCase() === requested.value.toLowerCase();
  if (dialect === "postgreSql" && !requested.quoted) return actual === requested.value.toLowerCase();
  return actual === requested.value;
}

function resolveTable(catalog: SqlCompletionCatalog, parts: Identifier[]): TableDefinition | undefined {
  if (parts.length < 1 || parts.length > 2) return undefined;
  const name = parts.at(-1)!;
  const schema = parts.length === 2 ? parts[0] : undefined;
  let result: TableDefinition | undefined;
  for (const table of catalog.tables) {
    if (!identifierEquals(table.key.name, name, catalog.dialect)
      || (schema && !identifierEquals(table.key.schema, schema, catalog.dialect))) continue;
    if (result) return undefined;
    result = table;
  }
  return result;
}

function normalizedQualifier(name: Identifier, dialect: SqlCompletionCatalog["dialect"]) {
  return dialect === "sqlite" || (dialect === "postgreSql" && !name.quoted)
    ? name.value.toLowerCase() : name.value;
}

export function sqlCompletionContext(state: EditorState, pos: number, catalog: SqlCompletionCatalog): SqlContext {
  const tree = syntaxTree(state);
  const node = tree.resolveInner(pos, -1);
  if (["String", "LineComment", "BlockComment"].includes(node.name)) return { from: pos, mode: "none" };
  let statement: SqlNode | null = node;
  for (; statement && statement.name !== "Statement"; statement = statement.parent) { /* find the lexical statement */ }
  if (!statement) {
    const previous = tree.topNode.getChildren("Statement").filter((item) => item.to <= pos).at(-1);
    if (previous && !state.sliceDoc(previous.to, pos).trim()
        && state.sliceDoc(previous.to - 1, previous.to) !== ";") statement = previous;
  }
  const statementEnd = statement?.to ?? pos;
  const tokens: SqlNode[] = [];
  for (let child = statement?.firstChild; child; child = child.nextSibling) {
    if (!["LineComment", "BlockComment"].includes(child.name)) tokens.push(child);
  }
  const tokenText = (token: SqlNode) => state.sliceDoc(token.from, token.to);
  const firstWord = tokens[0] ? tokenText(tokens[0]).toUpperCase() : "";
  const relations: { key: string; qualifier: string }[] = [];
  let unresolvedRelations = firstWord === "WITH";
  let clause = "";
  let clauseStart = -1;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.name !== "Keyword") continue;
    const word = tokenText(token).toUpperCase();
    if (token.to <= pos && clauseWords.has(word)) {
      clause = word;
      clauseStart = index;
    }
    if (!relationWords.has(word)) continue;
    const nameNode = tokens[index + 1];
    if (!nameNode || !identifierNodes.has(nameNode.name)) {
      if (token.to < statementEnd && word === "FROM") unresolvedRelations = true;
      continue;
    }
    const parts = identifierParts(state, nameNode);
    const table = resolveTable(catalog, parts);
    const afterName = tokens[index + 2];
    const aliasToken = afterName && tokenText(afterName).toUpperCase() === "AS" ? tokens[index + 3] : afterName;
    const alias = aliasToken && identifierNodes.has(aliasToken.name) ? identifierParts(state, aliasToken)[0] : undefined;
    if (table && parts.length && firstWord !== "WITH") {
      relations.push({ key: objectId(table.key), qualifier: normalizedQualifier(alias ?? parts.at(-1)!, catalog.dialect) });
    } else {
      unresolvedRelations = true;
    }
  }

  const current = tokens.find((token) => identifierNodes.has(token.name) && token.from < pos && token.to >= pos);
  const beforeCursor = current && state.sliceDoc(current.from, pos);
  const from = current?.from ?? pos;
  const relationToken = tokens[clauseStart + 1];
  if (clauseStart >= 0 && relationWords.has(clause)
      && (!relationToken || relationToken.from >= pos || (relationToken === current && clauseStart + 1 === tokens.indexOf(current)))) {
    const anchor = clause === "JOIN" ? relations[0]?.key : undefined;
    return { from, mode: "tables", join: clause === "JOIN", tableKey: anchor };
  }
  if (current && beforeCursor && current.name === "CompositeIdentifier") {
    const children: SqlNode[] = [];
    for (let child = current.firstChild; child && child.from < pos; child = child.nextSibling) children.push(child);
    let dot = children.length - 1;
    while (dot >= 0 && children[dot].name !== ".") dot--;
    if (dot >= 0) {
      const parts = children.slice(0, dot).flatMap((part) => identifierParts(state, part));
      const qualifier = parts.length === 1 ? normalizedQualifier(parts[0], catalog.dialect) : undefined;
      const matches = relations.filter((relation) => qualifier === relation.qualifier);
      const table = parts.length === 2 ? resolveTable(catalog, parts) : undefined;
      const key = matches.length === 1 ? matches[0].key : table && relations.some((rel) => rel.key === objectId(table.key)) ? objectId(table.key) : undefined;
      if (key) return { from: children[dot].to, mode: "columns", tableKey: key };
    }
  }
  if (columnWords.has(clause) && !unresolvedRelations && relations.length === 1) {
    const hasAnotherSource = tokens.some((token) => tokenText(token) === "," && token.from > (tokens.find((node) =>
      node.name === "Keyword" && tokenText(node).toUpperCase() === "FROM")?.to ?? statementEnd)
      && token.to < (tokens.find((node) => node.name === "Keyword" && tokenText(node).toUpperCase() === "WHERE")?.from ?? statementEnd));
    if (!hasAnotherSource) return { from, mode: "columns", tableKey: relations[0].key };
  }
  return { from, mode: "all" };
}

export function sqlCompletionSource(catalog: SqlCompletionCatalog) {
  return (context: CompletionContext): CompletionResult | null => {
    const completion = sqlCompletionContext(context.state, context.pos, catalog);
    if (completion.mode === "none") return null;
    const options = completion.mode === "tables" ? catalog.namespaceAndTables
      : completion.mode === "columns" && completion.tableKey ? catalog.columns.get(completion.tableKey) ?? []
        : catalog.all;
    return { from: completion.from, options };
  };
}

export function compareSqlCompletions(
  a: SqlCompletion, b: SqlCompletion,
  tables: ReadonlyMap<string, number>, related: ReadonlyMap<string, number>, columns: ReadonlyMap<string, number>,
  context: SqlContext | undefined,
) {
  const score = (entry: SqlCompletion) => {
    if (!entry.tableKey) return 0;
    if (entry.column) return context?.tableKey === entry.tableKey ? columns.get(entry.column) ?? 0 : 0;
    return (context?.join ? related.get(entry.tableKey) ?? 0 : 0) * 65 + (tables.get(entry.tableKey) ?? 0);
  };
  return score(b) - score(a) || a.label.localeCompare(b.label);
}
