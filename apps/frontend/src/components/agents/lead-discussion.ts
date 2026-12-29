import { waitForAgentCapacity } from "../../platform/agent-capacity";
import {
  busyProposal, currentProposal, deleteLocalRequirementSnapshot, extractStructuredConstraints, latestProposal, newProposal, proposalAgent, proposalError, proposalSchema,
  queuedProposal, runProposalStage, type Proposal, type ProposalAgent,
} from "./lead-proposal";
import { evaluateLeadIntent, leadProtocol, segmentUserMessage, type LeadContext, type LeadIntentEvaluation } from "./lead-action";
import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { cancelAgentCliTurn, runAgentCliTurn, type AgentCliTurnEvent } from "../../platform/agent-cli-driver";
import type { ProjectPipeline } from "../../platform/agent-pipeline";
import type { AgentNativeTool, ReviewEngine, PipelineEngine } from "../../platform/agent-engine-registry";
import type { LiveTurnStream } from "./state/agent-turns-store";
import { parseAgentError } from "../../platform/agent-models";
import {
  extractFocusPathsFromTexts,
  tryResolveProjectContext,
  type ResolvedProjectContext,
} from "../../platform/project-memory";
import { workspaceGeneration } from "../../platform/workspace-storage";
import { batchUpsertWorkspaceRecords, listWorkspaceRecords, type UpsertWorkspaceRecordInput } from "../../platform/workspace-records";

type Topic = { id: string; title: string };
type Navigation = {
  topics: Topic[];
  // All follows the most recently addressed topic. Selecting one explicitly pins it.
  view: string;
  current: string;
  drafts: Record<string, string>;
};
export type DiscussionTurn = {
  id: string;
  topic: string;
  originalTopic: string;
  prompt: string;
  answer: string;
  notice?: string;
  reuses?: string;
  standalone?: boolean;
  sharedAcrossEngines?: boolean;
  truncationAcknowledged?: boolean;
  turnKind?: "instruction" | "progress_query" | "read_only";
  tool: ReviewEngine;
  model: string | null;
  status: "queued" | "running" | "done" | "stopped" | "interrupted" | "failed";
  unread?: boolean;
  error?: string;
  created: number;
};
type State = Navigation & { turns: DiscussionTurn[]; proposals: Proposal[]; saveFailed: boolean };

const other = /^(?:另外|另一个问题|换个话题|顺便问(?:一下)?|再问个问题|新议题|on another (?:note|topic)\b|separately\b|another question\b|new topic\b)[，,。:：\s]*/iu;
const resume = /^(?:回到|继续聊|再说说|back to\s+)[，,：:\s]*/iu;
const preamble = /^(?:(?:我们|我想)?先?(?:聊聊|讨论一下|说说)|let's discuss\s+)[，,：:\s]*/iu;

export function routeDiscussion(nav: Navigation, prompt: string): Topic {
  const title = prompt.replace(other, "").replace(resume, "").replace(preamble, "").split(/[，,。！？?!\n]/u)[0]?.trim() || prompt.trim();
  const pinned = nav.topics.find(topic => topic.id === nav.view);
  if (pinned) return pinned;
  if (nav.view !== "new") {
    // Only use explicit references within this project. An ambiguous switch
    // starts clean rather than attaching two unrelated transcripts.
    const key = title.toLowerCase();
    const matches = nav.topics.filter(topic => topic.title.length >= 2 &&
      (key.startsWith(topic.title.toLowerCase()) || (key.length >= 2 && topic.title.toLowerCase().startsWith(key))));
    if (matches.length === 1) return matches[0];
    if (!matches.length && !other.test(prompt) && !resume.test(prompt)) {
      const current = nav.topics.find(topic => topic.id === nav.current);
      if (current) return current;
    }
  }
  const base = [...title].slice(0, 36).join("");
  let label = base;
  const existing = new Set(nav.topics.map(topic => topic.title));
  for (let suffix = 2; existing.has(label); suffix++) label = base + " (" + suffix + ")";
  return { id: crypto.randomUUID(), title: label };
}

function keepHeadAndTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.6);
  const tail = Math.max(120, limit - head - 24);
  return `${text.slice(0, head)}\n...[middle omitted]...\n${text.slice(-tail)}`;
}

