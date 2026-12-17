// Only bundled by lead-stress.vite.config.ts, never imported by the normal app.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createRoot } from "react-dom/client";
import { LeadDiscussion, LeadTopics } from "../components/agents/LeadDiscussion";
import { evaluateLeadIntent } from "../components/agents/lead-action";
import { loadDiscussion, type DiscussionTurn } from "../components/agents/lead-discussion";
import {
  buildRequirementSnapshot,
  newProposal,
  proposalDigest,
  readBaseline,
  validateReviewCoverage,
  verifiedProposal,
  type Proposal,
} from "../components/agents/lead-proposal";
import {
  assignedWorkers,
  resolveTeamAndBudgetFromHistory,
  validateTeamAssignment,
} from "../components/agents/pipeline-team";
import { buildChatTerms } from "../components/agents/useLeadIntent";
import type { AgentTaskRecord } from "../components/code-view/agents/agent-types";
import { createTranslator } from "../i18n/messages";
import { runAgentCliTurn } from "../platform/agent-cli-driver";
import type { PipelineEngine } from "../platform/agent-engine-registry";
import { getAgentPipeline } from "../platform/agent-pipeline";
import { execution } from "../platform/lead-execution";
import { batchUpsertWorkspaceRecords, listWorkspaceRecords, upsertWorkspaceRecord } from "../platform/workspace-records";
import "../styles.css";

const scopeKey = "lead-desktop-stress";
const label = getCurrentWindow().label;
const root = document.querySelector<HTMLElement>("#root")!;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const report = (recordKey: string, result: object) => upsertWorkspaceRecord({
  entityType: "user_preference", scopeKey, recordKey, payloadJson: JSON.stringify({ ...result, time: Date.now() }),
});
type Fixture = { root: string; repo: string; token: string; time: number };
interface P0QaRequest {
  root: string;
  repo: string;
  policyRevision: number;
  availableEngines: PipelineEngine[];
  devEngine: PipelineEngine;
  revEngine: PipelineEngine;
  prompt: string;
  goal: string;
  acceptanceCriterion: string;
  evidence: string;
  time: number;
}

async function question(project: Fixture) {
  const started = Date.now();
  try {
    const result = await runAgentCliTurn({ requestId: crypto.randomUUID(), discussionOnly: true, discussionRepo: project.repo,
      tool: "claude_code", model: null, worktreePath: project.root, sandboxMode: "read_only", cliSandbox: "plan_readonly",
      prompt: "Read only marker.txt in this project. Return its single UUID. No network, edits or delegation." });
    return report(label, { repo: project.repo, started, result: result.content.includes(project.token) ? "correct" : "wrong" });
  } catch (error) {
    return report(label, { repo: project.repo, started, result: String(error).slice(0, 180) });
  }
}

