import type { SavedQuery } from "../components/query/saved-queries";
import type { DatabaseSnapshot } from "../platform";
import type { CodeTableLink } from "../platform/code-table-links";
import { normalizeSearchText, snapshotSearchIndex, splitIdentifierTokens } from "./snapshot-search-index";

type DatabaseType = DatabaseSnapshot["database"]["databaseType"];

export type SearchAssetKind = "savedQuery" | "code";

export interface SearchAssetLink {
  kind: SearchAssetKind;
  tableKey: string;
  label: string;
  symbol?: string;
  normalizedTerms: readonly string[];
}

export interface SearchAssetMatch {
  kind: SearchAssetKind;
  label: string;
  symbol?: string;
}

type SqlToken =
  | { kind: "word"; raw: string; upper: string; quoted: false }
  | { kind: "ident"; raw: string; quoted: true }
  | { kind: "punct"; value: "(" | ")" | "," | "." | ";" }
  | { kind: "other"; raw: string };

const NON_TABLE_FROM_FUNCTIONS = new Set(["EXTRACT", "TRIM", "SUBSTRING", "OVERLAY", "POSITION"]);
const CLAUSE_BOUNDARY_KEYWORDS = new Set([
  "WHERE", "GROUP", "ORDER", "HAVING", "LIMIT", "OFFSET", "FETCH", "UNION", "INTERSECT", "EXCEPT",
  "SET", "VALUES", "SELECT", "RETURNING", "ON", "USING", "JOIN", "INNER", "LEFT", "RIGHT", "FULL",
  "CROSS", "NATURAL", "STRAIGHT_JOIN", "WINDOW", "FOR", "INTO", "FROM", "WITH", "QUALIFY",
]);
const UPDATE_SKIP_TARGETS = new Set(["SET", "NOWAIT", "SKIP", "OF", "KEY", "NO", "WAIT"]);
const INTO_SKIP_TARGETS = new Set(["OUTFILE", "DUMPFILE", "TEMP", "TEMPORARY", "UNLOGGED"]);
const SQLITE_CONFLICT_ACTIONS = new Set(["ABORT", "FAIL", "IGNORE", "REPLACE", "ROLLBACK"]);

const MAX_SQL_LENGTH = 256 * 1024;
const CJK_RE = /[\u4e00-\u9fff]/u;

function collectNormalizedTerms(values: readonly (string | null | undefined)[]): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  const push = (term: string) => {
    if (!term || seen.has(term)) return;
    seen.add(term);
    terms.push(term);
  };
  for (const raw of values) {
    if (!raw) continue;
    const normalized = normalizeSearchText(raw);
    if (!normalized) continue;
    push(normalized);
    for (const token of splitIdentifierTokens(raw.normalize("NFKC"))) {
      push(token);
    }
  }
  return terms;
}

function filePathStem(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

function isWordStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z")
    || (ch >= "A" && ch <= "Z")
    || ch === "_"
    || ch.charCodeAt(0) >= 0x80;
}

function isWordPart(ch: string): boolean {
  return isWordStart(ch) || (ch >= "0" && ch <= "9") || ch === "$";
}

function matchDollarQuoteTag(sql: string, start: number): string | undefined {
  if (sql[start] !== "$") return undefined;
  let i = start + 1;
  if (i < sql.length && sql[i] === "$") return "$$";
  if (i >= sql.length || !isWordStart(sql[i])) return undefined;
  while (i < sql.length && isWordPart(sql[i]) && sql[i] !== "$") i += 1;
  if (i < sql.length && sql[i] === "$") return sql.slice(start, i + 1);
  return undefined;
}

