import { afterEach, describe, expect, it, vi } from "vitest";
import { writeTerminalClipboard } from "./terminal-clipboard";
import { applyOsc6, MAX_OSC52_BASE64_LENGTH, parseOsc52, parseOsc777, parseOsc9 } from "./terminal-osc";

function toBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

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

  it("parses write-only OSC 52 clipboard payloads including UTF-8 CJK and unpadded base64", () => {
    expect(parseOsc52(`c;${toBase64Utf8("的设计")}`)).toEqual({ text: "的设计" });
    expect(parseOsc52(`;${toBase64Utf8("hello world")}`)).toEqual({ text: "hello world" });
    expect(parseOsc52(`cp;${toBase64Utf8("line 1\nline 2").replace(/=+$/, "")}`)).toEqual({
      text: "line 1\nline 2",
    });
    expect(parseOsc52(`p;${toBase64Utf8("abc").slice(0, 2)}\r\n${toBase64Utf8("abc").slice(2)}`)).toEqual({
      text: "abc",
    });
  });

  it("rejects OSC 52 read queries, empty clears, malformed base64, and oversized payloads", () => {
    expect(parseOsc52("c;?")).toBeUndefined();
    expect(parseOsc52(";?")).toBeUndefined();
    expect(parseOsc52("c;")).toBeUndefined();
    expect(parseOsc52("c;not!valid*base64")).toBeUndefined();
    expect(parseOsc52("c;a")).toBeUndefined();
    expect(parseOsc52("z;aGVsbG8=")).toBeUndefined();
    expect(parseOsc52("no-semicolon")).toBeUndefined();
    expect(parseOsc52(`c;${"A".repeat(MAX_OSC52_BASE64_LENGTH + 4)}`)).toBeUndefined();
    expect(parseOsc52(`c;${" ".repeat(MAX_OSC52_BASE64_LENGTH * 2 + 1)}aGVsbG8=`)).toBeUndefined();
  });
});

describe("writeTerminalClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("prefers the native desktop clipboard bridge and falls back to navigator.clipboard", async () => {
    const nativeWrite = vi.fn().mockResolvedValue(undefined);
    const webWrite = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: webWrite } });

    expect(await writeTerminalClipboard("的设计", { writeClipboardText: nativeWrite })).toBe(true);
    expect(nativeWrite).toHaveBeenCalledWith("的设计");
    expect(webWrite).not.toHaveBeenCalled();

    nativeWrite.mockRejectedValueOnce(new Error("unavailable"));
    expect(await writeTerminalClipboard("fallback", { writeClipboardText: nativeWrite })).toBe(true);
    expect(webWrite).toHaveBeenCalledWith("fallback");

    expect(await writeTerminalClipboard("", { writeClipboardText: nativeWrite })).toBe(false);
  });
});
