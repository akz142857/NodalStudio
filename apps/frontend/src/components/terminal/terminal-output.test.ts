import { afterEach, expect, it, vi } from "vitest";
import { createTerminalOutputAcks } from "./terminal-output";

afterEach(() => { vi.useRealTimers(); });

it("retains early credit and serializes retries with data parsed during a pending IPC", async () => {
  vi.useFakeTimers();
  let reject!: () => void;
  const send = vi.fn<(id: string, count: number, total: number) => Promise<void>>()
    .mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }))
    .mockResolvedValue(undefined);
  const acks = createTerminalOutputAcks(send);
  acks.parsed(12);
  expect(send).not.toHaveBeenCalled();
  acks.bind("original");
  acks.bind("replacement");
  acks.parsed(32768);
  expect(send).toHaveBeenCalledExactlyOnceWith("original", 12, 12);
  reject();
  await vi.advanceTimersByTimeAsync(200);
  acks.parsed(4);
  await vi.advanceTimersByTimeAsync(100);
  expect(send.mock.calls).toEqual([["original", 12, 12], ["original", 32780, 32780], ["original", 4, 32784]]);
  acks.parsed(7);
  acks.dispose();
  await vi.runAllTimersAsync();
  expect(send).toHaveBeenCalledTimes(3);
});

it("recovers after four consecutive failures without waiting for new PTY data", async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockRejectedValue(new Error("temporary"));
  const acks = createTerminalOutputAcks(send);
  acks.bind("s");
  acks.parsed(262144);
  await vi.advanceTimersByTimeAsync(1200);
  expect(send).toHaveBeenCalledTimes(4);
  send.mockResolvedValue(undefined);
  await vi.advanceTimersByTimeAsync(2000);
  expect(send.mock.calls).toEqual(Array(5).fill(["s", 262144, 262144]));
  expect(vi.getTimerCount()).toBe(0);
});
