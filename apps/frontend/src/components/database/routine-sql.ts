import type {
  ExecuteRoutineDdlInput,
  ProgramDefinition,
  RoutineDdlAction,
  RoutineKind,
  SqlSecurityType,
} from "../../platform/types";
import type { SchemaDdlTarget } from "../../platform/schema-ddl";
import { formatMySqlDefiner, quoteMySqlIdent, quoteMySqlString } from "./mysql-event-sql";
import { quoteDoubleIdent } from "./view-sql";

export type RoutineDialect = "postgreSql" | "mySql";

export const PG_ROUTINE_LANGUAGES = ["plpgsql", "sql"] as const;

export const MYSQL_ROUTINE_DATA_ACCESS = [
  "CONTAINS SQL",
  "NO SQL",
  "READS SQL DATA",
  "MODIFIES SQL DATA",
] as const;

export type MySqlRoutineDataAccess = (typeof MYSQL_ROUTINE_DATA_ACCESS)[number];

export interface RoutineScaffoldSpec {
  dialect: RoutineDialect;
  routineKind: RoutineKind;
  schema: string;
  name: string;
  parameters: string;
  returnType: string;
  language: string;
  securityType: SqlSecurityType;
  deterministic: boolean;
  dataAccess: MySqlRoutineDataAccess;
}

export interface ParsedRoutineHeader {
  routineKind: RoutineKind;
  schema?: string;
  name: string;
}

/**
 * Splits a PostgreSQL `program.key.name` that embeds `pg_get_function_identity_arguments`
 * (e.g. `"calc_tax(amount numeric)"` or `"calc_tax()"`) into its bare routine name and
 * identity argument list. Bare names without trailing `(...)` return `identityArgs: undefined`.
 */
export function splitRoutineKeyName(keyName: string): { baseName: string; identityArgs?: string } {
  const trimmed = keyName.trim();
  const openParen = trimmed.indexOf("(");
  if (openParen > 0 && trimmed.endsWith(")")) {
    return {
      baseName: trimmed.slice(0, openParen).trim(),
      identityArgs: trimmed.slice(openParen + 1, -1).trim(),
    };
  }
  return { baseName: trimmed, identityArgs: undefined };
}

export function quoteQualifiedRoutineName(dialect: RoutineDialect, schema: string, name: string): string {
  const { baseName } = splitRoutineKeyName(name);
  if (dialect === "mySql") {
    return `${quoteMySqlIdent(schema)}.${quoteMySqlIdent(baseName)}`;
  }
  return schema ? `${quoteDoubleIdent(schema)}.${quoteDoubleIdent(baseName)}` : quoteDoubleIdent(baseName);
}

export function buildRoutineTemplate(spec: RoutineScaffoldSpec): string {
  const safeName = splitRoutineKeyName(spec.name).baseName
    || (spec.routineKind === "procedure" ? "new_procedure" : "new_function");
  const qualified = quoteQualifiedRoutineName(spec.dialect, spec.schema, safeName);
  const params = spec.parameters.trim();

  if (spec.dialect === "postgreSql") {
    const lang = spec.language.trim() || "plpgsql";
    if (spec.routineKind === "procedure") {
      const body = lang === "sql"
        ? "  -- SQL statements\n  SELECT 1;"
        : "BEGIN\n  -- procedure body\nEND;";
      return [
        `CREATE OR REPLACE PROCEDURE ${qualified}(${params})`,
        `LANGUAGE ${lang}`,
        "AS $$",
        body,
        "$$;",
      ].join("\n");
    }
    const returns = spec.returnType.trim() || "text";
    const body = lang === "sql"
      ? "  SELECT ''::text;"
      : "BEGIN\n  RETURN '';\nEND;";
    return [
      `CREATE OR REPLACE FUNCTION ${qualified}(${params})`,
      `RETURNS ${returns}`,
      `LANGUAGE ${lang}`,
      "AS $$",
      body,
      "$$;",
    ].join("\n");
  }

  // MySQL
  if (spec.routineKind === "procedure") {
    return [
      `CREATE PROCEDURE ${qualified}(${params})`,
      `SQL SECURITY ${spec.securityType}`,
      "BEGIN",
      "  -- procedure body",
      "END",
    ].join("\n");
  }
  const returns = spec.returnType.trim() || "VARCHAR(255)";
  return [
    `CREATE FUNCTION ${qualified}(${params})`,
    `RETURNS ${returns}`,
    spec.deterministic ? "DETERMINISTIC" : "NOT DETERMINISTIC",
    spec.dataAccess,
    `SQL SECURITY ${spec.securityType}`,
    "BEGIN",
    "  RETURN '';",
    "END",
  ].join("\n");
}

