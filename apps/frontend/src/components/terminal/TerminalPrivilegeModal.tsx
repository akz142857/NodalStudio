import { useEffect, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type {
  PrivilegeSecretKind,
  PrivilegeSecretStatus,
} from "../../platform/ops";

export interface TerminalPrivilegeModalProps {
  scopeId: string;
  targetLabel: string;
  hasPrivilegeSecret: (scopeId: string) => Promise<PrivilegeSecretStatus>;
  savePrivilegeSecret: (scopeId: string, kind: PrivilegeSecretKind, secret: string) => Promise<boolean>;
  deletePrivilegeSecret: (scopeId: string, kind: PrivilegeSecretKind) => Promise<boolean>;
  onUpdated?: () => void;
  onClose: () => void;
}

export function TerminalPrivilegeModal({
  scopeId,
  targetLabel,
  hasPrivilegeSecret,
  savePrivilegeSecret,
  deletePrivilegeSecret,
  onUpdated,
  onClose,
}: TerminalPrivilegeModalProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<PrivilegeSecretStatus>({ hasSudo: false, hasTotp: false });
  const [sudoDraft, setSudoDraft] = useState("");
  const [totpDraft, setTotpDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void hasPrivilegeSecret(scopeId).then((res) => {
      if (active) setStatus(res);
    }).catch(() => {});
    return () => { active = false; };
  }, [hasPrivilegeSecret, scopeId]);

  const handleSave = async (kind: PrivilegeSecretKind, value: string) => {
    if (!value.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await savePrivilegeSecret(scopeId, kind, value);
      if (kind === "sudo") setSudoDraft("");
      else setTotpDraft("");
      const next = await hasPrivilegeSecret(scopeId);
      setStatus(next);
      onUpdated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (kind: PrivilegeSecretKind) => {
    setSaving(true);
    setError(null);
    try {
      await deletePrivilegeSecret(scopeId, kind);
      const next = await hasPrivilegeSecret(scopeId);
      setStatus(next);
      onUpdated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalSurface label={t("terminal.privilege.title")} onDismiss={onClose}>
      <div className="terminal-dialog-backdrop">
        <div className="ds-surface terminal-dialog">
          <h2>{t("terminal.privilege.title")} · {targetLabel}</h2>
          <p className="terminal-paste-meta">{t("terminal.privilege.description")}</p>
          {error && <div className="terminal-risk-callout" role="alert"><p>{error}</p></div>}

          <div className="terminal-qc-param-list">
            <div className="terminal-qc-field">
              <span>
                {t("terminal.privilege.sudoLabel")}
                {status.hasSudo ? ` · ${t("terminal.privilege.saved")}` : ""}
              </span>
              <div className="terminal-inline-ai-form">
                <input
                  type="password"
                  className="terminal-qc-input"
                  placeholder={t("terminal.privilege.sudoPlaceholder")}
                  value={sudoDraft}
                  onChange={(e) => setSudoDraft(e.target.value)}
                />
                <Button
                  type="button"
                  size="small"
                  variant="primary"
                  disabled={saving || !sudoDraft}
                  onClick={() => void handleSave("sudo", sudoDraft)}
                >
                  {t("ops.save")}
                </Button>
                {status.hasSudo && (
                  <Button
                    type="button"
                    size="small"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => void handleDelete("sudo")}
                  >
                    {t("ops.delete")}
                  </Button>
                )}
              </div>
            </div>

            <div className="terminal-qc-field">
              <span>
                {t("terminal.privilege.totpLabel")}
                {status.hasTotp ? ` · ${t("terminal.privilege.saved")}` : ""}
              </span>
              <div className="terminal-inline-ai-form">
                <input
                  type="password"
                  className="terminal-qc-input"
                  placeholder="Base32 secret or otpauth://totp/..."
                  value={totpDraft}
                  onChange={(e) => setTotpDraft(e.target.value)}
                />
                <Button
                  type="button"
                  size="small"
                  variant="primary"
                  disabled={saving || !totpDraft.trim()}
                  onClick={() => void handleSave("totp", totpDraft)}
                >
                  {t("ops.save")}
                </Button>
                {status.hasTotp && (
                  <Button
                    type="button"
                    size="small"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => void handleDelete("totp")}
                  >
                    {t("ops.delete")}
                  </Button>
                )}
              </div>
            </div>
          </div>

          <div className="terminal-dialog-actions">
            <Button type="button" variant="ghost" data-modal-focus onClick={onClose}>
              {t("terminal.findClose")}
            </Button>
          </div>
        </div>
      </div>
    </ModalSurface>
  );
}
