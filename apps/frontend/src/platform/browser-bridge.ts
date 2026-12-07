import { invoke } from "./desktop-invoke";
import type { BrowserBridgeMcpMode, BrowserBridgeProfileMode } from "./settings-types";

export interface DetectedBrowserBinary {
  name: string;
  path: string;
  kind: string;
}

export interface PortProbeResult {
  port: number;
  alive: boolean;
}

export interface BrowserPageInfo {
  targetId: string;
  title: string;
  url: string;
  allowed: boolean;
}

export type BrowserBridgeRuntimeState = "disconnected" | "running_isolated" | "attached";

export interface BrowserBridgeStatus {
  supported: boolean;
  unsupportedReason?: string | null;
  state: BrowserBridgeRuntimeState;
  debugPort?: number | null;
  browserName?: string | null;
  profileMode?: BrowserBridgeProfileMode | null;
  allowedOrigins: string[];
  detectedBinaries: DetectedBrowserBinary[];
  pages: BrowserPageInfo[];
}

export interface BrowserConsoleEntry {
  timestamp: string;
  level: string;
  text: string;
  url?: string | null;
  lineNumber?: number | null;
}

export interface BrowserNetworkFailure {
  timestamp: string;
  method: string;
  url: string;
  status?: number | null;
  statusText?: string | null;
  errorText?: string | null;
  resourceType?: string | null;
}

export interface BrowserScreenshotResult {
  targetId: string;
  url: string;
  title: string;
  filePath: string;
  dataUri: string;
  width: number;
  height: number;
  capturedAt: string;
}

export interface ElementBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserPickedElement {
  targetId: string;
  url: string;
  title: string;
  selector: string;
  tagName: string;
  textPreview: string;
  attributes: Array<[string, string]>;
  boundingBox?: ElementBoundingBox | null;
  computedStyles: Array<[string, string]>;
  screenshotPath?: string | null;
  screenshotDataUri?: string | null;
  capturedAt: string;
}

export interface BrowserDiagnosticsResult {
  targetId: string;
  url: string;
  title: string;
  consoleLogs: BrowserConsoleEntry[];
  networkFailures: BrowserNetworkFailure[];
}

export interface LaunchBrowserBridgeInput {
  profileMode?: BrowserBridgeProfileMode;
  repoKey?: string | null;
  initialUrl?: string | null;
  binaryPath?: string | null;
}

export interface OpenBrowserBridgeUrlInput {
  url: string;
  profileMode?: BrowserBridgeProfileMode;
  repoKey?: string | null;
  binaryPath?: string | null;
}

export interface CaptureScreenshotInput {
  targetId?: string | null;
  selector?: string | null;
}

export interface CaptureDiagnosticsInput {
  targetId?: string | null;
  level?: string | null;
  limit?: number;
}

export interface PickElementInput {
  targetId?: string | null;
}

export interface BrowserBridgePlatform {
  probeLocalPorts(ports: number[]): Promise<PortProbeResult[]>;
  getStatus(binaryPath?: string | null): Promise<BrowserBridgeStatus>;
  launch(input?: LaunchBrowserBridgeInput): Promise<BrowserBridgeStatus>;
  attach(port: number): Promise<BrowserBridgeStatus>;
  stop(): Promise<BrowserBridgeStatus>;
  openUrl(input: OpenBrowserBridgeUrlInput): Promise<BrowserBridgeStatus>;
  setAllowedOrigins(origins: string[]): Promise<string[]>;
  captureScreenshot(input?: CaptureScreenshotInput): Promise<BrowserScreenshotResult>;
  captureDiagnostics(input?: CaptureDiagnosticsInput): Promise<BrowserDiagnosticsResult>;
  pickElement(input?: PickElementInput): Promise<BrowserPickedElement>;
}

export function createTauriBrowserBridgePlatform(): BrowserBridgePlatform {
  return {
    probeLocalPorts: (ports) => invoke<PortProbeResult[]>("probe_local_preview_ports", { ports }),
    getStatus: (binaryPath) =>
      invoke<BrowserBridgeStatus>("browser_bridge_status", { binaryPath: binaryPath ?? null }),
    launch: (input) => invoke<BrowserBridgeStatus>("browser_bridge_launch", { input: input ?? null }),
    attach: (port) => invoke<BrowserBridgeStatus>("browser_bridge_attach", { port }),
    stop: () => invoke<BrowserBridgeStatus>("browser_bridge_stop"),
    openUrl: (input) => invoke<BrowserBridgeStatus>("browser_bridge_open_url", { input }),
    setAllowedOrigins: (origins) =>
      invoke<string[]>("browser_bridge_set_allowed_origins", { origins }),
    captureScreenshot: (input) =>
      invoke<BrowserScreenshotResult>("browser_bridge_capture_screenshot", { input: input ?? null }),
    captureDiagnostics: (input) =>
      invoke<BrowserDiagnosticsResult>("browser_bridge_capture_diagnostics", { input: input ?? null }),
    pickElement: (input) =>
      invoke<BrowserPickedElement>("browser_bridge_pick_element", { input: input ?? null }),
  };
}

