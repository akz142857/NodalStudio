import { beforeEach, expect, it, vi } from "vitest";
import { createTranslator } from "../../i18n/messages";
import { batchUpsertWorkspaceRecords, listWorkspaceRecords, type WorkspaceRecord } from "../../platform/workspace-records";
import { cancelAgentCliTurn, computeWorkspaceDiffFingerprint, runAgentCliTurn } from "../../platform/agent-cli-driver";
import { docs, type Root } from "../../platform/docs";
import { Session } from "../docs/session";
import { loadDiscussion, nextProposal, type Discussion } from "./lead-discussion";
import {
  authorPrompt, buildRequirementSnapshot, clearLocalRequirementSnapshots, ensureLocalRequirementSnapshot,
  getLocalRequirementSnapshot, isSameModelReviewDowngrade, localRequirementSnapshotCount,
  MAX_LOCAL_REQUIREMENT_SNAPSHOTS, proposalSchema, publicText, setLocalRequirementSnapshot,
  validateReviewCoverage, verifiedProposal, type Proposal,
} from "./lead-proposal";
import { canonicalJsonDigest, canonicalJsonString } from "./canonical-json";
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
const pass = {
  verdict: "pass",
  evidence: "Checked Table.tsx",
  issues: [],
  checkedCriteria: [{ id: "AC-01", status: "pass" }],
};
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

it("preserves tail delivery limits beyond 3000 chars and early constraints across >13 turns", async () => {
  const store = await loadDiscussion("repo", root);
  store.draft("首轮约束：保留原有登录行为，不要修改登录页，AC-01 必须通过");
  store.send("codex", null);
  await store.run(store.snapshot().turns[0].id);

  for (let i = 1; i <= 13; i++) {
    store.draft(`第 ${i} 轮讨论细节 ${"x".repeat(120)}`);
    store.send("codex", null);
    await store.run(store.snapshot().turns.at(-1)!.id);
  }

  const longPrompt = `${"需求背景说明 ".repeat(550)}，最后补充硬约束：只改导出模块，不提交，不推送。`;
  expect(longPrompt.length).toBeGreaterThan(3200);
  store.draft(longPrompt);
  store.send("codex", null);
  await store.run(store.snapshot().turns.at(-1)!.id);

  const topic = store.snapshot().turns[0].topic;
  const plan = store.propose(topic, lead, reviewer)!;
  const prompt = authorPrompt(plan, store.snapshot().turns);
  expect(prompt).toContain("保留原有登录行为");
  expect(prompt).toContain("不要修改登录页");
  expect(prompt).toContain("不提交");
  expect(prompt).toContain("不推送");
  expect(prompt).toContain("AC-01");

  const snap = await buildRequirementSnapshot(topic, store.snapshot().turns, "codex");
  expect(snap.deliveryLimits.some(line => line.includes("不提交"))).toBe(true);
  expect(snap.preserveBehaviors.some(line => line.includes("保留原有登录行为"))).toBe(true);
  expect(snap.exclusions.some(line => line.includes("不要修改登录页"))).toBe(true);
  expect(snap.digest).toMatch(/^[a-f0-9]{64}$/);
});

it("allows proposing after a Lead engine switch without throwing invalid or leaking raw transcripts", async () => {
  const store = await loadDiscussion("repo", root);
  store.draft("Codex 原始口述内容，保留现有筛选逻辑，不提交代码");
  store.send("codex", null);
  await store.run(store.snapshot().turns[0].id);

  const topic = store.snapshot().turns[0].topic;
  const switchedAuthor = { tool: "claude_code" as const, model: null };
  const plan = store.propose(topic, switchedAuthor, lead);
  expect(plan).toBeDefined();

  const prompt = authorPrompt(plan!, store.snapshot().turns);
  expect(prompt).not.toContain("Codex 原始口述内容");
  // Without explicit cross-engine sharing consent, raw fragments are withheld and flagged in gaps.
  expect(prompt).not.toContain("保留现有筛选逻辑");
  expect(prompt).toContain("withheld for cross-engine isolation");
});

