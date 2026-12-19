import { useMemo } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OrchestratorPlan } from "../../platform/agent-cli-driver";
import { listWorkspaceRecords, upsertWorkspaceRecord } from "../../platform/workspace-records";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import type { currentPipelineTasks } from "./pipeline-presence";
import { getAgentPipelineHandoff, type PipelineHandoff } from "../../platform/agent-pipeline";
import {
  evaluateAgentTaskArchive,
  saveAgentTaskArchiveChoice,
  type ArchiveEvaluation,
} from "../../platform/delivery-evidence";
import type { LeadRequest } from "../../platform/lead-execution";
import { acceptanceRows } from "./task-acceptance";
import { canEditPipelineRevision, matchesPipelineSubmission } from "./pipeline-progress";

type Replacement = { id: string; revision: number };
type Choice = { token: string; archived: boolean; replacement?: Replacement };
type Entry = { token: string; reason?: "manual" | "cancelled" | "replaced"; replacement?: Replacement; candidates?: AgentTaskRecord[] };
type Submissions = ReturnType<typeof currentPipelineTasks>;

export function archiveEntry(
  task: AgentTaskRecord, execution: ReturnType<Submissions["get"]>, plan: OrchestratorPlan | undefined,
  planningError: boolean, choice?: Choice,
): Entry | undefined {
  const { submission, runs = [] } = execution ?? {};
  // Queued dependants of a failed prerequisite cannot run. Independent work,
  // approval requests and interrupted workers must remain visible.
  if (!canEditPipelineRevision(runs, plan) || plan?.status === "interrupted") return;
  const differentPlan = plan && (plan.id !== submission?.planId || plan.version !== submission?.planVersion);
  if (differentPlan && plan.status !== "blocked") return;
  const planningBlocked = differentPlan || planningError;
  if (!planningBlocked && !submission?.taskCancelled && task.stage !== "done"
    && !runs.some(run => ["failed", "blocked", "cancelled"].includes(run.state))) return;

  // A restore pins just this attempt. A new revision or retry gets a fresh decision.
  const token = JSON.stringify([task.revision, submission?.planId, submission?.planVersion,
    differentPlan ? [plan.id, plan.version] : null, planningError, runs.map(run => run.id).sort()]);
  if (choice?.token === token) return { token, reason: choice.archived ? "manual" : undefined,
    replacement: choice.archived ? undefined : choice.replacement };
  return { token, reason: submission?.taskCancelled && !planningBlocked ? "cancelled" : undefined };
}

// Compare the original contract, including duplicate checks, extra verification
// and Lead AC identifiers. Titles and "related failure" links carry no authority.
export function coversOriginal(old: AgentTaskRecord, next: AgentTaskRecord) {
  if (old.id === next.id || old.repoKey !== next.repoKey || next.isWorktreeSnapshot
    || !old.goal.trim() || old.goal !== next.goal || !old.acceptanceCriteria.trim()) return false;
  const available = acceptanceRows(next).map(row => row.text);
  return acceptanceRows(old).every(row => {
    const index = available.indexOf(row.text);
    if (index < 0) return false;
    available.splice(index, 1);
    return true;
  });
}

export function verifiedReplacement(
  entry: Entry,
  old: AgentTaskRecord,
  next: AgentTaskRecord,
  execution: ReturnType<Submissions["get"]>,
  proof?: PipelineHandoff | null,
  backendEval?: ArchiveEvaluation | null,
) {
  if (entry.replacement?.id !== next.id || entry.replacement.revision !== next.revision
    || !coversOriginal(old, next) || !execution || execution.submission.paused || execution.submission.taskCancelled
    || !proof?.goalVerified || proof.taskGoal !== next.goal || !["verified", "ready_for_pr"].includes(proof.phase)
    || proof.projectStatus !== "passed" || !matchesPipelineSubmission(execution.submission, execution.runs, proof)) return false;
  // Legacy proofs without a Rust UnifiedDeliveryVerdict MUST NEVER auto-archive,
  // and the verdict fingerprint must match the live checkout fingerprint.
  if (!proof.verdict
    || !proof.verdict.canAutoArchive
    || proof.verdict.legacyRecordNeedsReverification
    || proof.verdict.currentFingerprint !== proof.checkout.fingerprint
    || (proof.checkout.headCommit != null
      && proof.verdict.currentHeadCommit != null
      && proof.verdict.currentHeadCommit !== proof.checkout.headCommit)) {
    return false;
  }
  if (backendEval !== undefined) {
    if (!backendEval?.eligible
      || backendEval.verdictDigest !== proof.verdict.verdictDigest
      || backendEval.replacementFingerprint !== proof.verdict.currentFingerprint) {
      return false;
    }
  }
  const rows = acceptanceRows(next, proof, execution.runs);
  return rows.length > 0 && rows.every(row => row.state === "pass");
}

