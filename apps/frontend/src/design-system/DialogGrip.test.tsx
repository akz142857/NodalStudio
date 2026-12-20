import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DialogGrip } from "./DialogGrip";
import { dragDialog, fitDialog, readDialogSize, saveDialogSize } from "./dialog-geometry";
import { ModalSurface } from "./ModalSurface";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.style.zoom = "";
});

it("keeps the opposite corner fixed and the entire panel reachable at every viewport size", () => {
  const min = { width: 360, height: 240 };
  for (const width of [240, 720, 1800]) {
    for (const height of [120, 540, 1000]) {
      const bounds = { width, height };
      const start = fitDialog({ width: 480, height: 420 }, bounds, min);
      for (const dx of [-2000, -20, 50, 2000]) {
        for (const dy of [-1800, -30, 60, 1800]) {
          const next = dragDialog(start, dx, dy, true, bounds, min);
          expect(next.left + next.width).toBe(start.left + start.width);
          expect(next.top).toBe(start.top);
          expect(next.left).toBeGreaterThanOrEqual(0);
          expect(next.top + next.height).toBeLessThanOrEqual(height);
          expect(next.width).toBeGreaterThanOrEqual(Math.min(width, min.width));
          expect(next.height).toBeGreaterThanOrEqual(Math.min(height, min.height));
          const moved = dragDialog(next, -dx, -dy, false, bounds, min);
          expect(moved.left).toBeGreaterThanOrEqual(0);
          expect(moved.top).toBeGreaterThanOrEqual(0);
          expect(moved.left + next.width).toBeLessThanOrEqual(width);
          expect(moved.top + next.height).toBeLessThanOrEqual(height);
        }
      }
    }
  }
});

function fixture() {
  const dismiss = vi.fn();
  render(<ModalSurface label="Editor" onDismiss={dismiss}>
    <section>
      <header>Editor<button>Close</button></header>
      <DialogGrip windowKey="editor" />
    </section>
  </ModalSurface>);
  const grip = screen.getByRole("button", { name: "Resize window" });
  const title = screen.getByText("Editor");
  const panel = grip.parentElement!;
  const capture = vi.fn();
  for (const handle of [title, grip]) {
    handle.setPointerCapture = capture;
    handle.hasPointerCapture = () => true;
    handle.releasePointerCapture = vi.fn();
  }
  vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(200, 100, 500, 375));
  return { grip, title, panel, dismiss, capture };
}

it("converts zoomed pointer coordinates, persists only dimensions on release and resets on double click", () => {
  document.body.style.zoom = "1.25";
  const { grip, panel } = fixture();
  const pointerId = 3;
  fireEvent.pointerDown(grip, { pointerId, button: 0, isPrimary: true, clientX: 200, clientY: 475 });
  fireEvent.pointerMove(grip, { pointerId, clientX: 100, clientY: 525 });
  expect(panel.style.getPropertyValue("--dialog-left")).toBe("80px");
  expect(panel.style.getPropertyValue("--dialog-top")).toBe("80px");
  expect(readDialogSize("editor")).toBeUndefined();
  fireEvent.pointerUp(grip, { pointerId });
  expect(readDialogSize("editor")).toEqual({ width: 480, height: 340 });
  expect(readDialogSize("other")).toBeUndefined();
  fireEvent.doubleClick(grip);
  expect(panel).not.toHaveAttribute("data-dialog-placed");
  expect(readDialogSize("editor")).toBeUndefined();
});

it("does not move on title buttons, and Escape cancels a drag without dismissing the dialog", () => {
  const { title, panel, dismiss, capture } = fixture();
  const start = { pointerId: 4, button: 0, isPrimary: true, clientX: 220, clientY: 110 };
  fireEvent.pointerDown(screen.getByRole("button", { name: "Close" }), start);
  expect(capture).not.toHaveBeenCalled();
  fireEvent.pointerDown(title, start);
  fireEvent.pointerMove(title, { ...start, clientX: 130 });
  expect(panel.style.getPropertyValue("--dialog-left")).toBe("110px");
  fireEvent.keyDown(title, { key: "Escape" });
  expect(panel).not.toHaveAttribute("data-dialog-placed");
  expect(dismiss).not.toHaveBeenCalled();
  fireEvent.pointerDown(title, start);
  fireEvent.pointerMove(title, { ...start, clientY: 170 });
  fireEvent.pointerUp(title, start);
  expect(panel.style.getPropertyValue("--dialog-top")).toBe("160px");
  expect(readDialogSize("editor")).toBeUndefined();
  fireEvent.keyDown(title, { key: "Escape" });
  expect(dismiss).toHaveBeenCalledTimes(1);
});

it("recovers the preferred size after temporary viewport constraints, and allows keyboard resizing", () => {
  saveDialogSize("editor", { width: 760, height: 480 });
  vi.stubGlobal("innerWidth", 520);
  const { grip, panel } = fixture();
  expect(panel.style.getPropertyValue("--dialog-width")).toBe("504px");
  vi.stubGlobal("innerWidth", 1000);
  fireEvent.resize(window);
  expect(panel.style.getPropertyValue("--dialog-width")).toBe("760px");
  fireEvent.keyDown(grip, { key: "ArrowLeft" });
  expect(readDialogSize("editor")).toEqual({ width: 516, height: 375 });
  fireEvent.keyDown(grip, { key: "ArrowRight", shiftKey: true });
  expect(panel.style.getPropertyValue("--dialog-left")).toBe("216px");
  expect(readDialogSize("editor")).toEqual({ width: 516, height: 375 });
  fireEvent.keyDown(grip, { key: "Enter" });
  expect(readDialogSize("editor")).toBeUndefined();
});

it("ignores corrupt storage and keeps controls usable if persistence fails", () => {
  saveDialogSize("editor", { width: -1, height: 1 });
  expect(readDialogSize("editor")).toBeUndefined();
  const { grip, panel } = fixture();
  vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("Quota exceeded"); });
  fireEvent.keyDown(grip, { key: "ArrowDown" });
  expect(panel.style.getPropertyValue("--dialog-height")).toBe("391px");
  expect(grip).toHaveAttribute("title", expect.stringContaining("save"));
});
