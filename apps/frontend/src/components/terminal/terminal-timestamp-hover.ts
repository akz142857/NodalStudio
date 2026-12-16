export interface UnixTimestampMatch {
  raw: string;
  start: number;
  end: number;
  epochMs: number;
  unit: "seconds" | "milliseconds";
  formattedLocal: string;
  isoUtc: string;
}

// 2001-09-09T01:46:40Z .. 2100-01-01T00:00:00Z
const MIN_UNIX_SECONDS = 1_000_000_000;
const MAX_UNIX_SECONDS = 4_102_444_800;
const MIN_UNIX_MS = MIN_UNIX_SECONDS * 1000;
const MAX_UNIX_MS = MAX_UNIX_SECONDS * 1000;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function pad3(n: number): string {
  return n < 10 ? `00${n}` : n < 100 ? `0${n}` : String(n);
}

function formatUtcOffset(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

export function formatLocalUnixTimestamp(epochMs: number, includeMs: boolean): string {
  const date = new Date(epochMs);
  const y = date.getFullYear();
  const m = pad2(date.getMonth() + 1);
  const d = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const mm = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  const msPart = includeMs ? `.${pad3(date.getMilliseconds())}` : "";
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}${msPart} ${formatUtcOffset(date)}`;
}

function isAsciiDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isTokenWordCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) // 0-9
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || code === 95 // _
  );
}

/**
 * Zero-RegExp O(1) lookup for a standalone 10-digit (Unix seconds) or 13-digit (Unix ms)
 * timestamp spanning the given 0-based column inside a terminal line.
 */
export function findUnixTimestampAtColumn(
  lineText: string,
  column: number,
): UnixTimestampMatch | undefined {
  const len = lineText.length;
  if (len < 10 || column < 0 || column >= len) return undefined;
  if (!isAsciiDigitCode(lineText.charCodeAt(column))) return undefined;

  let start = column;
  while (start > 0 && isAsciiDigitCode(lineText.charCodeAt(start - 1))) start -= 1;
  let end = column + 1;
  while (end < len && isAsciiDigitCode(lineText.charCodeAt(end))) end += 1;

  const length = end - start;
  if (length !== 10 && length !== 13) return undefined;

  // Reject tokens embedded inside identifiers, hex literals, or IPv4-like dotted decimals.
  if (start > 0 && isTokenWordCode(lineText.charCodeAt(start - 1))) return undefined;
  if (end < len && isTokenWordCode(lineText.charCodeAt(end))) return undefined;
  if (start >= 2 && lineText.charCodeAt(start - 1) === 46 && isAsciiDigitCode(lineText.charCodeAt(start - 2))) {
    return undefined;
  }

  const raw = lineText.slice(start, end);
  const numeric = Number(raw);
  if (!Number.isSafeInteger(numeric)) return undefined;

  if (length === 10) {
    if (numeric < MIN_UNIX_SECONDS || numeric > MAX_UNIX_SECONDS) return undefined;
    const epochMs = numeric * 1000;
    return {
      raw,
      start,
      end,
      epochMs,
      unit: "seconds",
      formattedLocal: formatLocalUnixTimestamp(epochMs, false),
      isoUtc: new Date(epochMs).toISOString(),
    };
  }

  if (numeric < MIN_UNIX_MS || numeric > MAX_UNIX_MS) return undefined;
  return {
    raw,
    start,
    end,
    epochMs: numeric,
    unit: "milliseconds",
    formattedLocal: formatLocalUnixTimestamp(numeric, true),
    isoUtc: new Date(numeric).toISOString(),
  };
}
