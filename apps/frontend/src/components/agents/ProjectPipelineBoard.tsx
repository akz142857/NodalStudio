import { useId, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
import { ActionIcon } from "../ActionIcon";
import { generateAgentRecordId, saveAgentTask } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import type { PendingHumanDecision } from "./agent-orchestration";
import { PipelineActivity } from "./PipelineActivity";
import { currentPipelineRuns, pipelineProgress, pipelineStages } from "./pipeline-progress";
import { useProjectPipeline } from "./use-project-pipeline";

function readTaskField(form: FormData, name: string) {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

export function ProjectPipelineBoard({
  projectPath, repoKey, tasks, decisionsByTask, planningTasks, planningErrors, plansByTask, onOpenTask, onStartTask, children,
}: {
  projectPath: string;
  repoKey: string;
  tasks: readonly AgentTaskRecord[];
  decisionsByTask?: ReadonlyMap<string, readonly PendingHumanDecision[]>;
  planningTasks?: readonly string[];
  planningErrors?: Readonly<Record<string, string>>;
  plansByTask?: ReadonlyMap<string, OrchestratorPlan>;
  onOpenTask: (task: AgentTaskRecord) => void;
  onStartTask?: (task: AgentTaskRecord) => void;
  children?: ReactNode;
}) {
  const { t, formatNumber } = useI18n();
  const heading = useId();
  const pipeline = useProjectPipeline(projectPath, repoKey);
  const [creating, setCreating] = useState(false);
  const [expandedStages, setExpandedStages] = useState<readonly string[]>([]);
  const [search, setSearch] = useState("");
  const create = useMutation({
    mutationFn: async (form: FormData) => {
      const title = readTaskField(form, "title");
      const goal = readTaskField(form, "goal");
      const acceptanceCriteria = readTaskField(form, "criteria");
      if (!title || !goal || !acceptanceCriteria) throw new Error(t("agentPipeline.board.formRequired"));
      const timestamp = new Date().toISOString();
      const task: AgentTaskRecord = {
        id: generateAgentRecordId("task"), repoKey, title, goal, acceptanceCriteria,
        stage: "plan", revision: 1, deviceWorktreePath: null, baseCommit: null, targetCommit: null,
        isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [],
        createdAt: timestamp, updatedAt: timestamp,
      };
      await saveAgentTask(task);
      return { task, start: form.get("action") === "start" };
    },
    onSuccess: ({ task, start }) => {
      onOpenTask(task);
      if (start) onStartTask?.(task);
    },
    networkMode: "always",
  });

  const submissions = new Map<string, NonNullable<typeof pipeline.data>["plans"][number]>();
  const plans = pipeline.data?.plans ?? [];
  const projectRuns = pipeline.data?.runs ?? [];
  for (const plan of plans) {
    if (!submissions.has(plan.taskId)) submissions.set(plan.taskId, plan);
  }
  const byVersion = new Map<string, NonNullable<typeof pipeline.data>["runs"]>();
  for (const run of currentPipelineRuns(projectRuns)) {
    const key = `${run.planId}:${run.planVersion}`;
    const existing = byVersion.get(key);
    if (existing) existing.push(run);
    else byVersion.set(key, [run]);
  }
  const cards = tasks.filter(task => task.repoKey === repoKey && !task.isWorktreeSnapshot).map(task => {
    const submission = submissions.get(task.id);
    const runs = submission ? byVersion.get(`${submission.planId}:${submission.planVersion}`) ?? [] : [];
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
    return { task, progress, engines, stepsDone, stepCount: runs.length, active, lastChanged };
  }).sort((a, b) => {
    const order = { active: 0, warning: 1, danger: 2, neutral: 3, success: 4 };
    return order[a.progress.tone] - order[b.progress.tone] || b.lastChanged - a.lastChanged;
  });
  const tasksById = new Map(tasks.map(task => [task.id, task]));
  const tasksByPlan = new Map(plans.map(plan => [`${plan.planId}:${plan.planVersion}`, tasksById.get(plan.taskId)]));
  const searchTerm = search.trim().toLocaleLowerCase();
  const visibleCards = cards.filter(({ task }) => task.title.toLocaleLowerCase().includes(searchTerm));

  return <section className="agents-pipeline-page" aria-labelledby={heading}>
    <div className="agents-pipeline-content">
      <header className="agents-pipeline-heading">
        <div>
          <h2 id={heading}>{t("agentPipeline.board.title")}</h2>
          <p>{t("agentPipeline.board.intro")}</p>
        </div>
        {!creating && <Button variant="primary" onClick={() => setCreating(true)}>
          <ActionIcon name="add" /> {t("agentsWorkspace.newTask")}
        </Button>}
      </header>
      {creating && <form className="agents-pipeline-form agents-task-form" onSubmit={event => {
        event.preventDefault();
        const submitter = event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
        create.mutate(new FormData(event.currentTarget, submitter));
      }}>
        <label className="agents-task-field">
          {t("agentPipeline.board.taskTitle")}
          <input name="title" required autoFocus placeholder={t("agentPipeline.board.exampleTitle")} />
        </label>
        <label className="agents-task-field">
          {t("taskEvidence.goal")}
          <textarea name="goal" required rows={2} placeholder={t("agentPipeline.board.exampleGoal")} />
        </label>
        <label className="agents-task-field">
          {t("taskEvidence.criteria")}
          <textarea name="criteria" required rows={2} placeholder={t("agentPipeline.board.exampleCriteria")} />
        </label>
        {create.isError && <p className="agents-task-error" role="alert">{String(create.error)}</p>}
        <div className="agents-task-actions">
          {onStartTask && <Button type="submit" name="action" value="start" variant="primary" busy={create.isPending}>
            {t("agentPipeline.board.createAndStart")}
          </Button>}
          <Button type="submit" variant={onStartTask ? "secondary" : "primary"} busy={create.isPending}>
            {t(onStartTask ? "agentPipeline.board.saveDraft" : "agentPipeline.board.createTask")}
          </Button>
          <Button variant="ghost" disabled={create.isPending} onClick={() => { create.reset(); setCreating(false); }}>
            {t("codeReview.cancel")}
          </Button>
        </div>
      </form>}
      {pipeline.isError && <p role="alert" className="agents-task-error">
        {t("agentPipeline.loadFailed")} <Button size="small" onClick={() => void pipeline.refetch()}>
          {t("agentPipeline.board.tryAgain")}
        </Button>
      </p>}
      {!pipeline.data && pipeline.isPending && <p role="status" className="agents-task-meta">{t("agentPipeline.progress.loading")}</p>}
      {pipeline.data && <>
        <dl className="agents-pipeline-metrics">
          {([
            ["total", cards.length],
            ["attention", cards.filter(card => card.progress.tone === "danger" || card.progress.tone === "warning").length],
            ["active", cards.filter(card => card.active).length],
          ] as const).map(([key, count]) => <div key={key} data-metric={key}>
            <dt>{t(`agentPipeline.board.metric.${key}`)}</dt>
            <dd>{formatNumber(count)}</dd>
          </div>)}
        </dl>
        <PipelineActivity events={pipeline.data.events} runs={projectRuns} live openTask={onOpenTask}
          taskByEvent={event => tasksByPlan.get(`${event.planId}:${event.planVersion}`)} />
        {cards.length > 4 && <input type="search" className="agents-pipeline-search" value={search}
          aria-label={t("agentPipeline.board.search")} placeholder={t("agentPipeline.board.search")}
          onChange={event => setSearch(event.currentTarget.value)} />}
        {searchTerm && visibleCards.length === 0 && <p className="agents-task-meta" role="status">
          {t("agentPipeline.board.noMatches")}
        </p>}
        <ol className="agents-pipeline-lanes">
          {pipelineStages.map(stage => {
            const inStage = visibleCards.filter(card => card.progress.stage === stage);
            const expanded = expandedStages.includes(stage);
            return <li key={stage} data-stage={stage}>
              <h3>{t(`agentPipeline.progress.stage.${stage}`)} <span>{formatNumber(inStage.length)}</span></h3>
              {inStage.length === 0 && <p className="agents-task-meta">{t("agentPipeline.board.emptyStage")}</p>}
              <ul className="agents-pipeline-cards">
                {(expanded ? inStage : inStage.slice(0, 4)).map(({ task, progress, engines, stepsDone, stepCount, active }) => <li key={task.id}>
                  <button type="button" className="agents-pipeline-card" data-running={active || undefined} onClick={() => onOpenTask(task)}>
                    <strong>{task.title}</strong>
                    <span className="agents-pipeline-state" data-tone={progress.tone}>
                      {t(`agentPipeline.progress.${progress.status}`)}
                    </span>
                    {engines.length > 0 && <small>{engines.map(engine => t(`agentPipeline.engine.${engine}`)).join(" · ")}</small>}
                    {stepCount > 0 && <small>{t("agentPipeline.board.steps", { done: stepsDone, total: stepCount })}</small>}
                  </button>
                </li>)}
              </ul>
              {inStage.length > 4 && <Button size="small" variant="ghost" aria-expanded={expanded}
                onClick={() => setExpandedStages(current => expanded ? current.filter(item => item !== stage) : [...current, stage])}>
                {expanded ? t("agentPipeline.board.showLess") : t("agentPipeline.board.showMore", { count: inStage.length - 4 })}
              </Button>}
            </li>;
          })}
        </ol>
      </>}
      {children}
    </div>
  </section>;
}
