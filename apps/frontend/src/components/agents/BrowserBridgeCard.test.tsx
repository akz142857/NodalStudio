import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as platformModule from "../../platform";
import type {
  BrowserBridgePlatform,
  BrowserBridgeStatus,
  BrowserPickedElement,
  PortProbeResult,
} from "../../platform/browser-bridge";
import { WebPlatform } from "../../platform/web-platform";
import { localPreviewPortsStore } from "../terminal/terminal-preview-ports";
import {
  BrowserPreviewPopoverButton,
  type BrowserBridgeEvidenceItem,
} from "./BrowserBridgeCard";

function createMockBridge(overrides: Partial<BrowserBridgePlatform> = {}) {
  const runningStatus: BrowserBridgeStatus = {
    supported: true,
    state: "running_isolated",
    debugPort: 9222,
    browserName: "Google Chrome",
    profileMode: "ephemeral",
    allowedOrigins: [],
    detectedBinaries: [{ name: "Google Chrome", path: "/Applications/Chrome", kind: "chrome" }],
    pages: [
      {
        targetId: "tab-1",
        title: "Local App",
        url: "http://localhost:5173/",
        allowed: true,
      },
    ],
  };

  const attachedStatus: BrowserBridgeStatus = { ...runningStatus, state: "attached" };
  const stoppedStatus: BrowserBridgeStatus = {
    ...runningStatus,
    state: "disconnected",
    debugPort: null,
    pages: [],
  };

  const pickedElement: BrowserPickedElement = {
    targetId: "tab-1",
    url: "http://localhost:5173/",
    title: "Local App",
    selector: "#checkout-btn",
    tagName: "button",
    textPreview: "Checkout",
    attributes: [["id", "checkout-btn"]],
    boundingBox: { x: 10, y: 20, width: 120, height: 36 },
    computedStyles: [["display", "inline-flex"]],
    screenshotPath: "/tmp/browser-el-1.png",
    screenshotDataUri: "data:image/png;base64,BBBB",
    capturedAt: "2026-12-07T07:00:00Z",
  };

  const openUrl = vi.fn(() => Promise.resolve(runningStatus));

  const bridge: BrowserBridgePlatform = {
    probeLocalPorts: vi.fn((ports: number[]): Promise<PortProbeResult[]> =>
      Promise.resolve(ports.map((port) => ({ port, alive: true }))),
    ),
    getStatus: vi.fn((): Promise<BrowserBridgeStatus> => Promise.resolve(runningStatus)),
    launch: vi.fn((): Promise<BrowserBridgeStatus> => Promise.resolve(runningStatus)),
    attach: vi.fn((): Promise<BrowserBridgeStatus> => Promise.resolve(attachedStatus)),
    stop: vi.fn((): Promise<BrowserBridgeStatus> => Promise.resolve(stoppedStatus)),
    openUrl,
    setAllowedOrigins: vi.fn((origins: string[]): Promise<string[]> => Promise.resolve(origins)),
    captureScreenshot: vi.fn(() =>
      Promise.resolve({
        targetId: "tab-1",
        url: "http://localhost:5173/",
        title: "Local App",
        filePath: "/tmp/browser-shot-1.png",
        dataUri: "data:image/png;base64,AAAA",
        width: 1280,
        height: 720,
        capturedAt: "2026-12-07T07:00:00Z",
      }),
    ),
    captureDiagnostics: vi.fn(() =>
      Promise.resolve({
        targetId: "tab-1",
        url: "http://localhost:5173/",
        title: "Local App",
        consoleLogs: [
          { timestamp: "2026-12-07T07:00:00Z", level: "error", text: "TypeError: x is undefined" },
        ],
        networkFailures: [
          {
            timestamp: "2026-12-07T07:00:00Z",
            method: "GET",
            url: "http://localhost:5173/api/orders",
            status: 500,
          },
        ],
      }),
    ),
    pickElement: vi.fn((): Promise<BrowserPickedElement> => Promise.resolve(pickedElement)),
    ...overrides,
  };

  return { bridge, openUrl };
}

