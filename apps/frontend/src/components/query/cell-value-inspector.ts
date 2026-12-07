import type { DatabaseType, QueryCell } from "../../platform/types";

export interface RawJsonNumber {
  readonly __nodalRawJsonNumber: true;
  readonly raw: string;
}

export function isRawJsonNumber(value: unknown): value is RawJsonNumber {
  return typeof value === "object"
    && value !== null
    && (value as Partial<RawJsonNumber>).__nodalRawJsonNumber === true
    && typeof (value as Partial<RawJsonNumber>).raw === "string";
}

export interface InspectedCellValue {
  columnName: string;
  databaseType: string;
  rawText: string;
  formattedText: string;
  isJson: boolean;
  jsonValue?: unknown;
  isNull: boolean;
  isBinary: boolean;
  binaryByteLength?: number;
  truncated: boolean;
  charCount: number;
  lineCount: number;
  utf8Bytes: number;
  isFormatted: boolean;
}

export type JsonSegment = string | number;

const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function parseJsonPreservingBigInts(text: string): unknown {
  // ES2024 JSON.parse reviver receives a 3rd `context` argument with `{ source }` for primitives.
  const reviver = (_key: string, value: unknown, context?: { source?: string }): unknown => {
    if (
      typeof value === "number"
      && context
      && typeof context.source === "string"
      && /^-?\d+$/.test(context.source)
      && !Number.isSafeInteger(value)
    ) {
      return { __nodalRawJsonNumber: true, raw: context.source } satisfies RawJsonNumber;
    }
    return value;
  };
  return (JSON.parse as (raw: string, rev: typeof reviver) => unknown)(text, reviver);
}

export function prettyFormatJsonLossless(raw: string): string {
  let out = "";
  let indent = 0;
  let inString = false;
  let escaped = false;
  const n = raw.length;

  for (let i = 0; i < n; i += 1) {
    const ch = raw[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      out += ch;
      // Check for empty container `{}` or `[]`
      let j = i + 1;
      while (j < n && (raw[j] === " " || raw[j] === "\t" || raw[j] === "\n" || raw[j] === "\r")) {
        j += 1;
      }
      if ((ch === "{" && raw[j] === "}") || (ch === "[" && raw[j] === "]")) {
        out += raw[j];
        i = j;
      } else {
        indent += 1;
        out += `\n${"  ".repeat(indent)}`;
      }
      continue;
    }
    if (ch === "}" || ch === "]") {
      indent = Math.max(0, indent - 1);
      out += `\n${"  ".repeat(indent)}${ch}`;
      continue;
    }
    if (ch === ",") {
      out += `,\n${"  ".repeat(indent)}`;
      continue;
    }
    if (ch === ":") {
      out += ": ";
      continue;
    }
    out += ch;
  }
  return out;
}

export function stringifyJsonLossless(value: unknown, indent = 0): string {
  if (isRawJsonNumber(value)) return value.raw;
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const pad = "  ".repeat(indent + 1);
    const closePad = "  ".repeat(indent);
    return `[\n${value.map((item) => `${pad}${stringifyJsonLossless(item, indent + 1)}`).join(",\n")}\n${closePad}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    const pad = "  ".repeat(indent + 1);
    const closePad = "  ".repeat(indent);
    return `{\n${entries.map(([k, v]) => `${pad}${JSON.stringify(k)}: ${stringifyJsonLossless(v, indent + 1)}`).join(",\n")}\n${closePad}}`;
  }
  return "null";
}

export function tryParseJsonText(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false };
  const first = trimmed[0];
  if (first !== "{" && first !== "[") return { ok: false };
  try {
    return { ok: true, value: parseJsonPreservingBigInts(trimmed) };
  } catch {
    return { ok: false };
  }
}

function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function inspectCellValue(
  cell: QueryCell,
  columnName: string,
  databaseType: string,
): InspectedCellValue {
  if (cell.kind === "null") {
    return {
      columnName,
      databaseType,
      rawText: "NULL",
      formattedText: "NULL",
      isJson: false,
      isNull: true,
      isBinary: false,
      truncated: false,
      charCount: 0,
      lineCount: 0,
      utf8Bytes: 0,
      isFormatted: false,
    };
  }
  if (cell.kind === "binary") {
    const label = `[binary, ${cell.byteLength} bytes]`;
    return {
      columnName,
      databaseType,
      rawText: label,
      formattedText: label,
      isJson: false,
      isNull: false,
      isBinary: true,
      binaryByteLength: cell.byteLength,
      truncated: false,
      charCount: label.length,
      lineCount: 1,
      utf8Bytes: cell.byteLength,
      isFormatted: false,
    };
  }
  if (cell.kind === "boolean" || cell.kind === "number") {
    const raw = String(cell.value);
    return {
      columnName,
      databaseType,
      rawText: raw,
      formattedText: raw,
      isJson: false,
      isNull: false,
      isBinary: false,
      truncated: false,
      charCount: raw.length,
      lineCount: 1,
      utf8Bytes: utf8ByteLength(raw),
      isFormatted: false,
    };
  }
  if (cell.kind === "json") {
    const raw = cell.raw ?? JSON.stringify(cell.value) ?? "null";
    let parsedValue: unknown = cell.value;
    let isJson = true;
    if (cell.raw !== undefined) {
      if (cell.truncated) {
        isJson = false;
      } else {
        try {
          parsedValue = parseJsonPreservingBigInts(cell.raw);
        } catch {
          // Do not misrepresent invalid JSON text (e.g. edited drafts) as a valid JSON tree.
          isJson = false;
        }
      }
    } else if (cell.value === undefined) {
      isJson = false;
    }
    const formatted = isJson
      ? (cell.raw !== undefined ? prettyFormatJsonLossless(cell.raw) : stringifyJsonLossless(parsedValue))
      : raw;
    return {
      columnName,
      databaseType,
      rawText: raw,
      formattedText: formatted,
      isJson,
      jsonValue: isJson ? parsedValue : undefined,
      isNull: false,
      isBinary: false,
      truncated: cell.truncated,
      charCount: formatted.length,
      lineCount: countLines(formatted),
      utf8Bytes: utf8ByteLength(raw),
      isFormatted: isJson && formatted !== raw,
    };
  }
  // cell.kind === "text"
  const raw = cell.value;
  const parsed = cell.truncated ? { ok: false as const } : tryParseJsonText(raw);
  const isJson = parsed.ok;
  const formatted = parsed.ok ? prettyFormatJsonLossless(raw) : raw;
  return {
    columnName,
    databaseType,
    rawText: raw,
    formattedText: formatted,
    isJson,
    jsonValue: parsed.ok ? parsed.value : undefined,
    isNull: false,
    isBinary: false,
    truncated: cell.truncated,
    charCount: formatted.length,
    lineCount: countLines(formatted),
    utf8Bytes: utf8ByteLength(raw),
    isFormatted: isJson && formatted !== raw,
  };
}

export function formatJsonPath(segments: readonly JsonSegment[]): string {
  let path = "$";
  for (const segment of segments) {
    if (typeof segment === "number") {
      path += `[${segment}]`;
    } else if (IDENTIFIER_PATTERN.test(segment)) {
      path += `.${segment}`;
    } else {
      path += `[${JSON.stringify(segment)}]`;
    }
  }
  return path;
}

function formatSqlJsonPath(segments: readonly JsonSegment[]): string {
  // MySQL JSON_EXTRACT and SQLite json_extract require `."quoted key"` rather than `$["key"]`.
  let path = "$";
  for (const segment of segments) {
    if (typeof segment === "number") {
      path += `[${segment}]`;
    } else if (IDENTIFIER_PATTERN.test(segment)) {
      path += `.${segment}`;
    } else {
      path += `.${JSON.stringify(segment)}`;
    }
  }
  return path;
}

function quotePgIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function quoteMysqlIdentifier(name: string): string {
  return `\`${name.replaceAll("`", "``")}\``;
}