it("preserves middle-segment key requirements and reports truncation gaps on oversized prompts", async () => {
  vi.mocked(runAgentCliTurn).mockImplementationOnce(input => Promise.resolve({
    requestId: input.requestId, providerSessionId: null, exitCode: 0, content: "ok", completedAt: "now",
  }));
  const store = await loadDiscussion("repo", root);
  const longMiddlePrompt = `${"a".repeat(2150)}。输出文件名定为 AUDIT_RESULTS.csv。${"z".repeat(1340)}`;
  store.draft(longMiddlePrompt);
  store.send("codex", null);
  await store.run(store.snapshot().turns[0].id);

  const topic = store.snapshot().turns[0].topic;
  const turns = store.snapshot().turns;
  const plan = store.propose(topic, lead, lead);
  expect(plan).toBeDefined();
  const snapshot = await buildRequirementSnapshot(topic, turns, "codex");
  expect(snapshot.keyRequirements.some(item => item.includes("AUDIT_RESULTS.csv"))).toBe(true);
  expect(snapshot.gaps.length).toBeGreaterThan(0);
  expect(snapshot.blockingGaps).toContain("middle_truncated");

  const prompt = authorPrompt(plan!, turns, undefined, false, snapshot);
  expect(prompt).toContain("AUDIT_RESULTS.csv");
  expect(prompt).toContain("exceeded inline excerpt budget");

  // 1. Candidate omitting required filename AUDIT_RESULTS.csv is blocked across all finite auto-revision rounds (0..2).
  for (let round = 0; round <= 2; round += 1) {
    await stage(store);
    await stage(store);
    const evaluated = store.snapshot().proposals[round];
    expect(evaluated.round).toBe(round);
    expect(evaluated.status).toBe("blocked");
    expect(evaluated.review?.issues.some(i => i.problem.includes("AUDIT_RESULTS.csv"))).toBe(true);
    expect(await verifiedProposal(evaluated)).toBe(false);
    if (round < 2) {
      expect(latest(store).status).toBe("draftQueue");
      expect(latest(store).round).toBe(round + 1);
    }
  }
  expect(store.snapshot().proposals).toHaveLength(3);
  expect(latest(store).status).toBe("blocked");
  expect(latest(store).round).toBe(2);
  expect(latest(store).review?.issues.some(i => i.problem.includes("AUDIT_RESULTS.csv"))).toBe(true);
  expect(await verifiedProposal(latest(store))).toBe(false);

  // 2. Even when AUDIT_RESULTS.csv is included, blocking middle_truncated gap forces decision until acknowledged.
  vi.mocked(runAgentCliTurn).mockImplementation(input => Promise.resolve({
    requestId: input.requestId,
    content: input.prompt.includes("independent reviewer")
      ? JSON.stringify(pass)
      : JSON.stringify({ ...candidate, delivery: "Output file AUDIT_RESULTS.csv, no commit" }),
    exitCode: 0, providerSessionId: null, completedAt: "now",
  }));
  store.propose(topic, lead, lead);
  await stage(store);
  await stage(store);
  expect(latest(store).status).toBe("decision");
  expect(latest(store).blockingGaps).toContain("middle_truncated");
  expect(await verifiedProposal(latest(store))).toBe(false);

  // 3. After explicit acknowledgement of truncation, a new revision passes cleanly.
  await store.acknowledgeTruncation(topic, [turns[0].id]);
  store.propose(topic, lead, lead);
  await stage(store);
  await stage(store);
  expect(latest(store).status).toBe("passed");
  expect(latest(store).blockingGaps).toBeUndefined();
  expect(await verifiedProposal(latest(store))).toBe(true);
});

