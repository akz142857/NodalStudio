import { Channel, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "./desktop-invoke";
import type { CodeFinderPastePreview, CodePasteResult, CodeReviewMedia, CodeReviewProject } from "./code-review";

export interface Folder {
  key: string;
  path: string;
  git: { root: string; relative: string; branch: string | null } | null;
}
export interface Root extends Folder {
  id: string;
  name: string | null;
  watching: boolean;
}
export type DocsSortOrder = "name" | "modified" | "type";
export interface DocsListOptions {
  compactFolders?: boolean;
  showHidden?: boolean;
  sortOrder?: DocsSortOrder;
}
export interface Entry {
  path: string;
  folder: boolean;
  compactSegments?: string[];
  depth?: number;
}
export interface DocsPage {
  total: number;
  entries: Entry[];
  position?: number | null;
  revision?: number;
  snapshot?: string | null;
  paths?: string[];
}
export interface DocumentText {
  text: string;
  version: string;
}
export interface Draft extends DocumentText {
  path: string;
}
export interface Hit {
  path: string;
  line?: number;
  snippet?: string;
}
export interface Results {
  hits: Hit[];
  partial: boolean;
  indexing?: [number, number];
  restoring?: boolean;
}

function action<T = void>(root: Root, path: string, kind: string, params: Record<string, unknown> = {}) {
  return invoke<T>("docs_action", { id: root.id, path, action: { kind, ...params } });
}
export interface TaskSource {
  repo: string;
  folder: string;
  task: string;
  revision: number;
  path: string;
  version: string;
  line?: number;
  range?: { from: number; to: number };
  excerptDigest?: string;
}
export interface DocLinks {
  projects: [string, string][];
  sources: TaskSource[];
}
export type LinkChange =
  | { kind: "remember"; id: string; repo: string }
  | { kind: "unlink"; folder: string; repo: string }
  | { kind: "forget"; task: string; repo: string }
  | { kind: "bind"; id: string; source: TaskSource; previous?: TaskSource };

export const docs = {
  links: (change?: LinkChange) => invoke<DocLinks>("docs_links", { change: change ?? null }),
  folders: () => invoke<Folder[]>("docs_folders"),
  open: (key?: string, newDocument = false) => invoke<Root | null>("docs_open", { key: key ?? null, newDocument }),
  close: (root: Root) => action(root, "", "close"),
  revision: (root: Root) => action<number>(root, "", "revision"),
  list: (root: Root, offset: number, expanded: string[], focus = "", options?: DocsListOptions, selectionEnd?: number) =>
    action<DocsPage>(root, focus, "list", {
      offset,
      expanded,
      ...(selectionEnd === undefined ? {} : { selectionEnd }),
      ...(options
        ? {
            compactFolders: options.compactFolders ?? true,
            showHidden: options.showHidden ?? false,
            sortOrder: options.sortOrder ?? "name",
          }
        : {}),
    }),
  read: (root: Root, path: string) => action<DocumentText>(root, path, "read"),
  previewText: (root: Root, path: string) => action<DocumentText>(root, path, "previewText"),
  proposalBaseline: (root: Root, path: string, project: string) =>
    action<import("./agent-cli-driver").WorkspaceFingerprint>(root, path, "proposalBaseline", { project }),
  media: (root: Root, path: string) => action<CodeReviewMedia>(root, path, "media"),
  pdf: (root: Root, path: string) => action(root, path, "openPdf"),
  openExternal: (root: Root, path: string) => action(root, path, "openExternal"),
  copyFinder: (root: Root, path: string) => action(root, path, "copyFinder"),
  terminalDirectory: (root: Root, path: string) => action<string>(root, path, "terminalDirectory"),
  reveal: (root: Root, path: string) => action(root, path, "reveal"),
  drafts: (root: Root) => action<Draft[]>(root, "", "drafts"),
  backup: (root: Root, path: string, text: string | null, version: string) =>
    action(root, path, "draft", { text, version }),
  save: (root: Root, path: string, text: string, version: string | null) =>
    action<DocumentText>(root, path, "save", { text, version }),
  saveImage: (root: Root, path: string, bytes: Uint8Array) =>
    invoke<string>("docs_save_image", bytes, {
      headers: {
        "x-nodal-docs-id": root.id,
        "x-nodal-docs-path": btoa(String.fromCharCode(...new TextEncoder().encode(path))),
      },
    }),
  copy: (root: Root, to: Folder, path: string, text: string) =>
    action(root, path, "copyTo", { key: to.key, text, repository: to.git?.root ?? null }),
  createFile: (root: Root, path: string, text = "") => action(root, path, "createFile", { text }),
  copyEntry: (root: Root, path: string, targetDir: string, duplicate = false) =>
    action<string>(root, path, "copyEntry", { targetDir, duplicate }),
  previewFinderPaste: () => invoke<CodeFinderPastePreview>("preview_code_review_finder_paste"),
  pasteFinder: (root: Root, targetDir: string, clipboardChangeCount?: number) =>
    action<CodePasteResult>(root, targetDir, "pasteFinder", { clipboardChangeCount }),
  dropFinder: (root: Root, targetDir: string, token: string) =>
    action<CodePasteResult>(root, targetDir, "dropFinder", { token }),
  mkdir: (root: Root, path: string) => action(root, path, "mkdir"),
  move: (root: Root, path: string, target: string) => action(root, path, "move", { target }),
  trash: (root: Root, path: string) => action(root, path, "trash"),
  search: async (
    root: Root,
    request: string,
    term: string | null,
    byName: boolean,
    exact = false,
    onProgress?: (result: Results) => void,
  ) => {
    const progress = new Channel<Results>(onProgress);
    return invoke<Results | null>("docs_search", { id: root.id, request, term, byName, exact, progress });
  },
  review: (root: Root) => invoke<CodeReviewProject>("docs_review", { id: root.id }),
};

// While a draft is pending, a native titlebar close must not bypass the editor.
export function protectClose(block: () => void) {
  if (!isTauri()) return;
  let disposed = false;
  const listener = getCurrentWindow().onCloseRequested((event) => {
    event.preventDefault();
    if (!disposed) block();
  });
  return () => {
    disposed = true;
    void listener.then((unlisten) => unlisten()).catch(() => {});
  };
}
