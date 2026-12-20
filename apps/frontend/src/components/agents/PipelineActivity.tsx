import { useId, useState } from "react";
import { useI18n } from "../../i18n";
import { isPipelineImplementation, type PipelineEvent, type PipelineRun } from "../../platform/agent-pipeline";
import { pipelineLoadFailed, type useProjectPipeline } from "./use-project-pipeline";
import { ActionIcon } from "../ActionIcon";
import { Button } from "../../design-system/Button";
import {
  formatDurationCompact,
  formatLedgerTokens,
  triggerKindMessageKey,
} from "../../platform/lead-follow-up";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";

const activityLabels = {
  task_cancelled: "agentPipeline.l4.stopped",
  "nodal-dependencies": "agentPipeline.l4.dependencies",
  "nodal-replan": "agentPipeline.l4.correctionPlan",
  engine_fallback: "agentPipeline.l4.switchedEngine",
  model_fallback: "agentPipeline.l4.fallback",
  environment_retry: "agentPipeline.l4.retry",
  submitted: "agentPipeline.event.submitted",
  paused: "agentPipeline.progress.paused",
  unpaused: "agentPipeline.event.unpaused",
  late_result: "agentPipeline.event.lateResult",
  claimed: "agentPipeline.state.claimed",
  started: "agentPipeline.state.running",
  completed: "agentPipeline.state.completed",
  failed: "agentPipeline.state.failed",
  blocked: "agentPipeline.state.blocked",
  interrupted: "agentPipeline.event.interrupted",
  cancel_requested: "agentPipeline.state.cancelling",
  cancelled: "agentPipeline.state.cancelled",
  approved: "agentPipeline.event.approved",
  declined: "agentPipeline.event.declined",
  recovered: "agentPipeline.event.recovered",
  retried: "agentPipeline.event.retried",
  rework: "agentPipeline.event.rework",
  rework_exhausted: "lead.repairLimit",
  rework_stalled: "agentPipeline.l4.stalled",
  superseded: "agentPipeline.event.superseded",
  dependency_invalidated: "milestone.event.dependencyInvalidated",
} as const;

export function ProjectPipelineActivity({ pipeline, tasks, onOpenTask }: {
  pipeline?: ReturnType<typeof useProjectPipeline>;
  tasks: readonly AgentTaskRecord[];
  onOpenTask: (task: AgentTaskRecord) => void;
}) {
  const { t } = useI18n();
  const data = pipeline?.data;
  const activeMilestone = data?.milestones?.[0];
  const followUpRepoKey = data?.followUp?.consumer.repoKey;
  const latestFollowUp = data?.followUp?.topicSummaries?.[0];
  const latestLedger = latestFollowUp
    ? data?.followUp?.costLedgers?.find(ledger => {
        if (followUpRepoKey && ledger.repoKey !== followUpRepoKey) return false;
        if (latestFollowUp.rootRequirementId) {
          return ledger.rootRequirementId === latestFollowUp.rootRequirementId;
        }
        return Boolean(
          (latestFollowUp.topic && ledger.topic === latestFollowUp.topic)
          || (latestFollowUp.milestoneId && ledger.milestoneId === latestFollowUp.milestoneId),
        );
      })
    : undefined;
  const tasksById = new Map(tasks.map(task => [task.id, task]));
  const tasksByPlan = new Map(data?.plans.map(plan => [`${plan.planId}:${plan.planVersion}`, tasksById.get(plan.taskId)]));
  return <section className="agents-pipeline-activity">
    <h3><ActionIcon name="history" />{t("agentPipeline.projectActivity")}</h3>
    {latestFollowUp && <div className="milestone-activity-summary" role="status" aria-live="polite">
      <div className="milestone-activity-summary-head">
        <strong>{t("leadFollowUp.title")} · {t(triggerKindMessageKey(latestFollowUp.triggerKind))}</strong>
        <span className="milestone-badge" data-status={latestFollowUp.severity}>
          {t(latestFollowUp.severity === "critical" ? "leadFollowUp.severity.critical" : "leadFollowUp.severity.attention")}
        </span>
      </div>
      <div>{latestFollowUp.conclusion}</div>
      {latestFollowUp.nextStep && <small>{t("leadFollowUp.nextStepLabel", { text: latestFollowUp.nextStep })}</small>}
      {latestLedger && <small>
        {t("leadFollowUp.cost.runs", { count: latestLedger.runCount })}
        {" · "}
        {t("leadFollowUp.cost.duration", { value: formatDurationCompact(latestLedger.totalDurationMs) })}
        {" · "}
        {t("leadFollowUp.cost.tokens", {
          value: formatLedgerTokens(
            latestLedger,
            t("leadFollowUp.tokens.unknown"),
            t(`leadFollowUp.tokenSource.${latestLedger.tokenSource}`),
          ),
        })}
      </small>}
    </div>}
    {activeMilestone && <div className="milestone-activity-summary" aria-label={t("milestone.summaryTitle")}>
      <div className="milestone-activity-summary-head">
        <strong>{activeMilestone.milestone.versionLabel} · {activeMilestone.milestone.title}</strong>
        <span className="milestone-badge" data-status={activeMilestone.summary.status}>
          {t(`milestone.status.${activeMilestone.summary.status}`)}
        </span>
      </div>
      <div>
        {t("milestone.requiredProgress", {
          done: activeMilestone.summary.requiredCompleted,
          total: activeMilestone.summary.requiredTotal,
        })}
        {" · "}
        {t("milestone.qualityVerdictLabel", {
          verdict: t(`milestone.quality.${activeMilestone.summary.qualityVerdict}`),
        })}
      </div>
      <small>{t("milestone.nextActionLabel", { action: activeMilestone.summary.nextAction })}</small>
      {activeMilestone.summary.blockers.length > 0 && <div role="alert">
        {activeMilestone.summary.blockers.slice(0, 2).map((blocker, index) => (
          <div key={`${blocker.code}-${index}`}>
            <strong>{blocker.taskKey ? `[${blocker.taskKey}] ` : ""}</strong>
            {blocker.reason} — {blocker.nextStep}
          </div>
        ))}
      </div>}
    </div>}
    {pipeline && pipelineLoadFailed(pipeline) && <p role="alert" className="agents-task-error">{t("agentPipeline.loadFailed")}</p>}
    {data ? <PipelineActivity events={data.events} runs={data.runs} live openTask={onOpenTask}
      taskByEvent={event => tasksByPlan.get(`${event.planId}:${event.planVersion}`)} />
      : !pipeline?.isError && <p className="agents-task-meta">{t(pipeline?.isPending
        ? "agentPipeline.progress.loading" : "agentPipeline.noProjectActivity")}</p>}
  </section>;
}

