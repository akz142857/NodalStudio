import { useId, useState, type Ref } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { AutonomyLevel, OrchestratorPlan } from "../../platform/agent-cli-driver";
import { NATIVE_TOOL_LABELS } from "../../platform/agent-engine-registry";
import { AgentEngineBrandIcon } from "./model-picker/AgentEngineBrandIcon";
import { ActionIcon } from "../ActionIcon";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import type { PendingHumanDecision } from "./agent-orchestration";
import type { PipelineTeamChoices } from "./PipelineAssignments";
import { NewPipelineTaskSheet } from "./NewPipelineTaskSheet";
import { PipelineActivity } from "./PipelineActivity";
import { ProjectPipelineOverview, type PipelineMonitorProps } from "./ProjectPipelineOverview";
import { PipelineLanes } from "./PipelineLanes";
import { currentPipelineTasks } from "./pipeline-presence";
import { pipelineProgress, pipelineStages } from "./pipeline-progress";
import { pipelineLoadFailed, type useProjectPipeline } from "./use-project-pipeline";
import "./pipeline-monitor.css";

export interface PipelineView {
  workers: boolean;
  detail?: import("./PipelineDetail").DetailView;
  search?: string;
  metric?: "total" | "attention" | "active" | "paired";
  expandedStages?: readonly string[];
  engine: string;
  status: string;
}

