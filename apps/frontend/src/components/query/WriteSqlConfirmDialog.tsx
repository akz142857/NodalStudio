import { DialogGrip } from "../../design-system/DialogGrip";
import { useId, useState, type FormEvent } from "react";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type {
  ConnectionEnvironment,
  SqlClassificationReport,
  SqlRiskLevel,
  SqlRiskReasonCode,
  SqlStatementCategory,
} from "../../platform";
import { ActionIcon } from "../ActionIcon";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";
import "./write-sql-confirm-dialog.css";

export interface WriteSqlConfirmOptions {
  rollbackOnError: boolean;
  confirmationInput?: string;
}

export interface WriteSqlConfirmDialogProps {
  queryId?: string;
  report: SqlClassificationReport;
  databaseName: string;
  connectionName?: string;
  databaseType: "postgreSql" | "mySql";
  environment?: ConnectionEnvironment;
  busy?: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: (options: WriteSqlConfirmOptions) => void;
}

const riskLabelKey: Record<SqlRiskLevel, "writeSql.confirm.risk.safe" | "writeSql.confirm.risk.medium" | "writeSql.confirm.risk.high"> = {
  safe: "writeSql.confirm.risk.safe",
  medium: "writeSql.confirm.risk.medium",
  high: "writeSql.confirm.risk.high",
};

const categoryLabelKey: Record<
  SqlStatementCategory,
  | "writeSql.confirm.category.readOnly"
  | "writeSql.confirm.category.dmlWithWhere"
  | "writeSql.confirm.category.dmlWithoutWhere"
  | "writeSql.confirm.category.insertOrReplace"
  | "writeSql.confirm.category.ddl"
  | "writeSql.confirm.category.dropOrTruncate"
  | "writeSql.confirm.category.procedureCall"
  | "writeSql.confirm.category.crossDatabaseWrite"
  | "writeSql.confirm.category.unparsedHighRisk"
> = {
  readOnly: "writeSql.confirm.category.readOnly",
  dmlWithWhere: "writeSql.confirm.category.dmlWithWhere",
  dmlWithoutWhere: "writeSql.confirm.category.dmlWithoutWhere",
  insertOrReplace: "writeSql.confirm.category.insertOrReplace",
  ddl: "writeSql.confirm.category.ddl",
  dropOrTruncate: "writeSql.confirm.category.dropOrTruncate",
  procedureCall: "writeSql.confirm.category.procedureCall",
  crossDatabaseWrite: "writeSql.confirm.category.crossDatabaseWrite",
  unparsedHighRisk: "writeSql.confirm.category.unparsedHighRisk",
};

const reasonLabelKey: Record<
  SqlRiskReasonCode,
  | "writeSql.confirm.reason.readOnly"
  | "writeSql.confirm.reason.dmlWithWhere"
  | "writeSql.confirm.reason.dmlWithoutWhere"
  | "writeSql.confirm.reason.insertOrReplace"
  | "writeSql.confirm.reason.mergeWithDelete"
  | "writeSql.confirm.reason.ddl"
  | "writeSql.confirm.reason.dropOrTruncate"
  | "writeSql.confirm.reason.procedureCall"
  | "writeSql.confirm.reason.crossDatabaseWrite"
  | "writeSql.confirm.reason.explainAnalyze"
  | "writeSql.confirm.reason.mutatingCteOrQuery"
  | "writeSql.confirm.reason.executableComment"
  | "writeSql.confirm.reason.unparsedHighRisk"
  | "writeSql.confirm.reason.multiStatementFragment"
  | "writeSql.confirm.reason.privilegedOrUnknownStatement"
> = {
  readOnly: "writeSql.confirm.reason.readOnly",
  dmlWithWhere: "writeSql.confirm.reason.dmlWithWhere",
  dmlWithoutWhere: "writeSql.confirm.reason.dmlWithoutWhere",
  insertOrReplace: "writeSql.confirm.reason.insertOrReplace",
  mergeWithDelete: "writeSql.confirm.reason.mergeWithDelete",
  ddl: "writeSql.confirm.reason.ddl",
  dropOrTruncate: "writeSql.confirm.reason.dropOrTruncate",
  procedureCall: "writeSql.confirm.reason.procedureCall",
  crossDatabaseWrite: "writeSql.confirm.reason.crossDatabaseWrite",
  explainAnalyze: "writeSql.confirm.reason.explainAnalyze",
  mutatingCteOrQuery: "writeSql.confirm.reason.mutatingCteOrQuery",
  executableComment: "writeSql.confirm.reason.executableComment",
  unparsedHighRisk: "writeSql.confirm.reason.unparsedHighRisk",
  multiStatementFragment: "writeSql.confirm.reason.multiStatementFragment",
  privilegedOrUnknownStatement: "writeSql.confirm.reason.privilegedOrUnknownStatement",
};

