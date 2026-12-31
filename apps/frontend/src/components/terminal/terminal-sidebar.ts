import { useCallback, useState } from "react";

const KEY = "nodalstudio:terminal:hosts-expanded";
export type SidebarMode = "empty" | "compact" | "normal";

function readPreference() {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === "true" || saved === "false") return saved === "true";
  } catch { /* session-only preference */ }
  return undefined;
}

// The app's navigation toggle and the terminal's rail must agree. A temporary
// collapse (or reopening in a small window) never overwrites the desktop choice.
export function useTerminalSidebar() {
  const [preference, setPreference] = useState(readPreference);
  const [mode, setMode] = useState<SidebarMode>("normal");
  const [peek, setPeek] = useState(false);
  const expanded = mode === "compact" ? peek : preference ?? mode !== "empty";
  const changeMode = useCallback((next: SidebarMode) => {
    setMode(next);
    setPeek(false);
  }, []);
  const toggle = useCallback((open: boolean | ((prev: boolean) => boolean)) => {
    const next = typeof open === "function" ? open(expanded) : open;
    if (mode === "compact") {
      setPeek(next);
      return;
    }
    setPreference(next);
    try { localStorage.setItem(KEY, String(next)); } catch { /* session only */ }
  }, [expanded, mode]);
  return [expanded, toggle, changeMode] as const;
}