export function ProjectPipelineBoard({
  teamChoices, pipeline, projectLevel, projectPath, repoKey, tasks, decisionsByTask, planningTasks, planningErrors, plansByTask, onOpenTask, onStartTask, onOpenConversation, onOpenChanges, view, onViewChange, pageRef,
}: Pick<PipelineMonitorProps, "onOpenConversation" | "onOpenChanges"> & {
  pipeline: ReturnType<typeof useProjectPipeline>;
  teamChoices?: PipelineTeamChoices;
  projectLevel?: AutonomyLevel;
  projectPath: string;
  repoKey: string;
  tasks: readonly AgentTaskRecord[];
  decisionsByTask?: ReadonlyMap<string, readonly PendingHumanDecision[]>;
  planningTasks?: readonly string[];
  planningErrors?: Readonly<Record<string, string>>;
  plansByTask?: ReadonlyMap<string, OrchestratorPlan>;
  onOpenTask: (task: AgentTaskRecord) => void;
  onStartTask?: (task: AgentTaskRecord) => void;
  pageRef?: Ref<HTMLElement>;
  view: PipelineView;
  onViewChange: (view: PipelineView) => void;
}) {
  const { t, formatNumber } = useI18n();
  const heading = useId();
  const group = useId();
  const [creating, setCreating] = useState(false);
  const { search = "", metric = "total", expandedStages = [] } = view;

  const pipelineFailed = pipelineLoadFailed(pipeline);
  const submissions = currentPipelineTasks(pipeline.data);
  const plans = pipeline.data?.plans ?? [];
  const cards = tasks.filter(task => task.repoKey === repoKey && !task.isWorktreeSnapshot).map(task => {
    const execution = submissions.get(task.id);
    const submission = execution?.submission;
    const runs = execution?.runs ?? [];
    const decisions = decisionsByTask?.get(task.id);
    const planning = planningTasks?.includes(`${repoKey}:${task.id}`);
    const latestPlan = plansByTask?.get(task.id);
    const blockedPlan = latestPlan?.status === "blocked" && (latestPlan.id !== submission?.planId
      || latestPlan.version !== submission?.planVersion);
    const progress = pipelineProgress({
      submission, runs, planApproval: decisions?.some(decision => decision.kind === "plan_approval"),
      humanQuestion: decisions?.some(decision => decision.kind === "human_question"),
      done: task.stage === "done", planning,
      planningBlocked: blockedPlan || (!submission && Boolean(planningErrors?.[`${repoKey}:${task.id}`])),
      linkedPr: Boolean(task.externalRef?.linkedPrNumber),
    });
    const engines = [...new Set(runs.map(run => run.engine).filter(engine => engine !== "local_test"))];
    const stepsDone = runs.filter(run => run.state === "completed").length;
    const active = progress.status === "planning" || runs.some(run => run.state === "running" || run.state === "claimed");
    const lastChanged = Math.max(Date.parse(task.updatedAt) || 0, ...runs.map(run => run.updatedAtMs));
    const pair = task.options?.collaboration;
    const models = pair ? [pair.developer, pair.reviewer] : [];
    const keywords = [task.title, ...models.flatMap(item => [item.model, NATIVE_TOOL_LABELS[item.engine]]),
      ...runs.flatMap(run => [run.model, t(`agentPipeline.engine.${run.engine}`)])].join(" ").toLocaleLowerCase();
    const attention = progress.tone === "danger" || progress.tone === "warning";
    return { task, progress, models, keywords, attention, paired: !!pair, engines, stepsDone, stepCount: runs.length, active, lastChanged };
  }).sort((a, b) => {
    const order = { active: 0, warning: 1, danger: 2, neutral: 3, success: 4 };
    return order[a.progress.tone] - order[b.progress.tone] || b.lastChanged - a.lastChanged;
  });
  const tasksById = new Map(tasks.map(task => [task.id, task]));
  const tasksByPlan = new Map(plans.map(plan => [`${plan.planId}:${plan.planVersion}`, tasksById.get(plan.taskId)]));
  const searchTerm = search.trim().toLocaleLowerCase();
  const visibleCards = cards.filter(card => (metric === "total" || card[metric]) && card.keywords.includes(searchTerm));
  const lanes = pipelineStages.map(stage => {
    const inStage = visibleCards.filter(card => card.progress.stage === stage);
    const expanded = expandedStages.includes(stage);
    return { stage, count: inStage.length, expanded, shown: expanded ? inStage : inStage.slice(0, 4) };
  });
  const visibleStages = new Map(lanes.flatMap(lane => lane.shown.map(({ task }) => [task.id, lane.stage] as const)));

  const activity = pipeline.data && <PipelineActivity events={pipeline.data.events} runs={pipeline.data.runs}
    live openTask={onOpenTask} taskByEvent={event => tasksByPlan.get(`${event.planId}:${event.planVersion}`)} />;

  return <section ref={pageRef} className="agents-pipeline-page" aria-labelledby={heading}>
    <div className="agents-pipeline-content">
      <header className="agents-pipeline-heading">
        <div>
          <h2 id={heading}>{t("agentPipeline.board.title")}</h2>
          <p>{view.workers ? t("agentPipeline.monitor.intro") : t("agentPipeline.board.intro")}</p>
        </div>
        <Button variant="primary" onClick={() => setCreating(true)}>
          <ActionIcon name="add" /> {t("agentsWorkspace.newTask")}
        </Button>
      </header>
      <div className="pipeline-view-switch" role="radiogroup" aria-labelledby={heading}>
        {[false, true].map(workers => <label key={String(workers)}>
          <input type="radio" name={group} checked={view.workers === workers}
            onChange={() => onViewChange({ ...view, workers })} />
          <span><ActionIcon name={workers ? "viewer" : "grid"} />
            {workers ? t("agentPipeline.projectRuns") : t("agentPipeline.monitor.board")}
          </span>
        </label>)}
      </div>
      {creating && <NewPipelineTaskSheet teamChoices={teamChoices} repoKey={repoKey} autoRework={pipeline.data?.policy?.rollout === "auto"}
          ceiling={pipeline.data?.policy?.autonomy ?? projectLevel} canPlan={Boolean(onStartTask)}
        onDismiss={() => setCreating(false)}
        onCreate={(task, start) => {
          setCreating(false);
          onOpenTask(task);
          if (start) onStartTask?.(task);
        }} />}
      {pipelineFailed && <p role="alert" className="agents-task-error">
        {t("agentPipeline.loadFailed")} <Button size="small" onClick={() => void pipeline.refetch()}>
          {t("agentPipeline.board.tryAgain")}
        </Button>
      </p>}
      {!pipelineFailed && pipeline.isPending && <p role="status" className="agents-task-meta">{t("agentPipeline.progress.loading")}</p>}
      {pipeline.data && view.workers && <ProjectPipelineOverview projectPath={projectPath} repoKey={repoKey}
        submissions={submissions} plansByTask={plansByTask} allRuns={pipeline.data.runs} tasks={tasks} onOpenTask={onOpenTask}
        onOpenConversation={onOpenConversation} onOpenChanges={onOpenChanges}
        engine={view.engine} status={view.status} onFilter={(engine, status) => onViewChange({ ...view, engine, status })}>
        {activity}
      </ProjectPipelineOverview>}
      {pipeline.data && !view.workers && <>
        <div className="agents-pipeline-metrics" role="group" aria-labelledby={heading}>
          {([
            ["total", cards.length],
            ["attention", cards.filter(card => card.attention).length],
            ["active", cards.filter(card => card.active).length],
            ["paired", cards.filter(card => card.paired).length],
          ] as const).map(([key, count]) => <button type="button" key={key} data-metric={key} data-empty={!count || undefined} aria-pressed={metric === key}
            onClick={() => onViewChange({ ...view, metric: metric === key ? "total" : key })}>
            <span>{t(`agentPipeline.board.metric.${key}`)}</span>
            <strong>{formatNumber(count)}</strong>
          </button>)}
        </div>
        {(cards.length > 4 || cards.some(card => card.paired) || search || metric !== "total") &&
          <div className="pipeline-card-filter">
            <input type="search" className="agents-pipeline-search" value={search}
              aria-label={t("agentPipeline.board.search")} placeholder={t("agentPipeline.board.searchModels")}
              onChange={event => onViewChange({ ...view, search: event.currentTarget.value })} />
            {(metric !== "total" || search) && <Button size="small" variant="ghost"
              onClick={() => onViewChange({ ...view, search: "", metric: "total" })}>{t("agentPipeline.monitor.clear")}</Button>}
          </div>}
        {(searchTerm || metric !== "total") && visibleCards.length === 0 && <p className="agents-task-meta" role="status">
          {t("agentPipeline.board.noMatches")}
        </p>}
        <PipelineLanes repoKey={repoKey} stages={visibleStages}>
          {lanes.map(({ stage, count, expanded, shown }) => (
            <li key={stage} data-stage={stage}>
              <h3>{t(`agentPipeline.progress.stage.${stage}`)} <span>{formatNumber(count)}</span></h3>
              {count === 0 && <p className="agents-task-meta">{t("agentPipeline.board.emptyStage")}</p>}
              <ul className="agents-pipeline-cards">
                {shown.map(({ task, progress, models, engines, stepsDone, stepCount, active }) => <li key={task.id}>
                  <button type="button" className="agents-pipeline-card" data-pipeline-task={task.id}
                    data-running={active || undefined} onClick={() => onOpenTask(task)}>
                    <strong>{task.title}</strong>
                    <span className="agents-pipeline-state" data-tone={progress.tone}>
                      {t(`agentPipeline.progress.${progress.status}`)}
                    </span>
                    {models.length ? models.map(({ engine, model }, index) =>
                      <small key={index} className="pipeline-card-model" title={[NATIVE_TOOL_LABELS[engine], model].filter(Boolean).join(" · ")}>
                        <AgentEngineBrandIcon tool={engine} />
                        {t(index === 0 ? "agentPipeline.pair.implement" : "agentPipeline.pair.review")} · {model ?? NATIVE_TOOL_LABELS[engine]}
                      </small>) : engines.length > 0 && <small>{engines.map(engine => t(`agentPipeline.engine.${engine}`)).join(" · ")}</small>}
                    {stepCount > 0 && <small>{t("agentPipeline.board.steps", { done: stepsDone, total: stepCount })}</small>}
                  </button>
                </li>)}
              </ul>
              {count > 4 && <Button size="small" variant="ghost" aria-expanded={expanded}
                onClick={() => onViewChange({ ...view, expandedStages: expanded ? expandedStages.filter(item => item !== stage) : [...expandedStages, stage] })}>
                {expanded ? t("agentPipeline.board.showLess") : t("agentPipeline.board.showMore", { count: count - 4 })}
              </Button>}
            </li>
          ))}
        </PipelineLanes>
        {activity}
      </>}
    </div>
  </section>;
}
