import { PipelineAssignmentSummary } from "./PipelineAssignments";
import { TaskAcceptance } from "./TaskAcceptance";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { unsupportedCodexChatGPTModel } from "../../platform/agent-models";
import { readPipelineResult, pipelineRunDisplayState, type PipelineEvent, type PipelineHandoff, type PipelineRun } from "../../platform/agent-pipeline";
import { ActionIcon } from "../ActionIcon";
import type { AgentTaskRecord, PipelineCollaboration } from "../code-view/agents/agent-types";
import { reviewChangesRequested, reviewFinding } from "./pipeline-progress";
import { PipelineActivity } from "./PipelineActivity";

const tabs = ["steps", "verification", "activity"] as const;
type Tab = typeof tabs[number];
export interface DetailView {
  scope: string;
  tab: Tab;
  expanded: Record<string, boolean>;
  focusRun?: string;
}

export function PipelineRequirements({ projectPath, task, path, evidence, runs, onRevise, onOpenCodeDiff }: {
  projectPath: string;
  task: AgentTaskRecord;
  onRevise?: () => void;
  runs: readonly PipelineRun[];
  path?: string | null;
  evidence: PipelineHandoff | null;
  onOpenCodeDiff?: (path: string, view: "local" | "branch") => void;
}) {
  const { t } = useI18n();
  return <aside className="pipeline-requirements">
    <h3><ActionIcon name="report" />{t("agentPipeline.detail.requirements")}</h3>
    <div className="pipeline-detail-box">
      <TaskAcceptance projectPath={projectPath} task={task} evidence={evidence} runs={runs} showGoal={task.goal.trim() !== task.title.trim()} />
      {onRevise && <Button size="small" variant="ghost" onClick={onRevise}>{t("taskEvidence.editRequirements")}</Button>}
      <div className="pipeline-worktree">
        <h4>{t("agentPipeline.detail.worktree")}</h4>
        {evidence?.branch && <strong>{evidence.branch}</strong>}
        <code>{path || t(task.stage === "plan" ? "agentPipeline.board.worktreePending" : "taskEvidence.missingTree")}</code>
        {evidence?.checkout.headCommit && <code>HEAD · {evidence.checkout.headCommit}</code>}
        {path && onOpenCodeDiff && <div className="agents-task-actions">
          <Button size="small" variant="ghost" onClick={() => onOpenCodeDiff(path, "local")}>{t("codeReview.worktrees.local")}</Button>
          <Button size="small" variant="ghost" onClick={() => onOpenCodeDiff(path, "branch")}>{t("codeReview.worktrees.committed")}</Button>
        </div>}
      </div>
    </div>
  </aside>;
}

