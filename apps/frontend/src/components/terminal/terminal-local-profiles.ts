import type { TerminalTabColor } from "./terminal-types";

export interface SavedLocalTerminalProfile {
  id: string;
  name: string;
  shell?: string;
  cwd?: string;
  startupCommand?: string;
  color: TerminalTabColor;
}

const STORAGE_KEY = "nodalstudio:terminal:local-profiles-v1";

export function loadSavedLocalProfiles(): SavedLocalTerminalProfile[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is SavedLocalTerminalProfile => (
      typeof item === "object"
      && item !== null
      && typeof (item as SavedLocalTerminalProfile).id === "string"
      && typeof (item as SavedLocalTerminalProfile).name === "string"
    ));
  } catch {
    return [];
  }
}

export function saveLocalProfiles(profiles: readonly SavedLocalTerminalProfile[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(profiles));
  } catch {
    // ignore storage quota errors
  }
}
