import { EditorState } from "@codemirror/state";
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { computeWorkspaceDiffFingerprint } from "../../platform/agent-cli-driver";
import type { CodeReviewPlatform, CodeRoundSnapshot } from "../../platform/code-review";
import { selectWorkspaceGeneration, workspaceStorage } from "../../platform/workspace-storage";
import type { CodeReviewAgentHandoffPayload } from "../agents/agent-draft-attachments";
import { listAgentTasks } from "./agents/agent-storage";
import type { AgentTaskRecord } from "./agents/agent-types";
import { projectEdits } from "./code-edit-store";
import { addLineComment, deleteLineComment, loadLineComments } from "./code-review-line-comments";
import { listProjectReviewNotes, reviewHistory, saveReviewNote } from "./code-review-notes";
import { branchScopeKey, prReviewKey } from "./code-review-scope";
import {
  decideItem, inspectRound, itemSources, prepareRound, reportRoundRun, returnToAgent, validateRoundAttachments,
  type RoundContext,
} from "./code-review-rounds";
import { roundDelta } from "./code-round-delta";
import { atLocation, baselineVersion, forgetRound, readRounds, roundStoreFailed, runState } from "./code-round-store";

vi.mock("./agents/agent-storage", () => ({ listAgentTasks: vi.fn() }));
vi.mock("../../platform/agent-cli-driver", () => ({ computeWorkspaceDiffFingerprint: vi.fn() }));

const head = "abc1234567".repeat(4);
const base = "def9876543".repeat(4);
const project = { id: "session", key: "tree", repoKey: "repository", name: "shop", git: "ready", baseline: head } as const;
const branch = "feature/billing";
const path = "/private/tmp/shop";
const order = "orders.sql";
const inventory = "inventory.sql";
const anchor = "select id from orders";
const commentText = "Check nulls";
const note = { status: "needsChanges", note: "Add tests", evidence: "ev", at: "2026-12-30T07:00:00Z" } as const;
const target = { worktreePath: "/tmp/shop", repoKey: project.repoKey, taskId: "billing", taskRevision: 3, runId: "one" };
const task: AgentTaskRecord = {
  id: target.taskId, revision: target.taskRevision, repoKey: target.repoKey, stage: "develop", title: "Billing",
  goal: "Fix billing", acceptanceCriteria: "Reject nulls", baseCommit: base, targetCommit: head,
  deviceWorktreePath: path, diffFingerprint: null, isWorktreeSnapshot: false, contextPaths: [],
  createdAt: note.at, updatedAt: note.at,
};
const labels = { title: "Fix again", lead: "Returned", file: "file only", note: "note" };
const checkout = { headCommit: head.slice(0, 7), fingerprint: "tree-v1", dirtyFiles: [inventory] };
const valid = () => true;
const latest = () => readRounds()[0];
function completed({ attachment }: CodeReviewAgentHandoffPayload, id = target.runId) {
  for (const state of ["accepted", "started", "completed"] as const) reportRoundRun([attachment], id, state);
}
const pr = { host: "github.com", owner: "shop", repo: "server", number: 17, baseSha: base, headSha: head };

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.mocked(listAgentTasks).mockReset().mockResolvedValue([task]);
  vi.mocked(computeWorkspaceDiffFingerprint).mockReset().mockResolvedValue(checkout);
  localStorage.clear();
  selectWorkspaceGeneration(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  selectWorkspaceGeneration(null);
});

