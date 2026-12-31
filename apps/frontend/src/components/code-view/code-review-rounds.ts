import { computeWorkspaceDiffFingerprint } from "../../platform/agent-cli-driver";
import { resolveCodeProjectRepoKey, type CodeReviewPlatform, type CodeReviewVersion, type CodeRoundSnapshot } from "../../platform/code-review";
import { workspaceGeneration } from "../../platform/workspace-storage";
import type { AgentDraftAttachment, CodeReviewAgentHandoffPayload } from "../agents/agent-draft-attachments";
import { matchesCommit } from "../agents/agent-handoff";
import { worktreePathKey } from "../agents/worktree-path-key";
import type { FileReviewGroup } from "./CodeReviewCommentsPanel";
import { listAgentTasks } from "./agents/agent-storage";
import { assertFixBinding, feedbackExcerpt, verifyFixEvidence } from "./github/pr-fix-evidence";
import { hasPendingCodeEdits } from "./code-edit-store";
import { newRecoveryId } from "./code-recovery";
import { contentDigest, normalizeReviewText } from "./code-review-checks";
import {
  isLineCommentOpen, listProjectLineComments, relocateLineComment, setLineCommentStatus, type LineComment,
} from "./code-review-line-comments";
import { isReviewNoteOpen, reviewHistory, setReviewNoteLifecycle, type ReviewNote } from "./code-review-notes";
import {
  readRounds, recordRoundRun, roundRevision, roundText, saveRound, supersededItems, updateRound,
  type ReviewRound, type RoundItem, type RoundLocation, type RoundRunState,
} from "./code-round-store";

export interface RoundContext extends RoundLocation {
  api: CodeReviewPlatform;
  projectId: string;
  indexRevision: string;
  base?: string;
  prKey?: string;
  prHead?: string;
  prEvidence?: string;
  taskId?: string;
  taskRevision?: number;
  historical?: boolean;
}

type Attachment = CodeReviewAgentHandoffPayload["attachment"];
const lineVersion = (c: LineComment) => contentDigest(JSON.stringify([c.id, c.createdAt, c.line, c.text, c.lineText, c.scope, c.scopeVersion]));
const noteVersion = (path: string, n: ReviewNote) => contentDigest(JSON.stringify([path, n.at, n.evidence, n.comparison, n.note, n.status]));

export interface ItemSource {
  text: string;
  open: boolean;
  comment?: LineComment;
}

// Resolve by immutable identity. Never apply a decision to a replacement file note.
export async function itemSources(round: ReviewRound): Promise<(ItemSource | undefined)[]> {
  const comments = listProjectLineComments(round.reviewKey);
  return Promise.all(round.items.map(async item => {
    if (item.external) {
      const { kind, number, id } = item.external;
      return { text: roundText(round.id, item.version) ?? `PR #${number} · ${kind === "ci" ? "CI" : "GitHub"} · ${id}`,
        open: item.decision?.kind !== "accepted" };
    }
    if (item.commentId) {
      const comment = comments[item.path]?.find(c => c.id === item.commentId);
      if (comment && await lineVersion(comment) === item.version) {
        return { comment, text: comment.text, open: isLineCommentOpen(comment) };
      }
    } else {
      const note = reviewHistory(round.reviewKey, item.path).at(-1);
      if (note && await noteVersion(item.path, note) === item.version) return { text: note.note, open: isReviewNoteOpen(note) };
    }
  }));
}

function assertReady(api: CodeReviewPlatform) {
  if (hasPendingCodeEdits(api)) throw new Error("unsaved");
}

export async function reviewFingerprint(path: string, head: string | null) {
  const result = await computeWorkspaceDiffFingerprint(path).catch(cause => {
    if (String(cause).includes("sandbox_restricted")) throw new Error("restricted", { cause });
    throw cause;
  });
  if (result.issue || !result.fingerprint || result.fingerprint === "unavailable" || !head || !matchesCommit(result.headCommit, head)) {
    throw new Error("stale");
  }
  return result.fingerprint;
}

