import { useContext, useLayoutEffect, useRef } from "react";
import { useI18n } from "../../i18n";
import { execution, type LeadEvidenceSpan } from "../../platform/lead-execution";
import { inspectAgentPipelineRecovery, updateAgentPipeline } from "../../platform/agent-pipeline";
import { NATIVE_TOOL_LABELS, type PipelineEngine, type ReviewEngine } from "../../platform/agent-engine-registry";
import type { PipelineCollaboration } from "../code-view/agents/agent-types";
import { DocsContext } from "../docs/handoff";
import { LeadExecution, type Project } from "./lead-execution-context";
import { segmentUserMessage, type ConfirmationReason } from "./lead-action";
import type { Discussion, DiscussionTurn } from "./lead-discussion";
import { busyProposal, currentProposal, ensureLocalRequirementSnapshot, latestProposal, queuedProposal, reviewerFor, verifiedProposal, type Proposal, type ProposalAgent } from "./lead-proposal";
import { checkProposalDocument } from "./proposal-document";
import { currentPipelineRuns, reviewChangesRequested } from "./pipeline-progress";
import { formatCollaborationSummary, resolveTeamAndBudgetFromHistory } from "./pipeline-team";
import { buildChatTerms, useLeadIntent } from "./useLeadIntent";

type Intent = {
  id: string;
  intentId: string;
  requestId: string;
  topic: string;
  plan: string;
  project: Project;
  author: ProposalAgent;
  policy: number;
  submitting: boolean;
  standalone: boolean;
  previous: string | null;
  collaboration?: PipelineCollaboration | null;
  budget?: number | null;
  evidenceSpan?: LeadEvidenceSpan | null;
  confirmationReasons: readonly ConfirmationReason[];
};

async function previewChatExecution(
  store: Discussion,
  plan: Proposal,
  intent: Intent,
  docs: React.ContextType<typeof DocsContext>,
  live: () => boolean,
) {
  const { project } = intent;
  function check() {
    if (!live() || !project.current() || store.snapshot().saveFailed || !store.isCurrent(plan)
      || !store.snapshot().proposals.includes(plan)) throw new Error("lead_changed");
  }
  await store.save();
  check();
  if (!plan.digest || !await verifiedProposal(plan)) throw new Error("invalid");
  const requirementSnapshot = await ensureLocalRequirementSnapshot(plan, store.snapshot().turns);
  const terms = buildChatTerms({
    turnId: intent.id,
    intentId: intent.intentId,
    plan,
    project,
    policy: intent.policy,
    standalone: intent.standalone,
    previous: intent.previous,
    requestId: intent.requestId,
    collaboration: intent.collaboration,
    budget: intent.budget,
    requirementDigest: plan.requirementDigest ?? null,
    requirementSnapshot,
    evidenceSpan: intent.evidenceSpan,
  });
  const api = execution(project.root, project.repo, plan.id);
  async function verify() {
    if (plan.document) {
      if (!docs?.session || docs.repo !== project.repo) throw new Error("access");
      await checkProposalDocument(plan, docs.session, project.root);
    }
    check();
  }
  await verify();
  const preview = await api.preview(terms);
  await verify();
  return { terms, files: preview?.files ?? null };
}

