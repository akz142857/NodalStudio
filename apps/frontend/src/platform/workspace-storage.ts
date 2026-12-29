// SQLite is authoritative. A WebView may refuse every deletion, so a marker
// stored alongside the old data cannot reliably invalidate that data.
const CACHE_PREFIX = "nodalstudio.workspace-cache.v1:";
// null means no reset has ever committed. undefined means we cannot verify it.
let generation: string | null | undefined =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window ? undefined : null;
let prefix = "";
const resetListeners = new Set<() => void>();

export function workspaceGeneration() {
  return generation;
}

export function onWorkspaceStorageReset(listener: () => void) {
  resetListeners.add(listener);
}

function generationPrefix(id: string) {
  return `${CACHE_PREFIX}${encodeURIComponent(id)}:`;
}

export function selectWorkspaceGeneration(next: string | null | undefined) {
  generation = next;
  prefix = next ? generationPrefix(next) : "";
  for (const listener of resetListeners) listener();
}

/** Retain unrelated WebView data. An inaccessible old key stays unreachable. */
function purgeStorage(getStorage: () => Storage, isLegacyKey: (key: string) => boolean, retiredPrefix?: string): boolean {
  let cleared = true;
  try {
    const storage = getStorage();
    for (let index = storage.length - 1; index >= 0; index--) {
      const key = storage.key(index);
      if (key === null) continue;
      const retired = key.startsWith(CACHE_PREFIX) ? retiredPrefix && key.startsWith(retiredPrefix) : isLegacyKey(key);
      if (!retired) continue;
      try {
        storage.removeItem(key);
      } catch {
        cleared = false;
      }
    }
  } catch {
    cleared = false;
  }
  return cleared;
}

export function purgeOldWorkspaceCaches(isLegacyKey: (key: string) => boolean, retiredGeneration?: string | null): boolean {
  // Another window may already be using a newer generation. A delayed startup
  // can retire legacy keys only. A reset can also retire its own previous cache.
  const retired = retiredGeneration && retiredGeneration !== generation ? generationPrefix(retiredGeneration) : undefined;
  const local = purgeStorage(() => localStorage, isLegacyKey, retired);
  const session = purgeStorage(() => sessionStorage, (key) => key.startsWith('["nodalstudio:code-review:'), retired);
  return local && session;
}

/** The unprefixed format remains readable only before the first factory reset. */
function scopedStorage(getStorage: () => Storage) {
  return {
    getItem(key: string) {
      return generation === undefined ? null : getStorage().getItem(prefix + key);
    },
    setItem(key: string, value: string) {
      if (generation === undefined) throw new Error("Workspace reset status unavailable.");
      getStorage().setItem(prefix + key, value);
    },
    removeItem(key: string) {
      if (generation !== undefined) getStorage().removeItem(prefix + key);
    },
    keys(): string[] {
      if (generation === undefined) return [];
      const storage = getStorage();
      const keys: string[] = [];
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (key === null || (prefix ? !key.startsWith(prefix) : key.startsWith(CACHE_PREFIX))) continue;
        keys.push(key.slice(prefix.length));
      }
      return keys;
    },
  };
}

export const workspaceStorage = scopedStorage(() => localStorage);
export const workspaceSessionStorage = scopedStorage(() => sessionStorage);