it("preserves a passed proposal across three read-only progress queries and invalidates it on requirement change", async () => {
  const store = await start();
  await stage(store);
  const approved = latest(store);
  expect(approved.status).toBe("passed");

  for (const query of ["现在进展如何？", "做到哪一步了？", "为什么还在等？"]) {
    store.draft(query);
    store.send("codex", null);
    await store.run(store.snapshot().turns.at(-1)!.id);
    expect(latest(store).id).toBe(approved.id);
    expect(latest(store).status).toBe("passed");
    expect(store.isCurrent(approved)).toBe(true);
  }

  // A new requirement after three progress queries MUST invalidate the prior approval.
  store.draft("新增约束：同时支持按日期过滤导出结果，并满足 AC-02");
  store.send("codex", null);
  await store.run(store.snapshot().turns.at(-1)!.id);
  expect(store.isCurrent(approved)).toBe(false);
});

it("publicText avoids false positives on technical descriptions while blocking secrets and personal paths", () => {
  expect(() => publicText({
    approach: "Verify token: bearer format and password: hashed with argon2 in src/auth/token.ts",
    delivery: "Read api_key: from environment variable",
  }, "/repo")).not.toThrow();

  expect(() => publicText({ evidence: "/Users/alice/secret/project/file.ts" }, "/repo")).toThrow("private");
  expect(() => publicText({ evidence: "api_key=sk-1234567890abcdefghij" }, "/repo")).toThrow("private");
  expect(() => publicText({ evidence: "token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456" }, "/repo")).toThrow("private");
  expect(() => publicText({ evidence: "-----BEGIN RSA PRIVATE KEY-----" }, "/repo")).toThrow("private");
});

it("matches the shared Rust canonical JSON vector and flags same-model downgrade", async () => {
  const unordered = {
    topic: "e5f2f615-9db4-40db-aed2-3c4b4b147f9b",
    revision: 1,
    options: {
      collaboration: {
        reviewer: { model: "gpt-5.4", engine: "codex" },
        developer: { model: null, engine: "antigravity" },
      },
      budget: 2,
    },
    notes: "保留筛选\n不提交",
  };
  const expectedWire = "{\"notes\":\"保留筛选\\n不提交\",\"options\":{\"budget\":2,\"collaboration\":{\"developer\":{\"engine\":\"antigravity\",\"model\":null},\"reviewer\":{\"engine\":\"codex\",\"model\":\"gpt-5.4\"}}},\"revision\":1,\"topic\":\"e5f2f615-9db4-40db-aed2-3c4b4b147f9b\"}";
  expect(canonicalJsonString(unordered)).toBe(expectedWire);
  expect(await canonicalJsonDigest(unordered)).toMatch(/^[a-f0-9]{64}$/);
  expect(isSameModelReviewDowngrade({ tool: "codex", model: null }, { tool: "codex", model: null })).toBe(true);
  expect(isSameModelReviewDowngrade({ tool: "codex", model: "gpt-5.4" }, { tool: "codex", model: "o3" })).toBe(false);
  expect(isSameModelReviewDowngrade({ tool: "codex", model: null }, { tool: "claude_code", model: null })).toBe(false);

  // Numeric-looking keys ("10" < "2" in UTF-8) and non-BMP emoji vs U+E000 must match Rust sanitize.rs.
  const edgeKeys = {
    "2": "two",
    "10": "ten",
    "0": "zero",
    "😀": "emoji",
    "\uE000": "pua",
    a: "alpha",
  };
  expect(canonicalJsonString(edgeKeys)).toBe("{\"0\":\"zero\",\"10\":\"ten\",\"2\":\"two\",\"a\":\"alpha\",\"\uE000\":\"pua\",\"😀\":\"emoji\"}");

  // Reviewer coverage verification rejects missing checkedCriteria, extra unknown IDs,
  // duplicate IDs, omitted required AC IDs, and omitted required deliverable filenames.
  const checks = [{ id: "AC-01" }, { id: "AC-02" }];
  expect(validateReviewCoverage(checks, {
    verdict: "pass",
    evidence: "verified",
    issues: [],
    checkedCriteria: [{ id: "AC-01", status: "pass" }, { id: "AC-02", status: "pass" }],
  }, ["AC-01", "AC-02"])).toEqual({ ok: true });
  // Missing checkedCriteria MUST be rejected on pass.
  expect(validateReviewCoverage(checks, {
    verdict: "pass",
    evidence: "verified",
    issues: [],
  }).ok).toBe(false);
  // Extra unknown/hallucinated criterion ID MUST be rejected.
  expect(validateReviewCoverage([{ id: "AC-01" }], {
    verdict: "pass",
    evidence: "verified",
    issues: [],
    checkedCriteria: [{ id: "AC-01", status: "pass" }, { id: "AC-99", status: "pass" }],
  }).ok).toBe(false);
  // Missing required acceptance ID from user prompt MUST be rejected.
  expect(validateReviewCoverage([{ id: "AC-01" }], {
    verdict: "pass",
    evidence: "verified",
    issues: [],
    checkedCriteria: [{ id: "AC-01", status: "pass" }],
  }, ["AC-01", "AC-02"]).ok).toBe(false);
  // Uncovered candidate check MUST be rejected.
  expect(validateReviewCoverage(checks, {
    verdict: "pass",
    evidence: "verified",
    issues: [],
    checkedCriteria: [{ id: "AC-01", status: "pass" }],
  }).ok).toBe(false);
  // Duplicate checkedCriteria ID MUST be rejected.
  expect(validateReviewCoverage(checks, {
    verdict: "pass",
    evidence: "verified",
    issues: [],
    checkedCriteria: [{ id: "AC-01", status: "pass" }, { id: "AC-01", status: "pass" }],
  }).ok).toBe(false);
  // Missing required deliverable filename from keyRequirements MUST be rejected.
  expect(validateReviewCoverage([{ id: "AC-01" }], {
    verdict: "pass",
    evidence: "verified",
    issues: [],
    checkedCriteria: [{ id: "AC-01", status: "pass" }],
  }, {
    acceptanceIds: ["AC-01"],
    keyRequirements: ["输出文件名定为 AUDIT_RESULTS.csv"],
    candidateText: "Title: Export\nGoal: Generic export without filename",
  }).ok).toBe(false);
});