function fixture(source: "local" | "branch" | "pr" = "branch", filePath = order) {
  const key = source === "pr" ? prReviewKey(project.key, pr)
    : source === "branch" ? branchScopeKey(project.key, "main", branch, head) : project.key;
  const [comment] = addLineComment(key, filePath, 1, commentText, source === "local" ? "worktree" : source, { lineText: anchor });
  saveReviewNote(key, filePath, source === "pr" ? { ...note, evidence: `pr:17:${base}:${head}` } : note);
  const group = { path: filePath, comments: [comment], reviewNote: listProjectReviewNotes(key).find(entry => entry.path === filePath) };
  const snapshot: CodeRoundSnapshot = {
    head, branch, revision: "original", indexRevision: "index", limited: false, diverged: false,
    files: [
      { path: filePath, dirty: false, digest: "order-v1", after: { state: "text", text: anchor } },
      { path: inventory, dirty: true, digest: "stock-v1", after: { state: "text", text: "private stock SQL" } },
    ],
  };
  const read = vi.fn<NonNullable<CodeReviewPlatform["reviewRound"]>>((_, input) =>
    Promise.resolve({ ...snapshot, files: input.metadataOnly ? [] : snapshot.files }));
  const document = () => Promise.resolve({ after: snapshot.files[0].after, before: null, evidence: note.evidence, indexOnly: false });
  const file = vi.fn<CodeReviewPlatform["file"]>(document);
  const branchFile = vi.fn<NonNullable<CodeReviewPlatform["branchFile"]>>(document);
  const api: CodeReviewPlatform = {
    reviewRound: read, current: () => Promise.resolve(project),
    file, branchFile,
    directory: vi.fn(), choose: vi.fn(), changes: vi.fn(),
  };
  const ctx: RoundContext = {
    api, projectId: project.id, projectKey: project.key, repoKey: project.repoKey, branch,
    ...(source === "pr" ? { prKey: key, prHead: head, prEvidence: `pr:17:${base}:${head}` } : {}),
    path, base, indexRevision: snapshot.indexRevision, taskId: target.taskId, taskRevision: target.taskRevision,
  };
  const payload: CodeReviewAgentHandoffPayload = {
    prompt: "Repair these", worktreePath: path,
    attachment: {
      id: "batch", kind: "code_review_batch", title: "Fix", excerpt: note.note + "\n" + commentText,
      truncated: false, redactedCount: 0, meta: {
        reviewKey: key, worktreePath: path, changesView: source, headSha: head,
        commentIds: [comment.id], filePaths: [filePath], staleCount: 0,
      },
    },
  };
  const prepare = (stillValid = valid) => prepareRound(ctx, payload, [group], new Map([[comment.id, 1]]), stillValid);
  const decide = (index: number, kind: "accepted" | "returned" | "reopened", current = snapshot) =>
    decideItem(api, project.id, latest(), current, index, kind, valid);
  return { api, ctx, key, comment, read, file, branchFile, snapshot, prepare, decide };
}

it("tracks only submitted feedback, keeps dirty text in memory, then rechecks each decision and resends only returns", async () => {
  const { api, ctx, key, read, snapshot, prepare, decide } = fixture();
  const draft = await prepare();
  const { attachment } = draft;
  const round = latest();
  expect(attachment.meta).toMatchObject({ roundId: round.id, diffFingerprint: checkout.fingerprint });
  expect(runState(round)).toBe("draft");
  expect(round.items.map(item => item.path)).toEqual([order, order]);
  expect(baselineVersion(round.id, inventory)).toEqual(snapshot.files[1].after);
  const stored = workspaceStorage.getItem("nodalstudio.code-rounds.v1");
  expect(stored).toContain(round.id);
  expect(stored).not.toMatch(/private stock SQL|Check nulls|Add tests|select id|Repair these/);
  await validateRoundAttachments([attachment], api, target);
  reportRoundRun([], target.runId, "accepted");
  expect(latest().run).toBeUndefined();
  completed(draft);
  expect(runState(latest())).toBe("completed");
  expect((await itemSources(round)).map(source => source?.open)).toEqual([true, true]);
  snapshot.revision = "after-fix";
  snapshot.files[0] = {
    path: order, dirty: true, digest: "order-v2", after: { state: "text", text: "-- explain\n" + anchor },
    beforeDigest: "order-v1", before: { state: "text", text: anchor },
  };
  snapshot.files.push({
    path: "extra.sql", dirty: true, digest: "new", beforeDigest: "missing",
    before: { state: "missing" }, after: { state: "text", text: "select true" },
  });
  vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({ ...checkout, fingerprint: "tree-v2" });
  const inspection = await inspectRound(api, project.id, latest());
  expect(read).toHaveBeenLastCalledWith(project.id, { previousHead: head, paths: [order, inventory] });
  expect(inspection.fingerprint).toBe("tree-v2");
  expect(roundDelta(round, inspection.snapshot)).toMatchObject([
    { path: order, status: "changed", related: true, before: { text: anchor } },
    { path: "extra.sql", status: "changed", related: false, before: { state: "missing" } },
  ]);
  await decide(0, "accepted");
  expect(reviewHistory(key, order).at(-1)?.lifecycle).toBe("resolved");
  await decide(1, "returned");
  const next = await returnToAgent(ctx, latest(), inspection.snapshot, valid, labels);
  expect(next.attachment.excerpt).toContain("orders.sql:2");
  expect(next.attachment.excerpt).not.toContain(note.note);
  expect(next.attachment.meta).toMatchObject({ changesView: "local", diffFingerprint: "tree-v2", reviewKey: key });
  expect(latest().id).not.toBe(round.id);
  expect(latest().items).toHaveLength(1);
  expect(latest().run).toBeUndefined();
  await validateRoundAttachments([next.attachment], api, { ...target, runId: "two" });
  completed(next, "two");
  await decide(0, "accepted");
  expect(loadLineComments(key, order)).toHaveLength(0);
  await decide(0, "reopened");
  expect(loadLineComments(key, order)).toHaveLength(1);
  expect(latest().items[0].decision).toMatchObject({ kind: "reopened", revision: "after-fix" });
});