function escapeSqlSingleQuotes(value: string): string {
  return value.replaceAll("'", "''");
}

function escapeMysqlStringLiteral(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("'", "''");
}

export function formatDialectJsonExpression(
  columnName: string,
  segments: readonly JsonSegment[],
  leafValue: unknown,
  dialect: DatabaseType = "postgreSql",
): string {
  if (dialect === "mySql") {
    const sqlPath = formatSqlJsonPath(segments);
    return `JSON_EXTRACT(${quoteMysqlIdentifier(columnName)}, '${escapeMysqlStringLiteral(sqlPath)}')`;
  }
  if (dialect === "sqlite") {
    const sqlPath = formatSqlJsonPath(segments);
    return `json_extract(${quotePgIdentifier(columnName)}, '${escapeSqlSingleQuotes(sqlPath)}')`;
  }
  // PostgreSQL -> / ->> syntax
  const col = quotePgIdentifier(columnName);
  if (segments.length === 0) return col;
  const isLeafContainer = leafValue !== null && typeof leafValue === "object" && !isRawJsonNumber(leafValue);
  let expr = col;
  segments.forEach((segment, index) => {
    const isLast = index === segments.length - 1;
    const op = isLast && !isLeafContainer ? "->>" : "->";
    expr += typeof segment === "number"
      ? `${op}${segment}`
      : `${op}'${escapeSqlSingleQuotes(segment)}'`;
  });
  return expr;
}

export function formatJsonNodeCopyValue(value: unknown): string {
  if (isRawJsonNumber(value)) return value.raw;
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return stringifyJsonLossless(value);
}

export function nodeMatchesFilter(key: string | number | undefined, value: unknown, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (key !== undefined && String(key).toLowerCase().includes(needle)) return true;
  if (isRawJsonNumber(value)) return value.raw.toLowerCase().includes(needle);
  if (value === null) return "null".includes(needle);
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value).toLowerCase().includes(needle);
  }
  if (typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item, index) => nodeMatchesFilter(index, item, needle));
  }
  return Object.entries(value as Record<string, unknown>).some(([childKey, childValue]) =>
    nodeMatchesFilter(childKey, childValue, needle),
  );
}

export function collectExpandablePaths(
  value: unknown,
  prefix = "$",
  out = new Set<string>(),
  maxPaths = 2000,
): Set<string> {
  if (out.size >= maxPaths || value === null || typeof value !== "object" || isRawJsonNumber(value)) return out;
  out.add(prefix);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length && out.size < maxPaths; index += 1) {
      collectExpandablePaths(value[index], `${prefix}[${index}]`, out, maxPaths);
    }
  } else {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (out.size >= maxPaths) break;
      const next = IDENTIFIER_PATTERN.test(key) ? `${prefix}.${key}` : `${prefix}[${JSON.stringify(key)}]`;
      collectExpandablePaths(child, next, out, maxPaths);
    }
  }
  return out;
}

export function isJsonLikeCell(cell: QueryCell, databaseType: string): boolean {
  if (cell.kind === "json") return true;
  if (/json/i.test(databaseType) && cell.kind === "text") return true;
  if (cell.kind === "text" && !cell.truncated) {
    const trimmed = cell.value.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      return tryParseJsonText(trimmed).ok;
    }
  }
  return false;
}
