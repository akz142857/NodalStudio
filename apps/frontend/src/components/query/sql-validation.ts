import { SQLite, MySQL, PostgreSQL, SQLDialect, sql } from "@codemirror/lang-sql";
import { syntaxTree } from "@codemirror/language";
import type { Diagnostic } from "@codemirror/lint";
import { EditorState } from "@codemirror/state";

export type SqlDialect = "postgreSql" | "mySql" | "sqlite";
export const postgresSqlLanguage = sql({ dialect: PostgreSQL });
// Match the backend session mode, including MySQL backslash string escapes.
const mysqlDialect = SQLDialect.define({ ...MySQL.spec, backslashEscapes: true });
export const mysqlSqlLanguage = sql({ dialect: mysqlDialect });
export const sqliteSqlLanguage = sql({ dialect: SQLite });
export function sqlLanguage(dialect: SqlDialect) { return dialect === "sqlite" ? sqliteSqlLanguage : dialect === "mySql" ? mysqlSqlLanguage : postgresSqlLanguage; }

export function sqlSyntaxDiagnostics(state: EditorState): Diagnostic[] {
  if (!state.doc.toString().trim()) return [];
  const diagnostics: Diagnostic[] = [];
  const cursor = syntaxTree(state).cursor();
  do {
    if (!cursor.type.isError) continue;
    const from = Math.min(cursor.from, Math.max(0, state.doc.length - 1));
    const to = Math.max(from + 1, Math.min(state.doc.length, cursor.to || from + 1));
    diagnostics.push({ from, to, severity: "error", message: "SQL syntax appears incomplete or invalid." });
  } while (cursor.next());
  return diagnostics;
}

export function validatePostgresSqlText(sqlText: string): Diagnostic[] {
  return validateSqlText(sqlText, "postgreSql");
}

export function validateSqlText(sqlText: string, dialect: SqlDialect): Diagnostic[] {
  return sqlSyntaxDiagnostics(EditorState.create({ doc: sqlText, extensions: [sqlLanguage(dialect)] }));
}

export function currentPostgresStatement(document: string, position: number): string {
  return currentSqlStatement(document, position, "postgreSql");
}

type SqlNode = ReturnType<typeof PostgreSQL.language.parser.parse>["topNode"];

function* sqlTokens(start: SqlNode | null) {
  for (let token = start; token; token = token.nextSibling) {
    if (![";", "(", ")", "BlockComment", "LineComment"].includes(token.name)) yield token;
  }
}

const writeVerbs = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE", "MERGE"]);
const potentialWriteVerbs = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "MERGE",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "CALL",
  "EXECUTE",
  "COPY",
  "DO",
  "GRANT",
  "REVOKE",
  "REFRESH",
  "LOCK",
]);
const explainOptionWords = new Set([
  "VERBOSE",
  "COSTS",
  "SETTINGS",
  "GENERIC_PLAN",
  "BUFFERS",
  "SERIALIZE",
  "WAL",
  "TIMING",
  "SUMMARY",
  "MEMORY",
  "FORMAT",
  "JSON",
  "TEXT",
  "XML",
  "YAML",
  "TREE",
  "TRADITIONAL",
  "EXTENDED",
  "PARTITIONS",
]);

function collectNodeWords(document: string, node: SqlNode, out: string[]): void {
  if (node.name === "String" || node.name === "BlockComment" || node.name === "LineComment" || node.name === "QuotedIdentifier") {
    return;
  }
  if (/^(Keyword|Identifier)$/.test(node.name)) {
    out.push(document.slice(node.from, node.to).toUpperCase());
    return;
  }
  for (let child = node.firstChild; child; child = child.nextSibling) {
    collectNodeWords(document, child, out);
  }
}

function isNonMutatingExplain(document: string, tokens: SqlNode[], word: (token: SqlNode | undefined) => string): boolean {
  let bodyStart = 1;
  while (bodyStart < tokens.length) {
    const token = tokens[bodyStart];
    if (token.name === "Parens") {
      const innerWords: string[] = [];
      collectNodeWords(document, token, innerWords);
      if (innerWords.some((candidate) => candidate === "ANALYZE" || candidate === "ANALYSE")) {
        return false;
      }
      bodyStart += 1;
      continue;
    }
    const tokenWord = word(token);
    if (tokenWord === "ANALYZE" || tokenWord === "ANALYSE") {
      return false;
    }
    if (explainOptionWords.has(tokenWord) || token.name === "Operator") {
      bodyStart += 1;
      continue;
    }
    break;
  }
  if (bodyStart >= tokens.length) return false;
  const bodyWords: string[] = [];
  for (let i = bodyStart; i < tokens.length; i += 1) {
    collectNodeWords(document, tokens[i], bodyWords);
  }
  return !bodyWords.some((candidate) => potentialWriteVerbs.has(candidate));
}

const mysqlWriteSensitiveFunctions = new Set(["GET_LOCK", "RELEASE_LOCK", "RELEASE_ALL_LOCKS", "LOAD_FILE"]);

function hasWriteSensitiveQueryClause(document: string, tokens: SqlNode[], dialect: SqlDialect, word: (token: SqlNode | undefined) => string): boolean {
  return tokens.some((token, index) => {
    const tokenWord = word(token);
    if (tokenWord === "INTO") return true;
    if (tokenWord === "FOR" && ["UPDATE", "SHARE", "NO", "KEY"].includes(word(tokens[index + 1]))) return true;
    return dialect === "mySql" && (
      (tokenWord === "LOCK" && word(tokens[index + 1]) === "IN")
      || (mysqlWriteSensitiveFunctions.has(tokenWord) && tokens[index + 1]?.name === "Parens")
      || (token.name === "Operator" && document.slice(token.from, token.to) === ":=")
    );
  });
}