async function verifyNote(ctx: RoundContext, meta: Attachment["meta"], path: string, note: ReviewNote, disk: CodeReviewVersion) {
  if (!note.evidence) throw new Error("stale");
  if (meta.changesView === "pr") {
    if (note.evidence !== ctx.prEvidence) throw new Error("stale");
    return;
  }
  const doc = meta.changesView === "branch" ? await ctx.api.branchFile?.(ctx.projectId, path)
    : await ctx.api.file(ctx.projectId, path, true, note.comparison);
  if (doc?.evidence !== note.evidence || doc.after.state !== disk.state
    || (doc.after.state === "text" && disk.state === "text" && normalizeReviewText(doc.after.text) !== normalizeReviewText(disk.text))
    || (disk.state !== "text" && disk.state !== "missing")) throw new Error("stale");
}

export async function prepareRound(ctx: RoundContext, payload: CodeReviewAgentHandoffPayload,
  groups: readonly FileReviewGroup[], positions: Map<string, number>, valid: () => boolean) {
  const { api, projectId, branch, path, projectKey, repoKey, base, taskId, taskRevision } = ctx;
  const { attachment } = payload;
  const meta = attachment.meta;
  const generation = workspaceGeneration();
  if (!api.reviewRound || !path || !meta.headSha || ctx.historical || (ctx.prKey && ctx.prKey !== meta.reviewKey)) throw new Error("scope");
  if (meta.changesView === "pr" && (!base || ctx.prKey !== meta.reviewKey || ctx.prHead !== meta.headSha)) throw new Error("scope");
  assertReady(api);
  const paths = groups.map(g => g.path);
  const baseline = await api.reviewRound(projectId, { paths });
  if (baseline.limited || baseline.diverged) throw new Error("limited");
  if (baseline.head !== meta.headSha || baseline.branch !== branch || baseline.indexRevision !== ctx.indexRevision) throw new Error("stale");
  const byPath = new Map(baseline.files.map(f => [f.path, f]));
  const items: RoundItem[] = [];
  for (const group of groups) {
    const file = byPath.get(group.path);
    if (!file?.digest || (meta.changesView !== "local" && file.dirty)) throw new Error("scope");
    if (group.reviewNote) {
      await verifyNote(ctx, meta, group.path, group.reviewNote.latest, file.after);
      items.push({ path: group.path, version: await noteVersion(group.path, group.reviewNote.latest) });
    }
    const lines = file.after.state === "text" ? normalizeReviewText(file.after.text).split("\n") : undefined;
    for (const comment of group.comments) {
      const match = lines && relocateLineComment(comment, lines);
      if (!match || match.status === "stale" || match.line !== positions.get(comment.id)) throw new Error("stale");
      items.push({ path: group.path, commentId: comment.id, line: match.line, version: await lineVersion(comment) });
    }
  }
  const id = newRecoveryId();
  const round: ReviewRound = {
    id, createdAt: Date.now(), projectKey, repoKey, path, branch, base, taskId, taskRevision,
    label: meta.comparisonLabel, reviewKey: meta.reviewKey, source: meta.changesView,
    head: meta.headSha, revision: baseline.revision, fingerprint: await reviewFingerprint(path, meta.headSha),
    files: baseline.files.map(({ path, digest, dirty }) => ({ path, digest, dirty })), items,
    excerptHash: await contentDigest(attachment.excerpt),
  };
  const current = await api.reviewRound(projectId, { paths: [], metadataOnly: true });
  if (current.limited || current.revision !== baseline.revision || !(await itemSources(round)).every(source => source?.open)) {
    throw new Error("stale");
  }
  assertReady(api);
  if (generation !== workspaceGeneration() || !valid()) throw new Error("stale");
  try { saveRound(round, baseline); }
  catch (error) { throw new Error(error instanceof Error && error.message === "full" ? "full" : "storage", { cause: error }); }
  return { ...payload, attachment: { ...attachment, id: "code_review_batch:" + id,
    meta: { ...meta, roundId: id, diffFingerprint: round.fingerprint } } };
}

const isTracked = (a: AgentDraftAttachment): a is Attachment => a.kind === "code_review_batch" && a.meta.roundId !== undefined;

