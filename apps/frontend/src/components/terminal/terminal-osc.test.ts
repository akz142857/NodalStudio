import { describe, expect, it } from "vitest";
import { applyOsc6, parseOsc777, parseOsc9 } from "./terminal-osc";

describe("terminal-osc", () => {
  it("parses OSC 9;4 progress states and OSC 9 notifications", () => {
    expect(parseOsc9("4;0")).toEqual({ kind: "progress", progress: undefined });
    expect(parseOsc9("4;1;45")).toEqual({
      kind: "progress",
      progress: { state: "normal", value: 45 },
    });
    expect(parseOsc9("4;2;100")).toEqual({
      kind: "progress",
      progress: { state: "error", value: 100 },
    });
    expect(parseOsc9("4;3")).toEqual({
      kind: "progress",
      progress: { state: "indeterminate" },
    });
    expect(parseOsc9("4;4;70")).toEqual({
      kind: "progress",
      progress: { state: "warning", value: 70 },
    });
    expect(parseOsc9("4;1;999")).toEqual({
      kind: "progress",
      progress: { state: "normal", value: 100 },
    });
    expect(parseOsc9("Build finished")).toEqual({
      kind: "notify",
      message: "Build finished",
    });
  });

  it("applies and resets iTerm2 OSC 6 RGB tab colors", () => {
    const r = applyOsc6("1;bg;red;brightness;255", {});
    expect(r).toEqual({ next: { r: 255 }, color: "rgb(255, 0, 0)" });

    const g = applyOsc6("1;bg;green;brightness;128", r!.next);
    expect(g).toEqual({ next: { r: 255, g: 128 }, color: "rgb(255, 128, 0)" });

    const b = applyOsc6("1;bg;blue;brightness;64", g!.next);
    expect(b).toEqual({ next: { r: 255, g: 128, b: 64 }, color: "rgb(255, 128, 64)" });

    const reset = applyOsc6("1;bg;*;default", b!.next);
    expect(reset).toEqual({ next: {}, color: null });
  });

  it("parses OSC 777 notifications", () => {
    expect(parseOsc777("notify;Claude Code;Waiting for approval")).toEqual({
      title: "Claude Code",
      body: "Waiting for approval",
    });
    expect(parseOsc777("other;foo")).toBeUndefined();
  });
});
