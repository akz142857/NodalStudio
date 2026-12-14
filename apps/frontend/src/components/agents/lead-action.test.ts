import { expect, it } from "vitest";
import { parseLeadCall } from "./lead-action";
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