export function PipelineDetail({ scope, pair, runs, allRuns, history, evidence, verification, renderRun, titleOf,
  savedView, onViewChange }: {
  scope: string;
  pair?: PipelineCollaboration;
  runs: PipelineRun[];
  allRuns: PipelineRun[];
  history: PipelineEvent[];
  evidence: PipelineHandoff | null;
  verification?: ReactNode;
  renderRun: (run: PipelineRun) => ReactNode;
  titleOf: (run: PipelineRun) => string;
  savedView?: DetailView;
  onViewChange?: (view: DetailView) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [localView, setLocalView] = useState<DetailView>();
  const saved = savedView ?? localView;
  const view: DetailView = saved?.scope === scope ? saved : { scope, tab: "steps", expanded: {} };
  const update = onViewChange ?? setLocalView;
  const { tab, expanded } = view;
  const panel = useRef<HTMLDivElement>(null);
  const currentIds = new Set(runs.map(run => run.id));
  const attempts = allRuns.filter(run => !currentIds.has(run.id));
  const proof = new Map(evidence?.steps.map(step => [step.stepId, step]));
  const stale = evidence?.phase === "stale";
  const verified = evidence?.phase === "verified" || evidence?.phase === "ready_for_pr";

  // A sidebar jump can mount this page, or switch an already open page back
  // to Steps. Consume it once so polling and normal back navigation keep focus.
  useLayoutEffect(() => {
    if (saved?.scope !== scope || !saved.focusRun) return;
    const target = document.getElementById(id + "-step-" + saved.focusRun);
    if (target && panel.current?.contains(target)) {
      target.focus();
      target.scrollIntoView?.({ block: "nearest" });
    }
    update({ ...saved, focusRun: undefined });
  }, [id, update, saved, scope]);

  function jump(run: PipelineRun) {
    if (!currentIds.has(run.id)) setHistoryOpen(true);
    update({ ...view, tab: "steps", focusRun: run.id, expanded: { ...expanded, [run.id]: true } });
  }

  function row(run: PipelineRun, previous = false) {
    const state = pipelineRunDisplayState(run);
    const step = previous ? undefined : proof.get(run.stepId);
    const passed = verified && step?.state === "completed" && state === "completed" && (run.engine === "local_test" ? step?.exitCode === 0 : step?.verdict === "APPROVE");
    const rejected = reviewChangesRequested(run, step?.verdict);
    const failed = state === "failed" || state === "blocked";
    const result = readPipelineResult(run);
    const check = result?.verification?.classification;
    const model = run.model ?? (run.engine === "codex" && typeof result?.error === "string"
      ? unsupportedCodexChatGPTModel(result.error) : undefined);
    const attention = (check != null && check !== "passed" && check !== "reviewed") || (state === "cancelled" && run.cancelRequested) || state === "awaiting_approval" || state === "interrupted";
    const open = expanded[run.id] ?? (!previous && (failed || attention));
    const tone = previous || (stale && state === "completed") ? "neutral" : rejected ? "warning" : failed ? "danger" : attention ? "warning"
      : state === "completed" ? "success" : state === "checking" || state === "running" ? "active" : "neutral";
    const symbol = run.engine === "local_test" ? "terminal" : run.writes ? "codeDocument" : "preflight";
    const label = rejected ? t("agentPipeline.progress.rework") : check && attention ? t(`agentPipeline.l4.${check}`) : state === "failed" ? t("agentPipeline.detail.failed")
      : passed ? t("taskEvidence.pass") : t(`agentPipeline.state.${state}`);
    const engine = run.engine === "local_test" ? t("agentPipeline.testConfiguration")
      : t(`agentPipeline.engine.${run.engine}`);
    const role = run.engine !== "local_test" && !run.writes ? " · " + t("agentsWorkspace.orchestrator.modeReadOnly") : "";
    const contentId = id + "-content-" + run.id;
    return <div className="pipeline-step" key={run.id}>
      <button type="button" className="pipeline-step-toggle" id={id + "-step-" + run.id} aria-controls={contentId} aria-expanded={open}
        onClick={() => update({ ...view, expanded: { ...expanded, [run.id]: !open } })}>
        <span className="pipeline-step-icon" data-symbol={symbol}><ActionIcon name={symbol} /></span>
        <span className="pipeline-step-label"><strong>{titleOf(run)}</strong>
          <small>{engine}{model && " · " + model}{role}
            {previous ? " · " + t("agentPipeline.detail.attempt", { count: run.attempt })
              : run.attempt > 1 && " · " + t("agentPipeline.detail.retries", { count: run.attempt - 1 })}
          </small>
        </span>
        <span className="pipeline-result" data-tone={tone}>
          <ActionIcon name={state === "cancelled" || state === "cancelling" ? "stop" : rejected ? "warning" : tone === "success" ? "check" : failed ? "error" : tone === "active" ? "play" : "history"} />
          {label}
        </span>
        <ActionIcon name={open ? "chevronDown" : "chevronRight"} />
      </button>
      <div id={contentId} hidden={!open}>{open && renderRun(run)}</div>
    </div>;
  }

  const pending = runs.find(run => run.state === "awaiting_approval" || (run.state === "interrupted" && !run.recoveredAtMs))
    ?? runs.find(run => run.state === "failed" || run.state === "blocked" || (run.state === "cancelled" && run.cancelRequested));
  return <section className="pipeline-sections">
    {pair && <PipelineAssignmentSummary pair={pair} runs={stale || !evidence ? [] : runs} jump={jump} />}
    <div className="pipeline-tabbar">
      <div role="tablist" aria-label={t("agentPipeline.title")}>
        {tabs.map((item, index) => <button type="button" key={item} role="tab" id={id + item}
          aria-controls={id + "-panel"} aria-selected={tab === item} tabIndex={tab === item ? 0 : -1}
          onClick={() => update({ ...view, tab: item })}
          onKeyDown={event => {
            if (event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            const next = event.key === "ArrowRight" ? index + 1 : event.key === "ArrowLeft" ? index - 1
              : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : null;
            if (next === null) return;
            event.preventDefault();
            const target = tabs[(next + tabs.length) % tabs.length];
            update({ ...view, tab: target });
            document.getElementById(id + target)?.focus();
          }}>{t(`agentPipeline.detail.${item}`)}</button>)}
      </div>
      {tab !== "steps" && pending && <Button size="small" onClick={() => jump(pending)}>{t("agentPipeline.detail.openStep")}</Button>}
      {tab === "steps" && runs.length > 0 && <small>{t("agentPipeline.board.steps", {
        done: runs.filter(run => run.state === "completed").length, total: runs.length,
      })}</small>}
    </div>
    <div role="tabpanel" id={id + "-panel"} aria-labelledby={id + tab} ref={panel}
      tabIndex={tab === "steps" && runs.length ? undefined : 0} className="pipeline-detail-box">
      {tab === "steps" && <>
        {runs.length ? runs.map(run => row(run)) : <p>{t("agentPipeline.detail.noSteps")}</p>}
        {attempts.length > 0 && <details open={historyOpen} onToggle={event => setHistoryOpen(event.currentTarget.open)}>
          <summary>{t("agentPipeline.board.previousAttempts", { count: attempts.length })}</summary>
          {attempts.map(run => row(run, true))}
        </details>}
      </>}
      {tab === "verification" && <>
        {stale && <p role="status">{t("agentPipeline.staleReport")}</p>}
        {!evidence && <p>{t("agentPipeline.detail.noVerification")}</p>}
        {runs.map(run => {
          const step = proof.get(run.stepId);
          const rejected = reviewChangesRequested(run, step?.verdict);
          return step && <div key={run.id} className="pipeline-proof">
            <strong>{titleOf(run)}</strong>
            <span>{rejected ? t("agentPipeline.progress.rework") : t(`agentPipeline.state.${step.state}`)}
              {step.exitCode != null && " · " + t("agentPipeline.testExitCode", { code: step.exitCode })}
              {!rejected && step.verdict && " · " + step.verdict}</span>
            {rejected ? <p className="pipeline-review-finding">{reviewFinding(step.detail) ?? t("agentPipeline.review.fallback")}</p>
              : step.detail && !step.artifactId && <pre>{step.detail}</pre>}
            {step.artifactId && <Button variant="ghost" size="small" onClick={() => jump(run)}>{t("agentPipeline.detail.openStep")}</Button>}
          </div>;
        })}
        {evidence && <details>
          <summary>{t("agentPipeline.detail.version")}</summary>
          <div className="pipeline-worktree">
            {evidence.taskRevision != null && <strong>{t("taskEvidence.revision", { revision: evidence.taskRevision })}</strong>}
            {evidence.taskGoal && <p>{evidence.taskGoal}</p>}
            <code>{evidence.checkout.headCommit} · {evidence.checkout.fingerprint}</code>
            {evidence.criteria.length > 0 && <ul>{evidence.criteria.map((text, index) => <li key={index}>{text}</li>)}</ul>}
          </div>
        </details>}
        {verification}
      </>}
      {tab === "activity" && <PipelineActivity events={history} runs={allRuns} onLocate={jump} />}
    </div>
  </section>;
}