export function PipelineActivity({ events, runs, live, taskByEvent, openTask, onLocate }: {
  events: readonly PipelineEvent[];
  runs: readonly PipelineRun[];
  live?: boolean;
  onLocate?: (run: PipelineRun) => void;
  taskByEvent?: (event: PipelineEvent) => AgentTaskRecord | undefined;
  openTask?: (task: AgentTaskRecord) => void;
}) {
  const { t, formatDate } = useI18n();
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const available = events.filter(event => Object.hasOwn(activityLabels, event.kind));
  if (!available.length) return <p className="agents-task-meta">
    {t(live ? "agentPipeline.noProjectActivity" : "agentPipeline.detail.noActivity")}
  </p>;
  const history = available.slice(live && !expanded ? -4 : 0).reverse();
  const today = new Date().toDateString();
  const byId = new Map(runs.map(run => [run.id, run]));
  const rows = <ol id={listId} className={live ? "agents-pipeline-activity-list" : undefined}
    role={live ? "log" : undefined} aria-label={live ? t("agentPipeline.projectActivity") : undefined}>
      {history.map(event => {
        const when = new Date(event.atMs);
        const run = event.runId ? byId.get(event.runId) : undefined;
        const task = taskByEvent?.(event);
        const label = event.kind === "started" && run && !isPipelineImplementation(run)
          ? "agentPipeline.state.checking" : activityLabels[event.kind as keyof typeof activityLabels];
        return <li key={event.sequence}>
          <time dateTime={when.toISOString()} title={formatDate(when, "local")}>
            {when.toDateString() !== today && <span>{formatDate(when, "local", { month: "short", day: "numeric" })}</span>}
            {formatDate(when, "local", { timeStyle: "medium" })}
          </time>
          {task && (openTask ? <Button size="small" variant="ghost" onClick={() => openTask(task)}>{task.title}</Button>
            : ` · ${task.title}`)}
          <span>{t(label)}{run && ` · ${t(`agentPipeline.engine.${run.engine}`)}`}</span>
          {onLocate && <small>v{event.planVersion}</small>}
          {run && onLocate && <Button variant="ghost" size="small" onClick={() => onLocate(run)}>{t("agentPipeline.detail.openStep")}</Button>}
        </li>;
      })}
    </ol>;
  if (!live || available.length <= 4) return rows;
  return <>
    {rows}
    <Button variant="ghost" size="small" aria-controls={listId} aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)}>
      {expanded ? t("agentPipeline.board.showLess") : t("agentPipeline.board.showMore", { count: available.length - 4 })}
    </Button>
  </>;
}