it("reports only the active run, rejects concurrent submission and ignores late receipts from a failed attempt", async () => {
  const { api, prepare } = fixture();
  const { attachment } = await prepare();
  const batch = [attachment];
  reportRoundRun(batch, "one", "started");
  expect(runState(latest())).toBe("draft");
  reportRoundRun(batch, "one", "accepted");
  await expect(validateRoundAttachments(batch, api, target)).rejects.toThrow("stale");
  reportRoundRun(batch, "one", "failed");
  await validateRoundAttachments(batch, api, { ...target, runId: "two" });
  reportRoundRun(batch, "two", "accepted");
  reportRoundRun(batch, "one", "completed");
  expect(latest().run).toMatchObject({ id: "two", state: "accepted" });
  reportRoundRun(batch, "two", "stopped");
  reportRoundRun(batch, "two", "started");
  expect(runState(latest())).toBe("stopped");
  forgetRound(latest().id);
  reportRoundRun(batch, "two", "completed");
  expect(readRounds()).toEqual([]);
  await expect(validateRoundAttachments(batch, api, target)).rejects.toThrow("stale");
});

it("rejects an incorrect checkout, task, edited excerpt, new index version, and an unverified workspace", async () => {
  const { api, ctx, snapshot, prepare } = fixture();
  const { attachment } = await prepare();
  expect(atLocation(latest(), { ...ctx, branch: "other" })).toBe(false);
  expect(atLocation(latest(), { ...ctx, projectKey: "other" })).toBe(false);
  for (const changed of [{ repoKey: "foreign" }, { worktreePath: "/tmp/other" }, { taskId: "different" }, { taskRevision: 4 }]) {
    await expect(validateRoundAttachments([attachment], api, { ...target, ...changed })).rejects.toThrow();
  }
  await expect(validateRoundAttachments([{ ...attachment, excerpt: "edited" }], api, target)).rejects.toThrow("stale");
  snapshot.revision = "index-only change";
  await expect(validateRoundAttachments([attachment], api, target)).rejects.toThrow("stale");
  snapshot.revision = "original";
  vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({ ...checkout, fingerprint: "unavailable" });
  await expect(validateRoundAttachments([attachment], api, target)).rejects.toThrow("stale");
  expect((await inspectRound(api, project.id, latest())).fingerprint).toBeUndefined();
  snapshot.branch = "other";
  await expect(inspectRound(api, project.id, latest())).rejects.toThrow("scope");
});

