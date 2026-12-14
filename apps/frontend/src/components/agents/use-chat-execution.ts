import { useContext, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { execution } from "../../platform/lead-execution";
import type { ReviewEngine } from "../../platform/agent-engine-registry";
import { notifyAgentRecordsChanged } from "../code-view/agents/agent-storage";
import { DocsContext } from "../docs/handoff";
import { LeadExecution, type Project } from "./lead-execution-context";
import type { Discussion } from "./lead-discussion";
import { busyProposal, latestProposal, queuedProposal, reviewerFor, verifiedProposal, type Proposal, type ProposalAgent } from "./lead-proposal";
import { checkProposalDocument } from "./proposal-document";

// Only the composer submit event can create an intent. Never infer one from
// model output, restored messages, a document or a substring in a question.
export function isStartCommand(text: string) {
  const command = text.trim().replace(/[。！!.]$/u, "").trim();
  return /^(?:好的?[，,]\s*)?(?:请|现在|直接)?(?:开始执行(?:任务)?|开始实施|执行任务|开始任务|直接执行|确认执行|开工)吧?$/u.test(command)
    || /^(?:请|就)?按(?:当前|这个|此)?方案(?:开始)?执行吧?$/u.test(command)
    || /^(?:please\s+)?(?:start (?:execution|implementation|the task)|execute (?:the )?plan)$/iu.test(command);
}

type Intent = {
  id: string; topic: string; plan: string; project: Project; author: ProposalAgent;
  policy: number; submitting: boolean;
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
    policy: intent.policy, previous: null, online: false, cross: false,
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

export function useChatExecution(store: Discussion, topic: string | undefined, author: ProposalAgent | undefined,
  engines: ReviewEngine[], enabled: boolean) {
  const project = useContext(LeadExecution);
  const docs = useContext(DocsContext);
  const { t } = useI18n();
  const active = useRef<Intent | null>(null);
  const [reply, setReply] = useState<{ topic?: string; prompt: string; text: string; pending?: boolean }>();
  const state = store.snapshot();

  function start(prompt: string, choice?: ReviewEngine) {
    store.draft("");
    if (active.current) return;
    const answer = (text: string, pending = false) => setReply({ topic, prompt, text, pending });
    if (!topic || !author) return answer(t("lead.needGoal"));
    const turns = state.turns.filter(turn => turn.topic === topic && turn.status !== "stopped");
    if (!turns.length) return answer(t("lead.needGoal"));
    if (turns.at(-1)?.status !== "done" || turns.some(turn => turn.status === "running" || turn.status === "queued")) {
      return answer(t("lead.notReady"));
    }
    if (!project?.pipeline.policy || !enabled || !project.current()) return answer(t("lead.needProject"));
    const existing = project.pipeline.leadRequests?.find(row => row.topic === topic);
    if (existing) return answer(t(existing.state === "frozen" ? "execution.frozenHelp" : "lead.alreadyStarted"));
    let plan = latestProposal(state.proposals, topic);
    if (turns.at(-1)?.tool !== author.tool || (plan && store.isCurrent(plan)
      && (plan.author.tool !== author.tool || plan.author.model !== author.model))) return answer(t("proposal.agentChanged"));
    if (!plan || !store.isCurrent(plan) || !(busyProposal(plan) || queuedProposal(plan) || plan.status === "passed")) {
      const reviewer = choice ?? plan?.reviewer.tool ?? author.tool;
      if (!engines.includes(reviewer)) return answer(t("proposal.agentChanged"));
      plan = store.propose(topic, author, reviewerFor(reviewer, author));
    }
    if (!plan) return answer(t("lead.notReady"));
    active.current = { id: crypto.randomUUID(), topic, plan: plan.id, author, project, policy: project.pipeline.policy.revision, submitting: false };
    answer(t("lead.preparing"), true);
  }

  function clear() {
    active.current = null;
    setReply(undefined);
  }
  useLayoutEffect(() => () => { active.current = null; }, [store]);
  useLayoutEffect(() => {
    const intent = active.current;
    if (!intent) return;
    function finish(text: string) {
      if (active.current !== intent) return;
      active.current = null;
      setReply(old => old && { ...old, text, pending: false });
    }
    const plan = latestProposal(state.proposals, intent.topic);
    const original = intent.project;
    if (!enabled || topic !== intent.topic || !plan || !store.isCurrent(plan)
      || project?.repo !== original.repo || project.root !== original.root || project.level !== original.level
      || project.pipeline.policy?.revision !== intent.policy
      || author?.tool !== intent.author.tool || author.model !== intent.author.model
      || (plan.id !== intent.plan && !(plan.previous === intent.plan && plan.round > 0))) {
      finish(t("execution.stale"));
      return;
    }
    intent.plan = plan.id;
    if (intent.submitting) return;
    if (busyProposal(plan) || queuedProposal(plan) || (plan.status === "blocked" && plan.round < 2)) {
      if (!engines.includes(plan.reviewer.tool)) finish(t("proposal.agentChanged"));
      return;
    }
    if (plan.status !== "passed") {
      finish(t(plan.status === "decision" ? "lead.needDecision" : "lead.reviewStopped"));
      return;
    }
    intent.submitting = true;
    void confirmChat(store, plan, intent, docs, () => active.current === intent).then(
      () => finish(t("lead.submitted")),
      error => {
        if (active.current !== intent) return;
        const reason = error instanceof Error ? error.message : String(error);
        // The next explicit request must review the new baseline, not retry
        // the same stale ticket forever. Never retry a launch on our own.
        if (reason === "baseline" || reason === "dirty") store.stopPlan(plan, true);
        finish(t(reason === "dirty" ? "execution.dirty" : reason === "baseline" || reason === "conflict"
          || reason === "access" || reason === "invalid" ? `proposal.${reason}` : "execution.stale"));
      },
    );
  });
  return { start, clear, reply: reply?.topic === topic ? reply : undefined };
}
