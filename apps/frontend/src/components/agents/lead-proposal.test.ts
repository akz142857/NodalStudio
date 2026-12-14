import { beforeEach, expect, it, vi } from "vitest";
import { createTranslator } from "../../i18n/messages";
import { batchUpsertWorkspaceRecords, listWorkspaceRecords, type WorkspaceRecord } from "../../platform/workspace-records";
import { cancelAgentCliTurn, computeWorkspaceDiffFingerprint, runAgentCliTurn } from "../../platform/agent-cli-driver";
import { docs, type Root } from "../../platform/docs";
import { Session } from "../docs/session";
import { loadDiscussion, nextProposal, type Discussion } from "./lead-discussion";
import { proposalSchema, verifiedProposal, type Proposal } from "./lead-proposal";
import { checkProposalDocument, checkSavedCopy, firstChange, proposalPath, proposalText, writeProposal } from "./proposal-document";

vi.mock("../../platform/workspace-records", () => ({ listWorkspaceRecords: vi.fn(), batchUpsertWorkspaceRecords: vi.fn() }));
vi.mock("../../platform/agent-cli-driver", () => ({
  runAgentCliTurn: vi.fn(), cancelAgentCliTurn: vi.fn(), computeWorkspaceDiffFingerprint: vi.fn(),
}));
const records = new Map<string, WorkspaceRecord>();
const root = "/main";
const folder: Root = { id: "open", key: "chosen", git: null, path: "/docs", name: null, watching: true };
const baseline = { headCommit: "abc", fingerprint: "base", dirtyFiles: [] };
const lead = { tool: "codex", model: null } as const;
const reviewer = { tool: "claude_code", model: null } as const;
const candidate = {
  title: "Design", goal: "Faster response", scope: "Only list", approach: "Virtualize list",
  checks: [{ id: "AC-01", condition: "P95 below 100ms", method: "Browser trace" }],
  risk: "Retain fallback", delivery: "No additional permissions", decisions: "Preserve filters", focus: "Scaling",
  evidence: "Table.tsx",
};
const pass = { verdict: "pass", evidence: "Checked Table.tsx", issues: [] };
const block = { verdict: "revise", evidence: "No keyboard tests", issues: [
  { severity: "blocker", problem: "Focus lost", evidence: "Keyboard events", recommendation: "Add keyboard test" },
] };
let review: unknown;
const t = createTranslator("en");

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  records.clear();
  review = pass;
  vi.mocked(listWorkspaceRecords).mockImplementation(() => Promise.resolve([...records.values()]));
  vi.mocked(batchUpsertWorkspaceRecords).mockImplementation(rows => {
    for (const row of rows) records.set(row.recordKey, { ...row, workspaceId: "personal" } as WorkspaceRecord);
    return Promise.resolve(rows.length);
  });
  vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue(baseline);
  vi.mocked(cancelAgentCliTurn).mockResolvedValue(true);
  vi.mocked(runAgentCliTurn).mockImplementation(input => Promise.resolve({
    requestId: input.requestId, content: input.prompt.includes("independent reviewer") ? JSON.stringify(review)
      : input.prompt.includes("Draft a concrete") ? JSON.stringify(candidate) : "Discussion only",
    exitCode: 0, providerSessionId: null, completedAt: "now",
  }));
});
function latest(store: Discussion) { return store.snapshot().proposals.at(-1)!; }
async function stage(store: Discussion) { await store.dispatchPlan(latest(store).id); }
async function start() {
  const store = await loadDiscussion("repo", root);
  store.draft("private original transcript");
  store.send("codex", null);
  const turn = store.snapshot().turns[0];
  await store.run(turn.id);
  expect(store.snapshot().proposals).toHaveLength(0);
  store.propose(turn.topic, lead, reviewer);
  store.propose(turn.topic, lead, reviewer);
  expect(store.snapshot().proposals).toHaveLength(1);
  await stage(store);
  expect(latest(store)).toMatchObject({ status: "reviewQueue" });
  return store;
}

