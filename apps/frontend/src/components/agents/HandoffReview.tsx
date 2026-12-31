import { DialogGrip } from "../../design-system/DialogGrip";
import { useId } from "react";
import type { DraftOrigin } from "./agent-handoff";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import type { AgentDraftAttachment, TerminalEvidenceMeta } from "./agent-draft-attachments";

export function TerminalEvidenceOrigin({ meta }: { meta: TerminalEvidenceMeta }) {
  const { t, formatDate } = useI18n();
  return <small>
    {meta.isRemote ? "SSH" : t("terminal.detailsLocalShell")}
    {meta.isRemote && meta.sshHostName && <> · <bdi title={t("terminal.history.localAlias")}>{meta.sshHostName}</bdi></>}
    {" · "}<bdi>{meta.cwd || t("terminal.history.unknownDirectory")}</bdi>
    {meta.startedAt && <> · <time dateTime={meta.startedAt}>{formatDate(meta.startedAt)}</time></>}
  </small>;
}

interface Props {
  target: { label: string; worktree?: string | null };
  origins: DraftOrigin[];
  action: "queue" | "interrupt" | "send";
  message: string;
  finalPrompt?: string;
  attachments: readonly AgentDraftAttachment[];
  context: string;
  changes: boolean;
  database?: { name: string; fingerprint?: string; stale: boolean; tables: string[]; resolved: string[]; loading: boolean };
  disabled: boolean;
  targetChanged?: boolean;
  onRemove: (id: string) => void;
  onRemoveTable: (id: string) => void;
  onExcludeDatabase: () => void;
  onExcludeChanges: () => void;
  onRefresh: () => void;
  onDismiss: () => void;
  onConfirm: () => void;
}

export function HandoffReview({
  target, origins, action, message, finalPrompt, attachments, context, changes, database, disabled, targetChanged,
  onRemove, onRemoveTable, onExcludeDatabase, onExcludeChanges, onRefresh, onDismiss, onConfirm,
}: Props) {
  const { t } = useI18n();
  const titleId = useId();
  const sources = attachments.length ? [] : [...new Set(origins.map(origin => origin.source))];
  const extraContext = finalPrompt ?? context;
  return <ModalSurface labelledBy={titleId} onDismiss={onDismiss}>
    <div className="agents-handoff-backdrop">
      <section className="ds-surface agents-handoff-review">
        <header className="agents-handoff-header">
          <h3 id={titleId}>{t("handoff.review")}</h3>
          <p>{t("handoff.reviewHint")}</p>
        </header>
        <div className="agents-handoff-scroll">
          <section className="agents-handoff-target">
            <ActionIcon name="git" />
            <div>
              <strong>{target.label}</strong>
              {target.worktree && <code title={target.worktree}>{target.worktree}</code>}
              {sources.length > 0 && <small>{sources.map(source => t(`handoff.source.${source}`)).join(" · ")}</small>}
            </div>
          </section>
          {targetChanged && <p className="agents-handoff-alert" role="alert">{t("handoff.targetChanged")}</p>}
          {message.trim() && <section className="agents-handoff-message">
            <h4>{t("handoff.body")}</h4>
            <pre>{message}</pre>
          </section>}
          {attachments.some(item => item.kind === "docs") && <p>{t("docs.privacy")}</p>}
          {attachments.length > 8 && <p role="alert">{t("handoff.attachmentsFull")}</p>}
          {attachments.map((item) => {
            const terminal = item.kind === "terminal_command" || item.kind === "terminal_selection";
            const origin = item.kind === "code_review_batch" ? item.meta.worktreePath : null;
            return <section key={item.id} className="agents-handoff-evidence">
              <header>
                <div>
                  <strong>{item.title}</strong>
                  {terminal ? <TerminalEvidenceOrigin meta={item.meta} /> : origin && <small>{origin}</small>}
                  {(item.redactedCount > 0 || item.truncated) && <small>{[
                    item.redactedCount > 0 && t("agentsWorkspace.attachments.redactedBadge", { count: item.redactedCount }),
                    item.truncated && t("agentsWorkspace.attachments.truncatedBadge"),
                  ].filter(Boolean).join(" · ")}</small>}
                </div>
                <Button type="button" variant="ghost" size="small" aria-label={t("handoff.removeEvidence", { name: item.title })}
                  onClick={() => onRemove(item.id)}><ActionIcon name="close" /></Button>
              </header>
              {item.excerpt && <pre tabIndex={0}>{item.excerpt}</pre>}
            </section>;
          })}
          {database && <section className="agents-handoff-evidence">
            <header>
              <div><strong>{database.name}</strong><small>{t("handoff.snapshot")} · {database.fingerprint ?? "…"}</small></div>
              <Button type="button" size="small" variant="ghost" onClick={onExcludeDatabase}>{t("handoff.omitDb")}</Button>
            </header>
            {database.stale && <p role="alert">{t("handoff.dbChanged")}{" "}
              <Button type="button" size="small" disabled={database.loading} onClick={onRefresh}>{t("handoff.useLatest")}</Button></p>}
            {database.resolved.length > 0 && <p>{t("handoff.resolved")} · {database.resolved.join(", ")}</p>}
            {database.tables.map((id) => <Button type="button" key={id} size="small" onClick={() => onRemoveTable(id)}>{t("handoff.remove")} · {id}</Button>)}
          </section>}
          {changes && <Button type="button" size="small" onClick={onExcludeChanges}>{t("handoff.omitChanges")}</Button>}
          {extraContext && <details className="agents-handoff-context">
            <summary>{t(finalPrompt ? "docs.finalPrompt" : "handoff.additionalContext")}</summary>
            <pre tabIndex={0}>{extraContext}</pre>
          </details>}
        </div>
        <footer>
          <Button type="button" data-modal-focus onClick={onDismiss}>{t("handoff.edit")}</Button>
          <Button type="button" variant="primary" disabled={disabled || targetChanged || attachments.length > 8 || database?.stale || database?.loading} onClick={onConfirm}>
            {t(action === "queue" ? "handoff.queue" : action === "interrupt" ? "handoff.interrupt" : "handoff.confirm")}
          </Button>
        </footer>
        <DialogGrip windowKey="handoff-review" minWidth={480} />
      </section>
    </div>
  </ModalSurface>;
}
