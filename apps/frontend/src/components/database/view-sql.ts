import type {
  ExecuteViewDdlInput,
  MySqlViewAlgorithm,
  SqlSecurityType,
  ViewCheckOption,
  ViewDdlAction,
  ViewDefinition,
  ViewSpec,
} from "../../platform/types";
import type { SchemaDdlTarget } from "../../platform/schema-ddl";
import { formatMySqlDefiner, quoteMySqlIdent } from "./mysql-event-sql";

export type ViewDialect = "postgreSql" | "mySql" | "sqlite";

export const MYSQL_VIEW_ALGORITHMS: readonly MySqlViewAlgorithm[] = [
  "UNDEFINED",
  "MERGE",
  "TEMPTABLE",
];

export const SQL_SECURITY_TYPES: readonly SqlSecurityType[] = [
  "DEFINER",
  "INVOKER",
];

export const VIEW_CHECK_OPTIONS: readonly ViewCheckOption[] = [
  "NONE",
  "CASCADED",
  "LOCAL",
];

export function quoteDoubleIdent(ident: string): string {
  return `"${ident.replaceAll('"', '""')}"`;
}

export function quotePgString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function quoteQualifiedViewName(dialect: ViewDialect, schema: string, name: string): string {
  if (dialect === "mySql") {
    return `${quoteMySqlIdent(schema)}.${quoteMySqlIdent(name)}`;
  }
  return schema ? `${quoteDoubleIdent(schema)}.${quoteDoubleIdent(name)}` : quoteDoubleIdent(name);
}

/**
 * Extracts the editable SELECT/WITH query body from a stored view definition.
 * SQLite stores the full `CREATE [TEMP] VIEW [IF NOT EXISTS] name [(cols)] AS <query>` statement,
 * whereas PostgreSQL and MySQL store the SELECT body directly (possibly with a trailing semicolon).
 */