it("retries a malformed draft only once, without replaying the user turn or skipping review", async () => {
  const store = await loadDiscussion("repo", root);
  store.draft("Plan a change");
  store.send("codex", null);
  const turn = store.snapshot().turns[0];
  await store.run(turn.id);
  const plan = store.propose(turn.topic, lead, reviewer)!;
  vi.mocked(runAgentCliTurn).mockImplementation(input => Promise.resolve({
    requestId: input.requestId, content: "partial", exitCode: 0, providerSessionId: null, completedAt: "now",
  }));
  await stage(store);
  expect(latest(store).status).toBe("draftQueue");
  expect(latest(store).request).not.toBe(plan.request);
  await stage(store);
  expect(latest(store)).toMatchObject({ status: "failed", error: "invalid" });
  expect(runAgentCliTurn).toHaveBeenCalledTimes(3);
});

it("runs isolated read-only review and checks immutable evidence after restart", async () => {
  const store = await start();
  const state = store.snapshot();
  expect(nextProposal(state.proposals, state.turns, undefined, ["codex"], lead, ["claude_code"])).toBeUndefined();
  expect(nextProposal(state.proposals, state.turns, undefined, [], lead, ["codex"])).toBeUndefined();
  await stage(store);
  const [, [author], [independent]] = vi.mocked(runAgentCliTurn).mock.calls;
  expect(author.requestId).not.toBe(independent.requestId);
  expect(independent.prompt).not.toContain("private original transcript");
  expect(independent).toMatchObject({ tool: "claude_code", discussionOnly: true, sandboxMode: "read_only", cliSandbox: "plan_readonly" });
  expect(independent.orchestration).toBeUndefined();
  expect(independent.providerSessionId).toBeUndefined();
  const plan = latest(await loadDiscussion("repo", root));
  expect(await verifiedProposal(plan)).toBe(true);
  expect(await verifiedProposal({ ...plan, revision: 2 })).toBe(false);
  expect(await verifiedProposal({ ...plan, candidate: { ...candidate, scope: "also payments" } })).toBe(false);
  expect(await verifiedProposal({ ...plan, reviewRequest: plan.request })).toBe(false);
  expect((await loadDiscussion("different", root)).snapshot().proposals).toHaveLength(0);
});

it("supersedes a late result when requirements change", async () => {
  const store = await start();
  let finish: (() => void) | undefined;
  vi.mocked(runAgentCliTurn).mockImplementationOnce(input => new Promise(resolve => {
    finish = () => resolve({ requestId: input.requestId, content: JSON.stringify(pass), completedAt: "now", providerSessionId: null, exitCode: 0 });
  }));
  const pending = stage(store);
  await vi.waitFor(() => expect(finish).toBeDefined());
  const id = latest(store).reviewRequest;
  store.draft("Add mobile checks");
  store.send("codex", null);
  expect(cancelAgentCliTurn).toHaveBeenCalledExactlyOnceWith(id);
  finish?.();
  await pending;
  expect(latest(store).status).toBe("outdated");
  expect(latest(store).review).toBeUndefined();
});

it("revises blockers at most twice with fresh request IDs and findings", async () => {
  review = block;
  const store = await start();
  for (let i = 0; i < 5; i++) await stage(store);
  const plans = store.snapshot().proposals;
  expect(plans.map(p => p.revision)).toEqual([1, 2, 3]);
  expect(plans.map(p => p.status)).toEqual(["blocked", "blocked", "blocked"]);
  expect(new Set(plans.map(p => p.digest)).size).toBe(3);
  expect(new Set(plans.flatMap(p => [p.request, p.reviewRequest])).size).toBe(6);
  expect(vi.mocked(runAgentCliTurn).mock.calls[3][0].prompt).toContain("Focus lost");
});

it("waits for user decisions and rejects contradictory passes", async () => {
  review = { ...block, verdict: "decision", issues: [{ ...block.issues[0], severity: "choice" }] };
  const store = await start();
  await stage(store);
  expect(latest(store).status).toBe("decision");
  review = { ...block, verdict: "pass" };
  store.propose(latest(store).topic, lead, reviewer);
  await stage(store);
  await stage(store);
  expect(latest(store)).toMatchObject({ status: "failed", error: "invalid" });
  expect(latest(store).candidate).toBeDefined();
});

it("rejects stale code and never auto-resumes unfinished reviews", async () => {
  const store = await start();
  expect(latest(await loadDiscussion("repo", root))).toMatchObject({ status: "failed", error: "interrupted" });
  vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({ ...baseline, fingerprint: "other" });
  await stage(store);
  expect(latest(store)).toMatchObject({ status: "failed", error: "baseline" });
  expect(runAgentCliTurn).toHaveBeenCalledTimes(2);
});

