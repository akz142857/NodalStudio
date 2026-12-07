import type { DatabaseType, QueryCell } from "../../platform/types";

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

export function tryParseJsonText(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false };
  const first = trimmed[0];
  if (first !== "{" && first !== "[") return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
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
    const raw = cell.raw ?? JSON.stringify(cell.value);
    let parsedValue: unknown = cell.value;
    let isJson = true;
    if (cell.raw !== undefined) {
      if (cell.truncated) {
        isJson = false;
      } else {
        try {
          parsedValue = JSON.parse(cell.raw);
        } catch {
          // Keep backend-decoded value when raw JSON is valid but unparseable as standalone
          parsedValue = cell.value;
        }
      }
    }
    const formatted = isJson ? JSON.stringify(parsedValue, null, 2) : raw;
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
  const formatted = parsed.ok ? JSON.stringify(parsed.value, null, 2) : raw;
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

function quotePgIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function quoteMysqlIdentifier(name: string): string {
  return `\`${name.replaceAll("`", "``")}\``;
}

function escapeSqlSingleQuotes(value: string): string {
  return value.replaceAll("'", "''");
}

export function formatDialectJsonExpression(
  columnName: string,
  segments: readonly JsonSegment[],
  leafValue: unknown,
  dialect: DatabaseType = "postgreSql",
): string {
  const jsonPath = formatJsonPath(segments);
  if (dialect === "mySql") {
    return `JSON_EXTRACT(${quoteMysqlIdentifier(columnName)}, '${escapeSqlSingleQuotes(jsonPath)}')`;
  }
  if (dialect === "sqlite") {
    return `json_extract(${quotePgIdentifier(columnName)}, '${escapeSqlSingleQuotes(jsonPath)}')`;
  }
  // PostgreSQL -> / ->> syntax
  const col = quotePgIdentifier(columnName);
  if (segments.length === 0) return col;
  const isLeafContainer = leafValue !== null && typeof leafValue === "object";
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
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value, null, 2);
}

export function nodeMatchesFilter(key: string | number | undefined, value: unknown, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (key !== undefined && String(key).toLowerCase().includes(needle)) return true;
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

export function collectExpandablePaths(value: unknown, prefix = "$", out = new Set<string>()): Set<string> {
  if (value === null || typeof value !== "object") return out;
  out.add(prefix);
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectExpandablePaths(item, `${prefix}[${index}]`, out);
    });
  } else {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const next = IDENTIFIER_PATTERN.test(key) ? `${prefix}.${key}` : `${prefix}[${JSON.stringify(key)}]`;
      collectExpandablePaths(child, next, out);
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
