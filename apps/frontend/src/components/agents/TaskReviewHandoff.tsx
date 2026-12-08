import { useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { computeWorkspaceDiffFingerprint, type WorkspaceFingerprint } from "../../platform/agent-cli-driver";
import { generateAgentRecordId, saveAgentTask } from "../code-view/agents/agent-storage";
import type { AgentNativeTool, AgentTaskRecord } from "../code-view/agents/agent-types";
import { useActiveTask } from "../github/ActiveTaskContext";
import { buildTaskReviewPrompt } from "./task-evidence";

type ReviewEngine = Extract<AgentNativeTool, "codex" | "claude_code">;

interface Props {
  repoKey: string;
  task?: AgentTaskRecord;
  title: string;
  path: string;
  sourceSummary: string;
  engines: ReviewEngine[];
  onReview: (task: AgentTaskRecord, engine: ReviewEngine, prompt: string) => Promise<void>;
}

export function TaskReviewHandoff({ repoKey, task, title, path, sourceSummary, engines, onReview }: Props) {
  const { t } = useI18n();
  const { selectTask } = useActiveTask();
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<WorkspaceFingerprint>();
  const [engine, setEngine] = useState<ReviewEngine>();
  const [criteria, setCriteria] = useState(task?.acceptanceCriteria ?? "");
  const [summary, setSummary] = useState("");
  const [includePaths, setIncludePaths] = useState(false);
  const [includeSchema, setIncludeSchema] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [created, setCreated] = useState<AgentTaskRecord | null>(null);
  if (!engines.length) return null;
  const selectedEngine = engine && engines.includes(engine) ? engine : engines[0];
  const prompt = anchor ? buildTaskReviewPrompt({
    goal: task?.goal || title, criteria, path, headCommit: anchor.headCommit, diffFingerprint: anchor.fingerprint,
    summary, changedFiles: includePaths ? anchor.dirtyFiles.slice(0, 60) : [],
    schema: includeSchema ? task?.attachedEvidence?.modelMigrationMarkdown : null,
  }) : "";

  async function submit() {
    if (!anchor || !criteria.trim() || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const live = await computeWorkspaceDiffFingerprint(path);
      if (live.fingerprint === "unavailable") throw new Error(t("taskEvidence.missingTree"));
      if (live.headCommit !== anchor.headCommit || live.fingerprint !== anchor.fingerprint) {
        setAnchor(live);
        setError(t("taskEvidence.stale"));
        return;
      }
      let target = task ?? created;
      if (!target) {
        const now = new Date().toISOString();
        target = { id: generateAgentRecordId("task"), repoKey, title, goal: title, acceptanceCriteria: criteria.trim(),
          stage: "review", revision: 1, deviceWorktreePath: path, baseCommit: live.headCommit,
          targetCommit: live.headCommit, diffFingerprint: live.fingerprint, isWorktreeSnapshot: Boolean(live.dirtyFiles.length),
          contextPaths: [], createdAt: now, updatedAt: now };
        await saveAgentTask(target);
        setCreated(target);
      }
      selectTask(target);
      await onReview(target, selectedEngine, prompt);
      setOpen(false);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function toggle() {
    if (open) { setOpen(false); return; }
    setError(""); setOpen(true); setBusy(true); setAnchor(undefined); setSummary(""); setIncludeSchema(false); setIncludePaths(false);
    try {
      const next = await computeWorkspaceDiffFingerprint(path);
      if (next.fingerprint === "unavailable") throw new Error(t("taskEvidence.missingTree"));
      setAnchor(next);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  return <section className="agents-mission-group">
    <Button size="small" disabled={busy} onClick={() => void toggle()}>{t(open ? "codeReview.cancel" : "taskEvidence.crossReview")}</Button>
    {open && <form className="code-agents-task-editor" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label>{t("taskEvidence.reviewer")}<select value={selectedEngine} onChange={(e) => setEngine(e.target.value as ReviewEngine)}>
        {engines.map((tool) => <option key={tool} value={tool}>{tool === "codex" ? "Codex" : "Claude Code"}</option>)}
      </select></label>
      <label>{t("taskEvidence.criteria")}<textarea required readOnly={Boolean(task?.acceptanceCriteria)} value={criteria} onChange={(e) => setCriteria(e.target.value)} /></label>
      {sourceSummary && <Button size="small" onClick={() => setSummary(sourceSummary.slice(0, 4_000))}>{t("taskEvidence.useReply")}</Button>}
      <label>{t("taskEvidence.summary")}<textarea maxLength={4_000} value={summary} onChange={(e) => setSummary(e.target.value)} /></label>
      {Boolean(anchor?.dirtyFiles.length) && <label><input type="checkbox" checked={includePaths} onChange={(e) => setIncludePaths(e.target.checked)} />{t("taskEvidence.includePaths")}</label>}
      {task?.attachedEvidence?.modelMigrationMarkdown && <label><input type="checkbox" checked={includeSchema} onChange={(e) => setIncludeSchema(e.target.checked)} />{t("activeTask.modelEvidenceAttached")}</label>}
      <pre className="task-review-preview">{prompt}</pre>
      <Button size="small" type="submit" disabled={busy || !criteria.trim() || !anchor}>{t(task || created ? "taskEvidence.sendReview" : "taskEvidence.createReview")}</Button>
    </form>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
