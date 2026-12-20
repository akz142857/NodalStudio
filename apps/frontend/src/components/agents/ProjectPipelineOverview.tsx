import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
import { pipelineRunDisplayState, type PipelineRun } from "../../platform/agent-pipeline";
import type { LocalAgentSession } from "../../platform/local-agent-sessions";
import { ActionIcon } from "../ActionIcon";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import type { DocTaskReturnTarget } from "../docs/handoff";
import { AgentEngineBrandIcon } from "./model-picker/AgentEngineBrandIcon";
import { PipelineConversationButton } from "./PipelineConversationButton";
import { PipelineTokenUsage } from "./PipelineTokenUsage";
import type { currentPipelineTasks } from "./pipeline-presence";

const filters: ReturnType<typeof pipelineRunDisplayState>[] = [
  "running", "checking", "cancelling", "claimed", "queued", "awaiting_approval", "blocked", "failed", "interrupted", "recovered", "completed", "cancelled",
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
  onOpenChanges?: (
    path: string,
    view: "local" | "branch" | "auto",
    originTask?: DocTaskReturnTarget,
  ) => void;
  onOpenConversation?: (session: LocalAgentSession) => void;
}

const order = { awaiting_approval: 0, interrupted: 1, failed: 2, blocked: 3, running: 4, claimed: 5, queued: 6, completed: 7, cancelled: 8 };

export function ProjectPipelineOverview({
  projectPath, repoKey, tasks, submissions, plansByTask, allRuns, engine, status, onFilter,
  onOpenTask, onOpenChanges, onOpenConversation,
}: PipelineMonitorProps) {
  const { t, formatNumber } = useI18n();
  const byTask = new Map(tasks.map(task => [task.id, task]));
  const rows = [...submissions.values()].flatMap(({ submission, runs }) => {
    const task = byTask.get(submission.taskId);
    const plan = plansByTask?.get(submission.taskId);
    const steps = plan?.id === submission.planId && plan.version === submission.planVersion ? plan.steps : [];
    const byId = new Map(steps.map(step => [step.id, step]));
    return runs.map(run => ({ run, task, path: submission.worktreePath, step: byId.get(run.stepId) }));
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
          const title = run.stepId === "nodal-dependencies" ? t("agentPipeline.l4.dependencies")
            : run.stepId === "nodal-replan" ? t("agentPipeline.l4.correctionPlan")
            : !task ? step?.title ?? run.stepId
            : run.engine === "local_test" ? t("agentPipeline.detail.test")
            : step?.title || t(run.writes ? "agentPipeline.detail.implement" : "agentPipeline.detail.review");
          const model = run.startedAtMs == null && step?.assigneeTool === run.engine ? step.assigneeModel : run.model;
          const engineName = [t(`agentPipeline.engine.${run.engine}`), model].filter(Boolean).join(" · ");
          return <li key={run.id}>
            <div className="pipeline-worker-identity">
              <span className="pipeline-worker-icon" data-brand={run.engine}>
                {run.engine === "local_test" ? <ActionIcon name="terminal" /> : <AgentEngineBrandIcon tool={run.engine} />}
              </span>
              <div>
                <strong title={title}>{title}</strong>
                {task ? <button type="button" className="pipeline-worker-task" onClick={() => onOpenTask(task)}
                  aria-label={t("agentPipeline.roster.openTask", { task: task.title })} title={task.title}>
                  <span>{engineName} · {task.title}</span><ActionIcon name="chevronRight" /></button>
                  : <small>{engineName}</small>}
              </div>
            </div>
            <span className="pipeline-worker-state" data-state={state}>{t(`agentPipeline.state.${state}`)}</span>
            <div className="pipeline-worker-actions">
              {onOpenConversation && <PipelineConversationButton projectPath={projectPath} compact
                repoKey={repoKey} run={run} onOpen={onOpenConversation} />}
              {onOpenChanges && <Button size="small" variant="ghost" title={t("activeTask.openChanges")}
                aria-label={t("activeTask.openChanges")} onClick={() => onOpenChanges(
                  path,
                  "auto",
                  task
                    ? { repo: task.repoKey, taskId: task.id, revision: task.revision, title: task.title }
                    : undefined,
                )}>
                <ActionIcon name="diff" />
              </Button>}
            </div>
          </li>;
        })}
      </ul>
      {visible.some(({ run }) => run.engine !== "local_test" && run.startedAtMs != null) &&
        <small className="pipeline-context-note"><ActionIcon name="info" />{t("agentPipeline.contextUnreported")}</small>}
    </section>
    <PipelineTokenUsage runs={allRuns} />
  </div>;
}