export function useChatExecution(store: Discussion, author: ProposalAgent | undefined,
  engines: ReviewEngine[], enabled: boolean, choices: Record<string, ReviewEngine>) {
  const project = useContext(LeadExecution);
  const docs = useContext(DocsContext);
  const { t } = useI18n();
  const leadIntent = useLeadIntent(store, project, docs);
  // Only live, completed CLI calls can dispatch. Restoring a discussion never
  // recreates these capabilities, even if a response contains valid JSON.
  const active = useRef(new Map<string, Intent>());
  const live = useRef({ project, author, enabled, engines });
  useLayoutEffect(() => {
    live.current = { project, author, enabled, engines };
  });
  useLayoutEffect(() => {
    const intents = active.current;
    return () => {
      intents.clear();
      live.current.enabled = false;
    };
  }, [store]);

  async function run(turn: DiscussionTurn) {
    const { id, topic } = turn;
    const prior = project?.pipeline.leadRequests?.find(row => row.topic === topic);
    const task = prior && project?.tasks.get(prior.taskId);
    const state = store.snapshot();
    const last = latestProposal(state.proposals, topic);
    const reviewedRevision = !turn.standalone && last?.status === "passed" && last.author.tool === turn.tool && last.author.model === turn.model
      && currentProposal(last, state.proposals, state.turns.filter(item => item.id !== id)) ? last.revision : undefined;
    const policy = project?.pipeline.policy?.revision;
    const initialSteps = prior?.plan && project ? currentPipelineRuns(project.pipeline.runs.filter(
      run => run.planId === prior.plan && run.planVersion === prior.version,
    )) : [];
    const canReplacePrevious = prior?.state === "frozen" && !turn.standalone;
    const call = await store.run(id, {
      reviewedRevision,
      level: project?.level,
      canExecute: !!project && policy !== undefined && (!prior || canReplacePrevious),
      canReplacePrevious,
      // Keep local_test visible to Lead context so progress summaries reflect project tests.
      steps: initialSteps.map(step => ({
        stepId: step.stepId,
        state: step.state,
        writes: step.writes,
        changesRequested: step.engine !== "local_test" ? reviewChangesRequested(step) : false,
      })),
      task: prior && {
        state: prior.state,
        revision: prior.revision,
        taskRevision: prior.taskRevision,
        title: task?.title,
        stage: task?.stage,
        waitingApproval: !!project?.approvals.has(prior.taskId),
      },
    });
    if (!call) return;
    await store.save();
    const now = store.snapshot();
    const latest = now.turns.filter(item => item.topic === topic).at(-1);
    if (latest?.id !== id || latest.status !== "done" || now.saveFailed) return;
    const evaluation = store.evaluationFor(id);
    const answer = (text: string) => store.notice(id, text);
    const current = live.current;
    if (!current.enabled || !current.author || current.author.tool !== turn.tool || current.author.model !== turn.model) {
      return answer(t("lead.startUnavailable"));
    }
    const reviewer = choices[topic] ?? last?.reviewer.tool ?? turn.tool;
    function draft() {
      if (!current.author || !current.engines.includes(reviewer)) return;
      return store.propose(topic, current.author, reviewerFor(reviewer, current.author));
    }
    if (call.tool === "review_plan") {
      if (!draft()) answer(t("proposal.agentChanged"));
      return;
    }
    const target = current.project;
    if (!target || !project || policy === undefined || !target.current() || target.repo !== project.repo
      || target.root !== project.root) return answer(t("lead.needProject"));
    if (target.level !== project.level || target.pipeline.policy?.revision !== policy) return answer(t("lead.policyChanged"));
    const row = target.pipeline.leadRequests?.find(item => item.topic === topic);
    if (call.tool === "freeze_task" || call.tool === "retry_task" || call.tool === "retry_review" || call.tool === "repair_review") {
      if (!row || !prior || row.proposal !== prior.proposal || row.taskRevision !== prior.taskRevision
        || target.tasks.get(row.taskId)?.revision !== row.taskRevision || target.tasks.get(row.taskId)?.stage === "done"
        || row.state === "frozen") return answer(t("lead.taskChanged"));
      if (call.tool === "retry_review" || call.tool === "repair_review") {
        const repair = call.tool === "repair_review";
        // Re-read fresh pipeline runs after await store.save() instead of reusing pre-run steps.
        const freshSteps = row.plan ? currentPipelineRuns(target.pipeline.runs.filter(
          step => step.planId === row.plan && step.planVersion === row.version,
        )) : [];
        const failed = freshSteps.filter(step => !step.writes && step.state === "failed" && step.engine !== "local_test");
        if (failed.length !== 1 || row.state !== "queued" || row.plan !== prior.plan || row.version !== prior.version
          || target.approvals.has(row.taskId)) return answer(t("lead.taskChanged"));
        if (repair && !reviewChangesRequested(failed[0])) return answer(t("lead.taskChanged"));
        const runId = failed[0].id;
        try {
          const preview = await inspectAgentPipelineRecovery(target.root, target.repo, runId);
          const fresh = live.current;
          if (preview.requiresReapproval || !fresh.enabled || !target.current() || fresh.project?.repo !== target.repo
            || fresh.project.root !== target.root || fresh.project.pipeline.policy?.revision !== policy
            || fresh.project.level !== target.level || store.snapshot().turns.filter(item => item.topic === topic).at(-1)?.id !== id) return answer(t("lead.taskChanged"));
          const fingerprint = preview.workspace.fingerprint;
          const queued = await updateAgentPipeline(target.root, target.repo, repair
            ? { kind: "repair_review", runId, fingerprint }
            : { kind: "recover", runId, fingerprint, retry: true });
          if (!queued) return answer(t(repair ? "lead.repairUnavailable" : "lead.taskChanged"));
          target.refresh();
          answer(t(repair ? "lead.repairQueued" : "lead.reviewQueued"));
        } catch { answer(t("lead.taskChanged")); }
      } else if (call.tool === "retry_task") {
        if (row.state !== "blocked" || prior.state !== "blocked") return answer(t("lead.taskChanged"));
        target.retry(row);
      } else {
        try {
          await execution(target.root, target.repo, row.proposal).freeze();
          target.refresh();
        } catch { answer(t("lead.taskChanged")); }
      }
      return;
    }

    const replacingFrozen = call.tool === "implement" && row?.state === "frozen" && !turn.standalone;
    if ((row || prior) && !replacingFrozen) {
      return answer(t(row?.state === "frozen" ? "execution.frozenHelp" : "lead.alreadyStarted"));
    }
    const existingActive = active.current.get(topic);
    if (existingActive) {
      const existingPlan = now.proposals.find(item => item.id === existingActive.plan);
      if (!existingPlan || !store.isCurrent(existingPlan)) {
        active.current.delete(topic);
      } else {
        return answer(t("lead.preparing"));
      }
    }
    const existingConfirmation = leadIntent.confirmationForTopic(topic);
    if (existingConfirmation) {
      if (!store.isCurrent(existingConfirmation.plan)) {
        leadIntent.clearConfirmation(topic);
      } else {
        return answer(t("lead.preparing"));
      }
    }
    if (call.tool === "execute_reviewed" && (!last || latest.reuses !== last.id || !store.isCurrent(last))) {
      return answer(t("lead.topicChanged"));
    }

    const topicInstructions = now.turns
      .filter(item => item.topic === topic && item.status !== "stopped" && item.turnKind !== "progress_query")
      .map(item => (item.id === id ? (evaluation?.segmentation.instructionText ?? segmentUserMessage(item.prompt).instructionText) : segmentUserMessage(item.prompt).instructionText));
    const availableEngines: readonly PipelineEngine[] = target.availableEngines ?? current.engines;
    const { team: teamResolution, budget: budgetResolution } = resolveTeamAndBudgetFromHistory(
      topicInstructions,
      availableEngines,
      target.defaultCollaboration,
      task?.options,
    );
    if (teamResolution.source === "invalid") {
      const engineName = teamResolution.invalidEngine ? NATIVE_TOOL_LABELS[teamResolution.invalidEngine] : "";
      const alternatives = teamResolution.alternatives.map(formatCollaborationSummary).join(" / ");
      if (teamResolution.reason === "reviewer_unsupported") {
        return answer(t("agentPipeline.pair.invalidReviewer", {
          engine: engineName,
          alternatives: alternatives || t("agentPipeline.pair.chooseOther"),
        }));
      }
      return answer(alternatives ? `${t("agentPipeline.pair.chooseOther")} (${alternatives})` : t("agentPipeline.pair.chooseOther"));
    }
    if (budgetResolution.specified && !budgetResolution.valid) {
      return answer(t("agentPipeline.settings.budgetHelp"));
    }

    // Never stamp an "auto" recommendation into explicit collaboration; preserve explicit/default/ambiguous pairs only.
    const collaboration = (teamResolution.source === "explicit" || teamResolution.source === "default" || teamResolution.source === "ambiguous")
      ? teamResolution.pair
      : undefined;
    const budget = budgetResolution.specified ? budgetResolution.budget : undefined;
    const plan = call.tool === "execute_reviewed" ? last : draft();
    if (!plan) return answer(t("proposal.agentChanged"));

    const reasons = new Set<ConfirmationReason>(evaluation?.confirmationReasons ?? ["discussion_to_execution"]);
    if (replacingFrozen) reasons.add("replace_previous_revision");
    if (teamResolution.source === "explicit" || teamResolution.source === "ambiguous") {
      reasons.add("team_or_permission_change");
    }

    active.current.set(topic, {
      id,
      intentId: crypto.randomUUID(),
      requestId: crypto.randomUUID(),
      topic,
      plan: plan.id,
      author: current.author,
      project: target,
      policy,
      submitting: false,
      standalone: turn.standalone === true,
      previous: replacingFrozen && row ? row.proposal : null,
      collaboration,
      budget,
      evidenceSpan: evaluation?.evidenceSpan
        ? { startByte: evaluation.evidenceSpan.startByte, endByte: evaluation.evidenceSpan.endByte }
        : null,
      confirmationReasons: [...reasons],
    });
    answer(t("lead.preparing"));
  }

  useLayoutEffect(() => {
    const state = store.snapshot();
    for (const [topic, intent] of active.current) {
      const valid = () => active.current.get(topic)?.id === intent.id;
      const finish = (text: string) => {
        if (!valid()) return;
        active.current.delete(topic);
        store.notice(intent.id, text);
      };
      const plan = latestProposal(state.proposals, topic);
      const original = intent.project;
      if (!plan || !store.isCurrent(plan)
        || (plan.id !== intent.plan && !(plan.previous === intent.plan && plan.round > 0))) {
        finish(t("lead.topicChanged"));
      } else if (project?.repo !== original.repo || project.root !== original.root || !project.current()) {
        finish(t("lead.needProject"));
      } else if (project.level !== original.level || project.pipeline.policy?.revision !== intent.policy) {
        finish(t("lead.policyChanged"));
      } else if (author?.tool !== intent.author.tool || author.model !== intent.author.model) {
        finish(t("proposal.agentChanged"));
      } else if (!enabled) {
        finish(t(state.saveFailed ? "lead.saveFailed" : "lead.startUnavailable"));
      } else if (!intent.submitting) {
        if (intent.plan !== plan.id) active.current.set(topic, { ...intent, plan: plan.id });
        if (busyProposal(plan) || queuedProposal(plan) || (plan.status === "blocked" && plan.round < 2)) {
          if (!engines.includes(plan.reviewer.tool)) finish(t("proposal.agentChanged"));
        } else if (plan.status !== "passed") {
          const issues = plan.review?.issues.filter(issue => issue.severity === "choice").map(issue => issue.problem);
          finish(plan.status === "decision" ? [t("lead.needDecision"), ...(issues ?? [])].join(" ") : t("lead.reviewStopped"));
        } else {
          // Every chat execution previews terms first (no ticket issued yet) and stages the desktop confirmation card.
          active.current.set(topic, { ...intent, plan: plan.id, submitting: true });
          void previewChatExecution(store, plan, intent, docs, valid).then(
            async ({ terms, files }) => {
              if (!valid()) return;
              active.current.delete(topic);
              const staged = await leadIntent.stageConfirmation({
                id: intent.id,
                intentId: intent.intentId,
                topic,
                plan,
                projectRoot: intent.project.root,
                repoKey: intent.project.repo,
                policy: intent.policy,
                terms,
                files,
                reasons: intent.confirmationReasons,
                submitting: false,
              });
              if (staged) store.notice(intent.id, t("lead.confirmCard.waiting"));
            },
            error => {
              if (!valid()) return;
              const reason = error instanceof Error ? error.message : String(error);
              if (reason === "baseline" || reason === "dirty") store.stopPlan(plan, true);
              finish(t(reason === "dirty" ? "execution.dirty" : reason === "baseline" || reason === "conflict"
                || reason === "access" || reason === "invalid" ? `proposal.${reason}` : "execution.stale"));
            },
          );
        }
      }
    }
  });
  return {
    run,
    pending: (topic: string) => active.current.has(topic) || Boolean(leadIntent.confirmationForTopic(topic)),
    confirmationForTopic: leadIntent.confirmationForTopic,
    confirmPending: leadIntent.confirmPending,
    cancelConfirmation: leadIntent.cancelConfirmation,
  };
}