function tokenizeSql(sql: string, databaseType: DatabaseType): SqlToken[] {
  const tokens: SqlToken[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : "";

    // Whitespace
    if (ch <= " ") {
      i += 1;
      continue;
    }

    // Line comment: -- ...
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }

    // MySQL line comment: # ...
    if (databaseType === "mySql" && ch === "#") {
      i += 1;
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }

    // Block comment: /* ... */ (nested in PostgreSQL)
    if (ch === "/" && next === "*") {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (databaseType === "postgreSql" && sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }

    // Single-quoted string literal (also handles PostgreSQL E'...' escape strings)
    if (ch === "'" || ((ch === "E" || ch === "e") && next === "'" && databaseType === "postgreSql")) {
      const backslashEscape = databaseType === "mySql" || (ch !== "'" && databaseType === "postgreSql");
      i += ch === "'" ? 1 : 2;
      while (i < len) {
        if (backslashEscape && sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ kind: "other", raw: "''" });
      continue;
    }

    // PostgreSQL dollar-quoted string literal: $$...$$ or $tag$...$tag$
    if (databaseType === "postgreSql" && ch === "$") {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        i = end < 0 ? len : end + tag.length;
        tokens.push({ kind: "other", raw: "$$" });
        continue;
      }
    }

    // Quoted identifiers: "...", `...`, [...]
    if (ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      let value = "";
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            value += quote;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        value += sql[i];
        i += 1;
      }
      if (value) tokens.push({ kind: "ident", raw: value, quoted: true });
      continue;
    }
    if (databaseType === "sqlite" && ch === "[") {
      const end = sql.indexOf("]", i + 1);
      const value = end < 0 ? sql.slice(i + 1) : sql.slice(i + 1, end);
      i = end < 0 ? len : end + 1;
      if (value) tokens.push({ kind: "ident", raw: value, quoted: true });
      continue;
    }

    // Punctuation relevant to table/CTE parsing
    if (ch === "(" || ch === ")" || ch === "," || ch === "." || ch === ";") {
      tokens.push({ kind: "punct", value: ch });
      i += 1;
      continue;
    }

    // Unquoted identifier or keyword
    if (isWordStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isWordPart(sql[i])) i += 1;
      const raw = sql.slice(start, i);
      tokens.push({ kind: "word", raw, upper: raw.toUpperCase(), quoted: false });
      continue;
    }

    // Other token (numbers, operators)
    const start = i;
    i += 1;
    while (
      i < len
      && sql[i] > " "
      && !isWordStart(sql[i])
      && sql[i] !== "("
      && sql[i] !== ")"
      && sql[i] !== ","
      && sql[i] !== "."
      && sql[i] !== ";"
      && sql[i] !== "'"
      && sql[i] !== '"'
      && sql[i] !== "`"
      && !(sql[i] === "-" && sql[i + 1] === "-")
      && !(sql[i] === "/" && sql[i + 1] === "*")
      && !(databaseType === "postgreSql" && sql[i] === "$")
      && !(databaseType === "mySql" && sql[i] === "#")
      && !(databaseType === "sqlite" && sql[i] === "[")
    ) {
      i += 1;
    }
    tokens.push({ kind: "other", raw: sql.slice(start, i) });
  }

  return tokens;
}

function isKeyword(token: SqlToken | undefined, keyword: string): boolean {
  return token?.kind === "word" && token.upper === keyword;
}

function isPunct(token: SqlToken | undefined, value: "(" | ")" | "," | "." | ";"): boolean {
  return token?.kind === "punct" && token.value === value;
}

function isIdentToken(token: SqlToken | undefined): token is Extract<SqlToken, { kind: "word" | "ident" }> {
  return token?.kind === "word" || token?.kind === "ident";
}

