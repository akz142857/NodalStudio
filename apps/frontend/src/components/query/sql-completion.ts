import { insertCompletionText, pickedCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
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
  schemaTables: ReadonlyMap<string, readonly SqlCompletion[]>;
  columns: ReadonlyMap<string, readonly SqlCompletion[]>;
  all: readonly SqlCompletion[];
  dialect: DatabaseSnapshot["database"]["databaseType"];
}

export function buildSqlCompletionCatalog(snapshot: DatabaseSnapshot | undefined, t: Translate): SqlCompletionCatalog {
  const dialect = snapshot?.database.databaseType ?? "postgreSql";
  const quote = (value: string) => quoteIdentifier(value, dialect);
  const tables = snapshot?.schemas.flatMap((schema) => schema.tables) ?? [];
  const schemaTables = new Map(snapshot?.schemas.map((schema) => [
    schema.name,
    schema.tables.map((table): SqlCompletion => ({
      label: table.key.name,
      apply: quote(table.key.name),
      type: "class",
      detail: schema.name,
      tableKey: objectId(table.key),
    })),
  ]) ?? []);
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
  return { tables, namespaceAndTables, schemaTables, columns, all: [...namespaceAndTables, ...[...columns.values()].flat()], dialect };
}

type Identifier = { value: string; quoted: boolean };
type SqlNode = ReturnType<typeof syntaxTree>["topNode"];
export interface SqlContext {
  from: number;
  replaceFrom?: number;
  quoteChar?: string;
  mode: "all" | "columns" | "tables" | "none";
  schema?: string;
  tableKey?: string;
  join?: boolean;
}

const MAX_STATEMENT_TOKENS = 2_000;
const identifierNodes = new Set(["Identifier", "QuotedIdentifier", "CompositeIdentifier"]);
const wordLikeNodes = new Set(["Keyword", "Type", "Builtin"]);
const relationWords = new Set(["FROM", "JOIN"]);
const columnWords = new Set(["SELECT", "WHERE", "ORDER", "GROUP", "HAVING", "ON"]);
const fromEndWords = new Set(["WHERE", "GROUP", "HAVING", "ORDER", "LIMIT", "OFFSET", "UNION", "INTERSECT", "EXCEPT", "RETURNING", "WINDOW", "FETCH", "FOR"]);
const clauseWords = new Set([...relationWords, ...columnWords, ...fromEndWords, "VALUES"]);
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

function identifierEquals(actual: string, requested: Identifier, dialect: SqlCompletionCatalog["dialect"]) {
  if (dialect === "sqlite") return actual.toLowerCase() === requested.value.toLowerCase();
  if (dialect === "postgreSql" && !requested.quoted) return actual === requested.value.toLowerCase();
  return actual === requested.value;
}

