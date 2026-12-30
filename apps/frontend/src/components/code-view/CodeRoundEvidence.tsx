import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useI18n } from "../../i18n";
import { getPlatform } from "../../platform";
import { getAgentPipelineHandoff, type PipelineHandoff, type PipelinePlan, type PipelineRun } from "../../platform/agent-pipeline";
import { matchesCommit } from "../agents/agent-handoff";
import { currentPipelineRuns, matchesPipelineSubmission } from "../agents/pipeline-progress";
import { inCheckout } from "../agents/task-acceptance";
import { useProjectPipeline } from "../agents/use-project-pipeline";
import { worktreePathKey } from "../agents/worktree-path-key";
import { listAgentRuns } from "./agents/agent-storage";
import type { AgentTaskRecord } from "./agents/agent-types";

interface Props {
  task?: AgentTaskRecord;
  projectPath: string;
  repoKey: string;
  path: string;
  head: string | null;
  fingerprint?: string;
  startedAt: number;
  runId?: string;
  running?: boolean;
}

type Bound = Props & { task: AgentTaskRecord };

function testResult(
  { task, repoKey, path, head, fingerprint, startedAt }: Bound,
  plan: PipelinePlan,
  runs: PipelineRun[],
  handoff: PipelineHandoff,
) {
  const { checkout, verdict } = handoff;
  if (!head || !fingerprint || fingerprint === "unavailable" || checkout.issue
    || !matchesCommit(checkout.headCommit, head) || checkout.fingerprint !== fingerprint
    || (handoff.headSha && !matchesCommit(handoff.headSha, head))
    || handoff.repoKey !== repoKey || handoff.taskId !== task.id || handoff.taskRevision !== task.revision
    || !handoff.worktreePath || worktreePathKey(handoff.worktreePath) !== worktreePathKey(path)
    || worktreePathKey(plan.worktreePath) !== worktreePathKey(path)
    || handoff.phase === "stale" || handoff.phase === "cancelled" || handoff.taskCancelled || plan.taskCancelled
    || (plan.taskRevision !== undefined && plan.taskRevision !== task.revision)
    || !matchesPipelineSubmission(plan, runs, handoff)) return "stale";

  // A specialist verdict, baseline check or an earlier attempt is never proof of this test run.
  const test = runs.find(run => run.stepId === "project-tests" && run.engine === "local_test");
  const step = test && handoff.steps.find(item => item.stepId === test.stepId && item.runId === test.id);
  if (!test || !step || !handoff.localTestRequired) return "missing";
  if (test.startedAtMs == null || !Number.isFinite(startedAt) || test.startedAtMs < startedAt
    || test.recoveredAtMs != null || test.cancelRequested) return "stale";
  if (step.state === "failed" || (step.exitCode != null && step.exitCode !== 0)) return "failed";
  if (verdict && (verdict.legacyRecordNeedsReverification || verdict.repoKey !== repoKey
    || verdict.taskId !== task.id || verdict.taskRevision !== task.revision
    || verdict.planId !== plan.planId || verdict.planVersion !== plan.planVersion
    || !matchesCommit(verdict.currentHeadCommit, head) || verdict.currentFingerprint !== fingerprint
    || verdict.dimensions.find(item => item.dimension === "project_tests")?.status !== "passed")) return "stale";
  return test.state === "completed" && step.exitCode === 0 && step.artifactId && handoff.projectStatus === "passed"
    && (handoff.phase === "verified" || handoff.phase === "ready_for_pr")
    ? "passed" : "missing";
}

export function ProjectTests(props: Bound & { delivery?: boolean }) {
  const { t } = useI18n();
  const { task, repoKey, projectPath } = props;
  const runtime = useQuery({
    queryKey: ["agent-pipeline-runtime"],
    queryFn: () => getPlatform().getRuntimeInfo?.() ?? null,
    networkMode: "always", retry: false, staleTime: Infinity,
  });
  const supported = runtime.data?.distribution === "community";
  const pipeline = useProjectPipeline(projectPath, repoKey, supported);
  const plan = pipeline.data?.plans.find(item => item.taskId === task.id && item.repoKey === repoKey);
  const runs = currentPipelineRuns((pipeline.data?.runs ?? []).filter(run =>
    run.planId === plan?.planId && run.planVersion === plan.planVersion));
  const handoff = useQuery({
    queryKey: ["agent-pipeline-handoff", projectPath, repoKey, task.id],
    queryFn: () => getAgentPipelineHandoff(projectPath, repoKey, task.id),
    enabled: supported && !!plan,
    networkMode: "always", retry: false, refetchInterval: 5000, staleTime: 0,
  });
  const status = runtime.isPending ? "loading"
    : !supported || pipeline.isError || (plan && handoff.isError) ? "unavailable"
    : !pipeline.isFetchedAfterMount || (plan && !handoff.isFetchedAfterMount) ? "loading"
    : !plan || !handoff.data ? "missing"
    : testResult(props, plan, runs, handoff.data);
  const attempt = runs.find(run => run.stepId === "project-tests" && run.engine === "local_test");
  return <p role="status">
    {props.delivery && (status === "unavailable" || status === "missing")
      ? t("codeDelivery.testMissing") : t(`codeReview.roundEvidence.${status}`)}
    {(status === "passed" || status === "failed") && attempt &&
      <> · {t("codeReview.roundEvidence.attempt", { count: attempt.attempt })}</>}
  </p>;
}

function RoundCommands({ repoKey, path, runId }: Props) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const query = useQuery({
    queryKey: ["code-round-commands", repoKey, path, runId],
    queryFn: async () => {
      const run = (await listAgentRuns(repoKey)).find(item => item.id === runId && item.repoKey === repoKey
        && item.worktreePath && worktreePathKey(item.worktreePath) === worktreePathKey(path));
      // Do not keep the transcript, tool output, or any other turn in this query.
      return run?.toolActivities?.filter(item => item.category === "command_execution").map(item => ({
        id: item.id, command: item.detail || item.label, truncated: item.detailTruncated, exitCode: item.exitCode,
      })) ?? [];
    },
    // The store lists all runs in the repository. Read it only on demand, once per open round.
    enabled: expanded, staleTime: Infinity, gcTime: 0, networkMode: "always", retry: false,
  });
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{t("codeReview.roundEvidence.commands")}</summary>
    {query.isPending ? <p>{t("codeReview.roundEvidence.commandsLoading")}</p>
      : query.isError ? <p>{t("codeReview.roundEvidence.commandsUnavailable")}</p>
      : !query.data.length ? <p>{t("codeReview.roundEvidence.noCommands")}</p>
      : <ul>
      {query.data.map(item => <li key={item.id}>
        <code>{item.command}{item.truncated && "…"}</code> · {item.exitCode == null
          ? t("codeReview.roundEvidence.noExit") : t("agentsWorkspace.activity.exitCode", { code: item.exitCode })}
      </li>)}
    </ul>}
  </details>;
}

export function CodeRoundEvidence(props: Props) {
  const { task, repoKey, path, runId } = props;
  const { t } = useI18n();
  if (props.running) return null;
  return <div className="code-round-evidence">
    {task && runId && props.head && props.fingerprint && inCheckout(task, repoKey, path)
      ? <ProjectTests {...props} task={task} />
      : <p role="status">{t(!task ? "codeReview.roundEvidence.noTask" : runId ? "codeReview.roundEvidence.stale" : "codeReview.roundEvidence.missing")}</p>}
    {runId && <RoundCommands key={runId} {...props} />}
  </div>;
}
