import { insertCompletionText, pickedCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { objectId } from "../../graph/snapshot-search-index";
import type { Translate } from "../../i18n";
import type { DatabaseSnapshot, TableDefinition, ViewDefinition } from "../../platform/types";
import { quoteIdentifier } from "./query-format";

interface SqlCompletion extends Completion {
  tableKey?: string;
  column?: string;
}

type Relation = TableDefinition | ViewDefinition;
type CatalogDialect = DatabaseSnapshot["database"]["databaseType"];

export interface SqlCompletionCatalog {
  relationsByName: ReadonlyMap<string, readonly Relation[]>;
  schemasByName: ReadonlyMap<string, readonly string[]>;
  namespaceAndTables: readonly SqlCompletion[];
  schemaTables: ReadonlyMap<string, readonly SqlCompletion[]>;
  columns: ReadonlyMap<string, readonly SqlCompletion[]>;
  all: readonly SqlCompletion[];
  dialect: CatalogDialect;
}

const emptySchemas: DatabaseSnapshot["schemas"] = [];
const catalogsBySchema = new WeakMap<DatabaseSnapshot["schemas"], WeakMap<Translate, Map<CatalogDialect, SqlCompletionCatalog>>>();

export function buildSqlCompletionCatalog(snapshot: {
  database: Pick<DatabaseSnapshot["database"], "databaseType">;
  schemas: DatabaseSnapshot["schemas"];
} | undefined, t: Translate): SqlCompletionCatalog {
  const dialect = snapshot?.database.databaseType ?? "postgreSql";
  const schemas = snapshot?.schemas ?? emptySchemas;
  let catalogsByTranslator = catalogsBySchema.get(schemas);
  if (!catalogsByTranslator) {
    catalogsByTranslator = new WeakMap();
    catalogsBySchema.set(schemas, catalogsByTranslator);
  }
  let catalogs = catalogsByTranslator.get(t);
  if (!catalogs) {
    catalogs = new Map();
    catalogsByTranslator.set(t, catalogs);
  }
  const cached = catalogs.get(dialect);
  if (cached) return cached;
  const quote = (value: string) => quoteIdentifier(value, dialect);
  const relationsByName = new Map<string, Relation[]>();
  const schemasByName = new Map<string, string[]>();
  const schemaTables = new Map<string, SqlCompletion[]>();
  const namespaceAndTables: SqlCompletion[] = [];
  const columns = new Map<string, SqlCompletion[]>();
  const addLookup = <T>(map: Map<string, T[]>, name: string, item: T) => {
    const key = dialect === "sqlite" ? name.toLowerCase() : name;
    const matches = map.get(key);
    if (matches) matches.push(item);
    else map.set(key, [item]);
  };
  for (const schema of schemas) {
    addLookup(schemasByName, schema.name, schema.name);
    namespaceAndTables.push({ label: schema.name, apply: quote(schema.name), type: "namespace", detail: t("business.schemas") });
    const relations = [...schema.tables, ...(schema.views ?? [])];
    schemaTables.set(schema.name, relations.map((relation) => {
      const name = relation.key.name;
      const tableKey = objectId(relation.key);
      const type = relation.key.kind === "view" ? "interface" : "class";
      const option = { label: name, apply: quote(name), type, detail: schema.name, tableKey };
      addLookup(relationsByName, name, relation);
      namespaceAndTables.push({
        ...option,
        label: `${schema.name}.${name}`,
        apply: `${quote(schema.name)}.${quote(name)}`,
        detail: t(type === "class" ? "business.table" : "business.view"),
      }, option);
      if ("columns" in relation) {
        columns.set(tableKey, relation.columns.map((column) => ({
          label: column.name,
          apply: quote(column.name),
          type: "property",
          detail: `${relation.key.name} · ${column.formattedType}`,
          tableKey,
          column: column.name,
        })));
      }
      return option;
    }));
  }
  const unambiguousOptions = namespaceAndTables.filter((option) => {
    if (option.type === "namespace" || !option.tableKey) return true;
    const lookupName = dialect === "sqlite" ? option.label.toLowerCase() : option.label;
    return (relationsByName.get(lookupName)?.length ?? 0) <= 1;
  });
  const catalog: SqlCompletionCatalog = {
    relationsByName, schemasByName, namespaceAndTables: unambiguousOptions, schemaTables, columns,
    all: [...unambiguousOptions, ...[...columns.values()].flat()],
    dialect,
  };
  catalogs.set(dialect, catalog);
  return catalog;
}

type Identifier = { value: string; quoted: boolean };
type SqlNode = ReturnType<typeof syntaxTree>["topNode"];
export interface SqlContext {
  from: number;
  replaceFrom?: number;
  replaceTo?: number;
  quoteChar?: string;
  mode: "all" | "columns" | "tables" | "none";
  schema?: string;
  tableKey?: string;
  relations?: readonly ScopedRelation[];
  localTables?: readonly LocalRelation[];
  join?: boolean;
}

const MAX_STATEMENT_TOKENS = 2_000;
const MAX_SQL_COMPLETIONS = 120;
const identifierNodes = new Set(["Identifier", "QuotedIdentifier", "CompositeIdentifier"]);
const wordLikeNodes = new Set(["Keyword", "Type", "Builtin"]);
const nonCompletionNodes = new Set(["String", "Number", "Bits", "Bool", "Null", "SpecialVar", "LineComment", "BlockComment"]);
const relationWords = new Set(["FROM", "JOIN"]);
const columnWords = new Set(["SELECT", "WHERE", "ORDER", "GROUP", "HAVING", "ON"]);
const fromEndWords = new Set(["WHERE", "GROUP", "HAVING", "ORDER", "LIMIT", "OFFSET", "UNION", "INTERSECT", "EXCEPT", "RETURNING", "WINDOW", "FETCH", "FOR"]);
const expressionEndWords = new Set(["LIMIT", "OFFSET", "FETCH", "VALUES", "FOR"]);
const setOperatorWords = new Set(["UNION", "INTERSECT", "EXCEPT"]);
const clauseWords = new Set([...relationWords, ...columnWords, ...fromEndWords, "VALUES", "USING"]);
const nonClausePrefixKeywords = new Set([
  ...relationWords, ...columnWords, "AND", "OR", "NOT", "BY", "IN", "IS", "LIKE", "ILIKE", "BETWEEN", "CASE", "WHEN", "THEN", "ELSE", "DISTINCT", "ALL",
]);

function sameNode(a: SqlNode | undefined | null, b: SqlNode | undefined | null) {
  return Boolean(a && b && a.from === b.from && a.to === b.to && a.name === b.name);
}

function identifierParts(state: EditorState, node: SqlNode): Identifier[] {
  if (node.name === "CompositeIdentifier") {
    const children: Identifier[] = [];
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (identifierNodes.has(child.name) || wordLikeNodes.has(child.name)) children.push(...identifierParts(state, child));
    }
    return children;
  }
  if (node.name === "Identifier" || wordLikeNodes.has(node.name)) {
    return [{ value: state.sliceDoc(node.from, node.to), quoted: false }];
  }
  if (node.name !== "QuotedIdentifier") return [];
  const text = state.sliceDoc(node.from, node.to);
  const quote = text[0];
  if (!quote) return [];
  const closed = text.length >= 2 && text.endsWith(quote);
  const inner = closed ? text.slice(1, -1) : text.slice(1);
  const unquoted = inner.replaceAll(quote + quote, quote);
  return [{ value: unquoted, quoted: true }];
}

