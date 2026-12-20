import { DialogGrip } from "../../design-system/DialogGrip";
import { requiresReadOnlyHandoff } from "../../platform/agent-engine-registry";
import { useId, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { HandoffEngine, LocalAgentHandoff } from "../../platform/agent-handoffs";

interface Props {
  engines: readonly HandoffEngine[];
  labels: Record<HandoffEngine, string>;
  checkout: string;
  requiresReadOnly: boolean;
  saved?: LocalAgentHandoff;
  latest?: LocalAgentHandoff | null;
  onPrepare: (target: HandoffEngine, nextAction: string, includeHistory: boolean, readOnly: boolean) => Promise<LocalAgentHandoff>;
  onSend: (handoff: LocalAgentHandoff) => Promise<void>;
  onDismiss: () => void;
}

export function TaskHandoffDialog({ engines, labels, checkout, requiresReadOnly, saved, latest, onPrepare, onSend, onDismiss }: Props) {
  const { t } = useI18n();
  const titleId = useId();
  const [engine, setEngine] = useState(engines[0]);
  const [next, setNext] = useState("");
  const [includeHistory, setIncludeHistory] = useState(false);
  const [readOnly, setReadOnly] = useState(requiresReadOnly);
  const [preview, setPreview] = useState<LocalAgentHandoff>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const readonlyRequired = requiresReadOnly || requiresReadOnlyHandoff(engine);
  const selectedPack = saved ?? preview;
  const pack = latest && latest.id === selectedPack?.id ? latest : selectedPack;
  const canSend = pack?.state === "draft" && !pack.memoryRevoked && engines.includes(pack.targetEngine);

  async function submit() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      if (pack) {
        if (!canSend) return;
        await onSend(pack);
        onDismiss();
      } else if (engine && engines.includes(engine) && next.trim()) {
        setPreview(await onPrepare(engine, next.trim(), includeHistory, readonlyRequired || readOnly));
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <ModalSurface labelledBy={titleId} onDismiss={() => { if (!pending.current) onDismiss(); }}>
    <form className="ds-surface agents-task-dialog agents-task-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <h2 id={titleId}>{t("taskEvidence.handoffTitle")}</h2>
      <p className="agents-task-meta agents-task-worktree" title={checkout}>{t("taskEvidence.reviewWorktree", { name: checkout })}</p>
      {pack ? <>
        <p className="agents-task-meta">{labels[pack.targetEngine]} · {t(pack.readOnly ? "taskEvidence.handoffReadOnly" : "taskEvidence.handoffWorkspaceWrite")}</p>
        {(pack.state === "uncertain" || pack.state === "acknowledged") && <p role="status" className="agents-task-meta">{t(pack.state === "uncertain" ? "taskEvidence.handoffUncertain" : "taskEvidence.handoffAcknowledged")}</p>}
        {pack.memoryRevoked && <p role="status" className="agents-task-meta">{t("taskEvidence.handoffMemoryChanged")}</p>}
        {pack.content && <pre className="task-review-preview" aria-label={t("taskEvidence.handoffPreview")}>{pack.content}</pre>}
      </> : <>
        <label className="agents-task-field">
          <span>{t("taskEvidence.handoffEngine")}</span>
          <select className="ds-select" value={engine} disabled={busy} onChange={event => setEngine(event.target.value as HandoffEngine)}>
            {engines.map(tool => <option key={tool} value={tool}>{labels[tool]}</option>)}
          </select>
        </label>
        <label className="agents-task-field">
          <span>{t("taskEvidence.handoffNext")}</span>
          <textarea data-modal-focus required rows={3} maxLength={600} disabled={busy} value={next} onChange={event => setNext(event.target.value)} />
        </label>
        <label className="agents-task-check"><input type="checkbox" disabled={busy} checked={includeHistory} onChange={event => setIncludeHistory(event.target.checked)} />{t("taskEvidence.handoffHistory")}</label>
        <label className="agents-task-check"><input type="checkbox" disabled={busy || readonlyRequired} checked={readonlyRequired || readOnly} onChange={event => setReadOnly(event.target.checked)} />{t("taskEvidence.handoffReadOnly")}</label>
        {(readonlyRequired || readOnly) && <p className="agents-task-meta">{t("agentPipeline.readNotice")}</p>}
        {requiresReadOnlyHandoff(engine) && <p className="agents-task-meta">{t("taskEvidence.handoffEngineLimit")}</p>}
      </>}
      {error && <p role="alert" className="agents-task-error">{error}</p>}
      <div className="agents-task-actions">
        <Button variant="ghost" disabled={busy} onClick={onDismiss}>{t("codeReview.cancel")}</Button>
        {pack?.state === "draft" && !saved && <Button variant="ghost" disabled={busy} onClick={() => setPreview(undefined)}>{t("taskEvidence.handoffBack")}</Button>}
        {(!pack || canSend) && <Button variant="primary" type="submit" busy={busy} disabled={!pack && (!engine || !next.trim())}>{t(pack ? "taskEvidence.handoffSend" : "taskEvidence.handoffPreview")}</Button>}
      </div>
      <DialogGrip windowKey="task-handoff" />
    </form>
  </ModalSurface>;
}