function findMatchingParen(tokens: readonly SqlToken[], openIndex: number, limit: number): number {
  let depth = 0;
  for (let i = openIndex; i < limit; i += 1) {
    const token = tokens[i];
    if (isPunct(token, "(")) depth += 1;
    else if (isPunct(token, ")")) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return limit;
}

interface ParsedIdentifier {
  value: string;
  quoted: boolean;
}

function normalizeIdentifier(token: Extract<SqlToken, { kind: "word" | "ident" }>, databaseType: DatabaseType): ParsedIdentifier {
  if (databaseType === "postgreSql" && !token.quoted) {
    return { value: token.raw.toLowerCase(), quoted: false };
  }
  if (databaseType === "sqlite") {
    return { value: token.raw.toLowerCase(), quoted: token.quoted };
  }
  return { value: token.raw, quoted: token.quoted };
}

function cteShadowKey(ident: ParsedIdentifier, databaseType: DatabaseType): string {
  return databaseType === "postgreSql" ? ident.value : ident.value.toLowerCase();
}

interface TableRef {
  schema?: ParsedIdentifier;
  name: ParsedIdentifier;
}

function readTableRef(
  tokens: readonly SqlToken[],
  start: number,
  limit: number,
  databaseType: DatabaseType,
  allowTrailingParen = false,
): { ref?: TableRef; next: number } {
  const first = tokens[start];
  if (!isIdentToken(first)) return { next: start };
  if (!first.quoted && CLAUSE_BOUNDARY_KEYWORDS.has(first.upper)) return { next: start };

  const parts: Extract<SqlToken, { kind: "word" | "ident" }>[] = [first];
  let cursor = start + 1;
  while (cursor + 1 < limit && isPunct(tokens[cursor], ".") && isIdentToken(tokens[cursor + 1])) {
    parts.push(tokens[cursor + 1] as Extract<SqlToken, { kind: "word" | "ident" }>);
    cursor += 2;
  }

  // Table-valued function call like generate_series(...) or unnest(...) in FROM/JOIN
  if (!allowTrailingParen && cursor < limit && isPunct(tokens[cursor], "(")) {
    return { next: start };
  }

  if (parts.length === 1) {
    return { ref: { name: normalizeIdentifier(parts[0], databaseType) }, next: cursor };
  }
  if (parts.length === 2) {
    return {
      ref: {
        schema: normalizeIdentifier(parts[0], databaseType),
        name: normalizeIdentifier(parts[1], databaseType),
      },
      next: cursor,
    };
  }
  return { next: cursor };
}

function extractSqlTableRefs(sql: string, databaseType: DatabaseType): TableRef[] {
  if (!sql || sql.length > MAX_SQL_LENGTH) return [];
  const tokens = tokenizeSql(sql, databaseType);
  if (!tokens.length) return [];
  const refs: TableRef[] = [];

  function recordRef(ref: TableRef | undefined, shadowed: ReadonlySet<string>) {
    if (!ref) return;
    if (!ref.schema && shadowed.has(cteShadowKey(ref.name, databaseType))) return;
    refs.push(ref);
  }

  function scanRange(start: number, end: number, inheritedShadowed: ReadonlySet<string>, insideNonTableFromFn = false) {
    const shadowed = new Set(inheritedShadowed);
    let i = start;

    while (i < end) {
      const token = tokens[i];

      // CTE definitions: WITH [RECURSIVE] name [(cols)] AS [[NOT] MATERIALIZED] (...)
      if (isKeyword(token, "WITH")) {
        let cursor = i + 1;
        const recursive = isKeyword(tokens[cursor], "RECURSIVE");
        if (recursive) cursor += 1;

        let parsedAnyCte = false;
        while (cursor < end) {
          const nameTok = tokens[cursor];
          if (!isIdentToken(nameTok)) break;
          let probe = cursor + 1;
          if (probe < end && isPunct(tokens[probe], "(")) {
            const closeCols = findMatchingParen(tokens, probe, end);
            probe = closeCols + 1;
          }
          if (!isKeyword(tokens[probe], "AS")) break;
          probe += 1;
          if (isKeyword(tokens[probe], "NOT") && isKeyword(tokens[probe + 1], "MATERIALIZED")) {
            probe += 2;
          } else if (isKeyword(tokens[probe], "MATERIALIZED")) {
            probe += 1;
          }
          if (!isPunct(tokens[probe], "(")) break;

          parsedAnyCte = true;
          const cteIdent = normalizeIdentifier(nameTok, databaseType);
          const cteKey = cteShadowKey(cteIdent, databaseType);
          const closeBody = findMatchingParen(tokens, probe, end);
          if (recursive) shadowed.add(cteKey);
          scanRange(probe + 1, closeBody, shadowed, false);
          shadowed.add(cteKey);

          cursor = closeBody + 1;
          if (cursor < end && isPunct(tokens[cursor], ",")) {
            cursor += 1;
            continue;
          }
          break;
        }
        if (parsedAnyCte) {
          i = cursor;
          continue;
        }
        i += 1;
        continue;
      }

      // Parenthesized subqueries / expressions
      if (isPunct(token, "(")) {
        const prev = i > start ? tokens[i - 1] : undefined;
        const skipFrom = prev?.kind === "word" && NON_TABLE_FROM_FUNCTIONS.has(prev.upper);
        const close = findMatchingParen(tokens, i, end);
        scanRange(i + 1, close, shadowed, skipFrom);
        i = close + 1;
        continue;
      }

      // FROM clause (supports comma-separated table list)
      if (!insideNonTableFromFn && isKeyword(token, "FROM")) {
        let cursor = i + 1;
        while (cursor < end) {
          if (isKeyword(tokens[cursor], "ONLY") || isKeyword(tokens[cursor], "LATERAL")) {
            cursor += 1;
            continue;
          }
          if (isPunct(tokens[cursor], "(")) {
            const close = findMatchingParen(tokens, cursor, end);
            scanRange(cursor + 1, close, shadowed, false);
            cursor = close + 1;
          } else {
            const { ref, next } = readTableRef(tokens, cursor, end, databaseType);
            if (!ref) break;
            recordRef(ref, shadowed);
            cursor = next;
          }

          // Skip optional alias: [AS] alias [(col1, col2)]
          if (isKeyword(tokens[cursor], "AS")) cursor += 1;
          const aliasTok = cursor < end ? tokens[cursor] : undefined;
          if (isIdentToken(aliasTok)) {
            if (aliasTok.quoted || !CLAUSE_BOUNDARY_KEYWORDS.has(aliasTok.upper)) {
              cursor += 1;
              if (cursor < end && isPunct(tokens[cursor], "(")) {
                cursor = findMatchingParen(tokens, cursor, end) + 1;
              }
            }
          }
          if (cursor < end && isPunct(tokens[cursor], ",")) {
            cursor += 1;
            continue;
          }
          break;
        }
        i = Math.max(i + 1, cursor);
        continue;
      }

      // JOIN / STRAIGHT_JOIN clause
      if (isKeyword(token, "JOIN") || isKeyword(token, "STRAIGHT_JOIN")) {
        let cursor = i + 1;
        if (isKeyword(tokens[cursor], "LATERAL") || isKeyword(tokens[cursor], "ONLY")) cursor += 1;
        if (isPunct(tokens[cursor], "(")) {
          const close = findMatchingParen(tokens, cursor, end);
          scanRange(cursor + 1, close, shadowed, false);
          i = close + 1;
          continue;
        }
        const { ref, next } = readTableRef(tokens, cursor, end, databaseType);
        recordRef(ref, shadowed);
        i = Math.max(i + 1, next);
        continue;
      }

      // INTO clause (INSERT INTO, REPLACE INTO, MERGE INTO)
      if (isKeyword(token, "INTO")) {
        let cursor = i + 1;
        if (isKeyword(tokens[cursor], "ONLY")) cursor += 1;
        const target = tokens[cursor];
        if (!(target?.kind === "word" && INTO_SKIP_TARGETS.has(target.upper))) {
          const { ref, next } = readTableRef(tokens, cursor, end, databaseType, true);
          recordRef(ref, shadowed);
          i = Math.max(i + 1, next);
          continue;
        }
        i += 1;
        continue;
      }

      // UPDATE clause (skip FOR UPDATE and ON CONFLICT DO UPDATE SET)
      if (isKeyword(token, "UPDATE")) {
        const prev = i > start ? tokens[i - 1] : undefined;
        if (isKeyword(prev, "FOR") || isKeyword(prev, "DO")) {
          i += 1;
          continue;
        }
        let cursor = i + 1;
        while (cursor < end) {
          if (isKeyword(tokens[cursor], "ONLY") || isKeyword(tokens[cursor], "LOW_PRIORITY") || isKeyword(tokens[cursor], "IGNORE")) {
            cursor += 1;
            continue;
          }
          if (isKeyword(tokens[cursor], "OR") && tokens[cursor + 1]?.kind === "word"
            && SQLITE_CONFLICT_ACTIONS.has((tokens[cursor + 1] as Extract<SqlToken, { kind: "word" }>).upper)) {
            cursor += 2;
            continue;
          }
          break;
        }
        const target = tokens[cursor];
        if (!(target?.kind === "word" && UPDATE_SKIP_TARGETS.has(target.upper))) {
          const { ref, next } = readTableRef(tokens, cursor, end, databaseType);
          recordRef(ref, shadowed);
          i = Math.max(i + 1, next);
          continue;
        }
        i += 1;
        continue;
      }

      i += 1;
    }
  }

  // Split into top-level statements by `;` so CTEs from one statement don't leak into the next.
  let stmtStart = 0;
  let depth = 0;
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx];
    if (isPunct(token, "(")) depth += 1;
    else if (isPunct(token, ")")) depth = Math.max(0, depth - 1);
    else if (depth === 0 && isPunct(token, ";")) {
      if (idx > stmtStart) scanRange(stmtStart, idx, new Set());
      stmtStart = idx + 1;
    }
  }
  if (stmtStart < tokens.length) scanRange(stmtStart, tokens.length, new Set());

  return refs;
}