function resolveSchema(catalog: SqlCompletionCatalog, requested: Identifier): string | undefined {
  const matches = catalog.schemasByName.get(normalizedQualifier(requested, catalog.dialect));
  return matches?.length === 1 ? matches[0] : undefined;
}

function resolveTable(catalog: SqlCompletionCatalog, parts: Identifier[]): Relation | undefined {
  if (parts.length < 1 || parts.length > 2) return undefined;
  const name = normalizedQualifier(parts.at(-1)!, catalog.dialect);
  const matches = catalog.relationsByName.get(name);
  if (parts.length === 1) return matches?.length === 1 ? matches[0] : undefined;
  const schema = resolveSchema(catalog, parts[0]);
  return schema === undefined ? undefined : matches?.find((table) => table.key.schema === schema);
}

function normalizedQualifier(name: Identifier, dialect: SqlCompletionCatalog["dialect"]) {
  return dialect === "sqlite" || (dialect === "postgreSql" && !name.quoted)
    ? name.value.toLowerCase() : name.value;
}

function isSubqueryParens(state: EditorState, node: SqlNode): boolean {
  if (node.name !== "Parens") return false;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "(" || child.name === "LineComment" || child.name === "BlockComment") continue;
    return child.name === "Keyword" && ["SELECT", "WITH"].includes(state.sliceDoc(child.from, child.to).toUpperCase());
  }
  return false;
}