export async function validateRoundAttachments(attachments: readonly AgentDraftAttachment[], api: CodeReviewPlatform | undefined,
  target: { repoKey: string; worktreePath: string; taskId?: string | null; taskRevision?: number | null; runId: string }) {
  const tracked = attachments.filter(isTracked);
  if (!tracked.length) return;
  if (!api?.reviewRound) throw new Error("scope");
  assertReady(api);
  const version = roundRevision();
  const project = await api.current();
  if (!project || resolveCodeProjectRepoKey(project) !== target.repoKey) throw new Error("scope");
  const rounds = readRounds(true);
  const submitted = tracked.map(a => rounds.find(r => r.id === a.meta.roundId));
  // A queued batch may have outlived a new draft for the same feedback.
  // Reconfirm the entire batch rather than silently changing the reviewed excerpt.
  if (submitted.some(round => !round || supersededItems(round, rounds).size)) throw new Error("stale");
  if (!target.taskId && submitted.some(r => r?.taskId && !r.pull)) {
    const active = (await listAgentTasks(target.repoKey)).filter(task => task.stage !== "done"
      && task.repoKey === target.repoKey && task.deviceWorktreePath
      && worktreePathKey(task.deviceWorktreePath) === worktreePathKey(target.worktreePath));
    if (active.length !== 1 || submitted.some(r => r?.taskId
      && (r.taskId !== active[0].id || r.taskRevision !== active[0].revision))) throw new Error("stale");
  }
  for (const round of submitted) {
    if (round?.pull) {
      await verifyFixEvidence(round.pull, round.items);
      await assertFixBinding(round, round.pull, target.taskId);
    }
    else if (round?.items.some(i => i.external)) throw new Error("stale");
  }
  const before = await api.reviewRound(project.id, { paths: [], metadataOnly: true });
  if (before.limited || !before.head || submitted.some(r => r?.revision !== before.revision)) throw new Error("stale");
  const checkout = await computeWorkspaceDiffFingerprint(target.worktreePath);
  const snapshot = await api.reviewRound(project.id, { paths: [], metadataOnly: true });
  if (!snapshot.head || snapshot.limited || checkout.issue || checkout.fingerprint === "unavailable"
    || !matchesCommit(checkout.headCommit, snapshot.head)) throw new Error("stale");
  for (const attachment of tracked) {
    const { meta } = attachment;
    const round = rounds.find(r => r.id === meta.roundId);
    if (!round || (round.run && !["failed", "stopped"].includes(round.run.state))
      || round.projectKey !== project.key || round.repoKey !== target.repoKey
      || worktreePathKey(round.path) !== worktreePathKey(target.worktreePath)
      || round.reviewKey !== meta.reviewKey || round.path !== meta.worktreePath || round.source !== meta.changesView
      || round.head !== meta.headSha || round.head !== snapshot.head || round.branch !== snapshot.branch
      || round.revision !== snapshot.revision || round.fingerprint !== checkout.fingerprint
      || round.fingerprint !== meta.diffFingerprint || round.excerptHash !== await contentDigest(attachment.excerpt)
      || (target.taskId && round.taskId && (round.taskId !== target.taskId || round.taskRevision !== target.taskRevision))
      || !(await itemSources(round)).every(s => s?.open)) throw new Error("stale");
  }
  assertReady(api);
  if (version !== roundRevision()) throw new Error("stale");
}

export function reportRoundRun(attachments: readonly AgentDraftAttachment[], runId: string, state: RoundRunState) {
  recordRoundRun(attachments.filter(isTracked).map(a => a.meta.roundId!), runId, state);
}

export async function inspectRound(api: CodeReviewPlatform, projectId: string, round: ReviewRound) {
  if (!api.reviewRound) throw new Error("scope");
  const paths = [...new Set([...round.items, ...round.files].map(f => f.path).filter(Boolean))];
  const snapshot = await api.reviewRound(projectId, { previousHead: round.head, paths });
  if (snapshot.branch !== round.branch) throw new Error("scope");
  const proof = snapshot.limited || snapshot.diverged || !round.taskId
    ? undefined : await reviewFingerprint(round.path, snapshot.head).catch(() => undefined);
  return { snapshot, fingerprint: proof };
}

