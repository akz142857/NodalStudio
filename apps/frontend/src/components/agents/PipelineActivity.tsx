import { useI18n } from "../../i18n";
import type { PipelineEvent, PipelineRun } from "../../platform/agent-pipeline";

const activityLabels = {
  submitted: "agentPipeline.state.queued",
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

export function PipelineActivity({ events, runs, taskTitle }: {
  events: readonly PipelineEvent[];
  runs: readonly PipelineRun[];
  taskTitle?: (event: PipelineEvent) => string | undefined;
}) {
  const { t, formatDate } = useI18n();
  const history = events.filter(event => Object.hasOwn(activityLabels, event.kind)).slice(-12).reverse();
  if (!history.length) return null;
  const byId = new Map(runs.map(run => [run.id, run]));
  return <details className="agents-task-disclosure">
    <summary>{t(taskTitle ? "agentPipeline.projectActivity" : "agentPipeline.activity")}</summary>
    <ol>
      {history.map(event => {
        const when = new Date(event.atMs);
        const run = event.runId ? byId.get(event.runId) : undefined;
        const title = taskTitle?.(event);
        return <li key={event.sequence}>
          <time dateTime={when.toISOString()}>{formatDate(when, "local", { timeStyle: "medium" })}</time>
          {title && ` · ${title}`}
          {" · "}{t(event.kind === "started" && run?.writes === false
            ? "agentPipeline.state.checking" : activityLabels[event.kind as keyof typeof activityLabels])}
          {run && ` · ${t(`agentPipeline.engine.${run.engine}`)}`}
        </li>;
      })}
    </ol>
  </details>;
}
