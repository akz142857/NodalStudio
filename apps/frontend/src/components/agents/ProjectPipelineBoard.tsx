import { useQuery } from "@tanstack/react-query";
import { getAgentPipelineHandoff } from "../../platform/agent-pipeline";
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
import { ProjectPipelineOverview, type PipelineMonitorProps } from "./ProjectPipelineOverview";
import { PipelineLanes } from "./PipelineLanes";
import type { usePipelineArchive } from "./pipeline-archive";
import { currentPipelineTasks } from "./pipeline-presence";
import { pipelineProgress, pipelineStages } from "./pipeline-progress";
import { pipelineLoadFailed, type useProjectPipeline } from "./use-project-pipeline";
import "./pipeline-monitor.css";

function ArchivedCheckout({ task, root }: { task: AgentTaskRecord; root: string }) {
  const { t } = useI18n();
  const result = useQuery({
    queryKey: ["agent-pipeline-handoff", root, task.repoKey, task.id],
    queryFn: () => getAgentPipelineHandoff(root, task.repoKey, task.id),
    networkMode: "always", retry: false, staleTime: 10000,
  });
  const checkout = result.isSuccess && result.data?.worktreePath === task.deviceWorktreePath ? result.data?.checkout : undefined;
  if (!checkout || checkout.issue || checkout.fingerprint === "unavailable") return <small>{t("agentPipeline.archive.tree")}</small>;
  return checkout.dirtyFiles.length ? <small>{t("agentPipeline.detail.dirty", { count: checkout.dirtyFiles.length })}</small> : null;
}

export interface PipelineView {
  workers: boolean;
  archived?: boolean;
  detail?: import("./PipelineDetail").DetailView;
  search?: string;
  metric?: "total" | "attention" | "active" | "paired";
  milestoneId?: string;
  expandedStages?: readonly string[];
  engine: string;
  status: string;
}