it("binds requirementDigest into proposalDigest, strips raw snapshot from synced records, and gates cross-engine sharing", async () => {
  const store = await loadDiscussion("repo", root);
  store.draft("Codex 私有原文，保留现有筛选逻辑，不提交代码");
  store.send("codex", null);
  await store.run(store.snapshot().turns[0].id);

  const topic = store.snapshot().turns[0].topic;
  const switchedAuthor = { tool: "claude_code" as const, model: null };
  store.propose(topic, switchedAuthor, lead);
  await stage(store);
  await stage(store);

  // Without explicit cross-engine sharing consent, blocking gap prevents approval.
  const blocked = latest(store);
  expect(blocked.status).toBe("decision");
  expect(blocked.blockingGaps).toContain("cross_engine_withheld");
  expect(await verifiedProposal(blocked)).toBe(false);

  // Persisted workspace_records MUST NOT contain raw user prompt snapshots.
  const storedProposalJson = records.get(blocked.id)?.payloadJson ?? "";
  expect(storedProposalJson).not.toContain("requirementSnapshot");
  expect(storedProposalJson).not.toContain("Codex 私有原文");

  // Explicit desktop authorization shares sanitized constraints (advisory gap only) and allows passing.
  await store.authorizeCrossEngineShare(topic, [store.snapshot().turns[0].id]);
  store.propose(topic, switchedAuthor, lead);
  await stage(store);
  await stage(store);
  const passed = latest(store);
  expect(passed.status).toBe("passed");
  expect(passed.blockingGaps).toBeUndefined();
  expect(passed.advisoryGaps).toContain("cross_engine_shared_summary");
  expect(passed.requirementDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(await verifiedProposal(passed)).toBe(true);

  // Swapping or stripping requirementDigest on a v2 proposal breaks verification.
  expect(await verifiedProposal({ ...passed, requirementDigest: "0".repeat(64) })).toBe(false);
  const stripped = { ...passed };
  delete stripped.requirementDigest;
  expect(await verifiedProposal(stripped)).toBe(false);
});

it("retains head/middle/tail constraints across 14 turns after cross-engine share and blocks omitted required AC", async () => {
  const store = await loadDiscussion("repo", root);
  const prompts = [
    "首轮约束：必须满足 AC-01 保留现有筛选逻辑",
    ...Array.from({ length: 11 }, (_, idx) => `第 ${idx + 2} 轮补充细节：字段对齐检查 ${idx + 2}`),
    "中段要求：导出文件名为 REPORT_SUMMARY.csv 且满足 AC-02",
    "尾轮约束：仅修改导出模块，不要提交代码",
  ];
  for (const text of prompts) {
    store.draft(text);
    store.send("codex", null);
    await store.run(store.snapshot().turns.at(-1)!.id);
  }
  const turns = store.snapshot().turns;
  expect(turns).toHaveLength(14);
  const topic = turns[0].topic;
  const switchedAuthor = { tool: "claude_code" as const, model: null };

  // Explicitly authorize cross-engine sharing across all 14 Codex turns.
  await store.authorizeCrossEngineShare(topic, turns.map(turn => turn.id));
  const snapshot = await buildRequirementSnapshot(topic, store.snapshot().turns, switchedAuthor.tool);
  expect(snapshot.blockingGaps).toHaveLength(0);
  expect(snapshot.acceptanceIds).toEqual(expect.arrayContaining(["AC-01", "AC-02"]));
  expect(snapshot.deliveryLimits.some(line => line.includes("不要提交代码"))).toBe(true);

  // Deliberately omit AC-02 from candidate checks even though reviewer reports pass -> MUST block.
  vi.mocked(runAgentCliTurn).mockImplementation(input => Promise.resolve({
    requestId: input.requestId,
    content: input.prompt.includes("independent reviewer")
      ? JSON.stringify({
        verdict: "pass",
        evidence: "Checked AC-01 only",
        issues: [],
        checkedCriteria: [{ id: "AC-01", status: "pass" }],
      })
      : JSON.stringify({
        ...candidate,
        delivery: "Output REPORT_SUMMARY.csv, no git commit",
        checks: [{ id: "AC-01", condition: "Preserve filters", method: "Unit test" }],
      }),
    exitCode: 0, providerSessionId: null, completedAt: "now",
  }));
  store.propose(topic, switchedAuthor, lead);
  await stage(store);
  await stage(store);
  const evaluated = store.snapshot().proposals[0];
  expect(evaluated.status).toBe("blocked");
  expect(evaluated.review?.issues.some(issue => issue.problem.includes("AC-02"))).toBe(true);
  expect(await verifiedProposal(evaluated)).toBe(false);
});

it("bounds localRequirementSnapshots LRU cache and deterministically rebuilds evicted snapshots", async () => {
  clearLocalRequirementSnapshots();
  for (let i = 0; i < MAX_LOCAL_REQUIREMENT_SNAPSHOTS + 5; i++) {
    setLocalRequirementSnapshot(`plan-${i}`, {
      id: `snap-${i}`,
      topic: "00000000-0000-4000-8000-000000000001",
      revision: i + 1,
      sourceIds: [`t-${i}`],
      payload: { schemaVersion: 1, keyRequirements: [`req-${i}`] },
      digest: String(i).padStart(64, "0"),
      schemaVersion: 1,
    });
  }
  expect(localRequirementSnapshotCount()).toBe(MAX_LOCAL_REQUIREMENT_SNAPSHOTS);
  expect(getLocalRequirementSnapshot("plan-0")).toBeUndefined();
  expect(getLocalRequirementSnapshot(`plan-${MAX_LOCAL_REQUIREMENT_SNAPSHOTS + 4}`)).toBeDefined();

  const store = await start();
  await stage(store);
  const passed = latest(store);
  expect(passed.requirementDigest).toMatch(/^[a-f0-9]{64}$/);
  clearLocalRequirementSnapshots();
  expect(getLocalRequirementSnapshot(passed.id)).toBeUndefined();

  const rebuilt = await ensureLocalRequirementSnapshot(passed, store.snapshot().turns);
  expect(rebuilt?.digest).toBe(passed.requirementDigest);
  expect(getLocalRequirementSnapshot(passed.id)?.digest).toBe(passed.requirementDigest);
});
