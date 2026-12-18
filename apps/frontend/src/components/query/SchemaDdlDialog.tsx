import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useId, useRef } from "react";
import { useI18n } from "../../i18n";
import type { ConnectionEnvironment } from "../../platform";
import { ddlEngineNames, type SchemaDdlInput } from "../../platform/schema-ddl";
import { Button } from "../../design-system/Button";
import { ActionIcon } from "../ActionIcon";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";

export function SchemaDdlDialog({ request, environment, onConfirm, onCancel }: {
  request: SchemaDdlInput;
  environment?: ConnectionEnvironment;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const title = useId();
  const description = useId();
  const statement = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const isProd = environment === "production";
  const target = request.databaseType === "sqlite" ? request.filePath
    : `${request.username}@${request.host.includes(":") ? `[${request.host}]` : request.host}:${request.port} / ${request.database}`;
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    cancel.current?.focus();
    return () => {
      element?.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      className="query-ddl-dialog ds-surface"
      data-environment={environment || undefined}
      aria-labelledby={title}
      aria-describedby={description}
      onCancel={(event) => { event.preventDefault(); onCancel(); }}
    >
      <header className="query-ddl-header" data-prod={isProd || undefined}>
        <span><ActionIcon name="warning" /></span>
        <div>
          <div className="query-ddl-title-row">
            <h3 id={title}>{t("schemaDdl.confirmTitle", { value0: ddlEngineNames[request.databaseType] })}</h3>
            <ConnectionEnvironmentBadge environment={environment} />
          </div>
          <p id={description}>{t("schemaDdl.confirmDescription")}{request.databaseType === "mySql" && <> {t("schemaDdl.mySqlCommit")}</>}</p>
        </div>
      </header>
      {isProd ? (
        <div className="query-ddl-prod-warning" role="alert">
          <ActionIcon name="warning" />
          <span>{t("schemaDdl.prodWarning")}</span>
        </div>
      ) : null}
      <dl className="query-ddl-target"><dt>{t(request.databaseType === "sqlite" ? "schemaDdl.file" : "schemaDdl.database")}</dt><dd><code>{target}</code></dd></dl>
      <figure className="query-ddl-statement">
        <figcaption id={statement}>{t("schemaDdl.statement")}</figcaption>
        <pre tabIndex={0} aria-labelledby={statement}>{request.sql}</pre>
      </figure>
      <footer>
        <Button ref={cancel} onClick={onCancel}>{t("business.cancel")}</Button>
        <Button
          variant={isProd ? undefined : "primary"}
          className={isProd ? "ds-danger" : undefined}
          onClick={onConfirm}
        >
          {t("schemaDdl.apply")}
        </Button>
      </footer>
      <DialogGrip windowKey="query-ddl" />
    </dialog>
  );
}
