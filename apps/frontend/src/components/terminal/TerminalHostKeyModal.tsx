import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { HostKeyCheckResult, SshHostProfile } from "../../platform/ops";

export interface TerminalHostKeyModalProps {
  host: SshHostProfile;
  checkHostKey: (hostId: string) => Promise<HostKeyCheckResult>;
  trustHostKey: (
    hostId: string,
    expectedFingerprint: string,
    hostEntry: string,
    replaceExisting: boolean,
  ) => Promise<boolean>;
  onVerified?: () => void;
  onClose: () => void;
}

export function TerminalHostKeyModal({
  host,
  checkHostKey,
  trustHostKey,
  onVerified,
  onClose,
}: TerminalHostKeyModalProps) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<HostKeyCheckResult | null>(null);

  useEffect(() => {
    let active = true;
    void checkHostKey(host.id).then((res) => {
      if (active) {
        setResult(res);
        setLoading(false);
      }
    }).catch((err) => {
      if (active) {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    });
    return () => { active = false; };
  }, [checkHostKey, host.id]);

  const handleTrust = async (replaceExisting: boolean) => {
    if (!result || result.status === "verified") return;
    setSaving(true);
    setError(null);
    try {
      const fp = result.status === "unknown" ? result.fingerprint : result.actualFingerprint;
      await trustHostKey(host.id, fp, result.hostEntry, replaceExisting);
      onVerified?.();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalSurface label={t("terminal.hostKey.title")} onDismiss={onClose}>
      <div className="terminal-dialog-backdrop">
        <div className="ds-surface terminal-dialog">
          <h2>{t("terminal.hostKey.title")} · {host.name}</h2>
          <p className="terminal-paste-meta">{host.username}@{host.host}:{host.port}</p>

          {loading && <p>{t("terminal.hostKey.scanning")}</p>}
          {error && <div className="terminal-risk-callout" role="alert"><p>{error}</p></div>}

          {result?.status === "verified" && (
            <div className="terminal-hostkey-box" data-status="verified">
              <strong>{t("terminal.hostKey.verifiedTitle")}</strong>
              <p className="terminal-paste-meta">{result.keyType}</p>
              <pre>{result.fingerprint}</pre>
            </div>
          )}

          {result?.status === "unknown" && (
            <div className="terminal-hostkey-box" data-status="unknown">
              <strong>{t("terminal.hostKey.unknownTitle")}</strong>
              <p>{t("terminal.hostKey.unknownBody")}</p>
              <p className="terminal-paste-meta">{result.keyType}</p>
              <pre>{result.fingerprint}</pre>
            </div>
          )}

          {result?.status === "changed" && (
            <div className="terminal-risk-callout" role="alert">
              <strong>{t("terminal.hostKey.changedTitle")}</strong>
              <p>{t("terminal.hostKey.changedBody")}</p>
              <p className="terminal-paste-meta">{t("terminal.hostKey.expected")}: {result.expectedFingerprint}</p>
              <p className="terminal-paste-meta">{t("terminal.hostKey.actual")}: {result.actualFingerprint}</p>
            </div>
          )}

          <div className="terminal-dialog-actions">
            <Button type="button" variant="ghost" data-modal-focus onClick={onClose}>
              {t("terminal.findClose")}
            </Button>
            {result?.status === "unknown" && (
              <Button
                type="button"
                variant="primary"
                disabled={saving}
                onClick={() => void handleTrust(false)}
              >
                {t("terminal.hostKey.trust")}
              </Button>
            )}
            {result?.status === "changed" && (
              <Button
                type="button"
                variant="danger"
                disabled={saving}
                onClick={() => void handleTrust(true)}
              >
                {t("terminal.hostKey.replace")}
              </Button>
            )}
          </div>
          <DialogGrip windowKey="ssh-host-key" />
        </div>
      </div>
    </ModalSurface>
  );
}
