import { useState } from "react";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import type { ExecutionResultRef } from "./query-result-store";
import type { QueryResultOrigin } from "./query-state";

export function ExecutedSql({ execution, origin }: { execution: ExecutionResultRef; origin: QueryResultOrigin }) {
  const { t, formatDate } = useI18n();
  const [open, setOpen] = useState(false);
  const scope = t(`queryExecution.scope.${origin.scope}`);
  const title = t("queryExecution.executedSql");
  const edited = t("queryExecution.editedSinceRun");
  const close = () => setOpen(false);
  return <>
    <button type="button" className="query-executed-sql" data-edited={origin.edited || undefined}
      title={title} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <ActionIcon name="history" />
      {origin.edited ? edited : scope}
    </button>
    {open && <ModalSurface label={title} onDismiss={close}>
      <div className="query-dialog-backdrop" role="presentation">
        <section className="query-dialog ds-surface">
          <h3>{title}</h3>
          <p>{scope} · <time dateTime={execution.executedAt}>{formatDate(execution.executedAt)}</time></p>
          {origin.edited && <p>{edited}</p>}
          <pre tabIndex={0}>{execution.executedSql}</pre>
          <div><button type="button" data-modal-focus onClick={close}>{t("business.close")}</button></div>
          <DialogGrip windowKey="executed-sql" />
        </section>
      </div>
    </ModalSurface>}
  </>;
}