export function formatRoutineDdl(dialect: RoutineDialect, program: ProgramDefinition): string {
  const raw = (program.definition ?? "").trim();
  if (/^CREATE\b/i.test(raw)) {
    return raw;
  }

  const kind: RoutineKind = program.key.kind === "procedure" ? "procedure" : "function";
  const { baseName } = splitRoutineKeyName(program.key.name);
  const qualified = quoteQualifiedRoutineName(dialect, program.key.schema, baseName);
  const args = program.arguments.trim();

  if (dialect === "postgreSql") {
    const lang = program.language.trim() || "sql";
    const body = raw || (kind === "procedure" ? "BEGIN\nEND;" : "SELECT NULL;");
    const lines = [
      `CREATE OR REPLACE ${kind === "procedure" ? "PROCEDURE" : "FUNCTION"} ${qualified}(${args})`,
    ];
    if (kind === "function") {
      lines.push(`RETURNS ${program.resultType?.trim() || "void"}`);
    }
    lines.push(`LANGUAGE ${lang}`);
    lines.push("AS $$");
    lines.push(body);
    lines.push("$$;");
    return lines.join("\n");
  }

  // MySQL: reconstruct CREATE statement from INFORMATION_SCHEMA metadata + body
  const meta = program.routineMeta;
  const definer = formatMySqlDefiner(program.owner);
  const headerPrefix = `CREATE${definer ? ` DEFINER = ${definer}` : ""} ${kind === "procedure" ? "PROCEDURE" : "FUNCTION"} ${qualified}(${args})`;
  const lines = [headerPrefix];
  if (kind === "function") {
    lines.push(`RETURNS ${program.resultType?.trim() || "VARCHAR(255)"}`);
  }
  if (meta?.deterministic === true) {
    lines.push("DETERMINISTIC");
  } else if (meta?.deterministic === false) {
    lines.push("NOT DETERMINISTIC");
  }
  if (meta?.sqlDataAccess?.trim()) {
    lines.push(meta.sqlDataAccess.trim().toUpperCase());
  }
  if (meta?.securityType?.trim()) {
    lines.push(`SQL SECURITY ${meta.securityType.trim().toUpperCase()}`);
  }
  if (meta?.comment?.trim()) {
    lines.push(`COMMENT ${quoteMySqlString(meta.comment)}`);
  }
  lines.push(raw || "BEGIN\nEND");
  return lines.join("\n");
}

export function buildRoutineDropSql(
  dialect: RoutineDialect,
  routineKind: RoutineKind,
  schema: string,
  name: string,
  identityArguments?: string | null,
  cascade?: boolean,
  ifExists = false,
): string {
  const keyword = routineKind === "procedure" ? "PROCEDURE" : "FUNCTION";
  const { baseName, identityArgs: keyArgs } = splitRoutineKeyName(name);
  const qualified = quoteQualifiedRoutineName(dialect, schema, baseName);
  const ifExistsClause = ifExists ? "IF EXISTS " : "";
  if (dialect === "postgreSql") {
    const resolvedArgs = identityArguments ?? keyArgs ?? "";
    const sig = `(${resolvedArgs})`;
    const cascadeClause = cascade ? " CASCADE" : "";
    return `DROP ${keyword} ${ifExistsClause}${qualified}${sig}${cascadeClause};`;
  }
  return `DROP ${keyword} ${ifExistsClause}${qualified};`;
}

