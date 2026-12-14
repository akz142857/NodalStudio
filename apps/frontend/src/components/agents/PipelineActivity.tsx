import { useId, useState } from "react";
import { useI18n } from "../../i18n";
import { isPipelineImplementation, type PipelineEvent, type PipelineRun } from "../../platform/agent-pipeline";
import { ActionIcon } from "../ActionIcon";
import { Button } from "../../design-system/Button";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";

const activityLabels = {
  task_cancelled: "agentPipeline.l4.stopped",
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
  rework_stalled: "agentPipeline.l4.stalled",
  superseded: "agentPipeline.event.superseded",
} as const;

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
  if (!available.length) return onLocate ? <p>{t("agentPipeline.detail.noActivity")}</p> : null;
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
  if (live) return <section className="agents-pipeline-activity">
    <div className="pipeline-activity-heading">
      <h3><ActionIcon name="history" />{t("agentPipeline.projectActivity")}</h3>
      {available.length > 4 && <Button variant="ghost" size="small" aria-controls={listId} aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>
        {expanded ? t("agentPipeline.board.showLess") : t("agentPipeline.board.showMore", { count: available.length - 4 })}
      </Button>}
    </div>
    {rows}
  </section>;
  return rows;
}
