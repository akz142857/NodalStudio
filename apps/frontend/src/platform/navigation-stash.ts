import { workspaceStorage, onWorkspaceStorageReset } from "./workspace-storage";
import {
  NAVIGATION_STASH_CHANGED,
  NAVIGATION_STASH_KEY,
  syncWorkspaceRecordInBackground,
} from "./workspace-records";

export { NAVIGATION_STASH_CHANGED, NAVIGATION_STASH_KEY };

let fallbackValue: string | null = null;
onWorkspaceStorageReset(() => { fallbackValue = null; });

function readPreference(raw: string | null): { items: unknown[]; savedAt: number } {
  try {
    const parsed: unknown = JSON.parse(raw ?? "null");
    if (parsed && typeof parsed === "object" && "items" in parsed && Array.isArray(parsed.items)) {
      const savedAt = "savedAt" in parsed && typeof parsed.savedAt === "number" && Number.isSafeInteger(parsed.savedAt)
        ? parsed.savedAt
        : 0;
      return { items: parsed.items, savedAt };
    }
  } catch {
    // Malformed local preferences safely fall back to empty stash.
  }
  return { items: [], savedAt: 0 };
}

export function subscribeNavigationStash(onChange: () => void) {
  window.addEventListener(NAVIGATION_STASH_CHANGED, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(NAVIGATION_STASH_CHANGED, onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function readNavigationStash(): string | null {
  try {
    return workspaceStorage.getItem(NAVIGATION_STASH_KEY);
  } catch {
    return fallbackValue;
  }
}

/**
 * Normalize stashed mode IDs against currently available modes while guaranteeing
 * that at least one available mode always remains visible in the main bar.
 */
export function normalizeNavigationStash<T extends string>(raw: string | null, available: readonly T[]): T[] {
  if (available.length <= 1) return [];
  const availableSet = new Set<string>(available);
  const saved = readPreference(raw).items.filter(
    (item): item is T => typeof item === "string" && availableSet.has(item),
  );
  const unique = [...new Set(saved)];
  if (unique.length >= available.length) {
    // Keep the first available mode pinned so the main bar can never become empty.
    return unique.filter((item) => item !== available[0]);
  }
  return unique;
}

function saveNavigationStash(items: readonly string[], previous: string | null) {
  const value = JSON.stringify({
    items,
    savedAt: Math.max(Date.now(), readPreference(previous).savedAt + 1),
  });
  try {
    workspaceStorage.setItem(NAVIGATION_STASH_KEY, value);
  } catch {
    fallbackValue = value;
  }
  syncWorkspaceRecordInBackground({
    entityType: "user_preference",
    scopeKey: "global",
    recordKey: NAVIGATION_STASH_KEY,
    payloadJson: JSON.stringify({ value }),
  });
  window.dispatchEvent(new Event(NAVIGATION_STASH_CHANGED));
  return value;
}

export function stashNavigationMode<T extends string>(
  mode: T,
  available: readonly T[],
): { changed: boolean; previous: string | null; applied: string | null } {
  const previous = readNavigationStash();
  const current = normalizeNavigationStash(previous, available);
  if (!available.includes(mode) || current.includes(mode)) {
    return { changed: false, previous, applied: previous };
  }
  if (available.length - current.length <= 1) {
    return { changed: false, previous, applied: previous };
  }
  const applied = saveNavigationStash([...current, mode], previous);
  return { changed: true, previous, applied };
}

export function restoreNavigationMode<T extends string>(
  mode: T,
  available: readonly T[],
): { changed: boolean; previous: string | null; applied: string | null } {
  const previous = readNavigationStash();
  const current = normalizeNavigationStash(previous, available);
  if (!current.includes(mode)) {
    return { changed: false, previous, applied: previous };
  }
  const applied = saveNavigationStash(current.filter((item) => item !== mode), previous);
  return { changed: true, previous, applied };
}

export function restoreAllNavigationModes<T extends string>(
  available: readonly T[],
): { changed: boolean; previous: string | null; applied: string | null } {
  const previous = readNavigationStash();
  const current = normalizeNavigationStash(previous, available);
  if (current.length === 0) {
    return { changed: false, previous, applied: previous };
  }
  const applied = saveNavigationStash([], previous);
  return { changed: true, previous, applied };
}

export function undoNavigationStash(previous: string | null, applied: string | null): boolean {
  const current = readNavigationStash();
  if (current !== applied) return false;
  const restoredItems = readPreference(previous).items.filter((item): item is string => typeof item === "string");
  saveNavigationStash(restoredItems, current);
  return true;
}