export function buildRoutineAlterCharacteristicsSql(
  routineKind: RoutineKind,
  schema: string,
  name: string,
  characteristics: {
    sqlSecurity?: SqlSecurityType | null;
    sqlDataAccess?: string | null;
    comment?: string | null;
  },
): string {
  const keyword = routineKind === "procedure" ? "PROCEDURE" : "FUNCTION";
  const qualified = quoteQualifiedRoutineName("mySql", schema, name);
  const clauses: string[] = [];
  if (characteristics.sqlDataAccess?.trim()) {
    clauses.push(characteristics.sqlDataAccess.trim().toUpperCase());
  }
  if (characteristics.sqlSecurity?.trim()) {
    clauses.push(`SQL SECURITY ${characteristics.sqlSecurity.trim().toUpperCase()}`);
  }
  if (characteristics.comment !== undefined && characteristics.comment !== null) {
    clauses.push(`COMMENT ${quoteMySqlString(characteristics.comment)}`);
  }
  return `ALTER ${keyword} ${qualified}${clauses.length > 0 ? ` ${clauses.join(" ")}` : ""};`;
}

export interface MySqlRoutineCharacteristicPatch {
  sqlSecurity?: SqlSecurityType;
  sqlDataAccess?: MySqlRoutineDataAccess;
  comment?: string;
}

interface ParsedMySqlRoutineSections {
  prefixAndSignature: string;
  deterministic?: boolean;
  sqlSecurity?: SqlSecurityType;
  sqlDataAccess?: MySqlRoutineDataAccess;
  comment?: string;
  body: string;
}

function normalizeSqlFragment(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

function skipWsAndCommentsMySql(sql: string, start: number): number {
  let i = start;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-" && (i + 2 >= len || /[\s-]/.test(sql[i + 2]))) {
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "#") {
      i += 1;
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i + 1 < len && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    break;
  }
  return i;
}

function readWordMySql(sql: string, pos: number): { word: string; next: number } | undefined {
  const start = skipWsAndCommentsMySql(sql, pos);
  if (start >= sql.length || !/[A-Za-z_]/.test(sql[start])) return undefined;
  let end = start + 1;
  while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end])) end += 1;
  return { word: sql.slice(start, end), next: end };
}

function readMySqlStringLiteral(sql: string, pos: number): { value: string; next: number } | undefined {
  const start = skipWsAndCommentsMySql(sql, pos);
  if (start >= sql.length || (sql[start] !== "'" && sql[start] !== '"')) return undefined;
  const quote = sql[start];
  let i = start + 1;
  let buf = "";
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "\\" && i + 1 < sql.length) {
      buf += sql[i + 1];
      i += 2;
      continue;
    }
    if (ch === quote) {
      if (sql[i + 1] === quote) {
        buf += quote;
        i += 2;
        continue;
      }
      return { value: buf, next: i + 1 };
    }
    buf += ch;
    i += 1;
  }
  return undefined;
}

