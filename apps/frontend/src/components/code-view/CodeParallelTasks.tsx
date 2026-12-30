import { useState } from "react";
import { useI18n } from "../../i18n";
import { pipelineRunDisplayState } from "../../platform/agent-pipeline";
import type { CodeReviewWorktree } from "../../platform/code-review";
import type { GitHubManagedWorktreeRecord } from "../../platform/github";
import { currentPipelineTasks } from "../agents/pipeline-presence";
import { sameTaskBinding, useExecutingTasks } from "../agents/task-execution";
import { useProjectPipeline } from "../agents/use-project-pipeline";
import { worktreePathKey } from "../agents/worktree-path-key";
import type { AgentTaskRecord } from "./agents/agent-types";
import { taskWorktree } from "./code-parallel";
import "./code-parallel.css";

interface Props {
  repoKey: string;
  projectPath: string;
  tasks: readonly AgentTaskRecord[];
  worktrees: readonly CodeReviewWorktree[];
  managed: readonly GitHubManagedWorktreeRecord[];
  onOpen: (task: AgentTaskRecord) => Promise<void>;
  busy: boolean;
  queueAvailable?: boolean;
  selected?: string | null;
}

export function CodeParallelTasks({ repoKey, projectPath, tasks, worktrees, managed, selected, busy, queueAvailable = true, onOpen }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const current = tasks.filter(task => task.repoKey === repoKey && task.stage !== "done");
  const showQueue = open && queueAvailable && Boolean(projectPath && current.length);
  const pipeline = useProjectPipeline(projectPath, repoKey, showQueue);
  const live = useExecutingTasks();
  if (!current.length) return null;
  const plans = currentPipelineTasks(showQueue && !pipeline.isError && (!pipeline.isStale || pipeline.isFetchedAfterMount)
    ? pipeline.data : undefined);
  const counts = new Map<string, number>();
  for (const task of current) {
    const path = worktreePathKey(task.deviceWorktreePath ?? "");
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return (
    <details className="code-parallel-tasks" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{t("codeParallel.title", { count: current.length })}</summary>
      {showQueue && pipeline.isError && <p role="status">{t("agentPipeline.loadFailed")}</p>}
      {open && current.map(task => {
        const tree = taskWorktree(task, worktrees, managed);
        const path = worktreePathKey(task.deviceWorktreePath ?? "");
        const plan = plans.get(task.id);
        const states = new Set<string>();
        if (Array.from(live.values()).some(binding => sameTaskBinding(task, binding))) states.add(t("agentPipeline.state.running"));
        if (tree && plan?.submission.repoKey === repoKey && plan.submission.taskRevision === task.revision
          && worktreePathKey(plan.submission.worktreePath) === path) {
          if (plan.submission.taskCancelled) states.add(t("agentPipeline.state.cancelled"));
          else {
            if (plan.submission.paused) states.add(t("agentPipeline.progress.paused"));
            const unfinished = plan.runs.filter(run => run.state !== "completed");
            for (const run of unfinished.length ? unfinished : plan.runs) {
              states.add(t(`agentPipeline.state.${pipelineRunDisplayState(run)}`));
            }
          }
        }
        return (
          <button key={task.id} type="button" disabled={!tree || busy || switching}
            aria-current={selected === task.id ? "true" : undefined}
            title={task.deviceWorktreePath ?? undefined}
            onClick={() => {
              setSwitching(true);
              void onOpen(task).finally(() => setSwitching(false));
            }}>
            <span className="code-parallel-title">
              <strong>{task.title}</strong>
              {tree && <span data-live={states.has(t("agentPipeline.state.running")) || undefined}>
                {states.size ? [...states].join(" · ") : t(`codeReview.agents.handoff.stage.${task.stage}`)}
              </span>}
            </span>
            <span>{[tree?.current && t("codeParallel.current"), tree?.branch || tree?.head?.slice(0, 8), task.deviceWorktreePath].filter(Boolean).join(" · ")}</span>
            {!tree ? <span className="warning">{t("codeParallel.missing")}</span>
              : (counts.get(path) ?? 0) > 1 && <span className="warning">{t("codeParallel.shared")}</span>}
          </button>
        );
      })}
    </details>
  );
}
