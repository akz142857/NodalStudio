import {
  closeFileTabs,
  createInitialTabState,
  loadPreviewModePreference,
  openTabInState,
  promotePreviewTab,
  renameFileTabs,
  restoreFileTabLayout,
  type CodeTabState,
} from "../code-view/code-review-tabs";
import { previewableMediaKind } from "../code-view/code-review-file-types";
import { DocsProjects } from "./projects";
import { docs, type DocsSortOrder, type Root, type Draft, type DocumentText, type Folder, type TaskSource } from "../../platform/docs";

export interface DocsTreePrefs {
  compactFolders: boolean;
  showHidden: boolean;
  sortOrder: DocsSortOrder;
  autoReveal: boolean;
}

const TREE_PREFS_KEY = "nodalstudio:docs:tree-prefs";
const DEFAULT_TREE_PREFS: DocsTreePrefs = {
  compactFolders: true,
  showHidden: false,
  sortOrder: "name",
  autoReveal: true,
};

export function loadDocsTreePrefs(): DocsTreePrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(TREE_PREFS_KEY) ?? "null") as Partial<DocsTreePrefs> | null;
    if (!raw || typeof raw !== "object") return { ...DEFAULT_TREE_PREFS };
    return {
      compactFolders: typeof raw.compactFolders === "boolean" ? raw.compactFolders : DEFAULT_TREE_PREFS.compactFolders,
      showHidden: typeof raw.showHidden === "boolean" ? raw.showHidden : DEFAULT_TREE_PREFS.showHidden,
      sortOrder: raw.sortOrder === "modified" || raw.sortOrder === "type" ? raw.sortOrder : "name",
      autoReveal: typeof raw.autoReveal === "boolean" ? raw.autoReveal : DEFAULT_TREE_PREFS.autoReveal,
    };
  } catch {
    return { ...DEFAULT_TREE_PREFS };
  }
}

export function saveDocsTreePrefs(prefs: DocsTreePrefs) {
  try {
    localStorage.setItem(TREE_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota failures.
  }
}

// Restored tabs and tree expansion are local hints. Reject invalid components
// before they can create a preview or invalidate a whole tree page.
function isDocumentPath(value: unknown): value is string {
  if (typeof value !== "string" || new TextEncoder().encode(value).length > 2048) return false;
  const parts = value.split("/");
  return parts.length <= 24 && parts.every((part) =>
    part.length > 0 && !/^\.(git$|nodal-doc-)/i.test(part) && !/[. ]$|[\\<>:"|?*]|\p{Cc}/u.test(part)
    && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part));
}

export function loadDocsExpanded(rootKey: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(`nodalstudio:docs:${rootKey}:expanded`) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(isDocumentPath).slice(0, 256);
  } catch {
    return [];
  }
}

export function saveDocsExpanded(rootKey: string, expanded: readonly string[]) {
  try {
    localStorage.setItem(`nodalstudio:docs:${rootKey}:expanded`, JSON.stringify(expanded.slice(0, 256)));
  } catch {
    // Ignore storage quota failures.
  }
}

/** Drop child paths already covered by an ancestor folder in a multi-selection. */
export function topLevelPaths(paths: readonly string[]): string[] {
  const unique = new Set(paths.filter(Boolean));
  // A full tree selection can contain 200k siblings. Check each ancestor once
  // per path instead of comparing every sibling with the entire selection.
  return [...unique].filter((path) => {
    for (let dir = parent(path); dir; dir = parent(dir)) {
      if (unique.has(dir)) return false;
    }
    return true;
  }).sort((a, b) => a.length - b.length);
}

export const leaf = (path: string) => path.split("/").at(-1) ?? path;
export const parent = (path: string) => path.substring(0, path.lastIndexOf("/"));
export const isText = (path: string) => /\.(md|markdown|txt)$/i.test(path);
export function documentMediaKind(path: string) {
  const kind = previewableMediaKind(path);
  if (kind === "audio" || /\.svg$/i.test(path)) return;
  return kind;
}
export const isMedia = (path: string) => !!documentMediaKind(path);
export const under = (path: string, entry: string) => path === entry || path.startsWith(entry + "/");
export interface Tab extends Draft {
  dirty: boolean;
  preview: boolean;
  conflict?: DocumentText;
  error?: string;
  readError?: string;
  saving?: boolean;
  savingImage?: boolean;
  jump?: { line: number; column?: number; range?: TaskSource["range"] };
  scroll?: number;
  previewScroll?: number;
  contentWidth?: number;
  cursor?: number;
  revision: number;
}
export class BatchFailure extends Error {
  constructor(
    readonly root: Root,
    readonly completed: readonly string[],
    readonly failed: string,
    readonly pending: readonly string[],
    reason: unknown,
  ) {
    super(reason instanceof Error ? reason.message : String(reason));
  }
}

