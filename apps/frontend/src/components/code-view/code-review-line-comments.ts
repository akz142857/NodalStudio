import { workspaceStorage } from "../../platform/workspace-storage";
import { deleteWorkspaceRecordInBackground, syncWorkspaceRecordInBackground } from "../../platform/workspace-records";

export type LineCommentScope = "worktree" | "branch" | "pr" | "file_bookmark";
export type LineCommentStatus = "open" | "resolved" | "committed";

export interface LineComment {
  id: string;
  line: number;
  text: string;
  createdAt: string;
  scope?: LineCommentScope;
  /** Older readers saved both PR and local diff notes as "worktree". */
  scopeVersion?: 2;
  status?: LineCommentStatus;
  committedSha?: string;
  resolvedAt?: string;
  /** Trimmed source line snapshot captured when commenting, used for drift detection & relocation. */
  lineText?: string;
  /** HEAD commit SHA when this comment was anchored. */
  anchoredHeadSha?: string | null;
}

export interface LineCommentRelocationResult {
  status: "exact" | "relocated" | "stale";
  line: number;
}

const MAX_ANCHOR_LINE_LEN = 240;

function normalizeAnchorLine(line: string | undefined): string {
  return (line ?? "").trim().slice(0, MAX_ANCHOR_LINE_LEN);
}

/** Verifies a line comment's anchor against current file lines and attempts a ±15 line relocation. */
export function relocateLineComment(
  comment: Pick<LineComment, "line" | "lineText">,
  fileLines: readonly string[] | { lines: number; line: (n: number) => { text: string } },
  searchRadius = 15,
): LineCommentRelocationResult {
  if (!Number.isInteger(comment.line) || comment.line < 1) {
    return { status: "stale", line: comment.line };
  }
  const expected = normalizeAnchorLine(comment.lineText);
  if (!expected) return { status: "stale", line: comment.line };
  const size = "lines" in fileLines ? fileLines.lines : fileLines.length;
  const end = Math.min(size, comment.line + searchRadius);
  let match: number | undefined;
  for (let line = Math.max(1, comment.line - searchRadius); line <= end; line++) {
    const text = "lines" in fileLines ? fileLines.line(line).text : fileLines[line - 1];
    if (normalizeAnchorLine(text) !== expected) continue;
    if (match !== undefined) return { status: "stale", line: comment.line };
    match = line;
  }
  return match === undefined ? { status: "stale", line: comment.line }
    : { status: match === comment.line ? "exact" : "relocated", line: match };
}

export function lineCommentStatus(comment: LineComment): LineCommentStatus {
  return comment.status ?? "open";
}

export function unknownReviewSource(comment: Pick<LineComment, "scope" | "scopeVersion">) {
  return !comment.scope || (comment.scope === "worktree" && comment.scopeVersion !== 2);
}

export function isLineCommentOpen(comment: LineComment): boolean {
  return lineCommentStatus(comment) === "open";
}

const STORAGE_KEY = "nodalstudio:code-review:line-comments:v1";
export const LINE_COMMENTS_CHANGED_EVENT = "nodalstudio:code-line-comments-changed";

function notifyLineCommentsChanged(): void {
  try {
    window.dispatchEvent(new Event(LINE_COMMENTS_CHANGED_EVENT));
  } catch {
    // Ignore non-browser environments.
  }
}

type CommentStore = Record<string, Record<string, LineComment[]>>;

function readStore(): CommentStore {
  try {
    const raw = workspaceStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as CommentStore) : {};
  } catch {
    return {};
  }
}

function writeStore(store: CommentStore, strict = false): void {
  try {
    workspaceStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    if (strict) throw new Error("storage");
  }
}

function syncPathCommentsToSqlite(reviewKey: string, path: string, list: LineComment[]): void {
  if (!list.length) {
    deleteWorkspaceRecordInBackground("code_review_line_comment", reviewKey, path);
    return;
  }
  const hasOpen = list.some(isLineCommentOpen);
  syncWorkspaceRecordInBackground({
    entityType: "code_review_line_comment",
    scopeKey: reviewKey,
    recordKey: path,
    status: hasOpen ? "open" : (list.at(-1)?.status ?? "resolved"),
    payloadJson: JSON.stringify(list),
  });
}

export function loadLineComments(reviewKey: string, path: string, includeArchived = false): LineComment[] {
  if (!reviewKey || !path) return [];
  const list = readStore()[reviewKey]?.[path];
  if (!Array.isArray(list)) return [];
  return includeArchived ? list : list.filter(isLineCommentOpen);
}

