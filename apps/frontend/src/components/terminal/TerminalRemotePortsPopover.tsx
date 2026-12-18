import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { PortForwardRule, SshHostProfile } from "../../platform/ops";
import type { RemoteListeningPort } from "../../platform/terminal";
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
  activeRuleIds: readonly string[];
  onForwardPort: (port: number, name: string) => Promise<void>;
  onCopyAddress: (address: string) => void;
  onOpenPreviewUrl?: (url: string) => void;
  onClose: () => void;
}

export function TerminalRemotePortsPopover({
  host,
  sessionId,
  discoverPorts,
  activeRuleIds,
  onForwardPort,
  onCopyAddress,
  onOpenPreviewUrl,
  onClose,
}: TerminalRemotePortsPopoverProps) {
  const { t } = useI18n();
  const [ports, setPorts] = useState<RemoteListeningPort[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forwardingPort, setForwardingPort] = useState<number | null>(null);

  const loadPorts = async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await discoverPorts(sessionId);
      setPorts(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    void discoverPorts(sessionId).then((list) => {
      if (active) {
        setPorts(list);
        setLoading(false);
      }
    }).catch((err) => {
      if (active) {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    });
    return () => { active = false; };
  }, [discoverPorts, sessionId]);

  const findForwardedRule = (remotePort: number): PortForwardRule | undefined =>
    host.tunnels.find((rule) => (
      rule.kind === "local"
      && rule.targetPort === remotePort
      && activeRuleIds.includes(rule.id)
    ));

  const triggerForward = async (port: number, name: string) => {
    setForwardingPort(port);
    try {
      await onForwardPort(port, name);
    } finally {
      setForwardingPort(null);
    }
  };

  return (
    <ModalSurface label={t("terminal.remotePorts.title")} onDismiss={onClose}>
      <div className="terminal-dialog-backdrop">
        <div className="ds-surface terminal-dialog terminal-remote-ports-dialog">
          <div className="terminal-inline-ai-header">
            <h2>{t("terminal.remotePorts.title")} · {host.name}</h2>
            <Button
              type="button"
              size="small"
              variant="ghost"
              disabled={loading}
              onClick={() => void loadPorts()}
            >
              <ActionIcon name="refresh" />
              {t("terminal.remotePorts.refresh")}
            </Button>
          </div>

          <div className="terminal-remote-ports-section">
            <span className="terminal-paste-meta">{t("terminal.remotePorts.presets")}</span>
            <div className="terminal-qc-choices">
              {QUICK_PORT_PRESETS.map((preset) => {
                const rule = findForwardedRule(preset.port);
                return (
                  <Button
                    key={preset.port}
                    type="button"
                    size="small"
                    variant={rule ? "secondary" : "ghost"}
                    disabled={forwardingPort === preset.port}
                    onClick={() => {
                      if (rule) {
                        onCopyAddress(`${rule.bindHost}:${rule.bindPort}`);
                      } else {
                        void triggerForward(preset.port, preset.name);
                      }
                    }}
                  >
                    {preset.name} :{preset.port}
                    {rule ? ` (${t("terminal.remotePorts.forwarded")})` : ""}
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="terminal-remote-ports-section">
            <span className="terminal-paste-meta">{t("terminal.remotePorts.detected")}</span>
            {loading ? (
              <p className="terminal-paste-meta">{t("terminal.remotePorts.scanning")}</p>
            ) : error ? (
              <p className="terminal-risk-callout" role="alert">{error}</p>
            ) : ports.length === 0 ? (
              <p className="terminal-paste-meta">{t("terminal.remotePorts.empty")}</p>
            ) : (
              <div className="terminal-qc-list">
                {ports.map((item) => {
                  const rule = findForwardedRule(item.port);
                  const isHttpLike = (
                    item.serviceHint === "Web / API"
                    || item.serviceHint === "Vite"
                    || item.serviceHint === "Jupyter"
                    || item.serviceHint === "TensorBoard"
                    || item.serviceHint === "HTTP Proxy"
                    || [80, 443, 3000, 3001, 4000, 4173, 5173, 6006, 8000, 8080, 8443, 8888, 9000].includes(item.port)
                  );
                  return (
                    <div key={item.port} className="terminal-qc-row">
                      <div className="terminal-qc-row-info">
                        <strong>
                          :{item.port}
                          {item.serviceHint ? ` · ${item.serviceHint}` : ""}
                        </strong>
                        <span className="terminal-paste-meta">
                          {item.bindAddress}
                          {item.process ? ` · ${item.process}` : ""}
                          {item.pid ? ` (PID ${item.pid})` : ""}
                        </span>
                      </div>
                      <div className="terminal-qc-row-actions">
                        {rule ? (
                          <>
                            <Button
                              type="button"
                              size="small"
                              variant="secondary"
                              onClick={() => onCopyAddress(`${rule.bindHost}:${rule.bindPort}`)}
                            >
                              {rule.bindHost}:{rule.bindPort}
                            </Button>
                            {isHttpLike && onOpenPreviewUrl && (
                              <Button
                                type="button"
                                size="small"
                                variant="ghost"
                                onClick={() => onOpenPreviewUrl(`http://${rule.bindHost}:${rule.bindPort}`)}
                              >
                                {t("terminal.remotePorts.openBrowser")}
                              </Button>
                            )}
                          </>
                        ) : (
                          <Button
                            type="button"
                            size="small"
                            variant="primary"
                            disabled={forwardingPort === item.port}
                            onClick={() => void triggerForward(item.port, item.serviceHint ?? item.process ?? `Port ${item.port}`)}
                          >
                            {t("terminal.remotePorts.forward")}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="terminal-dialog-actions">
            <Button type="button" variant="ghost" data-modal-focus onClick={onClose}>
              {t("terminal.findClose")}
            </Button>
          </div>
          <DialogGrip windowKey="terminal-ports" titleSelector=".terminal-inline-ai-header" />
        </div>
      </div>
    </ModalSurface>
  );
}