type Listener = () => void;
export class Session {
  private entryId = 0;
  nextEntry() {
    return ++this.entryId;
  }
  currentEntry(id: number) {
    return id === this.entryId;
  }
  relocateProject(previous: string, key: string) {
    this.projects.replace(previous, key);
    this.folders = this.folders.filter((f) => f.key !== previous);
    this.emit();
  }
  private widths = new Map<string, number>();
  recent?: Pick<Tab, "path" | "previewScroll" | "scroll" | "cursor">;

  private persistWidths() {
    try {
      const key = this.key + ":widths";
      if (this.widths.size) localStorage.setItem(key, JSON.stringify(Object.fromEntries(this.widths)));
      else localStorage.removeItem(key);
    } catch {
      // A full preference store must not block document operations.
    }
  }

  setContentWidth(tab: Tab, width?: number) {
    if (!this.tabs.includes(tab)) return;
    if (width !== undefined && (!Number.isSafeInteger(width) || width < 1)) return;
    tab.contentWidth = width;
    if (width === undefined) this.widths.delete(tab.path);
    else this.widths.set(tab.path, width);
    this.persistWidths();
    this.emit();
  }
  readonly projects = new DocsProjects();
  tabState = createInitialTabState([], loadPreviewModePreference());

  get temporary() {
    return this.tabs.find((tab) => tab.path === this.tabState.previewTab);
  }

  updateTabs(change: (state: CodeTabState) => CodeTabState) {
    this.tabState = change(this.tabState);
    this.persist();
    this.emit();
  }

  keep(tab: Tab) {
    if (tab === this.temporary) this.updateTabs((state) => promotePreviewTab(state, tab.path));
  }

