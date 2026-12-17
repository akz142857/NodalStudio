import { useQuery } from "@tanstack/react-query";
import { getAgentPipelineHandoff, type PipelineHandoff, type PipelinePlan, type PipelineRun } from "../../platform/agent-pipeline";
import { matchesPipelineSubmission, pipelineProgress } from "./pipeline-progress";

export interface UsePipelineProgressInput {
  root: string;
  repo: string;
  taskId: string;
  taskRevision?: number;
  expectedTaskRevision?: number;
  submission?: PipelinePlan;
  runs: readonly PipelineRun[];
  verifyWorktree: boolean;
  planApproval?: boolean;
  waitingConfirm?: boolean;
  testConfigured?: boolean;
  reworkCount?: number;
}

/**
 * Two-layer progress hook (P0-05):
 * - Layer 1 (DB projection): derived immediately from SQLite `submission` + `runs` with zero Git scans.
 * - Layer 2 (worktree verification): triggered strictly on-demand via single-flight `getAgentPipelineHandoff`
 *   when `verifyWorktree` is enabled or `verifyNow()` is invoked (bypasses timestamp cache for external edits).
 */
export function usePipelineProgress({
  root,
  repo,
  taskId,
  taskRevision,
  expectedTaskRevision,
  submission,
  runs,
  verifyWorktree,
  planApproval,
  waitingConfirm,
  testConfigured,
  reworkCount,
}: UsePipelineProgressInput) {
  const latestRunStamp = runs.reduce((max, run) => Math.max(max, run.updatedAtMs), 0);
  const handoff = useQuery<PipelineHandoff | null>({
    queryKey: ["agent-pipeline-handoff", root, repo, taskId, submission?.planId ?? "", submission?.planVersion ?? 0, latestRunStamp],
    queryFn: () => getAgentPipelineHandoff(root, repo, taskId),
    enabled: verifyWorktree && Boolean(submission),
    staleTime: 30_000,
    retry: false,
    networkMode: "always",
  });

  const proof = verifyWorktree
    && !handoff.isError
    && handoff.data
    && (expectedTaskRevision === undefined || taskRevision === expectedTaskRevision)
    && (expectedTaskRevision === undefined || handoff.data.taskRevision === expectedTaskRevision)
    && matchesPipelineSubmission(submission, runs, handoff.data)
    ? handoff.data
    : undefined;

  const progress = pipelineProgress({
    submission,
    runs,
    handoff: proof,
    planApproval,
    waitingConfirm,
    testConfigured,
    reworkCount,
  });

  return {
    progress,
    proof,
    handoff,
    verifying: handoff.isFetching,
    verifyNow: () => handoff.refetch({ cancelRefetch: false }),
  };
}