function findCurrentToken(node: SqlNode, pos: number): SqlNode | undefined {
  let composite: SqlNode | undefined;
  let leaf: SqlNode | undefined;
  for (let cur: SqlNode | null = node; cur; cur = cur.parent) {
    if (cur.name === "Statement" || cur.name === "Script" || cur.name === "Parens") break;
    if (cur.name === "CompositeIdentifier" && cur.from < pos && cur.to >= pos) {
      composite = cur;
      break;
    }
    if (!leaf && cur.from < pos) {
      if (identifierNodes.has(cur.name) && cur.to >= pos) leaf = cur;
      else if (wordLikeNodes.has(cur.name) && cur.to === pos) leaf = cur;
    }
  }
  return composite ?? leaf;
}

type CompletionRange = Pick<SqlContext, "from" | "replaceFrom" | "replaceTo" | "quoteChar">;

function unclosedQuoteRange(state: EditorState, token: SqlNode | undefined, pos: number): CompletionRange | undefined {
  if (!token || token.name !== "QuotedIdentifier" || token.from >= pos) return undefined;
  const text = state.sliceDoc(token.from, pos);
  const quote = text[0];
  if (quote !== '"' && quote !== "`") return undefined;
  if (text.length >= 2 && text.endsWith(quote)) return undefined;
  return { from: token.from + 1, replaceFrom: token.from, replaceTo: token.to > pos ? token.to : undefined, quoteChar: quote };
}

function tokenRange(state: EditorState, token: SqlNode | undefined, pos: number): CompletionRange {
  if (!token) return { from: pos };
  return unclosedQuoteRange(state, token, pos) ?? { from: token.from, replaceTo: token.to > pos ? token.to : undefined };
}

interface LocalRelation {
  option: SqlCompletion;
  columns: readonly SqlCompletion[];
  qualifier: string;
  availableAt: number;
}

interface ScopedRelation {
  tableKey?: string;
  qualifier: string;
  explicitAlias: boolean;
  start: number;
  columns: readonly SqlCompletion[];
}

function statementTokens(scopeNode: SqlNode | null) {
  const tokens: SqlNode[] = [];
  for (let child = scopeNode?.firstChild; child; child = child.nextSibling) {
    if (child.name === "LineComment" || child.name === "BlockComment") continue;
    if (scopeNode?.name === "Parens" && (child.name === "(" || child.name === ")")) continue;
    tokens.push(child);
    if (tokens.length >= MAX_STATEMENT_TOKENS) break;
  }
  return tokens;
}

function localColumns(state: EditorState, tokens: readonly SqlNode[], qualifier: string, dialect: SqlCompletionCatalog["dialect"]) {
  const options = new Map<string, SqlCompletion>();
  const duplicates = new Set<string>();
  for (const token of tokens) {
    const name = identifierParts(state, token).at(-1);
    if (!name) continue;
    const label = normalizedQualifier(name, dialect);
    if (options.has(label)) duplicates.add(label);
    options.set(label, { label, apply: quoteIdentifier(label, dialect), type: "property", detail: qualifier });
  }
  return Array.from(options.values()).filter((option) => !duplicates.has(option.label));
}

// Lezer's SQL grammar tokenizes a SELECT but does not resolve projections. Only
// use output names we can read directly from simple identifiers and explicit aliases.
function projectedColumns(state: EditorState, body: SqlNode, qualifier: string, dialect: SqlCompletionCatalog["dialect"]) {
  const tokens = statementTokens(body);
  const projections: SqlNode[] = [];
  let inProjection = false;
  let projection: SqlNode[] = [];
  function addProjection() {
    const alias = projection.at(-1);
    const aliasMarker = projection.at(-2);
    if (alias && identifierNodes.has(alias.name) && (
      projection.length === 1 || (aliasMarker && state.sliceDoc(aliasMarker.from, aliasMarker.to).toUpperCase() === "AS")
    )) projections.push(alias);
    projection = [];
  }
  for (const token of tokens) {
    const word = token.name === "Keyword" ? state.sliceDoc(token.from, token.to).toUpperCase() : "";
    if (!inProjection) {
      inProjection = word === "SELECT";
    } else if (word === "FROM" || fromEndWords.has(word)) {
      break;
    } else if (token.name === "Punctuation" && state.sliceDoc(token.from, token.to) === ",") {
      addProjection();
    } else if (projection.length || (word !== "DISTINCT" && word !== "ALL")) {
      projection.push(token);
    }
  }
  addProjection();
  return localColumns(state, projections, qualifier, dialect);
}

