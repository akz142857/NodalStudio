import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { getPlatform } from "../../platform";
import {
  formatDiagnosticsEvidenceMarkdown,
  formatPickedElementEvidenceMarkdown,
  formatScreenshotEvidenceMarkdown,
  type BrowserBridgeMcpMode,
  type BrowserBridgeProfileMode,
  type BrowserBridgeStatus,
} from "../../platform/browser-bridge";
import { ActionIcon } from "../ActionIcon";
import { localPreviewPortsStore, useLocalPreviewPorts } from "../terminal/terminal-preview-ports";
import "./browser-bridge-card.css";

let evidenceSequence = 0;
function nextEvidenceId(prefix: string): string {
  evidenceSequence += 1;
  return `${prefix}-${evidenceSequence}`;
}

export interface BrowserBridgeEvidenceItem {
  id: string;
  kind: "screenshot" | "diagnostics" | "element";
  label: string;
  detail?: string;
  markdown: string;
  thumbnailDataUri?: string | null;
  filePath?: string | null;
}

export interface BrowserPreviewPopoverProps {
  repoKey?: string | null;
  worktreePath?: string | null;
  enableBrowserMcp: boolean;
  onEnableBrowserMcpChange: (enabled: boolean) => void;
  browserMcpMode: BrowserBridgeMcpMode;
  onBrowserMcpModeChange: (mode: BrowserBridgeMcpMode) => void;
  defaultProfileMode?: BrowserBridgeProfileMode;
  customBinaryPath?: string | null;
  onAttachEvidence: (item: BrowserBridgeEvidenceItem) => void;
}