// Double rAF includes a WebKit rendering opportunity after React commits.
const painted = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
async function measure(project: Fixture) {
  const pipeline = await getAgentPipeline(project.root, project.repo, 0);
  const store = await loadDiscussion("sample-" + project.repo, project.root);
  const state = store.snapshot();
  for (let i = 0; i < 100; i++) {
    const topic = crypto.randomUUID();
    state.topics.push({ id: topic, title: "Topic " + i });
    for (let j = 0; j < 100; j++) state.turns.push({ id: crypto.randomUUID(), topic, originalTopic: topic, created: i * 100 + j,
      status: "done", prompt: "Prompt " + j, answer: "Test reply **" + j + "**", tool: "codex", model: null });
  }
  state.view = state.current = state.topics[0].id;
  createRoot(root).render(<QueryClientProvider client={new QueryClient()}>
    <LeadTopics store={store} />
    <LeadDiscussion store={store} name="Lead" repoKey={project.repo} root={project.root}
      engines={["codex"]} lead={{ tool: "codex", model: null, reasoningEffort: "default", fastMode: false,
        cliSandbox: "plan_readonly", rawCliSandbox: "plan_readonly", isUsingWorkspaceDefault: true, isInheritingSandbox: false }}
      blocked={false} visible open loading unavailable={false} otherTurns={[]} pipeline={pipeline}
      git={false} inputId="question" onCopy={() => undefined} />
  </QueryClientProvider>);
  await painted();
  const input = document.querySelector<HTMLTextAreaElement>("#question")!;
  const topics = document.querySelectorAll<HTMLButtonElement>(".lead-topics button[title]");
  const switches: number[] = [], echoes: number[] = [];
  for (let i = 1; i <= 40; i++) {
    const start = performance.now();
    topics[i + 1].click();
    await painted();
    switches.push(performance.now() - start);
    if (store.snapshot().view !== state.topics[i].id) throw Error("Topic did not switch");
    store.draft("Message " + i);
    await painted();
    const sent = performance.now();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await painted();
    echoes.push(performance.now() - sent);
    if (root.querySelector(".lead-exchange:last-child .lead-question")?.textContent !== "Message " + i) throw Error("Missing echo");
  }
  const p95 = (values: number[]) => values.sort((a, b) => a - b)[37];
  await store.save();
  await report("perf", { repo: project.repo, samples: switches.length, echo: p95(echoes), switch: p95(switches),
    background: pipeline.runs.filter(run => run.state === "running").length, saved: !store.snapshot().saveFailed });
}