export function listProjectLineComments(reviewKey: string): Record<string, LineComment[]> {
  if (!reviewKey) return {};
  const project = readStore()[reviewKey];
  if (!project || typeof project !== "object") return {};
  const result: Record<string, LineComment[]> = {};
  for (const [path, list] of Object.entries(project)) {
    if (Array.isArray(list) && list.length > 0) {
      result[path] = [...list].sort((a, b) => a.line - b.line || a.createdAt.localeCompare(b.createdAt));
    }
  }
  return result;
}

export function addLineComment(
  reviewKey: string,
  path: string,
  line: number,
  text: string,
  scope: LineCommentScope = "worktree",
  anchor?: { lineText?: string; anchoredHeadSha?: string | null },
): LineComment[] {
  const trimmed = text.trim();
  if (!reviewKey || !path || !trimmed) return loadLineComments(reviewKey, path);
  const store = readStore();
  const project = store[reviewKey] ?? {};
  const existing = Array.isArray(project[path]) ? project[path] : [];
  const next: LineComment[] = [
    ...existing,
    {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      line,
      text: trimmed,
      createdAt: new Date().toISOString(),
      scope,
      scopeVersion: 2,
      status: "open",
      ...(anchor?.lineText ? { lineText: normalizeAnchorLine(anchor.lineText) } : {}),
      ...(anchor?.anchoredHeadSha ? { anchoredHeadSha: anchor.anchoredHeadSha } : {}),
    },
  ];
  store[reviewKey] = { ...project, [path]: next };
  writeStore(store);
  syncPathCommentsToSqlite(reviewKey, path, next);
  notifyLineCommentsChanged();
  return next.filter(isLineCommentOpen);
}

export function setLineCommentStatus(
  reviewKey: string,
  path: string,
  id: string,
  status: LineCommentStatus,
  committedSha?: string | null,
  strict = false,
): LineComment[] {
  if (!reviewKey || !path) return [];
  const store = readStore();
  const project = store[reviewKey];
  if (!project || !Array.isArray(project[path])) return [];
  let changed = false;
  const next = project[path].map((item) => {
    if (item.id !== id) return item;
    if (lineCommentStatus(item) === status) return item;
    changed = true;
    return {
      ...item,
      status,
      committedSha: status === "committed" ? (committedSha ?? item.committedSha) : undefined,
      resolvedAt: status === "open" ? undefined : new Date().toISOString(),
    };
  });
  if (!changed) return next;
  store[reviewKey] = { ...project, [path]: next };
  writeStore(store, strict);
  syncPathCommentsToSqlite(reviewKey, path, next);
  notifyLineCommentsChanged();
  return next;
}

export function archiveCommittedLineComments(
  reviewKey: string,
  activeChangedPaths: ReadonlySet<string>,
  headSha?: string | null,
): number {
  if (!reviewKey) return 0;
  const store = readStore();
  const project = store[reviewKey];
  if (!project || typeof project !== "object") return 0;
  let archived = 0;
  const now = new Date().toISOString();
  const updatedProject: Record<string, LineComment[]> = { ...project };
  const changedPaths: string[] = [];

  for (const [path, list] of Object.entries(project)) {
    if (!Array.isArray(list) || activeChangedPaths.has(path)) continue;
    let pathChanged = false;
    const nextList = list.map((item) => {
      const scope = item.scope ?? "worktree";
      if (scope !== "worktree" || !isLineCommentOpen(item)) return item;
      pathChanged = true;
      archived += 1;
      return {
        ...item,
        status: "committed" as const,
        committedSha: headSha ?? item.committedSha,
        resolvedAt: now,
      };
    });
    if (pathChanged) {
      updatedProject[path] = nextList;
      changedPaths.push(path);
    }
  }

  if (archived > 0) {
    store[reviewKey] = updatedProject;
    writeStore(store);
    for (const path of changedPaths) {
      syncPathCommentsToSqlite(reviewKey, path, updatedProject[path] ?? []);
    }
    notifyLineCommentsChanged();
  }
  return archived;
}

export function deleteLineComment(reviewKey: string, path: string, id: string): LineComment[] {
  if (!reviewKey || !path) return [];
  const store = readStore();
  const project = store[reviewKey];
  if (!project || !Array.isArray(project[path])) return [];
  const next = project[path].filter((item) => item.id !== id);
  if (next.length) {
    store[reviewKey] = { ...project, [path]: next };
  } else {
    const rest = { ...project };
    delete rest[path];
    if (Object.keys(rest).length) store[reviewKey] = rest;
    else delete store[reviewKey];
  }
  writeStore(store);
  syncPathCommentsToSqlite(reviewKey, path, next);
  notifyLineCommentsChanged();
  return next.filter(isLineCommentOpen);
}