function parseMySqlRoutineSections(sql: string): ParsedMySqlRoutineSections | undefined {
  const header = parseRoutineHeader(sql);
  if (!header) return undefined;

  // Locate the parameter list `(...)` after the routine name.
  let i = 0;
  let openParen = -1;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i += 1;
      while (i < sql.length) {
        if (q !== "`" && sql[i] === "\\") { i += 2; continue; }
        if (sql[i] === q) {
          if (sql[i + 1] === q) { i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "(") {
      // Skip `CURRENT_USER()` inside DEFINER clause if present.
      const before = sql.slice(0, i).trimEnd();
      if (/CURRENT_USER$/i.test(before)) {
        i += 1;
        while (i < sql.length && sql[i] !== ")") i += 1;
        i += 1;
        continue;
      }
      openParen = i;
      break;
    }
    i += 1;
  }
  if (openParen < 0) return undefined;

  // Find matching closing `)` of parameter list.
  let depth = 0;
  let closeParen = -1;
  for (let p = openParen; p < sql.length; p += 1) {
    const ch = sql[p];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      p += 1;
      while (p < sql.length) {
        if (q !== "`" && sql[p] === "\\") { p += 2; continue; }
        if (sql[p] === q) {
          if (sql[p + 1] === q) { p += 2; continue; }
          break;
        }
        p += 1;
      }
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        closeParen = p;
        break;
      }
    }
  }
  if (closeParen < 0) return undefined;

  let cursor = closeParen + 1;
  // For functions, consume `RETURNS <type>` into prefixAndSignature.
  if (header.routineKind === "function") {
    const retKw = readWordMySql(sql, cursor);
    if (!retKw || retKw.word.toUpperCase() !== "RETURNS") return undefined;
    cursor = retKw.next;
    // Scan return type (may include parenthesized length, UNSIGNED, ZEROFILL, CHARACTER SET x, COLLATE y)
    // until a characteristic keyword or body starter (`BEGIN`, `RETURN`).
    const stopWords = new Set([
      "COMMENT",
      "LANGUAGE",
      "NOT",
      "DETERMINISTIC",
      "CONTAINS",
      "NO",
      "READS",
      "MODIFIES",
      "SQL",
      "BEGIN",
      "RETURN",
    ]);
    let parenDepth = 0;
    while (cursor < sql.length) {
      const wsNext = skipWsAndCommentsMySql(sql, cursor);
      if (wsNext >= sql.length) break;
      const ch = sql[wsNext];
      if (parenDepth === 0 && /[A-Za-z_]/.test(ch)) {
        const w = readWordMySql(sql, wsNext);
        if (w && stopWords.has(w.word.toUpperCase())) {
          cursor = wsNext;
          break;
        }
        if (w) {
          cursor = w.next;
          continue;
        }
      }
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      cursor = wsNext + 1;
    }
  }

  const prefixAndSignature = normalizeSqlFragment(sql.slice(0, cursor));
  let deterministic: boolean | undefined;
  let sqlSecurity: SqlSecurityType | undefined;
  let sqlDataAccess: MySqlRoutineDataAccess | undefined;
  let comment: string | undefined;

  // Parse zero or more MySQL routine characteristics in any order.
  while (cursor < sql.length) {
    const w1 = readWordMySql(sql, cursor);
    if (!w1) break;
    const u1 = w1.word.toUpperCase();
    if (u1 === "COMMENT") {
      const lit = readMySqlStringLiteral(sql, w1.next);
      if (!lit) return undefined;
      comment = lit.value;
      cursor = lit.next;
      continue;
    }
    if (u1 === "LANGUAGE") {
      const w2 = readWordMySql(sql, w1.next);
      if (!w2 || w2.word.toUpperCase() !== "SQL") return undefined;
      cursor = w2.next;
      continue;
    }
    if (u1 === "DETERMINISTIC") {
      deterministic = true;
      cursor = w1.next;
      continue;
    }
    if (u1 === "NOT") {
      const w2 = readWordMySql(sql, w1.next);
      if (w2 && w2.word.toUpperCase() === "DETERMINISTIC") {
        deterministic = false;
        cursor = w2.next;
        continue;
      }
      break;
    }
    if (u1 === "CONTAINS" || u1 === "NO") {
      const w2 = readWordMySql(sql, w1.next);
      if (w2 && w2.word.toUpperCase() === "SQL") {
        sqlDataAccess = u1 === "CONTAINS" ? "CONTAINS SQL" : "NO SQL";
        cursor = w2.next;
        continue;
      }
      break;
    }
    if (u1 === "READS" || u1 === "MODIFIES") {
      const w2 = readWordMySql(sql, w1.next);
      const w3 = w2 ? readWordMySql(sql, w2.next) : undefined;
      if (w2 && w3 && w2.word.toUpperCase() === "SQL" && w3.word.toUpperCase() === "DATA") {
        sqlDataAccess = u1 === "READS" ? "READS SQL DATA" : "MODIFIES SQL DATA";
        cursor = w3.next;
        continue;
      }
      break;
    }
    if (u1 === "SQL") {
      const w2 = readWordMySql(sql, w1.next);
      const w3 = w2 ? readWordMySql(sql, w2.next) : undefined;
      if (w2 && w3 && w2.word.toUpperCase() === "SECURITY") {
        const sec = w3.word.toUpperCase();
        if (sec === "DEFINER" || sec === "INVOKER") {
          sqlSecurity = sec;
          cursor = w3.next;
          continue;
        }
      }
      break;
    }
    break;
  }

  const body = sql.slice(skipWsAndCommentsMySql(sql, cursor)).trim().replace(/;+$/, "").trim();
  if (!body) return undefined;

  return {
    prefixAndSignature,
    deterministic,
    sqlSecurity,
    sqlDataAccess,
    comment,
    body,
  };
}

