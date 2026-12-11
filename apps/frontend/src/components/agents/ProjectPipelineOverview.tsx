import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { getPlatform } from "../../platform";
import { pipelineRunDisplayState, readPipelineResult, type PipelinePlan, type PipelineRun } from "../../platform/agent-pipeline";
import type { LocalAgentSession } from "../../platform/local-agent-sessions";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { PipelineActivity } from "./PipelineActivity";
import { PipelineConversationButton } from "./PipelineConversationButton";
import { currentPipelineRuns } from "./pipeline-progress";
import { useProjectPipeline } from "./use-project-pipeline";

const filters: ReturnType<typeof pipelineRunDisplayState>[] = [
  "running", "checking", "cancelling", "claimed", "queued", "awaiting_approval", "blocked", "failed", "interrupted", "completed", "cancelled",
];

function reportedTokens(run: PipelineRun): number | null {
  const total = readPipelineResult(run)?.usage?.totalTokens;
  return typeof total === "number" && Number.isSafeInteger(total) && total >= 0 ? total : null;
}

function summarizeUsage(runs: readonly PipelineRun[]) {
  const usage = new Map<PipelineRun["engine"], { tokens: number; reported: number; unreported: number }>();
  const byId = new Map(runs.map(run => [run.id, run]));
  for (const run of byId.values()) {
    if (run.engine === "local_test") continue;
    const engine = usage.get(run.engine) ?? { tokens: 0, reported: 0, unreported: 0 };
    usage.set(run.engine, engine);
    const tokens = reportedTokens(run);
    if (tokens !== null) {
      engine.tokens += tokens;
      engine.reported += 1;
    } else if (run.startedAtMs != null && run.state !== "running") {
      engine.unreported += 1;
    }
  }
  return [...usage.entries()].sort(([a], [b]) => a.localeCompare(b));
}

export function ProjectPipelineOverview({
  projectPath, repoKey, tasks, onOpenTask, onOpenChanges, onOpenConversation,
}: {
  projectPath: string;
  repoKey: string;
  tasks: readonly AgentTaskRecord[];
  onOpenTask?: (task: AgentTaskRecord) => void;
  onOpenChanges?: (path: string, view: "local" | "branch") => void;
  onOpenConversation?: (session: LocalAgentSession) => void;
}) {
  const { t, formatNumber } = useI18n();
  const runtime = useQuery({
    queryKey: ["agent-pipeline-runtime"],
    queryFn: () => getPlatform().getRuntimeInfo?.() ?? null,
    networkMode: "always", staleTime: Infinity, retry: false,
  });
  const enabled = runtime.data?.distribution === "community";
  const pipeline = useProjectPipeline(projectPath, repoKey, enabled);
  const [engine, setEngine] = useState("");
  const [status, setStatus] = useState("");
  if (!enabled) return null;

  const submissions = new Map<string, PipelinePlan>();
  const plans = pipeline.data?.plans ?? [];
  const allRuns = pipeline.data?.runs ?? [];
  for (const plan of plans) {
    if (!submissions.has(plan.taskId)) submissions.set(plan.taskId, plan);
  }
  const byVersion = new Map(
    [...submissions.values()].map(plan => [`${plan.planId}:${plan.planVersion}`, plan]),
  );
  const runs = currentPipelineRuns(allRuns.filter(run => byVersion.has(`${run.planId}:${run.planVersion}`)));
  const engines = [...new Set(runs.map(run => run.engine))].sort();
  const visible = runs.filter(run => (!engine || run.engine === engine) && (!status || pipelineRunDisplayState(run) === status));
  const usage = summarizeUsage(allRuns);
  const count = t("agentPipeline.projectCounts", {
    running: runs.filter(run => run.state === "running").length,
    queued: runs.filter(run => run.state === "queued" || run.state === "claimed").length,
    approval: runs.filter(run => run.state === "awaiting_approval").length,
  });
  const byTask = new Map(tasks.map(task => [task.id, task]));
  const taskByVersion = new Map(plans.map(plan => [`${plan.planId}:${plan.planVersion}`, byTask.get(plan.taskId)]));

  return <details className="agents-mission-group agents-task-disclosure">
    <summary>{t("agentPipeline.projectRuns")}</summary>
    <div className="agents-mission-group-card task-mission-evidence">
      {pipeline.isError && <p role="alert">{t("agentPipeline.loadFailed")}</p>}
      {pipeline.data && <p className="agents-task-meta">{count}</p>}
      {usage.length > 0 && <details className="agents-task-disclosure">
        <summary>{t("agentPipeline.projectUsage")}</summary>
        <ul>{usage.map(([name, summary]) => <li key={name}>
          {t(`agentPipeline.engine.${name}`)} · {summary.reported
            ? t("agentPipeline.reportedTokens", { count: formatNumber(summary.tokens) })
            : t("agentPipeline.tokensUnreported")}
          {summary.reported > 0 && summary.unreported > 0
            && ` · ${t("agentPipeline.unreportedRuns", { count: summary.unreported })}`}
        </li>)}</ul>
      </details>}
      {runs.length > 0 && <>
        <label className="agents-task-field">
          {t("agentPipeline.filterEngine")}
          <select value={engine} onChange={event => setEngine(event.currentTarget.value)}>
            <option value="">{t("agentPipeline.allEngines")}</option>
            {engines.map(value => <option value={value} key={value}>{t(`agentPipeline.engine.${value}`)}</option>)}
          </select>
        </label>
        <label className="agents-task-field">
          {t("agentPipeline.filterStatus")}
          <select value={status} onChange={event => setStatus(event.currentTarget.value)}>
            <option value="">{t("agentPipeline.allStatuses")}</option>
            {filters.map(value => <option value={value} key={value}>{t(`agentPipeline.state.${value}`)}</option>)}
          </select>
        </label>
      </>}
      {visible.length === 0 && !pipeline.isPending && !pipeline.isError && <p>{t("agentPipeline.noProjectRuns")}</p>}
      {visible.map(run => {
        const plan = byVersion.get(`${run.planId}:${run.planVersion}`);
        const task = plan ? byTask.get(plan.taskId) : undefined;
        return <div className="agents-task-field" key={run.id}>
          <strong>{task?.title ?? run.stepId}</strong>
          <p>{t(`agentPipeline.engine.${run.engine}`)} · {t(`agentPipeline.state.${pipelineRunDisplayState(run)}`)}</p>
          {run.engine !== "local_test" && run.startedAtMs != null &&
            <p className="agents-task-meta">{t("agentPipeline.contextUnreported")}</p>}
          {task && onOpenTask && <Button size="small" variant="ghost" onClick={() => onOpenTask(task)}>{t("agentPipeline.openTask")}</Button>}
          {onOpenConversation && <PipelineConversationButton projectPath={projectPath}
            repoKey={repoKey} run={run} onOpen={onOpenConversation} />}
          {plan && onOpenChanges && <Button size="small" variant="ghost"
            onClick={() => onOpenChanges(plan.worktreePath, run.state === "completed" ? "branch" : "local")}>
            {t("activeTask.openChanges")}
          </Button>}
        </div>;
      })}
      <PipelineActivity events={pipeline.data?.events ?? []} runs={allRuns}
        taskTitle={event => taskByVersion.get(`${event.planId}:${event.planVersion}`)?.title} />
    </div>
  </details>;
}
