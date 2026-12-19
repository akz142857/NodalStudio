import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
import { readPipelineResult, isPipelineImplementation, type PipelineHandoff, type PipelinePlan, type PipelineRun } from "../../platform/agent-pipeline";

export function reviewChangesRequested(run: PipelineRun, verdict?: string | null) {
  if (run.state !== "failed" || run.writes || run.engine === "local_test") return false;
  const result = readPipelineResult(run);
  return result?.executionStatus !== "failed" && (result?.specialistVerdict ?? verdict) === "REQUEST_CHANGES";
}

// Only forward the explicit, bounded correction summary from the redacted handoff.
export function reviewFinding(detail?: string | null) {
  return detail?.split(/\r?\n/).reverse().find(line => line.trimStart().startsWith("REWORK:"))
    ?.trimStart().slice("REWORK:".length).trim().slice(0, 480) || undefined;
}

export const pipelineStages = ["plan", "build", "check", "deliver"] as const;
export type PipelineStage = typeof pipelineStages[number];

export function pipelineDetailScope(repoKey: string, taskId: string, plan?: PipelinePlan) {
  return JSON.stringify([repoKey, taskId, plan?.planId, plan?.planVersion]);
}

export function currentPipelineRuns(runs: readonly PipelineRun[]) {
  const attempts = new Map<string, PipelineRun>();
  for (const run of runs) {
    const key = `${run.planId}:${run.planVersion}:${run.stepId}`;
    const previous = attempts.get(key);
    if (!previous || run.attempt > previous.attempt) attempts.set(key, run);
  }
  return [...attempts.values()];
}

// A rejected implementation may leave its dependent checks queued indefinitely.
// Only allow edits if every waiting step is provably blocked on that terminal failure.
export function canEditPipelineRevision(
  runs: readonly PipelineRun[],
  plan?: { id: string; version?: number; steps: readonly { id: string; dependsOn: readonly string[] }[] } | null,
) {
  const blocked = new Set(runs.filter(run => ["failed", "blocked", "cancelled"].includes(run.state)).map(run => run.stepId));
  const pending = runs.filter(run => run.state !== "completed" && !blocked.has(run.stepId));
  if (!pending.length) return true;
  if (plan?.version == null || !blocked.size || runs.some(run => run.planId !== plan.id || run.planVersion !== plan.version)
    || pending.some(run => run.state !== "queued")) return false;
  const dependencies = new Map(plan.steps.map(step => [step.id, step.dependsOn]));
  // Runtime recovery prerequisites are outside the original task graph.
  if (blocked.has("nodal-dependencies")) {
    for (const id of ["project-baseline", "project-tests"]) {
      if (pending.some(run => run.stepId === id)) blocked.add(id);
    }
  }
  if (blocked.has("project-baseline")) return true;
  if (blocked.has("nodal-replan")) {
    for (const run of pending) if (isPipelineImplementation(run)) blocked.add(run.stepId);
  }
  for (let size = 0; size !== blocked.size;) {
    size = blocked.size;
    for (const { stepId } of pending) {
      if (dependencies.get(stepId)?.some(id => blocked.has(id))) blocked.add(stepId);
    }
  }
  return pending.every(run => blocked.has(run.stepId));
}

export function checkoutIssue(value: PipelineHandoff) {
  return value.checkout.issue ?? (value.checkout.fingerprint === "unavailable" ? "unreadable" : null);
}

export function matchesPipelineSubmission(
  submission: PipelinePlan | undefined, current: readonly PipelineRun[], value: PipelineHandoff,
) {
  if (!submission || value.planId !== submission.planId || value.planVersion !== submission.planVersion) return false;
  const verified = value.phase === "ready_for_pr" || value.phase === "verified";
  if (verified && (checkoutIssue(value) || !current.length || value.steps.length !== current.length)) return false;
  const attempts = new Map(current.map(run => [run.stepId, run]));
  if (new Set(value.steps.map(step => step.stepId)).size !== value.steps.length) return false;
  return value.steps.every(step => {
    const run = attempts.get(step.stepId);
    return run?.id === step.runId && run.state === step.state && (!verified || run.state === "completed");
  });
}

export type ProgressSource = "db_recorded" | "worktree_verified";

