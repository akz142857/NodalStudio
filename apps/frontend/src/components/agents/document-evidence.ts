import { getAgentPipeline, getAgentPipelineHandoff, type PipelineHandoff } from "../../platform/agent-pipeline";
import { listAgentTasks } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import type { DocUpdate } from "../docs/handoff";
import { currentPipelineRuns, matchesPipelineSubmission } from "./pipeline-progress";
import { acceptanceRows, type Criterion } from "./task-acceptance";

// Pass only a single verified criterion. Never include the report body or the full task.
export function documentEvidence(
  projectPath: string,
  task: AgentTaskRecord,
  evidence: PipelineHandoff,
  row: Criterion,
): DocUpdate | undefined {
  if (
    row.state !== "pass" ||
    !row.run ||
    !row.step?.artifactId ||
    !evidence.goalVerified ||
    !["verified", "ready_for_pr"].includes(evidence.phase)
  )
    return;
  const { repoKey: repo, id, revision } = task;
  const { fingerprint, headCommit } = evidence.checkout;
  if (!fingerprint || !headCommit) return;
  const { index, text } = row;
  const runId = row.run.id;
  const artifactId = row.step.artifactId;
  const { planId, planVersion } = evidence;
  return {
    text,
    evidence: {
      repo,
      task: id,
      revision,
      fingerprint,
      summary:
        "✓ " + index + " · " + runId + " · HEAD " + headCommit.slice(0, 10) + " · " + fingerprint.slice(0, 12),
      async check() {
        const [tasks, board, proof] = await Promise.all([
          listAgentTasks(repo),
          getAgentPipeline(projectPath, repo, 0),
          getAgentPipelineHandoff(projectPath, repo, id),
        ]).catch(() => {
          throw new Error("changedEvidence");
        });
        const latest = tasks.find((item) => item.id === id && item.repoKey === repo);
        const plan = board.plans.find((item) => item.taskId === id && item.repoKey === repo);
        const runs = currentPipelineRuns(
          board.runs.filter((run) => run.planId === planId && run.planVersion === planVersion),
        );
        if (
          !latest ||
          latest.revision !== revision ||
          !proof ||
          proof.planId !== planId ||
          proof.planVersion !== planVersion ||
          !matchesPipelineSubmission(plan, runs, proof) ||
          !["verified", "ready_for_pr"].includes(proof.phase) ||
          !proof.goalVerified ||
          proof.checkout.fingerprint !== fingerprint ||
          proof.checkout.headCommit !== headCommit
        )
          throw new Error("changedEvidence");
        const item = acceptanceRows(latest, proof, runs)[index - 1];
        if (
          item?.state !== "pass" ||
          item.text !== text ||
          item.run?.id !== runId ||
          item.step?.artifactId !== artifactId
        )
          throw new Error("changedEvidence");
      },
    },
  };
}
