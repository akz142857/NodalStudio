import type { PipelineHandoff, PipelineRun } from "../../platform/agent-pipeline";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { worktreePathKey } from "./worktree-path-key";

export type Requirements = Pick<AgentTaskRecord, "goal" | "acceptanceCriteria">;
type Step = PipelineHandoff["steps"][number];
type State = "unverified" | "expired" | "unavailable" | "fail" | "pass";
export interface Criterion {
  index: number;
  text: string;
  state: State;
  step?: Step;
  run?: PipelineRun;
}

// Match the one-based numbering in pipeline::resolve_policy, including duplicates.
// A paragraph or a checked Markdown box is never itself proof.
export function acceptanceRows(
  task: AgentTaskRecord,
  evidence?: PipelineHandoff | null,
  runs: readonly PipelineRun[] = [],
): Criterion[] {
  const criteria = (task.acceptanceCriteria ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const rows = criteria.map((text, i): Criterion => ({ text, index: i + 1, state: "unverified" }));
  if (!evidence || evidence.repoKey !== task.repoKey || evidence.taskId !== task.id) return rows;
  const { checkout, worktreePath, taskRevision, phase } = evidence;
  const stale =
    task.revision !== taskRevision ||
    phase === "stale" ||
    !worktreePath ||
    !task.deviceWorktreePath ||
    worktreePathKey(task.deviceWorktreePath) !== worktreePathKey(worktreePath) ||
    (evidence.taskGoal != null && evidence.taskGoal !== task.goal) ||
    (evidence.steps.some(step => step.review) && criteria.some((text, i) => text !== evidence.criteria[i]));
  const blocked =
    !!checkout.issue ||
    !checkout.headCommit ||
    !checkout.fingerprint ||
    checkout.fingerprint === "unavailable" ||
    evidence.projectStatus === "environment";
  if (stale || blocked) return rows.map((row) => ({ ...row, state: stale ? "expired" : "unavailable" }));
  if (phase === "cancelled" || evidence.taskCancelled) return rows;
  const priority = { unverified: 0, expired: 1, unavailable: 2, pass: 3, fail: 4 };
  for (const step of evidence.steps) {
    const review = step.review;
    if (!review || !step.artifactId) continue;
    const run = runs.find(
      (item) =>
        item.id === step.runId &&
        item.stepId === step.stepId &&
        item.planId === evidence.planId &&
        item.planVersion === evidence.planVersion &&
        item.state === step.state &&
        !item.writes &&
        item.engine !== "local_test",
    );
    if (!run) continue;
    const current = checkout.headCommit === review.headCommit && checkout.fingerprint === review.fingerprint;
    const failure = step.state === "failed" && step.verdict === "REQUEST_CHANGES";
    const success =
      step.state === "completed" && step.verdict === "APPROVE" && (!current || evidence.goalVerified === true);
    if (!failure && !success) continue;
    const indices = failure ? review.failed : review.passed;
    if (!indices.every((i) => Number.isSafeInteger(i) && i > 0 && i <= evidence.criteria.length)) continue;
    if (success && new Set(indices).size !== evidence.criteria.length) continue;
    for (const index of indices) {
      const row = rows[index - 1];
      const state = !current ? "expired" : failure ? "fail" : "pass";
      if (row && priority[state] > priority[row.state]) Object.assign(row, { state, step, run });
    }
  }
  return rows;
}

// Only carry identifiers across modes. Read the approved task again before sending.
export interface FailedCheck {
  repoKey: string;
  taskId: string;
  revision: number;
  index: number;
  path: string;
  runId: string;
  headCommit: string;
  fingerprint: string;
}

export function inCheckout(task: AgentTaskRecord, repoKey: string, path?: string | null) {
  return (
    task.repoKey === repoKey &&
    !!path &&
    !!task.deviceWorktreePath &&
    worktreePathKey(path) === worktreePathKey(task.deviceWorktreePath)
  );
}