function resolveTableId(
  snapshot: DatabaseSnapshot,
  ref: TableRef,
  tables: ReturnType<typeof snapshotSearchIndex>["tables"],
): string | undefined {
  const dbType = snapshot.database.databaseType;
  const exactSame = (actual: string, requested: string) =>
    dbType === "sqlite" ? actual.toLowerCase() === requested.toLowerCase() : actual === requested;

  const findMatches = (matcher: (actual: string, requested: string) => boolean) => tables.filter(({ table }) =>
    (ref.schema === undefined || matcher(table.key.schema, ref.schema.value))
    && matcher(table.key.name, ref.name.value),
  );

  let matches = findMatches(exactSame);
  if (matches.length === 0 && dbType === "mySql") {
    matches = findMatches((actual, requested) => actual.toLowerCase() === requested.toLowerCase());
  }
  return matches.length === 1 ? matches[0].id : undefined;
}

export function extractSavedQueryAssetLinks(
  snapshot: DatabaseSnapshot | undefined,
  savedQueries: readonly SavedQuery[] | undefined,
): SearchAssetLink[] {
  if (!snapshot || !savedQueries?.length) return [];
  const index = snapshotSearchIndex(snapshot);
  if (!index.tables.length) return [];

  const links: SearchAssetLink[] = [];
  for (const query of savedQueries) {
    const label = query.name.trim();
    if (!label || !query.sql.trim()) continue;
    const normalizedTerms = collectNormalizedTerms([label]);
    if (!normalizedTerms.length) continue;

    const refs = extractSqlTableRefs(query.sql, snapshot.database.databaseType);
    const seenTables = new Set<string>();
    for (const ref of refs) {
      const tableKey = resolveTableId(snapshot, ref, index.tables);
      if (!tableKey || seenTables.has(tableKey)) continue;
      seenTables.add(tableKey);
      links.push({
        kind: "savedQuery",
        tableKey,
        label,
        normalizedTerms,
      });
    }
  }
  return links;
}