async function readChoices(repoKey: string) {
  const choices = new Map<string, Choice>();
  for (const record of await listWorkspaceRecords("agent_task_archive", repoKey)) {
    try {
      const value: unknown = JSON.parse(record.payloadJson);
      if (value && typeof value === "object" && "token" in value && "archived" in value
        && typeof value.token === "string" && typeof value.archived === "boolean") {
        const link = "replacement" in value ? value.replacement : undefined;
        const replacement = link && typeof link === "object" && "id" in link && typeof link.id === "string"
          && "revision" in link && typeof link.revision === "number" ? { id: link.id, revision: link.revision } : undefined;
        choices.set(record.recordKey, { token: value.token, archived: value.archived, replacement });
      }
    } catch { /* Ignore malformed preferences without losing other tasks. */ }
  }
  return choices;
}

export function usePipelineArchive(
  repoKey: string, enabled: boolean, tasks: readonly AgentTaskRecord[], submissions: Submissions,
  plans: ReadonlyMap<string, OrchestratorPlan>, decisions: ReadonlyMap<string, unknown>,
  planning: readonly string[], errors: Readonly<Record<string, string>>,
  root: string, requests?: readonly LeadRequest[],
) {
  const client = useQueryClient();
  const key = ["agent-task-archive", repoKey] as const;
  const choices = useQuery({
    queryKey: key, queryFn: () => readChoices(repoKey), enabled, networkMode: "always", retry: false,
  });
  const eligible = useMemo(() => {
    const result = new Map<string, Entry>();
    if (!enabled || !choices.data || choices.isError) return result;
    const unavailable = (task: AgentTaskRecord) => decisions.has(task.id) || planning.includes(repoKey + ":" + task.id)
      || requests?.some(row => row.taskId === task.id && row.taskRevision === task.revision
        && row.state !== "queued" && row.state !== "blocked");
    for (const task of tasks) {
      if (task.repoKey !== repoKey || task.isWorktreeSnapshot || unavailable(task)) continue;
      const execution = submissions.get(task.id);
      const blocked = !!errors[repoKey + ":" + task.id] || !!requests?.some(row => row.taskId === task.id
        && row.taskRevision === task.revision && row.state === "blocked");
      const entry = archiveEntry(task, execution, plans.get(task.id), blocked, choices.data.get(task.id));
      if (!entry) continue;
      if (!entry.reason && task.stage !== "done" && !execution?.submission.paused && !execution?.submission.taskCancelled
        && (blocked || execution?.runs.some(run => run.state === "failed" || run.state === "blocked"))) {
        entry.candidates = tasks.filter(next => coversOriginal(task, next) && !unavailable(next));
      }
      result.set(task.id, entry);
    }
    return result;
  }, [enabled, repoKey, tasks, submissions, plans, decisions, planning, errors, choices.data, choices.isError, requests]);

  const links = useMemo(() => tasks.flatMap(old => {
    const entry = eligible.get(old.id);
    const next = entry?.candidates?.find(task => task.id === entry.replacement?.id && task.revision === entry.replacement.revision);
    if (!entry || !next || errors[repoKey + ":" + next.id]
      || requests?.some(row => row.taskId === next.id && row.taskRevision === next.revision && row.state !== "queued")) return [];
    const execution = submissions.get(next.id);
    const plan = plans.get(next.id);
    if (!execution?.runs.length || execution.runs.some(run => run.state !== "completed")
      || (plan && (plan.id !== execution.submission.planId || plan.version !== execution.submission.planVersion
        || plan.status === "blocked" || plan.status === "interrupted"))) return [];
    return [{ old, entry, next, execution }];
  }), [eligible, errors, plans, repoKey, requests, submissions, tasks]);
  const targets = useMemo(() => [...new Set(links.map(link => link.next.id))], [links]);
  const proofs = useQueries({ queries: targets.map(id => ({
    queryKey: ["agent-pipeline-handoff", root, repoKey, id],
    queryFn: () => getAgentPipelineHandoff(root, repoKey, id),
    refetchInterval: 10000, retry: false, networkMode: "always" as const,
  })), combine: queries => queries.map(query => query.isSuccess ? query.data : null) });
  // Rust backend adjudication is the sole authority for automatic replacement archiving.
  // Any re-read error, stale fingerprint, or unverified/legacy verdict revokes auto-archive.
  const archiveEvaluations = useQueries({
    queries: links.map(({ old, next }) => {
      const proof = proofs[targets.indexOf(next.id)];
      const digest = proof?.verdict?.verdictDigest ?? "missing";
      return {
        queryKey: ["agent-task-archive-eval", root, repoKey, old.id, old.revision, next.id, next.revision, digest],
        queryFn: () => evaluateAgentTaskArchive(root, repoKey, old.id, next.id),
        enabled: Boolean(root && proof?.verdict?.canAutoArchive && !proof.verdict.legacyRecordNeedsReverification),
        refetchInterval: 10000,
        retry: false,
        networkMode: "always" as const,
      };
    }),
    combine: queries => queries.map(query => (query.isSuccess ? query.data : null)),
  });
  // Recompute on evidence changes. Never turn an automatic decision into a
  // permanent manual hide. A stale checkout or failed refresh brings it back.
  const entries = useMemo(() => {
    if (!links.length) return eligible;
    const result = new Map(eligible);
    links.forEach(({ old, entry, next, execution }, idx) => {
      const proof = proofs[targets.indexOf(next.id)];
      const backendEval = archiveEvaluations[idx] ?? null;
      if (verifiedReplacement(entry, old, next, execution, proof, backendEval)) {
        result.set(old.id, { ...entry, reason: "replaced" });
      }
    });
    return result;
  }, [archiveEvaluations, eligible, links, proofs, targets]);

  const save = useMutation({
    networkMode: "always",
    mutationFn: async ({ id, choice, syncBackend }: { id: string; choice: Choice; syncBackend?: "keep_open" | "restore" }) => {
      // Manual hide (choice.archived === true) stays an independent workspace preference so
      // users can manually hide tasks without bypassing Rust auto-archive adjudication.
      if (root && syncBackend) {
        try {
          await saveAgentTaskArchiveChoice(root, repoKey, id, syncBackend, null, null);
        } catch {
          // Keep manual restore/keep-open non-blocking if no backend archive row exists.
        }
      }
      await upsertWorkspaceRecord({ entityType: "agent_task_archive", scopeKey: repoKey,
        recordKey: id, payloadJson: JSON.stringify(choice) });
    },
    onSuccess: async (_, { id, choice }) => {
      await client.cancelQueries({ queryKey: key });
      client.setQueryData<Map<string, Choice>>(key, old => new Map(old).set(id, choice));
    },
  });
  return {
    entries, pending: save.isPending, readError: choices.isError, saveError: save.isError,
    retry: choices.refetch,
    replace(id: string, target: string) {
      const entry = entries.get(id);
      const next = entry?.candidates?.find(item => item.id === target);
      if (!entry || save.isPending || (target && !next)) return;
      save.mutate({ id, choice: { token: entry.token, archived: false,
        replacement: next && { id: next.id, revision: next.revision } } });
    },
    setArchived(id: string, archived: boolean) {
      const entry = entries.get(id);
      if (entry && !save.isPending) {
        save.mutate({
          id,
          choice: { token: entry.token, archived },
          syncBackend: archived ? undefined : (entry.reason === "replaced" ? "keep_open" : "restore"),
        });
      }
    },
  };
}
