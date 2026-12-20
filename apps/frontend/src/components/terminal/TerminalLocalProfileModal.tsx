import { DialogGrip } from "../../design-system/DialogGrip";
import { useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { TerminalShellProfile } from "../../platform/terminal";
import {
  TERMINAL_TAB_COLORS,
  type TerminalTabColor,
} from "./terminal-types";
import type { SavedLocalTerminalProfile } from "./terminal-local-profiles";

export interface TerminalLocalProfileModalProps {
  profiles: SavedLocalTerminalProfile[];
  shells: TerminalShellProfile[];
  onSave: (profiles: SavedLocalTerminalProfile[]) => void;
  onLaunch: (profile: SavedLocalTerminalProfile) => void;
  onClose: () => void;
}

export function TerminalLocalProfileModal({
  profiles,
  shells,
  onSave,
  onLaunch,
  onClose,
}: TerminalLocalProfileModalProps) {
  const { t } = useI18n();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [shell, setShell] = useState("");
  const [cwd, setCwd] = useState("");
  const [startupCommand, setStartupCommand] = useState("");
  const [color, setColor] = useState<TerminalTabColor>("none");

  const reset = () => {
    setEditingId(null);
    setName("");
    setShell("");
    setCwd("");
    setStartupCommand("");
    setColor("none");
  };

  const handleSave = () => {
    if (!name.trim()) return;
    const item: SavedLocalTerminalProfile = {
      id: editingId ?? `local_prof_${Date.now().toString(36)}`,
      name: name.trim(),
      shell: shell || undefined,
      cwd: cwd.trim() || undefined,
      startupCommand: startupCommand.trim() || undefined,
      color,
    };
    const exists = profiles.some((p) => p.id === item.id);
    onSave(exists ? profiles.map((p) => (p.id === item.id ? item : p)) : [...profiles, item]);
    reset();
  };

  return (
    <ModalSurface label={t("terminal.localProfiles.title")} onDismiss={onClose}>
      <div className="terminal-dialog-backdrop">
        <div className="ds-surface terminal-dialog terminal-qc-manager">
          <h2>{t("terminal.localProfiles.title")}</h2>
          {profiles.length > 0 && (
            <div className="terminal-qc-list">
              {profiles.map((prof) => (
                <div key={prof.id} className="terminal-qc-row">
                  <div className="terminal-qc-row-info">
                    <strong>{prof.name}</strong>
                    <span className="terminal-paste-meta">
                      {[prof.shell || t("terminal.detailsLocalShell"), prof.cwd, prof.startupCommand].filter(Boolean).join(" · ")}
                    </span>
                  </div>
                  <div className="terminal-qc-row-actions">
                    <Button type="button" size="small" variant="secondary" onClick={() => { onLaunch(prof); onClose(); }}>
                      {t("terminal.localProfiles.open")}
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      onClick={() => {
                        setEditingId(prof.id);
                        setName(prof.name);
                        setShell(prof.shell ?? "");
                        setCwd(prof.cwd ?? "");
                        setStartupCommand(prof.startupCommand ?? "");
                        setColor(prof.color);
                      }}
                    >
                      {t("terminal.quickCommands.edit")}
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      onClick={() => onSave(profiles.filter((p) => p.id !== prof.id))}
                    >
                      {t("ops.delete")}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="terminal-qc-editor">
            <h3>{editingId ? t("terminal.quickCommands.edit") : t("terminal.localProfiles.addNew")}</h3>
            <div className="terminal-qc-grid">
              <label className="terminal-qc-field">
                <span>{t("terminal.quickCommands.nameLabel")}</span>
                <input type="text" className="terminal-qc-input" value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <label className="terminal-qc-field">
                <span>{t("terminal.localProfiles.shellLabel")}</span>
                <select className="terminal-qc-input" value={shell} onChange={(e) => setShell(e.target.value)}>
                  <option value="">{t("terminal.localProfiles.defaultShell")}</option>
                  {shells.map((s) => (
                    <option key={s.id} value={s.path}>{s.label}</option>
                  ))}
                </select>
              </label>
            </div>
            <label className="terminal-qc-field">
              <span>{t("terminal.localProfiles.cwdLabel")}</span>
              <input type="text" className="terminal-qc-input" placeholder="/path/to/workspace" value={cwd} onChange={(e) => setCwd(e.target.value)} />
            </label>
            <label className="terminal-qc-field">
              <span>{t("terminal.localProfiles.startupCommandLabel")}</span>
              <input type="text" className="terminal-qc-input" placeholder="nvm use && pnpm dev" value={startupCommand} onChange={(e) => setStartupCommand(e.target.value)} />
            </label>
            <div className="terminal-qc-field">
              <span>{t("terminal.localProfiles.colorLabel")}</span>
              <div className="terminal-qc-choices">
                {TERMINAL_TAB_COLORS.map((swatch) => (
                  <button
                    key={swatch}
                    type="button"
                    className="terminal-inline-ai-chip"
                    aria-pressed={color === swatch}
                    onClick={() => setColor(swatch)}
                  >
                    {swatch}
                  </button>
                ))}
              </div>
            </div>
            <div className="terminal-dialog-actions">
              {editingId && (
                <Button type="button" size="small" variant="ghost" onClick={reset}>
                  {t("ops.cancel")}
                </Button>
              )}
              <Button type="button" size="small" variant="primary" disabled={!name.trim()} onClick={handleSave}>
                {t("ops.save")}
              </Button>
            </div>
          </div>

          <div className="terminal-dialog-actions">
            <Button type="button" variant="ghost" data-modal-focus onClick={onClose}>
              {t("terminal.findClose")}
            </Button>
          </div>
          <DialogGrip windowKey="terminal-profiles" minWidth={420} />
        </div>
      </div>
    </ModalSurface>
  );
}
