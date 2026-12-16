type NameToken = { kind: "number"; stripped: string } | { kind: "char"; value: number };

function tokenizeFileName(input: string): NameToken[] {
  const tokens: NameToken[] = [];
  let index = 0;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (code >= 48 && code <= 57) {
      let end = index + 1;
      while (end < input.length) {
        const next = input.charCodeAt(end);
        if (next < 48 || next > 57) break;
        end += 1;
      }
      let strippedStart = index;
      while (strippedStart < end && input.charCodeAt(strippedStart) === 48) {
        strippedStart += 1;
      }
      tokens.push({ kind: "number", stripped: input.slice(strippedStart, end) });
      index = end;
      continue;
    }
    const point = input.codePointAt(index)!;
    const width = point > 0xffff ? 2 : 1;
    const lowered = input.slice(index, index + width).toLowerCase();
    for (const ch of lowered) {
      tokens.push({ kind: "char", value: ch.codePointAt(0)! });
    }
    index += width;
  }
  return tokens;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * VS Code-style natural, case-insensitive filename comparison with deterministic tie-breaking.
 * Matches the backend `code_view::files::compare_file_names` ordering identically.
 */
export function compareFileNames(left: string, right: string): number {
  if (left === right) return 0;
  const a = tokenizeFileName(left);
  const b = tokenizeFileName(right);
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const ta = a[i];
    const tb = b[i];
    if (ta.kind === "number" && tb.kind === "number") {
      const lenDiff = ta.stripped.length - tb.stripped.length;
      if (lenDiff !== 0) return lenDiff;
      const cmp = compareCodeUnits(ta.stripped, tb.stripped);
      if (cmp !== 0) return cmp;
    } else if (ta.kind === "char" && tb.kind === "char") {
      if (ta.value !== tb.value) return ta.value - tb.value;
    } else if (ta.kind === "number" && tb.kind === "char") {
      return tb.value < 48 ? 1 : -1;
    } else if (ta.kind === "char" && tb.kind === "number") {
      return ta.value < 48 ? -1 : 1;
    }
  }
  if (a.length !== b.length) return a.length - b.length;
  return compareCodeUnits(left, right);
}

/**
 * VS Code-style relative path comparison: folders before files at each directory level,
 * with natural case-insensitive comparison on each path segment.
 */
export function compareRelativePaths(left: string, right: string): number {
  if (left === right) return 0;
  const a = left.split("/");
  const b = right.split("/");
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const aIsDir = i + 1 < a.length;
    const bIsDir = i + 1 < b.length;
    if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;
    const cmp = compareFileNames(a[i], b[i]);
    if (cmp !== 0) return cmp;
  }
  if (a.length !== b.length) return a.length - b.length;
  return compareCodeUnits(left, right);
}
