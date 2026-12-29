import type { EditorState, Text } from "@codemirror/state";
import type { CodeReviewPlatform } from "../../platform/code-review";

export const maxCodeEditBytes = 512 * 1024;

function requiresRecovery(error?: string) {
  return error === "conflict" || error === "displaced";
}

interface EditBuffer {
  initialDoc: Text;
  base: Text;
  version: string;
  state: EditorState;
  saving: boolean;
  dirty: boolean;
  error?: string;
  timer?: ReturnType<typeof setTimeout>;
}

// CodeMirror owns the document. Notify the workspace only on status transitions.
export class CodeEditStore {
  private buffers = new Map<string, EditBuffer>();
  private listeners = new Set<() => void>();
  private composing?: string;
  private autoSave?: (path: string) => void;
  snapshot = () => this.buffers;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish() {
    this.buffers = new Map(this.buffers);
    for (const listener of this.listeners) listener();
  }
  get pending() {
    return Array.from(this.buffers.values()).some((file) => file.dirty || file.saving);
  }
  protects(path: string) {
    for (const [key, file] of this.buffers) {
      if ((file.dirty || file.saving) && (key === path || key.startsWith(`${path}/`))) return true;
    }
    return false;
  }
  setAutoSave(save?: (path: string) => void) {
    this.autoSave = save;
    for (const [path, file] of this.buffers) this.schedule(path, file);
  }
  setComposing(path: string, active: boolean) {
    if (!active && this.composing !== path) return;
    this.composing = active ? path : undefined;
    const file = this.buffers.get(path);
    if (file) this.schedule(path, file);
  }
  private schedule(path: string, file: EditBuffer) {
    clearTimeout(file.timer);
    if (!this.autoSave || this.composing === path || !file.dirty || file.saving || file.error) return;
    file.timer = setTimeout(() => this.autoSave?.(path), 1000);
  }
  close(paths: readonly string[]) {
    let changed = false;
    for (const path of paths) {
      const file = this.buffers.get(path);
      if (!file || file.saving) continue;
      clearTimeout(file.timer);
      this.buffers.delete(path);
      changed = true;
    }
    if (changed) this.publish();
  }
  releaseClean() {
    this.close(Array.from(this.buffers).filter(([, file]) => !file.dirty).map(([path]) => path));
  }
  async checkDisk(path: string, read: () => ReturnType<CodeReviewPlatform["file"]>) {
    const file = this.buffers.get(path);
    if (!file || file.saving || requiresRecovery(file.error)) return;
    const version = file.version;
    const current = await read().catch(() => undefined);
    // A cancelled or failed IPC read is not evidence of a new disk version.
    // The backend still checks the original version on every write.
    if (!current || file !== this.buffers.get(path) || file.saving || requiresRecovery(file.error)
      || file.version !== version || current.editVersion === version) return;
    if (!file.dirty) return this.close([path]);
    clearTimeout(file.timer);
    file.error = "conflict";
    this.publish();
  }
  change(path: string, version: string, base: Text, state: EditorState) {
    const existing = this.buffers.get(path);
    const file: EditBuffer = existing ?? { initialDoc: base, base, version, state, saving: false, dirty: false };
    if (!existing) this.buffers.set(path, file);
    file.state = state;
    const dirty = !file.base.eq(state.doc);
    const retry = file.error !== undefined && !requiresRecovery(file.error);
    const notify = !existing || dirty !== file.dirty || retry;
    file.dirty = dirty;
    if (retry) file.error = undefined;
    this.schedule(path, file);
    if (notify) this.publish();
  }
  // Drop view plug-ins and their React closures while keeping selection and undo.
  detach(path: string, state: EditorState) {
    const file = this.buffers.get(path);
    if (file && file.state.doc === state.doc) file.state = state;
  }
  async save(api: Pick<CodeReviewPlatform, "saveEdit">, projectId: string, path: string) {
    const file = this.buffers.get(path);
    if (!file?.dirty || file.saving || file.error === "displaced" || !api.saveEdit) return false;
    const snapshot = file.state.doc;
    clearTimeout(file.timer);
    file.saving = true;
    file.error = undefined;
    this.publish();
    try {
      if (snapshot.length > maxCodeEditBytes) throw new Error("large");
      const text = snapshot.toString();
      if (new TextEncoder().encode(text).length > maxCodeEditBytes) throw new Error("large");
      file.version = await api.saveEdit(projectId, path, text, file.version);
      file.base = snapshot;
      file.dirty = !snapshot.eq(file.state.doc);
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // Retry only after an edit, including one made while a write was pending.
      file.error = file.state.doc === snapshot || requiresRecovery(reason) ? reason : undefined;
      return false;
    } finally {
      file.saving = false;
      this.schedule(path, file);
      this.publish();
    }
  }
}

const projects = new WeakMap<CodeReviewPlatform, Map<string, CodeEditStore>>();

export function projectEdits(api: CodeReviewPlatform, key: string) {
  let stores = projects.get(api);
  if (!stores) {
    stores = new Map();
    projects.set(api, stores);
  }
  let store = stores.get(key);
  if (!store) {
    store = new CodeEditStore();
    stores.set(key, store);
  }
  return store;
}

export function hasPendingCodeEdits(api?: CodeReviewPlatform) {
  if (!api) return false;
  for (const store of projects.get(api)?.values() ?? []) {
    if (store.pending) return true;
  }
  return false;
}
