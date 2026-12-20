import type { PipelineHandoff, PipelineRun } from "../../platform/agent-pipeline";
import type {
  ApplicableBuild,
  CriterionEvidenceSummary,
  CriterionMethod,
  CriterionOwner,
  VerdictStatus,
} from "../../platform/delivery-evidence";
import type { AgentTaskRecord, PipelineCollaboration } from "../code-view/agents/agent-types";
import { worktreePathKey } from "./worktree-path-key";

export type Requirements = Pick<AgentTaskRecord, "goal" | "acceptanceCriteria">;
export type PipelineRevision = Requirements & { collaboration?: PipelineCollaboration | null };
type Step = PipelineHandoff["steps"][number];
type State = "unverified" | "expired" | "unavailable" | "fail" | "pass";

export interface Criterion {
  index: number;
  criterionId: string;
  definitionDigest?: string;
  text: string;
  state: State;
  verdictStatus?: VerdictStatus;
  method?: CriterionMethod;
  owner?: CriterionOwner;
  applicableBuild?: ApplicableBuild;
  requiredEvidenceTypes?: string[];
  missingEvidenceTypes?: string[];
  failureReasons?: string[];
  evidenceItems?: CriterionEvidenceSummary[];
  canRetest?: boolean;
  step?: Step;
  run?: PipelineRun;
}

const EXPLICIT_ID_BRACKET = /^\[([A-Za-z][A-Za-z0-9_-]{0,31})\]\s*(.*)$/;
const EXPLICIT_ID_COLON = /^([A-Za-z][A-Za-z0-9_-]*-[A-Za-z0-9_-]+)\s*[:：—]\s*(.*)$/;

function extractCriterionId(line: string, order: number, usedIds: Set<string>): string {
  const bracket = line.match(EXPLICIT_ID_BRACKET);
  const colon = !bracket ? line.match(EXPLICIT_ID_COLON) : null;
  const base = (bracket?.[1] ?? colon?.[1] ?? `AC-${String(order).padStart(2, "0")}`).toUpperCase();
  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function mapVerdictStatus(status: VerdictStatus): State {
  switch (status) {
    case "passed":
      return "pass";
    case "failed":
      return "fail";
    case "expired":
      return "expired";
    case "unavailable":
      return "unavailable";
    case "not_required":
    case "unconfigured":
    case "not_run":
      return "unverified";
  }
}

// Key every acceptance criterion by its stable criterionId (and frozen definitionDigest when
// provided by Rust's UnifiedDeliveryVerdict). Never rely on raw array-index lookups.
export function acceptanceRows(
  task: AgentTaskRecord,
  evidence?: PipelineHandoff | null,
  runs: readonly PipelineRun[] = [],
): Criterion[] {
  const criteria = (task.acceptanceCriteria ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (
    !criteria.length &&
    task.options?.autonomy === "L4" &&
    evidence?.repoKey === task.repoKey &&
    evidence.taskId === task.id &&
    evidence.taskRevision === task.revision &&
    evidence.taskGoal === task.goal
  ) {
    criteria.push(...evidence.criteria);
  } else if (task.options?.verification?.trim()) {
    criteria.push(task.options.verification);
  }

  const usedIds = new Set<string>();
  const rowsById = new Map<string, Criterion>();
  const orderToId = new Map<number, string>();
  const rows: Criterion[] = criteria.map((text, i) => {
    const order = i + 1;
    const criterionId = extractCriterionId(text, order, usedIds);
    const row: Criterion = {
      text,
      index: order,
      criterionId,
      state: "unverified",
    };
    rowsById.set(criterionId, row);
    orderToId.set(order, criterionId);
    return row;
  });

  if (!evidence || evidence.repoKey !== task.repoKey || evidence.taskId !== task.id) return rows;
  const { checkout, worktreePath, taskRevision, phase } = evidence;
  const stale =
    task.revision !== taskRevision ||
    phase === "stale" ||
    !worktreePath ||
    !task.deviceWorktreePath ||
    worktreePathKey(task.deviceWorktreePath) !== worktreePathKey(worktreePath) ||
    (evidence.taskGoal != null && evidence.taskGoal !== task.goal) ||
    (evidence.steps.some((step) => step.review) &&
      (criteria.length !== evidence.criteria.length ||
        criteria.some((text, i) => text !== evidence.criteria[i])));
  const blocked =
    !!checkout.issue ||
    !checkout.headCommit ||
    !checkout.fingerprint ||
    checkout.fingerprint === "unavailable" ||
    evidence.projectStatus === "environment";

  // Find latest independent review step/run once so details/documents remain accessible.
  const reviewMatch = (() => {
    for (const step of evidence.steps) {
      if (!step.artifactId || !step.review) continue;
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
      if (run) return { step, run };
    }
    return undefined;
  })();

  // Primary P3 path: adjudicate directly from Rust's UnifiedDeliveryVerdict keyed by stable criterionId.
  if (evidence.verdict && evidence.verdict.criteria.length > 0) {
    const verdictById = new Map(
      evidence.verdict.criteria.map((item) => [item.criterionId.toUpperCase(), item]),
    );
    for (const row of rows) {
      const verdictItem = verdictById.get(row.criterionId.toUpperCase());
      if (!verdictItem) {
        row.state = stale ? "expired" : blocked ? "unavailable" : "unverified";
        row.verdictStatus = stale ? "expired" : blocked ? "unavailable" : "not_run";
        continue;
      }
      const effectiveStatus: VerdictStatus = stale
        ? "expired"
        : blocked && verdictItem.status === "passed"
          ? "unavailable"
          : verdictItem.status;
      Object.assign(row, {
        definitionDigest: verdictItem.definitionDigest,
        method: verdictItem.method,
        owner: verdictItem.owner,
        applicableBuild: verdictItem.applicableBuild,
        requiredEvidenceTypes: verdictItem.requiredEvidenceTypes,
        missingEvidenceTypes: verdictItem.missingEvidenceTypes,
        failureReasons: verdictItem.failureReasons,
        evidenceItems: verdictItem.evidence,
        canRetest: verdictItem.canRetest,
        verdictStatus: effectiveStatus,
        state: mapVerdictStatus(effectiveStatus),
        ...(reviewMatch ? { step: reviewMatch.step, run: reviewMatch.run } : {}),
      });
    }
    return rows;
  }

  if (stale || blocked) {
    return rows.map((row) => ({
      ...row,
      state: stale ? "expired" : "unavailable",
    }));
  }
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
    const current =
      checkout.headCommit === review.headCommit && checkout.fingerprint === review.fingerprint;
    const rejected =
      step.state === "failed" && step.verdict === "REQUEST_CHANGES" && review.failed.length > 0;
    const partial = review.passed.length < criteria.length;
    const approved =
      step.verdict === "APPROVE" &&
      !review.failed.length &&
      ((step.state === "completed" && (!current || evidence.goalVerified || partial)) ||
        (step.state === "blocked" && partial));
    if (!rejected && !approved) continue;
    const numbers = [...review.failed, ...review.passed];
    if (
      new Set(numbers).size !== numbers.length ||
      !numbers.every((num) => Number.isSafeInteger(num) && orderToId.has(num))
    ) {
      continue;
    }
    const failures = new Set(review.failed);
    for (const num of numbers) {
      const id = orderToId.get(num);
      const row = id ? rowsById.get(id) : undefined;
      const state: State = !current ? "expired" : failures.has(num) ? "fail" : "pass";
      if (row && priority[state] > priority[row.state]) {
        Object.assign(row, { state, step, run });
      }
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
  criterionId?: string;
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
