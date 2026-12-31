import { z } from "zod";
import type { CodeReviewVersion, CodeRoundSnapshot } from "../../platform/code-review";
import { onWorkspaceStorageReset, workspaceStorage } from "../../platform/workspace-storage";
import { worktreePathKey } from "../agents/worktree-path-key";

const itemSchema = z.object({
  path: z.string(), commentId: z.string().optional(), line: z.number().int().positive().optional(),
  external: z.object({
    diagnosed: z.boolean().optional(), kind: z.enum(["thread", "ci"]), id: z.string().max(512),
    url: z.string().max(2048), number: z.number().int().positive(),
  }).optional(),
  version: z.string(), decision: z.object({
    kind: z.enum(["accepted", "returned", "reopened"]), revision: z.string(), at: z.number(),
  }).optional(),
});

const recordSchema = z.object({
  id: z.string(), createdAt: z.number(), projectKey: z.string(), repoKey: z.string(),
  path: z.string(), branch: z.string().nullable(), head: z.string(), base: z.string().optional(),
  source: z.enum(["local", "branch", "pr"]), label: z.string().optional(), reviewKey: z.string(),
  revision: z.string(), fingerprint: z.string(), excerptHash: z.string(),
  taskId: z.string().optional(), taskRevision: z.number().optional(),
  files: z.array(z.object({ path: z.string(), digest: z.string().nullable(), dirty: z.boolean() })),
  items: z.array(itemSchema).min(1),
  pull: z.object({
    host: z.string(), owner: z.string(), repo: z.string(), number: z.number().int().positive(),
    baseSha: z.string(), headSha: z.string(), headRef: z.string(), accountId: z.string().min(1),
  }).optional(),
  run: z.object({
    id: z.string(), startedAt: z.number(), state: z.enum(["accepted", "started", "completed", "failed", "stopped", "uncertain"]),
  }).optional(),
});

export type ReviewRound = z.infer<typeof recordSchema>;
export type RoundItem = z.infer<typeof itemSchema>;
export type RoundRunState = NonNullable<ReviewRound["run"]>["state"];
export type RoundLocation = Pick<ReviewRound, "projectKey" | "repoKey" | "path" | "branch">;

// Keep just handles and content digests on this device. In particular, never
// include source snapshots or excerpts in the record sent to Web Storage.
const key = "nodalstudio.code-rounds.v1";
export const maxRecords = 12;
const retained = new Map<string, Map<string, CodeReviewVersion>>();
// Keep the approved display text available in this session only. On restart
// we can re-read the exact version using the persisted IDs and digests.
const externalText = new Map<string, ReadonlyMap<string, string>>();
export const roundText = (id: string, version: string) => externalText.get(id)?.get(version);
const liveRuns = new Set<string>();
const listeners = new Set<() => void>();
let revision = 0;
let failed = false;

function changed() {
  revision++;
  for (const notify of listeners) notify();
}
export const roundRevision = () => revision;
export const roundStoreFailed = () => failed;
export function subscribeRounds(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
onWorkspaceStorageReset(() => {
  retained.clear();
  externalText.clear();
  liveRuns.clear();
  failed = false;
  changed();
});

export function readRounds(required = false): ReviewRound[] {
  try {
    const raw = workspaceStorage.getItem(key);
    if (raw === null) return [];
    return z.array(recordSchema).max(maxRecords).parse(JSON.parse(raw));
  } catch (cause) {
    failed = true;
    if (required) throw new Error("storage", { cause });
    return [];
  }
}

export function atLocation(round: ReviewRound, location: RoundLocation) {
  return round.projectKey === location.projectKey && round.repoKey === location.repoKey
    && round.branch === location.branch && worktreePathKey(round.path) === worktreePathKey(location.path);
}

function write(records: ReviewRound[]) {
  try {
    workspaceStorage.setItem(key, JSON.stringify(records));
    failed = false;
  } catch (error) {
    failed = true;
    changed();
    throw new Error("storage", { cause: error });
  }
  for (const id of externalText.keys()) if (!records.some(r => r.id === id)) externalText.delete(id);
  for (const id of retained.keys()) if (!records.some(r => r.id === id)) retained.delete(id);
  changed();
}

export function runState(round: ReviewRound) {
  const run = round.run;
  if (!run) return "draft";
  if ((run.state === "accepted" || run.state === "started") && !liveRuns.has(run.id)) return "uncertain";
  return run.state;
}

export function saveRound(round: ReviewRound, snapshot: CodeRoundSnapshot, display?: ReadonlyMap<string, string>) {
  const records = readRounds(true);
  if (records.length >= maxRecords) {
    let evict = records.length - 1;
    while (evict >= 0 && (!records[evict].run || liveRuns.has(records[evict].run!.id))) evict--;
    if (evict < 0) throw new Error("full");
    records.splice(evict, 1);
  }
  // Parsing strips any accidental extra fields before persistence.
  write([recordSchema.parse(round), ...records]);
  if (display) externalText.set(round.id, display);
  retained.set(round.id, new Map(snapshot.files.filter(f => f.dirty).map(f => [f.path, f.after])));
  // Only uncommitted baselines need memory. Older ones explicitly degrade.
  if (retained.size > 3) retained.delete(retained.keys().next().value!);
}

export function baselineVersion(id: string, path: string) {
  return retained.get(id)?.get(path);
}

export function forgetRound(id: string) {
  const records = readRounds(true);
  const round = records.find(r => r.id === id);
  if (!round || (round.run && liveRuns.has(round.run.id))) return;
  write(records.filter(r => r.id !== id));
}

export function updateRound(id: string, change: (round: ReviewRound) => boolean) {
  const records = readRounds(true);
  const round = records.find(r => r.id === id);
  if (!round || !change(round)) return false;
  write(records);
  return true;
}

// Accept every attachment in a single storage write before starting the CLI.
// A failed claim must leave the composer intact. Subsequent receipts are
// observational: losing one must never trigger a second launch.
export function recordRoundRun(ids: readonly string[], runId: string, state: RoundRunState) {
  if (!ids.length) return;
  const starting = state === "accepted";
  const records = readRounds(starting);
  const selected = records.filter(r => ids.includes(r.id));
  if (starting) {
    if (selected.length !== ids.length || selected.some(({ run }) =>
      run && (run.id === runId || !["failed", "stopped"].includes(run.state)))) throw new Error("stale");
    const startedAt = Date.now();
    for (const round of selected) round.run = { id: runId, state, startedAt };
    liveRuns.add(runId);
    try { write(records); }
    catch (cause) {
      liveRuns.delete(runId);
      throw new Error("storage", { cause });
    }
    return;
  }
  const matching = selected.filter(({run}) => run?.id === runId && (run.state === "accepted" || run.state === "started"));
  if (!matching.length) {
    // A temporary read failure must not strand a finished run as live.
    if (state !== "started" && liveRuns.delete(runId)) changed();
    return;
  }
  for (const round of matching) round.run!.state = state;
  if (state !== "started") liveRuns.delete(runId);
  try { write(records); }
  catch {
    liveRuns.delete(runId);
    changed();
  }
}

export function supersededItems(round: ReviewRound, records: ReviewRound[]) {
  const versions = new Set(round.items.map(item => item.version));
  const newer = new Set<string>();
  for (const record of records) {
    if (record.id === round.id) break;
    if (record.reviewKey !== round.reviewKey || !atLocation(record, round)) continue;
    for (const item of record.items) if (versions.has(item.version)) newer.add(item.version);
  }
  return newer;
}
