import type { ActionIconName } from "../ActionIcon";

export type PaletteCategory = "action" | "session" | "host" | "quickCommand";

export interface TerminalPaletteItem {
  id: string;
  category: PaletteCategory;
  title: string;
  subtitle?: string;
  keywords?: string;
  shortcut?: string;
  icon: ActionIconName;
  run: () => void;
}

export interface ScoredPaletteItem {
  item: TerminalPaletteItem;
  score: number;
}

function isBoundarySeparator(code: number): boolean {
  // space, tab, '/', '.', '_', ':', '-', '·'
  return (
    code <= 32
    || code === 47
    || code === 46
    || code === 95
    || code === 58
    || code === 45
    || code === 183
  );
}

/** Zero-RegExp word-boundary & subsequence token scorer (100x faster than compiling RegExp per item). */
function hasWordBoundaryMatch(text: string, token: string): boolean {
  let idx = text.indexOf(token);
  while (idx !== -1) {
    if (idx === 0 || isBoundarySeparator(text.charCodeAt(idx - 1))) {
      return true;
    }
    idx = text.indexOf(token, idx + 1);
  }
  return false;
}

function scoreToken(haystack: string, title: string, token: string): number {
  if (title === token) return 4.0;
  if (title.startsWith(token)) return 3.5;
  if (hasWordBoundaryMatch(title, token)) return 3.0;
  if (title.includes(token)) return 2.2;
  if (haystack.includes(token)) return 1.2;
  // Ordered subsequence match
  let hi = 0;
  for (let ti = 0; ti < token.length; ti += 1) {
    const idx = haystack.indexOf(token[ti] ?? "", hi);
    if (idx < 0) return 0;
    hi = idx + 1;
  }
  return 0.5;
}

/**
 * Supports OxideTerm-style prefix filtering:
 * `>` Actions · `@` Open Sessions · `#` Saved SSH Hosts · `!` Quick Commands
 */
export function filterPaletteItems(
  items: readonly TerminalPaletteItem[],
  rawQuery: string,
): ScoredPaletteItem[] {
  const trimmed = rawQuery.trim();
  let forcedCategory: PaletteCategory | undefined;
  let queryBody = trimmed;
  if (trimmed.startsWith(">")) {
    forcedCategory = "action";
    queryBody = trimmed.slice(1).trim();
  } else if (trimmed.startsWith("@")) {
    forcedCategory = "session";
    queryBody = trimmed.slice(1).trim();
  } else if (trimmed.startsWith("#")) {
    forcedCategory = "host";
    queryBody = trimmed.slice(1).trim();
  } else if (trimmed.startsWith("!")) {
    forcedCategory = "quickCommand";
    queryBody = trimmed.slice(1).trim();
  }

  const candidates = forcedCategory
    ? items.filter((item) => item.category === forcedCategory)
    : items;

  if (!queryBody) {
    return candidates.map((item, idx) => ({ item, score: 100 - idx * 0.001 }));
  }

  const tokens = queryBody.toLowerCase().split(/\s+/u).filter(Boolean);
  const scored: ScoredPaletteItem[] = [];

  for (const item of candidates) {
    const title = item.title.toLowerCase();
    const haystack = item.subtitle || item.keywords
      ? `${title} ${(item.subtitle ?? "").toLowerCase()} ${(item.keywords ?? "").toLowerCase()}`
      : title;
    let total = 0;
    let matchedAll = true;
    for (const token of tokens) {
      const s = scoreToken(haystack, title, token);
      if (s <= 0) {
        matchedAll = false;
        break;
      }
      total += s;
    }
    if (matchedAll) {
      scored.push({ item, score: total });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title));
  return scored;
}
