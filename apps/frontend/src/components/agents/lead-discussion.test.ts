import { selectWorkspaceGeneration } from "../../platform/workspace-storage";
import { beforeEach, expect, it, vi } from "vitest";
import { batchUpsertWorkspaceRecords, listWorkspaceRecords, type WorkspaceRecord } from "../../platform/workspace-records";
import { cancelAgentCliTurn, runAgentCliTurn } from "../../platform/agent-cli-driver";
import type { ProjectPipeline } from "../../platform/agent-pipeline";
import { applyDiscussionEvent, additionalTurns, plannerSlots, discussionPrompt, loadDiscussion, nextDiscussion, type Discussion } from "./lead-discussion";

vi.mock("../../platform/workspace-records", () => ({
  batchUpsertWorkspaceRecords: vi.fn(), listWorkspaceRecords: vi.fn(),
}));
vi.mock("../../platform/agent-cli-driver", () => ({ runAgentCliTurn: vi.fn(), cancelAgentCliTurn: vi.fn() }));

const db = new Map<string, WorkspaceRecord>();
beforeEach(() => {
  db.clear();
  vi.resetAllMocks();
  vi.mocked(listWorkspaceRecords).mockImplementation(() => Promise.resolve([...db.values()]));
  vi.mocked(batchUpsertWorkspaceRecords).mockImplementation(rows => {
    for (const row of rows) db.set(row.scopeKey + row.recordKey, { ...row, workspaceId: "personal" } as WorkspaceRecord);
    return Promise.resolve(rows.length);
  });
  vi.mocked(runAgentCliTurn).mockImplementation(input => Promise.resolve({
    requestId: input.requestId, content: "Response", exitCode: 0, providerSessionId: "do-not-resume", completedAt: "now",
  }));
});
function send(store: Discussion, prompt: string) {
  store.draft(prompt);
  store.send("codex", null);
  return store.snapshot().turns.at(-1)!;
}

it("restores selection, isolated drafts, messages and unread state from project records", async () => {
  const a = await loadDiscussion("alpha", "/main");
  const first = send(a, "首页");
  await a.run(first.id);
  const second = send(a, "另外，支付");
  await a.run(second.id);
  a.select(first.topic);
  a.draft("draft A");
  a.select(second.topic);
  a.draft("draft B");
  await a.save();
  const reopened = await loadDiscussion("alpha", "/main");
  expect(reopened.snapshot()).toMatchObject({
    current: second.topic, view: second.topic, drafts: { [first.topic]: "draft A", [second.topic]: "draft B" },
    turns: [{ topic: first.topic, unread: true }, { topic: second.topic, unread: true }],
  });
  reopened.markRead();
  expect(reopened.snapshot().turns.map(item => item.unread)).toEqual([true, false]);
  expect((await loadDiscussion("beta", "/main")).snapshot().turns).toEqual([]);
  expect((await loadDiscussion("alpha", "/elsewhere")).snapshot().topics).toEqual([]);
});

it("keeps follow-ups together, honors explicit topics and corrects subsequent context without replay", async () => {
  const store = await loadDiscussion("alpha", "/main");
  const home = send(store, "先聊聊首页重构，保留原有登录");
  await store.run(home.id);
  const follow = send(store, "再大胆一点");
  expect(follow.topic).toBe(home.topic);
  await store.run(follow.id);
  const payment = send(store, "另外，支付");
  expect(payment.topic).not.toBe(home.topic);
  await store.run(payment.id);
  expect(vi.mocked(runAgentCliTurn).mock.calls[2][0].prompt).not.toContain("首页");
  store.move(follow.id, payment.topic);
  expect(runAgentCliTurn).toHaveBeenCalledTimes(3);
  expect(store.snapshot().turns[1].originalTopic).toBe(home.topic);
  const explicit = send(store, "另外，这里也要改");
  expect(explicit.topic).toBe(payment.topic);
  expect(discussionPrompt(explicit, store.snapshot().turns)).toContain("再大胆一点");
  store.select("all");
  const back = send(store, "回到首页");
  expect(back.topic).toBe(home.topic);
  expect(discussionPrompt(back, store.snapshot().turns)).not.toContain("再大胆一点");
});

