import { onWorkspaceStorageReset, workspaceGeneration, workspaceStorage } from "../../platform/workspace-storage";

// Deliberately separate from code-review notes and workspace record migration.
// The scope identifies a physical worktree, not a shared repository or session.
const prefix = "nodalstudio.code-recovery.v1:";
// randomUUID requires a secure context. getRandomValues is also available
// when the local development UI is served over HTTP.
export const newRecoveryId = () => crypto.randomUUID?.()
  ?? Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, "0")).join("");
export const scratchScope = "scratch";
export const recoveryScope = (key: string) => "tree:" + key;
const root = (scope: string) => prefix + encodeURIComponent(scope) + ":";
const queued = new Map<string, { timer: ReturnType<typeof setTimeout>; write: () => void }>();
const errors = new Set<string>();
const listeners = new Set<() => void>();

export function subscribeRecovery(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
export function recoveryFailed() { return errors.size > 0; }
function status(key: string, failed: boolean) {
  const previous = recoveryFailed();
  if (failed) errors.add(key);
  else errors.delete(key);
  if (previous !== recoveryFailed()) for (const listener of listeners) listener();
}

export type CodeRecoveryRecord = {
  text: string;
  source?: { path: string; version: string };
};

export type Draft = { number: number; text: string; file?: never; recoveryId: string; recovered?: boolean; source?: CodeRecoveryRecord["source"] }
  | { file: { path: string; text: string }; text?: never; number?: never; recoveryId?: never };

export function pendingDraft(draft?: Draft) {
  return Boolean(draft && !draft.file && (draft.text || draft.source));
}

export function readRecovery(scope: string) {
  const drafts = new Map<string, Draft>();
  const namespace = root(scope);
  let failed = false;
  try {
    if (workspaceGeneration() === undefined) throw new Error("unavailable");
    for (const key of workspaceStorage.keys()) {
      if (!key.startsWith(namespace)) continue;
      try {
        const item = JSON.parse(workspaceStorage.getItem(key) ?? "null") as CodeRecoveryRecord | null;
        if (!item || typeof item.text !== "string" || (item.source !== undefined
          && (!item.source || typeof item.source.path !== "string" || typeof item.source.version !== "string"))) {
          failed = true;
          continue;
        }
        const number = drafts.size + 1;
        drafts.set("\0draft:" + number, { number, text: item.text, recoveryId: key.slice(namespace.length), recovered: true, source: item.source });
      } catch { failed = true; }
    }
  } catch { failed = true; }
  return { drafts, failed };
}

// Bound synchronous serialization on the typing path. The first edit is
// durable immediately, then checkpoint at most once per interval. Flush the
// latest immutable document on hide, close and save.
export class CodeRecoveryCopy {
  readonly id: string;
  private readonly key: string;
  private readonly generation = workspaceGeneration();
  private started = false;
  constructor(scope: string, id: string = newRecoveryId()) {
    this.id = id;
    this.key = root(scope) + id;
  }
  private cancel() {
    clearTimeout(queued.get(this.key)?.timer);
    queued.delete(this.key);
  }
  schedule(load: () => CodeRecoveryRecord, immediate = false) {
    if (this.generation !== workspaceGeneration()) return;
    const write = () => {
      if (this.generation !== workspaceGeneration()) return;
      this.cancel();
      try {
        workspaceStorage.setItem(this.key, JSON.stringify(load()));
        status(this.key, false);
      } catch { status(this.key, true); }
    };
    if (!this.started || immediate) {
      this.started = true;
      write();
      return;
    }
    const next = queued.get(this.key);
    if (next) next.write = write;
    else queued.set(this.key, { timer: setTimeout(() => queued.get(this.key)?.write(), 200), write });
  }
  clear() {
    if (this.generation !== workspaceGeneration()) return;
    this.cancel();
    this.started = false;
    try {
      workspaceStorage.removeItem(this.key);
      status(this.key, false);
    } catch { status(this.key, true); }
  }
}

export function flushCodeRecovery() {
  for (const item of queued.values()) item.write();
}
onWorkspaceStorageReset(() => {
  for (const item of queued.values()) clearTimeout(item.timer);
  queued.clear();
  errors.clear();
  for (const notify of listeners) notify();
});
