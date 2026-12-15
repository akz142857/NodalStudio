import { expect, it, vi } from "vitest";
import { bufferAgentText, type AgentCliTurnEvent } from "./agent-cli-driver";

it("batches bursts independently and delivers buffered text before any terminal event", () => {
  vi.useFakeTimers();
  const frames: AgentCliTurnEvent[] = [];
  const stream = bufferAgentText(event => frames.push(event));
  const delta = (requestId: string, text: string) => stream.accept({ requestId, text, kind: "delta" });
  try {
    delta("A", "1");
    delta("B", "X");
    for (let i = 0; i < 100; i++) delta("A", "2");
    delta("B", "Y");
    expect(frames.map(item => item.text)).toEqual(["1", "X"]);
    stream.accept({ requestId: "A", kind: "done" });
    expect(frames.slice(-2)).toEqual([{ requestId: "A", kind: "delta", text: "2".repeat(100) }, { requestId: "A", kind: "done" }]);
    vi.advanceTimersByTime(16);
    expect(frames.at(-1)?.text).toBe("Y");
    delta("C", "now");
    delta("C", "stale");
    stream.dispose();
    vi.runAllTimers();
    expect(frames.at(-1)?.text).toBe("now");
  } finally {
    vi.useRealTimers();
  }
});
