import { useContext, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { WorkspaceVisibleContext } from "../../design-system/workspace-visibility";
import { useI18n } from "../../i18n";
import { computeWorkspaceDiffFingerprint } from "../../platform/agent-cli-driver";
import { evidenceTaskSession } from "../agents/task-evidence";
import { writeTerminalClipboard } from "../terminal/terminal-clipboard";
import { useActiveTask } from "../github/ActiveTaskContext";
import { evidenceError, prepareEvidence, unavailableReason, type EvidenceSource } from "../github/migration-evidence";
import "../model-export-dialog.css";
import "./migration-evidence.css";

type Evidence = Awaited<ReturnType<typeof prepareEvidence>>;
type ReloadReview = { onReloadReview?: () => void };

export function ReviewMigrationEvidence({ disabled, onReloadReview, ...input }:
  Omit<Extract<EvidenceSource, { kind: "review" }>, "kind"> & { disabled?: boolean } & ReloadReview) {
  return <MigrationEvidence input={{ kind: "review", ...input }} disabled={disabled} onReloadReview={onReloadReview} />;
}

export function MigrationEvidence({ input, disabled, onReloadReview }: { input: EvidenceSource; disabled?: boolean } & ReloadReview) {
  const { activeTask } = useActiveTask();
  const visible = useContext(WorkspaceVisibleContext);
  const reason = unavailableReason(input);
  const scope = JSON.stringify([
    visible, disabled, reason, input.kind, input.snapshot?.sourceId, input.snapshot?.id, input.snapshot?.fingerprint,
    input.kind === "review" && input.data?.revision, input.kind === "history" && input.changeSet.id,
    activeTask && evidenceTaskSession(activeTask),
  ]);
  return <EvidenceAction key={scope} input={input} disabled={!visible || disabled} reason={reason} onReloadReview={onReloadReview} />;
}

function EvidenceAction({ input, disabled, reason, onReloadReview }: {
  input: EvidenceSource; disabled?: boolean; reason: ReturnType<typeof unavailableReason>;
} & ReloadReview) {
  const { t, locale } = useI18n();
  const { activeTask, attachModelEvidence } = useActiveTask();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Evidence>();
  const [notice, setNotice] = useState<{ text: string; error?: boolean; stale?: boolean }>();
  const epoch = useRef(0);
  const working = useRef(false);
  useLayoutEffect(() => () => { epoch.current++; }, []);
  const preflight = input.kind === "preflight";
  const taskNumber = activeTask?.externalRef?.number;
  const title = t("modelEvidence.preview");

  function close() {
    epoch.current++;
    working.current = false;
    setOpen(false);
    setPreview(undefined);
    setNotice(undefined);
    setBusy(false);
  }

  async function perform(action: "preview" | "copy" | "attach") {
    if (disabled || reason || working.current) return;
    const request = ++epoch.current;
    const isCurrent = () => request === epoch.current;
    working.current = true;
    setOpen(true);
    setBusy(true);
    setNotice(undefined);
    let exporting = false;
    try {
      if (action === "preview") {
        const next = await prepareEvidence(input);
        if (isCurrent()) setPreview(next);
        return;
      }
      if (!preview) return;
      const anchor = action === "attach" && preview.comparison && activeTask?.deviceWorktreePath
        ? await computeWorkspaceDiffFingerprint(activeTask.deviceWorktreePath).catch(() => null) : null;
      if (!isCurrent()) return;
      if (action === "copy") await preview.validate();
      if (!isCurrent()) return;
      exporting = true;
      if (action === "copy") {
        const bridge = input.kind === "preflight" ? undefined : input.platform.terminal;
        if (!await writeTerminalClipboard(preview.markdown, bridge)) throw new Error("Clipboard unavailable");
        if (isCurrent()) setNotice({ text: t(preflight ? "modelEvidence.preflightCopied" : "model.migrationEvidenceCopied") });
      } else if (activeTask) {
        const pair = preview.comparison;
        await attachModelEvidence(preview.markdown, input.snapshot?.database.name, pair ? {
          ...pair, headCommit: anchor?.headCommit ?? null,
          diffFingerprint: anchor && anchor.fingerprint !== "unavailable" ? anchor.fingerprint : null,
        } : undefined, { kind: preflight ? "preflight" : "comparison", isCurrent, validate: preview.validate });
        if (isCurrent()) setNotice({ text: preflight ? t("modelEvidence.preflightAttached")
          : taskNumber ? t("model.migrationEvidenceAttached", { number: taskNumber }) : t("taskEvidence.attached") });
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (!exporting) setPreview(undefined);
      const key = !exporting ? evidenceError(error)
        : action === "copy" ? "modelEvidence.copyFailed" : "modelEvidence.attachFailed";
      setNotice({ text: t(key), error: true, stale: key === "modelEvidence.stale" });
    } finally {
      if (isCurrent()) {
        working.current = false;
        setBusy(false);
      }
    }
  }

  const review = input.kind === "review" && input.data;
  return <>
    <Button size="small" variant="ghost" disabled={disabled || !!reason} title={reason ? t(reason) : undefined}
      onClick={() => void perform("preview")}>{title}</Button>
    {reason && !disabled && <small className="migration-evidence-reason">{t(reason)}</small>}
    {open && <ModalSurface label={title} onDismiss={close}>
      <section className="model-export-dialog migration-evidence-dialog ds-surface">
        <div className="migration-evidence-title">
          <h2>{title}</h2>
          <Button variant="ghost" size="small" data-modal-focus onClick={close}>{t("business.close")}</Button>
        </div>
        {busy && !preview && <p role="status">{t("modelEvidence.loading")}</p>}
        {preview && <>
          {preview.changes && <strong>{review
            ? review.completed ? t("modelEvidence.finished") : t("modelEvidence.draft", { count: review.pendingCount })
            : t("modelEvidence.history")} · {t("modelEvidence.counts", {
            total: preview.changes.operations.length, high: preview.changes.riskSummary.high,
          })}</strong>}
          <p>{t(preflight ? "modelEvidence.preflightOnly" : "modelEvidence.scope")}</p>
          <pre tabIndex={0}>{preview.markdown}</pre>
          {!preflight && activeTask?.attachedEvidence?.modelMigrationMarkdown && <p>{t("modelEvidence.replace")}</p>}
        </>}
        {notice && <p role={notice.error ? "alert" : "status"}>{notice.text}</p>}
        <div className="model-export-actions">
          {!preview && !busy && (notice?.stale && onReloadReview
            ? <Button onClick={() => { close(); onReloadReview(); }}>{locale === "zh-CN" ? "重新加载复核" : "Reload review"}</Button>
            : <Button onClick={() => void perform("preview")}>{t("business.retry")}</Button>)}
          {preview && <>
            <Button disabled={busy} variant={activeTask ? "secondary" : "primary"}
              onClick={() => void perform("copy")}>{t(preflight ? "modelEvidence.preflightCopy" : "model.copyMigrationEvidence")}</Button>
            {activeTask && <Button disabled={busy} variant="primary" onClick={() => void perform("attach")}>
              {taskNumber ? t(preflight ? "modelEvidence.preflightAttach" : "model.attachMigrationEvidence", { number: taskNumber })
                : t(preflight ? "modelEvidence.preflightTask" : "taskEvidence.attachTo", { title: activeTask.title })}
            </Button>}
          </>}
        </div>
        <DialogGrip windowKey="migration-evidence" titleSelector=".migration-evidence-title" />
      </section>
    </ModalSurface>}
  </>;
}
