import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HoldToQuit, QUIT_HOLD_MS } from "./HoldToQuit";

function q(type: "keydown" | "keyup", timestamp: number, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent(type, { key: "q", code: "KeyQ", metaKey: true, bubbles: true, cancelable: true, ...options });
  Object.defineProperty(event, "timeStamp", { value: timestamp });
  return fireEvent(window, event);
}

describe("hold to quit", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("consumes a quick press and shows the hint without quitting", () => {
    const quit = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    render(<HoldToQuit confirm onQuit={quit} />);

    expect(q("keydown", 10)).toBe(false);
    q("keyup", 30);
    expect(screen.getByRole("status")).toHaveTextContent("Hold ⌘Q to quit");
    expect(quit).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("quits once on release after a hold and consumes repeats", () => {
    const quit = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    render(<HoldToQuit confirm onQuit={quit} />);

    q("keydown", 10);
    act(() => { vi.advanceTimersByTime(QUIT_HOLD_MS); });
    expect(screen.getByRole("status")).toHaveTextContent("Release Q to quit");
    expect(q("keydown", 970, { repeat: true })).toBe(false);
    expect(quit).not.toHaveBeenCalled();
    q("keyup", 1000);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("cancels on focus loss, ignores composition, and respects the setting", () => {
    const quit = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const view = render(<HoldToQuit confirm onQuit={quit} />);
    expect(q("keydown", 0, { isComposing: true })).toBe(true);
    q("keydown", 10);
    fireEvent.blur(window);
    q("keyup", 1000);
    expect(quit).not.toHaveBeenCalled();

    view.rerender(<HoldToQuit confirm={false} onQuit={quit} />);
    q("keydown", 1100);
    expect(quit).toHaveBeenCalledTimes(1);
  });
});
