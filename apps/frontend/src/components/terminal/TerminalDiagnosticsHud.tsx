import { useEffect, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { TerminalPlatform, TerminalSessionDiagnostics } from "../../platform/terminal";
import {
  readTerminalPerfReport,
  resetTerminalPerfSamples,
  setTerminalPerfEnabled,
  type TerminalPerfReport,
} from "./terminal-input-perf";
import type { TerminalPaneModel } from "./terminal-types";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function sameDiagnostics(
  a: TerminalSessionDiagnostics | null,
  b: TerminalSessionDiagnostics | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.unackedBytes === b.unackedBytes
    && a.bytesRead === b.bytesRead
    && a.bytesWritten === b.bytesWritten
    && a.backpressureWaits === b.backpressureWaits
    && a.backpressureWaitMs === b.backpressureWaitMs
    && a.closed === b.closed
    && a.reaped === b.reaped;
}

function samePerf(a: TerminalPerfReport, b: TerminalPerfReport): boolean {
  return a.enabled === b.enabled
    && a.writeToIpcDoneMs.count === b.writeToIpcDoneMs.count
    && a.writeToIpcDoneMs.p95 === b.writeToIpcDoneMs.p95
    && a.probeToRenderMs.count === b.probeToRenderMs.count
    && a.probeToRenderMs.p95 === b.probeToRenderMs.p95;
}

export function TerminalDiagnosticsHud({
  api,
  pane,
  visible,
  onCopyReport,
}: {
  api: Pick<TerminalPlatform, "getDiagnostics">;
  pane: TerminalPaneModel;
  visible: boolean;
  onCopyReport: (json: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [diag, setDiag] = useState<TerminalSessionDiagnostics | null>(null);
  const [perf, setPerf] = useState<TerminalPerfReport>(() => readTerminalPerfReport());

  const activeSessionId = pane.status === "running" ? pane.sessionId : undefined;

  useEffect(() => {
    if (!open || !visible) return;
    const wasEnabled = readTerminalPerfReport().enabled;
    if (!wasEnabled) setTerminalPerfEnabled(true);

    let cancelled = false;
    let timer: number | undefined;

    // Non-overlapping recursive poll: next tick schedules only after current IPC settles.
    const poll = async () => {
      if (cancelled) return;
      const nextPerf = readTerminalPerfReport();
      setPerf((prev) => (samePerf(prev, nextPerf) ? prev : nextPerf));
      if (activeSessionId && api.getDiagnostics) {
        try {
          const snapshot = await api.getDiagnostics(activeSessionId);
          if (!cancelled) setDiag((prev) => (sameDiagnostics(prev, snapshot) ? prev : snapshot));
        } catch {
          if (!cancelled) setDiag((prev) => (prev === null ? prev : null));
        }
      } else if (!cancelled) {
        setDiag((prev) => (prev === null ? prev : null));
      }
      if (!cancelled) {
        timer = window.setTimeout(() => { void poll(); }, 1000);
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      if (!wasEnabled) setTerminalPerfEnabled(false);
    };
  }, [activeSessionId, api, open, visible]);

  const watermarkPct = diag && diag.highWatermarkBytes > 0
    ? Math.min(100, Math.round((diag.unackedBytes / diag.highWatermarkBytes) * 100))
    : 0;

  const copySanitizedReport = () => {
    // Strictly numeric/status metadata — zero terminal text, paths, or hostnames.
    const report = {
      capturedAt: new Date().toISOString(),
      sessionKind: pane.sessionKind ?? (pane.sshHostId ? "ssh" : "local"),
      status: pane.status,
      connectionState: pane.connectionState ?? null,
      flowControl: diag,
      inputLatencyMs: readTerminalPerfReport(),
    };
    onCopyReport(JSON.stringify(report, null, 2));
  };

  return (
    <details
      className="terminal-diagnostics-hud"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{t("terminal.diagnostics.title")}</summary>
      {open && (
        <div className="terminal-diagnostics-body">
          <dl className="terminal-diagnostics-grid">
            <dt>{t("terminal.diagnostics.writeIpcP95")}</dt>
            <dd>
              {perf.writeToIpcDoneMs.count > 0
                ? `${perf.writeToIpcDoneMs.p50} / ${perf.writeToIpcDoneMs.p95} ms (n=${perf.writeToIpcDoneMs.count})`
                : "—"}
            </dd>
            <dt>{t("terminal.diagnostics.echoProbeP95")}</dt>
            <dd>
              {perf.probeToRenderMs.count > 0
                ? `${perf.probeToRenderMs.p50} / ${perf.probeToRenderMs.p95} ms`
                : "—"}
            </dd>
            {diag && (
              <>
                <dt>{t("terminal.diagnostics.unackedBuffer")}</dt>
                <dd>{formatBytes(diag.unackedBytes)} / {formatBytes(diag.highWatermarkBytes)} ({watermarkPct}%)</dd>
                <dt>{t("terminal.diagnostics.backpressure")}</dt>
                <dd>{diag.backpressureWaits} ({diag.backpressureWaitMs} ms)</dd>
                <dt>{t("terminal.diagnostics.throughput")}</dt>
                <dd>↓ {formatBytes(diag.bytesRead)} · ↑ {formatBytes(diag.bytesWritten)}</dd>
              </>
            )}
          </dl>
          <div className="terminal-diagnostics-actions">
            <Button
              type="button"
              size="small"
              variant="ghost"
              onClick={() => {
                resetTerminalPerfSamples();
                setPerf(readTerminalPerfReport());
              }}
            >
              {t("terminal.diagnostics.reset")}
            </Button>
            <Button
              type="button"
              size="small"
              variant="secondary"
              onClick={copySanitizedReport}
            >
              {t("terminal.diagnostics.copyReport")}
            </Button>
          </div>
        </div>
      )}
    </details>
  );
}
