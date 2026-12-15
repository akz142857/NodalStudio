import { afterEach, expect, it, vi } from "vitest";
import { listen } from "@tauri-apps/api/event";
import { waitForAgentCapacity } from "./agent-capacity";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it("resolves on a capacity change and disposes a late subscription", async () => {
  vi.useFakeTimers();
  const stop = vi.fn();
  vi.mocked(listen).mockImplementation((name, handler) => {
    handler({ event: String(name), id: 1, payload: undefined });
    return Promise.resolve(stop);
  });
  await waitForAgentCapacity();
  expect(stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("uses a bounded fallback when no event arrives", async () => {
  vi.useFakeTimers();
  const stop = vi.fn();
  vi.mocked(listen).mockResolvedValue(stop);
  const waiting = waitForAgentCapacity();
  await vi.advanceTimersByTimeAsync(600);
  await waiting;
  expect(stop).toHaveBeenCalledOnce();
});