function statementKind(document: string, statement: SqlNode, dialect: SqlDialect): "empty" | "query" | "ddl" | "write" | "unsupported" {
  const tokens = [...sqlTokens(statement.firstChild)];
  let opening: SqlNode | undefined = tokens[0];
  if (!opening) return "empty";
  while (opening?.name === "Parens") {
    const inner = sqlTokens(opening.firstChild).next();
    opening = inner.done ? undefined : inner.value;
  }
  const word = (token: SqlNode | undefined) => token && /^(Keyword|Identifier)$/.test(token.name)
    ? document.slice(token.from, token.to).toUpperCase() : "";
  const verb = word(opening);
  if (verb === "SELECT") {
    const queryTokens = opening === tokens[0] ? tokens : [...sqlTokens(opening?.parent?.firstChild ?? null)];
    return hasWriteSensitiveQueryClause(document, queryTokens, dialect, word) ? "write" : "query";
  }
  if (verb === "WITH") {
    const command = tokens.find((token, index) => tokens[index - 1]?.name === "Parens"
      && (word(token) === "SELECT" || writeVerbs.has(word(token))));
    const mutatingCte = tokens.some((token) => token.name === "Parens"
      && statementKind(document, token, dialect) === "write");
    return mutatingCte || writeVerbs.has(word(command)) || hasWriteSensitiveQueryClause(document, tokens, dialect, word)
      ? "write" : "query";
  }
  if (opening !== tokens[0]) return "unsupported";

  if (dialect !== "sqlite") {
    if (verb === "SHOW" || verb === "DESCRIBE" || verb === "DESC") return "query";
    if (verb === "EXPLAIN" && tokens.length > 1) {
      return isNonMutatingExplain(document, tokens, word) && !hasWriteSensitiveQueryClause(document, tokens, dialect, word)
        ? "query" : "write";
    }
  } else if (verb === "EXPLAIN" && word(tokens[1]) === "QUERY" && word(tokens[2]) === "PLAN" && tokens.length > 3) {
    const innerTokens = tokens.slice(3);
    const innerVerb = word(innerTokens[0]);
    if (innerVerb === "SELECT" || innerVerb === "WITH") {
      const innerWords: string[] = [];
      for (const token of innerTokens) collectNodeWords(document, token, innerWords);
      const hasMutation = innerWords.some((candidate) => potentialWriteVerbs.has(candidate));
      if (!hasMutation && !hasWriteSensitiveQueryClause(document, innerTokens, dialect, word)) {
        return "query";
      }
    }
    return "write";
  }

  const object = word(tokens[1]);
  if (verb === "ALTER" && object === "TABLE") return "ddl";
  if (verb === "DROP" && (object === "TABLE" || object === "INDEX")) return "ddl";
  if (verb === "CREATE" && (object === "TABLE" || object === "INDEX" || (object === "UNIQUE" && word(tokens[2]) === "INDEX"))) return "ddl";
  return potentialWriteVerbs.has(verb) || verb === "RENAME" ? "write" : "unsupported";
}

type SqlExecutionPlan = { kind: "query"; statements: string[] }
  | { kind: "empty" | "ddl" | "multiple" | "unsupported"; requiresWriteAccess?: true };

/** Routes the editor action. Each query still passes through native validation. */
export function planSqlExecution(document: string, dialect: SqlDialect): SqlExecutionPlan {
  const nodes = sqlLanguage(dialect).language.parser.parse(document).topNode.getChildren("Statement");
  const kinds = nodes.map((node) => statementKind(document, node, dialect));
  const nonempty = kinds.filter((kind) => kind !== "empty");
  const [first, second] = nonempty;
  if (!first) return { kind: "empty" };
  if (!second) {
    if (first === "query") return { kind: "query", statements: [document] };
    if (first === "ddl") return { kind: "ddl", requiresWriteAccess: true };
    if (first === "write") return { kind: "unsupported", requiresWriteAccess: true };
    return { kind: first };
  }
  if (nonempty.some((kind) => kind !== "query")) {
    return nonempty.some((kind) => kind === "write" || kind === "ddl")
      ? { kind: "multiple", requiresWriteAccess: true }
      : { kind: "multiple" };
  }

  // Keep comments and any unparsed text between statements for native validation.
  const statements: string[] = [];
  let from = 0;
  let prefix = "";
  for (const [index, node] of nodes.entries()) {
    prefix += document.slice(from, node.from);
    from = node.to;
    if (kinds[index] === "empty") continue;
    statements.push(prefix + document.slice(node.from, node.to));
    prefix = "";
  }
  statements[statements.length - 1] += prefix + document.slice(from);
  return { kind: "query", statements: statements.map((statement) => statement.trim()) };
}

/** Use the source dialect's lexical boundaries for quoted names, literals and comments. */
export function currentSqlStatement(document: string, position: number, dialect: SqlDialect): string {
  const statements = sqlLanguage(dialect).language.parser.parse(document).topNode.getChildren("Statement")
    .filter((statement) => !sqlTokens(statement.firstChild).next().done);
  const cursor = Math.max(0, Math.min(document.length, position));
  const statement = statements.find((item) => cursor < item.to) ?? statements.at(-1);
  if (!statement) return "";
  return document.slice(statement.from, statement.to).trim();
}