/**
 * Detects whether a MySQL routine edit changed ONLY metadata characteristics supported by
 * `ALTER PROCEDURE` / `ALTER FUNCTION` (`SQL SECURITY`, data access, `COMMENT`) while leaving
 * the header, DEFINER, signature, DETERMINISTIC flag, and body unchanged.
 */
export function detectMySqlCharacteristicOnlyEdit(
  baselineSql: string,
  draftSql: string,
): MySqlRoutineCharacteristicPatch | undefined {
  const before = parseMySqlRoutineSections(baselineSql);
  const after = parseMySqlRoutineSections(draftSql);
  if (!before || !after) return undefined;

  if (
    before.prefixAndSignature !== after.prefixAndSignature
    || before.deterministic !== after.deterministic
    || before.body !== after.body
  ) {
    return undefined;
  }

  const patch: MySqlRoutineCharacteristicPatch = {};
  let changed = false;

  if (before.sqlSecurity !== after.sqlSecurity) {
    if (!after.sqlSecurity) return undefined;
    patch.sqlSecurity = after.sqlSecurity;
    changed = true;
  }
  if (before.sqlDataAccess !== after.sqlDataAccess) {
    if (!after.sqlDataAccess) return undefined;
    patch.sqlDataAccess = after.sqlDataAccess;
    changed = true;
  }
  const beforeComment = before.comment ?? "";
  const afterComment = after.comment ?? "";
  if (beforeComment !== afterComment) {
    patch.comment = afterComment;
    changed = true;
  }

  return changed ? patch : undefined;
}

export function buildRoutineActionSql(dialect: RoutineDialect, action: RoutineDdlAction): string {
  switch (action.kind) {
    case "create":
      return action.ddlSql.trim();
    case "replace": {
      const sql = action.ddlSql.trim();
      if (dialect === "mySql") {
        const dropSql = buildRoutineDropSql(
          "mySql",
          action.routineKind,
          action.schema,
          action.name,
          null,
          false,
          true,
        );
        return `${dropSql}\n\n${sql}`;
      }
      return sql;
    }
    case "alterCharacteristics":
      return buildRoutineAlterCharacteristicsSql(
        action.routineKind,
        action.schema,
        action.name,
        action,
      );
    case "drop":
      return buildRoutineDropSql(
        dialect,
        action.routineKind,
        action.schema,
        action.name,
        action.identityArguments,
        action.cascade,
        false,
      );
  }
}

export function buildRoutineDdlInput(
  ddlTarget: Exclude<SchemaDdlTarget, { databaseType: "sqlite" }>,
  action: RoutineDdlAction,
): ExecuteRoutineDdlInput {
  return {
    sourceId: ddlTarget.sourceId,
    databaseType: ddlTarget.databaseType,
    host: ddlTarget.host,
    port: ddlTarget.port,
    database: ddlTarget.database,
    username: ddlTarget.username,
    profileUpdatedAt: ddlTarget.profileUpdatedAt,
    action,
  };
}

