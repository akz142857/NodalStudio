import { expect, it } from "vitest";
import { leadProtocol, parseLeadCall } from "./lead-action";
import type { DiscussionTurn } from "./lead-discussion";

const turn: DiscussionTurn = { id: crypto.randomUUID(), topic: "home", originalTopic: "home",
  tool: "codex", model: null, prompt: "Listo, adelante con la propuesta", answer: "", created: 0, status: "running" };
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