function documents() {
  const session = new Session();
  session.root = folder;
  let text = "";
  vi.spyOn(docs, "mkdir").mockResolvedValue();
  vi.spyOn(docs, "save").mockImplementation((_root, _path, contents) => {
    text = contents;
    return Promise.resolve({ version: "disk", text });
  });
  vi.spyOn(docs, "read").mockImplementation(() => Promise.resolve({ version: "disk", text }));
  vi.spyOn(docs, "proposalBaseline").mockResolvedValue(baseline);
  return session;
}

it("publishes only a new file, reads it back, rejects a later edit and keeps chat private", async () => {
  const store = await start();
  await stage(store);
  const plan = latest(store);
  const session = documents();
  const document = await writeProposal(plan, session, folder, root, t, () => store.isCurrent(plan));
  expect(document.path).toBe(`Nodal-Plans/${plan.topic}/v001.md`);
  expect(docs.save).toHaveBeenCalledWith(folder, proposalPath(plan), expect.stringContaining("AC-01"), null);
  expect(vi.mocked(docs.save).mock.calls[0][2]).not.toContain("private original transcript");
  await store.annotate(plan, { document });
  const saved = proposalSchema.parse(latest(store));
  await checkProposalDocument(saved, session, root);
  const historical = { ...saved, status: "outdated" as const };
  await expect(checkSavedCopy(historical, session)).resolves.toMatchObject({ file: document });
  await expect(checkProposalDocument(historical, session, root)).rejects.toThrow("invalid");
  vi.mocked(docs.read).mockResolvedValue({ text: "external edit", version: "disk" });
  await expect(checkProposalDocument(saved, session, root)).rejects.toThrow("conflict");
  await expect(checkSavedCopy(historical, session)).rejects.toThrow("conflict");
  expect(docs.save).toHaveBeenCalledTimes(1);
});

it("preserves the candidate on write conflicts, missing grants or concurrent unrelated changes", async () => {
  const store = await start();
  await stage(store);
  const plan: Proposal = latest(store);
  const session = documents();
  const write = () => writeProposal(plan, session, folder, root, t, () => true);
  vi.mocked(docs.save).mockRejectedValueOnce("exists");
  await expect(write()).rejects.toBe("exists");
  vi.mocked(docs.proposalBaseline).mockResolvedValueOnce({ ...baseline, fingerprint: "changed" });
  await expect(write()).rejects.toThrow("baseline");
  session.root = undefined;
  await expect(write()).rejects.toThrow("conflict");
  expect(latest(store).document).toBeUndefined();
  expect(latest(store).candidate).toEqual(candidate);
});

it("retries the same candidate, carries decisions into the next discussion and never authorizes a task", async () => {
  review = { verdict: "pass" };
  const store = await start();
  await stage(store);
  const failed = latest(store);
  expect(failed.status).toBe("failed");
  review = pass;
  store.retryReview(failed, lead);
  await stage(store);
  const ready = latest(store);
  expect(ready.reviewRequest).not.toBe(failed.reviewRequest);
  expect(ready.digest).toBe(failed.digest);
  expect(await verifiedProposal(ready)).toBe(true);
  store.draft("Can you explain this risk?");
  store.send("codex", null);
  await store.run(store.snapshot().turns.at(-1)!.id);
  const call = vi.mocked(runAgentCliTurn).mock.calls.at(-1)![0];
  expect(call.prompt).toContain(candidate.risk);
  expect(call.prompt).toContain(pass.evidence);
  expect(call.orchestration).toBeUndefined();
  expect(latest(store).status).toBe("outdated");
  expect(proposalText(latest(store), t)).toContain(t("proposal.outdated"));
  expect(await verifiedProposal(latest(store))).toBe(false);
});


it("shows the first external document difference without merging it", () => {
  expect(firstChange("Title\nKeep login", "Title\nRemove login")).toEqual({
    line: 2, before: "Keep login", after: "Remove login",
  });
  expect(firstChange("Title", "Title\nAdded")).toEqual({ line: 2, before: "", after: "Added" });
  expect(firstChange("Title", "Title")).toBeUndefined();
});