describe("BrowserPreviewPopoverButton", () => {
  beforeEach(() => {
    localPreviewPortsStore.resetForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("opens from composer trigger, toggles interactive mode, and captures screenshot/diagnostics/element evidence", async () => {
    const { bridge: mockBridge, openUrl } = createMockBridge();
    const basePlatform = new WebPlatform();
    vi.spyOn(platformModule, "getPlatform").mockReturnValue(
      Object.assign(basePlatform, { browserBridge: mockBridge }),
    );

    localPreviewPortsStore.recordDetectedUrls(
      [{ url: "http://localhost:5173/", port: 5173 }],
      { terminalSessionId: "term-1", worktreePath: "/repo" },
    );

    const attached: BrowserBridgeEvidenceItem[] = [];
    const onEnableChange = vi.fn();
    const onModeChange = vi.fn();

    render(
      <BrowserPreviewPopoverButton
        repoKey="repo-1"
        worktreePath="/repo"
        enableBrowserMcp
        onEnableBrowserMcpChange={onEnableChange}
        browserMcpMode="observe_only"
        onBrowserMcpModeChange={onModeChange}
        onAttachEvidence={(item) => attached.push(item)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Browser" }));

    await waitFor(() => {
      expect(screen.getByText("Connected")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: ":5173" }));
    await waitFor(() => {
      expect(openUrl).toHaveBeenCalledWith(
        expect.objectContaining({ url: "http://localhost:5173/", profileMode: "ephemeral" }),
      );
    });

    fireEvent.click(screen.getByRole("radio", { name: "Interactive" }));
    expect(onModeChange).toHaveBeenCalledWith("interactive");

    fireEvent.click(screen.getByRole("button", { name: "Screenshot" }));
    await waitFor(() => expect(attached).toHaveLength(1));
    expect(attached[0]?.kind).toBe("screenshot");
    expect(attached[0]?.markdown).toContain("/tmp/browser-shot-1.png");

    // Reopen popover for diagnostics and element pick
    fireEvent.click(screen.getByRole("button", { name: "Browser" }));
    fireEvent.click(screen.getByRole("button", { name: "Console & Net" }));
    await waitFor(() => expect(attached).toHaveLength(2));
    expect(attached[1]?.kind).toBe("diagnostics");
    expect(attached[1]?.markdown).toContain("HTTP 500");

    fireEvent.click(screen.getByRole("button", { name: "Browser" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick Element" }));
    await waitFor(() => expect(attached).toHaveLength(3));
    expect(attached[2]?.kind).toBe("element");
    expect(attached[2]?.markdown).toContain("#checkout-btn");
  });

  it("auto-opens detected local preview URL when capturing while Chrome is standby", async () => {
    const disconnectedStatus: BrowserBridgeStatus = {
      supported: true,
      state: "disconnected",
      debugPort: null,
      browserName: null,
      profileMode: null,
      allowedOrigins: [],
      detectedBinaries: [{ name: "Google Chrome", path: "/Applications/Chrome", kind: "chrome" }],
      pages: [],
    };
    const { bridge, openUrl } = createMockBridge({
      getStatus: vi.fn((): Promise<BrowserBridgeStatus> => Promise.resolve(disconnectedStatus)),
    });
    const basePlatform = new WebPlatform();
    vi.spyOn(platformModule, "getPlatform").mockReturnValue(
      Object.assign(basePlatform, { browserBridge: bridge }),
    );

    localPreviewPortsStore.recordDetectedUrls(
      [{ url: "http://localhost:5173/", port: 5173 }],
      { terminalSessionId: "term-1", worktreePath: "/repo" },
    );

    const attached: BrowserBridgeEvidenceItem[] = [];
    render(
      <BrowserPreviewPopoverButton
        repoKey="repo-1"
        worktreePath="/repo"
        enableBrowserMcp
        onEnableBrowserMcpChange={vi.fn()}
        browserMcpMode="observe_only"
        onBrowserMcpModeChange={vi.fn()}
        onAttachEvidence={(item) => attached.push(item)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Browser" }));
    await waitFor(() => {
      expect(screen.getByText("Auto-start")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Screenshot" }));
    await waitFor(() => {
      expect(openUrl).toHaveBeenCalledWith(
        expect.objectContaining({ url: "http://localhost:5173/", profileMode: "ephemeral" }),
      );
      expect(attached).toHaveLength(1);
    });
  });

  it("degrades cleanly when browser bridge is unsupported (Mac App Store / web)", async () => {
    const unsupportedStatus: BrowserBridgeStatus = {
      supported: false,
      unsupportedReason: "Managed Chrome CDP bridge is unavailable in the Mac App Store sandboxed edition.",
      state: "disconnected",
      debugPort: null,
      browserName: null,
      profileMode: null,
      allowedOrigins: [],
      detectedBinaries: [],
      pages: [],
    };
    const { bridge: unsupportedBridge } = createMockBridge({
      getStatus: vi.fn((): Promise<BrowserBridgeStatus> => Promise.resolve(unsupportedStatus)),
    });
    const basePlatform = new WebPlatform();
    vi.spyOn(platformModule, "getPlatform").mockReturnValue(
      Object.assign(basePlatform, { browserBridge: unsupportedBridge }),
    );

    render(
      <BrowserPreviewPopoverButton
        enableBrowserMcp={false}
        onEnableBrowserMcpChange={vi.fn()}
        browserMcpMode="observe_only"
        onBrowserMcpModeChange={vi.fn()}
        onAttachEvidence={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Browser" }));
    await waitFor(() => {
      expect(screen.getByText(/Mac App Store sandboxed edition/i)).toBeTruthy();
    });
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("does not trigger an extra bridge status probe when toggling agent browser access or closing the popover", async () => {
    const getStatus = vi.fn((): Promise<BrowserBridgeStatus> => Promise.resolve({
      supported: true,
      state: "disconnected",
      debugPort: null,
      browserName: null,
      profileMode: null,
      allowedOrigins: [],
      detectedBinaries: [{ name: "Google Chrome", path: "/Applications/Chrome", kind: "chrome" }],
      pages: [],
    }));
    const { bridge } = createMockBridge({ getStatus });
    const basePlatform = new WebPlatform();
    vi.spyOn(platformModule, "getPlatform").mockReturnValue(
      Object.assign(basePlatform, { browserBridge: bridge }),
    );
    const onEnableChange = vi.fn();

    const { rerender } = render(
      <BrowserPreviewPopoverButton
        enableBrowserMcp={false}
        onEnableBrowserMcpChange={onEnableChange}
        browserMcpMode="observe_only"
        onBrowserMcpModeChange={vi.fn()}
        onAttachEvidence={vi.fn()}
      />,
    );

    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Browser" }));
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole("checkbox"));
    expect(onEnableChange).toHaveBeenCalledWith(true);

    rerender(
      <BrowserPreviewPopoverButton
        enableBrowserMcp
        onEnableBrowserMcpChange={onEnableChange}
        browserMcpMode="observe_only"
        onBrowserMcpModeChange={vi.fn()}
        onAttachEvidence={vi.fn()}
      />,
    );

    // Close the popover; status must not be re-fetched on close.
    fireEvent.click(screen.getByRole("button", { name: "Browser" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(getStatus).toHaveBeenCalledTimes(2);
  });
});