export function pipelineProgress({
  submission, runs, handoff, planning, planApproval, humanQuestion, planningBlocked, linkedPr, done, loading, unavailable,
  waitingConfirm, reworkCount,
}: {
  submission?: PipelinePlan;
  runs: readonly PipelineRun[];
  handoff?: PipelineHandoff | null;
  planning?: boolean;
  planApproval?: boolean;
  humanQuestion?: boolean;
  planningBlocked?: boolean;
  linkedPr?: boolean;
  done?: boolean;
  loading?: boolean;
  unavailable?: boolean;
  waitingConfirm?: boolean;
  testConfigured?: boolean;
  reworkCount?: number;
}) {
  const active = runs.filter(run => run.state === "running" || run.state === "claimed");
  const approval = runs.find(run => run.state === "awaiting_approval");
  const interrupted = runs.find(run => run.state === "interrupted" && !run.recoveredAtMs);
  const problem = runs.find(run => run.state === "failed") ?? runs.find(run => run.state === "blocked")
    ?? runs.find(run => run.state === "cancelled" || run.state === "interrupted");
  const work = approval ?? interrupted ?? problem ?? active.find(isPipelineImplementation) ?? active[0]
    ?? runs.find(run => isPipelineImplementation(run) && run.state === "queued") ?? runs.find(run => run.state === "queued");
  const stage: PipelineStage = work && isPipelineImplementation(work) ? "build" : "check";
  const hasFailedCheckOrRework = (reworkCount ?? 0) > 0
    || runs.some(run => !isPipelineImplementation(run) && run.state === "failed");
  const returnedToDeveloper = hasFailedCheckOrRework
    && (active.some(run => isPipelineImplementation(run) && run.attempt > 1)
      || runs.some(run => isPipelineImplementation(run) && run.attempt > 1 && run.state === "queued"));

  if (done) return { stage: "deliver", status: "finished", tone: "success", source: "db_recorded" } as const;
  if (waitingConfirm) return { stage: "plan", status: "waitingConfirm", tone: "warning", source: "db_recorded" } as const;
  if (planApproval) return { stage: "plan", status: "planApproval", tone: "warning", source: "db_recorded" } as const;
  if (humanQuestion) return { stage: "plan", status: "question", tone: "warning", source: "db_recorded" } as const;
  if (planning && (!submission || (problem && problem.state !== "cancelled"))) return { stage: "plan", status: "planning", tone: "active", source: "db_recorded" } as const;
  if (planningBlocked) return { stage: "plan", status: "planningBlocked", tone: "danger", source: "db_recorded" } as const;
  if (unavailable) return { stage: "plan", status: "unavailable", tone: "warning", source: "db_recorded" } as const;
  if (!submission && linkedPr) return { stage: "deliver", status: "pullRequest", tone: "active", source: "db_recorded" } as const;
  if (!submission) return loading
    ? { stage: "plan", status: "loading", tone: "neutral", source: "db_recorded" } as const
    : { stage: "plan", status: "new", tone: "neutral", source: "db_recorded" } as const;
  if (approval) return { stage: isPipelineImplementation(approval) ? "plan" : stage, status: "approval", tone: "warning", source: "db_recorded" } as const;
  if (interrupted) return { stage, status: "interrupted", tone: "warning", source: "db_recorded" } as const;
  if (returnedToDeveloper && (!problem || problem.state === "failed")) {
    return { stage: "build", status: "failedReturned", tone: "warning", source: "db_recorded" } as const;
  }
  if (problem) {
    if (problem.state === "failed") {
      const failedClassification = problem.engine === "local_test"
        ? (readPipelineResult(problem)?.verification?.classification
          ?? (handoff?.projectStatus === "regression" ? "regression" : undefined))
        : undefined;
      if (failedClassification === "regression") {
        return {
          stage: "check",
          status: "regression",
          tone: "danger",
          source: handoff?.projectStatus === "regression" ? "worktree_verified" : "db_recorded",
        } as const;
      }
      const verdict = handoff?.steps.find(step => step.runId === problem.id)?.verdict;
      return { stage, status: "rework", tone: reviewChangesRequested(problem, verdict) ? "warning" : "danger", source: "db_recorded" } as const;
    }
    if (problem.state === "cancelled") return { stage, status: "cancelled", tone: "neutral", source: "db_recorded" } as const;
    if (problem.state === "interrupted") return { stage, status: "recovered", tone: "warning", source: "db_recorded" } as const;
    return { stage, status: "blocked", tone: "danger", source: "db_recorded" } as const;
  }
  if (active.some(run => run.stepId === "project-baseline")) return { stage: "check", status: "baseline", tone: "active", source: "db_recorded" } as const;
  if (active.length) return { stage, status: stage === "build" ? "building" : "checking", tone: "active", source: "db_recorded" } as const;
  if (submission.paused && runs.some(run => run.state === "queued")) {
    return { stage, status: "paused", tone: "warning", source: "db_recorded" } as const;
  }
  if (work) return { stage, status: "queued", tone: "neutral", source: "db_recorded" } as const;
  if (handoff?.phase === "stale") return { stage: "check", status: "stale", tone: "warning", source: "worktree_verified" } as const;
  if (runs.some(run => readPipelineResult(run)?.verification?.classification === "existing")) return { stage: "check", status: "existing", tone: "warning", source: "db_recorded" } as const;
  if (handoff?.phase === "blocked") return { stage: "check", status: "blocked", tone: "warning", source: "worktree_verified" } as const;
  if (linkedPr) return { stage: "deliver", status: "pullRequest", tone: "active", source: "db_recorded" } as const;

  if (handoff?.verdict) {
    const { verdict } = handoff;
    const reason = verdict.blockingReasons[0];
    if (verdict.legacyRecordNeedsReverification) {
      return { stage: "check", status: "blocked", tone: "warning", source: "worktree_verified", reason } as const;
    }
    if (verdict.overallStatus === "expired") {
      return { stage: "check", status: "stale", tone: "warning", source: "worktree_verified", reason } as const;
    }
    if (verdict.overallStatus === "failed") {
      return { stage: "check", status: "rework", tone: "danger", source: "worktree_verified", reason } as const;
    }
    if (verdict.overallStatus === "unavailable") {
      return { stage: "check", status: "blocked", tone: "warning", source: "worktree_verified", reason } as const;
    }
    if (verdict.overallStatus === "not_run" || verdict.overallStatus === "unconfigured") {
      const awaitingHuman = verdict.dimensions.some(
        d => d.dimension === "human_experience" && d.status === "not_run",
      );
      return {
        stage: "check",
        status: awaitingHuman ? "results" : "blocked",
        tone: "warning",
        source: "worktree_verified",
        reason,
      } as const;
    }
    if (verdict.overallStatus === "passed") {
      if (handoff.phase === "ready_for_pr" && verdict.canCreatePr) {
        return { stage: "deliver", status: "draft", tone: "success", source: "worktree_verified" } as const;
      }
      if (handoff.phase === "verified" || handoff.phase === "ready_for_pr") {
        // Always follow the task's runtime test configuration rather than later project-level setting edits.
        const testsUnconfigured = handoff.projectStatus === "unconfigured" || !handoff.localTestRequired;
        if (testsUnconfigured) {
          return { stage: "deliver", status: "verifiedNoTests", tone: "success", source: "worktree_verified" } as const;
        }
        return { stage: "deliver", status: "verified", tone: "success", source: "worktree_verified" } as const;
      }
    }
  } else if (handoff?.phase === "ready_for_pr" || handoff?.phase === "verified") {
    // Legacy handoff without a Rust UnifiedDeliveryVerdict stays read-only and never shows new-version success.
    return {
      stage: "deliver",
      status: "results",
      tone: "neutral",
      source: "worktree_verified",
      reason: "legacy_reverification_required",
    } as const;
  }

  if (runs.length && runs.every(run => run.state === "completed")) {
    // Without a live worktree UnifiedDeliveryVerdict, DB-only history stays read-only ("results") rather than success.
    return { stage: "deliver", status: "results", tone: "neutral", source: "db_recorded" } as const;
  }
  return { stage: "plan", status: "queued", tone: "neutral", source: "db_recorded" } as const;
}