export function extractViewQueryBody(definition: string | null | undefined, dialect: ViewDialect): string {
  const raw = (definition ?? "").trim();
  if (!raw) return "";
  const withoutSemi = raw.replace(/;\s*$/, "").trim();
  if (dialect !== "sqlite" && !/^CREATE\b/i.test(withoutSemi)) {
    return withoutSemi;
  }

  // Walk past leading comments and CREATE ... VIEW ... [(...)] AS while respecting quotes and parens.
  let i = 0;
  const len = withoutSemi.length;
  const skipWsAndComments = () => {
    while (i < len) {
      if (/\s/.test(withoutSemi[i])) {
        i += 1;
        continue;
      }
      if (withoutSemi[i] === "-" && withoutSemi[i + 1] === "-") {
        i += 2;
        while (i < len && withoutSemi[i] !== "\n") i += 1;
        continue;
      }
      if (withoutSemi[i] === "/" && withoutSemi[i + 1] === "*") {
        i += 2;
        while (i < len && !(withoutSemi[i] === "*" && withoutSemi[i + 1] === "/")) i += 1;
        i = Math.min(len, i + 2);
        continue;
      }
      break;
    }
  };

  skipWsAndComments();
  if (!/^CREATE\b/i.test(withoutSemi.slice(i))) {
    return withoutSemi;
  }

  let parenDepth = 0;
  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    const ch = withoutSemi[i];
    if (ch === '"' || ch === "`" || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (withoutSemi[i] === quote) {
          if (withoutSemi[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (quote === "'" && withoutSemi[i] === "\\") {
          i += 2;
          continue;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "[") {
      i += 1;
      while (i < len && withoutSemi[i] !== "]") i += 1;
      i = Math.min(len, i + 1);
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (parenDepth === 0 && /^AS\b/i.test(withoutSemi.slice(i))) {
      const prev = i > 0 ? withoutSemi[i - 1] : " ";
      if (!/[A-Za-z0-9_$]/.test(prev)) {
        i += 2;
        skipWsAndComments();
        return withoutSemi.slice(i).trim();
      }
    }
    i += 1;
  }

  return withoutSemi;
}

function cleanQuery(query: string): string {
  const trimmed = query.trim().replace(/;\s*$/, "").trim();
  return trimmed || "SELECT 1";
}

function buildPostgresViewSpecDdl(verb: "create" | "replace", spec: ViewSpec): string {
  const qualified = quoteQualifiedViewName("postgreSql", spec.schema, spec.name);
  const query = cleanQuery(spec.selectSql);
  const lines: string[] = [];

  if (spec.materialized) {
    lines.push(`CREATE MATERIALIZED VIEW ${qualified} AS`);
    lines.push(query);
    lines.push(spec.withData === false ? "WITH NO DATA;" : "WITH DATA;");
    if (spec.comment !== undefined && spec.comment !== null && (spec.comment.length > 0 || verb === "replace")) {
      lines.push(`COMMENT ON MATERIALIZED VIEW ${qualified} IS ${spec.comment.length > 0 ? quotePgString(spec.comment) : "NULL"};`);
    }
    return lines.join("\n");
  }

  const withOptions: string[] = [];
  if (spec.securityInvoker != null) withOptions.push(`security_invoker = ${spec.securityInvoker}`);
  if (spec.securityBarrier != null) withOptions.push(`security_barrier = ${spec.securityBarrier}`);
  const header = `${verb === "replace" ? "CREATE OR REPLACE" : "CREATE"} VIEW ${qualified}`;
  if (withOptions.length > 0) {
    lines.push(`${header} WITH (${withOptions.join(", ")}) AS`);
  } else {
    lines.push(`${header} AS`);
  }

  const checkClause = spec.checkOption && spec.checkOption !== "NONE"
    ? `\nWITH ${spec.checkOption} CHECK OPTION;`
    : ";";
  lines.push(`${query}${checkClause}`);

  if (spec.comment !== undefined && spec.comment !== null && (spec.comment.length > 0 || verb === "replace")) {
    lines.push(`COMMENT ON VIEW ${qualified} IS ${spec.comment.length > 0 ? quotePgString(spec.comment) : "NULL"};`);
  }

  return lines.join("\n");
}

function buildMySqlViewSpecDdl(verb: "create" | "replace", spec: ViewSpec): string {
  const parts: string[] = [verb === "replace" ? "CREATE OR REPLACE" : "CREATE"];
  if (spec.algorithm) {
    parts.push(`ALGORITHM = ${spec.algorithm}`);
  }
  const definer = formatMySqlDefiner(spec.definer);
  if (definer) {
    parts.push(`DEFINER = ${definer}`);
  }
  if (spec.sqlSecurity) {
    parts.push(`SQL SECURITY ${spec.sqlSecurity}`);
  }
  parts.push(`VIEW ${quoteQualifiedViewName("mySql", spec.schema, spec.name)} AS`);

  const query = cleanQuery(spec.selectSql);
  const checkSuffix = spec.checkOption && spec.checkOption !== "NONE"
    ? `\nWITH ${spec.checkOption} CHECK OPTION;`
    : ";";
  return `${parts.join(" ")}\n${query}${checkSuffix}`;
}

function buildSqliteViewSpecDdl(verb: "create" | "replace", spec: ViewSpec): string {
  const qualified = quoteQualifiedViewName("sqlite", spec.schema || "main", spec.name);
  const query = cleanQuery(spec.selectSql);
  if (verb === "replace") {
    return [
      "BEGIN TRANSACTION;",
      `DROP VIEW IF EXISTS ${qualified};`,
      `CREATE VIEW ${qualified} AS`,
      `${query};`,
      "COMMIT;",
    ].join("\n");
  }
  return `CREATE VIEW ${qualified} AS\n${query};`;
}

export function buildViewDdl(dialect: ViewDialect, action: ViewDdlAction): string {
  switch (action.kind) {
    case "create":
    case "replace":
      if (dialect === "postgreSql") return buildPostgresViewSpecDdl(action.kind, action.spec);
      if (dialect === "mySql") return buildMySqlViewSpecDdl(action.kind, action.spec);
      return buildSqliteViewSpecDdl(action.kind, action.spec);
    case "refreshMaterialized": {
      const qualified = quoteQualifiedViewName("postgreSql", action.schema, action.name);
      return `REFRESH MATERIALIZED VIEW ${action.concurrently ? "CONCURRENTLY " : ""}${qualified};`;
    }
    case "drop": {
      const qualified = quoteQualifiedViewName(dialect, action.schema, action.name);
      const viewKeyword = dialect === "postgreSql" && action.materialized ? "MATERIALIZED VIEW" : "VIEW";
      const cascade = dialect === "postgreSql" && action.cascade ? " CASCADE" : "";
      return `DROP ${viewKeyword} ${qualified}${cascade};`;
    }
  }
}

export function buildViewDdlInput(ddlTarget: SchemaDdlTarget, action: ViewDdlAction): ExecuteViewDdlInput {
  if (ddlTarget.databaseType === "sqlite") {
    return {
      sourceId: ddlTarget.sourceId,
      databaseType: "sqlite",
      sqliteFilePath: ddlTarget.filePath,
      action,
    };
  }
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

export function normalizeViewAlgorithm(raw?: string | null): MySqlViewAlgorithm {
  const upper = raw?.trim().toUpperCase();
  if (upper === "MERGE" || upper === "TEMPTABLE") return upper;
  return "UNDEFINED";
}

export function normalizeSqlSecurity(raw?: string | null): SqlSecurityType {
  return raw?.trim().toUpperCase() === "INVOKER" ? "INVOKER" : "DEFINER";
}

export function normalizeCheckOption(raw?: string | null): ViewCheckOption {
  const upper = raw?.trim().toUpperCase();
  if (upper === "CASCADED" || upper === "LOCAL") return upper;
  return "NONE";
}

export function formatViewDdlFromDefinition(dialect: ViewDialect, view: ViewDefinition): string {
  const meta = view.viewMeta;
  return buildViewDdl(dialect, {
    kind: "create",
    spec: {
      schema: view.key.schema,
      name: view.key.name,
      selectSql: extractViewQueryBody(view.definition, dialect),
      materialized: view.materialized,
      withData: dialect === "postgreSql" && view.materialized ? true : undefined,
      algorithm: dialect === "mySql" ? normalizeViewAlgorithm(meta?.algorithm) : null,
      definer: dialect === "mySql" ? (meta?.definer ?? null) : null,
      sqlSecurity: dialect === "mySql" ? normalizeSqlSecurity(meta?.sqlSecurity) : null,
      checkOption: dialect !== "sqlite" && !view.materialized ? normalizeCheckOption(meta?.checkOption) : null,
      securityInvoker: dialect === "postgreSql" && !view.materialized && meta?.securityInvoker ? true : null,
      securityBarrier: dialect === "postgreSql" && !view.materialized && meta?.securityBarrier ? true : null,
      comment: dialect === "postgreSql" ? view.comment : null,
    },
  });
}