// Exercise real production TS segmentation, intent evaluation, team/budget resolution,
// requirement snapshot, canonical proposal digest, coverage verification, chat terms,
// and Task Board worker assignment without invoking any external model CLI here.
async function runP0QaFrontend(req: P0QaRequest) {
  const topic = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const activeTurn: DiscussionTurn = {
    id: turnId,
    topic,
    originalTopic: topic,
    created: Date.now(),
    status: "running",
    prompt: req.prompt,
    answer: "",
    tool: "codex",
    model: null,
  };
  const syntheticLeadReply = JSON.stringify({
    request: turnId,
    tool: "implement",
    evidence: req.evidence,
    reply: "已记录需求并准备起草评审方案。",
  });
  const evaluation = evaluateLeadIntent(syntheticLeadReply, activeTurn, { canExecute: true, level: "L4" });
  if (
    evaluation.blockedReason
    || evaluation.call?.tool !== "implement"
    || !evaluation.evidenceSpan
    || !evaluation.requiresConfirmation
    || !evaluation.segmentation.hasQuotedMaterial
  ) {
    throw new Error(`Lead intent evaluation failed: ${evaluation.blockedReason ?? "invalid"}`);
  }

  const resolved = resolveTeamAndBudgetFromHistory(
    [evaluation.segmentation.instructionText],
    req.availableEngines,
  );
  if (resolved.team.source !== "explicit" || !resolved.budget.specified || !resolved.budget.valid) {
    throw new Error(`Team/budget resolution failed: ${resolved.team.source}`);
  }
  const pair = resolved.team.pair;
  const budget = resolved.budget.budget;
  if (pair.developer.engine !== req.devEngine || pair.reviewer.engine !== req.revEngine) {
    throw new Error(`Parsed team mismatch: ${pair.developer.engine}/${pair.reviewer.engine}`);
  }
  const teamCheck = validateTeamAssignment(pair, req.availableEngines);
  if (!teamCheck.ok) {
    throw new Error(`Team validation failed: ${teamCheck.reason}`);
  }

  const doneTurn: DiscussionTurn = { ...activeTurn, status: "done", answer: evaluation.call.reply };
  const snapshot = await buildRequirementSnapshot(topic, [doneTurn], "codex");
  if (snapshot.blockingGaps.length > 0 || !snapshot.sourceIds.includes(turnId)) {
    throw new Error(`Unexpected requirement snapshot gaps: ${snapshot.blockingGaps.join(",")}`);
  }

  const baseline = await readBaseline(req.root);
  const proposalReviewer = req.revEngine === "claude_code" ? "claude_code" : "codex";
  const draft = newProposal(
    topic,
    { tool: "codex", model: null },
    { tool: proposalReviewer, model: null },
    [doneTurn],
    [],
  );
  const candidate = {
    title: "result export",
    goal: req.goal,
    scope: "Only create result.out in the isolated task worktree.",
    approach: "Write exact bytes result\\n and verify with unittest.",
    evidence: "test_output.py",
    checks: [{
      id: "AC-01",
      condition: "result.out contains exactly result and one LF",
      method: "python3 -B -m unittest -v",
    }],
    risk: "Remove result.out to rollback.",
    delivery: "result.out only, no git commit or network.",
    decisions: "Use parsed Antigravity developer and Codex read-only reviewer.",
    focus: "Exact output bytes and zero primary-tree edits",
  };
  const withCandidate: Proposal = {
    ...draft,
    schemaVersion: 2,
    baseline,
    candidate,
    requirementDigest: snapshot.digest,
    status: "reviewQueue",
  };
  const digest = await proposalDigest(withCandidate);
  const reviewReport = {
    verdict: "pass" as const,
    evidence: "Verified AC-01 and test_output.py for result.out",
    issues: [],
    checkedCriteria: [{ id: "AC-01", status: "pass" as const }],
  };
  const candidateText = [
    candidate.title, candidate.goal, candidate.scope, candidate.approach, candidate.evidence, candidate.delivery, candidate.decisions,
    ...candidate.checks.map(c => `${c.id} ${c.condition} ${c.method}`),
  ].join("\n");
  const coverage = validateReviewCoverage(candidate.checks, reviewReport, {
    acceptanceIds: snapshot.acceptanceIds,
    keyRequirements: snapshot.keyRequirements,
    candidateText,
  });
  if (!coverage.ok) {
    throw new Error(`Review coverage failed: ${coverage.problem}`);
  }
  const passedPlan: Proposal = {
    ...withCandidate,
    digest,
    status: "passed",
    review: { ...reviewReport, request: draft.reviewRequest, digest },
  };
  if (!await verifiedProposal(passedPlan)) {
    throw new Error("verifiedProposal rejected generated P0 QA proposal");
  }

  const projectScope = JSON.stringify([req.repo, req.root]);
  await batchUpsertWorkspaceRecords([
    {
      entityType: "agent_discussion",
      scopeKey: projectScope,
      recordKey: turnId,
      visibility: "personal",
      payloadJson: JSON.stringify(doneTurn),
    },
    {
      entityType: "agent_proposal",
      scopeKey: projectScope,
      recordKey: passedPlan.id,
      visibility: "personal",
      payloadJson: JSON.stringify(passedPlan),
    },
  ]);

  await execution(req.root, req.repo, passedPlan.id).saveRequirementSnapshot({
    id: crypto.randomUUID(),
    topic,
    revision: passedPlan.revision,
    sourceIds: snapshot.sourceIds,
    payload: {
      schemaVersion: snapshot.schemaVersion,
      topic: snapshot.topic,
      sourceIds: snapshot.sourceIds,
      keyRequirements: snapshot.keyRequirements,
      exclusions: snapshot.exclusions,
      preserveBehaviors: snapshot.preserveBehaviors,
      deliveryLimits: snapshot.deliveryLimits,
      acceptanceIds: snapshot.acceptanceIds,
      gaps: snapshot.gaps,
      sameEngineSegments: snapshot.sameEngineSegments,
    },
    digest: snapshot.digest,
    schemaVersion: snapshot.schemaVersion,
  });

  const pipeline = await getAgentPipeline(req.root, req.repo, 0);
  const intentId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const confirmationReasons = Array.from(new Set([...evaluation.confirmationReasons, "team_or_permission_change"]));
  const chatTerms = buildChatTerms({
    turnId,
    intentId,
    plan: passedPlan,
    project: {
      root: req.root,
      repo: req.repo,
      level: "L4",
      pipeline,
      tasks: new Map(),
      approvals: new Set(),
      availableEngines: req.availableEngines,
      current: () => true,
      refresh: () => undefined,
      open: () => undefined,
      retry: () => undefined,
      errors: {},
    },
    policy: req.policyRevision,
    standalone: false,
    previous: null,
    requestId,
    collaboration: pair,
    budget,
    requirementDigest: snapshot.digest,
    evidenceSpan: {
      startByte: evaluation.evidenceSpan.startByte,
      endByte: evaluation.evidenceSpan.endByte,
    },
  });

  const boardTaskId = `task-${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();
  const boardTask: AgentTaskRecord = {
    id: boardTaskId,
    repoKey: req.repo,
    title: candidate.title,
    goal: req.goal,
    acceptanceCriteria: req.acceptanceCriterion,
    stage: "plan",
    revision: 1,
    deviceWorktreePath: null,
    baseCommit: baseline.head,
    targetCommit: null,
    isWorktreeSnapshot: false,
    diffFingerprint: null,
    contextPaths: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    options: {
      priority: 0,
      autonomy: "L4",
      confirmEach: false,
      autonomousRecovery: true,
      onlineDependencies: false,
      crossEngineRecovery: false,
      budget,
      collaboration: pair,
    },
  };
  const workers = assignedWorkers(boardTask, createTranslator("en"));
  const devWorker = workers.find(worker => worker.presetKey === "developer");
  const revWorker = workers.find(worker => worker.presetKey === "reviewer");
  if (!devWorker || !revWorker) {
    throw new Error("assignedWorkers did not produce developer and reviewer roles");
  }
  const boardRoster = [
    {
      id: devWorker.id,
      label: devWorker.label,
      nativeTool: devWorker.nativeTool,
      model: devWorker.runtime?.model ?? null,
      presetKey: "developer",
      toolInstalled: true,
      canEditWorkspace: true,
      defaultReadOnly: false,
      cliSandbox: devWorker.runtime?.cliSandbox ?? "workspace_write",
    },
    {
      id: revWorker.id,
      label: revWorker.label,
      nativeTool: revWorker.nativeTool,
      model: revWorker.runtime?.model ?? null,
      presetKey: "reviewer",
      toolInstalled: true,
      canEditWorkspace: false,
      defaultReadOnly: true,
      cliSandbox: revWorker.runtime?.cliSandbox ?? "plan_readonly",
    },
  ];

  await report("p0_qa_terms", {
    repo: req.repo,
    topic,
    turnId,
    proposalId: passedPlan.id,
    intentId,
    requestId,
    digest,
    requirementDigest: snapshot.digest,
    evidenceSpan: {
      startByte: evaluation.evidenceSpan.startByte,
      endByte: evaluation.evidenceSpan.endByte,
    },
    collaboration: pair,
    budget,
    confirmationReasons,
    chatTerms,
    boardTask,
    boardRoster,
  });
}

async function test() {
  const opened = Date.now();
  while (Date.now() - opened < 60000) {
    const rows = await listWorkspaceRecords("user_preference", scopeKey);
    const p0Row = rows.find(item => item.recordKey === "p0_qa_request");
    const p0Req = p0Row && JSON.parse(p0Row.payloadJson) as P0QaRequest;
    if (p0Req && p0Req.time >= opened - 5000) {
      if (label === "main") {
        try {
          await runP0QaFrontend(p0Req);
        } catch (error) {
          await report("p0_qa_error", { repo: p0Req.repo, message: String(error).slice(0, 400) });
        }
      }
      return;
    }
    const row = rows.find(item => item.recordKey === "parallel");
    const project = row && JSON.parse(row.payloadJson) as Fixture;
    if (project && project.time >= opened - 500) {
      await Promise.all([question(project), label === "main" ? measure(project) : undefined]);
      return;
    }
    await wait(100);
  }
}
// Vite's development server can also serve HTML files by name. Only the
// dedicated bundled entry should poll for fixtures or start CLI turns.
if (import.meta.env.PROD) {
  if (label === "main") void import("./resident").then(({ resident }) => resident(root));
  void test().catch(error => report("error-" + label, { message: String(error).slice(0, 180) }));
}
