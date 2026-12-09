import { useEffect, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { computeWorkspaceDiffFingerprint, type WorkspaceFingerprint } from "../../platform/agent-cli-driver";
import type { AgentNativeTool, AgentTaskRecord } from "../code-view/agents/agent-types";
import { buildTaskReviewPrompt } from "./task-evidence";

export type ReviewEngine = Extract<AgentNativeTool, "codex" | "claude_code">;

interface Props {
  task?: AgentTaskRecord;
  path: string;
  worktreeName: string;
  sourceSummary: string;
  engines: readonly ReviewEngine[];
  onReview: (engine: ReviewEngine, prompt: string) => Promise<void>;
  onDismiss: () => void;
}

export function TaskReviewHandoff({ task, path, worktreeName, sourceSummary, engines, onReview, onDismiss }: Props) {
  const { t } = useI18n();
  const [anchor, setAnchor] = useState<WorkspaceFingerprint>();
  const [engine, setEngine] = useState<ReviewEngine>();
  const [criteria, setCriteria] = useState(task?.acceptanceCriteria ?? "");
  const [summary, setSummary] = useState("");
  const [includePaths, setIncludePaths] = useState(false);
  const [includeSchema, setIncludeSchema] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const selectedEngine = engine && engines.includes(engine) ? engine : engines[0];
  useEffect(() => {
    let active = true;
    void computeWorkspaceDiffFingerprint(path).then(next => {
      if (!active) return;
      if (next.fingerprint === "unavailable") setError(t("taskEvidence.missingTree"));
      else setAnchor(next);
    }).catch(reason => {
      if (active) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { active = false; };
  }, [path, t]);

  const prompt = anchor ? buildTaskReviewPrompt({
    goal: task?.goal || task?.title || "", criteria, path, headCommit: anchor.headCommit,
    summary, changedFiles: includePaths ? anchor.dirtyFiles.slice(0, 60) : [],
    schema: includeSchema ? task?.attachedEvidence?.modelMigrationMarkdown : null,
  }) : "";

  async function submit() {
    if (!anchor || !criteria.trim() || !selectedEngine || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const live = await computeWorkspaceDiffFingerprint(path);
      if (live.fingerprint === "unavailable") throw new Error(t("taskEvidence.missingTree"));
      if (live.headCommit !== anchor.headCommit || live.fingerprint !== anchor.fingerprint) {
        setAnchor(live);
        setError(t("taskEvidence.reviewChanged"));
        return;
      }
      await onReview(selectedEngine, prompt);
      onDismiss();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return <ModalSurface label={t("taskEvidence.crossReview")} onDismiss={() => { if (!inFlight.current) onDismiss(); }}>
      <form className="ds-surface agents-task-dialog agents-task-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <h2>{t("taskEvidence.crossReview")}</h2>
        <p className="agents-task-meta agents-task-worktree" title={path}>{t("taskEvidence.reviewWorktree", { name: worktreeName })}</p>
        <label className="agents-task-field">
          <span>{t("taskEvidence.reviewer")}</span>
          <select className="ds-select" value={selectedEngine} disabled={busy} onChange={e => setEngine(e.target.value as ReviewEngine)}>
            {engines.map(tool => <option key={tool} value={tool}>{tool === "codex" ? "Codex" : "Claude Code"}</option>)}
          </select>
        </label>
        <label className="agents-task-field">
          <span>{t("taskEvidence.reviewCriteria")}</span>
          <textarea rows={3} required data-modal-focus disabled={busy} value={criteria} onChange={e => setCriteria(e.target.value)} />
        </label>
        <div className="agents-task-field">
          <label className="agents-task-field">
            <span>{t("taskEvidence.summary")}</span>
            <textarea rows={2} maxLength={4_000} disabled={busy} value={summary} onChange={e => setSummary(e.target.value)} />
          </label>
          {sourceSummary && <Button size="small" className="agents-task-use-reply" variant="ghost" disabled={busy} onClick={() => setSummary(sourceSummary.slice(0, 4_000))}>{t("taskEvidence.useReply")}</Button>}
        </div>
        {Boolean(anchor?.dirtyFiles.length) && <label className="agents-task-check"><input type="checkbox" disabled={busy} checked={includePaths} onChange={e => setIncludePaths(e.target.checked)} />{t("taskEvidence.includePaths")}</label>}
        {task?.attachedEvidence?.modelMigrationMarkdown && <label className="agents-task-check"><input type="checkbox" disabled={busy} checked={includeSchema} onChange={e => setIncludeSchema(e.target.checked)} />{t("activeTask.modelEvidenceAttached")}</label>}
        {prompt && <details className="agents-task-disclosure"><summary>{t("taskEvidence.reviewPreview")}</summary><pre className="task-review-preview">{prompt}</pre></details>}
        {error && <p role="alert" className="agents-task-error">{error}</p>}
        <div className="agents-task-actions">
          <Button variant="ghost" disabled={busy} onClick={onDismiss}>{t("codeReview.cancel")}</Button>
          <Button variant="primary" type="submit" busy={busy} disabled={!criteria.trim() || !anchor || !selectedEngine}>{t("taskEvidence.sendReview")}</Button>
        </div>
      </form>
    </ModalSurface>;
}
