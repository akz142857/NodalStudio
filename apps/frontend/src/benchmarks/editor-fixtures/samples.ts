// Fixed, engine-agnostic editor samples for the Files editor baseline (M0 of
// docs/CODE_FILES_MONACO_MIGRATION_PLAN.md). Everything here is a plain LF
// string. Nothing depends on CodeMirror or Monaco, so both engines can run the
// same inputs. Keep the output byte-for-byte stable: recorded baseline results
// refer to these exact texts.

/** Upper bound enforced by the desktop save path (`save_code_edit`). */
export const EDIT_SIZE_LIMIT_BYTES = 512 * 1024;

const CONFIG_KEYS = [
  ["NAME", '"nodal-studio"'],
  ["HOST", '"CONFIG_HOST_DEFAULT"'],
  ["PORT", "8080"],
  ["USER", '"admin"'],
  ["PASS", '""'],
  ["MODE", '"CONFIG_MODE_DEV"'],
  ["PATH", '"/var/lib/nodal"'],
  ["LOGS", '"/var/log/nodal"'],
  ["TIME", "30"],
  ["SIZE", "512"],
  ["LANG", '"zh-CN"'],
  ["ZONE", '"Asia/Shanghai"'],
  ["URLS", '["http://CONFIG_HOST:8080", "http://localhost"]'],
  ["KEYS", "null"],
  ["TAGS", '["CONFIG_A", "CONFIG_B"]'],
  ["CERT", '"/etc/ssl/nodal.pem"'],
  ["ROOT", '"CONFIG_ROOT"'],
  ["POOL", "16"],
  ["WAIT", "5"],
  ["HOOK", '"on-CONFIG_LOAD"'],
  ["FLAG", "true"],
  ["ENVS", '"CONFIG_ENV=prod"'],
  ["LAST", '"done"'],
] as const;

function configLines(prefix: string) {
  return CONFIG_KEYS.map(([key, value], index) =>
    `  "${prefix}_${key}": ${value}${index === CONFIG_KEYS.length - 1 ? "" : ","}`);
}

/**
 * Section 1 primary case: 23 consecutive key rows that all start with
 * `CONFIG_` at UTF-16 column 3, wrapped in `{` (line 0) and a lone `}`
 * (line 24). Eight values also contain `CONFIG_`, so a text search for the
 * prefix over-matches while a column selection does not.
 */
export const CONFIG_JSON = ["{", ...configLines("CONFIG"), "}"].join("\n");
/** {@link CONFIG_JSON} after typing `HOST` over the 23 `CONFIG` column selections. */
export const CONFIG_JSON_RENAMED = ["{", ...configLines("HOST"), "}"].join("\n");
export const CONFIG_KEY_ROWS = { first: 1, last: 23, count: 23 } as const;
/** UTF-16 columns of `CONFIG` inside each key row (after two spaces and `"`). */
export const CONFIG_KEY_COLUMNS = { from: 3, to: 9 } as const;
/** Clipboard text expected after copying the 23 column selections. */
export const CONFIG_COLUMN_COPY = Array.from({ length: 23 }, () => "CONFIG").join("\n");

/**
 * Tabs (tab size 4), CJK (2 screen columns each), a combining mark, and a
 * one-character short row. Screen column 4 holds `a`, `b`, `c`, `d` and `e`.
 * Line 4 (`x`) ends before column 4 and must be skipped by a column box.
 */
export const MIXED_LAYOUT = ["    a!", "\tb!", "中文c!", "é   d!", "x", "    e!"].join("\n");
/** {@link MIXED_LAYOUT} after typing `Z` over the screen-column 4..5 box. */
export const MIXED_LAYOUT_TYPED = ["    Z!", "\tZ!", "中文Z!", "é   Z!", "x", "    Z!"].join("\n");
/** UTF-16 [from, to) of the screen-column 4..5 cell on each row; null when skipped. */
export const MIXED_LAYOUT_CELLS: readonly ([number, number] | null)[] = [[4, 5], [1, 2], [2, 3], [5, 6], null, [4, 5]];

export const LARGE_FILE_LINES = 10_000;
/** ~10k lines, ASCII only (bytes equal UTF-16 units), below the 512 KiB save limit. */
export function largeFile(): string {
  const lines: string[] = [];
  for (let n = 0; n < LARGE_FILE_LINES; n++) {
    lines.push(`${"  ".repeat(n % 4)}${String(n).padStart(5, "0")} some code in a moderately long line`);
  }
  return lines.join("\n");
}

export const LONG_LINE_LENGTH = 100_000;
/** One line of exactly 100,000 ASCII characters with no newline (minified-file stand-in). */
export function longLine(): string {
  let text = "";
  for (let n = 0; text.length < LONG_LINE_LENGTH; n++) text += `k${n}=${n % 97};`;
  return text.slice(0, LONG_LINE_LENGTH);
}

export const COLUMN_SAMPLE_LINES = 1000;
/** UTF-16 columns of `KEY` in every row of {@link columnSample}. */
export const COLUMN_SAMPLE_KEY = { from: 2, to: 5 } as const;
function columnRows(prefix: string) {
  return Array.from({ length: COLUMN_SAMPLE_LINES }, (_, n) => {
    const id = String(n).padStart(4, "0");
    return `  ${prefix}_${id} = value_${id},`;
  });
}
/** 1000 aligned rows `  KEY_0000 = value_0000,` for large column selections. */
export function columnSample(): string {
  return columnRows("KEY").join("\n");
}
/** {@link columnSample} after typing `K` over the 1000 `KEY` column selections. */
export function columnSampleTyped(): string {
  return columnRows("K").join("\n");
}

/** UTF-8 byte length, matching the backend size check. */
export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}
