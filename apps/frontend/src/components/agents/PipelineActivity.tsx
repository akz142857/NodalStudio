import { useI18n } from "../../i18n";
import { isPipelineImplementation, type PipelineEvent, type PipelineRun } from "../../platform/agent-pipeline";
import { Button } from "../../design-system/Button";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";

const activityLabels = {
  submitted: "agentPipeline.event.submitted",
  claimed: "agentPipeline.state.claimed",
  started: "agentPipeline.state.running",
  completed: "agentPipeline.state.completed",
  failed: "agentPipeline.state.failed",
  blocked: "agentPipeline.state.blocked",
  interrupted: "agentPipeline.state.interrupted",
  cancel_requested: "agentPipeline.state.cancelling",
  cancelled: "agentPipeline.state.cancelled",
  approved: "agentPipeline.event.approved",
  declined: "agentPipeline.event.declined",
  recovered: "agentPipeline.event.recovered",
  retried: "agentPipeline.event.retried",
  superseded: "agentPipeline.event.superseded",
} as const;

export function PipelineActivity({ events, runs, live, taskByEvent, openTask }: {
  events: readonly PipelineEvent[];
  runs: readonly PipelineRun[];
  live?: boolean;
  taskByEvent?: (event: PipelineEvent) => AgentTaskRecord | undefined;
  openTask?: (task: AgentTaskRecord) => void;
}) {
  const { t, formatDate } = useI18n();
  const history = events.filter(event => Object.hasOwn(activityLabels, event.kind)).slice(live ? -4 : -12);
  if (!history.length) return null;
  const byId = new Map(runs.map(run => [run.id, run]));
  const rows = <ol className={live ? "agents-pipeline-activity-list" : undefined}
    role={live ? "log" : undefined} aria-label={live ? t("agentPipeline.projectActivity") : undefined}>
      {(live ? history : [...history].reverse()).map(event => {
        const when = new Date(event.atMs);
        const run = event.runId ? byId.get(event.runId) : undefined;
        const task = taskByEvent?.(event);
        const label = event.kind === "started" && run && !isPipelineImplementation(run)
          ? "agentPipeline.state.checking" : activityLabels[event.kind as keyof typeof activityLabels];
        return <li key={event.sequence}>
          <time dateTime={when.toISOString()}>{formatDate(when, "local", { timeStyle: "medium" })}</time>
          {task && (openTask ? <Button size="small" variant="ghost" onClick={() => openTask(task)}>{task.title}</Button>
            : ` · ${task.title}`)}
          {!live && " · "}
          <span>{t(label)}{run && ` · ${t(`agentPipeline.engine.${run.engine}`)}`}</span>
        </li>;
      })}
    </ol>;
  if (live) return <section className="agents-pipeline-activity">
    <h3>{t("agentPipeline.projectActivity")}</h3>
    {rows}
  </section>;
  return <details className="agents-task-disclosure">
    <summary>{t("agentPipeline.activity")}</summary>
    {rows}
  </details>;
}
