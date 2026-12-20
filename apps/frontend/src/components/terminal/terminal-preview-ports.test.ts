import { describe, expect, it, beforeEach } from "vitest";
import {
  createLocalPreviewStreamScanner,
  extractLocalPreviewUrlsFromText,
  filterPreviewPortsForWorktree,
  localPreviewPortsStore,
} from "./terminal-preview-ports";

describe("terminal-preview-ports", () => {
  beforeEach(() => {
    localPreviewPortsStore.resetForTests();
  });

  it("extracts and normalizes localhost, 127.0.0.1, [::1], and 0.0.0.0 URLs with ANSI stripped", () => {
    const output = [
      "  \u001B[32m➜\u001B[0m  Local:   \u001B[36mhttp://localhost:5173/\u001B[0m",
      "  ➜  Network: http://0.0.0.0:3000/api/health.",
      "  Listening on http://[::1]:8080/docs)",
      "  Ignore public https://example.com:443/app",
    ].join("\n");

    const extracted = extractLocalPreviewUrlsFromText(output);
    expect(extracted).toEqual([
      { url: "http://localhost:5173/", port: 5173 },
      { url: "http://127.0.0.1:3000/api/health", port: 3000 },
      { url: "http://[::1]:8080/docs", port: 8080 },
    ]);
  });

  it("tracks worktree mapping, updates probe liveness, and removes closed sessions", () => {
    localPreviewPortsStore.recordDetectedUrls(
      [{ url: "http://localhost:5173/", port: 5173 }],
      { terminalSessionId: "sess-a", worktreePath: "/repo/.worktrees/wt-a" },
    );
    localPreviewPortsStore.recordDetectedUrls(
      [{ url: "http://localhost:5174/", port: 5174 }],
      { terminalSessionId: "sess-b", worktreePath: "/repo/.worktrees/wt-b" },
    );

    const orderedForB = filterPreviewPortsForWorktree(
      localPreviewPortsStore.getSnapshot(),
      "/repo/.worktrees/wt-b",
    );
    expect(orderedForB[0]?.port).toBe(5174);
    expect(orderedForB[1]?.port).toBe(5173);

    localPreviewPortsStore.applyProbeResults([{ port: 5173, alive: false }]);
    expect(
      localPreviewPortsStore.getSnapshot().find((p) => p.port === 5173)?.alive,
    ).toBe(false);

    localPreviewPortsStore.removeSession("sess-a");
    expect(localPreviewPortsStore.getSnapshot().map((p) => p.port)).toEqual([5174]);
  });

  it("detects URLs split across arbitrarily small PTY chunks", () => {
    const scanner = createLocalPreviewStreamScanner();
    expect(scanner.push("  ➜  Local: ")).toEqual([]);
    expect(scanner.push("\u001B[36mhttp://loc")).toEqual([]);
    expect(scanner.push("alhost:")).toEqual([]);
    expect(scanner.push("5173/app\u001B[0m\n")).toEqual([
      { url: "http://localhost:5173/app", port: 5173 },
    ]);
  });
});

it("never revives a failed port from the overlap window or truncates invalid ports", () => {
  const scanner = createLocalPreviewStreamScanner();
  expect(scanner.push("HTTPS://localhost:5050/\n")).toEqual([{ url: "HTTPS://localhost:5050/", port: 5050 }]);
  expect(scanner.push("new output\n")).toEqual([]);
  expect(scanner.push("http://localhost:111111/ http://localhost:2345@example.org")).toEqual([]);
  const url = "http://localhost:5050/";
  localPreviewPortsStore.resetForTests();
  for (const terminalSessionId of ["a", "b"]) {
    localPreviewPortsStore.recordDetectedUrls([{ url, port: 5050 }], { terminalSessionId, worktreePath: "/repo" });
  }
  const keys = localPreviewPortsStore.getSnapshot().map((entry) => entry.key);
  expect(new Set(keys).size).toBe(2);
  localPreviewPortsStore.resetForTests();
});