export function deriveRoutineIdentityArguments(program?: ProgramDefinition): string {
  if (!program) return "";
  const { identityArgs } = splitRoutineKeyName(program.key.name);
  if (identityArgs !== undefined) return identityArgs;
  return program.arguments ?? "";
}

type HeaderToken =
  | { kind: "word"; value: string }
  | { kind: "quoted"; value: string }
  | { kind: "punct"; value: string };

function tokenizeRoutineHeader(sql: string, maxTokens = 32): HeaderToken[] {
  const tokens: HeaderToken[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len && tokens.length < maxTokens) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "'") {
      const quote = ch;
      i += 1;
      let buf = "";
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            buf += quote;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        buf += sql[i];
        i += 1;
      }
      tokens.push({ kind: "quoted", value: buf });
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(sql[i])) i += 1;
      tokens.push({ kind: "word", value: sql.slice(start, i) });
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i += 1;
  }
  return tokens;
}

function isWordToken(token: HeaderToken | undefined, expected: string): boolean {
  return token?.kind === "word" && token.value.toUpperCase() === expected;
}

function identValue(token: HeaderToken | undefined): string | undefined {
  if (!token) return undefined;
  return token.kind === "word" || token.kind === "quoted" ? token.value : undefined;
}

/**
 * Parses `CREATE [OR REPLACE] [DEFINER = ...] FUNCTION|PROCEDURE [IF NOT EXISTS] [schema.]name`
 * from routine DDL so create-mode validation detects routine name/kind drift before execution.
 */
export function parseRoutineHeader(sql: string): ParsedRoutineHeader | undefined {
  const tokens = tokenizeRoutineHeader(sql, 32);
  let idx = 0;

  if (!isWordToken(tokens[idx], "CREATE")) return undefined;
  idx += 1;

  if (isWordToken(tokens[idx], "OR")) {
    if (!isWordToken(tokens[idx + 1], "REPLACE")) return undefined;
    idx += 2;
  }

  if (isWordToken(tokens[idx], "DEFINER")) {
    idx += 1;
    if (tokens[idx]?.kind !== "punct" || tokens[idx]?.value !== "=") return undefined;
    idx += 1;
    if (isWordToken(tokens[idx], "CURRENT_USER")) {
      idx += 1;
      if (tokens[idx]?.kind === "punct" && tokens[idx]?.value === "(" && tokens[idx + 1]?.kind === "punct" && tokens[idx + 1]?.value === ")") {
        idx += 2;
      }
    } else {
      if (!identValue(tokens[idx])) return undefined;
      idx += 1;
      if (tokens[idx]?.kind !== "punct" || tokens[idx]?.value !== "@") return undefined;
      idx += 1;
      if (!identValue(tokens[idx])) return undefined;
      idx += 1;
    }
  }

  let routineKind: RoutineKind;
  if (isWordToken(tokens[idx], "FUNCTION")) {
    routineKind = "function";
  } else if (isWordToken(tokens[idx], "PROCEDURE")) {
    routineKind = "procedure";
  } else {
    return undefined;
  }
  idx += 1;

  if (
    isWordToken(tokens[idx], "IF")
    && isWordToken(tokens[idx + 1], "NOT")
    && isWordToken(tokens[idx + 2], "EXISTS")
  ) {
    idx += 3;
  }

  const first = identValue(tokens[idx]);
  if (!first) return undefined;
  idx += 1;

  if (tokens[idx]?.kind === "punct" && tokens[idx]?.value === ".") {
    idx += 1;
    const second = identValue(tokens[idx]);
    if (!second) return undefined;
    return { routineKind, schema: first, name: second };
  }

  return { routineKind, name: first };
}