function commonTableExpressions(state: EditorState, tokens: readonly SqlNode[], dialect: SqlCompletionCatalog["dialect"]) {
  const word = (token?: SqlNode) => token && state.sliceDoc(token.from, token.to).toUpperCase();
  const relations: LocalRelation[] = [];
  if (word(tokens[0]) !== "WITH") return { relations, mainStart: 0 };
  const recursive = word(tokens[1]) === "RECURSIVE";
  let index = recursive ? 2 : 1;
  for (;;) {
    const nameNode = tokens[index];
    if (!nameNode || !identifierNodes.has(nameNode.name)) break;
    const name = identifierParts(state, nameNode)[0];
    if (!name) break;
    index++;
    const header = tokens[index]?.name === "Parens" ? tokens[index++] : undefined;
    if (word(tokens[index++]) !== "AS") break;
    if (word(tokens[index]) === "NOT") index++;
    if (word(tokens[index]) === "MATERIALIZED") index++;
    const body = tokens[index++];
    if (body?.name !== "Parens") break;
    const qualifier = normalizedQualifier(name, dialect);
    const columns = header
      ? localColumns(state, statementTokens(header).filter((token) => identifierNodes.has(token.name)), qualifier, dialect)
      : projectedColumns(state, body, qualifier, dialect);
    relations.push({
      option: { label: qualifier, apply: quoteIdentifier(qualifier, dialect), type: "interface" },
      columns, qualifier, availableAt: recursive && header ? body.from : body.to,
    });
    if (word(tokens[index]) !== ",") break;
    index++;
  }
  return { relations, mainStart: index };
}

function scanScope(state: EditorState, scopeNode: SqlNode | null, pos: number, catalog: SqlCompletionCatalog, outerTables: readonly LocalRelation[] = []) {
  const allTokens = statementTokens(scopeNode);
  const truncated = allTokens.length >= MAX_STATEMENT_TOKENS;
  const local = commonTableExpressions(state, allTokens, catalog.dialect);
  const localTables = [...outerTables, ...local.relations];
  const tokenText = (token: SqlNode) => state.sliceDoc(token.from, token.to);
  let start = local.mainStart;
  let end = allTokens.length;
  // A UNION's other SELECTs don't contribute visible relations.
  for (let index = start; index < end; index++) {
    const token = allTokens[index];
    if (token.name !== "Keyword" || !setOperatorWords.has(tokenText(token).toUpperCase())) continue;
    if (token.to <= pos) start = index + 1;
    else end = index;
  }
  const tokens = allTokens.slice(start, end);
  const relations: ScopedRelation[] = [];
  let inFrom = false;
  let clause = "";
  let clauseStart = -1;
  let clauseToken: SqlNode | undefined;

  const isUnfinishedWordAfterPrefix = (index: number, token: SqlNode) => {
    if (token.to !== pos) return false;
    const prev = tokens[index - 1];
    if (!prev) return false;
    if (prev.name === "Keyword") return nonClausePrefixKeywords.has(tokenText(prev).toUpperCase());
    if (prev.name === "Punctuation" || prev.name === "(") return true;
    if (prev.name === "Operator") return tokenText(prev) !== "*";
    return false;
  };

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const word = token.name === "Keyword" ? tokenText(token).toUpperCase() : "";
    const unfinishedWord = Boolean(word) && isUnfinishedWordAfterPrefix(index, token);
    const distinctFrom = word === "FROM" && tokens[index - 1]?.name === "Keyword"
      && tokenText(tokens[index - 1]).toUpperCase() === "DISTINCT";
    const commaSource = inFrom && token.name === "Punctuation" && tokenText(token) === ",";
    if (token.to <= pos && ((clauseWords.has(word) && !distinctFrom) || commaSource) && !unfinishedWord) {
      clause = commaSource ? "FROM" : word;
      clauseStart = index;
      clauseToken = token;
    }
    if (!unfinishedWord && !distinctFrom && word === "FROM") inFrom = true;
    else if (!unfinishedWord && fromEndWords.has(word)) inFrom = false;
    if ((!relationWords.has(word) && !commaSource) || unfinishedWord || distinctFrom) continue;
    const nameNode = tokens[index + 1];
    if (!nameNode) continue;
    const parts = nameNode.name === "Keyword" && clauseWords.has(tokenText(nameNode).toUpperCase())
      ? [] : identifierParts(state, nameNode);
    const afterName = tokens[index + 2];
    const aliasToken = afterName && tokenText(afterName).toUpperCase() === "AS" ? tokens[index + 3] : afterName;
    const alias = aliasToken && identifierNodes.has(aliasToken.name) ? identifierParts(state, aliasToken)[0] : undefined;
    const name = parts.at(-1);
    const qualifierName = alias ?? name;
    if (!qualifierName) continue;
    const qualifier = normalizedQualifier(qualifierName, catalog.dialect);
    let localTable: LocalRelation | undefined;
    if (parts.length === 1) {
      const name = normalizedQualifier(parts[0], catalog.dialect);
      for (let i = localTables.length - 1; i >= 0; i--) {
        if (localTables[i].qualifier !== name || localTables[i].availableAt > nameNode.from) continue;
        localTable = localTables[i];
        break;
      }
    }
    const table = localTable ? undefined : resolveTable(catalog, parts);
    const tableKey = table && objectId(table.key);
    const columns = localTable ? localTable.columns : tableKey ? catalog.columns.get(tableKey)
      : isSubqueryParens(state, nameNode) && alias ? projectedColumns(state, nameNode, qualifier, catalog.dialect) : undefined;
    // Keep unresolved aliases to prevent a same-named outer relation from taking their place.
    if (name || columns) {
      relations.push({ tableKey, qualifier, start: token.from, explicitAlias: Boolean(alias), columns: columns ?? [] });
    }
  }

  return { tokens, relations: clause === "ON" ? relations.filter((relation) => relation.start < pos) : relations,
    localTables, mainStart: allTokens[local.mainStart]?.from ?? Infinity, clause, clauseStart, clauseToken, truncated };
}