  async removeProject(key: string) {
    if (this.root?.key === key) await this.closeRoot();
    this.projects.update(key, { removed: true });
    this.folders = this.folders.filter((folder) => folder.key !== key);
    this.emit();
  }
  async closeRoot() {
    if (!this.root || !(await this.flush()) || this.pending) throw new Error("pending");
    this.busy = true;
    this.emit();
    try {
      this.persist();
      await docs.close(this.root);
      this.tabState = createInitialTabState([], loadPreviewModePreference());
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
  private opening = new Map<string, Promise<DocumentText>>();
  private pollBusy = false;
  private watchRevision = -1;
  // A transient failure may not produce a second file system notification.
  private retryReads = false;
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
  private initialization?: Promise<void>;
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
    return this.busy || this.tabs.some((tab) => tab.dirty || tab.saving || tab.savingImage);
  }
  get dirtyPaths(): ReadonlySet<string> {
    const set = new Set<string>();
    for (const tab of this.tabs) {
      if (tab.dirty) set.add(tab.path);
    }
    return set;
  }
  get key() {
    return "nodalstudio:docs:" + this.root?.key;
  }
  persist() {
    if (!this.root) return;
    try {
      const byPath = new Map(this.tabs.map((tab) => [tab.path, tab]));
      localStorage.setItem(
        this.key,
        JSON.stringify({
          active: this.active?.path,
          recent: this.recent,
          layout: {
            pinned: this.tabState.pinned,
            groups: this.tabState.groups,
            tabGroupByPath: this.tabState.tabGroupByPath,
          },
          tabs: this.tabState.tabs.map((path) => {
            const { scroll, cursor, previewScroll } = byPath.get(path)!;
            return {
              path,
              scroll,
              cursor,
              previewScroll,
            };
          }),
        }),
      );
    } catch {
      /* Session hints are optional. */
    }
  }
  init() {
    // A task deep link must wait for the same restore as the workspace.
    return (this.initialization ??= this.restore().catch((error: unknown) => {
      this.initialization = undefined;
      throw error;
    }));
  }
  private async restore() {
    this.folders = (await docs.folders()).filter((f) => this.projects.visible(f.key));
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
      this.widths.clear();
      try {
        const widths = JSON.parse(localStorage.getItem(this.key + ":widths") ?? "{}") as Record<string, number>;
        for (const [path, width] of Object.entries(widths)) {
          if (Number.isSafeInteger(width) && width > 0) this.widths.set(path, width);
        }
      } catch {
        // Ignore invalid local reading preferences.
      }
      if (!this.projects.visible(next.key)) this.projects.update(next.key, { removed: false });
      try {
        localStorage.setItem("nodalstudio:docs-last", next.key);
      } catch {
        /* optional */
      }
      this.tabState = createInitialTabState([], loadPreviewModePreference());
      this.tabs = [];
      this.active = undefined;
      this.watchRevision = -1;
      this.retryReads = false;
      this.error = "";
      this.refresh++;
      this.folders = [next, ...this.folders.filter((f) => f.key !== next.key && f.path !== next.path)];
      let layout: {
        tabs: Pick<Tab, "path" | "scroll" | "cursor" | "previewScroll">[];
        active?: string;
        recent?: Session["recent"];
        layout?: Partial<CodeTabState>;
      } = {
        tabs: [],
      };
      try {
        const value = JSON.parse(localStorage.getItem(this.key) ?? "null") as typeof layout | null;
        if (Array.isArray(value?.tabs)) layout = value;
      } catch {
        /* Ignore broken view state. */
      }
      const recent = layout.recent;
      this.recent = recent && isDocumentPath(recent.path) ? {
        path: recent.path,
        previewScroll: Number.isFinite(recent.previewScroll) ? recent.previewScroll : undefined,
        scroll: Number.isFinite(recent.scroll) ? recent.scroll : undefined,
        cursor: Number.isSafeInteger(recent.cursor) ? recent.cursor : undefined,
      } : undefined;
      // Make search available immediately. Restoring each tab via open()
      // would repeatedly mount editors and steal focus from the search box.
      const restoring = ++this.activation;
      this.emit();
      const drafts = await docs.drafts(next);
      for (const hint of layout.tabs) {
        if (!isDocumentPath(hint?.path)) continue;
        const tab = await this.loadTab(next, hint.path).catch(() => undefined);
        if (tab && tab !== this.active) {
          tab.scroll = hint.scroll;
          tab.cursor = hint.cursor;
          tab.previewScroll = hint.previewScroll;
        }
      }
      this.tabState = restoreFileTabLayout(this.tabState, layout.layout);
      if (restoring === this.activation) {
        this.active = this.tabs.find((tab) => tab.path === layout.active) ?? this.tabs.at(-1);
      }
      for (const draft of drafts) {
        if (!isDocumentPath(draft?.path) || !isText(draft.path)) continue;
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
  private add(path: string, data: DocumentText, temporary = false) {
    // Temporary tabs and the document's reading mode are independent.
    const tab: Tab = {
      ...data,
      path,
      contentWidth: this.widths.get(path),
      dirty: false,
      preview: isText(path) && data.text.length > 0,
      revision: 0,
    };
    if (this.recent?.path === path && !this.tabs.length) {
      tab.previewScroll = this.recent.previewScroll;
      tab.scroll = this.recent.scroll;
      tab.cursor = Math.min(Math.max(this.recent.cursor ?? 0, 0), data.text.length);
    }
    const previous = this.temporary;
    if (previous && (previous.dirty || previous.saving || previous.savingImage || previous.error)) {
      this.tabState = promotePreviewTab(this.tabState, previous.path);
    }
    this.tabState = openTabInState(this.tabState, path, { preview: temporary });
    if (previous && !this.tabState.tabs.includes(previous.path)) {
      this.tabs[this.tabs.indexOf(previous)] = tab;
      this.backups.delete(previous);
    } else this.tabs.push(tab);
    return tab;
  }
  private async loadTab(root: Root, path: string, previewIntent?: number) {
    // Non-document tabs load a bounded, read-only preview only while visible.
    if (!isDocumentPath(path)) throw new Error("invalid");
    const existing = this.tabs.find((t) => t.path === path);
    if (existing) return existing;
    const key = root.id + ":" + path;
    let promise = this.opening.get(key);
    if (!promise) {
      const read = isText(path) ? docs.read(root, path) : Promise.resolve({ text: "", version: "media" });
      promise = read.finally(() => this.opening.delete(key));
      this.opening.set(key, promise);
    }
    const file = await promise;
    if (this.root !== root || (previewIntent !== undefined && previewIntent !== this.activation)) return;
    return this.tabs.find((t) => t.path === path) ?? this.add(path, file, previewIntent !== undefined && !this.busy);
  }
  async open(path: string, line?: number, temporary = false, column?: number, source?: TaskSource) {
    const root = this.root;
    if (!root) return;
    const intent = ++this.activation;
    const existing = this.tabs.some((item) => item.path === path);
    const tab = await this.loadTab(root, path, temporary ? intent : undefined);
    if (intent !== this.activation) {
      this.emit();
      return;
    }
    if (tab && this.root === root) {
      if (source && (tab.version !== source.version || tab.dirty || tab.conflict || tab.error)) {
        this.emit();
        throw new Error("sourceUnavailable");
      }
      if (existing) this.tabState = openTabInState(this.tabState, path, { preview: temporary });
      if (this.error === "invalid") this.error = "";
      this.active = tab;
      tab.jump = line ? { line, column, range: source?.range } : undefined;
      if (line) {
        tab.preview = false;
      }
      this.emit();
      if (!this.busy) this.persist();
    }
    return tab;
  }
  edit(tab: Tab, text: string) {
    if (this.busy || !isText(tab.path) || !this.tabs.includes(tab) || tab.text === text) return;
    this.tabState = promotePreviewTab(this.tabState, tab.path);
    tab.text = text;
    tab.jump = undefined;
    tab.dirty = true;
    tab.revision++;
    if (!tab.error && !tab.readError) this.schedule(tab);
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
    if (!tab.dirty || tab.conflict || tab.readError || !tab.version || !this.root || tab.error === "displaced") return;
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
        if (tab.error === "conflict" || tab.error === "displaced") {
          tab.conflict = await docs.read(root, tab.path).catch(() => undefined);
        }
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
    if (!discard) return this.closeTabs([tab]);
    if (!this.tabs.includes(tab)) return;
    if (tab.savingImage) throw new Error("pending");
    if (tab.saving) await this.writes.get(tab);
    await this.backup(tab, null);
    this.removeTabs(new Set([tab]));
  }

  async closeTabs(targets: readonly Tab[]) {
    const root = this.root;
    const closing = new Set(targets);
    const tabs = this.tabs.filter((tab) => closing.has(tab));
    if (!tabs.length) return;

    // Save only the requested tabs. Commit the layout once, after checking for
    // conflicts and edits that arrived while another tab was saving.
    for (const tab of tabs) {
      if (!tab.dirty && !tab.saving) continue;
      if (this.root !== root) return;
      if (!this.tabs.includes(tab)) continue;
      if (tab.saving) await this.writes.get(tab);
      if (tab.dirty && !tab.error && !tab.saving) await this.save(tab);
    }
    if (this.root !== root) return;
    const blocked = this.tabs.find((tab) => closing.has(tab) && (tab.dirty || tab.saving || tab.savingImage));
    if (blocked) {
      this.active = blocked;
      this.emit();
      throw new Error("pending");
    }
    this.removeTabs(closing);
  }

  private removeTabs(closing: Set<Tab>) {
    if (!this.busy && this.active && closing.has(this.active) && !this.active.error) {
      const { path, previewScroll, scroll, cursor } = this.active;
      this.recent = { path, previewScroll, scroll, cursor };
    }
    const { finalState, next } = closeFileTabs(
      this.tabState,
      this.active?.path,
      [...closing].map((tab) => tab.path),
    );
    this.tabState = finalState;
    this.active = this.tabs.find((tab) => tab.path === next);
    for (const tab of closing) {
      window.clearTimeout(this.timers.get(tab));
      this.timers.delete(tab);
      this.backups.delete(tab);
    }
    this.tabs = this.tabs.filter((tab) => !closing.has(tab));
    this.persist();
    this.emit();
  }
  async resolve(tab: Tab, keepLocal: boolean) {
    const disk = tab.conflict;
    if (!disk || tab.readError) return;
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
      if (root !== this.root || this.busy || (!force && root.watching && revision === this.watchRevision && !this.retryReads)) return;
      const refresh = force || !root.watching || revision !== this.watchRevision;
      this.watchRevision = revision;
      this.retryReads = false;
      if (refresh) {
        this.refresh++;
        this.emit();
      }
      for (const tab of this.tabs) {
        if (!isText(tab.path) || tab.saving || (!refresh && !tab.readError)) continue;
        const { path, version: before, error: priorError } = tab;
        let failure: string | undefined;
        const disk = await docs.read(root, path).catch((error: unknown) => {
          const code = error instanceof Error ? error.message : String(error);
          failure = ["missing", "encoding", "large", "access"].includes(code) ? code : "readFailed";
          return undefined;
        });
        if (root !== this.root || this.busy || path !== tab.path || before !== tab.version || priorError !== tab.error || tab.saving || !this.tabs.includes(tab)) continue;
        if (tab.error === "displaced") {
          // Refresh the comparison without losing the recovery-file instructions.
          tab.conflict = disk;
          continue;
        }
        if (!disk) {
          window.clearTimeout(this.timers.get(tab));
          this.timers.delete(tab);
          // Preserve recovery and conflict states. A failed read is not a new baseline.
          if (!tab.error || tab.readError === tab.error) tab.error = failure;
          tab.readError = failure;
          this.retryReads = true;
          continue;
        }
        const resumed = !!tab.readError;
        if (resumed && tab.error === tab.readError) tab.error = undefined;
        tab.readError = undefined;
        if (disk.version === before) {
          if (resumed && tab.dirty && !tab.conflict && !tab.error && tab.version) this.schedule(tab);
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
          tab.jump = undefined;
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
    return this.manageBatch([{ path, target }]);
  }

  async manageBatch(operations: readonly { path: string; target?: string }[]) {
    if (operations.length === 0) return;
    await this.runBatch(operations.map(op => op.path), async (path, index) => {
      const { target } = operations[index];
      if (target) await docs.move(this.root!, path, target);
      else await docs.trash(this.root!, path);
      if (this.recent && under(this.recent.path, path)) {
        this.recent = target ? { ...this.recent, path: target + this.recent.path.slice(path.length) } : undefined;
      }
      for (const [name, width] of [...this.widths]) {
        if (!under(name, path)) continue;
        this.widths.delete(name);
        if (target) this.widths.set(target + name.slice(path.length), width);
      }
      if (target) {
        this.tabState = renameFileTabs(this.tabState, (name) =>
          under(name, path) ? target + name.slice(path.length) : name,
        );
      }
      for (const tab of [...this.tabs]) {
        if (!under(tab.path, path)) continue;
        if (!target) {
          await this.close(tab);
          continue;
        }
        const next = target + tab.path.slice(path.length);
        if (!isText(tab.path) && isText(next)) {
          // A preview holds no editable content or save version. Read both
          // before exposing the renamed file to the document editor.
          try {
            const disk = await docs.read(this.root!, next);
            tab.text = disk.text;
            tab.version = disk.version;
            tab.preview = disk.text.length > 0;
            tab.error = undefined;
            tab.revision++;
          } catch (error) {
            tab.path = next;
            this.removeTabs(new Set([tab]));
            this.fail(error);
            continue;
          }
        }
        tab.path = next;
      }
    });
  }

  // Each native call publishes one entry. If a later operation fails the
  // earlier entries are already on disk, and must never be replayed.
  private async runBatch(paths: readonly string[], execute: (path: string, index: number) => Promise<void>) {
    const root = this.root;
    if (!root || this.busy || !(await this.flush()) || this.pending || root !== this.root)
      throw new Error("pending");
    this.busy = true;
    this.emit();
    let index = 0;
    try {
      for (; index < paths.length; index++) await execute(paths[index], index);
    } catch (error) {
      if (paths.length === 1) throw error;
      throw new BatchFailure(root, paths.slice(0, index), paths[index], paths.slice(index + 1), error);
    } finally {
      this.persistWidths();
      this.persist();
      this.refresh++;
      this.busy = false;
      this.emit();
    }
  }

  async copyEntries(sources: readonly string[], targetDir: string, duplicate = false): Promise<string[]> {
    const top = topLevelPaths(sources);
    if (top.length === 0 || !this.root) return [];
    const created: string[] = [];
    await this.runBatch(top, async (source) => {
      created.push(await docs.copyEntry(this.root!, source, duplicate ? parent(source) : targetDir, duplicate));
    });
    return created;
  }
}