export async function decideItem(api: CodeReviewPlatform, projectId: string, round: ReviewRound,
  snapshot: CodeRoundSnapshot, index: number, kind: NonNullable<RoundItem["decision"]>["kind"], valid: () => boolean) {
  assertReady(api);
  const version = roundRevision();
  const current = await api.reviewRound?.(projectId, { paths: [], metadataOnly: true });
  if (!current || current.limited || snapshot.limited || snapshot.diverged || current.revision !== snapshot.revision
    || current.branch !== round.branch || current.head !== snapshot.head) throw new Error("stale");
  const newer = supersededItems(round, readRounds(true));
  if (!round.run || newer.has(round.items[index].version)) throw new Error("stale");
  const source = (await itemSources(round))[index];
  assertReady(api);
  if (!source || version !== roundRevision() || !valid()) throw new Error("stale");
  const { path, commentId } = round.items[index];
  const lifecycle = kind === "accepted" ? "resolved" : "open";
  const previous = round.items[index].decision;
  if (!updateRound(round.id, saved => {
    if (saved.items[index]?.version !== round.items[index].version
        || saved.items[index]?.decision?.at !== previous?.at || saved.run?.id !== round.run?.id) return false;
    saved.items[index].decision = { kind, revision: current.revision, at: Date.now() };
    return true;
  })) throw new Error("stale");
  try {
    if (round.items[index].external) return; // A local decision cannot resolve a remote thread.
    if (commentId) setLineCommentStatus(round.reviewKey, path, commentId, lifecycle, undefined, true);
    else setReviewNoteLifecycle(round.reviewKey, path, lifecycle);
  } catch {
    updateRound(round.id, saved => { saved.items[index].decision = previous; return true; });
    throw new Error("storage");
  }
}

// Send only the explicitly returned items. When a repair removed an anchor,
// carry the verified file and the human's text without inventing a new line.
export async function returnToAgent(ctx: RoundContext, round: ReviewRound, previous: CodeRoundSnapshot,
  valid: () => boolean, labels: { title: string; lead: string; file: string; note: string }): Promise<CodeReviewAgentHandoffPayload> {
  assertReady(ctx.api);
  const version = roundRevision();
  const snapshot = await ctx.api.reviewRound?.(ctx.projectId, { paths: [...new Set(round.items.map(i => i.path).filter(Boolean))] });
  if (!snapshot || snapshot.limited || snapshot.revision !== previous.revision || snapshot.branch !== round.branch
    || !snapshot.head || previous.diverged || previous.limited) throw new Error("stale");
  const sources = await itemSources(round);
  const newer = supersededItems(round, readRounds(true));
  const byPath = new Map(snapshot.files.map(f => [f.path, f]));
  const items: RoundItem[] = [];
  const lines: string[] = [];
  const returned = round.items.filter(i => i.decision?.kind === "returned" && !newer.has(i.version));
  const evidence = round.pull ? await verifyFixEvidence(round.pull, returned) : undefined;
  for (const [index, item] of round.items.entries()) {
    if (item.decision?.kind !== "returned" || newer.has(item.version)) continue;
    const source = sources[index];
    const file = byPath.get(item.path);
    if (!source?.open || item.decision.revision !== snapshot.revision || (item.path && !file?.digest)) throw new Error("stale");
    if (item.external) {
      items.push({ path: item.path, version: item.version, external: item.external, line: item.line });
      const original = evidence?.get(item.version);
      if (!original) throw new Error("stale");
      lines.push(feedbackExcerpt([{ ...item.external, path: item.path, line: item.line, text: original }]));
      continue;
    }
    const match = source.comment && file?.after.state === "text"
      ? relocateLineComment(source.comment, normalizeReviewText(file.after.text).split("\n")) : undefined;
    const line = match && match.status !== "stale" ? match.line : undefined;
    items.push({ path: item.path, version: item.version, commentId: item.commentId, line });
    lines.push(`- \`${item.path}${line ? ":" + line : ""}\`${!line && source.comment ? " " + labels.file : ""} — ${source.text || labels.note}`);
  }
  if (!items.length) throw new Error("stale");
  const id = newRecoveryId();
  const excerpt = lines.join(round.pull ? "\n\n" : "\n");
  const next: ReviewRound = {
    ...round, id, items, run: undefined, createdAt: Date.now(), head: snapshot.head, revision: snapshot.revision,
    fingerprint: await reviewFingerprint(round.path, snapshot.head), excerptHash: await contentDigest(excerpt),
    files: snapshot.files.map(({ path, digest, dirty }) => ({ path, digest, dirty })),
    source: "local", label: labels.title, base: undefined,
  };
  assertReady(ctx.api);
  const current = await ctx.api.reviewRound?.(ctx.projectId, { paths: [], metadataOnly: true });
  if (!current || current.limited || current.revision !== snapshot.revision || !(await itemSources(next)).every(s => s?.open)
    || !valid() || version !== roundRevision()) throw new Error("stale");
  assertReady(ctx.api);
  try { saveRound(next, snapshot, evidence); }
  catch (error) { throw new Error(error instanceof Error && error.message === "full" ? "full" : "storage", { cause: error }); }
  return {
    attachment: { id: "code_review_batch:" + id, kind: "code_review_batch", title: labels.title,
      excerpt, truncated: false, redactedCount: 0, meta: { roundId: id, reviewKey: next.reviewKey, changesView: next.source,
        comparisonLabel: next.label, worktreePath: next.path, headSha: next.head, diffFingerprint: next.fingerprint,
        commentIds: items.flatMap(i => i.commentId ? [i.commentId] : []),
        filePaths: [...new Set(items.map(i => i.path).filter(Boolean))], staleCount: 0 } },
    prompt: labels.lead + "\n\n" + excerpt, switchToWorkspace: true, worktreePath: next.path,
  };
}