function compositeDotChildren(node: SqlNode, pos: number) {
  const children: SqlNode[] = [];
  for (let child = node.firstChild; child && child.from <= pos; child = child.nextSibling) children.push(child);
  let dot = children.length - 1;
  while (dot >= 0 && (children[dot].name !== "." || children[dot].to > pos)) dot--;
  return { children, dot };
}

function isParameter(state: EditorState, node: SqlNode, pos: number, dialect: SqlCompletionCatalog["dialect"]) {
  if (node.name === "QuotedIdentifier" || node.type.isTop || node.name === "Statement") return false;
  const first = state.sliceDoc(node.from, Math.min(node.from + 1, pos));
  if (first === "$" || (first === "?" || first === ":") && pos === node.from + 1) return true;
  if (first === "@" && pos > node.from + 1) return true;
  const prefix = state.sliceDoc(Math.max(0, node.from - 2), node.from);
  return prefix.endsWith("$") || prefix.endsWith(":")
    || prefix.endsWith("@") && (dialect !== "postgreSql" || node.name === "Identifier");
}

function dotRange(state: EditorState, node: SqlNode | undefined, dotEnd: number, pos: number): CompletionRange {
  return unclosedQuoteRange(state, node, pos) ?? { from: dotEnd, replaceTo: node && node.to > pos ? node.to : undefined };
}