export function extractCodeAssetLinks(
  snapshot: DatabaseSnapshot | undefined,
  codeLinks: readonly CodeTableLink[] | undefined,
): SearchAssetLink[] {
  if (!snapshot || !codeLinks?.length) return [];
  const index = snapshotSearchIndex(snapshot);
  if (!index.tables.length) return [];
  const validTableIds = new Set(index.tables.map((entry) => entry.id));

  const links: SearchAssetLink[] = [];
  for (const link of codeLinks) {
    if (!link.tableKey || !validTableIds.has(link.tableKey)) continue;
    const label = link.filePath?.trim();
    if (!label) continue;
    const symbol = link.symbol?.trim() || undefined;
    const normalizedTerms = collectNormalizedTerms([
      ...(link.terms ?? []),
      symbol,
      filePathStem(label),
      label,
    ]);
    if (!normalizedTerms.length) continue;
    links.push({
      kind: "code",
      tableKey: link.tableKey,
      label,
      symbol,
      normalizedTerms,
    });
  }
  return links;
}

export function mergeAssetLinks(
  savedQueryLinks: readonly SearchAssetLink[],
  codeLinks: readonly CodeTableLink[],
  snapshot?: DatabaseSnapshot,
): SearchAssetLink[] {
  if (!snapshot) return [];
  const index = snapshotSearchIndex(snapshot);
  if (!index.tables.length) return [];
  const validTableIds = new Set(index.tables.map((entry) => entry.id));

  const merged = new Map<string, { link: SearchAssetLink; terms: Set<string> }>();
  const add = (link: SearchAssetLink) => {
    if (!validTableIds.has(link.tableKey) || !link.label || !link.normalizedTerms.length) return;
    const key = `${link.kind}\0${link.tableKey}\0${link.label}\0${link.symbol ?? ""}`;
    const existing = merged.get(key);
    if (existing) {
      for (const term of link.normalizedTerms) existing.terms.add(term);
      return;
    }
    merged.set(key, { link, terms: new Set(link.normalizedTerms) });
  };

  for (const link of savedQueryLinks) add(link);
  for (const link of extractCodeAssetLinks(snapshot, codeLinks)) add(link);

  return [...merged.values()].map(({ link, terms }) => ({
    ...link,
    normalizedTerms: [...terms],
  }));
}

