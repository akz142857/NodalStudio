import { useId, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { generateAgentRecordId, saveAgentTask } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { currentPipelineRuns, pipelineProgress, pipelineStages } from "./pipeline-progress";
import { useProjectPipeline } from "./use-project-pipeline";

function readTaskField(form: FormData, name: string) {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

export function ProjectPipelineBoard({
  projectPath, repoKey, tasks, plansNeedingApproval, planningTasks, onOpenTask, children,
}: {
  projectPath: string;
  repoKey: string;
  tasks: readonly AgentTaskRecord[];
  plansNeedingApproval: ReadonlySet<string>;
  planningTasks?: readonly string[];
  onOpenTask: (task: AgentTaskRecord) => void;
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
      return task;
    },
    onSuccess: task => onOpenTask(task),
    networkMode: "always",
  });

  const submissions = new Map<string, NonNullable<typeof pipeline.data>["plans"][number]>();
  for (const plan of pipeline.data?.plans ?? []) {
    if (!submissions.has(plan.taskId)) submissions.set(plan.taskId, plan);
  }
  const byVersion = new Map<string, NonNullable<typeof pipeline.data>["runs"]>();
  for (const run of currentPipelineRuns(pipeline.data?.runs ?? [])) {
    const key = `${run.planId}:${run.planVersion}`;
    const existing = byVersion.get(key);
    if (existing) existing.push(run);
    else byVersion.set(key, [run]);
  }
  const cards = tasks.filter(task => task.repoKey === repoKey && !task.isWorktreeSnapshot).map(task => {
    const submission = submissions.get(task.id);
    const runs = submission ? byVersion.get(`${submission.planId}:${submission.planVersion}`) ?? [] : [];
    const progress = pipelineProgress({
      submission, runs, planApproval: plansNeedingApproval.has(task.id), done: task.stage === "done",
      planning: planningTasks?.includes(`${repoKey}:${task.id}`),
      linkedPr: Boolean(task.externalRef?.linkedPrNumber),
    });
    const engines = [...new Set(runs.map(run => run.engine).filter(engine => engine !== "local_test"))];
    const stepsDone = runs.filter(run => run.state === "completed").length;
    const active = runs.some(run => run.state === "running" || run.state === "claimed");
    return { task, progress, engines, stepsDone, stepCount: runs.length, active };
  }).sort((a, b) => {
    const order = { danger: 0, warning: 1, active: 2, neutral: 3, success: 4 };
    return order[a.progress.tone] - order[b.progress.tone] || b.task.updatedAt.localeCompare(a.task.updatedAt);
  });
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
        create.mutate(new FormData(event.currentTarget));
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
          <Button type="submit" variant="primary" busy={create.isPending}>{t("agentPipeline.board.createTask")}</Button>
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
                {(expanded ? inStage : inStage.slice(0, 4)).map(({ task, progress, engines, stepsDone, stepCount }) => <li key={task.id}>
                  <button type="button" className="agents-pipeline-card" onClick={() => onOpenTask(task)}>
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