it("isolates PR revisions and refuses to relabel the old batch after switching PRs", async () => {
  const { api, ctx, snapshot, prepare } = fixture("pr");
  const { attachment } = await prepare();
  ctx.prHead = base;
  await expect(prepare()).rejects.toThrow("scope");
  ctx.prHead = head;
  ctx.prEvidence = `pr:18:${base}:${head}`;
  await expect(prepare()).rejects.toThrow("stale");
  ctx.prEvidence = `pr:17:${base}:${head}`;
  for (const other of [{ number: 18 }, { owner: "elsewhere" }, { headSha: base }, { baseSha: head }]) {
    const changed = { ...attachment, meta: { ...attachment.meta, reviewKey: prReviewKey(project.key, { ...pr, ...other }) } };
    await expect(validateRoundAttachments([changed], api, target)).rejects.toThrow("stale");
  }
  snapshot.head = base;
  await expect(prepare()).rejects.toThrow("stale");
  expect(readRounds()).toHaveLength(1);
});

it("refuses a stale snapshot before creating a draft or recording a decision", async () => {
  const { prepare, read, snapshot, key, decide } = fixture();
  read.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ ...snapshot, revision: "moved" });
  await expect(prepare()).rejects.toThrow("stale");
  await expect(prepare(() => false)).rejects.toThrow("stale");
  snapshot.files[0].dirty = true;
  await expect(prepare()).rejects.toThrow("scope");
  snapshot.files[0].dirty = false;
  snapshot.limited = true;
  await expect(prepare()).rejects.toThrow("limited");
  expect(readRounds()).toEqual([]);
  snapshot.limited = false;
  completed(await prepare());
  for (const mismatch of [{ limited: true }, { diverged: true }, { revision: "old" }]) {
    await expect(decide(1, "accepted", { ...snapshot, ...mismatch })).rejects.toThrow("stale");
  }
  expect(latest().items[1].decision).toBeUndefined();
  expect(loadLineComments(key, order)).toHaveLength(1);
});

it("does not close a replacement note or comment with the same path, line and visible text", async () => {
  const { key, prepare, decide, comment, api } = fixture();
  const draft = await prepare();
  saveReviewNote(key, order, { ...note, evidence: "revised" });
  deleteLineComment(key, order, comment.id);
  const [replacement] = addLineComment(key, order, 1, commentText, "branch", { lineText: anchor });
  await expect(validateRoundAttachments([draft.attachment], api, target)).rejects.toThrow("stale");
  completed(draft);
  await expect(decide(0, "accepted")).rejects.toThrow("stale");
  await expect(decide(1, "accepted")).rejects.toThrow("stale");
  expect(reviewHistory(key, order).at(-1)?.lifecycle).toBe("open");
  expect(loadLineComments(key, order)).toEqual([replacement]);
});

it("uses a file reference if the old line disappeared and rejects returns after a second edit", async () => {
  const { ctx, prepare, decide, snapshot } = fixture("local");
  completed(await prepare());
  snapshot.files[0].after = { state: "text", text: "select total from orders" };
  snapshot.revision = "fixed";
  await decide(1, "returned");
  const round = latest();
  snapshot.revision = "later";
  await expect(returnToAgent(ctx, round, snapshot, valid, labels)).rejects.toThrow("stale");
  snapshot.revision = "fixed";
  const again = await returnToAgent(ctx, round, snapshot, valid, labels);
  expect(again.attachment.excerpt).toContain("`orders.sql` file only");
  expect(again.attachment.excerpt).not.toContain("orders.sql:1");
});

it("clears retained source on reset and never republishes an in-flight draft or receipt into the new generation", async () => {
  const { prepare, api, snapshot, read } = fixture();
  const { attachment } = await prepare();
  const prior = latest();
  expect(baselineVersion(prior.id, inventory)).toBeDefined();
  read.mockResolvedValueOnce(snapshot).mockImplementationOnce(() => {
    selectWorkspaceGeneration("next");
    return Promise.resolve(snapshot);
  });
  await expect(prepare()).rejects.toThrow("stale");
  expect(() => reportRoundRun([attachment], "one", "accepted")).toThrow("stale");
  expect(baselineVersion(prior.id, inventory)).toBeUndefined();
  expect(readRounds()).toEqual([]);
  await expect(validateRoundAttachments([attachment], api, target)).rejects.toThrow("stale");
});

