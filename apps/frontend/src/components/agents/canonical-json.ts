import { contentDigest } from "../code-view/code-review-checks";

const utf8Encoder = new TextEncoder();

function compareUtf8Keys(a: string, b: string): number {
  const ab = utf8Encoder.encode(a);
  const bb = utf8Encoder.encode(b);
  const len = Math.min(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    if (ab[i] !== bb[i]) return ab[i] - bb[i];
  }
  return ab.length - bb.length;
}

/**
 * Deterministic canonical JSON serializer matching Rust `sync_engine::sanitize::canonical_json_string`.
 * - Object keys are sorted recursively in ascending UTF-8 byte order (including numeric keys like "10" before "2"
 *   and BMP U+E000 before non-BMP U+1F600, avoiding ECMAScript integer-key and UTF-16 surrogate divergence).
 * - `undefined` object properties are omitted; `undefined` array items become `null`.
 * - Compact output (no whitespace).
 */
export function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map(item => (item === undefined ? null : canonicalizeJson(item)));
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter(key => obj[key] !== undefined)
    .sort(compareUtf8Keys);
  const sorted: Record<string, unknown> = {};
  for (const key of keys) {
    sorted[key] = canonicalizeJson(obj[key]);
  }
  return sorted;
}

export function canonicalJsonString(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? "null" : canonicalJsonString(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter(key => obj[key] !== undefined)
    .sort(compareUtf8Keys);
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJsonString(obj[key])}`).join(",")}}`;
}

export function canonicalJsonDigest(value: unknown): Promise<string> {
  return contentDigest(canonicalJsonString(value));
}
