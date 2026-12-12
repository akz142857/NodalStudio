import { useCallback, useState, useSyncExternalStore } from "react";

function subscribe(resize: () => void) {
  window.addEventListener("resize", resize);
  return () => window.removeEventListener("resize", resize);
}

// Keep the compact override entirely separate from persisted wide-window preferences.
export function useCompactInspector(scalePercent: number, mode: string) {
  const compact = useSyncExternalStore(subscribe, () => {
    const width = document.documentElement.clientWidth;
    return width > 0 && width * 100 <= 930 * scalePercent;
  }, () => false);
  const [opened, setOpened] = useState<string>();
  if (opened && (!compact || opened !== mode)) setOpened(undefined);
  const toggle = useCallback(() => setOpened((value) => value === mode ? undefined : mode), [mode]);
  const reveal = useCallback(() => setOpened(mode), [mode]);
  return { compact, expanded: opened === mode, toggle, reveal };
}
