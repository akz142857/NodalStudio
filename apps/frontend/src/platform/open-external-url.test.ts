import { afterEach, describe, expect, it, vi } from "vitest";
import * as platformModule from "./index";
import { openPlatformExternalUrl, sanitizeExternalHttpUrl } from "./open-external-url";

describe("open-external-url", () => {
  const originalOpen = window.open;

  afterEach(() => {
    window.open = originalOpen;
    vi.restoreAllMocks();
  });

  it("allows only valid http(s) URLs without control characters", () => {
    expect(sanitizeExternalHttpUrl("https://github.com/org/repo/pull/42")).toBe(
      "https://github.com/org/repo/pull/42",
    );
    expect(sanitizeExternalHttpUrl("http://example.com/status")).toBe("http://example.com/status");
    expect(sanitizeExternalHttpUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeExternalHttpUrl("file:///etc/passwd")).toBeNull();
    expect(sanitizeExternalHttpUrl("data:text/html,<h1>x</h1>")).toBeNull();
    expect(sanitizeExternalHttpUrl("https://github.com/a\nb")).toBeNull();
    expect(sanitizeExternalHttpUrl("")).toBeNull();
  });

  it("never falls back to window.open when desktop terminal.openUrl rejects", async () => {
    const windowOpen = vi.fn();
    window.open = windowOpen;
    const openUrl = vi.fn().mockRejectedValue(new Error("blocked"));
    vi.spyOn(platformModule, "getPlatform").mockReturnValue({
      terminal: { openUrl },
    } as never);

    openPlatformExternalUrl("javascript:alert(1)");
    expect(openUrl).not.toHaveBeenCalled();
    expect(windowOpen).not.toHaveBeenCalled();

    openPlatformExternalUrl("https://github.com/org/repo/pull/42");
    await Promise.resolve();
    expect(openUrl).toHaveBeenCalledWith("https://github.com/org/repo/pull/42");
    expect(windowOpen).not.toHaveBeenCalled();
  });
});
