import { taskModelEvidence } from "../github/github-evidence";
import { DialogGrip } from "../../design-system/DialogGrip";
import { NATIVE_TOOL_LABELS, type ReviewEngine } from "../../platform/agent-engine-registry";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { computeWorkspaceDiffFingerprint, type WorkspaceFingerprint } from "../../platform/agent-cli-driver";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { acceptanceRows, type FailedCheck } from "./task-acceptance";
import { buildTaskReviewPrompt } from "./task-evidence";

export type { ReviewEngine };

interface Props {
  task?: AgentTaskRecord;
  failedCheck?: FailedCheck;
  path: string;
  worktreeName: string;
  sourceSummary: string;
  engines: readonly ReviewEngine[];
  onReview: (engine: ReviewEngine, prompt: string) => Promise<void>;
  onDismiss: () => void;
}

export function TaskReviewHandoff({ task, failedCheck, path, worktreeName, sourceSummary, engines, onReview, onDismiss }: Props) {
  const { t } = useI18n();
  const titleId = useId();
  const [probe, setProbe] = useState<{ path: string; checkout?: WorkspaceFingerprint; error?: string }>();
  const [engine, setEngine] = useState<ReviewEngine>();
  const [criteria, setCriteria] = useState(() => failedCheck && task
    ? acceptanceRows(task)[failedCheck.index - 1]?.text ?? ""
    : task?.acceptanceCriteria ?? "");
  const [summary, setSummary] = useState(() => failedCheck
    ? t("taskEvidence.failedRun", { index: failedCheck.index, run: failedCheck.runId }) : "");
  const [includePaths, setIncludePaths] = useState(false);
  const [includeSchema, setIncludeSchema] = useState(false);
  const [submitError, setSubmitError] = useState<{ path: string; message: string }>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const selectedEngine = engine && engines.includes(engine) ? engine : engines[0];
  const currentProbe = probe?.path === path ? probe : undefined;
  const checkoutUnavailable = currentProbe?.checkout?.fingerprint === "unavailable";
  const expired = failedCheck && currentProbe?.checkout && (failedCheck.headCommit !== currentProbe.checkout.headCommit
    || failedCheck.fingerprint !== currentProbe.checkout.fingerprint);
  const anchor = checkoutUnavailable || expired ? undefined : currentProbe?.checkout;
  const error = (submitError?.path === path ? submitError.message : undefined)
    ?? (expired ? t("taskEvidence.expired") : checkoutUnavailable ? t("taskEvidence.missingTree") : currentProbe?.error);
  useEffect(() => {
    let active = true;
    void computeWorkspaceDiffFingerprint(path).then(checkout => {
      if (active) setProbe({ path, checkout });
    }).catch(reason => {
      if (active) setProbe({ path, error: reason instanceof Error ? reason.message : String(reason) });
    });
    return () => { active = false; };
  }, [path]);
  if (!engines.length) return null;

  const prompt = anchor ? buildTaskReviewPrompt({
    goal: task?.goal || task?.title || "", criteria, path, headCommit: anchor.headCommit,
    summary, changedFiles: includePaths ? anchor.dirtyFiles.slice(0, 60) : [],
    schema: includeSchema ? taskModelEvidence(task?.attachedEvidence) : null,
  }) : "";

  async function submit() {
    if (!anchor || !criteria.trim() || !selectedEngine || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setSubmitError(undefined);
    try {
      const live = await computeWorkspaceDiffFingerprint(path);
      if (live.fingerprint === "unavailable") throw new Error(t("taskEvidence.missingTree"));
      if (live.headCommit !== anchor.headCommit || live.fingerprint !== anchor.fingerprint) {
        setProbe(current => current?.path === path ? { path, checkout: live } : current);
        setSubmitError({ path, message: t("taskEvidence.reviewChanged") });
        return;
      }
      await onReview(selectedEngine, prompt);
      onDismiss();
    } catch (reason) { setSubmitError({ path, message: reason instanceof Error ? reason.message : String(reason) }); }
    finally { inFlight.current = false; setBusy(false); }
  }
  const dirtyCount = anchor?.dirtyFiles.length ?? 0;
  return <ModalSurface labelledBy={titleId} onDismiss={() => { if (!inFlight.current) onDismiss(); }}>
      <form className="ds-surface agents-task-dialog agents-task-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <h2 id={titleId}>{t("taskEvidence.crossReview")}</h2>
        <p className="agents-task-meta agents-task-worktree" title={path}>{t("taskEvidence.reviewWorktree", { name: worktreeName })}</p>
        <label className="agents-task-field">
          <span>{t("taskEvidence.reviewer")}</span>
          <select className="ds-select" value={selectedEngine} disabled={busy} onChange={e => setEngine(e.target.value as ReviewEngine)}>
            {engines.map(tool => <option key={tool} value={tool}>{NATIVE_TOOL_LABELS[tool]}</option>)}
          </select>
        </label>
        <label className="agents-task-field">
          <span>{t("taskEvidence.reviewCriteria")}</span>
          <textarea rows={3} required data-modal-focus disabled={busy} value={criteria} onChange={e => setCriteria(e.target.value)} />
        </label>
        <div className="agents-task-summary-group">
          <label className="agents-task-field">
            <span>{t("taskEvidence.summary")}</span>
            <textarea rows={2} maxLength={4_000} disabled={busy} value={summary} onChange={e => setSummary(e.target.value)} />
          </label>
          {sourceSummary && <Button size="small" className="agents-task-use-reply" variant="ghost" disabled={busy} onClick={() => setSummary(sourceSummary.slice(0, 4_000))}>{t("taskEvidence.useReply")}</Button>}
        </div>
        {!currentProbe && <p role="status" className="agents-task-meta">{t("agentsWorkspace.contextReadingChanges")}</p>}
        {dirtyCount > 0 && <label className="agents-task-check"><input type="checkbox" disabled={busy} checked={includePaths} onChange={e => setIncludePaths(e.target.checked)} />
          <span>{t("taskEvidence.includePaths")}{dirtyCount > 60 ? ` (${t("agentsWorkspace.contextChangedPathsPartiallyAttached", { count: 60 })})` : ""}</span>
        </label>}
        {taskModelEvidence(task?.attachedEvidence) && <label className="agents-task-check"><input type="checkbox" disabled={busy} checked={includeSchema} onChange={e => setIncludeSchema(e.target.checked)} />{t("activeTask.modelEvidenceAttached")}</label>}
        {prompt && <details className="agents-task-disclosure"><summary>{t("taskEvidence.reviewPreview")}</summary><pre className="task-review-preview">{prompt}</pre></details>}
        {error && <p role="alert" className="agents-task-error">{error}</p>}
        <div className="agents-task-actions">
          <Button variant="ghost" disabled={busy} onClick={onDismiss}>{t("codeReview.cancel")}</Button>
          <Button variant="primary" type="submit" busy={busy} disabled={!criteria.trim() || !anchor || !selectedEngine}>{t("taskEvidence.sendReview")}</Button>
        </div>
        <DialogGrip windowKey="task-review" />
      </form>
    </ModalSurface>;
}
