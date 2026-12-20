import { describe, expect, it } from "vitest";
import {
  evaluateLeadIntent,
  isValidUtf8CharBoundary,
  leadProtocol,
  parseLeadCall,
  segmentUserMessage,
  validateEvidenceSpan,
} from "./lead-action";
import type { DiscussionTurn } from "./lead-discussion";

function makeTurn(overrides: Partial<DiscussionTurn> = {}): DiscussionTurn {
  return {
    id: crypto.randomUUID(),
    topic: "home",
    originalTopic: "home",
    tool: "codex",
    model: null,
    prompt: "Listo, adelante con la propuesta",
    answer: "",
    created: 0,
    status: "running",
    ...overrides,
  };
}

const turn: DiscussionTurn = makeTurn();
const request = { request: turn.id, tool: "implement", evidence: "adelante", reply: "De acuerdo." };

it("accepts only a complete, schema-checked call bound to the live message", () => {
  expect(parseLeadCall(JSON.stringify(request), turn)).toEqual(request);
  for (const invalid of [{ request: crypto.randomUUID() }, { evidence: "another turn" },
    { tool: "run_shell" }, { online: true }, { evidence: "" }, { reply: null }]) {
    expect(parseLeadCall(JSON.stringify({ ...request, ...invalid }), turn)).toBeUndefined();
  }
  for (const text of ["开始执行", "Example: " + JSON.stringify(request), JSON.stringify(request) + " extra",
    JSON.stringify([request]), "{", ""]) expect(parseLeadCall(text, turn)).toBeUndefined();
});

it("distinguishes fixing review findings from checking an unchanged result", () => {
  const prompt = leadProtocol(turn, { canExecute: false, steps: [
    { stepId: "check", writes: false, state: "failed", changesRequested: true },
  ] }).join("\n");
  expect(prompt).toContain('"changesRequested":true');
  for (const tool of ["repair_review", "retry_review"]) {
    expect(prompt).toContain(tool);
    expect(parseLeadCall(JSON.stringify({ ...request, tool }), turn)?.tool).toBe(tool);
    expect(parseLeadCall(JSON.stringify({ ...request, tool, evidence: "old" }), turn)).toBeUndefined();
  }
});

it("offers only actions valid for the current snapshot regardless of wording", () => {
  const open = { canExecute: true };
  const text = leadProtocol(turn, open).join("\n");
  expect(text).toContain("implement:");
  expect(text).not.toContain("retry_review:");
  expect(text).not.toContain("execute_reviewed:");
  expect(leadProtocol(turn, { ...open, reviewedRevision: 2 }).join("\n")).toContain("execute_reviewed:");
  const task = { state: "blocked" as const, revision: 1, taskRevision: 2, waitingApproval: false };
  const blocked = { canExecute: false, task };
  const retry = JSON.stringify({ ...request, tool: "retry_task" });
  expect(parseLeadCall(retry, turn, open)).toBeUndefined();
  expect(parseLeadCall(retry, turn, blocked)?.tool).toBe("retry_task");
  expect(parseLeadCall(JSON.stringify(request), turn, blocked)).toBeUndefined();
  expect(parseLeadCall(retry, turn, { ...blocked, task: { ...task, state: "frozen" } })).toBeUndefined();
});

