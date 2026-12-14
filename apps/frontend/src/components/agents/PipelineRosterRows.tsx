import { useEffect, useState, type MouseEvent } from "react";
import { rosterEngineLabel } from "./pipeline-presence";
import type { PipelineRun } from "../../platform/agent-pipeline";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { AgentEngineBrandIcon } from "./model-picker/AgentEngineBrandIcon";
import type { pipelineRoster, PipelineRoleActivity } from "./pipeline-presence";

function Elapsed({ start }: { start: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return <time dateTime={`PT${seconds}S`}>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</time>;
}

export function RosterStatus({ text, title, startedAtMs, progress }: {
  text: string; title?: string; startedAtMs?: number | null; progress?: readonly PipelineRun[];
}) {
  const { t } = useI18n();
  const done = progress?.filter(run => run.state === "completed").length ?? 0;
  return <small className="agents-role-model agents-role-pipeline-status" title={title}>
    <span>{text}</span>
    {progress && <span title={t("agentPipeline.board.steps", { done, total: progress.length })}>{done}/{progress.length}</span>}
    {startedAtMs != null && <Elapsed start={startedAtMs} />}
  </small>;
}

// These rows are execution records, not configurable or reusable chat roles.
export function PipelineRosterRows({ roster, selectedRun, onStep, onOutput }: {
  roster: ReturnType<typeof pipelineRoster>;
  selectedRun?: string;
  onStep: (task: AgentTaskRecord, runId: string) => void;
  onOutput: (roleId: string, activity: PipelineRoleActivity, trigger: HTMLButtonElement) => void;
}) {
  const { t } = useI18n();
  function row(task: AgentTaskRecord, runId: string, phase: string, running: boolean, startedAtMs?: number | null,
    worker?: { roleId: string; activity: PipelineRoleActivity }) {
    const step = worker?.activity.step;
    const description = t("agentPipeline.roster.taskPhase", { phase, task: task.title });
    const openStep = () => onStep(task, runId);
    function open(event: MouseEvent<HTMLButtonElement>) {
      if (worker && running) onOutput(worker.roleId, worker.activity, event.currentTarget);
      else openStep();
    }
    return <li key={runId} className="agents-workspace-roster-row agents-pipeline-worker"
      data-pipeline-active={running || undefined} data-selected={selectedRun === runId}>
      <button type="button" className="agents-workspace-roster-btn agents-workspace-roster-branch-btn"
        title={[description, step?.title, task.deviceWorktreePath].filter(Boolean).join("\n")}
        onClick={open}>
        <span className="agents-workspace-roster-avatar-hit">
          {step ? <AgentEngineBrandIcon tool={step.engine} /> : <ActionIcon name="terminal" />}
        </span>
        <span className="agents-workspace-roster-content">
          <span className="agents-workspace-roster-top">
            <span className="agents-workspace-roster-title">{step?.label || t("agentPipeline.roster.local")}</span>
            {step && <span className="agents-workspace-roster-tool">{rosterEngineLabel(step.engine)}</span>}
          </span>
          <RosterStatus text={description} startedAtMs={running ? startedAtMs : undefined} />
        </span>
      </button>
      {worker && running && <button type="button" className="agents-roster-pipeline-task"
        aria-label={t("agentPipeline.roster.openTask", { task: task.title })} onClick={openStep}>
        <ActionIcon name="chevronRight" />
      </button>}
    </li>;
  }

  return <>
    {roster.local.map(({ task, run }) => {
      const phase = run.cancelRequested ? "cancelling" : run.state === "claimed" ? "preparing"
        : run.stepId === "nodal-dependencies" ? "restoring" : run.stepId === "project-baseline" ? "baseline" : "testing";
      return row(task, run.id, t(`agentPipeline.roster.${phase}`), run.state === "running", run.startedAtMs);
    })}
    {roster.temporary.map(worker => {
      const { task, runId, phase, running } = worker.activity;
      return row(task, runId, t(`agentPipeline.roster.${phase}`), running, worker.activity.startedAtMs, worker);
    })}
  </>;
}
