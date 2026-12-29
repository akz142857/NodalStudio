import { DialogGrip } from "../../design-system/DialogGrip";
import { useId } from "react";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { ConnectionEnvironment, NetworkTableChangesPreview } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";
import "./network-table-edit-dialog.css";

export interface NetworkTableEditDialogProps {
  connectionName: string;
  host: string;
  port: number;
  database: string;
  schema: string;
  table: string;
  databaseType: "postgreSql" | "mySql";
  environment?: ConnectionEnvironment;
  preview: NetworkTableChangesPreview;
  busy?: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function NetworkTableEditDialog({
  connectionName,
  host,
  port,
  database,
  schema,
  table,
  databaseType,
  environment,
  preview,
  busy = false,
  error,
  onCancel,
  onConfirm,
}: NetworkTableEditDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const isProd = environment === "production";
  const dialectLabel = databaseType === "postgreSql" ? "PostgreSQL" : "MySQL";
  const qualifiedTable = `${schema}.${table}`;
  const dialogTitle = t("networkTableEdit.dialog.title");

  return (
    <ModalSurface
      label={dialogTitle}
      labelledBy={titleId}
      onDismiss={() => {
        if (!busy) onCancel();
      }}
    >
      <div className="network-table-edit-dialog-backdrop" role="presentation">
        <section
          className="network-table-edit-dialog ds-surface"
          data-environment={environment || undefined}
          aria-labelledby={titleId}
        >
          <header className="network-table-edit-dialog-header">
            <span className="network-table-edit-dialog-icon" data-prod={isProd || undefined}>
              <ActionIcon name={isProd ? "warning" : "database"} />
            </span>
            <div className="network-table-edit-dialog-heading">
              <div className="network-table-edit-dialog-title-row">
                <h3 id={titleId}>{dialogTitle}</h3>
                <ConnectionEnvironmentBadge environment={environment} />
              </div>
              <dl className="network-table-edit-target-meta">
                <div>
                  <dt>{t("networkTableEdit.dialog.connection")}</dt>
                  <dd>{connectionName}</dd>
                </div>
                <div>
                  <dt>{t("business.host")}</dt>
                  <dd><code>{host}:{port}</code></dd>
                </div>
                <div>
                  <dt>{t("business.database")}</dt>
                  <dd><code>{database}</code></dd>
                </div>
                <div>
                  <dt>{t("networkTableEdit.dialog.table")}</dt>
                  <dd>
                    <code>{qualifiedTable}</code>
                    <span className="network-table-edit-dialect-tag">{dialectLabel}</span>
                  </dd>
                </div>
              </dl>
            </div>
          </header>

          {isProd ? (
            <div className="network-table-edit-banner" data-tone="danger" role="alert">
              <ActionIcon name="warning" />
              <span>{t("networkTableEdit.dialog.prodWarning")}</span>
            </div>
          ) : null}

          <div className="network-table-edit-summary-bar" aria-label={t("networkTableEdit.dialog.summary")}>
            <span className="network-table-edit-stat" data-change="insert">
              {t("networkTableEdit.dialog.inserted", { count: preview.insertCount })}
            </span>
            <span className="network-table-edit-stat" data-change="update">
              {t("networkTableEdit.dialog.updated", { count: preview.updateCount })}
            </span>
            <span className="network-table-edit-stat" data-change="delete">
              {t("networkTableEdit.dialog.deleted", { count: preview.deleteCount })}
            </span>
            <span className="network-table-edit-stat-compact" aria-hidden="true">
              {t("networkTableEdit.toolbar.pendingCounts", {
                inserted: preview.insertCount,
                updated: preview.updateCount,
                deleted: preview.deleteCount,
              })}
            </span>
          </div>

          <section className="network-table-edit-statements-section">
            <header className="network-table-edit-section-header">
              <span>{t("networkTableEdit.dialog.statementsHeading", { count: preview.statements.length })}</span>
            </header>
            <ol className="network-table-edit-statement-list" tabIndex={0}>
              {preview.statements.map((sql, index) => (
                <li key={index} className="network-table-edit-statement-item">
                  <span className="network-table-edit-statement-index">
                    {t("networkTableEdit.dialog.statementIndex", { value0: index + 1 })}
                  </span>
                  <pre className="network-table-edit-statement-sql" tabIndex={0}>
                    <code>{sql}</code>
                  </pre>
                </li>
              ))}
            </ol>
            <p className="network-table-edit-tx-hint">
              {t(databaseType === "mySql" ? "networkTableEdit.dialog.txHintMysql" : "networkTableEdit.dialog.txHint")}
            </p>
          </section>

          {error ? (
            <div className="network-table-edit-banner" data-tone="danger" role="alert">
              <ActionIcon name="error" />
              <span>{t("networkTableEdit.dialog.saveFailed")} {error}</span>
            </div>
          ) : null}

          <footer className="network-table-edit-dialog-footer">
            <button
              type="button"
              data-modal-focus
              disabled={busy}
              onClick={onCancel}
            >
              {t("business.cancel")}
            </button>
            <button
              type="button"
              className={isProd ? "ds-danger" : "ds-primary"}
              disabled={busy}
              onClick={onConfirm}
            >
              {busy ? t("networkTableEdit.dialog.saving") : t("networkTableEdit.dialog.confirmSave")}
            </button>
          </footer>
          <DialogGrip windowKey="network-table" minWidth={460} />
        </section>
      </div>
    </ModalSurface>
  );
}
