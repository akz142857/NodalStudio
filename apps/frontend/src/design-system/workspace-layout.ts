export const WORKSPACE_LEFT_WIDTH = 322;
export const WORKSPACE_ACTIVITY_WIDTH = 40;
export const WORKSPACE_DETAIL_WIDTH = WORKSPACE_LEFT_WIDTH - WORKSPACE_ACTIVITY_WIDTH;

export function readPanelWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const value = localStorage.getItem(key);
    const width = value === null || !value.trim() ? NaN : Number(value);
    if (Number.isFinite(width)) return Math.round(Math.min(max, Math.max(min, width)));
  } catch { /* Keep layout usable when storage is unavailable. */ }
  return fallback;
}

export function writePanelWidth(key: string, width: number): void {
  try { localStorage.setItem(key, String(Math.round(width))); } catch { /* Keep the in-memory width. */ }
}
