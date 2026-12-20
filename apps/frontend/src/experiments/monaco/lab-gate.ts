// M1 Monaco prototype gate. This module must never import monaco-editor (or
// anything that does) statically: it runs on the normal startup path and only
// decides whether the isolated lab chunk is loaded at all.

export const MONACO_LAB_QUERY_PARAM = "monaco-lab";

/** True only for an explicit `?monaco-lab=1` query or a `VITE_MONACO_LAB=1` build. */
export function isMonacoLabRequested(search: string, envFlag: string | undefined): boolean {
  if (envFlag === "1") return true;
  try {
    return new URLSearchParams(search).get(MONACO_LAB_QUERY_PARAM) === "1";
  } catch {
    return false;
  }
}

export type MonacoLabModule = { mountMonacoLab: (root: HTMLElement) => () => void };

const loadLabModule = (): Promise<MonacoLabModule> => import("./mount");

/**
 * Mounts the lab when requested and returns its teardown; resolves to `null`
 * without touching the loader (and so without fetching any Monaco chunk) otherwise.
 */
export async function startMonacoLabIfRequested(
  root: HTMLElement,
  search: string,
  envFlag: string | undefined,
  load: () => Promise<MonacoLabModule> = loadLabModule,
): Promise<(() => void) | null> {
  if (!isMonacoLabRequested(search, envFlag)) return null;
  const lab = await load();
  return lab.mountMonacoLab(root);
}