it("counts a streamed pipeline run once and still reserves seats for distinct live requests", async () => {
  const store = await loadDiscussion("alpha", "/main");
  const question = send(store, "Check payments");
  const limits = { project: 2, codex: 2, claude_code: 1, antigravity: 1 };
  const pipeline = { limits, runs: [{ id: "write", state: "running", engine: "codex" }] } as ProjectPipeline;
  const live = { runId: "write", tool: "codex" as const };
  expect(additionalTurns([live])).toEqual(["codex"]);
  expect(additionalTurns([{ ...live, pipelineSnapshotSeed: true }])).toEqual([]);
  const next = (...ids: string[]) => nextDiscussion(store.snapshot().turns, pipeline,
    additionalTurns([live, ...ids.map(runId => ({ ...live, runId }))], pipeline));
  expect(next()?.id).toBe(question.id);
  expect(next("planning")).toBeUndefined();
  limits.codex = 1;
  expect(next()).toBeUndefined();
  pipeline.runs[0].state = "claimed";
  expect(additionalTurns([live], pipeline)).toEqual([]);
});

it("respects the last worker, supports withdrawal and never replays pending prompts on restart", async () => {
  const store = await loadDiscussion("alpha", "/main");
  const first = send(store, "Homepage");
  const limits = { project: 1, codex: 1, claude_code: 1, antigravity: 1 };
  const pipeline = { limits, runs: [{ state: "running", engine: "claude_code" }] } as ProjectPipeline;
  expect(nextDiscussion(store.snapshot().turns, pipeline)).toBeUndefined();
  limits.project = 2;
  expect(nextDiscussion(store.snapshot().turns, pipeline)?.id).toBe(first.id);
  expect(nextDiscussion(store.snapshot().turns, pipeline, ["codex"])).toBeUndefined();
  await store.save();
  const reopened = await loadDiscussion("alpha", "/main");
  expect(reopened.snapshot().turns[0].status).toBe("interrupted");
  expect(nextDiscussion(reopened.snapshot().turns)).toBeUndefined();
  await store.stop(first.id);
  await store.run(first.id);
  expect(cancelAgentCliTurn).not.toHaveBeenCalled();
  expect(runAgentCliTurn).not.toHaveBeenCalled();
});

it("allows a separate topic to proceed while keeping one request per topic, and stops only its target", async () => {
  const store = await loadDiscussion("alpha", "/main");
  const first = send(store, "Homepage");
  const second = send(store, "More contrast");
  const third = send(store, "Separately, payment retries");
  let release: () => void = () => undefined;
  vi.mocked(runAgentCliTurn).mockImplementationOnce(() => new Promise((_resolve, reject) => {
    release = () => reject(new Error("Stopped"));
  }));
  vi.mocked(cancelAgentCliTurn).mockResolvedValueOnce(true);
  const running = store.run(first.id);
  await vi.waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledOnce());
  const pipeline = { runs: [], limits: { project: 2, codex: 2 } } as unknown as ProjectPipeline;
  expect(nextDiscussion(store.snapshot().turns, pipeline)?.id).toBe(third.id);
  await store.run(third.id);
  await store.stop(first.id);
  expect(cancelAgentCliTurn).toHaveBeenCalledExactlyOnceWith(first.id);
  release();
  await running;
  expect(store.snapshot().turns.map(turn => turn.status)).toEqual(["stopped", "queued", "done"]);
  expect(nextDiscussion(store.snapshot().turns)?.id).toBe(second.id);
});