export function ProjectPipelineBoard({
  archive, teamChoices, pipeline, projectLevel, projectPath, repoKey, tasks, decisionsByTask, planningTasks, planningErrors, plansByTask, onOpenTask, onStartTask, onOpenConversation, onOpenChanges, view, onViewChange, pageRef,
}: Pick<PipelineMonitorProps, "onOpenConversation" | "onOpenChanges"> & {
  archive?: ReturnType<typeof usePipelineArchive>;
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
  const { t, formatNumber, formatDate } = useI18n();
  const heading = useId();
  const group = useId();
  const [creating, setCreating] = useState(false);
  const { search = "", metric = "total", milestoneId = "all", expandedStages = [] } = view;
  const milestones = pipeline.data?.milestones ?? [];
  const milestoneMetaByTaskId = new Map<string, {
    milestoneId: string;
    versionLabel: string;
    taskKey: string;
    state: string;
    deps: string[];
    blockingDeps: Array<{ taskKey: string; title: string; state: string }>;
    invalidatedReason: string | null;
  }>();
  for (const graph of milestones) {
    const msTaskByKey = new Map(graph.tasks.map(item => [item.taskKey, item]));
    for (const msTask of graph.tasks) {
      if (!msTask.taskId) continue;
      const incoming = graph.dependencies.filter(dep => dep.toTaskKey === msTask.taskKey);
      const deps = incoming.map(dep => dep.fromTaskKey);
      const blockingDeps = incoming
        .map(dep => {
          const upstream = msTaskByKey.get(dep.fromTaskKey);
          if (!upstream || upstream.state === "completed") return null;
          return {
            taskKey: upstream.taskKey,
            title: upstream.title,
            state: upstream.state,
          };
        })
        .filter((item): item is { taskKey: string; title: string; state: string } => item !== null);
      milestoneMetaByTaskId.set(msTask.taskId, {
        milestoneId: graph.milestone.id,
        versionLabel: graph.milestone.versionLabel,
        taskKey: msTask.taskKey,
        state: msTask.state,
        deps,
        blockingDeps,
        invalidatedReason: msTask.invalidatedReason,
      });
    }
  }

  const pipelineFailed = pipelineLoadFailed(pipeline);
  const submissions = currentPipelineTasks(pipeline.data);
  const allCards = tasks.filter(task => task.repoKey === repoKey && !task.isWorktreeSnapshot).map(task => {
    const execution = submissions.get(task.id);
    const submission = execution?.submission;
    const runs = execution?.runs ?? [];
    const decisions = decisionsByTask?.get(task.id);
    const planning = planningTasks?.includes(`${repoKey}:${task.id}`);
    const latestPlan = plansByTask?.get(task.id);
    const blockedPlan = latestPlan?.status === "blocked" && (latestPlan.id !== submission?.planId
      || latestPlan.version !== submission?.planVersion);
    const reworkCount = submission
      ? (pipeline.data?.events ?? []).filter(event => event.kind === "rework"
        && event.planId === submission.planId && event.planVersion === submission.planVersion).length
      : 0;
    const progress = pipelineProgress({
      submission, runs, planApproval: decisions?.some(decision => decision.kind === "plan_approval"),
      humanQuestion: decisions?.some(decision => decision.kind === "human_question"),
      done: task.stage === "done", planning,
      planningBlocked: blockedPlan || (!submission && Boolean(planningErrors?.[`${repoKey}:${task.id}`])),
      linkedPr: Boolean(task.externalRef?.linkedPrNumber),
      testConfigured: Boolean(pipeline.data?.testCommand),
      reworkCount,
    });
    const engines = [...new Set(runs.map(run => run.engine).filter(engine => engine !== "local_test"))];
    const stepsDone = runs.filter(run => run.state === "completed").length;
    const active = progress.status === "planning" || runs.some(run => run.state === "running" || run.state === "claimed");
    const lastChanged = Math.max(Date.parse(task.updatedAt) || 0, ...runs.map(run => run.updatedAtMs));
    const pair = task.options?.collaboration;
    const models = pair ? [pair.developer, pair.reviewer] : [];
    const activeRun =
      runs.find(run => run.state === "running" || run.state === "claimed") ??
      runs.find(run => run.state === "interrupted" && !run.recoveredAtMs) ??
      runs.find(run => run.state === "awaiting_approval" || run.state === "failed" || run.state === "blocked");
    const interruptedRun = runs.find(run => run.state === "interrupted" && !run.recoveredAtMs);
    const currentOwner = activeRun
      ? `${activeRun.engine === "local_test"
          ? t("agentPipeline.detail.test")
          : t(activeRun.writes ? "agentPipeline.pair.implement" : "agentPipeline.pair.review")} · ${
          activeRun.model ??
          (activeRun.engine === "local_test"
            ? t("agentPipeline.testConfiguration")
            : NATIVE_TOOL_LABELS[activeRun.engine])
        }`
      : pair
        ? `${t("agentPipeline.pair.implement")} · ${pair.developer.model ?? NATIVE_TOOL_LABELS[pair.developer.engine]}`
        : null;
    const milestoneMeta = milestoneMetaByTaskId.get(task.id);
    const keywords = [
      task.title,
      milestoneMeta?.versionLabel,
      milestoneMeta?.taskKey,
      ...(milestoneMeta?.deps ?? []),
      currentOwner,
      ...models.flatMap(item => [item.model, NATIVE_TOOL_LABELS[item.engine]]),
      ...runs.flatMap(run => [run.model, t(`agentPipeline.engine.${run.engine}`)]),
    ].filter(Boolean).join(" ").toLocaleLowerCase();
    const attention = progress.tone === "danger" || progress.tone === "warning";
    const entry = archive?.entries.get(task.id);
    return {
      task,
      entry,
      milestoneMeta,
      progress,
      models,
      keywords,
      attention,
      paired: !!pair,
      engines,
      stepsDone,
      stepCount: runs.length,
      active,
      lastChanged,
      currentOwner,
      hasInterruptedRun: Boolean(interruptedRun),
    };
  }).sort((a, b) => {
    const order = { active: 0, warning: 1, danger: 2, neutral: 3, success: 4 };
    return order[a.progress.tone] - order[b.progress.tone] || b.lastChanged - a.lastChanged;
  });
  const cards = allCards.filter(card => !card.entry?.reason);
  const archived = allCards.filter(card => card.entry?.reason).sort((a, b) => b.lastChanged - a.lastChanged);
  const searchTerm = search.trim().toLocaleLowerCase();
  const visibleCards = cards.filter(card => {
    if (metric !== "total" && !card[metric]) return false;
    if (milestoneId === "standalone" && card.milestoneMeta) return false;
    if (milestoneId !== "all" && milestoneId !== "standalone" && card.milestoneMeta?.milestoneId !== milestoneId) {
      return false;
    }
    return card.keywords.includes(searchTerm);
  });
  const lanes = pipelineStages.map(stage => {
    const inStage = visibleCards.filter(card => card.progress.stage === stage);
    const expanded = expandedStages.includes(stage);
    return { stage, count: inStage.length, expanded, shown: expanded ? inStage : inStage.slice(0, 4) };
  });
  const visibleStages = new Map(lanes.flatMap(lane => lane.shown.map(({ task }) => [task.id, lane.stage] as const)));

  return <section ref={pageRef} className="agents-pipeline-page" aria-labelledby={heading}>
    <div className="agents-pipeline-content">
      <header className="agents-pipeline-heading">
        <div>
          <h2 id={heading}>{t("agentPipeline.board.title")}</h2>
          <p>{view.archived ? t("agentPipeline.archive.intro") : view.workers ? t("agentPipeline.monitor.intro") : t("agentPipeline.board.intro")}</p>
        </div>
        <Button variant="primary" onClick={() => setCreating(true)}>
          <ActionIcon name="add" /> {t("agentsWorkspace.newTask")}
        </Button>
      </header>
      <div className="pipeline-view-switch" role="radiogroup" aria-labelledby={heading}>
        {[false, true].map(workers => <label key={String(workers)}>
          <input type="radio" name={group} checked={!view.archived && view.workers === workers}
            onChange={() => onViewChange({ ...view, workers, archived: false })} />
          <span><ActionIcon name={workers ? "viewer" : "grid"} />
            {workers ? t("agentPipeline.projectRuns") : t("agentPipeline.monitor.board")}
          </span>
        </label>)}
        {archive && <label>
          <input type="radio" name={group} checked={!!view.archived}
            onChange={() => onViewChange({ ...view, workers: false, archived: true })} />
          <span><ActionIcon name="archive" />{t("agentPipeline.archive.tab", { count: archived.length })}</span>
        </label>}
      </div>
      {(archive?.readError || archive?.saveError) && <p role="alert" className="agents-task-error">
        {t(archive.readError ? "agentPipeline.archive.readError" : "agentPipeline.archive.saveError")}
        {archive.readError && <Button size="small" onClick={() => void archive.retry()}>{t("agentPipeline.board.tryAgain")}</Button>}
      </p>}
      {creating && <NewPipelineTaskSheet teamChoices={teamChoices} repoKey={repoKey} autoRework={pipeline.data?.policy?.rollout === "auto"}
          ceiling={pipeline.data?.policy?.autonomy ?? projectLevel} canPlan={Boolean(onStartTask)}
        onDismiss={() => setCreating(false)}
        onCreate={(task, start) => {
          setCreating(false);
          if (view.archived) onViewChange({ ...view, archived: false });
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
        engine={view.engine} status={view.status} onFilter={(engine, status) => onViewChange({ ...view, engine, status })} />}
      {pipeline.data && view.archived && archive && <>
        {!archived.length && !archive.readError && <p className="agents-task-meta">{t("agentPipeline.archive.empty")}</p>}
        <ul className="pipeline-archive-list">
          {archived.map(({ task, entry, lastChanged, progress, stepsDone, stepCount }) => <li key={task.id}>
            <button type="button" className="agents-pipeline-card" onClick={() => onOpenTask(task)}>
              <strong>{task.title}</strong>
              <small>{t(entry?.reason === "replaced" ? "agentPipeline.archive.replaced" : entry?.reason === "cancelled" ? "agentPipeline.archive.cancelled" : "agentPipeline.archive.manual")}
                {" · "}{t(`agentPipeline.progress.${progress.status}`)}
                {stepCount > 0 && <> · {t("agentPipeline.board.steps", { done: stepsDone, total: stepCount })}</>}
                {lastChanged > 0 && <> · {formatDate(new Date(lastChanged), "local")}</>}
              </small>
            </button>
            {task.deviceWorktreePath && <div className="pipeline-archive-tree">
              <ArchivedCheckout task={task} root={projectPath} />
              {onOpenChanges && <Button size="small" variant="ghost" onClick={() => onOpenChanges(task.deviceWorktreePath!, "local")}>
                {t("execution.changes")}</Button>}
            </div>}
            <Button size="small" variant="ghost" disabled={archive.pending}
              onClick={() => archive.setArchived(task.id, false)}>
              <ActionIcon name="undo" />{t("agentPipeline.archive.restore")}
            </Button>
          </li>)}
        </ul>
      </>}
      {pipeline.data && !view.workers && !view.archived && <>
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
        {(cards.length > 4 || cards.some(card => card.paired) || milestones.length > 0 || search || metric !== "total" || milestoneId !== "all") &&
          <div className="pipeline-card-filter">
            <input type="search" className="agents-pipeline-search" value={search}
              aria-label={t("agentPipeline.board.search")} placeholder={t("agentPipeline.board.searchModels")}
              onChange={event => onViewChange({ ...view, search: event.currentTarget.value })} />
            {milestones.length > 0 && <label className="pipeline-milestone-filter">
              <span>{t("milestone.filterLabel")}</span>
              <select aria-label={t("milestone.filterLabel")} value={milestoneId}
                onChange={event => onViewChange({ ...view, milestoneId: event.currentTarget.value })}>
                <option value="all">{t("milestone.filterAll")}</option>
                <option value="standalone">{t("milestone.filterStandalone")}</option>
                {milestones.map(item => <option key={item.milestone.id} value={item.milestone.id}>
                  {item.milestone.versionLabel} · {item.milestone.title}
                </option>)}
              </select>
            </label>}
            {(metric !== "total" || search || milestoneId !== "all") && <Button size="small" variant="ghost"
              onClick={() => onViewChange({ ...view, search: "", metric: "total", milestoneId: "all" })}>{t("agentPipeline.monitor.clear")}</Button>}
          </div>}
        {(searchTerm || metric !== "total" || milestoneId !== "all") && visibleCards.length === 0 && <p className="agents-task-meta" role="status">
          {t("agentPipeline.board.noMatches")}
        </p>}
        <PipelineLanes repoKey={repoKey} stages={visibleStages}>
          {lanes.map(({ stage, count, expanded, shown }) => (
            <li key={stage} data-stage={stage}>
              <h3>{t(`agentPipeline.progress.stage.${stage}`)} <span>{formatNumber(count)}</span></h3>
              {count === 0 && <p className="agents-task-meta">{t("agentPipeline.board.emptyStage")}</p>}
              <ul className="agents-pipeline-cards">
                {shown.map(({ task, entry, milestoneMeta, progress, models, engines, stepsDone, stepCount, active, currentOwner, hasInterruptedRun }) => <li key={task.id}>
                  <button type="button" className="agents-pipeline-card" data-pipeline-task={task.id}
                    data-running={active || undefined} onClick={() => onOpenTask(task)}>
                    <strong>{task.title}</strong>
                    <span className="agents-pipeline-state" data-tone={progress.tone}>
                      {t(`agentPipeline.progress.${progress.status}`)}
                    </span>
                    {currentOwner && <small className="pipeline-card-owner">
                      {t("leadUx.board.owner", { owner: currentOwner })}
                    </small>}
                    {hasInterruptedRun && <span className="milestone-badge" data-status="blocked">
                      {t("leadUx.board.recoveryNeeded")}
                    </span>}
                    {milestoneMeta && <div className="pipeline-card-deps">
                      <span className="milestone-badge">{milestoneMeta.versionLabel} · {milestoneMeta.taskKey}</span>
                      {milestoneMeta.blockingDeps.length > 0 ? (
                        <span className="milestone-badge pipeline-card-blocker" data-status="blocked">
                          {t("leadUx.board.blockedBy", {
                            deps: milestoneMeta.blockingDeps
                              .map(dep => `${dep.taskKey} (${dep.title})`)
                              .join(", "),
                          })}
                        </span>
                      ) : milestoneMeta.deps.length > 0 && (
                        <span className="milestone-badge">
                          {t("milestone.dependsOn", { deps: milestoneMeta.deps.join(", ") })}
                        </span>
                      )}
                      {milestoneMeta.invalidatedReason && <span className="milestone-badge" data-status="blocked">
                        {milestoneMeta.invalidatedReason}
                      </span>}
                    </div>}
                    {models.length ? models.map(({ engine, model }, index) =>
                      <small key={index} className="pipeline-card-model" title={[NATIVE_TOOL_LABELS[engine], model].filter(Boolean).join(" · ")}>
                        <AgentEngineBrandIcon tool={engine} />
                        {t(index === 0 ? "agentPipeline.pair.implement" : "agentPipeline.pair.review")} · {model ?? NATIVE_TOOL_LABELS[engine]}
                      </small>) : engines.length > 0 && <small>{engines.map(engine => t(`agentPipeline.engine.${engine}`)).join(" · ")}</small>}
                    {stepCount > 0 && <small>{t("agentPipeline.board.steps", { done: stepsDone, total: stepCount })}</small>}
                  </button>
                  {archive && !!entry?.candidates?.length && <label className="pipeline-replacement">
                    {t("agentPipeline.archive.replace")}
                    <select disabled={archive.pending} value={entry.candidates.find(next => next.id === entry.replacement?.id && next.revision === entry.replacement.revision)?.id ?? ""}
                      onChange={event => archive.replace(task.id, event.target.value)}>
                      <option value="">{t("agentPipeline.archive.none")}</option>
                      {entry.candidates.map(next => <option key={next.id} value={next.id}>
                        {next.title} · {next.id.slice(-8)} · v{next.revision}
                      </option>)}
                    </select>
                  </label>}
                  {archive && entry && <button type="button" className="pipeline-archive-action"
                    title={t("agentPipeline.archive.action", { title: task.title })}
                    aria-label={t("agentPipeline.archive.action", { title: task.title })}
                    disabled={archive.pending} onClick={() => archive.setArchived(task.id, true)}>
                    <ActionIcon name="archive" />
                  </button>}
                </li>)}
              </ul>
              {count > 4 && <Button size="small" variant="ghost" aria-expanded={expanded}
                onClick={() => onViewChange({ ...view, expandedStages: expanded ? expandedStages.filter(item => item !== stage) : [...expandedStages, stage] })}>
                {expanded ? t("agentPipeline.board.showLess") : t("agentPipeline.board.showMore", { count: count - 4 })}
              </Button>}
            </li>
          ))}
        </PipelineLanes>
      </>}
    </div>
  </section>;
}