export function BrowserPreviewPopoverButton({
  repoKey,
  worktreePath,
  enableBrowserMcp,
  onEnableBrowserMcpChange,
  browserMcpMode,
  onBrowserMcpModeChange,
  defaultProfileMode = "ephemeral",
  customBinaryPath,
  onAttachEvidence,
}: BrowserPreviewPopoverProps) {
  const { t } = useI18n();
  const bridge = getPlatform().browserBridge;
  const terminalApi = getPlatform().terminal;
  const detectedPorts = useLocalPreviewPorts(worktreePath);
  const liveDetectedPorts = detectedPorts.filter((item) => item.alive);

  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<BrowserBridgeStatus | null>(null);
  const [urlDraft, setUrlDraft] = useState("");
  const [profileModeOverride, setProfileModeOverride] = useState<BrowserBridgeProfileMode | null>(null);
  const profileMode = profileModeOverride ?? defaultProfileMode;
  const [selectedTargetId, setSelectedTargetId] = useState<string>("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [attachPortDraft, setAttachPortDraft] = useState("9222");
  const [extraOriginDraft, setExtraOriginDraft] = useState("");

  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);

  const applyStatusUpdate = (next: BrowserBridgeStatus) => {
    setStatus(next);
    setSelectedTargetId((current) => {
      if (next.pages.length === 0) return "";
      if (current && next.pages.some((p) => p.targetId === current)) return current;
      const firstAllowed = next.pages.find((p) => p.allowed) ?? next.pages[0];
      return firstAllowed?.targetId ?? "";
    });
  };

  // Close popover on outside click or Escape key.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchorRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // Sync bridge status once on mount (so the active green dot reflects Chrome started from Terminal)
  // and whenever the popover opens or the window regains focus while open.
  const wasOpenRef = useRef(open);
  useEffect(() => {
    const closing = wasOpenRef.current && !open;
    wasOpenRef.current = open;
    if (!bridge) return;
    let cancelled = false;
    const sync = () => {
      void bridge
        .getStatus(customBinaryPath)
        .then((next) => {
          if (!cancelled) applyStatusUpdate(next);
        })
        .catch(() => {});
    };
    if (!closing) sync();
    if (!open) {
      return () => {
        cancelled = true;
      };
    }
    window.addEventListener("focus", sync);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", sync);
    };
  }, [bridge, customBinaryPath, open]);

  const detectedPortsKey = detectedPorts.map((item) => item.port).join(",");
  useEffect(() => {
    if (!bridge || !open || !detectedPortsKey) return;
    const ports = detectedPortsKey
      .split(",")
      .map((raw) => Number.parseInt(raw, 10))
      .filter((port) => Number.isInteger(port) && port > 0);
    if (ports.length === 0) return;
    void bridge
      .probeLocalPorts(ports)
      .then((results) => localPreviewPortsStore.applyProbeResults(results))
      .catch(() => {});
  }, [bridge, detectedPortsKey, open]);

  const isRunning = status?.state === "running_isolated" || status?.state === "attached";
  const isSupported = status ? status.supported : Boolean(bridge);
  const firstCandidateUrl = urlDraft.trim() || liveDetectedPorts[0]?.url || "";

  const ensureChromeOpenForCapture = async (): Promise<
    { ready: true; targetId: string | null } | { ready: false }
  > => {
    if (!bridge) return { ready: false };
    if (isRunning) return { ready: true, targetId: selectedTargetId || null };
    if (!firstCandidateUrl) {
      setErrorText(t("agentsWorkspace.browserBridge.enterUrlToCapture"));
      urlInputRef.current?.focus();
      return { ready: false };
    }
    const next = await bridge.openUrl({
      url: firstCandidateUrl,
      profileMode,
      repoKey: repoKey ?? null,
      binaryPath: customBinaryPath ?? null,
    });
    applyStatusUpdate(next);
    const firstAllowed = next.pages.find((p) => p.allowed) ?? next.pages[0];
    return { ready: true, targetId: firstAllowed?.targetId ?? null };
  };

  const handleOpenPreview = async (targetUrl: string) => {
    const trimmed = targetUrl.trim();
    if (!trimmed) return;
    setErrorText(null);
    if (!bridge || !isSupported) {
      if (terminalApi) {
        await terminalApi.openUrl(trimmed).catch((err) => {
          setErrorText(err instanceof Error ? err.message : String(err));
        });
      }
      return;
    }
    setBusyAction("open");
    try {
      const next = await bridge.openUrl({
        url: trimmed,
        profileMode,
        repoKey: repoKey ?? null,
        binaryPath: customBinaryPath ?? null,
      });
      applyStatusUpdate(next);
      // Opening a preview from Agents implies the user wants the agent to be able to inspect it.
      if (!enableBrowserMcp) {
        onEnableBrowserMcpChange(true);
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleStop = async () => {
    if (!bridge) return;
    setErrorText(null);
    setBusyAction("stop");
    try {
      const next = await bridge.stop();
      applyStatusUpdate(next);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleAttachPort = async () => {
    if (!bridge) return;
    const port = Number.parseInt(attachPortDraft.trim(), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setErrorText(t("agentsWorkspace.browserBridge.invalidPort"));
      return;
    }
    setErrorText(null);
    setBusyAction("attach");
    try {
      const next = await bridge.attach(port);
      applyStatusUpdate(next);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddOrigin = async () => {
    if (!bridge) return;
    const candidate = extraOriginDraft.trim();
    if (!candidate) return;
    setErrorText(null);
    try {
      const current = status?.allowedOrigins ?? [];
      const updated = await bridge.setAllowedOrigins([...current, candidate]);
      setExtraOriginDraft("");
      setStatus((prev) => (prev ? { ...prev, allowedOrigins: updated } : prev));
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveOrigin = async (origin: string) => {
    if (!bridge) return;
    try {
      const current = status?.allowedOrigins ?? [];
      const updated = await bridge.setAllowedOrigins(current.filter((item) => item !== origin));
      setStatus((prev) => (prev ? { ...prev, allowedOrigins: updated } : prev));
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCaptureScreenshot = async () => {
    if (!bridge) return;
    setErrorText(null);
    setBusyAction("screenshot");
    try {
      const target = await ensureChromeOpenForCapture();
      if (!target.ready) return;
      const shot = await bridge.captureScreenshot({ targetId: target.targetId });
      onAttachEvidence({
        id: nextEvidenceId("shot"),
        kind: "screenshot",
        label: shot.title || shot.url,
        detail: shot.width > 0 ? `${shot.width}×${shot.height}` : "PNG",
        markdown: formatScreenshotEvidenceMarkdown(shot),
        thumbnailDataUri: shot.dataUri,
        filePath: shot.filePath,
      });
      setOpen(false);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCaptureDiagnostics = async () => {
    if (!bridge) return;
    setErrorText(null);
    setBusyAction("diagnostics");
    try {
      const target = await ensureChromeOpenForCapture();
      if (!target.ready) return;
      const diag = await bridge.captureDiagnostics({ targetId: target.targetId, limit: 40 });
      onAttachEvidence({
        id: nextEvidenceId("diag"),
        kind: "diagnostics",
        label: t("agentsWorkspace.browserBridge.diagnosticsEvidenceLabel", {
          consoleCount: diag.consoleLogs.length,
          networkCount: diag.networkFailures.length,
        }),
        detail: diag.url,
        markdown: formatDiagnosticsEvidenceMarkdown(diag),
      });
      setOpen(false);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handlePickElement = async () => {
    if (!bridge) return;
    setErrorText(null);
    setBusyAction("pick");
    try {
      const target = await ensureChromeOpenForCapture();
      if (!target.ready) return;
      const el = await bridge.pickElement({ targetId: target.targetId });
      onAttachEvidence({
        id: nextEvidenceId("el"),
        kind: "element",
        label: el.selector,
        detail: `<${el.tagName}>`,
        markdown: formatPickedElementEvidenceMarkdown(el),
        thumbnailDataUri: el.screenshotDataUri ?? null,
        filePath: el.screenshotPath ?? null,
      });
      setOpen(false);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const triggerActive = enableBrowserMcp || isRunning;

  return (
    <div className="browser-popover-anchor" ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className="browser-popover-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-open={open ? "true" : "false"}
        data-active={triggerActive ? "true" : "false"}
        title={t("agentsWorkspace.browserBridge.triggerTooltip")}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ActionIcon name="globe" />
        <span>{t("agentsWorkspace.browserBridge.triggerLabel")}</span>
        {triggerActive && <span className="browser-popover-dot" aria-hidden="true" />}
      </button>

      {open && (
        <div
          className="browser-popover-panel"
          role="dialog"
          aria-label={t("agentsWorkspace.browserBridge.title")}
        >
          {isSupported ? (
            <>
              <div className="browser-popover-section">
                <div className="browser-popover-header-row">
                  <label className="browser-popover-toggle">
                    <input
                      type="checkbox"
                      checked={enableBrowserMcp}
                      onChange={(e) => onEnableBrowserMcpChange(e.target.checked)}
                    />
                    <span>{t("agentsWorkspace.browserBridge.agentAccessLabel")}</span>
                  </label>
                  <span className="browser-popover-status" data-running={isRunning ? "true" : "false"}>
                    {isRunning && <span className="browser-popover-dot" aria-hidden="true" />}
                    <span>
                      {isRunning
                        ? t("agentsWorkspace.browserBridge.statusConnected")
                        : t("agentsWorkspace.browserBridge.statusStandby")}
                    </span>
                  </span>
                </div>

                {enableBrowserMcp && (
                  <>
                    <div
                      className="browser-popover-segment"
                      role="radiogroup"
                      aria-label={t("agentsWorkspace.browserBridge.mcpModeLabel")}
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={browserMcpMode === "observe_only"}
                        className="browser-popover-segment-btn"
                        data-selected={browserMcpMode === "observe_only" ? "true" : "false"}
                        onClick={() => onBrowserMcpModeChange("observe_only")}
                      >
                        {t("agentsWorkspace.browserBridge.modeObserveOnly")}
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={browserMcpMode === "interactive"}
                        className="browser-popover-segment-btn"
                        data-selected={browserMcpMode === "interactive" ? "true" : "false"}
                        onClick={() => onBrowserMcpModeChange("interactive")}
                      >
                        {t("agentsWorkspace.browserBridge.modeInteractive")}
                      </button>
                    </div>
                    <p className="browser-popover-hint">
                      {t("agentsWorkspace.browserBridge.autoLaunchHint")}
                    </p>
                  </>
                )}
              </div>

              <div className="browser-popover-divider" />

              <div className="browser-popover-section">
                <div className="browser-popover-capture-grid">
                  <button
                    type="button"
                    className="browser-popover-action-btn"
                    data-active={busyAction === "pick" ? "true" : "false"}
                    disabled={busyAction !== null}
                    onClick={() => void handlePickElement()}
                  >
                    {busyAction === "pick"
                      ? t("agentsWorkspace.browserBridge.pickingElement")
                      : t("agentsWorkspace.browserBridge.pickElement")}
                  </button>
                  <button
                    type="button"
                    className="browser-popover-action-btn"
                    disabled={busyAction !== null}
                    onClick={() => void handleCaptureScreenshot()}
                  >
                    {t("agentsWorkspace.browserBridge.captureScreenshot")}
                  </button>
                  <button
                    type="button"
                    className="browser-popover-action-btn"
                    disabled={busyAction !== null}
                    onClick={() => void handleCaptureDiagnostics()}
                  >
                    {t("agentsWorkspace.browserBridge.captureDiagnostics")}
                  </button>
                </div>

                {liveDetectedPorts.length > 0 && (
                  <div className="browser-popover-ports">
                    {liveDetectedPorts.slice(0, 5).map((entry) => (
                      <button
                        key={entry.key}
                        type="button"
                        className="browser-popover-port-chip"
                        title={t("agentsWorkspace.browserBridge.openUrlTitle", { url: entry.url })}
                        onClick={() => {
                          setUrlDraft(entry.url);
                          void handleOpenPreview(entry.url);
                        }}
                      >
                        <span className="browser-popover-dot" aria-hidden="true" />
                        <span>:{entry.port}</span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="browser-popover-url-row">
                  <input
                    ref={urlInputRef}
                    type="url"
                    className="browser-popover-input"
                    value={urlDraft}
                    placeholder={liveDetectedPorts[0]?.url ?? "http://localhost:5173"}
                    aria-label={t("agentsWorkspace.browserBridge.urlInputLabel")}
                    onChange={(e) => setUrlDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleOpenPreview(urlDraft || liveDetectedPorts[0]?.url || "");
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="browser-popover-action-btn"
                    disabled={busyAction !== null || !(urlDraft.trim() || liveDetectedPorts[0]?.url)}
                    onClick={() => void handleOpenPreview(urlDraft || liveDetectedPorts[0]?.url || "")}
                  >
                    {t("agentsWorkspace.browserBridge.openAction")}
                  </button>
                </div>

                {isRunning && status && status.pages.length > 1 && (
                  <select
                    className="browser-popover-select"
                    aria-label={t("agentsWorkspace.browserBridge.activeTabLabel")}
                    value={selectedTargetId}
                    onChange={(e) => setSelectedTargetId(e.target.value)}
                  >
                    {status.pages.map((page) => (
                      <option key={page.targetId} value={page.targetId}>
                        {(page.title || page.url).slice(0, 44)}
                        {page.allowed ? "" : " (blocked)"}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="browser-popover-header-row">
                <button
                  type="button"
                  className="browser-popover-link-btn"
                  aria-expanded={showAdvanced}
                  onClick={() => setShowAdvanced((prev) => !prev)}
                >
                  {showAdvanced
                    ? t("agentsWorkspace.browserBridge.hideAdvanced")
                    : t("agentsWorkspace.browserBridge.showAdvanced")}
                </button>
                {isRunning && (
                  <button
                    type="button"
                    className="browser-popover-link-btn"
                    disabled={busyAction !== null}
                    onClick={() => void handleStop()}
                  >
                    {t("agentsWorkspace.browserBridge.stopAction")}
                  </button>
                )}
              </div>

              {showAdvanced && (
                <div className="browser-popover-advanced">
                  <select
                    className="browser-popover-select"
                    aria-label={t("agentsWorkspace.browserBridge.profileModeLabel")}
                    value={profileMode}
                    disabled={isRunning}
                    onChange={(e) => setProfileModeOverride(e.target.value as BrowserBridgeProfileMode)}
                  >
                    <option value="ephemeral">{t("agentsWorkspace.browserBridge.profileEphemeral")}</option>
                    <option value="project">{t("agentsWorkspace.browserBridge.profileProject")}</option>
                  </select>
                  <div className="browser-popover-url-row">
                    <input
                      type="text"
                      className="browser-popover-input"
                      value={attachPortDraft}
                      placeholder="9222"
                      aria-label={t("agentsWorkspace.browserBridge.attachPortLabel")}
                      onChange={(e) => setAttachPortDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="browser-popover-action-btn"
                      disabled={busyAction !== null}
                      onClick={() => void handleAttachPort()}
                    >
                      {t("agentsWorkspace.browserBridge.attachAction")}
                    </button>
                  </div>
                  <div className="browser-popover-url-row">
                    <input
                      type="url"
                      className="browser-popover-input"
                      value={extraOriginDraft}
                      placeholder="https://staging.example.com"
                      aria-label={t("agentsWorkspace.browserBridge.extraOriginLabel")}
                      onChange={(e) => setExtraOriginDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="browser-popover-action-btn"
                      disabled={busyAction !== null || !extraOriginDraft.trim()}
                      onClick={() => void handleAddOrigin()}
                    >
                      {t("agentsWorkspace.browserBridge.addOriginAction")}
                    </button>
                  </div>
                  {status && status.allowedOrigins.length > 0 && (
                    <div className="browser-popover-ports">
                      {status.allowedOrigins.map((origin) => (
                        <button
                          key={origin}
                          type="button"
                          className="browser-popover-port-chip"
                          title={t("agentsWorkspace.browserBridge.removeOriginTitle")}
                          onClick={() => void handleRemoveOrigin(origin)}
                        >
                          <span>{origin} ×</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="browser-popover-section">
              <p className="browser-popover-hint">
                {status?.unsupportedReason ?? t("agentsWorkspace.browserBridge.statusFallback")}
              </p>
              <div className="browser-popover-url-row">
                <input
                  type="url"
                  className="browser-popover-input"
                  value={urlDraft}
                  placeholder={liveDetectedPorts[0]?.url ?? "http://localhost:5173"}
                  aria-label={t("agentsWorkspace.browserBridge.urlInputLabel")}
                  onChange={(e) => setUrlDraft(e.target.value)}
                />
                <button
                  type="button"
                  className="browser-popover-action-btn"
                  disabled={!(urlDraft.trim() || liveDetectedPorts[0]?.url)}
                  onClick={() => void handleOpenPreview(urlDraft || liveDetectedPorts[0]?.url || "")}
                >
                  {t("agentsWorkspace.browserBridge.openAction")}
                </button>
              </div>
            </div>
          )}

          {errorText && (
            <p className="browser-popover-error" role="alert">
              {errorText}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
