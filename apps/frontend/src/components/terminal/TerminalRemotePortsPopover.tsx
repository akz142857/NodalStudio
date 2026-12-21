import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { HostTunnelRuntime, SshHostProfile } from "../../platform/ops";
import type { RemoteListeningPort } from "../../platform/terminal";
import { isTunnelActive } from "./ops/ops-store";
import { ActionIcon } from "../ActionIcon";

const QUICK_PORT_PRESETS: { name: string; port: number; kind: "http" | "db" }[] = [
  { name: "PostgreSQL", port: 5432, kind: "db" },
  { name: "MySQL", port: 3306, kind: "db" },
  { name: "Redis", port: 6379, kind: "db" },
  { name: "Jupyter", port: 8888, kind: "http" },
  { name: "Web / API", port: 8080, kind: "http" },
];

export interface TerminalRemotePortsPopoverProps {
  host: SshHostProfile;
  sessionId: string;
  discoverPorts: (sessionId: string) => Promise<RemoteListeningPort[]>;
  runtime?: HostTunnelRuntime;
  forwardingPort: number | null;
  onForwardPort: (port: number, name: string, targetHost: string, existingId?: string) => Promise<void>;
  onCopyAddress: (address: string) => Promise<boolean>;
  onOpenPreviewUrl: (url: string) => Promise<void>;
  onClose: () => void;
}