// The scheduler may append a prerequisite (such as project-tests) after its reviewer.
// Keep independent steps in plan order, and tolerate incomplete plans from older clients.
export function orderedPipelineRuns(
  runs: readonly PipelineRun[],
  plan: readonly { id: string; dependsOn: readonly string[] }[],
  evidence: readonly { stepId: string }[] = [],
) {
  const pending = new Map(runs.map(run => [run.stepId, run]));
  const dependencies = new Map(plan.map(step => [step.id, step.dependsOn]));
  const started = runs.filter(run => run.startedAtMs != null)
    .sort((a, b) => a.startedAtMs! - b.startedAtMs!);
  const order = new Set(["nodal-dependencies", "project-baseline", "nodal-replan", ...plan.map(step => step.id), ...started.map(run => run.stepId),
    ...evidence.map(step => step.stepId), ...pending.keys()]);
  return orderByDependencies(pending, dependencies, order);
}

// The scheduler binds project tests to the reviewer for dependency tracking.
// Expose the actual executor and order without changing the approved snapshot.
export function orderedPlanSteps(plan: OrchestratorPlan) {
  const steps = plan.steps.map(step => {
    const localTest = !!plan.background && step.id === "project-tests" && step.mode === "verify";
    return { ...step, localTest, crossEngine: !localTest && step.crossEngine };
  });
  return orderByDependencies(new Map(steps.map(step => [step.id, step])),
    new Map(steps.map(step => [step.id, step.dependsOn])), new Set(steps.map(step => step.id)));
}

function orderByDependencies<T>(pending: Map<string, T>, dependencies: ReadonlyMap<string, readonly string[]>, order: Set<string>) {
  const ordered: T[] = [];
  while (pending.size) {
    const id = [...order].find(id => pending.has(id) && !dependencies.get(id)?.some(dep => pending.has(dep)));
    if (!id) break;
    ordered.push(pending.get(id)!);
    pending.delete(id);
  }
  return [...ordered, ...pending.values()];
}