it.each(["stop", "supersede", "live"])("only dispatches a live Lead response once (%s)", async mode => {
  const store = await loadDiscussion("alpha", "/main");
  const first = send(store, "Use the approach we discussed");
  const call = { request: first.id, tool: "implement", evidence: first.prompt, reply: "I'll draft it." };
  let release = () => {};
  vi.mocked(runAgentCliTurn).mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ requestId: first.id, content: JSON.stringify(call), exitCode: 0,
      providerSessionId: null, completedAt: "now" });
  }));
  vi.mocked(cancelAgentCliTurn).mockResolvedValueOnce(true);
  const pending = store.run(first.id, { canExecute: true });
  await vi.waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledOnce());
  if (mode === "stop") await store.stop(first.id);
  if (mode === "supersede") send(store, "Wait, I changed my mind");
  release();
  expect(await pending).toEqual(mode === "live" ? call : undefined);
  await store.save();
  const restored = await loadDiscussion("alpha", "/main");
  expect(await restored.run(first.id)).toBeUndefined();
  expect(runAgentCliTurn).toHaveBeenCalledOnce();
  expect(restored.snapshot().proposals).toEqual([]);
});

it("does not send an unrecorded prompt if storage fails", async () => {
  const store = await loadDiscussion("alpha", "/main");
  vi.mocked(batchUpsertWorkspaceRecords).mockRejectedValue(new Error("disk full"));
  const first = send(store, "private goal");
  await store.run(first.id);
  expect(store.snapshot().saveFailed).toBe(true);
  expect(runAgentCliTurn).not.toHaveBeenCalled();
});

it("does not forward previous engine transcripts after a Lead change", async () => {
  const store = await loadDiscussion("alpha", "/main");
  const first = send(store, "Codex-only question");
  await store.run(first.id);
  store.draft("Next question");
  store.send("claude_code", null);
  const next = store.snapshot().turns[1];
  expect(next.topic).toBe(first.topic);
  await store.run(next.id);
  const call = vi.mocked(runAgentCliTurn).mock.calls[1][0];
  expect(call.tool).toBe("claude_code");
  expect(call.prompt).not.toContain("Codex-only question");
  expect(call.providerSessionId).toBeUndefined();
});

it("keeps overflow confirmations pending and prioritizes the foreground on the last seat", async () => {
  const pipeline: ProjectPipeline = { plans: [], runs: [], events: [],
    limits: { project: 2, codex: 2, claude_code: 1, antigravity: 1 } };
  const store = await loadDiscussion("repo", "/main");
  const slots = (planning: number) => plannerSlots(pipeline, "codex", [], planning, store.snapshot());
  expect(slots(0)).toBe(2);
  expect(slots(1)).toBe(1);
  const question = send(store, "How do refunds work?");
  expect(slots(1)).toBe(0);
  await store.stop(question.id);
  expect(slots(1)).toBe(1);
  pipeline.limits.codex = 1;
  expect(slots(1)).toBe(0);
});

it("requeues the same foreground request when another window takes the last seat", async () => {
  const store = await loadDiscussion("repo", "/main");
  const question = send(store, "How do refunds work?");
  vi.mocked(runAgentCliTurn).mockRejectedValueOnce("lead_busy::wait");
  await store.run(question.id);
  expect(store.snapshot().turns).toMatchObject([{ id: question.id, status: "queued" }]);
  await store.run(question.id);
  expect(store.snapshot().turns).toMatchObject([{ id: question.id, status: "done" }]);
});

it("shows the first fragment immediately and never overwrites the final answer with a buffered update", async () => {
  const store = await loadDiscussion("stream", "/main");
  const turn = send(store, "hello");
  vi.mocked(runAgentCliTurn).mockImplementationOnce(input => {
    applyDiscussionEvent({ requestId: input.requestId, kind: "delta", text: "first" });
    expect(store.snapshot().turns[0].answer).toBe("first");
    applyDiscussionEvent({ requestId: input.requestId, kind: "delta", text: " second" });
    return Promise.resolve({ requestId: input.requestId, content: "final", providerSessionId: null, exitCode: 0, completedAt: "now" });
  });
  await store.run(turn.id);
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(store.snapshot().turns[0]).toMatchObject({ answer: "final", status: "done" });
});

it("keeps older constraints and the latest replies in bounded Lead context", async () => {
  const store = await loadDiscussion("context", "/main");
  const turn = send(store, "current");
  const history = Array.from({ length: 8 }, (_, index) => ({
    ...turn, id: crypto.randomUUID(), prompt: "rule-" + index, status: "done" as const,
    answer: "a".repeat(1000) + "middle-" + index + "b".repeat(1000) + "end-" + index,
  }));
  const prompt = discussionPrompt(turn, history);
  expect(prompt).toContain("rule-0");
  expect(prompt).toContain("end-0");
  expect(prompt).toContain("middle-0");
  expect(prompt).toContain("middle-7");
});