function resolveCompletionContext(state: EditorState, pos: number, catalog: SqlCompletionCatalog): SqlContext {
  const none: SqlContext = { from: pos, mode: "none" };
  const tree = ensureSyntaxTree(state, pos, 4) ?? syntaxTree(state);
  if (tree.length < pos) return none;
  const node = tree.resolveInner(pos, -1);
  if (nonCompletionNodes.has(node.name) || isParameter(state, node, pos, catalog.dialect)) return none;
  // The lexer may split a partial numeric or quoted bit/hex literal into two
  // tokens (for example, PostgreSQL 0b or an unfinished x-prefixed string).
  const previousToken = node.prevSibling;
  if (previousToken?.to === node.from && nonCompletionNodes.has(previousToken.name)) return none;
  const next = tree.resolveInner(pos, 1);
  if (next.from === pos && next.to > pos && nonCompletionNodes.has(next.name)) return none;

  let statement: SqlNode | null = null;
  const subqueries: SqlNode[] = [];
  for (let cur: SqlNode | null = node; cur; cur = cur.parent) {
    if (isSubqueryParens(state, cur)) subqueries.push(cur);
    if (cur.name === "Statement") {
      statement = cur;
      break;
    }
  }
  if (!statement) {
    const previous = tree.topNode.childBefore(pos);
    if (previous?.name === "Statement" && !state.sliceDoc(previous.to, pos).trim()
      && state.sliceDoc(previous.to - 1, previous.to) !== ";") statement = previous;
  }

  const scopes = [scanScope(state, statement, pos, catalog)];
  for (const subquery of subqueries.reverse()) {
    const outer = scopes.at(-1)!;
    scopes.push(scanScope(state, subquery, pos, catalog, outer.localTables));
  }
  const scan = scopes.at(-1)!;
  if (scan.truncated || expressionEndWords.has(scan.clause) || scan.clause === "USING") return none;
  const current = findCurrentToken(node, pos);
  if (!current) {
    const last = scan.tokens.find((token, index) => token.to <= pos && (scan.tokens[index + 1]?.from ?? Infinity) >= pos);
    if (last && nonCompletionNodes.has(last.name)) return none;
  }
  if (current && scan.clauseToken && sameNode(current, scan.clauseToken) && current.to === pos) return none;

  const range = tokenRange(state, current, pos);
  const composite = current?.name === "CompositeIdentifier" ? compositeDotChildren(current, pos) : undefined;
  const { children, dot } = composite ?? { children: [], dot: -1 };
  const parts = dot >= 0 ? children.slice(0, dot).flatMap((part) => identifierParts(state, part)) : [];
  const relationToken = scan.clauseStart >= 0 ? scan.tokens[scan.clauseStart + 1] : undefined;
  if (scan.clauseStart >= 0 && relationWords.has(scan.clause)
    && (!relationToken || relationToken.from >= pos || sameNode(relationToken, current))) {
    const join = scan.clause === "JOIN";
    const tableKey = join ? scan.relations.find((relation) => relation.start < scan.clauseToken!.from)?.tableKey : undefined;
    if (dot >= 0) {
      const schema = parts.length === 1 ? resolveSchema(catalog, parts[0]) : undefined;
      return schema ? { ...dotRange(state, children[dot + 1], children[dot].to, pos), mode: "tables", schema, join, tableKey } : none;
    }
    return { ...range, mode: "tables", join, tableKey, localTables: scan.localTables.filter((table) => table.availableAt <= pos) };
  }

  if (dot >= 0) {
    if (!columnWords.has(scan.clause)) return none;
    const qualifier = parts.length === 1 ? normalizedQualifier(parts[0], catalog.dialect) : undefined;
    const table = parts.length === 2 ? resolveTable(catalog, parts) : undefined;
    const tableKey = table && objectId(table.key);
    for (const scope of scopes.reverse()) {
      if (pos < scope.mainStart) continue;
      const matches = scope.relations.filter((relation) =>
        qualifier ? qualifier === relation.qualifier : tableKey && tableKey === relation.tableKey && !relation.explicitAlias);
      if (matches.length === 0) continue;
      if (matches.length !== 1 || matches[0].columns.length === 0) return none;
      return { ...dotRange(state, children[dot + 1], children[dot].to, pos), mode: "columns", tableKey: matches[0].tableKey, relations: matches };
    }
    return none;
  }

  if (columnWords.has(scan.clause) && scan.relations.some((relation) => relation.columns.length)) {
    return { ...range, mode: "columns", tableKey: scan.relations.length === 1 ? scan.relations[0].tableKey : undefined, relations: scan.relations };
  }
  return { ...range, mode: "all" };
}

const contextCache = new WeakMap<EditorState, { pos: number; catalog: SqlCompletionCatalog; tree: ReturnType<typeof syntaxTree>; result: SqlContext }>();

export function sqlCompletionContext(state: EditorState, pos: number, catalog: SqlCompletionCatalog): SqlContext {
  const cached = contextCache.get(state);
  if (cached?.pos === pos && cached.catalog === catalog && cached.tree === syntaxTree(state)) return cached.result;
  const result = resolveCompletionContext(state, pos, catalog);
  contextCache.set(state, { pos, catalog, tree: syntaxTree(state), result });
  return result;
}

type Candidate = { name: string; option: SqlCompletion };
const candidateIndices = new WeakMap<readonly SqlCompletion[], readonly Candidate[]>();
const multiRelationColumnCache = new WeakMap<SqlCompletionCatalog, Map<string, readonly SqlCompletion[]>>();

export interface SqlCompletionRanking {
  tables: ReadonlyMap<string, number>;
  related: ReadonlyMap<string, number>;
  columns: ReadonlyMap<string, number>;
}

function sqlCompletionScore(
  entry: SqlCompletion,
  tables: ReadonlyMap<string, number>,
  related: ReadonlyMap<string, number>,
  columns: ReadonlyMap<string, number>,
  context: SqlContext | undefined,
): number {
  if (!entry.tableKey) return 0;
  if (entry.column) return context?.tableKey === entry.tableKey ? columns.get(entry.column) ?? 0 : 0;
  return (context?.join ? related.get(entry.tableKey) ?? 0 : 0) * 65 + (tables.get(entry.tableKey) ?? 0);
}