export function createWebBrowserBridgePlatform(): BrowserBridgePlatform {
  const unsupported = (action: string): Promise<never> =>
    Promise.reject(new Error(`Browser bridge (${action}) is only available in the desktop app.`));
  const unsupportedStatus: BrowserBridgeStatus = {
    supported: false,
    unsupportedReason: "Local Chrome CDP bridge requires the Nodal Studio desktop app.",
    state: "disconnected",
    debugPort: null,
    browserName: null,
    profileMode: null,
    allowedOrigins: [],
    detectedBinaries: [],
    pages: [],
  };
  return {
    probeLocalPorts: () => Promise.resolve([]),
    getStatus: () => Promise.resolve(unsupportedStatus),
    launch: () => unsupported("launch"),
    attach: () => unsupported("attach"),
    stop: () => Promise.resolve(unsupportedStatus),
    openUrl: () => unsupported("openUrl"),
    setAllowedOrigins: () => Promise.resolve([]),
    captureScreenshot: () => unsupported("captureScreenshot"),
    captureDiagnostics: () => unsupported("captureDiagnostics"),
    pickElement: () => unsupported("pickElement"),
  };
}

export function formatScreenshotEvidenceMarkdown(shot: BrowserScreenshotResult): string {
  const dims = shot.width > 0 && shot.height > 0 ? `${shot.width}×${shot.height}` : "PNG";
  return [
    "### Browser Screenshot Evidence",
    `- Page: ${shot.title || shot.url} (${shot.url})`,
    `- File: \`${shot.filePath}\` (${dims})`,
    "",
  ].join("\n");
}

export function formatDiagnosticsEvidenceMarkdown(diag: BrowserDiagnosticsResult): string {
  const lines: string[] = [
    "### Browser Diagnostics Evidence",
    `- Page: ${diag.title || diag.url} (${diag.url})`,
  ];
  if (diag.consoleLogs.length > 0) {
    lines.push("", "#### Console Logs");
    for (const entry of diag.consoleLogs.slice(-25)) {
      const loc = entry.url ? ` (${entry.url}${entry.lineNumber ? `:${entry.lineNumber}` : ""})` : "";
      lines.push(`- [${entry.level.toUpperCase()}] ${entry.text}${loc}`);
    }
  }
  if (diag.networkFailures.length > 0) {
    lines.push("", "#### Network Failures");
    for (const fail of diag.networkFailures.slice(-25)) {
      const status = fail.status ? `HTTP ${fail.status}${fail.statusText ? ` ${fail.statusText}` : ""}` : (fail.errorText ?? "Failed");
      lines.push(`- ${fail.method} ${fail.url} -> ${status}`);
    }
  }
  if (diag.consoleLogs.length === 0 && diag.networkFailures.length === 0) {
    lines.push("- No console errors or failed network requests recorded yet.");
  }
  lines.push("");
  return lines.join("\n");
}

export function formatPickedElementEvidenceMarkdown(el: BrowserPickedElement): string {
  const lines: string[] = [
    "### Browser Element Evidence",
    `- Page: ${el.title || el.url} (${el.url})`,
    `- Selector: \`${el.selector}\` (\`<${el.tagName}>\`)`,
  ];
  if (el.textPreview) {
    lines.push(`- Text: ${el.textPreview}`);
  }
  if (el.boundingBox) {
    lines.push(
      `- Box: x=${Math.round(el.boundingBox.x)}, y=${Math.round(el.boundingBox.y)}, w=${Math.round(el.boundingBox.width)}, h=${Math.round(el.boundingBox.height)}`,
    );
  }
  if (el.computedStyles.length > 0) {
    lines.push(
      `- Styles: ${el.computedStyles.map(([k, v]) => `${k}: ${v}`).join("; ")}`,
    );
  }
  if (el.screenshotPath) {
    lines.push(`- Element Screenshot: \`${el.screenshotPath}\``);
  }
  lines.push("");
  return lines.join("\n");
}

export type { BrowserBridgeMcpMode, BrowserBridgeProfileMode };
