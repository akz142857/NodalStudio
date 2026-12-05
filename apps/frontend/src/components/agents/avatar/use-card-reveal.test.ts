import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCardFoil, type CardFoil, type CardFoilTheme } from "./card-foil";
import { useCardReveal } from "./use-card-reveal";

vi.mock("./card-foil", () => ({ createCardFoil: vi.fn() }));

function mountReveal(reduceMotion = false, foilTheme: CardFoilTheme = "circuit", hasFoilHost = true) {
  const card = document.createElement("div");
  const host = document.createElement("div");
  Object.defineProperty(host, "clientWidth", { value: 180 });
  const draw = vi.fn<CardFoil["draw"]>();
  const dispose = vi.fn();
  vi.mocked(createCardFoil).mockReturnValue({ draw, dispose });
  const cardRef = { current: card };
  const hostRef = { current: hasFoilHost ? host : null };
  const { rerender } = renderHook(
    ({ active }) => useCardReveal(cardRef, hostRef, { active, reduceMotion, foilTheme }),
    { initialProps: { active: true } },
  );
  return { card, draw, dispose, rerender };
}

describe("upgrade card reveal", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    vi.stubGlobal("WebGL2RenderingContext", class {});
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.mocked(createCardFoil).mockReset();
  });

  it("releases the foil after one reveal and does not replay after panel occlusion", async () => {
    const { card, draw, dispose, rerender } = mountReveal();
    await vi.dynamicImportSettled();
    act(() => { vi.advanceTimersByTime(200); });
    expect(card).toHaveAttribute("data-foil", "true");
    expect(draw).toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(450); });
    expect(card).not.toHaveAttribute("data-revealing");
    expect(card).not.toHaveAttribute("data-foil");
    expect(dispose).toHaveBeenCalledOnce();
    const frameCount = draw.mock.calls.length;
    rerender({ active: false });
    rerender({ active: true });
    act(() => { vi.advanceTimersByTime(700); });
    expect(draw).toHaveBeenCalledTimes(frameCount);
    expect(createCardFoil).toHaveBeenCalledOnce();
  });

  it("settles a lost context and keeps the reduced-motion card static", async () => {
    const { card, dispose } = mountReveal();
    await vi.dynamicImportSettled();
    act(() => { vi.advanceTimersByTime(200); });
    vi.mocked(createCardFoil).mock.calls[0][1]();
    expect(card).not.toHaveAttribute("data-foil");
    expect(dispose).toHaveBeenCalledOnce();
    vi.mocked(createCardFoil).mockClear();
    const staticCard = mountReveal(true).card;
    await vi.dynamicImportSettled();
    act(() => { vi.advanceTimersByTime(100); });
    expect(staticCard).not.toHaveAttribute("data-revealing");
    expect(createCardFoil).not.toHaveBeenCalled();
  });

  it("reveals the portrait-only card without creating a foil renderer", async () => {
    const { card } = mountReveal(false, "jade", false);
    act(() => { vi.advanceTimersByTime(150); });
    expect(card).toHaveAttribute("data-revealing", "true");
    await vi.dynamicImportSettled();
    expect(createCardFoil).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(700); });
    expect(card).not.toHaveAttribute("data-revealing");
  });

  it("continues the CSS reveal when preparing the foil exceeds the time budget", async () => {
    const { card, draw, dispose } = mountReveal();
    vi.mocked(createCardFoil).mockImplementationOnce(() => {
      vi.advanceTimersByTime(100);
      return { draw, dispose };
    });
    await vi.dynamicImportSettled();
    expect(card).toHaveAttribute("data-revealing", "true");
    expect(card).not.toHaveAttribute("data-foil");
    expect(dispose).toHaveBeenCalledOnce();
    expect(draw).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(550); });
    expect(card).not.toHaveAttribute("data-revealing");
  });

  it("lights the jade pattern before sweeping the foil once", async () => {
    const { card, draw, dispose } = mountReveal(false, "jade");
    await vi.dynamicImportSettled();
    expect(createCardFoil).toHaveBeenCalledWith(expect.any(HTMLDivElement), expect.any(Function), "jade");
    act(() => { vi.advanceTimersByTime(175); });
    const earlyFrame = draw.mock.lastCall!;
    expect(earlyFrame[2]).toBe(0);
    expect(earlyFrame[3]).toBeGreaterThan(0);
    act(() => { vi.advanceTimersByTime(270); });
    const sweepFrame = draw.mock.lastCall!;
    expect(sweepFrame[1]).toBeGreaterThan(earlyFrame[1]);
    expect(sweepFrame[2]).toBeGreaterThan(0);
    expect(sweepFrame[3]).toBeLessThan(earlyFrame[3]);
    act(() => { vi.advanceTimersByTime(300); });
    expect(dispose).toHaveBeenCalledOnce();
    expect(card.style.getPropertyValue("--portrait-card-pattern-light")).toBe("");
  });
});
