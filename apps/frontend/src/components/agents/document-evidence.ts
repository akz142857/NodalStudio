import { getAgentPipeline, getAgentPipelineHandoff, type PipelineHandoff } from "../../platform/agent-pipeline";
import { verifyAgentDocsWriteback } from "../../platform/delivery-evidence";
import { listAgentTasks } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import type { DocUpdate } from "../docs/handoff";
import { currentPipelineRuns, matchesPipelineSubmission } from "./pipeline-progress";
import { acceptanceRows, type Criterion } from "./task-acceptance";

function projectTestsEligibleForDocs(evidence: PipelineHandoff): boolean {
  // Legacy proofs without a Rust UnifiedDeliveryVerdict cannot write back as new-version passes.
  if (!evidence.verdict) return false;
  return evidence.verdict.canWritebackDocs && !evidence.verdict.legacyRecordNeedsReverification;
}

// Pass only a single verified criterion keyed by stable criterionId + definitionDigest.
// Never include the report body, never map by array subscript, and always re-verify live backend state.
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
    !["verified", "ready_for_pr"].includes(evidence.phase) ||
    !projectTestsEligibleForDocs(evidence)
  )
    return;
  const { repoKey: repo, id, revision } = task;
  const { fingerprint, headCommit } = evidence.checkout;
  if (!fingerprint || !headCommit) return;
  const { criterionId, definitionDigest, text } = row;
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
        "✓ " + criterionId + " · " + runId + " · HEAD " + headCommit.slice(0, 10) + " · " + fingerprint.slice(0, 12),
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
          !projectTestsEligibleForDocs(proof) ||
          proof.checkout.fingerprint !== fingerprint ||
          proof.checkout.headCommit !== headCommit
        )
          throw new Error("changedEvidence");

        // Match strictly by stable criterionId (+ definitionDigest when frozen), never by array subscript.
        const item = acceptanceRows(latest, proof, runs).find(
          (candidate) =>
            candidate.criterionId === criterionId &&
            (!definitionDigest || !candidate.definitionDigest || candidate.definitionDigest === definitionDigest),
        );
        if (
          item?.state !== "pass" ||
          item.text !== text ||
          item.run?.id !== runId ||
          item.step?.artifactId !== artifactId
        )
          throw new Error("changedEvidence");

        // Mandatory backend live re-verification gate (never allow Docs writeback without Rust verdict).
        if (!proof.verdict) {
          throw new Error("changedEvidence");
        }
        const gate = await verifyAgentDocsWriteback(
          projectPath,
          repo,
          id,
          [{ criterionId, definitionDigest: definitionDigest ?? item.definitionDigest ?? "" }],
          fingerprint,
        ).catch(() => {
          throw new Error("changedEvidence");
        });
        if (!gate.allowed || gate.currentFingerprint !== fingerprint) {
          throw new Error("changedEvidence");
        }
      },
    },
  };
}