function resolveSchema(catalog: SqlCompletionCatalog, requested: Identifier): string | undefined {
  let result: string | undefined;
  for (const schema of catalog.schemaTables.keys()) {
    if (!identifierEquals(schema, requested, catalog.dialect)) continue;
    if (result) return undefined;
    result = schema;
  }
  return result;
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

function isSubqueryParens(state: EditorState, node: SqlNode): boolean {
  if (node.name !== "Parens") return false;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "(" || child.name === "LineComment" || child.name === "BlockComment") continue;
    return child.name === "Keyword" && state.sliceDoc(child.from, child.to).toUpperCase() === "SELECT";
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

function unclosedQuoteRange(state: EditorState, token: SqlNode | undefined, pos: number): Pick<SqlContext, "from" | "replaceFrom" | "quoteChar"> | undefined {
  if (!token || token.name !== "QuotedIdentifier" || token.from >= pos) return undefined;
  const text = state.sliceDoc(token.from, pos);
  const quote = text[0];
  if (quote !== '"' && quote !== "`") return undefined;
  if (text.length >= 2 && text.endsWith(quote)) return undefined;
  return { from: token.from + 1, replaceFrom: token.from, quoteChar: quote };
}

function tokenRange(state: EditorState, token: SqlNode | undefined, pos: number): Pick<SqlContext, "from" | "replaceFrom" | "quoteChar"> {
  if (!token) return { from: pos };
  return unclosedQuoteRange(state, token, pos) ?? { from: token.from };
}

interface ScopedScan {
  tokens: SqlNode[];
  relations: { key: string; qualifier: string }[];
  unresolvedRelations: boolean;
  clause: string;
  clauseStart: number;
  clauseToken?: SqlNode;
  hasAnotherSource: boolean;
  truncatedBeforeCursor: boolean;
}

function scanScope(state: EditorState, scopeNode: SqlNode | null, pos: number, catalog: SqlCompletionCatalog): ScopedScan {
  const scopeEnd = scopeNode?.to ?? pos;
  const tokens: SqlNode[] = [];
  let scanTruncated = false;
  for (let child = scopeNode?.firstChild; child; child = child.nextSibling) {
    if (child.name === "LineComment" || child.name === "BlockComment") continue;
    if (scopeNode?.name === "Parens" && (child.name === "(" || child.name === ")")) continue;
    tokens.push(child);
    if (tokens.length >= MAX_STATEMENT_TOKENS) {
      scanTruncated = true;
      break;
    }
  }
  const tokenText = (token: SqlNode) => state.sliceDoc(token.from, token.to);
  const firstWord = tokens[0] ? tokenText(tokens[0]).toUpperCase() : "";
  const relations: { key: string; qualifier: string }[] = [];
  let unresolvedRelations = firstWord === "WITH";
  let clause = "";
  let clauseStart = -1;
  let clauseToken: SqlNode | undefined;
  let fromStartPos: number | undefined;
  let fromEndPos: number | undefined;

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
    if (token.name !== "Keyword") continue;
    const word = tokenText(token).toUpperCase();
    const unfinishedWord = isUnfinishedWordAfterPrefix(index, token);
    if (token.to <= pos && clauseWords.has(word) && !unfinishedWord) {
      clause = word;
      clauseStart = index;
      clauseToken = token;
    }
    if (fromStartPos === undefined && word === "FROM" && !unfinishedWord) {
      fromStartPos = token.to;
    } else if (fromStartPos !== undefined && fromEndPos === undefined && fromEndWords.has(word) && !unfinishedWord) {
      fromEndPos = token.from;
    }
    if (!relationWords.has(word) || unfinishedWord) continue;
    const nameNode = tokens[index + 1];
    const nameIsTableLike = Boolean(nameNode && (
      identifierNodes.has(nameNode.name)
      || (wordLikeNodes.has(nameNode.name) && !(nameNode.name === "Keyword" && clauseWords.has(tokenText(nameNode).toUpperCase())))
    ));
    if (!nameNode || !nameIsTableLike) {
      if (token.to < scopeEnd && word === "FROM") unresolvedRelations = true;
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

  const endBoundary = fromEndPos ?? scopeEnd;
  const hasAnotherSource = fromStartPos !== undefined && tokens.some((token) =>
    tokenText(token) === "," && token.from > fromStartPos && token.to < endBoundary);
  const lastScanned = tokens.at(-1);
  const truncatedBeforeCursor = Boolean(scanTruncated && lastScanned && lastScanned.to < pos);

  return {
    tokens,
    relations,
    unresolvedRelations: unresolvedRelations || truncatedBeforeCursor,
    clause,
    clauseStart,
    clauseToken,
    hasAnotherSource,
    truncatedBeforeCursor,
  };
}

function compositeDotChildren(node: SqlNode, pos: number) {
  const children: SqlNode[] = [];
  for (let child = node.firstChild; child && child.from < pos; child = child.nextSibling) children.push(child);
  let dot = children.length - 1;
  while (dot >= 0 && children[dot].name !== ".") dot--;
  return { children, dot };
}

export function sqlCompletionContext(state: EditorState, pos: number, catalog: SqlCompletionCatalog): SqlContext {
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);
  const node = tree.resolveInner(pos, -1);
  if (["String", "LineComment", "BlockComment"].includes(node.name)) return { from: pos, mode: "none" };

  let statement: SqlNode | null = null;
  let subquery: SqlNode | null = null;
  for (let cur: SqlNode | null = node; cur; cur = cur.parent) {
    if (!subquery && isSubqueryParens(state, cur)) subquery = cur;
    if (cur.name === "Statement") {
      statement = cur;
      break;
    }
  }
  if (!statement) {
    const previous = tree.topNode.getChildren("Statement").filter((item) => item.to <= pos).at(-1);
    if (previous && !state.sliceDoc(previous.to, pos).trim()
      && state.sliceDoc(previous.to - 1, previous.to) !== ";") statement = previous;
  }

  const scopeNode = subquery ?? statement;
  const scan = scanScope(state, scopeNode, pos, catalog);
  const current = findCurrentToken(node, pos);
  if (current && scan.clauseToken && sameNode(current, scan.clauseToken) && current.to === pos) {
    return { from: pos, mode: "none" };
  }

  const range = tokenRange(state, current, pos);
  const relationToken = scan.clauseStart >= 0 ? scan.tokens[scan.clauseStart + 1] : undefined;
  if (!scan.truncatedBeforeCursor && scan.clauseStart >= 0 && relationWords.has(scan.clause)
    && (!relationToken || relationToken.from >= pos || sameNode(relationToken, current))) {
    const anchor = scan.clause === "JOIN" ? scan.relations[0]?.key : undefined;
    if (current && current.name === "CompositeIdentifier") {
      const { children, dot } = compositeDotChildren(current, pos);
      if (dot >= 0) {
        const parts = children.slice(0, dot).flatMap((part) => identifierParts(state, part));
        const schema = parts.length === 1 ? resolveSchema(catalog, parts[0]) : undefined;
        if (schema) {
          const afterDot = children[dot + 1];
          const dotRange = unclosedQuoteRange(state, afterDot, pos) ?? { from: children[dot].to };
          return { ...dotRange, mode: "tables", schema, join: scan.clause === "JOIN", tableKey: anchor };
        }
      }
    }
    return { ...range, mode: "tables", join: scan.clause === "JOIN", tableKey: anchor };
  }

  if (current && current.name === "CompositeIdentifier") {
    const { children, dot } = compositeDotChildren(current, pos);
    if (dot >= 0) {
      const parts = children.slice(0, dot).flatMap((part) => identifierParts(state, part));
      const resolveKey = (relations: readonly { key: string; qualifier: string }[]) => {
        const qualifier = parts.length === 1 ? normalizedQualifier(parts[0], catalog.dialect) : undefined;
        const matches = relations.filter((relation) => qualifier === relation.qualifier);
        if (matches.length === 1) return matches[0].key;
        const table = parts.length === 2 ? resolveTable(catalog, parts) : undefined;
        return table && relations.some((rel) => rel.key === objectId(table.key)) ? objectId(table.key) : undefined;
      };
      let key = resolveKey(scan.relations);
      if (!key && subquery) {
        for (let outer = subquery.parent; outer && !key; outer = outer.parent) {
          if (outer.name === "Statement" || isSubqueryParens(state, outer)) {
            key = resolveKey(scanScope(state, outer, pos, catalog).relations);
            if (outer.name === "Statement") break;
          }
        }
      }
      if (key) {
        const afterDot = children[dot + 1];
        const dotRange = unclosedQuoteRange(state, afterDot, pos) ?? { from: children[dot].to };
        return { ...dotRange, mode: "columns", tableKey: key };
      }
    }
  }

  if (!scan.truncatedBeforeCursor && columnWords.has(scan.clause) && !scan.unresolvedRelations
    && scan.relations.length === 1 && !scan.hasAnotherSource) {
    return { ...range, mode: "columns", tableKey: scan.relations[0].key };
  }
  return { ...range, mode: "all" };
}

export function sqlCompletionSource(catalog: SqlCompletionCatalog) {
  return (context: CompletionContext): CompletionResult | null => {
    const completion = sqlCompletionContext(context.state, context.pos, catalog);
    if (completion.mode === "none") return null;
    const rawOptions = completion.mode === "tables"
      ? (completion.schema ? catalog.schemaTables.get(completion.schema) ?? [] : catalog.namespaceAndTables)
      : completion.mode === "columns" && completion.tableKey ? catalog.columns.get(completion.tableKey) ?? []
        : catalog.all;
    const { replaceFrom, quoteChar } = completion;
    const options = replaceFrom !== undefined && replaceFrom < completion.from
      ? rawOptions.map((option): SqlCompletion => ({
        ...option,
        apply: (view: EditorView, picked: Completion, _from: number, to: number) => {
          const text = typeof option.apply === "string" ? option.apply : option.label;
          const replaceTo = quoteChar && view.state.sliceDoc(to, to + 1) === quoteChar ? to + 1 : to;
          view.dispatch({
            ...insertCompletionText(view.state, text, replaceFrom, replaceTo),
            annotations: pickedCompletion.of(picked),
          });
        },
      }))
      : rawOptions;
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
