import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { PrivilegeSecretKind, PrivilegeSecretStatus } from "../../platform/ops";
import { ActionIcon } from "../ActionIcon";

export interface TerminalPrivilegeModalProps {
  scopeId: string;
  targetLabel: string;
  hasPrivilegeSecret: (scopeId: string) => Promise<PrivilegeSecretStatus>;
  savePrivilegeSecret: (scopeId: string, kind: PrivilegeSecretKind, secret: string) => Promise<boolean>;
  deletePrivilegeSecret: (scopeId: string, kind: PrivilegeSecretKind) => Promise<boolean>;
  onUpdated?: (status: PrivilegeSecretStatus) => void;
  onClose: () => void;
}

const kinds = ["sudo", "totp"] as const;
const emptyDraft = { sudo: "", totp: "" };

export function TerminalPrivilegeModal(props: TerminalPrivilegeModalProps) {
  // Credentials and their pending operations belong to one keychain scope.
  return <PrivilegeCredentials key={props.scopeId} {...props} />;
}

function PrivilegeCredentials({
  scopeId, targetLabel, hasPrivilegeSecret, savePrivilegeSecret, deletePrivilegeSecret, onUpdated, onClose,
}: TerminalPrivilegeModalProps) {
  const { t } = useI18n();
  const id = useId();
  const [status, setStatus] = useState<PrivilegeSecretStatus>();
  const [draft, setDraft] = useState(emptyDraft);
  const [loadAttempt, retryLoad] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<{ kind: PrivilegeSecretKind; detail?: string }>();
  const [working, setWorking] = useState<PrivilegeSecretKind>();
  const [confirmRemoval, setConfirmRemoval] = useState<PrivilegeSecretKind>();
  const pending = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let current = true;
    void hasPrivilegeSecret(scopeId).then(
      (next) => { if (current) setStatus(next); },
      () => { if (current) setLoadFailed(true); },
    );
    return () => { current = false; };
  }, [hasPrivilegeSecret, loadAttempt, scopeId]);

  const isSaved = (kind: PrivilegeSecretKind) => kind === "sudo" ? status?.hasSudo : status?.hasTotp;
  const change = async (kind: PrivilegeSecretKind, action: "save" | "delete") => {
    if (!status || pending.current) return;
    const value = draft[kind];
    if (action === "save" && !value.trim()) return;
    pending.current = true;
    setWorking(kind);
    setError(undefined);
    try {
      const saved = action === "save";
      const ok = saved
        ? await savePrivilegeSecret(scopeId, kind, value)
        : await deletePrivilegeSecret(scopeId, kind);
      if (!mounted.current) return;
      if (!ok) {
        setError({ kind });
        return;
      }
      const next = { ...status, [kind === "sudo" ? "hasSudo" : "hasTotp"]: saved };
      setStatus(next);
      setDraft(previous => ({ ...previous, [kind]: "" }));
      setConfirmRemoval(undefined);
      onUpdated?.(next);
    } catch (reason) {
      if (!mounted.current) return;
      const detail = reason instanceof Error && reason.message.trim()
        ? reason.message.trim()
        : typeof reason === "string" && reason.trim()
          ? reason.trim()
          : undefined;
      setError({ kind, detail });
    } finally {
      pending.current = false;
      if (mounted.current) setWorking(undefined);
    }
  };
  const close = () => {
    if (!pending.current) onClose();
  };

  return (
    <ModalSurface labelledBy={id} describedBy={`${id}-description`} onDismiss={close}>
      <div className="terminal-dialog-backdrop">
        <section className="ds-surface terminal-dialog terminal-credentials">
          <header className="terminal-credentials-header">
            <div>
              <h2 id={id}>{t("terminal.privilege.title")}</h2>
              <p className="terminal-credentials-target" title={targetLabel}>{targetLabel}</p>
            </div>
            <ActionIcon name="lock" />
          </header>
          <div className="terminal-credentials-content">
            <p id={`${id}-description`} className="terminal-paste-meta">{t("terminal.privilege.description")}</p>
            {!status && (loadFailed ? <div className="terminal-credentials-feedback" role="alert">
              <span>{t("terminal.privilege.loadFailed")}</span>
              <Button type="button" size="small" onClick={() => {
                setLoadFailed(false);
                retryLoad(value => value + 1);
              }}>{t("terminal.inlineAi.retry")}</Button>
            </div> : <p role="status">{t("terminal.privilege.loading")}</p>)}
            {status && <div className="terminal-credentials-list">
              {kinds.map(kind => <form key={kind} className="terminal-credential" onSubmit={(event: FormEvent) => {
                event.preventDefault();
                void change(kind, "save");
              }}>
                <div className="terminal-credential-label">
                  <label htmlFor={`${id}-${kind}`}>{t(`terminal.privilege.${kind}Label`)}</label>
                  <span role="status" data-saved={isSaved(kind) || undefined}>
                    {t(isSaved(kind) ? "terminal.privilege.saved" : "terminal.privilege.notSaved")}
                  </span>
                </div>
                <div className="terminal-credential-controls">
                  <input id={`${id}-${kind}`} className="terminal-qc-input" type="password"
                    autoComplete="off" spellCheck={false} disabled={Boolean(working)}
                    placeholder={t(`terminal.privilege.${kind}Placeholder`)}
                    value={draft[kind]} onChange={(event) => {
                      const value = event.currentTarget.value;
                      setDraft(previous => ({ ...previous, [kind]: value }));
                      if (error?.kind === kind) setError(undefined);
                      if (confirmRemoval === kind) setConfirmRemoval(undefined);
                    }} />
                  <Button type="submit" size="small" variant="secondary" busy={working === kind}
                    disabled={Boolean(working) || !draft[kind].trim()}>
                    {t(isSaved(kind) ? "terminal.privilege.replace" : "ops.save")}
                  </Button>
                  {isSaved(kind) && confirmRemoval !== kind && <Button type="button" size="small" variant="ghost"
                    disabled={Boolean(working)} onClick={() => {
                      setError(undefined);
                      setConfirmRemoval(kind);
                    }}>{t("handoff.remove")}</Button>}
                </div>
                {confirmRemoval === kind && <div className="terminal-credentials-feedback">
                  <span>{t("terminal.privilege.confirmRemoval")}</span>
                  <Button type="button" size="small" variant="ghost" disabled={Boolean(working)}
                    onClick={() => setConfirmRemoval(undefined)}>{t("docs.cancel")}</Button>
                  <Button type="button" size="small" variant="danger" disabled={Boolean(working)}
                    onClick={() => void change(kind, "delete")}>{t("handoff.remove")}</Button>
                </div>}
                {error?.kind === kind && <p role="alert" className="terminal-inline-ai-error">
                  {error.detail ?? t("terminal.privilege.changeFailed")}
                </p>}
              </form>)}
            </div>}
          </div>
          <footer className="terminal-dialog-actions">
            <Button type="button" variant="primary" data-modal-focus disabled={Boolean(working)} onClick={close}>
              {t("terminal.privilege.done")}
            </Button>
          </footer>
          <DialogGrip windowKey="terminal-privilege" />
        </section>
      </div>
    </ModalSurface>
  );
}
