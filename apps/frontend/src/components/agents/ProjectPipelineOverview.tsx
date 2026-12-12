import type { ReactNode } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
import { pipelineRunDisplayState, type PipelineRun } from "../../platform/agent-pipeline";
import type { LocalAgentSession } from "../../platform/local-agent-sessions";
import { ActionIcon } from "../ActionIcon";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { AgentEngineBrandIcon } from "./model-picker/AgentEngineBrandIcon";
import { PipelineConversationButton } from "./PipelineConversationButton";
import { PipelineTokenUsage } from "./PipelineTokenUsage";
import type { currentPipelineTasks } from "./pipeline-presence";

const filters: ReturnType<typeof pipelineRunDisplayState>[] = [
  "running", "checking", "cancelling", "claimed", "queued", "awaiting_approval", "blocked", "failed", "interrupted", "completed", "cancelled",
];

export interface PipelineMonitorProps {
  projectPath: string;
  repoKey: string;
  tasks: readonly AgentTaskRecord[];
  submissions: ReturnType<typeof currentPipelineTasks>;
  plansByTask?: ReadonlyMap<string, OrchestratorPlan>;
  allRuns: readonly PipelineRun[];
  engine: string;
  status: string;
  onFilter: (engine: string, status: string) => void;
  onOpenTask: (task: AgentTaskRecord) => void;
  onOpenChanges?: (path: string, view: "local" | "branch") => void;
  onOpenConversation?: (session: LocalAgentSession) => void;
  children: ReactNode;
}

const order = { running: 0, awaiting_approval: 1, interrupted: 2, blocked: 3, failed: 4, claimed: 5, queued: 6, completed: 7, cancelled: 8 };

export function ProjectPipelineOverview({
  projectPath, repoKey, tasks, submissions, plansByTask, allRuns, engine, status, onFilter,
  onOpenTask, onOpenChanges, onOpenConversation, children,
}: PipelineMonitorProps) {
  const { t, formatNumber } = useI18n();
  const byTask = new Map(tasks.map(task => [task.id, task]));
  const rows = [...submissions.values()].flatMap(({ submission, runs }) => {
    const task = byTask.get(submission.taskId);
    const plan = plansByTask?.get(submission.taskId);
    const steps = plan?.id === submission.planId && plan.version === submission.planVersion ? plan.steps : [];
    return runs.map(run => ({ run, task, path: submission.worktreePath, step: steps.find(item => item.id === run.stepId) }));
  });
  const engines = [...new Set(rows.map(({ run }) => run.engine))].sort();
  const filtered = Boolean(engine || status);
  const visible = rows.filter(({ run }) => (!engine || run.engine === engine) && (!status || pipelineRunDisplayState(run) === status))
    .sort((a, b) => order[a.run.state] - order[b.run.state] || b.run.updatedAtMs - a.run.updatedAtMs);
  const counts = {
    running: rows.filter(({ run }) => run.state === "running").length,
    queued: rows.filter(({ run }) => run.state === "queued" || run.state === "claimed").length,
    approval: rows.filter(({ run }) => run.state === "awaiting_approval").length,
  };
  return <div className="pipeline-monitor">
    <section className="pipeline-workers" aria-label={t("agentPipeline.monitor.workers")}>
      <dl className="pipeline-worker-counts">
        {(["running", "queued", "approval"] as const).map(key => <div key={key} data-count={key}>
          <dt><ActionIcon name={key === "running" ? "play" : key === "queued" ? "history" : "preflight"} />
            {t(`agentPipeline.monitor.${key}`)}</dt>
          <dd>{formatNumber(counts[key])}</dd>
        </div>)}
      </dl>
      <div className="pipeline-filters">
        <h3>{t("agentPipeline.monitor.workers")}</h3>
        {(rows.length > 0 || filtered) && <>
          <select aria-label={t("agentPipeline.filterEngine")} value={engine}
            onChange={event => onFilter(event.currentTarget.value, status)}>
            <option value="">{t("agentPipeline.allEngines")}</option>
            {engines.map(value => <option value={value} key={value}>{t(`agentPipeline.engine.${value}`)}</option>)}
            {engine && !engines.some(value => value === engine) && <option value={engine}>{t(`agentPipeline.engine.${engine as PipelineRun["engine"]}`)}</option>}
          </select>
          <select aria-label={t("agentPipeline.filterStatus")} value={status}
            onChange={event => onFilter(engine, event.currentTarget.value)}>
            <option value="">{t("agentPipeline.allStatuses")}</option>
            {filters.map(value => <option value={value} key={value}>{t(`agentPipeline.state.${value}`)}</option>)}
          </select>
          {filtered && <Button variant="ghost" size="small" onClick={() => onFilter("", "")}>
            {t("agentPipeline.monitor.clear")}
          </Button>}
        </>}
      </div>
      {!visible.length && <p className="pipeline-monitor-empty" role="status">
        {filtered ? t("agentPipeline.noProjectRuns") : t("agentPipeline.monitor.empty")}
      </p>}
      <ul className="pipeline-worker-list">
        {visible.map(({ run, task, path, step }) => {
          const state = pipelineRunDisplayState(run);
          const title = task?.title ?? step?.title ?? run.stepId;
          const detail = task && run.engine !== "local_test" ? step?.title ?? t(run.writes
            ? "agentsWorkspace.orchestrator.modeWrite" : "agentsWorkspace.orchestrator.modeReadOnly") : null;
          const engineName = t(`agentPipeline.engine.${run.engine}`);
          const subtitle = detail ? `${engineName} · ${detail}` : engineName;
          return <li key={run.id}>
            <div className="pipeline-worker-identity">
              <span className="pipeline-worker-icon" data-brand={run.engine}>
                {run.engine === "local_test" ? <ActionIcon name="terminal" /> : <AgentEngineBrandIcon tool={run.engine} />}
              </span>
              <div>
                {task ? <button type="button" className="pipeline-worker-task" onClick={() => onOpenTask(task)}
                  aria-label={t("agentPipeline.roster.openTask", { task: title })} title={title}><span>{title}</span><ActionIcon name="chevronRight" /></button>
                  : <strong>{title}</strong>}
                <small title={subtitle}>{subtitle}</small>
              </div>
            </div>
            <span className="pipeline-worker-state" data-state={state}>{t(`agentPipeline.state.${state}`)}</span>
            <div className="pipeline-worker-actions">
              {onOpenConversation && <PipelineConversationButton projectPath={projectPath} compact
                repoKey={repoKey} run={run} onOpen={onOpenConversation} />}
              {onOpenChanges && <Button size="small" variant="ghost" title={t("activeTask.openChanges")}
                aria-label={t("activeTask.openChanges")} onClick={() => onOpenChanges(path, run.state === "completed" ? "branch" : "local")}>
                <ActionIcon name="diff" />
              </Button>}
            </div>
          </li>;
        })}
      </ul>
      {visible.some(({ run }) => run.engine !== "local_test" && run.startedAtMs != null) &&
        <small className="pipeline-context-note"><ActionIcon name="info" />{t("agentPipeline.contextUnreported")}</small>}
    </section>
    <div className="pipeline-monitor-side">
      <PipelineTokenUsage runs={allRuns} />
      {children}
    </div>
  </div>;
}