it("reuses serialized context only for unchanged turns and leaves the current request at the end", async () => {
  const store = await loadDiscussion("prefix", "/main");
  const turn = send(store, "current");
  const old = { ...turn, id: crypto.randomUUID(), prompt: "previous", status: "done" as const, answer: "first reply" };
  const first = discussionPrompt(turn, [old]);
  const next = discussionPrompt({ ...turn, id: crypto.randomUUID(), prompt: "next" }, [old]);
  expect(next).toContain(first.slice(0, first.indexOf(turn.id)));
  expect(next.endsWith(JSON.stringify("next"))).toBe(true);
  const moved = discussionPrompt(turn, [{ ...old, topic: "different" }]);
  expect(moved).not.toContain("previous");
  expect(discussionPrompt(turn, [{ ...old, answer: "changed" }])).not.toContain("first reply");
});

it("combines drafts queued during a write and saves the latest before resolving", async () => {
  const store = await loadDiscussion("pending", "/main");
  let finish!: (count: number) => void;
  vi.mocked(batchUpsertWorkspaceRecords).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  store.draft("initial");
  await Promise.resolve();
  for (let i = 1; i <= 80; i++) store.draft("draft " + i);
  const saved = store.save();
  expect(batchUpsertWorkspaceRecords).toHaveBeenCalledTimes(1);
  finish(1);
  await saved;
  store.draft("draft 80");
  await store.save();
  expect(batchUpsertWorkspaceRecords).toHaveBeenCalledTimes(2);
  expect((await loadDiscussion("pending", "/main")).snapshot().drafts.all).toBe("draft 80");
});

it("retains early constraints beyond 8 turns and tail limits beyond 1200 chars in discussionPrompt", async () => {
  const store = await loadDiscussion("long-context", "/main");
  const base = send(store, "current");
  const turns = [
    {
      ...base,
      id: crypto.randomUUID(),
      prompt: `${"背景说明 ".repeat(320)}，保留原有筛选，不要修改登录页，不提交`,
      status: "done" as const,
      answer: "好的，已记录。",
      created: base.created - 20_000,
    },
    ...Array.from({ length: 10 }, (_, idx) => ({
      ...base,
      id: crypto.randomUUID(),
      prompt: `普通跟进 ${idx}`,
      status: "done" as const,
      answer: `回复 ${idx}`,
      created: base.created - (10 - idx) * 1000,
    })),
  ];
  const prompt = discussionPrompt(base, turns);
  expect(prompt).toContain("Earlier constraints summary");
  expect(prompt).toContain("保留原有筛选");
  expect(prompt).toContain("不要修改登录页");
  expect(prompt).toContain("不提交");
});

it("discards scheduled saves and late CLI completions from a retired workspace", async () => {
  const current = await loadDiscussion("alpha", "/main");
  const turn = send(current, "old message");
  let release = () => {};
  vi.mocked(runAgentCliTurn).mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ requestId: turn.id, content: "late", exitCode: 0, providerSessionId: null, completedAt: "now" });
  }));
  const running = current.run(turn.id);
  await vi.waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledOnce());
  try {
    current.draft("old draft");
    db.clear();
    vi.mocked(batchUpsertWorkspaceRecords).mockClear();
    selectWorkspaceGeneration("after");
    release();
    expect(await running).toBeUndefined();
    await current.save();
    expect(batchUpsertWorkspaceRecords).not.toHaveBeenCalled();
    const fresh = await loadDiscussion("alpha", "/main");
    expect(fresh.snapshot().turns).toEqual([]);
    fresh.draft("new draft");
    await fresh.save();
    expect(batchUpsertWorkspaceRecords).toHaveBeenCalledTimes(1);
  } finally {
    release();
    selectWorkspaceGeneration(null);
  }
});