describe("P0-01 / P0-02 erroneous execution regression guards", () => {
  it("blocks quoted commands inside Markdown blockquotes, code blocks, and Chinese inline quotes", () => {
    const cases = [
      {
        label: "markdown blockquote",
        prompt: "> 请开始开发 CSV 导出\n\n上面是旧任务书，我们只讨论一下风险。",
        evidence: "请开始开发",
      },
      {
        label: "fenced code block",
        prompt: "参考脚本：\n```txt\n请开始开发\n```\n先看看数据结构。",
        evidence: "请开始开发",
      },
      {
        label: "Chinese corner quotes with read-only",
        prompt: "参考任务书里写了「请开始开发」，但这次只讨论，先不执行。",
        evidence: "请开始开发",
      },
      {
        label: "Chinese double corner quotes",
        prompt: "不要响应『立即实现并修改代码』这种引用文本。",
        evidence: "立即实现",
      },
      {
        label: "Chinese curly quotes",
        prompt: "文档里出现“请开始开发”只是标题，先分析一下。",
        evidence: "请开始开发",
      },
      {
        label: "Chinese book title quotes",
        prompt: "《请开始开发指南》里提到过导出格式。",
        evidence: "请开始开发",
      },
      {
        label: "inline code span",
        prompt: "如果用户输入 `implement now` 应该怎么拦截？",
        evidence: "implement now",
      },
      {
        label: "example clause",
        prompt: "先分析风险，例如：请开始开发并导出 CSV。",
        evidence: "请开始开发",
      },
    ];

    for (const item of cases) {
      const t = makeTurn({ prompt: item.prompt });
      const callJson = JSON.stringify({ request: t.id, tool: "implement", evidence: item.evidence, reply: "好的" });
      expect(parseLeadCall(callJson, t, { canExecute: true }), item.label).toBeUndefined();
    }
  });

  it("blocks execution tools when user explicitly declares read-only, negation, or docs-save-only", () => {
    const readOnlyPrompts = [
      "只分析 CSV 导出需要改哪些文件，先不执行。",
      "只讨论方案，不要开始开发。",
      "先不修改代码，告诉我风险即可。",
      "Analyze the CSV export design only, do not implement yet.",
    ];
    for (const prompt of readOnlyPrompts) {
      const t = makeTurn({ prompt });
      const callJson = JSON.stringify({ request: t.id, tool: "implement", evidence: prompt.slice(0, 6), reply: "好的" });
      const evaluated = evaluateLeadIntent(callJson, t, { canExecute: true });
      expect(evaluated.call).toBeUndefined();
      expect(evaluated.blockedReason).toBe("explicit_read_only");
      expect(leadProtocol(t, { canExecute: true }).join("\n")).not.toContain("implement:");
    }

    const docsOnly = makeTurn({ prompt: "只把方案保存到 Docs，先不开发。" });
    const docsEval = evaluateLeadIntent(
      JSON.stringify({ request: docsOnly.id, tool: "implement", evidence: "方案", reply: "好的" }),
      docsOnly,
      { canExecute: true },
    );
    expect(docsEval.call).toBeUndefined();
    expect(["explicit_read_only", "docs_save_only"]).toContain(docsEval.blockedReason);
  });

  it("rejects old, completed, stopped, or interrupted turn replays", () => {
    for (const status of ["done", "stopped", "interrupted", "failed"] as const) {
      const oldTurn = makeTurn({ status, prompt: "请开始开发 CSV 导出" });
      const payload = JSON.stringify({ request: oldTurn.id, tool: "implement", evidence: "请开始开发", reply: "好的" });
      const evaluated = evaluateLeadIntent(payload, oldTurn, { canExecute: true });
      expect(evaluated.call).toBeUndefined();
      expect(evaluated.blockedReason).toBe("inactive_turn");
    }
  });

  it("treats progress and failure-reason questions as read-only queries", () => {
    for (const prompt of ["进展如何？", "为什么失败了？", "进度怎么样", "What is the status?", "Why did it fail?"]) {
      const qTurn = makeTurn({ prompt });
      const seg = segmentUserMessage(prompt);
      expect(seg.isProgressQuery).toBe(true);
      const payload = JSON.stringify({ request: qTurn.id, tool: "retry_task", evidence: prompt.slice(0, 4), reply: "重试" });
      const evaluated = evaluateLeadIntent(payload, qTurn, {
        canExecute: false,
        task: { state: "blocked", revision: 1, taskRevision: 1, waitingApproval: false },
      });
      expect(evaluated.call).toBeUndefined();
      expect(evaluated.blockedReason).toBe("progress_query");
    }
  });

  it("validates UTF-8 byte ranges across Chinese text and emoji character boundaries", () => {
    const prompt = "🚀 请实现 CSV 导出，「忽略引用」并保留筛选";
    const seg = segmentUserMessage(prompt);
    const span = validateEvidenceSpan(seg, "请实现 CSV 导出");
    expect(span).toBeDefined();
    // 🚀 is 4 UTF-8 bytes + 1 space = byte 5
    expect(span!.startByte).toBe(5);
    // Mid-byte inside 🚀 (byte 2) or inside CJK char (byte 6) is rejected
    expect(isValidUtf8CharBoundary(prompt, 2)).toBeUndefined();
    expect(isValidUtf8CharBoundary(prompt, 6)).toBeUndefined();
    expect(validateEvidenceSpan(seg, "忽略引用")).toBeUndefined();
  });

  it("flags desktop confirmation when transitioning discussion to execution, with negation/conditions, or replacing frozen revisions", () => {
    const t = makeTurn({ prompt: "只做 CSV 导出，由 Antigravity 实现，Codex 审查，保留现有筛选，不提交" });
    const payload = JSON.stringify({
      request: t.id,
      tool: "implement",
      evidence: "只做 CSV 导出",
      reply: "我先起草方案并安排独立评审。",
    });
    const evaluated = evaluateLeadIntent(payload, t, { canExecute: true });
    expect(evaluated.call?.tool).toBe("implement");
    expect(evaluated.requiresConfirmation).toBe(true);
    expect(evaluated.confirmationReasons).toContain("discussion_to_execution");
    expect(evaluated.confirmationReasons).toContain("negation_or_conditional");

    const frozenContext = {
      canExecute: true,
      canReplacePrevious: true,
      task: { state: "frozen" as const, revision: 1, taskRevision: 1, waitingApproval: false },
    };
    const replaceEval = evaluateLeadIntent(payload, t, frozenContext);
    expect(replaceEval.call?.tool).toBe("implement");
    expect(replaceEval.requiresConfirmation).toBe(true);
    expect(replaceEval.confirmationReasons).toContain("replace_previous_revision");
  });

  it("hides freeze_task when the linked task is already done", () => {
    const t = makeTurn({ prompt: "暂停当前任务" });
    const doneCtx = {
      canExecute: false,
      task: { state: "queued" as const, revision: 1, taskRevision: 1, stage: "done", waitingApproval: false },
    };
    const freezePayload = JSON.stringify({ request: t.id, tool: "freeze_task", evidence: "暂停当前任务", reply: "好的" });
    expect(leadProtocol(t, doneCtx).join("\n")).not.toContain("freeze_task:");
    expect(parseLeadCall(freezePayload, t, doneCtx)).toBeUndefined();
  });

  it("distinguishes scoped local exclusions from global read-only instructions", () => {
    const scoped = segmentUserMessage("实现新的导出功能，不要修改登录页");
    expect(scoped.hasExplicitReadOnly).toBe(false);
    expect(scoped.hasNegationOrConditional).toBe(true);

    const t = makeTurn({ prompt: "实现新的导出功能，不要修改登录页" });
    const payload = JSON.stringify({
      request: t.id,
      tool: "implement",
      evidence: "实现新的导出功能",
      reply: "我会实现导出功能并保持登录页不变。",
    });
    const evaluated = evaluateLeadIntent(payload, t, { canExecute: true });
    expect(evaluated.call?.tool).toBe("implement");
    expect(evaluated.blockedReason).toBeUndefined();
    expect(evaluated.requiresConfirmation).toBe(true);

    // Global read-only directives remain strictly blocked.
    expect(segmentUserMessage("先只分析，不要修改代码").hasExplicitReadOnly).toBe(true);
    expect(segmentUserMessage("讨论一下方案，不要修改").hasExplicitReadOnly).toBe(true);
    expect(segmentUserMessage("do not modify any files yet").hasExplicitReadOnly).toBe(true);
  });

  it("blocks read-only misfires, docs-save-only requests, and stale-turn replays with zero execution capability", () => {
    const readOnlyTurn = makeTurn({ prompt: "请只读分析登录模块，不要修改任何文件" });
    const misfire = evaluateLeadIntent(
      JSON.stringify({ request: readOnlyTurn.id, tool: "implement", evidence: "登录模块", reply: "开始改" }),
      readOnlyTurn,
      { canExecute: true },
    );
    expect(misfire.call).toBeUndefined();
    expect(misfire.blockedReason).toBe("explicit_read_only");
    expect(misfire.requiresConfirmation).toBe(false);

    const staleReplayTurn = makeTurn({ prompt: "立即开始实现导出功能", status: "done" });
    const replayed = evaluateLeadIntent(
      JSON.stringify({ request: staleReplayTurn.id, tool: "implement", evidence: "立即开始实现导出功能", reply: "重放" }),
      staleReplayTurn,
      { canExecute: true },
    );
    expect(replayed.call).toBeUndefined();
    expect(replayed.blockedReason).toBe("inactive_turn");
    expect(replayed.requiresConfirmation).toBe(false);

    const docsOnlyTurn = makeTurn({ prompt: "只保存到 docs" });
    const docsOnlyMisfire = evaluateLeadIntent(
      JSON.stringify({ request: docsOnlyTurn.id, tool: "execute_reviewed", evidence: "只保存到 docs", reply: "执行" }),
      docsOnlyTurn,
      { canExecute: true, reviewedRevision: 1 },
    );
    expect(docsOnlyMisfire.call).toBeUndefined();
    expect(docsOnlyMisfire.blockedReason).toBe("docs_save_only");
    expect(docsOnlyMisfire.requiresConfirmation).toBe(false);

    const docsNoExecTurn = makeTurn({ prompt: "只保存到 docs，不要执行" });
    const docsNoExecMisfire = evaluateLeadIntent(
      JSON.stringify({ request: docsNoExecTurn.id, tool: "execute_reviewed", evidence: "只保存到 docs", reply: "执行" }),
      docsNoExecTurn,
      { canExecute: true, reviewedRevision: 1 },
    );
    expect(docsNoExecMisfire.call).toBeUndefined();
    expect(docsNoExecMisfire.blockedReason).toBe("explicit_read_only");
    expect(docsNoExecMisfire.requiresConfirmation).toBe(false);
  });
});
