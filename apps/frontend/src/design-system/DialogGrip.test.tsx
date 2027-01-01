import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DialogGrip } from "./DialogGrip";
import { dialogCorners, dragDialog, fitDialog, readDialogSize, saveDialogSize } from "./dialog-geometry";
import { ModalSurface } from "./ModalSurface";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.style.zoom = "";
});

it.each(dialogCorners)("keeps the corner opposite %s fixed and the entire panel reachable at every viewport size", (corner) => {
  const min = { width: 360, height: 240 };
  for (const width of [240, 720, 1800]) {
    for (const height of [120, 540, 1000]) {
      const bounds = { width, height };
      const start = fitDialog({ width: 480, height: 420 }, bounds, min);
      for (const dx of [-2000, -20, 50, 2000]) {
        for (const dy of [-1800, -30, 60, 1800]) {
          const next = dragDialog(start, dx, dy, corner, bounds, min);
          if (corner.endsWith("w")) expect(next.left + next.width).toBe(start.left + start.width);
          else expect(next.left).toBe(start.left);
          if (corner.startsWith("n")) expect(next.top + next.height).toBe(start.top + start.height);
          else expect(next.top).toBe(start.top);
          expect(next.top).toBeGreaterThanOrEqual(0);
          expect(next.left + next.width).toBeLessThanOrEqual(width);
          expect(next.left).toBeGreaterThanOrEqual(0);
          expect(next.top + next.height).toBeLessThanOrEqual(height);
          expect(next.width).toBeGreaterThanOrEqual(Math.min(width, min.width));
          expect(next.height).toBeGreaterThanOrEqual(Math.min(height, min.height));
          const moved = dragDialog(next, -dx, -dy, "move", bounds, min);
          expect(moved.left).toBeGreaterThanOrEqual(0);
          expect(moved.top).toBeGreaterThanOrEqual(0);
          expect(moved.left + next.width).toBeLessThanOrEqual(width);
          expect(moved.top + next.height).toBeLessThanOrEqual(height);
        }
      }
    }
  }
});

function fixture(rect = new DOMRect(200, 100, 500, 375)) {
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
  for (const handle of [title, ...panel.querySelectorAll<HTMLElement>("[data-resize-corner]")]) {
    handle.setPointerCapture = capture;
    handle.hasPointerCapture = () => true;
    handle.releasePointerCapture = vi.fn();
  }
  vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(rect);
  return { grip, title, panel, dismiss, capture };
}

it.each([
  ["nw", 160, 80, 540, 395],
  ["ne", 200, 80, 460, 395],
  ["se", 200, 100, 460, 355],
  ["sw", 160, 100, 540, 355],
] as const)("resizes from %s, saves on release and resets from that same corner", (corner, left, top, width, height) => {
  const { panel } = fixture();
  const handle = panel.querySelector<HTMLElement>(`[data-resize-corner="${corner}"]`)!;
  const start = { pointerId: 5, button: 0, isPrimary: true, clientX: 300, clientY: 200 };
  fireEvent.pointerDown(handle, start);
  fireEvent.pointerMove(handle, { ...start, clientX: 260, clientY: 180 });
  for (const [field, value] of Object.entries({ left, top, width, height })) {
    expect(panel.style.getPropertyValue("--dialog-" + field)).toBe(value + "px");
  }
  expect(readDialogSize("editor")).toBeUndefined();
  fireEvent.pointerUp(handle, start);
  expect(readDialogSize("editor")).toEqual({ width, height });
  fireEvent.doubleClick(handle);
  expect(panel).not.toHaveAttribute("data-dialog-placed");
  expect(readDialogSize("editor")).toBeUndefined();
});

it("only writes changed coordinates and stops writing at the viewport edge", () => {
  const { title, panel } = fixture();
  const start = { pointerId: 3, button: 0, isPrimary: true, clientX: 300, clientY: 110 };
  fireEvent.pointerDown(title, start);
  fireEvent.pointerMove(title, { ...start, clientX: 250 });
  const write = vi.spyOn(panel.style, "setProperty");
  fireEvent.pointerMove(title, { ...start, clientX: 0 });
  expect(write).toHaveBeenCalledExactlyOnceWith("--dialog-left", "8px");
  write.mockClear();
  fireEvent.pointerMove(title, { ...start, clientX: -50 });
  expect(write).not.toHaveBeenCalled();
  fireEvent.pointerUp(title, start);
});

it("keeps all four corners on a scrolling panel and rolls back a cancelled resize", () => {
  const { panel } = fixture();
  panel.scrollTop = 130;
  fireEvent.scroll(panel);
  const corners = panel.querySelectorAll<HTMLElement>("[data-resize-corner]");
  expect(corners).toHaveLength(4);
  for (const corner of corners) expect(corner.style.translate).toBe("0px 130px");
  const start = { pointerId: 8, button: 0, isPrimary: true, clientX: 200, clientY: 100 };
  fireEvent.pointerDown(corners[0], start);
  fireEvent.pointerMove(corners[0], { ...start, clientX: 160 });
  expect(panel).toHaveAttribute("data-dialog-placed");
  fireEvent.pointerCancel(corners[0], start);
  expect(panel).not.toHaveAttribute("data-dialog-placed");
  expect(readDialogSize("editor")).toBeUndefined();
});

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

it("keeps a larger preference on each axis that a constrained resize could not change", () => {
  saveDialogSize("editor", { width: 860, height: 680 });
  vi.stubGlobal("innerWidth", 600);
  vi.stubGlobal("innerHeight", 400);
  const { grip, panel } = fixture(new DOMRect(8, 8, 584, 384));
  const handle = panel.querySelector<HTMLElement>('[data-resize-corner="ne"]')!;
  const start = { pointerId: 1, button: 0, isPrimary: true, clientX: 585, clientY: 15 };
  fireEvent.pointerDown(handle, start);
  fireEvent.pointerMove(handle, { ...start, clientX: 670, clientY: -40 });
  fireEvent.pointerUp(handle, start);
  expect(readDialogSize("editor")).toEqual({ width: 860, height: 680 });
  fireEvent.keyDown(grip, { key: "ArrowLeft" });
  expect(readDialogSize("editor")).toEqual({ width: 860, height: 680 });
  fireEvent.pointerDown(handle, start);
  fireEvent.pointerMove(handle, { ...start, clientX: 505, clientY: -40 });
  fireEvent.pointerUp(handle, start);
  expect(readDialogSize("editor")).toEqual({ width: 504, height: 680 });
  vi.stubGlobal("innerWidth", 1200);
  vi.stubGlobal("innerHeight", 900);
  fireEvent.resize(window);
  expect(panel.style.getPropertyValue("--dialog-width")).toBe("504px");
  expect(panel.style.getPropertyValue("--dialog-height")).toBe("680px");
});

it("recomputes corner offsets from content alone after a scrolled panel changes size", () => {
  const callbacks = new Map<Element, () => void>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) {}
    observe(element: Element) { callbacks.set(element, this.callback); }
    disconnect() {}
  });
  const { panel, title, grip } = fixture();
  let limit = 300;
  // A translated bottom grip can itself keep scrollTop above the new content limit.
  Object.defineProperty(panel, "scrollTop", { get: () => Math.max(limit, parseFloat(grip.style.translate.split(" ")[1]) || 0) });
  fireEvent.scroll(panel);
  expect(grip.style.translate).toBe("0px 300px");
  limit = 120;
  callbacks.get(panel)?.();
  expect(grip.style.translate).toBe("0px 120px");
  limit = 0;
  callbacks.get(title)?.();
  expect(panel.scrollTop).toBe(0);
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
