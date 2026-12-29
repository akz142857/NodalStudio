import { workspaceStorage, workspaceSessionStorage, onWorkspaceStorageReset } from "../../platform/workspace-storage";
import { z } from "zod";
import { syncWorkspaceRecordInBackground } from "../../platform/workspace-records";

const comparisonSchema = z.enum(["staged", "unstaged"]);
const lifecycleSchema = z.enum(["open", "resolved", "committed"]);
export type ReviewNoteLifecycle = z.infer<typeof lifecycleSchema>;

const noteSchema = z.object({
  evidence: z.string(),
  comparison: comparisonSchema.optional(),
  comparisons: z.array(comparisonSchema).optional(),
  status: z.enum(["reviewed", "needsChanges"]),
  note: z.string(),
  at: z.string(),
  lifecycle: lifecycleSchema.optional(),
  committedSha: z.string().optional(),
  resolvedAt: z.string().optional(),
});

const historySchema = z.array(noteSchema);
export type ReviewNote = z.infer<typeof noteSchema>;

export const REVIEW_NOTES_CHANGED_EVENT = "nodalstudio:code-review-notes-changed";

function notifyReviewNotesChanged(): void {
  try {
    window.dispatchEvent(new Event(REVIEW_NOTES_CHANGED_EVENT));
  } catch {
    // Ignore non-browser environments.
  }
}

export function reviewNoteLifecycle(note: ReviewNote): ReviewNoteLifecycle {
  return note.lifecycle ?? "open";
}

export function isReviewNoteOpen(note: ReviewNote): boolean {
  return reviewNoteLifecycle(note) === "open";
}

const historyCache = new Map<string, { raw: string; data: ReviewNote[] }>();
onWorkspaceStorageReset(() => historyCache.clear());

function storageKey(projectKey: string, path: string) {
  return `nodalstudio:code-review:${projectKey}:${path}`;
}

export function reviewHistory(projectKey: string, path: string): ReviewNote[] {
  const key = storageKey(projectKey, path);
  try {
    const raw = workspaceStorage.getItem(key) ?? "[]";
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

function writeHistory(projectKey: string, path: string, next: ReviewNote[]) {
  const key = storageKey(projectKey, path);
  const raw = JSON.stringify(next);
  workspaceStorage.setItem(key, raw);
  historyCache.set(key, { raw, data: next });
  const latest = next.at(-1);
  syncWorkspaceRecordInBackground({
    entityType: "code_review_note",
    scopeKey: projectKey,
    recordKey: path,
    status: latest ? reviewNoteLifecycle(latest) : "open",
    payloadJson: raw,
  });
  notifyReviewNotesChanged();
}

export function saveReviewNote(projectKey: string, path: string, note: ReviewNote) {
  const history = reviewHistory(projectKey, path);
  const previous = history.find((entry) => entry.evidence === note.evidence);
  const comparisons = new Set([...(previous?.comparisons ?? []), ...(note.comparisons ?? [])]);
  if (previous?.comparison) comparisons.add(previous.comparison);
  if (note.comparison) comparisons.add(note.comparison);
  const normalized: ReviewNote = {
    ...note,
    lifecycle: note.lifecycle ?? "open",
  };
  const saved = comparisons.size > 1 ? { ...normalized, comparisons: [...comparisons] } : normalized;
  const next = [...history.filter((entry) => entry.evidence !== note.evidence), saved];
  writeHistory(projectKey, path, next);
}

export function setReviewNoteLifecycle(
  projectKey: string,
  path: string,
  lifecycle: ReviewNoteLifecycle,
  committedSha?: string | null,
): boolean {
  const history = reviewHistory(projectKey, path);
  const latest = history.at(-1);
  if (!latest) return false;
  if (reviewNoteLifecycle(latest) === lifecycle && (!committedSha || latest.committedSha === committedSha)) {
    return false;
  }
  const updated: ReviewNote = {
    ...latest,
    lifecycle,
    committedSha: lifecycle === "committed" ? (committedSha ?? latest.committedSha) : undefined,
    resolvedAt: lifecycle === "open" ? undefined : new Date().toISOString(),
  };
  const next = [...history.slice(0, -1), updated];
  writeHistory(projectKey, path, next);
  return true;
}

export function archiveCommittedReviewNotes(
  projectKey: string,
  activeChangedPaths: ReadonlySet<string>,
  headSha?: string | null,
): number {
  if (!projectKey) return 0;
  let archived = 0;
  for (const entry of listProjectReviewNotes(projectKey)) {
    if (!isReviewNoteOpen(entry.latest)) continue;
    if (activeChangedPaths.has(entry.path)) continue;
    if (setReviewNoteLifecycle(projectKey, entry.path, "committed", headSha)) {
      archived += 1;
    }
  }
  return archived;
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
    for (const key of workspaceStorage.keys()) {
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
  try { return workspaceSessionStorage.getItem(key); } catch { return null; }
}

export function saveReviewDraft(projectKey: string, path: string, evidence: string | null, note: string, saved = "") {
  const key = JSON.stringify([storageKey(projectKey, path), evidence]);
  try {
    if (note === saved) workspaceSessionStorage.removeItem(key);
    else workspaceSessionStorage.setItem(key, note);
  } catch { /* The open note remains usable when session storage is unavailable. */ }
}
