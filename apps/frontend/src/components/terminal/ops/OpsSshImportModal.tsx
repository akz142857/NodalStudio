import { useEffect, useState } from "react";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import type { SshConfigCandidate, SshHostProfile } from "../../../platform/ops";
import { ActionIcon } from "../../ActionIcon";

export interface OpsSshImportModalProps {
  existingHosts: SshHostProfile[];
  onScan: () => Promise<SshConfigCandidate[]>;
  onImport: (selected: SshConfigCandidate[]) => Promise<void>;
  onClose: () => void;
}

export function OpsSshImportModal({
  existingHosts,
  onScan,
  onImport,
  onClose,
}: OpsSshImportModalProps) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [candidates, setCandidates] = useState<SshConfigCandidate[]>([]);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    let active = true;
    void onScan()
      .then((list) => {
        if (!active) return;
        setCandidates(list);
        const existingKeys = new Set(
          existingHosts.map((h) => `${h.username}@${h.host}:${h.port}`.toLowerCase()),
        );
        const initial: Record<string, boolean> = {};
        for (const item of list) {
          const key = `${item.username}@${item.host}:${item.port}`.toLowerCase();
          initial[item.alias] = !existingKeys.has(key);
        }
        setSelected(initial);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [existingHosts, onScan]);

  const chosen = candidates.filter((item) => selected[item.alias]);

  return (
    <ModalSurface label={t("ops.import.title")} onDismiss={onClose}>
      <div
        className="ops-modal-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget && !importing) onClose();
        }}
      >
        <div className="ops-modal ops-modal-compact ds-surface">
          <header className="ops-modal-header">
            <div className="ops-modal-heading">
              <span className="ops-modal-icon-badge" aria-hidden="true">
                <ActionIcon name="import" />
              </span>
              <h2>{t("ops.import.title")}</h2>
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

          <div className="ops-modal-body">
            <p className="ops-section-hint">{t("ops.import.description")}</p>
            {loading ? (
              <p className="ops-tunnels-empty" role="status">
                {t("navigation.loadingWorkspace")}
              </p>
            ) : candidates.length === 0 ? (
              <p className="ops-tunnels-empty">{t("ops.import.empty")}</p>
            ) : (
              <ul className="ops-import-list">
                {candidates.map((item) => (
                  <li key={item.alias} className="ops-import-row">
                    <label>
                      <input
                        type="checkbox"
                        checked={Boolean(selected[item.alias])}
                        onChange={(event) =>
                          setSelected((prev) => ({ ...prev, [item.alias]: event.target.checked }))
                        }
                      />
                      <div className="ops-import-meta">
                        <strong>{item.alias}</strong>
                        <span>
                          {`${item.username}@${item.host}:${item.port}`}
                          {item.tunnels.length > 0
                            ? ` · ${t("ops.tunnelsSummaryCount", { value0: item.tunnels.length })}`
                            : ""}
                        </span>
                      </div>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <footer className="ops-modal-footer">
            <Button type="button" variant="ghost" onClick={onClose}>
              {t("ops.cancel")}
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={chosen.length === 0}
              busy={importing}
              onClick={() => {
                setImporting(true);
                void onImport(chosen)
                  .then(onClose)
                  .finally(() => setImporting(false));
              }}
            >
              {t("ops.import.confirm", { value0: chosen.length })}
            </Button>
          </footer>
        </div>
      </div>
    </ModalSurface>
  );
}