// Updates and topic moves replace turn objects. Weak keys let closed projects
// and edited entries go without sharing a cache by path or conversation ID.
const historyEntries = new WeakMap<DiscussionTurn, string>();
function historyEntry(item: DiscussionTurn) {
  let entry = historyEntries.get(item);
  if (!entry) {
    entry = JSON.stringify([keepHeadAndTail(item.prompt, 1200), keepHeadAndTail(item.answer, 2400), item.notice]);
    historyEntries.set(item, entry);
  }
  return entry;
}

function formatProjectContextForPrompt(projectContext?: ResolvedProjectContext | null): string {
  // Never re-serialize raw brief/decision/document structs in the renderer; rely strictly on the
  // policy-sanitized prompt block assembled by the native resolver.
  return projectContext?.renderedPromptBlock.trim() ?? "";
}

export function discussionPrompt(
  turn: DiscussionTurn,
  turns: DiscussionTurn[],
  plans: Proposal[] = [],
  host: LeadContext = { canExecute: false },
  projectContext?: ResolvedProjectContext | null,
) {
  const plan = latestProposal(plans, turn.topic);
  const sources = new Set(plan?.candidate && plan.author.tool === turn.tool ? plan.sources : []);
  const recent: string[] = [];
  const earlierSameEngine: DiscussionTurn[] = [];
  // Scan topic turns: keep last 8 same-engine turns verbatim (with head+tail bounds)
  // and retain earlier same-engine turns for structured constraint summary.
  for (let i = turns.length - 1; i >= 0; i--) {
    const item = turns[i];
    if (item.topic !== turn.topic) continue;
    sources.delete(item.id);
    if (item.status === "done" && item.tool === turn.tool && item.created <= turn.created) {
      if (recent.length < 8) recent.push(historyEntry(item));
      else earlierSameEngine.push(item);
    }
  }
  const history = ["History (question, reply, host status)", "[" + recent.reverse().join(",") + "]"];
  const contextBlock = formatProjectContextForPrompt(projectContext);
  if (contextBlock) {
    history.push("Project context (confirmed decisions, brief, scoped docs, gaps)", contextBlock);
  }
  if (earlierSameEngine.length) {
    const summary = extractStructuredConstraints(earlierSameEngine.reverse(), turn.topic, turn.tool);
    if (
      summary.keyRequirements.length
      || summary.exclusions.length
      || summary.preserveBehaviors.length
      || summary.deliveryLimits.length
      || summary.acceptanceIds.length
    ) {
      history.push("Earlier constraints summary", JSON.stringify({
        keyRequirements: summary.keyRequirements,
        exclusions: summary.exclusions,
        preserveBehaviors: summary.preserveBehaviors,
        deliveryLimits: summary.deliveryLimits,
        acceptanceIds: summary.acceptanceIds,
      }));
    }
  }
  if (plan?.candidate && plan.author.tool === turn.tool && !sources.size) {
    const serializedPlan = JSON.stringify({ revision: plan.revision, status: plan.status, proposal: plan.candidate, review: plan.review });
    history.push("Previous proposal and review", keepHeadAndTail(serializedPlan, 16000));
  }
  return [
    ...leadProtocol(turn, host, history),
    "Current user message", JSON.stringify(turn.prompt),
  ].join("\n");
}

function seatUnavailable(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).startsWith("lead_busy::");
}

function activeWorkers(pipeline?: ProjectPipeline) {
  return (pipeline?.runs ?? []).filter(run => run.state === "running" || run.state === "claimed");
}

// Native workers also stream into the chat roster. Count a live event before
// the first queue refresh, then let the matching native run own that seat.
export function additionalTurns(turns: Pick<LiveTurnStream, "runId" | "tool" | "pipelineSnapshotSeed">[], pipeline?: ProjectPipeline) {
  const active = new Set(activeWorkers(pipeline).map(run => run.id));
  return turns.filter(turn => !turn.pipelineSnapshotSeed && !active.has(turn.runId)).map(turn => turn.tool);
}

export function plannerSlots(pipeline: ProjectPipeline, engine: PipelineEngine, other: AgentNativeTool[],
  planning: number, discussion?: Pick<State, "turns" | "proposals">) {
  const seats = [...other, ...activeWorkers(pipeline).map(run => run.engine),
    ...(discussion?.turns.filter(turn => turn.status === "running").map(turn => turn.tool) ?? []),
    ...(discussion?.proposals.filter(busyProposal).map(plan => proposalAgent(plan).tool) ?? [])];
  const foreground = discussion?.turns.find(turn => turn.status === "queued" && turn.tool === engine);
  if (foreground) seats.push(foreground.tool);
  return Math.max(0, Math.min(pipeline.limits.project - seats.length,
    pipeline.limits[engine] - seats.filter(tool => tool === engine).length) - planning);
}

