import { workspaceStorage, onWorkspaceStorageReset } from "./workspace-storage";
import { NAVIGATION_ORDER_CHANGED, NAVIGATION_ORDER_KEYS, upsertNavigationOrder, type NavigationOrderGroup } from "./workspace-records";

const defaults: Record<NavigationOrderGroup, readonly string[]> = {
  modes: ["code", "agents", "terminal", "explore", "database", "docs"],
  code: ["projects", "files", "search", "changes", "tasks", "comments", "extensions"],
  agents: ["projects", "sessions"],
};

const fallback = new Map<NavigationOrderGroup, string>();
onWorkspaceStorageReset(() => fallback.clear());

export function subscribeNavigationOrder(onChange: () => void) {
  window.addEventListener(NAVIGATION_ORDER_CHANGED, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(NAVIGATION_ORDER_CHANGED, onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function readNavigationOrder(group: NavigationOrderGroup) {
  try { return workspaceStorage.getItem(NAVIGATION_ORDER_KEYS[group]); } catch { return fallback.get(group) ?? null; }
}

function readPreference(raw: string | null): { items: unknown[]; savedAt: number } {
  try {
    const preference: unknown = JSON.parse(raw ?? "null");
    if (preference && typeof preference === "object" && "items" in preference && Array.isArray(preference.items)) {
      const savedAt = "savedAt" in preference && typeof preference.savedAt === "number" && Number.isSafeInteger(preference.savedAt)
        ? preference.savedAt : 0;
      return { items: preference.items, savedAt };
    }
  } catch { /* Malformed local or imported preferences use the default. */ }
  return { items: [], savedAt: 0 };
}

export function normalizeNavigationOrder(group: NavigationOrderGroup, raw: string | null) {
  const allowed = defaults[group];
  const saved = readPreference(raw).items.filter((item): item is string => typeof item === "string" && allowed.includes(item));
  return [...new Set([...saved, ...allowed])];
}

/** Reorder visible slots only, so a temporarily unavailable tool keeps its place. */
export function moveNavigationItem(group: NavigationOrderGroup, visible: readonly string[], source: string, target: string, after: boolean): boolean {
  const raw = readNavigationOrder(group);
  const order = normalizeNavigationOrder(group, raw);
  const available = new Set(visible);
  if (source === target || !available.has(source) || !available.has(target)) return false;
  const moved = order.filter((item) => available.has(item) && item !== source);
  const index = moved.indexOf(target);
  if (index < 0 || !order.includes(source)) return false;
  moved.splice(index + Number(after), 0, source);
  let visibleIndex = 0;
  const next = order.map((item) => available.has(item) ? moved[visibleIndex++] : item);
  if (next.every((item, position) => item === order[position])) return false;
  saveNavigationOrder(group, next, raw);
  return true;
}

export function undoNavigationOrder(group: NavigationOrderGroup, previous: string | null, applied: string | null) {
  const current = readNavigationOrder(group);
  if (current !== applied) return false;
  saveNavigationOrder(group, normalizeNavigationOrder(group, previous), current);
  return true;
}

function saveNavigationOrder(group: NavigationOrderGroup, items: readonly string[], previous: string | null) {
  const value = JSON.stringify({ items, savedAt: Math.max(Date.now(), readPreference(previous).savedAt + 1) });
  try { workspaceStorage.setItem(NAVIGATION_ORDER_KEYS[group], value); } catch { fallback.set(group, value); }
  upsertNavigationOrder(group, value);
  window.dispatchEvent(new Event(NAVIGATION_ORDER_CHANGED));
}
