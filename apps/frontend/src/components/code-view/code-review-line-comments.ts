export interface LineComment {
  id: string;
  line: number;
  text: string;
  createdAt: string;
}

const STORAGE_KEY = "nodalstudio:code-review:line-comments:v1";

type CommentStore = Record<string, Record<string, LineComment[]>>;

function readStore(): CommentStore {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as CommentStore) : {};
  } catch {
    return {};
  }
}

function writeStore(store: CommentStore): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

export function loadLineComments(reviewKey: string, path: string): LineComment[] {
  if (!reviewKey || !path) return [];
  const list = readStore()[reviewKey]?.[path];
  return Array.isArray(list) ? list : [];
}

export function addLineComment(reviewKey: string, path: string, line: number, text: string): LineComment[] {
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
    },
  ];
  store[reviewKey] = { ...project, [path]: next };
  writeStore(store);
  return next;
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
  return next;
}