export function nextProposal(plans: Proposal[], turns: DiscussionTurn[], pipeline: ProjectPipeline | undefined,
  other: AgentNativeTool[], author: ProposalAgent, tools: readonly ReviewEngine[]) {
  const seats = [...other, ...turns.filter(turn => turn.status === "running").map(turn => turn.tool),
    ...activeWorkers(pipeline).map(run => run.engine)];
  if (seats.length >= (pipeline?.limits.project ?? 1)) return;
  const active = plans.filter(busyProposal);
  if (active.length >= Math.max(1, (pipeline?.limits.project ?? 1) - 1)) return;
  return plans.find(plan => {
    const tool = proposalAgent(plan).tool;
    return active.filter(item => proposalAgent(item).tool === tool).length < Math.max(1, (pipeline?.limits[tool] ?? 1) - 1)
      && queuedProposal(plan) && currentProposal(plan, plans, turns) && tools.includes(tool)
      && plan.author.tool === author.tool && plan.author.model === author.model
      && seats.filter(engine => engine === tool).length < (pipeline?.limits[tool] ?? 1);
  });
}

export function nextDiscussion(turns: DiscussionTurn[], pipeline?: ProjectPipeline, otherTurns: AgentNativeTool[] = []) {
  const seats = activeWorkers(pipeline).map(run => run.engine);
  const running = turns.filter(turn => turn.status === "running");
  seats.push(...otherTurns, ...running.map(turn => turn.tool));
  if (seats.length >= (pipeline?.limits.project ?? 1)) return;
  return turns.find(turn => turn.status === "queued"
    && !running.some(item => item.topic === turn.topic)
    && seats.filter(tool => tool === turn.tool).length < (pipeline?.limits[turn.tool] ?? 1));
}

const streams = new Map<string, (text: string) => void>();
export function applyDiscussionEvent(event: AgentCliTurnEvent) {
  if (event.kind === "delta" && event.text) streams.get(event.requestId)?.(event.text);
}

function validNav(nav: Navigation) {
  if (!nav || !Array.isArray(nav.topics) || !nav.drafts || typeof nav.drafts !== "object") return false;
  const ids = new Set(nav.topics.map(topic => topic.id));
  return ids.size === nav.topics.length && nav.topics.every(topic => typeof topic.id === "string"
    && /^[a-f0-9-]{36}$/i.test(topic.id) && typeof topic.title === "string")
    && (!nav.current || ids.has(nav.current)) && (["all", "new"].includes(nav.view) || ids.has(nav.view))
    && Object.values(nav.drafts).every(text => typeof text === "string");
}

