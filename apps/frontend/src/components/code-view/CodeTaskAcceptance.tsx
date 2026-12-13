import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useI18n } from "../../i18n";
import { getPlatform } from "../../platform";
import { getAgentPipelineHandoff } from "../../platform/agent-pipeline";
import { TaskAcceptance } from "../agents/TaskAcceptance";
import { currentPipelineRuns, matchesPipelineSubmission } from "../agents/pipeline-progress";
import { inCheckout, type FailedCheck } from "../agents/task-acceptance";
import { useProjectPipeline } from "../agents/use-project-pipeline";
import type { AgentTaskRecord } from "./agents/agent-types";

type Props = {
  repoKey: string;
  path: string;
  projectPath: string;
  tasks: readonly AgentTaskRecord[];
  onReview?: (check: FailedCheck) => void;
};

export function CodeTaskAcceptance({ tasks, repoKey, path, projectPath, onReview }: Props) {
  const { t } = useI18n();
  const matches = tasks.filter((task) => task.stage !== "done" && inCheckout(task, repoKey, path));
  const [selected, select] = useState("");
  const [expanded, expand] = useState(false);
  if (!matches.length) return null;
  const task = matches.length === 1 ? matches[0] : matches.find((item) => item.id === selected);
  return (
    <details className="code-task-acceptance" onToggle={(event) => expand(event.currentTarget.open)}>
      <summary>{t("taskEvidence.requirements")}</summary>
      {expanded && (
        <>
          {matches.length > 1 ? (
            <select
              className="ds-select"
              aria-label={t("taskEvidence.chooseTask")}
              value={task?.id ?? ""}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">{t("taskEvidence.chooseTask")}</option>
              {matches.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title} · {item.id.slice(-6)}
                </option>
              ))}
            </select>
          ) : (
            <strong>{task?.title}</strong>
          )}
          {task && (
            <Checks
              key={JSON.stringify([task.id, task.revision])}
              task={task}
              projectPath={projectPath}
              path={path}
              onReview={onReview}
            />
          )}
        </>
      )}
    </details>
  );
}

function Checks({
  task,
  projectPath,
  path,
  onReview,
}: Pick<Props, "projectPath" | "path" | "onReview"> & { task: AgentTaskRecord }) {
  const { t } = useI18n();
  const { repoKey, id } = task;
  const runtime = useQuery({
    queryKey: ["agent-pipeline-runtime"],
    queryFn: () => getPlatform().getRuntimeInfo?.() ?? null,
    networkMode: "always",
    retry: false,
    staleTime: Infinity,
  });
  const supported = runtime.data?.distribution === "community";
  const pipeline = useProjectPipeline(projectPath, repoKey, supported);
  const submission = pipeline.data?.plans.find((plan) => plan.taskId === id && plan.repoKey === repoKey);
  const query = useQuery({
    queryKey: ["agent-pipeline-handoff", projectPath, repoKey, id],
    queryFn: () => getAgentPipelineHandoff(projectPath, repoKey, id),
    enabled: supported && !!submission,
    networkMode: "always",
    retry: false,
    refetchInterval: 5000,
  });
  const runs = currentPipelineRuns(
    (pipeline.data?.runs ?? []).filter(
      (run) => run.planId === submission?.planId && run.planVersion === submission.planVersion,
    ),
  );
  const evidence =
    supported &&
    query.data &&
    !pipeline.isError &&
    !query.isError &&
    query.isFetchedAfterMount &&
    matchesPipelineSubmission(submission, runs, query.data)
      ? query.data
      : null;
  return (
    <>
      <TaskAcceptance
        projectPath={projectPath}
        task={task}
        showGoal={task.goal.trim() !== task.title.trim()}
        evidence={evidence}
        runs={runs}
        onReview={
          onReview &&
          ((row) => {
            const { headCommit, fingerprint } = row.step?.review ?? {};
            if (row.run && headCommit && fingerprint)
              onReview({
                repoKey,
                taskId: id,
                path,
                revision: task.revision,
                index: row.index,
                runId: row.run.id,
                headCommit,
                fingerprint,
              });
          })
        }
      />
      {evidence?.projectStatus &&
        evidence.projectStatus !== "unconfigured" &&
        evidence.phase !== "stale" &&
        evidence.taskRevision === task.revision && (
          <p>
            {t("taskEvidence.tests")} · {t(`agentPipeline.l4.${evidence.projectStatus}`)}
          </p>
        )}
      {supported && (pipeline.isError || (submission && query.isError)) && (
        <p role="status">{t("taskEvidence.unavailable")}</p>
      )}
    </>
  );
}
