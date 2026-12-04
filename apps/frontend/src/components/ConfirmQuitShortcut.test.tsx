import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmQuitShortcut, QUIT_CONFIRM_MS } from "./ConfirmQuitShortcut";

function q(type: "keydown" | "keypress" | "keyup", timestamp: number, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent(type, { key: "q", code: "KeyQ", metaKey: true, bubbles: true, cancelable: true, ...options });
  Object.defineProperty(event, "timeStamp", { value: timestamp });
  return fireEvent(window, event);
}

describe("confirm quit shortcut", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("shows the hint on the first press and quits once after releasing the second press", () => {
    const quit = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    render(<ConfirmQuitShortcut confirm onQuit={quit} />);

    expect(q("keydown", 10)).toBe(false);
    expect(q("keypress", 20)).toBe(false);
    expect(q("keyup", 30)).toBe(false);
    expect(screen.getByRole("status")).toHaveTextContent("Press ⌘Q again to quit");
    expect(quit).not.toHaveBeenCalled();

    expect(q("keydown", 200)).toBe(false);
    expect(q("keydown", 700, { repeat: true })).toBe(false);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(quit).not.toHaveBeenCalled();
    expect(q("keyup", 710)).toBe(false);
    q("keydown", 800);
    q("keyup", 820);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("accepts two taps with Command held when WebKit only reports the final release", () => {
    const quit = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    render(<ConfirmQuitShortcut confirm onQuit={quit} />);

    q("keydown", 10);
    q("keydown", 240);
    expect(quit).not.toHaveBeenCalled();
    fireEvent.keyUp(window, { key: "Meta", metaKey: false });
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("ignores a held key and treats the next press after expiry as a new attempt", () => {
    const quit = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    render(<ConfirmQuitShortcut confirm onQuit={quit} />);

    q("keydown", 10);
    expect(q("keydown", 700, { repeat: true })).toBe(false);
    act(() => { vi.advanceTimersByTime(QUIT_CONFIRM_MS); });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(q("keydown", 1100, { repeat: true })).toBe(false);
    q("keyup", 1200);
    q("keydown", 1300);
    q("keyup", 1320);
    expect(screen.getByRole("status")).toHaveTextContent("Press ⌘Q again to quit");
    expect(quit).not.toHaveBeenCalled();
  });

  it("cancels on focus loss, ignores composition, and respects the setting", () => {
    const quit = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const view = render(<ConfirmQuitShortcut confirm onQuit={quit} />);
    expect(q("keydown", 0, { isComposing: true })).toBe(true);
    q("keydown", 10);
    fireEvent.blur(window);
    q("keyup", 30);
    q("keydown", 40);
    q("keyup", 60);
    expect(quit).not.toHaveBeenCalled();

    view.rerender(<ConfirmQuitShortcut confirm={false} onQuit={quit} />);
    q("keydown", 100);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("uses the latest quit callback without resetting the second-press window", async () => {
    const first = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const latest = vi.fn<() => Promise<string | void>>()
      .mockResolvedValueOnce("Finish saving the note").mockResolvedValueOnce(undefined);
    const view = render(<ConfirmQuitShortcut confirm onQuit={first} />);
    q("keydown", 10);
    q("keyup", 20);
    view.rerender(<ConfirmQuitShortcut confirm onQuit={latest} />);
    act(() => {
      q("keydown", 60);
      q("keyup", 70);
    });
    await act(() => Promise.resolve());
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("Finish saving the note");
    act(() => {
      q("keydown", 110);
      q("keyup", 120);
      q("keydown", 210);
      q("keyup", 220);
    });
    await act(() => Promise.resolve());
    expect(latest).toHaveBeenCalledTimes(2);
  });
});