function hasActiveRanking(ranking: SqlCompletionRanking | undefined, completion: SqlContext | undefined): boolean {
  if (!ranking) return false;
  if (completion?.mode === "columns") return ranking.columns.size > 0;
  if (completion?.mode === "tables") {
    return ranking.tables.size > 0 || (Boolean(completion.join) && ranking.related.size > 0);
  }
  return ranking.tables.size > 0 || (Boolean(completion?.join) && ranking.related.size > 0) || ranking.columns.size > 0;
}

function matchCandidates(
  options: readonly SqlCompletion[],
  text: string,
  ranking?: SqlCompletionRanking,
  completion?: SqlContext,
) {
  if (options.length <= MAX_SQL_COMPLETIONS) return options;
  let index = candidateIndices.get(options);
  if (!index) {
    index = options.map((option) => ({ name: option.label.toLowerCase(), option }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    candidateIndices.set(options, index);
  }
  const query = text.toLowerCase();
  const hasRanking = hasActiveRanking(ranking, completion);
  let lo = 0, hi = index.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (index[mid].name < query) lo = mid + 1;
    else hi = mid;
  }
  const scoredPrefix: SqlCompletion[] = [];
  const unscoredPrefix: SqlCompletion[] = [];
  while (lo < index.length && (hasRanking || unscoredPrefix.length < MAX_SQL_COMPLETIONS) && index[lo].name.startsWith(query)) {
    const option = index[lo++].option;
    if (hasRanking && ranking && sqlCompletionScore(option, ranking.tables, ranking.related, ranking.columns, completion) > 0) {
      scoredPrefix.push(option);
    } else if (unscoredPrefix.length < MAX_SQL_COMPLETIONS) {
      unscoredPrefix.push(option);
    }
  }
  if (hasRanking && ranking && scoredPrefix.length > 1) {
    scoredPrefix.sort((a, b) => compareSqlCompletions(a, b, ranking.tables, ranking.related, ranking.columns, completion));
  }
  const prefixMatches = scoredPrefix.length >= MAX_SQL_COMPLETIONS
    ? scoredPrefix.slice(0, MAX_SQL_COMPLETIONS)
    : [...scoredPrefix, ...unscoredPrefix.slice(0, MAX_SQL_COMPLETIONS - scoredPrefix.length)];
  if (query.length < 2 || prefixMatches.length >= MAX_SQL_COMPLETIONS) {
    return prefixMatches;
  }
  const remaining = MAX_SQL_COMPLETIONS - prefixMatches.length;
  const scoredFuzzy: SqlCompletion[] = [];
  const unscoredFuzzy: SqlCompletion[] = [];
  for (const { name, option } of index) {
    if (name.startsWith(query)) continue;
    let offset = 0;
    for (const char of query) {
      offset = name.indexOf(char, offset) + 1;
      if (!offset) break;
    }
    if (offset) {
      if (hasRanking && ranking && sqlCompletionScore(option, ranking.tables, ranking.related, ranking.columns, completion) > 0) {
        scoredFuzzy.push(option);
      } else if (unscoredFuzzy.length < remaining) {
        unscoredFuzzy.push(option);
      }
    }
    if (!hasRanking && unscoredFuzzy.length >= remaining) break;
  }
  if (hasRanking && ranking && scoredFuzzy.length > 1) {
    scoredFuzzy.sort((a, b) => compareSqlCompletions(a, b, ranking.tables, ranking.related, ranking.columns, completion));
  }
  const fuzzyMatches = scoredFuzzy.length >= remaining
    ? scoredFuzzy.slice(0, remaining)
    : [...scoredFuzzy, ...unscoredFuzzy.slice(0, remaining - scoredFuzzy.length)];
  return [...prefixMatches, ...fuzzyMatches];
}

function candidatesFor(completion: SqlContext, catalog: SqlCompletionCatalog) {
  if (completion.mode === "columns") {
    const relations = completion.relations ?? [];
    if (relations.length === 1) return relations[0].columns;
    const cacheKey = relations
      .map((r) => `${r.tableKey ?? ""}:${r.qualifier}:${r.explicitAlias ? 1 : 0}:${r.columns.length}`)
      .join("|");
    let catalogCache = multiRelationColumnCache.get(catalog);
    if (!catalogCache) {
      catalogCache = new Map();
      multiRelationColumnCache.set(catalog, catalogCache);
    }
    const cached = catalogCache.get(cacheKey);
    if (cached) return cached;
    const combined = relations.flatMap((relation) => relation.columns.map((column) => ({
      ...column,
      apply: `${quoteIdentifier(relation.qualifier, catalog.dialect)}.${quoteIdentifier(column.label, catalog.dialect)}`,
      detail: relation.explicitAlias ? `${relation.qualifier} · ${column.detail}` : column.detail,
    })));
    if (catalogCache.size >= 32) catalogCache.clear();
    catalogCache.set(cacheKey, combined);
    return combined;
  }
  if (completion.mode === "tables") {
    if (completion.schema) return catalog.schemaTables.get(completion.schema) ?? [];
    return catalog.namespaceAndTables;
  }
  return catalog.all;
}

function sameContext(a: SqlContext, b: SqlContext) {
  return a.mode === b.mode && a.join === b.join && a.schema === b.schema && a.tableKey === b.tableKey
    && a.quoteChar === b.quoteChar && (a.relations?.length ?? 0) === (b.relations?.length ?? 0)
    && a.relations?.every((relation, index) => {
      const other = b.relations?.[index];
      return relation.qualifier === other?.qualifier && relation.tableKey === other?.tableKey
        && (relation.columns === other.columns || relation.columns.length === other.columns.length
          && relation.columns.every((column, col) => column.label === other.columns[col].label));
    }) !== false
    && (a.localTables?.length ?? 0) === (b.localTables?.length ?? 0)
    && a.localTables?.every((table, index) => table.qualifier === b.localTables?.[index]?.qualifier) !== false;
}

export function sqlCompletionResult(catalog: SqlCompletionCatalog, context: CompletionContext, completion: SqlContext,
  isCurrentCatalog: () => boolean = () => true, ranking?: SqlCompletionRanking): CompletionResult | null {
  const prefix = context.state.sliceDoc(completion.from, context.pos);
  const qualifierEnd = completion.replaceFrom ?? completion.from;
  const afterDot = qualifierEnd > 0 && context.state.sliceDoc(qualifierEnd - 1, qualifierEnd) === ".";
  if (context.view?.compositionStarted || completion.mode === "none") return null;
  if (completion.mode === "all" && (!context.explicit || !prefix)) return null;
  if (!context.explicit && !prefix && !afterDot) return null;
  const rawOptions = candidatesFor(completion, catalog);
  const local = new Map(completion.localTables?.map((table) => [table.qualifier, table.option]));
  const limited = rawOptions.length + local.size > MAX_SQL_COMPLETIONS;
  let matches = matchCandidates(rawOptions, prefix, ranking, completion);
  if (local.size) {
    matches = [...matchCandidates([...local.values()], prefix, ranking, completion), ...matches.filter((option) => !local.has(option.label))];
  }
  const options = matches.slice(0, MAX_SQL_COMPLETIONS).map((option): SqlCompletion => ({
    ...option,
    apply: (view: EditorView, picked: Completion, from: number, to: number) => {
      if (view.compositionStarted || !isCurrentCatalog()) return;
      const current = sqlCompletionContext(view.state, to, catalog);
      if (current.from !== from || !sameContext(completion, current)) return;
      const text = typeof option.apply === "string" ? option.apply : option.label;
      view.dispatch({
        ...insertCompletionText(view.state, text, current.replaceFrom ?? from, current.replaceTo ?? to),
        annotations: pickedCompletion.of(picked),
      });
    },
  }));
  if (options.length === 0) return null;
  return {
    from: completion.from, options,
    // An indexed subset depends on the current prefix. Re-query it when the
    // prefix changes so a previous cap cannot hide a newly relevant match.
    validFor: limited ? undefined : (text, from, to, state) => {
      if (!isCurrentCatalog() || !/^[\p{L}\p{M}\p{N}_$]*$/u.test(text)) return false;
      if (!text && !context.explicit && !afterDot) return false;
      const current = sqlCompletionContext(state, to, catalog);
      return current.from === from && sameContext(completion, current);
    },
  };
}

export function sqlCompletionSource(catalog: SqlCompletionCatalog) {
  return (context: CompletionContext) => sqlCompletionResult(catalog, context, sqlCompletionContext(context.state, context.pos, catalog));
}

export function compareSqlCompletions(
  a: SqlCompletion, b: SqlCompletion,
  tables: ReadonlyMap<string, number>, related: ReadonlyMap<string, number>, columns: ReadonlyMap<string, number>,
  context: SqlContext | undefined,
) {
  const diff = sqlCompletionScore(b, tables, related, columns, context)
    - sqlCompletionScore(a, tables, related, columns, context);
  if (diff !== 0) return diff;
  return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
}