it("checks for unsaved edits again at dispatch and before human acceptance", async () => {
  const { api, prepare, decide } = fixture();
  const { attachment } = await prepare();
  projectEdits(api, project.key).change(order, "initial", EditorState.create().doc, EditorState.create({ doc: "draft" }));
  await expect(prepare()).rejects.toThrow("unsaved");
  await expect(validateRoundAttachments([attachment], api, target)).rejects.toThrow("unsaved");
  await expect(decide(1, "accepted")).rejects.toThrow("unsaved");
});

it("surfaces a full storage failure and rolls back the decision if only the source write fails", async () => {
  const { prepare, decide, key } = fixture();
  const set = workspaceStorage.setItem.bind(workspaceStorage);
  const writer = vi.spyOn(workspaceStorage, "setItem");
  const quota = () => { throw new DOMException("quota", "QuotaExceededError"); };
  writer.mockImplementationOnce(quota);
  await expect(prepare()).rejects.toThrow("storage");
  expect(readRounds()).toEqual([]);
  expect(roundStoreFailed()).toBe(true);
  completed(await prepare());
  expect(roundStoreFailed()).toBe(false);
  writer.mockImplementation((k, value) => k.startsWith("nodalstudio:code-review:") ? quota() : set(k, value));
  for (const index of [0, 1]) {
    await expect(decide(index, "accepted")).rejects.toThrow("storage");
    expect(latest().items[index].decision).toBeUndefined();
  }
  expect(loadLineComments(key, order)).toHaveLength(1);
  expect(reviewHistory(key, order).at(-1)?.lifecycle).toBe("open");
});

it("rechecks the originally linked task when dispatching from an unbound chat", async () => {
  const { api, prepare } = fixture();
  const { attachment } = await prepare();
  const chat = { ...target, taskId: null, taskRevision: null };
  await validateRoundAttachments([attachment], api, chat);
  for (const tasks of [[], [{ ...task, revision: 4 }], [{ ...task, deviceWorktreePath: "/tmp/unrelated" }]]) {
    vi.mocked(listAgentTasks).mockResolvedValue(tasks);
    await expect(validateRoundAttachments([attachment], api, chat)).rejects.toThrow();
  }
});

it("does not create a follow-up draft if disk or the returned comment changes while computing the fingerprint", async () => {
  const { ctx, key, comment, snapshot, prepare, decide } = fixture();
  completed(await prepare());
  await decide(1, "returned");
  const previous = { ...snapshot };
  for (const change of [() => { snapshot.revision = "later"; }, () => deleteLineComment(key, order, comment.id)]) {
    snapshot.revision = previous.revision;
    vi.mocked(computeWorkspaceDiffFingerprint).mockImplementationOnce(() => {
      change();
      return Promise.resolve(checkout);
    });
    await expect(returnToAgent(ctx, latest(), previous, valid, labels)).rejects.toThrow("stale");
    expect(readRounds()).toHaveLength(1);
  }
});

it("keeps pending drafts at the limit and only evicts their old in-memory source copies", async () => {
  const { prepare } = fixture();
  const { attachment } = await prepare();
  for (let i = 1; i < 12; i++) await prepare();
  await expect(prepare()).rejects.toThrow("full");
  const firstId = attachment.meta.roundId;
  expect(baselineVersion(firstId, inventory)).toBeUndefined();
  expect(baselineVersion(latest().id, inventory)?.state).toBe("text");
  expect(readRounds()).toHaveLength(12);
  expect(readRounds().at(-1)?.id).toBe(firstId);
});

it("restores review metadata on reload, but never substitutes a HEAD blob for the unsaved starting version", async () => {
  const { snapshot, prepare } = fixture("local");
  snapshot.files[0].dirty = true;
  const draft = await prepare();
  reportRoundRun([draft.attachment], "one", "accepted");
  const id = latest().id;
  selectWorkspaceGeneration(null);
  expect(latest().id).toBe(id);
  expect(runState(latest())).toBe("uncertain");
  snapshot.files[0] = {
    path: order, dirty: false, digest: "head-version", beforeDigest: "head-version",
    before: { state: "text", text: "old commit" }, after: { state: "text", text: "old commit" },
  };
  const [row] = roundDelta(latest(), snapshot);
  expect(row.status).toBe("changed");
  expect(row.before).toBeUndefined();
  snapshot.files = [];
  expect(roundDelta(latest(), snapshot).every(entry => entry.status === "unknown")).toBe(true);
});