export function matchAssetLinks(
  assetLinks: readonly SearchAssetLink[] | undefined,
  normalizedQuery: string,
): Map<string, { match: SearchAssetMatch; quality: number }> {
  const matches = new Map<string, { match: SearchAssetMatch; quality: number }>();
  if (!assetLinks?.length || !normalizedQuery) return matches;

  const allowSubstring = normalizedQuery.length >= 2 || CJK_RE.test(normalizedQuery);
  const queryTokens = splitIdentifierTokens(normalizedQuery);

  for (const link of assetLinks) {
    let quality = Infinity;
    for (const term of link.normalizedTerms) {
      if (term === normalizedQuery) {
        quality = 0;
        break;
      }
      if (term.startsWith(normalizedQuery)) {
        quality = Math.min(quality, 1);
      } else if (allowSubstring && term.includes(normalizedQuery)) {
        quality = Math.min(quality, 2);
      }
    }
    if (quality === Infinity && queryTokens.length > 1) {
      const allTokensMatched = queryTokens.every((token) =>
        link.normalizedTerms.some((term) => term.includes(token)),
      );
      if (allTokensMatched) quality = 3;
    }
    if (quality === Infinity) continue;

    const existing = matches.get(link.tableKey);
    if (!existing || quality < existing.quality || (quality === existing.quality && existing.match.kind === "code" && link.kind === "savedQuery")) {
      matches.set(link.tableKey, {
        match: { kind: link.kind, label: link.label, symbol: link.symbol },
        quality,
      });
    }
  }

  return matches;
}