// Persist only changed records, in order. A restart never silently submits a
// queued prompt or replays a CLI process whose completion wasn't recorded.
export async function loadDiscussion(repoKey: string, root: string) {
  const generation = workspaceGeneration();
  const retired = () => generation !== workspaceGeneration();
  const scopeKey = JSON.stringify([repoKey, root]);
  const [records, proposalRows] = await Promise.all([
    listWorkspaceRecords("agent_discussion", scopeKey), listWorkspaceRecords("agent_proposal", scopeKey),
  ]);
  let nav: Navigation = { topics: [], drafts: {}, current: "", view: "all" };
  const turns: DiscussionTurn[] = [];
  for (const row of records) {
    if (row.workspaceId !== "personal" || row.visibility !== "personal" || row.scopeKey !== scopeKey || row.entityType !== "agent_discussion") continue;
    if (row.recordKey === "navigation") {
      nav = JSON.parse(row.payloadJson) as Navigation;
      if (!validNav(nav)) throw new Error("Invalid discussion navigation");
    } else {
      const turn = JSON.parse(row.payloadJson) as DiscussionTurn;
      if (!turn || turn.id !== row.recordKey || typeof turn.prompt !== "string" || typeof turn.answer !== "string"
        || !Number.isFinite(turn.created) || !["codex", "claude_code"].includes(turn.tool)
        || !["queued", "running", "done", "stopped", "interrupted", "failed"].includes(turn.status)) {
        throw new Error("Invalid discussion turn");
      }
      if (turn.status === "queued" || turn.status === "running") turn.status = "interrupted";
      turns.push(turn);
    }
  }
  const topicsById = new Set(nav.topics.map(topic => topic.id));
  if (turns.some(turn => !topicsById.has(turn.topic))) throw new Error("Missing discussion topic");
  const proposals: Proposal[] = [];
  for (const row of proposalRows) {
    if (row.workspaceId !== "personal" || row.visibility !== "personal" || row.scopeKey !== scopeKey || row.entityType !== "agent_proposal") continue;
    const plan = proposalSchema.parse(JSON.parse(row.payloadJson));
    if (row.recordKey !== plan.id || !nav.topics.some(topic => topic.id === plan.topic)) throw new Error("Invalid proposal binding");
    if (busyProposal(plan) || queuedProposal(plan)) {
      plan.status = "failed";
      plan.error = "interrupted";
    }
    proposals.push(plan);
  }
  proposals.sort((a, b) => a.revision - b.revision);
  let state: State = { ...nav, proposals, turns: turns.sort((a, b) => a.created - b.created), saveFailed: false };
  const listeners = new Set<() => void>();
  function publish(patch: Partial<State>) {
    state = { ...state, ...patch };
    listeners.forEach(listener => listener());
  }
  const dirty = new Set<string>();
  const retriedDrafts = new Set<string>();
  const evaluations = new Map<string, LeadIntentEvaluation>();
  let saving = Promise.resolve();
  let scheduled = false;
  function save(...ids: string[]) {
    if (retired()) return Promise.resolve();
    ids.forEach(id => dirty.add(id));
    // At most one pending batch behind the active transaction. Callers
    // awaiting save() still wait for their own snapshot to reach storage.
    if (scheduled) return saving;
    scheduled = true;
    saving = saving.then(async () => {
      scheduled = false;
      if (!dirty.size || retired()) return;
      const keys = Array.from(dirty);
      dirty.clear();
      const { topics, current, drafts, view } = state;
      const entries = keys.map((recordKey): UpsertWorkspaceRecordInput => {
        const plan = state.proposals.find(item => item.id === recordKey);
        return {
          entityType: plan ? "agent_proposal" : "agent_discussion", scopeKey, recordKey, visibility: "personal",
          payloadJson: JSON.stringify(plan ?? (recordKey === "navigation" ? { topics, current, drafts, view }
            : state.turns.find(item => item.id === recordKey))),
        };
      });
      try {
        await batchUpsertWorkspaceRecords(entries);
        if (state.saveFailed) publish({ saveFailed: false });
      } catch {
        keys.forEach(id => dirty.add(id));
        publish({ saveFailed: true });
      }
    });
    return saving;
  }
  function replacePlan(plan: Proposal) {
    publish({ proposals: state.proposals.map(item => item.id === plan.id ? plan : item) });
    return save(plan.id);
  }
  const isCurrent = (plan: Proposal) => !retired() && currentProposal(plan, state.proposals, state.turns);
  function propose(topic: string, author: ProposalAgent, reviewer: ProposalAgent, round = 0) {
    const previous = latestProposal(state.proposals, topic);
    const turns = state.turns.filter(turn => turn.topic === topic);
    if (state.saveFailed || !turns.some(turn => turn.status === "done")
      || turns.some(turn => ["queued", "running"].includes(turn.status))
      || (previous && isCurrent(previous) && (busyProposal(previous) || queuedProposal(previous)))) return;
    const plan = newProposal(topic, author, reviewer, state.turns, state.proposals, round);
    publish({ proposals: [...state.proposals, plan] });
    void save(plan.id);
    return plan;
  }
  function retryReview(plan: Proposal, reviewer: ProposalAgent) {
    if (!isCurrent(plan) || !state.proposals.includes(plan) || state.saveFailed || !plan.candidate
      || !["failed", "stopped"].includes(plan.status) || plan.error === "baseline") return;
    void replacePlan({ ...plan, reviewer, reviewRequest: crypto.randomUUID(), error: undefined,
      review: undefined, document: undefined, display: undefined, status: "reviewQueue" });
  }
  async function dispatchPlan(id: string, executionRequested = false) {
    const item = state.proposals.find(plan => plan.id === id);
    if (!item || !queuedProposal(item) || !isCurrent(item) || state.saveFailed) return;
    const plan: Proposal = { ...item, status: item.status === "draftQueue" ? "drafting" : "reviewing" };
    await replacePlan(plan);
    const active = () => isCurrent(plan) && state.proposals.includes(plan);
    if (state.saveFailed && active()) {
      await replacePlan({ ...plan, status: "failed", error: "interrupted" });
      return;
    }
    if (!active()) return;
    try {
      const previous = state.proposals.find(other => other.id === plan.previous && other.topic === plan.topic);
      const result = await runProposalStage(plan, root, state.turns, previous, active, repoKey, executionRequested);
      if (!active()) return;
      await replacePlan(result);
      if (isCurrent(result) && result.status === "blocked" && result.round < 2) {
        propose(result.topic, result.author, result.reviewer, result.round + 1);
      }
    } catch (error) {
      if (seatUnavailable(error)) {
        await waitForAgentCapacity();
        if (active()) await replacePlan(item);
      } else if (active()) {
        const reason = proposalError(error);
        // A malformed draft has no side effects. Retry once with a fresh
        // request, never replay a user action or a reviewer verdict.
        if (reason === "invalid" && plan.status === "drafting" && !retriedDrafts.has(id)) {
          retriedDrafts.add(id);
          await replacePlan({ ...item, request: crypto.randomUUID() });
        } else await replacePlan({ ...plan, status: "failed", error: reason });
      }
    }
  }
  function stopPlan(plan: Proposal, outdated = false) {
    if (!state.proposals.includes(plan)) return;
    if (busyProposal(plan)) {
      const id = plan.status === "drafting" ? plan.request : plan.reviewRequest;
      void cancelAgentCliTurn(id).catch(() => false);
    }
    deleteLocalRequirementSnapshot(plan.id);
    void replacePlan({ ...plan, status: outdated ? "outdated" : "stopped" });
  }
  function invalidate(topic: string) {
    const plan = latestProposal(state.proposals, topic);
    if (plan && plan.status !== "outdated") stopPlan(plan, true);
  }
  function update(id: string, patch: Partial<DiscussionTurn>) {
    publish({ turns: state.turns.map(item => item.id === id ? { ...item, ...patch } : item) });
  }
  function select(view: string) {
    publish({ view, current: state.topics.some(item => item.id === view) ? view : state.current });
    void save("navigation");
  }
  function draft(text: string) {
    if (state.drafts[state.view] === text && !state.saveFailed) return;
    publish({ drafts: { ...state.drafts, [state.view]: text } });
    void save("navigation");
  }
  function send(tool: ReviewEngine, model: string | null, standalone = false) {
    const prompt = state.drafts[state.view]?.trim();
    if (!prompt) return;
    const topic = routeDiscussion(state, prompt);
    const seg = segmentUserMessage(prompt);
    const turnKind: DiscussionTurn["turnKind"] = seg.isProgressQuery
      ? "progress_query"
      : (seg.hasExplicitReadOnly || seg.hasExplicitDocsSaveOnly)
        ? "read_only"
        : undefined;
    // Keep the reviewed snapshot intact until the Lead distinguishes a
    // request to run it unchanged or a read-only progress question from a scope change.
    if (latestProposal(state.proposals, topic.id)?.status !== "passed") invalidate(topic.id);
    const turn: DiscussionTurn = {
      id: crypto.randomUUID(), topic: topic.id, originalTopic: topic.id, prompt, answer: "", tool, model,
      ...(standalone ? { standalone: true } : {}),
      ...(turnKind ? { turnKind } : {}),
      status: "queued", created: Date.now(),
    };
    publish({
      topics: [topic, ...state.topics.filter(item => item.id !== topic.id)],
      current: topic.id, view: state.view === "new" ? topic.id : state.view,
      drafts: { ...state.drafts, [state.view]: "" }, turns: [...state.turns, turn],
    });
    void save("navigation", turn.id);
  }
  function move(id: string, target: string) {
    const turn = state.turns.find(item => item.id === id);
    if (!turn || turn.status === "running" || turn.status === "queued") return;
    const topic = target === "new" ? routeDiscussion({ ...state, view: "new" }, turn.prompt)
      : state.topics.find(item => item.id === target);
    if (!topic) return;
    invalidate(turn.topic);
    invalidate(topic.id);
    publish({
      turns: state.turns.map(item => item.id === id ? { ...item, topic: topic.id } : item),
      topics: [topic, ...state.topics.filter(item => item.id !== topic.id)],
      current: topic.id, view: topic.id,
    });
    void save("navigation", id);
  }
  const stopping = new Set<string>();
  async function stop(id: string) {
    const turn = state.turns.find(item => item.id === id);
    if (turn?.status === "queued") {
      update(id, { status: "stopped" });
      void save(id);
    } else if (turn?.status === "running") {
      stopping.add(id);
      if (streams.has(id)) {
        const ok = await cancelAgentCliTurn(id).catch(() => false);
        if (!ok && streams.has(id)) {
          stopping.delete(id);
          update(id, { error: "cancel_failed" });
        }
      }
    }
  }
  function notice(id: string, text: string) {
    update(id, { notice: text, unread: true });
    void save(id);
  }
  async function run(id: string, host: LeadContext = { canExecute: false }) {
    const turn = state.turns.find(item => item.id === id);
    if (retired() || turn?.status !== "queued" || state.saveFailed) return;
    update(id, { status: "running" });
    await save(id);
    if (retired() || stopping.delete(id) || state.saveFailed) {
      update(id, { status: "stopped" });
      void save(id);
      return;
    }
    let output = "";
    // The platform listener already batches each request. A second timer
    // here delayed every subsequent fragment, particularly in background tabs.
    let visible = false;
    streams.set(id, text => {
      if (retired() || stopping.has(id)) return;
      output += text;
      if (!visible) {
        const start = output.trimStart();
        if (!start || start.startsWith("{")) return;
        visible = true;
      }
      update(id, { answer: output });
    });
    try {
      const topicTexts = state.turns
        .filter(item => item.topic === turn.topic && item.status !== "stopped")
        .map(item => item.prompt);
      const focusPaths = extractFocusPathsFromTexts([...topicTexts, turn.prompt]);
      const projectContext = await tryResolveProjectContext({
        projectRoot: root,
        repoKey,
        topic: turn.topic,
        paths: focusPaths,
        purpose: "discussion",
        engine: turn.tool,
        currentInstruction: turn.prompt,
      });
      if (retired()) return;
      const sharingBlock = projectContext?.gaps.find(gap =>
        gap.severity === "critical"
        && (
          gap.code === "sharing_engine_blocked"
          || gap.code === "sharing_authorization_required"
          || gap.code === "decision_withheld_by_policy"
        ),
      );
      if (sharingBlock) {
        throw new Error(`sharing_blocked::${sharingBlock.message}`);
      }
      const budgetBlock = projectContext?.gaps.find(gap =>
        gap.severity === "critical" && gap.code === "context_budget_exceeded",
      );
      if (budgetBlock) {
        throw new Error(`context_blocked::${budgetBlock.message}`);
      }
      const projectContextBinding = projectContext ? {
        taskMaterialDigest: projectContext.taskMaterialDigest ?? projectContext.contextDigest,
        policyRevision: projectContext.policyRevision,
        paths: focusPaths,
      } : undefined;
      const result = await runAgentCliTurn({
        discussionOnly: true, discussionRepo: repoKey, requestId: id, tool: turn.tool, model: turn.model, worktreePath: root,
        prompt: discussionPrompt(turn, state.turns, state.proposals, host, projectContext), sandboxMode: "read_only", cliSandbox: "plan_readonly",
        ...(projectContextBinding ? { projectContextBinding } : {}),
      });
      if (retired()) return;
      if (result.requestId !== id || result.exitCode || !result.content.trim()) throw new Error("empty_reply");
      if (stopping.has(id)) {
        update(id, { status: "stopped" });
        return;
      }
      const evaluation = evaluateLeadIntent(result.content, { ...turn, status: "running" }, host);
      const call = evaluation.call;
      const turnKind: DiscussionTurn["turnKind"] = evaluation.segmentation.isProgressQuery
        ? "progress_query"
        : (evaluation.segmentation.hasExplicitReadOnly || evaluation.segmentation.hasExplicitDocsSaveOnly)
          ? "read_only"
          : turn.turnKind;
      const plan = latestProposal(state.proposals, turn.topic);
      const latest = state.turns.filter(item => item.topic === turn.topic).at(-1)?.id === id;
      const reuses = latest && call?.tool === "execute_reviewed" && plan?.status === "passed"
        && host.reviewedRevision === plan.revision && currentProposal(plan, state.proposals, state.turns.filter(item => item.id !== id))
        ? plan.id : undefined;
      const preservesPassed = Boolean(reuses) || turnKind === "progress_query";
      if (latest && !preservesPassed && plan?.status === "passed") invalidate(turn.topic);
      if (latest && call) evaluations.set(id, evaluation);
      update(id, {
        status: "done",
        answer: call?.reply ?? result.content,
        unread: true,
        error: undefined,
        reuses,
        ...(turnKind ? { turnKind } : {}),
      });
      if (latest && call) return call;
    } catch (err) {
      // A native worker may claim the last slot after the last UI refresh.
      if (seatUnavailable(err)) {
        streams.delete(id);
        await waitForAgentCapacity();
        update(id, { status: stopping.has(id) ? "stopped" : "queued" });
        return;
      }
      const stopped = stopping.has(id);
      update(id, { status: stopped ? "stopped" : "failed", error: stopped ? undefined : parseAgentError(err).message, unread: !stopped });
    } finally {
      streams.delete(id);
      stopping.delete(id);
      void save(id);
    }
  }
  function markRead() {
    const read = new Set(state.turns.filter(turn => turn.unread && (state.view === "all" || state.view === turn.topic)).map(turn => turn.id));
    if (!read.size) return;
    publish({ turns: state.turns.map(turn => read.has(turn.id) ? { ...turn, unread: false } : turn) });
    void save(...read);
  }
  function annotate(plan: Proposal, patch: Pick<Partial<Proposal>, "display" | "document">) {
    const latest = state.proposals.find(item => item.id === plan.id && item.digest === plan.digest);
    if (!latest || !isCurrent(latest)) return;
    return replacePlan({ ...latest, ...patch });
  }
  function authorizeCrossEngineShare(topic: string, turnIds: readonly string[]) {
    const targets = new Set(turnIds);
    const updated: string[] = [];
    const nextTurns = state.turns.map(turn => {
      if (turn.topic !== topic || !targets.has(turn.id) || turn.sharedAcrossEngines) return turn;
      updated.push(turn.id);
      return { ...turn, sharedAcrossEngines: true };
    });
    if (!updated.length) return;
    invalidate(topic);
    publish({ turns: nextTurns });
    return save(...updated);
  }
  function acknowledgeTruncation(topic: string, turnIds: readonly string[]) {
    const targets = new Set(turnIds);
    const updated: string[] = [];
    const nextTurns = state.turns.map(turn => {
      if (turn.topic !== topic || !targets.has(turn.id) || turn.truncationAcknowledged) return turn;
      updated.push(turn.id);
      return { ...turn, truncationAcknowledged: true };
    });
    if (!updated.length) return;
    invalidate(topic);
    publish({ turns: nextTurns });
    return save(...updated);
  }
  function markDisplayed(plan: Proposal) {
    if (!plan.digest || !plan.document || plan.display || plan.document.draft || plan.status !== "passed") return;
    return annotate(plan, { display: {
      id: crypto.randomUUID(), digest: plan.digest, document: plan.document.digest, time: Date.now(),
    } });
  }
  return { select, draft, send, run, notice, stop, move, markRead, save, propose, retryReview, dispatchPlan, stopPlan, isCurrent, annotate, authorizeCrossEngineShare, acknowledgeTruncation, markDisplayed,
    evaluationFor: (id: string) => evaluations.get(id),
    snapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
}

export type Discussion = Awaited<ReturnType<typeof loadDiscussion>>;

const noSubscription = () => () => undefined;

export function useDiscussionStatus(store?: Discussion) {
  return useSyncExternalStore(store?.subscribe ?? noSubscription, () => {
    const turns = store?.snapshot().turns;
    if (turns?.some(turn => turn.status === "running") || store?.snapshot().proposals.some(busyProposal)) return "running";
    if (turns?.some(turn => turn.unread)) return "unread";
    return turns?.some(turn => turn.status === "queued") ? "queued" : "idle";
  });
}

export function useLeadDiscussion(repoKey: string, root: string, enabled: boolean) {
  return useQuery({
    queryKey: ["agent-discussion", repoKey, root, workspaceGeneration()],
    queryFn: () => loadDiscussion(repoKey, root),
    enabled, staleTime: "static", gcTime: Infinity, retry: false, networkMode: "always",
  });
}
