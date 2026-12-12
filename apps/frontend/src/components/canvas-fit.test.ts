import { expect, it, vi } from "vitest";
import { canvasDuration, canvasFitPadding } from "./canvas-fit";

it("applies zoom once and follows a dock dragged from the bottom to the top", () => {
  const root = document.createElement("div");
  root.innerHTML = '<div class="schema-canvas-surface"><div class="canvas-command-bar"></div><div class="diagram-export-actions"><div></div></div></div>';
  const surface = root.firstElementChild!;
  const dock = surface.firstElementChild!;
  const buttons = surface.lastElementChild!.firstElementChild!;
  expect(canvasFitPadding(root)).toBe(0.12);
  Object.defineProperty(surface, "clientHeight", { value: 400 });
  surface.getBoundingClientRect = () => new DOMRect(0, 100, 800, 500);
  buttons.getBoundingClientRect = () => new DOMRect(500, 110, 200, 40);
  dock.getBoundingClientRect = () => new DOMRect(200, 525, 400, 60);
  expect(canvasFitPadding(root)).toMatchObject({ top: "52px", bottom: "92px" });
  dock.getBoundingClientRect = () => new DOMRect(200, 130, 400, 60);
  expect(canvasFitPadding(root)).toMatchObject({ top: "84px", bottom: 0.12 });
});

it("honors reduced motion on canvas navigation", () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" }));
  try { expect(canvasDuration(300)).toBe(0); } finally { vi.unstubAllGlobals(); }
});