export function TerminalRemotePortsPopover({
  host, sessionId, discoverPorts, runtime, forwardingPort, onForwardPort, onCopyAddress, onOpenPreviewUrl, onClose,
}: TerminalRemotePortsPopoverProps) {
  const { t } = useI18n();
  const [ports, setPorts] = useState<RemoteListeningPort[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ message: string; failed?: boolean }>();

  useEffect(() => {
    let active = true;
    void discoverPorts(sessionId).then((list) => {
      if (active) {
        setPorts(list);
        setLoading(false);
      }
    }).catch((err) => {
      if (active) {
        setPorts([]);
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    });
    return () => { active = false; };
  }, [discoverPorts, sessionId, refresh]);

  useEffect(() => {
    if (!feedback || feedback.failed) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 2500);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const perform = async (action: () => Promise<void>) => {
    setFeedback(undefined);
    try {
      await action();
    } catch (err) {
      setFeedback({ message: err instanceof Error ? err.message : String(err), failed: true });
    }
  };

  const activeIds = isTunnelActive(runtime) ? runtime?.activeRuleIds ?? [] : [];
  const connectedIds = runtime?.state === "connected" ? runtime.connectedRuleIds ?? activeIds : [];
  const presets = QUICK_PORT_PRESETS.filter((preset) => !ports.some((item) => item.port === preset.port));

  function renderPort(port: number, item?: RemoteListeningPort) {
    const preset = QUICK_PORT_PRESETS.find((entry) => entry.port === port);
    const name = item?.serviceHint ?? preset?.name ?? item?.process ?? "TCP";
    const web = preset?.kind === "http" || ["Web / API", "Vite", "TensorBoard", "HTTP Proxy", "Jupyter"].includes(name)
      || [80, 443, 3000, 3001, 4000, 4173, 5173, 6006, 8000, 8443, 9000].includes(port);
    const targetHost = item?.bindAddress === "::1" ? "::1" : "127.0.0.1";
    // A tunnel to another machine on the same port is not this server's listener.
    const matches = host.tunnels.filter((rule) => rule.kind === "local" && rule.targetPort === port
      && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(rule.bindHost)
      && [targetHost, "localhost"].includes(rule.targetHost ?? "127.0.0.1"));
    const rule = matches.find(({ id }) => connectedIds.includes(id))
      ?? matches.find(({ id }) => activeIds.includes(id)) ?? matches.find(({ enabled }) => enabled) ?? matches[0];
    const connected = rule && connectedIds.includes(rule.id);
    const pending = forwardingPort === port || (rule && activeIds.includes(rule.id));
    const session = rule && runtime?.sessions?.find(({ ruleIds }) => ruleIds.includes(rule.id));
    const reconnecting = (session?.state ?? runtime?.state) === "reconnecting";
    const address = rule && `${rule.bindHost === "::1" ? "[::1]" : rule.bindHost}:${rule.bindPort}`;
    const scheme = port === 443 || port === 8443 ? "https" : "http";
    return (
      <li key={port} className="terminal-port-row">
        <div className="terminal-port-service">
          <ActionIcon name={web ? "globe" : preset?.kind === "db" ? "database" : "server"} />
          <div>
            <strong>{name}</strong> <code>:{port}</code>
            {item && <small>{item.bindAddress}{item.process && item.process !== name ? ` · ${item.process}` : ""}
              {item.pid ? ` (PID ${item.pid})` : ""}</small>}
          </div>
        </div>
        {connected && address ? (
          <div className="terminal-port-actions">
            <span className="terminal-port-connected" role="status">{t("terminal.remotePorts.forwarded")}</span>
            <Button size="small" variant="ghost" title={t("ops.menu.copyTunnelEndpoint")}
              aria-label={t("ops.inspect.copy", { value0: address })}
              onClick={() => void perform(async () => {
                if (!await onCopyAddress(address)) throw new Error(t("terminal.copyMode.failed"));
                setFeedback({ message: t("ops.copiedEndpoint", { value0: address }) });
              })}>
              <code>{address}</code><ActionIcon name="copy" />
            </Button>
            {web && <Button size="small" onClick={() => void perform(() => onOpenPreviewUrl(`${scheme}://${address}`))}>
              {t("terminal.remotePorts.openBrowser")}
            </Button>}
          </div>
        ) : pending ? (
          <span role="status">{t(reconnecting ? "ops.status.reconnecting" : "ops.status.connecting")}</span>
        ) : (
          <Button size="small" disabled={forwardingPort !== null}
            aria-label={t("terminal.remotePorts.forwardService", { name, port: String(port) })}
            onClick={() => void perform(() => onForwardPort(port, name, targetHost, rule?.id))}>
            {t("terminal.remotePorts.forward")}
          </Button>
        )}
      </li>
    );
  }

  const message = feedback ?? (runtime?.lastError ? { message: runtime.lastError, failed: true } : undefined);
  return (
    <ModalSurface label={t("terminal.remotePorts.title")} onDismiss={onClose}>
      <div className="terminal-dialog-backdrop">
        <div className="ds-surface terminal-dialog terminal-remote-ports-dialog">
          <header>
            <div>
              <h2>{t("terminal.remotePorts.title")}</h2>
              <span title={host.name}>{host.name}</span>
            </div>
            <Button size="small" variant="ghost" busy={loading} onClick={() => {
              setLoading(true);
              setError(null);
              setRefresh((value) => value + 1);
            }}>
              <ActionIcon name="refresh" />{t("terminal.remotePorts.refresh")}
            </Button>
          </header>
          <div className="terminal-ports-content">
            <section>
              <h3>{t("terminal.remotePorts.detected")}</h3>
              {loading && <p role="status">{t("terminal.remotePorts.scanning")}</p>}
              {error && <p role="alert">{t("terminal.remotePorts.scanFailed")} {error}</p>}
              {!loading && !error && !ports.length && <p role="status">{t("terminal.remotePorts.empty")}</p>}
              {ports.length > 0 && <ul>{ports.map((item) => renderPort(item.port, item))}</ul>}
            </section>
            {presets.length > 0 && <section>
              <h3>{t("terminal.remotePorts.presets")}</h3>
              <ul>{presets.map(({ port }) => renderPort(port))}</ul>
              <p>{t("terminal.remotePorts.hint")}</p>
            </section>}
          </div>
          <footer className="terminal-dialog-actions">
            <span role={message?.failed ? "alert" : "status"}>{message?.message}</span>
            <Button data-modal-focus onClick={onClose}>{t("terminal.menu.close")}</Button>
          </footer>
          <DialogGrip windowKey="terminal-ports" />
        </div>
      </div>
    </ModalSurface>
  );
}