export function WriteSqlConfirmDialog({
  queryId,
  report,
  databaseName,
  connectionName,
  databaseType,
  environment,
  busy = false,
  error,
  onCancel,
  onConfirm,
}: WriteSqlConfirmDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const targetInputId = useId();
  const rollbackCheckboxId = useId();

  const canToggleRollback = report.statementCount > 1
    && report.canRollbackBatch
    && !report.containsMysqlImplicitCommitDdl;
  const [rollbackOnError, setRollbackOnError] = useState<boolean>(canToggleRollback);
  const [confirmationInput, setConfirmationInput] = useState("");

  const isHighRisk = report.highestRisk === "high";
  const isProd = environment === "production";
  const requiredTarget = (report.confirmationTarget ?? databaseName).trim();
  const targetConfirmed = !report.requiresTargetConfirmation
    || (requiredTarget.length > 0 && confirmationInput.trim() === requiredTarget);
  const effectiveRollback = report.containsMysqlImplicitCommitDdl
    ? false
    : canToggleRollback
      ? rollbackOnError
      : report.canRollbackBatch;

  const dialogTitle = t(isHighRisk ? "writeSql.confirm.titleHigh" : "writeSql.confirm.titleMedium");
  const dialectLabel = databaseType === "postgreSql" ? "PostgreSQL" : "MySQL";
  const showTransactionSection = report.statementCount > 1 || report.containsMysqlImplicitCommitDdl;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !targetConfirmed) return;
    onConfirm({
      rollbackOnError: effectiveRollback,
      ...(report.requiresTargetConfirmation ? { confirmationInput: confirmationInput.trim() } : {}),
    });
  }

  return (
    <ModalSurface
      label={dialogTitle}
      labelledBy={titleId}
      onDismiss={() => {
        if (!busy) onCancel();
      }}
    >
      <div className="write-sql-dialog-backdrop" role="presentation">
        <form
          className="write-sql-dialog ds-surface"
          data-risk={report.highestRisk}
          data-environment={environment || undefined}
          onSubmit={handleSubmit}
        >
          <header className="write-sql-dialog-header">
            <span className="write-sql-dialog-icon" data-risk={report.highestRisk}>
              <ActionIcon name="warning" />
            </span>
            <div className="write-sql-dialog-heading">
              <div className="write-sql-dialog-title-row">
                <h3 id={titleId}>{dialogTitle}</h3>
                <span className="write-sql-risk-badge" data-risk={report.highestRisk}>
                  {t(riskLabelKey[report.highestRisk])}
                </span>
                <ConnectionEnvironmentBadge environment={environment} />
              </div>
              <dl className="write-sql-target-meta">
                {connectionName ? (
                  <div>
                    <dt>{t("writeSql.confirm.connection")}</dt>
                    <dd>{connectionName}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>{t("writeSql.confirm.database")}</dt>
                  <dd>
                    <code>{databaseName}</code>
                    <span className="write-sql-dialect-tag">{dialectLabel}</span>
                  </dd>
                </div>
              {queryId && <div><dt>{t("writeSql.operation")}</dt><dd><code title={queryId}>{queryId.slice(0, 8)}</code></dd></div>}
              </dl>
            </div>
          </header>

          {isProd ? (
            <div className="write-sql-banner" data-tone="danger" role="alert">
              <ActionIcon name="warning" />
              <span>{t("writeSql.confirm.prodWarning")}</span>
            </div>
          ) : null}

          <section className="write-sql-statements-section">
            <header className="write-sql-section-header">
              <span>{t("writeSql.confirm.statementsHeading", { count: report.statementCount })}</span>
            </header>
            <ol className="write-sql-statement-list" tabIndex={0}>
              {report.statements.map((stmt, idx) => {
                const reasonText = stmt.reasonCode && Object.hasOwn(reasonLabelKey, stmt.reasonCode)
                  ? t(reasonLabelKey[stmt.reasonCode])
                  : stmt.reason;
                return (
                <li key={`${stmt.index}-${idx}`} className="write-sql-statement-item" data-risk={stmt.riskLevel}>
                  <div className="write-sql-statement-meta">
                    <span className="write-sql-statement-index">
                      {t("writeSql.confirm.statementIndex", { value0: idx + 1 })}
                    </span>
                    <span className="write-sql-risk-pill" data-risk={stmt.riskLevel}>
                      {t(riskLabelKey[stmt.riskLevel])}
                    </span>
                    <span className="write-sql-category-pill">
                      {t(categoryLabelKey[stmt.category])}
                    </span>
                    {stmt.isDdl ? (
                      <span className="write-sql-ddl-pill">{t("writeSql.result.ddlBadge")}</span>
                    ) : null}
                  </div>
                  {reasonText ? (
                    <p className="write-sql-statement-reason">{reasonText}</p>
                  ) : null}
                  <pre className="write-sql-statement-sql" tabIndex={0}>
                    <code>{stmt.sql}</code>
                  </pre>
                </li>
                );
              })}
            </ol>
          </section>

          {showTransactionSection ? (
            <section className="write-sql-tx-section">
              <div className="write-sql-section-header">
                <span>{t("writeSql.confirm.transactionHeading")}</span>
              </div>
              {report.containsMysqlImplicitCommitDdl ? (
                <>
                  <div className="write-sql-banner" data-tone="warning" role="alert">
                    <ActionIcon name="warning" />
                    <span>{t("writeSql.confirm.mysqlImplicitCommitWarning")}</span>
                  </div>
                  {report.statementCount > 1 ? (
                    <label className="write-sql-rollback-option" data-disabled="true" htmlFor={rollbackCheckboxId}>
                      <input
                        id={rollbackCheckboxId}
                        type="checkbox"
                        checked={false}
                        disabled
                      />
                      <span>{t("writeSql.confirm.rollbackCheckbox")}</span>
                    </label>
                  ) : null}
                </>
              ) : canToggleRollback ? (
                <div className="write-sql-rollback-box">
                  <label className="write-sql-rollback-option" htmlFor={rollbackCheckboxId}>
                    <input
                      id={rollbackCheckboxId}
                      type="checkbox"
                      checked={rollbackOnError}
                      disabled={busy}
                      onChange={(event) => setRollbackOnError(event.target.checked)}
                    />
                    <span>{t("writeSql.confirm.rollbackCheckbox")}</span>
                  </label>
                  <p className="write-sql-tx-hint">
                    {t(
                      databaseType === "mySql"
                        ? "writeSql.confirm.rollbackMysqlDmlHint"
                        : report.containsDdl
                          ? "writeSql.confirm.rollbackPgDdlHint"
                          : "writeSql.confirm.rollbackDmlHint",
                    )}
                  </p>
                </div>
              ) : (
                <p className="write-sql-tx-hint">{t("writeSql.confirm.rollbackUnavailableHint")}</p>
              )}
            </section>
          ) : null}

          {report.requiresTargetConfirmation ? (
            <section className="write-sql-target-gate">
              <label htmlFor={targetInputId}>
                {t("writeSql.confirm.targetGatePrompt", { value0: requiredTarget })}
              </label>
              <input
                id={targetInputId}
                type="text"
                value={confirmationInput}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                placeholder={t("writeSql.confirm.targetGatePlaceholder", { value0: requiredTarget })}
                onChange={(event) => setConfirmationInput(event.target.value)}
              />
            </section>
          ) : null}

          {error ? (
            <div className="write-sql-banner" data-tone="danger" role="alert">
              <ActionIcon name="error" />
              <span>{error}</span>
            </div>
          ) : null}

          <footer className="write-sql-dialog-footer">
            <button
              type="button"
              data-modal-focus
              disabled={busy}
              onClick={onCancel}
            >
              {t("business.cancel")}
            </button>
            <button
              type="submit"
              className={isHighRisk ? "ds-danger" : "ds-primary"}
              disabled={busy || !targetConfirmed}
            >
              {busy
                ? t("writeSql.confirm.executing")
                : t(isHighRisk ? "writeSql.confirm.executeHigh" : "writeSql.confirm.execute")}
            </button>
          </footer>
          <DialogGrip windowKey="write-sql" minWidth={440} />
        </form>
      </div>
    </ModalSurface>
  );
}
