import { z } from "zod";

const comparisonSchema = z.enum(["staged", "unstaged"]);
const noteSchema = z.object({
  evidence: z.string(),
  comparison: comparisonSchema.optional(),
  comparisons: z.array(comparisonSchema).optional(),
  status: z.enum(["reviewed", "needsChanges"]),
  note: z.string(),
  at: z.string(),
});

const historySchema = z.array(noteSchema);
export type ReviewNote = z.infer<typeof noteSchema>;

const historyCache = new Map<string, { raw: string; data: ReviewNote[] }>();

function storageKey(projectKey: string, path: string) {
  return `nodalstudio:code-review:${projectKey}:${path}`;
}

export function reviewHistory(projectKey: string, path: string): ReviewNote[] {
  const key = storageKey(projectKey, path);
  try {
    const raw = localStorage.getItem(key) ?? "[]";
    const cached = historyCache.get(key);
    if (cached && cached.raw === raw) return cached.data;
    const result = historySchema.safeParse(JSON.parse(raw));
    const data = result.success ? result.data : [];
    if (historyCache.size >= 2_000) historyCache.clear();
    historyCache.set(key, { raw, data });
    return data;
  } catch {
    return [];
  }
}

export function saveReviewNote(projectKey: string, path: string, note: ReviewNote) {
  const key = storageKey(projectKey, path);
  const history = reviewHistory(projectKey, path);
  const previous = history.find((entry) => entry.evidence === note.evidence);
  const comparisons = new Set([...(previous?.comparisons ?? []), ...(note.comparisons ?? [])]);
  if (previous?.comparison) comparisons.add(previous.comparison);
  if (note.comparison) comparisons.add(note.comparison);
  const saved = comparisons.size > 1 ? { ...note, comparisons: [...comparisons] } : note;
  const next = [...history.filter((entry) => entry.evidence !== note.evidence), saved];
  const raw = JSON.stringify(next);
  localStorage.setItem(key, raw);
  historyCache.set(key, { raw, data: next });
}

export interface ProjectReviewNoteEntry {
  path: string;
  latest: ReviewNote;
  history: ReviewNote[];
}

export function listProjectReviewNotes(projectKey: string): ProjectReviewNoteEntry[] {
  if (!projectKey) return [];
  const prefix = `nodalstudio:code-review:${projectKey}:`;
  const entries: ProjectReviewNoteEntry[] = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const path = key.slice(prefix.length);
      if (!path) continue;
      const history = reviewHistory(projectKey, path);
      const latest = history.at(-1);
      if (latest) entries.push({ path, latest, history });
    }
  } catch {
    return [];
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export function reviewNoteDraft(projectKey: string, path: string, evidence: string | null) {
  const key = JSON.stringify([storageKey(projectKey, path), evidence]);
  try { return sessionStorage.getItem(key); } catch { return null; }
}

export function saveReviewDraft(projectKey: string, path: string, evidence: string | null, note: string, saved = "") {
  const key = JSON.stringify([storageKey(projectKey, path), evidence]);
  try {
    if (note === saved) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, note);
  } catch { /* The open note remains usable when session storage is unavailable. */ }
}
