import { useQuery } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { getPlatform } from "../../platform";
import { getAgentPipelineHandoff } from "../../platform/agent-pipeline";
import { ActionIcon } from "../ActionIcon";
import { TaskAcceptance } from "../agents/TaskAcceptance";
import { validateTraceReference } from "../agents/lead-trace-links";
import { currentPipelineRuns, matchesPipelineSubmission } from "../agents/pipeline-progress";
import { inCheckout, type FailedCheck } from "../agents/task-acceptance";
import { useProjectPipeline } from "../agents/use-project-pipeline";
import { DocsContext, type DocTaskReturnTarget } from "../docs/handoff";
import type { AgentTaskRecord } from "./agents/agent-types";

type Props = {
  repoKey: string;
  path: string;
  projectPath: string;
  tasks: readonly AgentTaskRecord[];
  explicitTaskId?: string | null;
  onSelectTask?: (id: string | null) => void;
  onReview?: (check: FailedCheck) => void;
  onReturnToTask?: (target: DocTaskReturnTarget) => void;
};

export function CodeTaskAcceptance({ tasks, explicitTaskId, onSelectTask, repoKey, path, projectPath, onReview, onReturnToTask }: Props) {
  const { t } = useI18n();
  const bridge = useContext(DocsContext);
  const matches = tasks.filter((task) => task.stage !== "done" && inCheckout(task, repoKey, path));
  const [selected, select] = useState("");
  const [expanded, expand] = useState(false);
  const returnHandler = onReturnToTask ?? bridge?.returnToTask;
  const returnTarget = bridge?.returnTask;
  const crossProjectReturn = returnTarget && returnTarget.repo !== repoKey ? returnTarget : null;
  const sameRepoReturn = returnTarget && returnTarget.repo === repoKey ? returnTarget : null;

  // Bind strictly to the originating task when Code diff was opened from a task (including completed
  // stage === "done" tasks). Never silently pick an unrelated task or the first task in a multi-task checkout.
  const boundTask = sameRepoReturn
    ? tasks.find((item) => item.repoKey === repoKey && item.id === sameRepoReturn.taskId)
    : undefined;
  const boundMatchesCheckout = Boolean(
    boundTask && (!boundTask.deviceWorktreePath || inCheckout(boundTask, repoKey, path)),
  );

  const checklistTask =
    matches.length === 1
      ? matches[0]
      : matches.find((item) => item.id === (onSelectTask ? explicitTaskId : selected)) ??
        (boundTask && matches.some((item) => item.id === boundTask.id) ? boundTask : undefined);

  const traceTask = sameRepoReturn
    ? boundMatchesCheckout
      ? boundTask
      : undefined
    : checklistTask;

  const taskTrace = traceTask
    ? validateTraceReference({
        currentRepoKey: repoKey,
        targetRepoKey: traceTask.repoKey,
        sourceTaskId: sameRepoReturn ? sameRepoReturn.taskId : traceTask.id,
        currentTaskId: traceTask.id,
        sourceRevision: sameRepoReturn ? sameRepoReturn.revision : traceTask.revision,
        currentTaskRevision: traceTask.revision,
      })
    : null;

  const hasMissingBoundTarget = Boolean(sameRepoReturn && (!boundTask || !boundMatchesCheckout));
  if (!matches.length && !crossProjectReturn && !sameRepoReturn) {
    return null;
  }

  return (
    <>
      {crossProjectReturn && (
        <div className="docs-trace-bar" data-historical="true" role="status" aria-live="polite">
          <div className="docs-trace-meta">
            <ActionIcon name="warning" />
            <span>{t("leadUx.trace.crossProjectBlocked")}</span>
          </div>
        </div>
      )}
      {hasMissingBoundTarget && sameRepoReturn && (
        <div className="docs-trace-bar" data-historical="true" role="status" aria-live="polite">
          <div className="docs-trace-meta">
            <ActionIcon name="warning" />
            <strong>
              {t("leadUx.trace.linkedTask", {
                title: sameRepoReturn.title || sameRepoReturn.taskId,
                revision: sameRepoReturn.revision,
              })}
            </strong>
            <span>{t("leadUx.trace.missingTarget")}</span>
          </div>
        </div>
      )}
      {!crossProjectReturn && traceTask && taskTrace && (
        <div
          className="docs-trace-bar"
          data-historical={taskTrace.isHistorical || !taskTrace.canNavigate || undefined}
          role="status"
          aria-live="polite"
        >
          <div className="docs-trace-meta">
            <ActionIcon name="report" />
            <strong>
              {t("leadUx.trace.linkedTask", {
                title: traceTask.title,
                revision: traceTask.revision,
              })}
            </strong>
            {taskTrace.isHistorical && (
              <span className="milestone-badge" data-status="historical">
                {t("leadUx.trace.historicalRef")}
              </span>
            )}
            {taskTrace.reasonKey && <span>{t(taskTrace.reasonKey)}</span>}
          </div>
          {taskTrace.canNavigate && returnHandler && (
            <Button
              size="small"
              variant="ghost"
              onClick={() =>
                returnHandler({
                  repo: traceTask.repoKey,
                  taskId: traceTask.id,
                  revision: traceTask.revision,
                  title: traceTask.title,
                })
              }
            >
              <ActionIcon name="chevronLeft" />
              {t("leadUx.trace.returnToTask")}
            </Button>
          )}
        </div>
      )}
      {matches.length > 0 && (
        <details className="code-task-acceptance" onToggle={(event) => expand(event.currentTarget.open)}>
          <summary>{t("taskEvidence.requirements")}</summary>
          {expanded && (
            <>
              {matches.length > 1 ? (
                <select
                  className="ds-select"
                  aria-label={t("taskEvidence.chooseTask")}
                  value={checklistTask?.id ?? ""}
                  onChange={(e) => onSelectTask ? onSelectTask(e.target.value || null) : select(e.target.value)}
                >
                  <option value="">{t("taskEvidence.chooseTask")}</option>
                  {matches.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title} · {item.id.slice(-6)}
                    </option>
                  ))}
                </select>
              ) : (
                <strong>{checklistTask?.title}</strong>
              )}
              {checklistTask && (
                <Checks
                  key={JSON.stringify([checklistTask.id, checklistTask.revision])}
                  task={checklistTask}
                  projectPath={projectPath}
                  path={path}
                  onReview={onReview}
                />
              )}
            </>
          )}
        </details>
      )}
    </>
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
