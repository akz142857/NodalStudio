import { useRef, useState, type FormEvent } from "react";
import { Button } from "../../design-system/Button";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { TerminalShellProfile } from "../../platform/terminal";
import { ActionIcon } from "../ActionIcon";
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

function newProfileId() {
  return `local_prof_${Date.now().toString(36)}`;
}

export function TerminalLocalProfileModal({
  profiles,
  shells,
  onSave,
  onLaunch,
  onClose,
}: TerminalLocalProfileModalProps) {
  const { t } = useI18n();
  const nameInput = useRef<HTMLInputElement>(null);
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
    nameInput.current?.focus();
  };

  const handleSave = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    const item: SavedLocalTerminalProfile = {
      id: editingId ?? newProfileId(),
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

  const edit = (profile: SavedLocalTerminalProfile) => {
    setEditingId(profile.id);
    setName(profile.name);
    setShell(profile.shell ?? "");
    setCwd(profile.cwd ?? "");
    setStartupCommand(profile.startupCommand ?? "");
    setColor(TERMINAL_TAB_COLORS.includes(profile.color) ? profile.color : "none");
    nameInput.current?.focus();
  };

  return (
    <ModalSurface label={t("terminal.localProfiles.title")} onDismiss={onClose}>
      <div className="terminal-dialog-backdrop">
        <div className="ds-surface ops-modal terminal-profiles">
          <header className="ops-modal-header">
            <div className="ops-modal-heading">
              <span className="ops-modal-icon-badge" aria-hidden="true">
                <ActionIcon name="terminal" />
              </span>
              <h2>{t("terminal.localProfiles.title")}</h2>
            </div>
            <button type="button" className="ops-modal-close" aria-label={t("terminal.menu.close")} onClick={onClose}>
              <ActionIcon name="close" />
            </button>
          </header>

          <form className="ops-modal-form" onSubmit={handleSave}>
            <div className="ops-modal-body">
              {profiles.length > 0 && (
                <>
                  <ul className="terminal-profile-list">
                    {profiles.map((profile) => {
                      const details = [profile.shell || t("terminal.localProfiles.defaultShell"), profile.cwd, profile.startupCommand]
                        .filter(Boolean).join(" · ");
                      return (
                        <li key={profile.id} aria-current={profile.id === editingId || undefined}>
                          {profile.color && profile.color !== "none" && (
                            <span className="terminal-tab-color-dot" data-color={profile.color} aria-hidden="true" />
                          )}
                          <div className="terminal-profile-info">
                            <strong title={profile.name}>{profile.name}</strong>
                            <span title={details}>{details}</span>
                          </div>
                          <div className="terminal-profile-actions">
                            <Button size="small" onClick={() => { onLaunch(profile); onClose(); }}>
                              {t("terminal.localProfiles.open")}
                            </Button>
                            <Button size="small" variant="ghost" onClick={() => edit(profile)}>
                              {t("terminal.quickCommands.edit")}
                            </Button>
                            <Button size="small" variant="ghost" onClick={() => {
                              onSave(profiles.filter((item) => item.id !== profile.id));
                              if (editingId === profile.id) reset();
                            }}>
                              {t("ops.delete")}
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                  <h3>{t(editingId ? "terminal.localProfiles.edit" : "terminal.localProfiles.addNew")}</h3>
                </>
              )}

              <div className="terminal-profile-fields">
                <label className="ops-field">
                  <span>{t("terminal.localProfiles.nameLabel")}</span>
                  <input ref={nameInput} data-modal-focus required type="text" value={name} onChange={(e) => setName(e.target.value)} />
                </label>
                <label className="ops-field">
                  <span>{t("terminal.localProfiles.shellLabel")}</span>
                  <select className="ds-select" value={shell} onChange={(e) => setShell(e.target.value)}>
                    <option value="">{t("terminal.localProfiles.defaultShell")}</option>
                    {shell && !shells.some((item) => item.path === shell) && <option value={shell}>{shell}</option>}
                    {shells.map((item) => (
                      <option key={item.id} value={item.path}>{item.label}</option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="ops-field">
                <span>{t("terminal.localProfiles.cwdLabel")}</span>
                <input type="text" placeholder="/path/to/workspace" value={cwd} onChange={(e) => setCwd(e.target.value)} />
              </label>
              <label className="ops-field">
                <span>{t("terminal.localProfiles.startupCommandLabel")}</span>
                <input type="text" placeholder="nvm use && pnpm dev" value={startupCommand} onChange={(e) => setStartupCommand(e.target.value)} />
              </label>
              <div className="ops-field">
                <span>{t("terminal.localProfiles.colorLabel")} · {t(`terminal.color.${color}`)}</span>
                <div className="terminal-color-swatches" role="radiogroup" aria-label={t("terminal.localProfiles.colorLabel")}>
                  {TERMINAL_TAB_COLORS.map((swatch) => (
                    <input
                      key={swatch}
                      type="radio"
                      name="tabColor"
                      value={swatch}
                      className="terminal-color-swatch"
                      aria-label={t(`terminal.color.${swatch}`)}
                      title={t(`terminal.color.${swatch}`)}
                      data-color={swatch}
                      data-selected={color === swatch || undefined}
                      checked={color === swatch}
                      onChange={() => setColor(swatch)}
                    />
                  ))}
                </div>
              </div>
            </div>
            <footer className="ops-modal-footer">
              <Button variant="ghost" onClick={editingId ? reset : onClose}>{t("ops.cancel")}</Button>
              <Button type="submit" variant="primary" disabled={!name.trim()}>{t("ops.save")}</Button>
            </footer>
          </form>
          <DialogGrip windowKey="terminal-profiles" minWidth={360} />
        </div>
      </div>
    </ModalSurface>
  );
}