it("checks the file note against its original layer and the current disk even when the line still matches", async () => {
  const staged = fixture("local");
  staged.file.mockResolvedValueOnce({
    after: { state: "text", text: "wrong content" }, before: null, evidence: note.evidence, indexOnly: true,
  });
  await expect(staged.prepare()).rejects.toThrow("stale");
  const committed = fixture("branch");
  committed.branchFile.mockResolvedValueOnce({
    after: { state: "text", text: anchor }, before: null, evidence: "another version", indexOnly: false,
  });
  await expect(committed.prepare()).rejects.toThrow("stale");
  expect(readRounds()).toHaveLength(0);
});

it("preserves the stored rounds when reading fails or a newer record cannot be decoded", async () => {
  const { prepare } = fixture();
  const key = "nodalstudio.code-rounds.v1";
  await prepare();
  const original = workspaceStorage.getItem(key);
  const read = workspaceStorage.getItem.bind(workspaceStorage);
  const spy = vi.spyOn(workspaceStorage, "getItem").mockImplementation(k => {
    if (k === key) throw new Error("temporarily unavailable");
    return read(k);
  });
  await expect(prepare()).rejects.toThrow("storage");
  spy.mockRestore();
  expect(read(key)).toBe(original);
  workspaceStorage.setItem(key, "broken");
  await expect(prepare()).rejects.toThrow("storage");
  expect(read(key)).toBe("broken");
});

it("claims the entire attachment batch once, aborting before launch on a missing record or quota failure", async () => {
  const { prepare } = fixture();
  const { attachment } = await prepare();
  const other = { ...attachment, meta: { ...attachment.meta, roundId: "absent" } };
  expect(() => reportRoundRun([attachment, other], "first", "accepted")).toThrow("stale");
  expect(latest().run).toBeUndefined();
  vi.spyOn(workspaceStorage, "setItem").mockImplementationOnce(() => { throw new Error("quota"); });
  expect(() => reportRoundRun([attachment], "first", "accepted")).toThrow("storage");
  expect(latest().run).toBeUndefined();
  reportRoundRun([attachment], "second", "accepted");
  expect(() => reportRoundRun([attachment], "third", "accepted")).toThrow("stale");
  vi.spyOn(workspaceStorage, "setItem").mockImplementationOnce(() => { throw new Error("quota"); });
  reportRoundRun([attachment], "second", "completed");
  expect(runState(latest())).toBe("uncertain");
});

it("prevents history from reopening or resolving an item that was sent back in a newer round", async () => {
  const { api, ctx, snapshot, prepare, decide } = fixture();
  completed(await prepare());
  await decide(1, "returned");
  const older = latest();
  await returnToAgent(ctx, older, snapshot, valid, labels);
  await expect(decideItem(api, project.id, older, snapshot, 1, "accepted", valid)).rejects.toThrow("stale");
  await decideItem(api, project.id, older, snapshot, 0, "accepted", valid);
  expect(readRounds()[1].items[0].decision?.kind).toBe("accepted");
});

it("shows an unconfirmed outcome if storage cannot be read as the run ends", async () => {
  const { prepare } = fixture();
  const { attachment } = await prepare();
  reportRoundRun([attachment], "one", "accepted");
  vi.spyOn(workspaceStorage, "getItem").mockImplementationOnce(() => { throw new Error("unavailable"); });
  reportRoundRun([attachment], "one", "completed");
  expect(runState(latest())).toBe("uncertain");
  expect(roundStoreFailed()).toBe(true);
});

it("keeps identical PR notes on different paths independent across rounds", async () => {
  const { api, key, snapshot, prepare } = fixture("pr");
  completed(await prepare());
  const older = latest();
  await fixture("pr", "another.sql").prepare();
  await decideItem(api, project.id, older, snapshot, 0, "accepted", valid);
  expect(reviewHistory(key, order).at(-1)?.lifecycle).toBe("resolved");
  expect(reviewHistory(key, "another.sql").at(-1)?.lifecycle).toBe("open");
});
