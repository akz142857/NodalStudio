import { useEffect, useState } from "react";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { NodalStudioPlatform, WriteAuditLogEntry } from "../../platform";
import { ActionIcon } from "../ActionIcon";
import "./write-audit.css";

interface Props {
  platform: Pick<NodalStudioPlatform, "listWriteAuditLog">;
  sourceId: string;
  sourceLabel: string;
  parentId?: string;
  operationId?: string;
  onDismiss: () => void;
}

const kinds = ["writeSql", "mysqlEventDdl", "viewDdl", "routineDdl", "networkTableSave", "schemaDdl", "sqliteTableSave", "createDatabase"] as const;
const levels = ["safe", "medium", "high"] as const;

// Older stores put the SQL operation UUID at the end of a structural summary.
// The log row UUID is independent. Never guess by timestamp, order or short ID.
function presentEntry(entry: WriteAuditLogEntry) {
  const { id, operationKind, riskLevel, executedAt, durationMs, rowsAffected, status, errorMessage } = entry;
  const sqlId = operationKind === "writeSql"
    ? / · ([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.exec(entry.summary)?.[1] : undefined;
  const changes = operationKind === "networkTableSave" || operationKind === "sqliteTableSave"
    ? /: \+(\d+) \/ ~(\d+) \/ -(\d+)$/.exec(entry.summary) : null;
  // These fixed categories are stored as "failed" by older builds. Never
  // render free-form errors, statement previews or unparsed summaries.
  const outcome = errorMessage === "Outcome unknown" || errorMessage === "Commit outcome unknown."
    || (operationKind === "createDatabase" && errorMessage === "Creation timed out. Refresh the list to check whether the database was created.")
    ? "unknown"
    : errorMessage === "Rollback incomplete; partial commit possible"
      || errorMessage === "Operation failed; rollback incomplete or unconfirmed (partial write possible)."
      ? "partial"
      : status === "cancelled" || status === "rolledBack" || status === "succeeded" || status === "failed" ? status : "unknown";
  return {
    id, operationId: sqlId ?? id, executedAt, durationMs, rowsAffected, outcome,
    kind: kinds.includes(operationKind) ? operationKind : "other",
    risk: levels.includes(riskLevel) ? riskLevel : undefined,
    changes: changes ? { inserted: changes[1], updated: changes[2], deleted: changes[3] } : undefined,
  } as const;
}

type AuditRow = ReturnType<typeof presentEntry>;

function Records({ platform, sourceId, operationId }: Pick<Props, "platform" | "sourceId" | "operationId">) {
  const { t, formatDate, formatNumber } = useI18n();
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<AuditRow[] | "failed">();
  useEffect(() => {
    let current = true;
    void platform.listWriteAuditLog(sourceId, 500).then((entries) => {
      if (!current) return;
      setResult(entries.filter((entry) => entry.sourceId === sourceId).map(presentEntry)
        .filter((entry) => !operationId || entry.operationId === operationId || entry.id === operationId));
    }).catch(() => { if (current) setResult("failed"); });
    return () => { current = false; };
  }, [platform, sourceId, operationId, version]);
  return <>
    <div className="db-audit-tools">
      <span>{t("databaseAudit.scope")}</span>
      <button type="button" className="ds-button" disabled={!result}
        onClick={() => { setResult(undefined); setVersion((v) => v + 1); }}>
        <ActionIcon name="refresh" />{t(result === "failed" ? "databaseAudit.retry" : "databaseAudit.refresh")}
      </button>
    </div>
    {!result ? <p role="status">{t("databaseAudit.loading")}</p>
      : result === "failed" ? <p role="alert">{t("databaseAudit.failure")}</p>
        : !result.length ? <p role="status">{t(operationId ? "databaseAudit.missing" : "databaseAudit.empty")}</p>
          : <ol className="db-audit-records">
            {result.map((entry) => <li key={entry.id}>
              <div className="db-audit-line">
                <strong>{t(`databaseAudit.kind.${entry.kind}`)}</strong>
                <span data-outcome={entry.outcome}>{t(`databaseAudit.status.${entry.outcome}`)}</span>
                <time dateTime={entry.executedAt}>{formatDate(entry.executedAt)}</time>
              </div>
              <div className="db-audit-line">
                {entry.risk && <span>{t(`databaseAudit.risk.${entry.risk}`)}</span>}
                <span>{t("databaseAudit.duration", { ms: formatNumber(entry.durationMs) })}</span>
                {entry.outcome === "succeeded" && entry.rowsAffected != null &&
                  <span>{t("databaseAudit.affected", { rows: formatNumber(entry.rowsAffected) })}</span>}
                {entry.changes && <span>{t("databaseAudit.changes", entry.changes)}</span>}
              </div>
              {operationId !== entry.operationId && <code>{entry.operationId}</code>}
            </li>)}
          </ol>}
  </>;
}

export function WriteAuditDialog({ platform, sourceId, sourceLabel, parentId, operationId, onDismiss }: Props) {
  const { t } = useI18n();
  const [server, setServer] = useState(false);
  const selected = server && parentId && !operationId ? parentId : sourceId;
  return <ModalSurface label={t("databaseAudit.title")} onDismiss={onDismiss}>
    <div className="db-workbench-dialog-backdrop" role="presentation">
      <section className="db-workbench-dialog db-audit ds-surface">
        <header>
          <h3>{t("databaseAudit.title")}</h3>
          <button type="button" data-modal-focus className="ds-button" aria-label={t("databaseAudit.close")} onClick={onDismiss}>
            <ActionIcon name="close" />
          </button>
        </header>
        <div className="db-audit-source">
          <strong>{sourceLabel}</strong>
          {operationId ? <code>{operationId}</code> : parentId && (
            <select className="ds-select" aria-label={t("databaseAudit.source")} value={selected}
              onChange={(event) => setServer(event.target.value === parentId)}>
              <option value={sourceId}>{t("databaseAudit.database")}</option>
              <option value={parentId}>{t("databaseAudit.server")}</option>
            </select>
          )}
        </div>
        <Records key={JSON.stringify([selected, operationId])} platform={platform} sourceId={selected} operationId={operationId} />
        <p className="db-audit-note">{t("databaseAudit.note")}</p>
        <DialogGrip windowKey="database-audit" minWidth={420} />
      </section>
    </div>
  </ModalSurface>;
}
