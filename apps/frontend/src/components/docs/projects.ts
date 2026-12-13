import type { CodeProjectGroupAction, CodeSavedProjectGroup } from "../../platform/code-review";
import type { Folder } from "../../platform/docs";

const key = "nodalstudio:docs-projects";
export const folderName = (path: string) => path.split(/[\\/]/).at(-1) || path;

interface Preference {
  pinned?: boolean;
  groupId?: string | null;
  removed?: boolean;
}

// The native folder catalog is authoritative for access. Only presentation
// preferences and opaque IDs live here, independent of Code project grants.
export class DocsProjects {
  groups: CodeSavedProjectGroup[] = [];
  private preferences = new Map<string, Preference>();

  constructor() {
    try {
      const data = JSON.parse(localStorage.getItem(key) ?? "null") as {
        items?: [string, Preference][];
        groups?: CodeSavedProjectGroup[];
      } | null;
      if (Array.isArray(data?.items)) this.preferences = new Map(data.items);
      if (Array.isArray(data?.groups))
        this.groups = data.groups.filter(
          (g: CodeSavedProjectGroup) => typeof g?.id === "string" && typeof g.name === "string",
        );
    } catch {
      // A missing or damaged preference must not prevent directory access.
    }
  }

  private persist() {
    try {
      localStorage.setItem(key, JSON.stringify({ groups: this.groups, items: [...this.preferences] }));
    } catch {
      // Keep the in-memory preferences if storage is unavailable.
    }
  }

  list(folders: Folder[]) {
    return folders.map(({ key: id, path }) => {
      const pref = this.preferences.get(id);
      return { id, path, name: folderName(path), pinned: !!pref?.pinned, groupId: pref?.groupId };
    });
  }

  visible(id: string) {
    return !this.preferences.get(id)?.removed;
  }

  update(id: string, patch: Preference) {
    this.preferences.set(id, { ...this.preferences.get(id), ...patch });
    this.persist();
  }

  replace(previous: string, id: string) {
    if (previous === id) return;
    const pref = this.preferences.get(previous);
    if (pref && !this.preferences.has(id)) this.preferences.set(id, { ...pref, removed: false });
    this.update(previous, { removed: true });
  }

  edit(action: CodeProjectGroupAction) {
    if (action.kind === "move") {
      this.update(action.projectId, { groupId: action.groupId });
      return;
    }
    if (action.kind === "create" || action.kind === "rename") {
      const name = action.name.trim();
      if (!name || name.length > 80) throw new Error("codeReviewInvalidGroupName");
      if (
        this.groups.some(
          (g) => (action.kind === "create" || g.id !== action.id) && g.name.toLowerCase() === name.toLowerCase(),
        )
      )
        throw new Error("codeReviewDuplicateGroupName");
      if (action.kind === "create") this.groups.push({ id: crypto.randomUUID(), name, collapsed: false });
      else this.groups = this.groups.map((g) => (g.id === action.id ? { ...g, name } : g));
    } else if (action.kind === "remove") {
      this.groups = this.groups.filter((g) => g.id !== action.id);
      for (const pref of this.preferences.values()) if (pref.groupId === action.id) pref.groupId = null;
    } else {
      this.groups = this.groups.map((g) =>
        g.id !== action.id
          ? g
          : action.kind === "color"
            ? { ...g, color: action.color }
            : { ...g, collapsed: action.collapsed },
      );
    }
    this.persist();
  }
}