// A draft can be reconstructed after restart without persisting external
// text. Reuse its ID so restoring the draft never creates another round.
export async function restoreFixDraft(ctx: RoundContext, round: ReviewRound, valid: () => boolean,
  lead: string): Promise<CodeReviewAgentHandoffPayload> {
  const { pull, taskId, taskRevision, head, path, branch, items } = round;
  if (!pull || round.run || ctx.projectKey !== round.projectKey || ctx.repoKey !== round.repoKey
    || ctx.taskId !== taskId || ctx.taskRevision !== taskRevision || ctx.branch !== branch
    || worktreePathKey(ctx.path) !== worktreePathKey(path) || ctx.historical) throw new Error("scope");
  const version = roundRevision();
  const evidence = await verifyFixEvidence(pull, items);
  const excerpt = feedbackExcerpt(items.map(i => {
    const text = evidence.get(i.version);
    if (!text || !i.external) throw new Error("stale");
    return { ...i.external, path: i.path, line: i.line, text };
  }));
  await assertFixBinding(round, pull, taskId);
  const snapshot = await ctx.api.reviewRound?.(ctx.projectId, { paths: [], metadataOnly: true });
  const records = readRounds(true);
  if (!snapshot || snapshot.limited || snapshot.diverged || snapshot.head !== head || snapshot.branch !== branch
    || snapshot.revision !== round.revision || !records.some(r => r.id === round.id && !r.run)
    || supersededItems(round, records).size || await contentDigest(excerpt) !== round.excerptHash
    || version !== roundRevision() || !valid()) throw new Error("stale");
  assertReady(ctx.api);
  return {
    attachment: { id: "code_review_batch:" + round.id, kind: "code_review_batch", title: round.label ?? "PR #" + pull.number,
      excerpt, truncated: false, redactedCount: 0, meta: { roundId: round.id, reviewKey: round.reviewKey,
        changesView: round.source, comparisonLabel: round.label, worktreePath: path, headSha: head,
        diffFingerprint: round.fingerprint, commentIds: [], filePaths: [...new Set(items.map(i => i.path).filter(Boolean))],
        staleCount: 0 } },
    prompt: lead + "\n\n" + excerpt, switchToWorkspace: true, worktreePath: path,
  };
}

export function roundError(error: unknown) {
  const reason = error instanceof Error ? error.message : "";
  if (reason === "restricted" || reason === "unsaved" || reason === "scope" || reason === "limited" || reason === "storage" || reason === "full") return reason;
  return "stale" as const;
}
