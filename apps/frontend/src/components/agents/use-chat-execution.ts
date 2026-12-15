import { useContext, useLayoutEffect, useRef } from "react";
import { useI18n } from "../../i18n";
import { execution } from "../../platform/lead-execution";
import { inspectAgentPipelineRecovery, updateAgentPipeline } from "../../platform/agent-pipeline";
import type { ReviewEngine } from "../../platform/agent-engine-registry";
import { notifyAgentRecordsChanged } from "../code-view/agents/agent-storage";
import { DocsContext } from "../docs/handoff";
import { LeadExecution, type Project } from "./lead-execution-context";
import type { Discussion, DiscussionTurn } from "./lead-discussion";
import { busyProposal, currentProposal, latestProposal, queuedProposal, reviewerFor, verifiedProposal, type Proposal, type ProposalAgent } from "./lead-proposal";
import { checkProposalDocument } from "./proposal-document";
import { currentPipelineRuns, reviewChangesRequested } from "./pipeline-progress";

type Intent = {
  id: string; topic: string; plan: string; project: Project; author: ProposalAgent;
  policy: number; submitting: boolean;
  standalone: boolean;
};

async function confirmChat(store: Discussion, plan: Proposal, intent: Intent,
  docs: React.ContextType<typeof DocsContext>, live: () => boolean) {
  const { project, id } = intent;
  function check() {
    if (!live() || !project.current() || store.snapshot().saveFailed || !store.isCurrent(plan)
      || !store.snapshot().proposals.includes(plan)) throw new Error("lead_changed");
  }
  await store.save();
  check();
  if (!plan.digest || !await verifiedProposal(plan)) throw new Error("invalid");
  const terms = {
    chat: id, digest: plan.digest, document: plan.document?.digest ?? null, level: project.level,
    policy: intent.policy, previous: null, online: false, cross: false, standalone: intent.standalone,
  } as const;
  const api = execution(project.root, project.repo, plan.id);
  async function verify() {
    if (plan.document) {
      if (!docs?.session || docs.repo !== project.repo) throw new Error("access");
      await checkProposalDocument(plan, docs.session, project.root);
    }
    check();
  }
  await verify();
  const ticket = await api.review(terms);
  await verify();
  if (!ticket.ticket || ticket.files?.length) throw new Error("lead_changed");
  await api.confirm(terms, ticket.ticket);
  notifyAgentRecordsChanged();
  project.refresh();
}

export function useChatExecution(store: Discussion, author: ProposalAgent | undefined,
  engines: ReviewEngine[], enabled: boolean, choices: Record<string, ReviewEngine>) {
  const project = useContext(LeadExecution);
  const docs = useContext(DocsContext);
  const { t } = useI18n();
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
    const steps = prior?.plan && project ? currentPipelineRuns(project.pipeline.runs.filter(
      run => run.planId === prior.plan && run.planVersion === prior.version,
    )) : [];
    const call = await store.run(id, {
      reviewedRevision, level: project?.level, canExecute: !!project && policy !== undefined && !prior,
      steps: steps.filter(step => step.engine !== "local_test").map(step => ({ stepId: step.stepId, state: step.state, writes: step.writes, changesRequested: reviewChangesRequested(step) })),
      task: prior && { state: prior.state, revision: prior.revision, taskRevision: prior.taskRevision,
        title: task?.title, stage: task?.stage, waitingApproval: !!project?.approvals.has(prior.taskId) },
    });
    if (!call) return;
    await store.save();
    const now = store.snapshot();
    const latest = now.turns.filter(item => item.topic === topic).at(-1);
    if (latest?.id !== id || latest.status !== "done" || now.saveFailed) return;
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
        const failed = steps.filter(step => !step.writes && step.state === "failed" && step.engine !== "local_test");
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
    if (row || prior) return answer(t(row?.state === "frozen" ? "execution.frozenHelp" : "lead.alreadyStarted"));
    if (active.current.has(topic)) return answer(t("lead.preparing"));
    if (call.tool === "execute_reviewed" && (!last || latest.reuses !== last.id || !store.isCurrent(last))) {
      return answer(t("lead.topicChanged"));
    }
    const plan = call.tool === "execute_reviewed" ? last : draft();
    if (!plan) return answer(t("proposal.agentChanged"));
    active.current.set(topic, { id, topic, plan: plan.id, author: current.author, project: target, policy, submitting: false,
      standalone: turn.standalone === true });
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
          active.current.set(topic, { ...intent, plan: plan.id, submitting: true });
          void confirmChat(store, plan, intent, docs, valid).then(
            () => finish(t("lead.submitted")),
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
  return { run, pending: (topic: string) => active.current.has(topic) };
}
