import { docs, type Root, type Draft, type DocumentText, type Folder } from "../../platform/docs";

export const leaf = (path: string) => path.split("/").at(-1) ?? path;
export const parent = (path: string) => path.substring(0, path.lastIndexOf("/"));
export const isText = (path: string) => /\.(md|markdown|txt)$/i.test(path);
export const isMedia = (path: string) => /\.(png|jpe?g|gif|webp|bmp|ico|avif|pdf)$/i.test(path);
export const under = (path: string, entry: string) => path === entry || path.startsWith(entry + "/");
export interface Tab extends Draft {
  dirty: boolean;
  preview: boolean;
  conflict?: DocumentText;
  error?: string;
  saving?: boolean;
  jump?: { line: number };
  scroll?: number;
  previewScroll?: number;
  cursor?: number;
  revision: number;
}
type Listener = () => void;
export class Session {
  async closeRoot() {
    if (!this.root || !(await this.flush()) || this.pending) throw new Error("pending");
    this.busy = true;
    this.emit();
    try {
      await docs.close(this.root);
      this.tabs = [];
      this.active = undefined;
      this.root = undefined;
      localStorage.removeItem("nodalstudio:docs-last");
    } finally {
      this.busy = false;
      this.emit();
    }
  }
  clearError() {
    this.error = "";
    this.emit();
  }
  togglePreview(tab: Tab) {
    tab.jump = undefined;
    tab.preview = !tab.preview;
    this.persist();
    this.emit();
  }
  reload() {
    this.refresh++;
    this.emit();
  }
  private listeners = new Set<Listener>();
  private sequence = 0;
  private writes = new Map<Tab, Promise<void>>();
  private timers = new Map<Tab, number>();
  private backups = new Map<Tab, Promise<void>>();
  private activation = 0;
  private opening = new Map<string, Promise<Tab | undefined>>();
  private pollBusy = false;
  private watchRevision = -1;
  get searchRevision() {
    return Math.max(0, this.watchRevision);
  }
  root?: Root;
  folders: Folder[] = [];
  tabs: Tab[] = [];
  active?: Tab;
  busy = false;
  error = "";
  refresh = 0;
  initialized = false;
  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.sequence;
  emit = () => {
    this.sequence++;
    this.listeners.forEach((fn) => fn());
  };
  fail = (err: unknown) => {
    if (String(err) !== "cancel") {
      this.error = err instanceof Error ? err.message : String(err);
      this.emit();
    }
  };
  get pending() {
    return this.busy || this.tabs.some((tab) => tab.dirty || tab.saving);
  }
  get key() {
    return "nodalstudio:docs:" + this.root?.key;
  }
  persist() {
    if (!this.root) return;
    try {
      localStorage.setItem(
        this.key,
        JSON.stringify({
          active: this.active?.path,
          tabs: this.tabs.map(({ path, scroll, cursor, preview }) => ({ path, scroll, cursor, preview })),
        }),
      );
    } catch {
      /* Session hints are optional. */
    }
  }
  async init() {
    if (this.initialized) return;
    this.initialized = true;
    this.folders = await docs.folders();
    this.emit();
    const last = localStorage.getItem("nodalstudio:docs-last");
    if (this.folders.some((f) => f.key === last) && last) await this.switchRoot(last);
  }
  async switchRoot(key?: string, create = false) {
    if (this.busy || !(await this.flush())) throw new Error("pending");
    if (this.busy || this.pending) throw new Error("pending");
    this.busy = true;
    this.emit();
    try {
      const next = await docs.open(key, create);
      if (!next) return;
      this.persist();
      this.root = next;
      try {
        localStorage.setItem("nodalstudio:docs-last", next.key);
      } catch {
        /* optional */
      }
      this.tabs = [];
      this.active = undefined;
      this.watchRevision = -1;
      this.error = "";
      this.refresh++;
      this.folders = [next, ...this.folders.filter((f) => f.key !== next.key && f.path !== next.path)];
      let layout: { tabs: Pick<Tab, "path" | "scroll" | "cursor" | "preview">[]; active?: string } = { tabs: [] };
      try {
        const value = JSON.parse(localStorage.getItem(this.key) ?? "null") as typeof layout | null;
        if (Array.isArray(value?.tabs)) layout = value;
      } catch {
        /* Ignore broken view state. */
      }
      // Make search available immediately. Restoring each tab via open()
      // would repeatedly mount editors and steal focus from the search box.
      const restoring = ++this.activation;
      this.emit();
      const drafts = await docs.drafts(next);
      for (const hint of layout.tabs) {
        const tab = await this.loadTab(next, hint.path).catch(() => undefined);
        if (tab && tab !== this.active) {
          tab.scroll = hint.scroll;
          tab.cursor = hint.cursor;
          tab.preview = !!hint.preview;
        }
      }
      if (restoring === this.activation) {
        this.active = this.tabs.find((tab) => tab.path === layout.active) ?? this.tabs.at(-1);
      }
      for (const draft of drafts) {
        const disk = await this.loadTab(next, draft.path).catch(() => undefined);
        if (disk?.text === draft.text) {
          await docs.backup(next, draft.path, null, "");
          continue;
        }
        const tab = disk ?? this.add(draft.path, { text: "", version: "" });
        tab.conflict = disk ? { text: disk.text, version: disk.version } : undefined;
        tab.text = draft.text;
        tab.dirty = true;
        tab.error = disk ? "recover" : "missing";
        tab.revision++;
        tab.preview = false;
        this.active = tab;
      }
      return next;
    } finally {
      this.busy = false;
      this.emit();
    }
  }
  private add(path: string, data: DocumentText) {
    const tab: Tab = { ...data, path, dirty: false, preview: false, revision: 0 };
    this.tabs.push(tab);
    return tab;
  }
  private async loadTab(root: Root, path: string) {
    if (!isText(path) && !isMedia(path)) throw new Error("invalid");
    let tab = this.tabs.find((t) => t.path === path);
    if (!tab) {
      const key = root.id + ":" + path;
      let promise = this.opening.get(key);
      if (!promise) {
        promise = (async () => {
          const file = isText(path) ? await docs.read(root, path) : { text: "", version: "media" };
          if (this.root !== root) return;
          return this.add(path, file);
        })().finally(() => this.opening.delete(key));
        this.opening.set(key, promise);
      }
      tab = await promise;
    }
    return tab;
  }
  async open(path: string, line?: number) {
    const root = this.root;
    if (!root) return;
    const intent = ++this.activation;
    const tab = await this.loadTab(root, path);
    if (intent !== this.activation) {
      this.emit();
      return;
    }
    if (tab && this.root === root) {
      this.active = tab;
      tab.jump = line ? { line } : undefined;
      if (line) {
        tab.preview = false;
      }
      this.emit();
      if (!this.busy) this.persist();
    }
    return tab;
  }
  edit(tab: Tab, text: string) {
    if (this.busy || !this.tabs.includes(tab) || tab.text === text) return;
    tab.text = text;
    tab.dirty = true;
    tab.revision++;
    if (!tab.error) this.schedule(tab);
    void this.backup(tab, text);
    this.emit();
  }
  private backup(tab: Tab, text: string | null) {
    const root = this.root!;
    const next = (this.backups.get(tab) ?? Promise.resolve())
      .then(async () => {
        if (text !== null && text !== tab.text) return;
        await docs.backup(root, tab.path, text, tab.version);
      })
      .catch(() => {
        this.error = "backup";
        this.emit();
      })
      .finally(() => {
        if (this.backups.get(tab) === next) this.backups.delete(tab);
      });
    this.backups.set(tab, next);
    return next;
  }
  private schedule(tab: Tab) {
    window.clearTimeout(this.timers.get(tab));
    this.timers.set(
      tab,
      window.setTimeout(() => {
        void this.save(tab);
      }, 650),
    );
  }
  async save(tab: Tab) {
    window.clearTimeout(this.timers.get(tab));
    this.timers.delete(tab);
    const previous = this.writes.get(tab);
    if (previous) {
      await previous;
      return;
    }
    if (!tab.dirty || tab.conflict || !tab.version || !this.root || tab.error === "displaced") return;
    const revision = tab.revision,
      text = tab.text,
      root = this.root;
    tab.saving = true;
    tab.error = undefined;
    this.emit();
    const write = (async () => {
      try {
        await this.backups.get(tab);
        const disk = await docs.save(root, tab.path, text, tab.version);
        tab.version = disk.version;
        if (revision === tab.revision) {
          tab.dirty = false;
          await this.backup(tab, null);
        }
      } catch (error) {
        tab.error = error instanceof Error ? error.message : String(error);
        if (tab.error === "conflict") tab.conflict = await docs.read(root, tab.path).catch(() => undefined);
      } finally {
        tab.saving = false;
        this.writes.delete(tab);
        if (tab.dirty && !tab.error) this.schedule(tab);
        this.emit();
      }
    })();
    this.writes.set(tab, write);
    await write;
  }
  async flush() {
    await Promise.all(this.tabs.map((t) => this.save(t)));
    await Promise.all(this.backups.values());
    this.persist();
    return !this.pending;
  }
  async close(tab: Tab, discard = false) {
    if (tab.saving) await this.writes.get(tab);
    if (tab.dirty && !discard) {
      await this.save(tab);
      if (tab.dirty) {
        this.active = tab;
        this.emit();
        throw new Error("pending");
      }
    }
    if (discard) await this.backup(tab, null);
    window.clearTimeout(this.timers.get(tab));
    this.timers.delete(tab);
    const index = this.tabs.indexOf(tab);
    if (index < 0) return;
    this.tabs.splice(index, 1);
    if (tab === this.active) this.active = this.tabs[Math.min(index, this.tabs.length - 1)];
    this.persist();
    this.emit();
  }
  async resolve(tab: Tab, keepLocal: boolean) {
    const disk = tab.conflict;
    if (!disk) return;
    tab.version = disk.version;
    tab.conflict = undefined;
    tab.error = undefined;
    if (keepLocal) {
      await this.save(tab);
    } else {
      tab.text = disk.text;
      tab.dirty = false;
      tab.revision++;
      this.emit();
      await this.backup(tab, null);
    }
  }
  async poll(force = false) {
    const root = this.root;
    if (this.busy || !root || this.pollBusy) return;
    this.pollBusy = true;
    try {
      const revision = await docs.revision(root);
      if (root !== this.root || this.busy || (!force && root.watching && revision === this.watchRevision)) return;
      this.watchRevision = revision;
      this.refresh++;
      this.emit();
      for (const tab of this.tabs) {
        if (!isText(tab.path) || tab.saving) continue;
        const before = tab.version;
        const disk = await docs.read(root, tab.path).catch(() => undefined);
        if (root !== this.root || this.busy || before !== tab.version || tab.saving) continue;
        if (!disk) {
          tab.error = "missing";
          tab.conflict = undefined;
          continue;
        }
        if (disk.version === before) {
          if (tab.error === "missing") tab.error = undefined;
          continue;
        }
        if (tab.dirty) {
          if (tab.conflict?.version === disk.version) continue;
          tab.conflict = disk;
          tab.error = "conflict";
          window.clearTimeout(this.timers.get(tab));
        } else {
          tab.version = disk.version;
          tab.text = disk.text;
          tab.error = undefined;
          tab.revision++;
        }
      }
      this.emit();
    } finally {
      this.pollBusy = false;
    }
  }
  async manage(path: string, target?: string) {
    if (!(await this.flush()) || this.pending) throw new Error("pending");
    this.busy = true;
    this.emit();
    try {
      if (target) await docs.move(this.root!, path, target);
      else await docs.trash(this.root!, path);
      for (const tab of [...this.tabs]) {
        if (!under(tab.path, path)) continue;
        if (target) tab.path = target + tab.path.slice(path.length);
        else await this.close(tab);
      }
      this.persist();
      this.refresh++;
    } finally {
      this.busy = false;
      this.emit();
    }
  }
}
