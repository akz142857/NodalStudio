import { DialogGrip } from "../../../design-system/DialogGrip";
import { useState, type FormEvent } from "react";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import { OPS_TAG_ICONS, type OpsTag, type OpsTagIcon } from "../../../platform/ops";
import { ActionIcon } from "../../ActionIcon";
import { TERMINAL_TAB_COLORS, type TerminalTabColor } from "../terminal-types";

export interface OpsTagEditorModalProps {
  initialTag?: OpsTag;
  onSave: (tag: OpsTag) => Promise<void>;
  onDelete?: (tagId: string) => Promise<void>;
  onClose: () => void;
}

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "00000000-0000-4000-8000-" + Math.random().toString(16).slice(2, 14).padEnd(12, "0");
}

export function OpsTagEditorModal({
  initialTag,
  onSave,
  onDelete,
  onClose,
}: OpsTagEditorModalProps) {
  const { t } = useI18n();
  const [name, setName] = useState(initialTag?.name ?? "");
  const [icon, setIcon] = useState<OpsTagIcon>(initialTag?.icon ?? "shield");
  const [color, setColor] = useState<TerminalTabColor>(initialTag?.color ?? "blue");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setError(undefined);
    setSaving(true);
    try {
      await onSave({
        id: initialTag?.id ?? makeUuid(),
        name: trimmed,
        icon,
        color,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalSurface
      label={t(initialTag ? "ops.tagEditor.editTitle" : "ops.tagEditor.createTitle")}
      onDismiss={onClose}
    >
      <div
        className="ops-modal-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget && !saving) onClose();
        }}
      >
        <div className="ops-modal ops-modal-compact ds-surface">
          <header className="ops-modal-header">
            <div className="ops-modal-heading">
              <span
                className="ops-modal-icon-badge"
                data-color={color !== "none" ? color : undefined}
                aria-hidden="true"
              >
                <ActionIcon name={icon} />
              </span>
              <h2>{t(initialTag ? "ops.tagEditor.editTitle" : "ops.tagEditor.createTitle")}</h2>
            </div>
            <button
              type="button"
              className="ops-modal-close"
              aria-label={t("terminal.menu.close")}
              onClick={onClose}
            >
              <ActionIcon name="close" />
            </button>
          </header>

          <form className="ops-modal-form" onSubmit={(event) => void handleSubmit(event)}>
            <div className="ops-modal-body">
              {error && (
                <div className="ops-modal-error" role="alert">
                  {error}
                </div>
              )}

              <label className="ops-field">
                <span>{t("ops.tagEditor.name")}</span>
                <input
                  data-modal-focus
                  type="text"
                  required
                  maxLength={32}
                  placeholder={t("ops.tagEditor.namePlaceholder")}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>

              <div className="ops-tag-picker-block">
                <span className="ops-field-caption">{t("ops.tagEditor.icon")}</span>
                <div className="ops-icon-grid" role="radiogroup" aria-label={t("ops.tagEditor.icon")}>
                  {OPS_TAG_ICONS.map((candidate) => {
                    const selected = icon === candidate;
                    const label = t(`ops.tagEditor.icons.${candidate}`);
                    return (
                      <button
                        key={candidate}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={label}
                        title={label}
                        className="ops-icon-choice"
                        data-selected={selected || undefined}
                        data-color={color !== "none" ? color : undefined}
                        onClick={() => setIcon(candidate)}
                      >
                        <ActionIcon name={candidate} />
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="ops-tag-picker-block">
                <span className="ops-field-caption">{t("ops.tagEditor.color")}</span>
                <div
                  className="terminal-color-swatches ops-tag-color-swatches"
                  role="radiogroup"
                  aria-label={t("ops.tagEditor.color")}
                >
                  {TERMINAL_TAB_COLORS.map((swatch) => {
                    const selected = color === swatch;
                    return (
                      <button
                        key={swatch}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={t(`terminal.color.${swatch}`)}
                        title={t(`terminal.color.${swatch}`)}
                        className="terminal-color-swatch"
                        data-color={swatch}
                        data-selected={selected || undefined}
                        onClick={() => setColor(swatch)}
                      />
                    );
                  })}
                </div>
              </div>
            </div>

            <footer className="ops-modal-footer">
              {initialTag && onDelete && (
                <Button
                  type="button"
                  variant="danger"
                  onClick={() => {
                    void onDelete(initialTag.id).then(onClose);
                  }}
                >
                  {t("ops.tagEditor.delete")}
                </Button>
              )}
              <span className="ops-modal-footer-spacer" />
              <Button type="button" variant="ghost" onClick={onClose}>
                {t("ops.cancel")}
              </Button>
              <Button type="submit" variant="primary" busy={saving} disabled={!name.trim()}>
                {t("ops.save")}
              </Button>
            </footer>
          </form>
          <DialogGrip windowKey="ssh-tag" />
        </div>
      </div>
    </ModalSurface>
  );
}
