import type { DraftOrigin } from "./agent-handoff";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { formatAttachmentsForPrompt, type AgentDraftAttachment } from "./agent-draft-attachments";

interface Props {
  target: string;
  origins: DraftOrigin[];
  action: "queue" | "interrupt" | "send";
  message: string;
  finalPrompt?: string;
  attachments: readonly AgentDraftAttachment[];
  context: string;
  changes: boolean;
  database?: { name: string; fingerprint?: string; stale: boolean; tables: string[]; resolved: string[]; loading: boolean };
  disabled: boolean;
  onRemove: (id: string) => void;
  onRemoveTable: (id: string) => void;
  onExcludeDatabase: () => void;
  onExcludeChanges: () => void;
  onRefresh: () => void;
  onDismiss: () => void;
  onConfirm: () => void;
}

export function HandoffReview(props: Props) {
  const { t } = useI18n();
  const database = props.database;
  return <ModalSurface label={t("handoff.review")} onDismiss={props.onDismiss}>
    <div className="agents-handoff-backdrop">
    <div className="ds-surface agents-handoff-review">
      <h3>{t("handoff.review")}</h3>
      <p>{t("handoff.reviewHint")}</p>
      <div className="agents-handoff-scroll">
        <strong>{t("handoff.reviewTarget")}</strong>
        <p>{props.target}</p>
        {props.attachments.some(item=>item.kind==="docs") && <p>{t("docs.privacy")}</p>}
        {props.origins.map(({ id, source, originDatabase }) => <p key={id}>
          #{id} · {t(`handoff.source.${source}`)} {originDatabase}
        </p>)}
        {props.attachments.length > 8 && <p role="alert">{t("handoff.attachmentsFull")}</p>}
        <strong>{t(props.finalPrompt ? "docs.finalPrompt" : "handoff.body")}</strong>
        <pre>{props.finalPrompt ?? props.message}</pre>
        {props.attachments.map((item) => <section key={item.id}>
          <strong>{item.title}</strong>
          <Button size="small" onClick={() => props.onRemove(item.id)}>{t("handoff.remove")}</Button>
          {item.kind === "code_review_batch" && <p>{item.meta.worktreePath} · {item.meta.headSha}</p>}
          {(item.kind === "terminal_command" || item.kind === "terminal_selection") && <p>{item.meta.isRemote ? "SSH" : t("terminal.detailsLocalShell")} · {item.meta.paneId}</p>}
          {!props.finalPrompt && <pre>{formatAttachmentsForPrompt([item])}</pre>}
        </section>)}
        {database && <section>
          <strong>{database.name}</strong>
          <Button size="small" onClick={props.onExcludeDatabase}>{t("handoff.omitDb")}</Button>
          <p>{t("handoff.snapshot")} · {database.fingerprint ?? "…"}</p>
          {database.stale && <p role="alert">{t("handoff.dbChanged")}
            <Button size="small" disabled={database.loading} onClick={props.onRefresh}>{t("handoff.useLatest")}</Button></p>}
          {database.resolved.length > 0 && <p>{t("handoff.resolved")} · {database.resolved.join(", ")}</p>}
          {database.tables.map((id) => <Button key={id} size="small" onClick={() => props.onRemoveTable(id)}>{t("handoff.remove")} · {id}</Button>)}
        </section>}
        {props.changes && <Button size="small" onClick={props.onExcludeChanges}>{t("handoff.omitChanges")}</Button>}
        {!props.finalPrompt && props.context && <pre>{props.context}</pre>}
      </div>
      <footer>
        <Button data-modal-focus onClick={props.onDismiss}>{t("handoff.edit")}</Button>
        <Button variant="primary" disabled={props.disabled || props.attachments.length > 8 || database?.stale || database?.loading} onClick={props.onConfirm}>
          {t(props.action === "queue" ? "handoff.queue" : props.action === "interrupt" ? "handoff.interrupt" : "handoff.confirm")}
        </Button>
      </footer>
    </div>
    </div>
  </ModalSurface>;
}
