import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DocsContext } from "../docs/handoff";
import { Session } from "../docs/session";
import { docs } from "../../platform/docs";
import { detectNativeAgentTools } from "../../platform/agent-tools";
import { invoke } from "../../platform/desktop-invoke";
import {
  cancelAgentCliTurn, computeWorkspaceDiffFingerprint, listenAgentCliTurnEvents, listenAgentOrchestratorEvents, listenCodexAppServerTurnEvents,
  respondAgentOrchestratorDecision, respondCodexNativeApproval, runAgentCliTurn,
  type AgentCliTurnEvent, type AgentCliTurnResult, type AgentOrchestratorEvent, type CodexAppServerTurnEvent, type OrchestratorPlan,
} from "../../platform/agent-cli-driver";
import type { ProjectPipeline } from "../../platform/agent-pipeline";
import type { CodeReviewChange, CodeReviewPlatform } from "../../platform/code-review";
import type { TerminalPlatform } from "../../platform/terminal";
import type { LocalAgentSession, LocalAgentSessionInput, LocalSessionState } from "../../platform/local-agent-sessions";
import type { AgentRunRecord } from "../code-view/agents/agent-types";
import { createLeadAgent, createSpecialistAgent, listAgentRoles, listAgentTasks, resetInMemoryAgentStoreForTests, saveAgentRole, saveAgentTask } from "../code-view/agents/agent-storage";
import { ActiveTaskProvider } from "../github/ActiveTaskContext";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import { loadDiscussion } from "./lead-discussion";
import { AgentsWorkspace } from "./AgentsWorkspace";
import { createAgentPresenceStore } from "./agent-presence-store";
import type { CompareRunRecord } from "./compare/compare-run";
import { AgentSessionTerminal } from "./AgentSessionTerminal";
import type { NativePreviewTurn } from "./native-session-reader";

vi.mock("../../platform/desktop-invoke", () => ({ invoke: vi.fn() }));
vi.mock("../../platform/agent-cli-driver", async (original) => ({
  ...await original<typeof import("../../platform/agent-cli-driver")>(),
  runAgentCliTurn: vi.fn(),
  cancelAgentCliTurn: vi.fn().mockResolvedValue(true),
  computeWorkspaceDiffFingerprint: vi.fn().mockResolvedValue({ headCommit: "b-base", fingerprint: "b-tree", dirtyFiles: [] }),
  listenAgentCliTurnEvents: vi.fn(),
  listenAgentOrchestratorEvents: vi.fn(),
  listenCodexAppServerTurnEvents: vi.fn(),
  respondAgentOrchestratorDecision: vi.fn(),
  respondCodexNativeApproval: vi.fn(),
}));
vi.mock("../../platform/agent-tools", async (original) => ({
  ...await original<typeof import("../../platform/agent-tools")>(),
  detectNativeAgentTools: vi.fn().mockResolvedValue([{
    id: "codex", displayName: "Codex", binaryName: "codex", available: true,
    launchSupported: true, resolvedPath: "/bin/codex", launchMode: "terminal",
  }]),
}));

const main = "/fixture/repo";
const tree = "/fixture/worktrees/B";
const cwd = tree + "/apps/frontend";
const summary: LocalAgentSession = {
  localSessionId: "local-A", repositoryId: "repo", engine: "codex", source: "codex",
  profile: "/fixture/profile", providerSessionId: "native-A", title: "Migration conversation",
  branch: "B", cwd, worktreePath: tree, updatedAt: Date.UTC(2026, 0, 1),
  taskId: null, roleId: null, compareRunId: null,
};
const unviewed: LocalAgentSession = { ...summary, localSessionId: "local-Z", providerSessionId: "native-Z", title: "Unviewed conversation" };

function turn(n: number, { question = "Question " + n, answer = "Answer " + n } = {}): NativePreviewTurn {
  return { id: "turn-" + n, items: [
    { id: "question-" + n, role: "user", text: question },
    { id: "answer-" + n, role: "assistant", text: answer },
  ] };
}

function databaseFixture(staticAllowed = true, dynamicAllowed = true) {
  return {
    snapshot: {
      id: "fixture-snapshot", sourceId: "fixture", capturedAt: "2026-01-01T00:00:00Z", fingerprint: "fixture",
      database: { name: "fixtures", databaseType: "sqlite" as const, version: "3.40.1" },
      schemas: [{ name: "main", views: [], enums: [], tables: ["orders", "invoices"].map((name) => ({
        key: { kind: "table" as const, schema: "main", name }, tableKind: "ordinary" as const,
        columns: [], constraints: [], foreignKeys: [], indexes: [], primaryKey: null, comment: null,
      })) }],
    },
    semantics: { annotations: [], orphanedAnnotations: [], domainGroups: [], savedViews: [], layout: null,
      logicalRelationships: [], ignoredRelationshipInferences: [] },
    ontologyDefinitions: [], staticAllowed, dynamicAllowed,
  };
}

function project(activeTree = main, savedRoot = main, files: CodeReviewChange[] = []): CodeReviewPlatform {
  const current = { id: "code", savedProjectId: "saved", key: "repo", name: "Project", git: "ready" as const, baseline: "123456" };
  return {
    current: () => Promise.resolve(current),
    choose: () => Promise.resolve(null),
    changes: vi.fn().mockResolvedValue({ files, limited: false, git: {
      head: current.baseline, branch: activeTree === main ? "main" : "B",
      worktrees: [main, tree].map(path => ({ path, branch: path === main ? "main" : "B", current: path === activeTree, primary: path === main })),
    } }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
    projects: {
      list: () => Promise.resolve({ groups: [], projects: [{ id: "saved", name: "Project", path: savedRoot, pinned: false, missing: false }] }),
      open: () => Promise.resolve(current), editGroups: () => Promise.resolve(), relocate: () => Promise.resolve(null),
      remove: () => Promise.resolve(null), pin: () => Promise.resolve(),
    },
  };
}

let rows: LocalAgentSession[];
let links: Record<string, string>;
let linkedRuns: AgentRunRecord[];
let linkedBoards: CompareRunRecord[];
let turns: NativePreviewTurn[];
let externalSessions: LocalAgentSession[];
let externalTurns: Record<string, NativePreviewTurn[]>;
let readerError: string | null;
let discoveryError: string | null;
let discoverable: LocalAgentSession[];
let nativeArchived: LocalAgentSession[];
let bookmarks: Map<string, string>;
let createdSessions: number;
let sessionStates: Map<string, LocalSessionState>;
let beforeSessionSave: (() => Promise<void>) | undefined;
let beforeTaskLookup: (() => Promise<void>) | undefined;
let pipelineFixture: ProjectPipeline | null;

function transport() {
  vi.mocked(invoke).mockImplementation(async (command, rawArgs) => {
    await Promise.resolve(); // The transport always replies on a later microtask.
    const args = rawArgs as Record<string, unknown> | undefined;
    switch (command) {
      case "get_agent_pipeline": return pipelineFixture ?? {
        plans: [], runs: [], events: [], limits: { project: 2, codex: 2, claude_code: 2, antigravity: 2 },
      };
      case "set_lead_demand": return;
      case "update_agent_pipeline": return true;
      case "get_agent_pipeline_handoff": return null;
      case "read_agent_handoff": return null;
      case "list_agent_project_memory": return [];
      case "code_review_create_managed_worktree":
        return { path: tree, name: "task-fixture", branch: "nodal/task-fixture", head: "b-base", reused: false };
      case "discover_codex_sessions": {
        if (discoveryError) throw new Error(discoveryError);
        const sessions = args?.archived ? nativeArchived : discoverable;
        for (const discovered of sessions) {
          const existing = rows.find(row => row.providerSessionId === discovered.providerSessionId);
          if (!existing) rows.push(discovered);
          const id = existing?.localSessionId ?? discovered.localSessionId;
          if (sessionStates.get(id) !== "deleted") sessionStates.set(id, args?.archived ? "archived" : "active");
        }
        return { nextCursor: null, sessions: sessions.map(s => ({ ...s, updatedAt: new Date(s.updatedAt).toISOString() })) };
      }
      case "discover_external_agent_sessions": {
        const sessions = externalSessions.filter(s => s.engine === args?.engine);
        for (const session of sessions) {
          if (!rows.some(row => row.localSessionId === session.localSessionId)) rows.push(session);
        }
        return { count: sessions.length, nextCursor: null };
      }
      case "list_local_agent_sessions": {
        const filter = args?.worktreePath;
        const scope = args?.filter as { compareRunId?: string; roleId?: string; taskId?: string; archived?: boolean } | undefined;
        const offset = Number(args?.offset ?? 0);
        const state = scope?.archived ? "archived" : "active";
        return rows.filter(s => (sessionStates.get(s.localSessionId) ?? "active") === state
          && (!filter || s.worktreePath === filter) && (!scope?.compareRunId || s.compareRunId === scope.compareRunId)
          && (!scope?.roleId || s.roleId === scope.roleId) && (!scope?.taskId || s.taskId === scope.taskId)).slice(offset, offset + 50);
      }
      case "set_local_agent_session_state":
        sessionStates.set(String(args?.localSessionId), args?.sessionState as LocalSessionState);
        return;
      case "list_local_session_run_links": return { ...links };
      case "list_local_session_runs": return linkedRuns.filter(run => links[run.id] === args?.localSessionId).map(run => JSON.stringify(run));
      case "find_task_local_session":
        if (beforeTaskLookup) await beforeTaskLookup();
        return rows.find(row => row.taskId === args?.taskId && row.roleId === args?.roleId && row.worktreePath === args?.worktreePath) ?? null;
      case "get_legacy_session_engines": return [];
      case "list_linked_comparisons": return linkedBoards.map(board => JSON.stringify(board));
      case "read_local_session_cursor": return bookmarks.get(String(args?.localSessionId)) ?? null;
      case "save_local_session_cursor": {
        const key = String(args?.localSessionId);
        if (typeof args?.cursor === "string") bookmarks.set(key, args.cursor);
        else bookmarks.delete(key);
        return;
      }
      case "read_codex_session_page":
      case "read_external_agent_session_page": {
        if (readerError) throw new Error(readerError);
        const transcript = command === "read_codex_session_page" ? turns : externalTurns[String(args?.localSessionId)] ?? [];
        const before = args?.cursor == null ? transcript.length : Number(args.cursor);
        const start = Math.max(0, before - 12);
        return { turns: transcript.slice(start, before), nextCursor: start ? String(start) : null };
      }
      case "save_local_agent_sessions": {
        const inputs = args?.inputs as LocalAgentSessionInput[];
        if (beforeSessionSave) await beforeSessionSave();
        return inputs.map(input => {
          const prior = rows.find(s => input.localSessionId ? s.localSessionId === input.localSessionId
            : Boolean(input.providerSessionId) && s.providerSessionId === input.providerSessionId);
          const seed = input.providerSessionId === unviewed.providerSessionId ? unviewed : summary;
          const saved: LocalAgentSession = { ...seed, ...prior, ...input,
            profile: input.profile ?? seed.profile, providerSessionId: input.providerSessionId ?? prior?.providerSessionId ?? null,
            localSessionId: prior?.localSessionId ?? input.localSessionId ?? (input.providerSessionId ? seed.localSessionId : `created-${++createdSessions}`) };
          rows = [...rows.filter(s => s.localSessionId !== saved.localSessionId), saved];
          if (input.runId) links[input.runId] = saved.localSessionId;
          return saved;
        });
      }
      case "validate_local_session_execution": return rows.find(s => s.localSessionId === args?.localSessionId);
      case "cancel_agent_cli_turn": return true;
      case "validate_codex_session_execution":
      case "snapshot_legacy_agent_sessions":
      case "claim_legacy_agent_sessions":
      case "migrate_local_agent_runs": return;
      default: throw new Error("Unexpected desktop IPC " + command);
    }
  });
}

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });

function workspace(codeReview: CodeReviewPlatform, queryClient: QueryClient, onOpen = vi.fn(), offlineMode = false, visible = true) {
  return <QueryClientProvider client={queryClient}>
    <AgentsWorkspace nativeSessionsEnabled codeReview={codeReview} offlineMode={offlineMode} visible={visible}
      managedWorktrees={[]} onOpenWorktreeChanges={onOpen} />
  </QueryClientProvider>;
}

function changeScope() {
  fireEvent.change(screen.getByRole("combobox", { name: "Worktree scope" }), { target: { value: "all" } });
}

describe("project-native Codex conversations", () => {
  let emitCli: ((event: AgentCliTurnEvent) => void) | undefined;
  let emitOrchestrator: ((event: AgentOrchestratorEvent) => void) | undefined;
  let emitCodex: ((event: CodexAppServerTurnEvent) => void) | undefined;

  beforeEach(() => {
    resetInMemoryAgentStoreForTests();
    localStorage.clear();
    pipelineFixture = null;
    vi.clearAllMocks();
    vi.mocked(computeWorkspaceDiffFingerprint).mockReset();
    vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({ headCommit: "b-base", fingerprint: "b-tree", dirtyFiles: [] });
    emitOrchestrator = undefined;
    emitCli = undefined;
    vi.mocked(listenAgentCliTurnEvents).mockImplementation(listener => {
      emitCli = listener;
      return Promise.resolve(() => { if (emitCli === listener) emitCli = undefined; });
    });
    vi.mocked(listenAgentOrchestratorEvents).mockImplementation((listener) => {
      emitOrchestrator = listener;
      return Promise.resolve(() => { if (emitOrchestrator === listener) emitOrchestrator = undefined; });
    });
    vi.mocked(respondAgentOrchestratorDecision).mockResolvedValue(true);
    vi.mocked(respondCodexNativeApproval).mockResolvedValue(true);
    vi.mocked(listenCodexAppServerTurnEvents).mockImplementation((listener) => {
      emitCodex = listener;
      return Promise.resolve(() => { if (emitCodex === listener) emitCodex = undefined; });
    });
    vi.mocked(detectNativeAgentTools).mockReset();
    vi.mocked(detectNativeAgentTools).mockResolvedValue([{
      id: "codex", displayName: "Codex", binaryName: "codex", available: true,
      launchSupported: true, resolvedPath: "/bin/codex", launchMode: "terminal",
    }]);
    rows = [];
    discoverable = [summary, unviewed];
    nativeArchived = [];
    links = {};
    linkedRuns = [];
    linkedBoards = [];
    bookmarks = new Map();
    createdSessions = 0;
    sessionStates = new Map();
    beforeSessionSave = undefined;
    beforeTaskLookup = undefined;
    turns = [turn(1)];
    externalSessions = [];
    externalTurns = {};
    readerError = null;
    discoveryError = null;
    transport();
    vi.mocked(runAgentCliTurn).mockImplementation(async input => {
      await Promise.resolve();
      turns.push(turn(2));
      return { requestId: input.requestId, providerSessionId: "native-A", content: "Answer 2", exitCode: 0, completedAt: new Date().toISOString() };
    });
  });

  it("keeps Lead chat independent of the selected task tree, restores drafts and routes late replies", async () => {
    const query = client();
    query.setQueryData(["agent-pipeline-runtime"], { distribution: "community" });
    const code = project(tree);
    const view = render(workspace(code, query));
    fireEvent.click(await screen.findByRole("button", { name: "Lead chat" }));
    const message = () => screen.getByRole("textbox", { name: "Message the Lead" });
    const send = () => screen.getByRole("button", { name: "Send" });
    const first = await screen.findByRole("textbox", { name: "Message the Lead" });
    expect(first).toHaveAttribute("wrap", "soft");
    expect(screen.getByRole("heading", { name: "What would you like to explore?" })).toBeVisible();
    expect(screen.getByTitle("Reading " + main)).toHaveTextContent("repo");
    expect(send()).toBeDisabled();
    fireEvent.change(first, { target: { value: "Home page" } });
    await waitFor(() => expect(send()).toBeEnabled());
    let complete: (() => void) | undefined;
    vi.mocked(runAgentCliTurn).mockImplementationOnce(input => new Promise(resolve => {
      complete = () => resolve({ requestId: input.requestId, content: "Home answer", exitCode: 0,
        completedAt: new Date().toISOString(), providerSessionId: "private" });
    }));
    fireEvent.keyDown(first, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(fireEvent.keyDown(first, { key: "Enter", shiftKey: true })).toBe(true);
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    fireEvent.click(send());
    expect(screen.queryByRole("heading", { name: "What would you like to explore?" })).toBeNull();
    expect(message()).toHaveFocus();
    expect(message()).toHaveValue("");
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(1));
    const submitted = vi.mocked(runAgentCliTurn).mock.calls[0][0];
    expect(submitted).toMatchObject({ discussionOnly: true, tool: "codex", worktreePath: main, sandboxMode: "read_only", cliSandbox: "plan_readonly" });
    expect(submitted.orchestration).toBeUndefined();
    expect(submitted.providerSessionId).toBeUndefined();
    act(() => emitCli?.({ requestId: submitted.requestId, kind: "delta", text: "Looking at the home page" }));
    expect(await screen.findByText("Looking at the home page")).toBeVisible();
    fireEvent.change(message(), { target: { value: "另外，支付回调" } });
    fireEvent.click(send());
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(2));
    expect(vi.mocked(runAgentCliTurn).mock.calls[1][0].prompt).not.toContain("Home page");
    const topics = within(screen.getByRole("navigation", { name: "Topics" }));
    fireEvent.click(topics.getByRole("button", { name: /支付回调/ }));
    fireEvent.change(message(), { target: { value: "What if the event repeats?" } });
    act(() => { complete?.(); });
    await waitFor(() => expect(topics.getByLabelText("Unread")).toBeVisible());
    expect(screen.queryByText("Home answer")).toBeNull();
    fireEvent.click(topics.getByRole("button", { name: /Home page/ }));
    expect(screen.getByText("Home answer")).toBeVisible();
    expect(message()).toHaveValue("");
    fireEvent.click(topics.getByRole("button", { name: /支付回调/ }));
    expect(message()).toHaveValue("What if the event repeats?");
    expect(topics.queryByRole("button", { name: "All conversations" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    expect(screen.getByText("Home answer")).toBeVisible();
    expect(screen.getByRole("region", { name: "Lead chat" })).toHaveTextContent("All conversations");
    fireEvent.click(topics.getByRole("button", { name: /支付回调/ }));
    expect(message()).toHaveValue("What if the event repeats?");
    fireEvent.click(screen.getByRole("button", { name: "Task board" }));
    expect(await screen.findByRole("heading", { name: "Task pipeline" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Lead chat" }));
    view.unmount();
    render(workspace(code, query));
    expect(await screen.findByRole("textbox", { name: "Message the Lead" })).toHaveValue("What if the event repeats?");
    expect(invoke).not.toHaveBeenCalledWith("code_review_create_managed_worktree", expect.anything());
    expect(await listAgentTasks("repo")).toHaveLength(0);
  });

  function singleWriter() {
    const query = client();
    query.setQueryData(["agent-pipeline-runtime"], { distribution: "community" });
    pipelineFixture = { plans: [], events: [], limits: { project: 1, codex: 1, claude_code: 1, antigravity: 1 },
      runs: [{ id: "writer", planId: "plan", planVersion: 1, stepId: "write", engine: "codex", writes: true,
        attempt: 1, state: "running", decisionId: null, cancelRequested: false, startedAtMs: 12, updatedAtMs: 13,
        recoveredAtMs: null, resultJson: null }] };
    return query;
  }

  it("signals foreground priority on a single seat and releases only the withdrawn question", async () => {
    const query = singleWriter();
    render(workspace(project(main), query));
    fireEvent.click(await screen.findByRole("button", { name: "Lead chat" }));
    const input = await screen.findByRole("textbox", { name: "Message the Lead" });
    fireEvent.change(input, { target: { value: "Payment question" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("set_lead_demand",
      expect.objectContaining({ waiting: true, repo: "repo", tool: "codex" })));
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /withdraw/i }));
    expect(invoke).toHaveBeenCalledWith("set_lead_demand", expect.objectContaining({ waiting: false }));
    expect(cancelAgentCliTurn).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "Next question" } });
    fireEvent.keyDown(input, { key: "Enter" });
    pipelineFixture = { ...pipelineFixture!, runs: [] };
    await act(() => query.invalidateQueries({ queryKey: ["agent-pipeline"] }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledOnce());
    expect(vi.mocked(runAgentCliTurn).mock.calls[0][0].prompt).toContain("Next question");
  });

  it.skipIf(!process.env.NODAL_LEAD_PERF)("measures Lead echo and switching with 10,000 cached messages", async () => {
    const query = singleWriter();
    const store = await loadDiscussion("repo", main);
    const state = store.snapshot();
    for (let i = 0; i < 100; i++) {
      const topic = crypto.randomUUID();
      state.topics.push({ id: topic, title: "Topic " + i });
      for (let j = 0; j < 100; j++) state.turns.push({ id: crypto.randomUUID(), topic, originalTopic: topic,
        created: i * 100 + j, status: "done", prompt: "Prompt " + j, answer: "Test reply **" + j + "**",
        tool: "codex", model: null });
    }
    state.view = state.current = state.topics[0].id;
    query.setQueryData(["agent-discussion", "repo", main, null], store);
    render(workspace(project(main), query));
    fireEvent.click(await screen.findByRole("button", { name: "Lead chat" }));
    const input = await screen.findByRole("textbox", { name: "Message the Lead" });
    const switches: number[] = [], echoes: number[] = [];
    const topics = document.querySelectorAll<HTMLButtonElement>(".lead-topics button[title]");
    for (let i = 1; i <= 40; i++) {
      const start = performance.now();
      fireEvent.click(topics[i]);
      switches.push(performance.now() - start);
      expect(store.snapshot().view).toBe(state.topics[i].id);
      fireEvent.change(input, { target: { value: "Message " + i } });
      const sent = performance.now();
      fireEvent.keyDown(input, { key: "Enter" });
      const last = document.querySelector(".lead-exchange:last-child .lead-question");
      echoes.push(performance.now() - sent);
      expect(last?.textContent).toBe("Message " + i);
      await act(() => store.save());
    }
    const p95 = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
    process.stdout.write(JSON.stringify({ echoP95: p95(echoes), switchP95: p95(switches) }) + "\n");
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    expect(p95(echoes)).toBeLessThan(200);
    expect(p95(switches)).toBeLessThan(300);
  }, 60000);

  it("keeps focus and dispatches a Lead question when a live writer also appears in the queue", async () => {
    const query = client();
    query.setQueryData(["agent-pipeline-runtime"], { distribution: "community" });
    pipelineFixture = { plans: [], runs: [], events: [], limits: { project: 2, codex: 2, claude_code: 2, antigravity: 2 } };
    render(workspace(project(main), query));
    fireEvent.click(await screen.findByRole("button", { name: "Lead chat" }));
    const input = await screen.findByRole("textbox", { name: "Message the Lead" });
    input.focus();
    fireEvent.change(input, { target: { value: "How does payment deduplication work?" } });
    act(() => emitOrchestrator?.({
      kind: "delegation_started", background: true, contextId: "queue", repoKey: "repo", leadSessionId: "lead",
      taskId: "home", requestId: "writer", targetRoleId: "builder", targetTool: "codex", worktreePath: tree, mode: "write",
    }));
    pipelineFixture = { ...pipelineFixture, runs: [{
      id: "writer", planId: "home-plan", planVersion: 1, stepId: "implement", engine: "codex", writes: true,
      attempt: 1, state: "running", decisionId: null, cancelRequested: false, startedAtMs: 12, updatedAtMs: 13,
      recoveredAtMs: null, resultJson: null,
    }] };
    await act(() => query.invalidateQueries({ queryKey: ["agent-pipeline"] }));
    act(() => emitCli?.({ requestId: "writer", kind: "delta", text: "Editing homepage" }));
    expect(input).toHaveFocus();
    expect(input).toHaveValue("How does payment deduplication work?");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledOnce());
    expect(vi.mocked(runAgentCliTurn).mock.calls[0][0]).toMatchObject({
      discussionOnly: true, tool: "codex", worktreePath: main, sandboxMode: "read_only",
    });
  });

  it("keeps the chosen reviewer across Lead replies without changing other topics", async () => {
    const installed = await detectNativeAgentTools();
    vi.mocked(detectNativeAgentTools).mockResolvedValue([...installed, {
      ...installed[0], id: "claude_code", displayName: "Claude Code", binaryName: "claude",
    }]);
    const query = client();
    query.setQueryData(["agent-pipeline-runtime"], { distribution: "community" });
    render(workspace(project(), query));
    fireEvent.click(await screen.findByRole("button", { name: "Lead chat" }));
    const send = async (value: string, count: number) => {
      fireEvent.change(await screen.findByRole("textbox", { name: "Message the Lead" }), { target: { value } });
      const button = screen.getByRole("button", { name: "Send" });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      await waitFor(() => expect(screen.getAllByText("Answer 2")).toHaveLength(count));
    };
    const reviewer = () => {
      fireEvent.click(screen.getByText("Proposal and review options"));
      return screen.getByRole("combobox", { name: "Independent reviewer" });
    };
    await send("Home page", 1);
    fireEvent.change(reviewer(), { target: { value: "claude_code" } });
    await send("Keep the login link", 2);
    expect(reviewer()).toHaveValue("claude_code");
    fireEvent.click(screen.getByRole("button", { name: "New topic" }));
    await send("Payments", 1);
    expect(reviewer()).toHaveValue("codex");
  });

  it.each(["manual", "conflict", "chat", "reuse", "decision", "changed", "empty", "standalone", "baseline", "switch-view", "review-only", "discuss"])("requires a verified execution ticket via %s", async mode => {
    pipelineFixture = { policy: { revision: 4, autonomy: "L4", rollout: "auto" }, leadRequests: [],
      plans: [], runs: [], events: [], limits: { project: 2, codex: 2, claude_code: 2, antigravity: 2 } };
    const pipeline = pipelineFixture;
    const original = vi.mocked(invoke).getMockImplementation()!;
    let stale = mode === "baseline";
    const task = {
      id: "lead-fixture", repoKey: "repo", title: "Home refresh", goal: "Keep login\nDraft only until confirmed. No publishing.",
      acceptanceCriteria: "[AC-01] Login remains visible — Keyboard navigation", stage: "plan" as const,
      revision: 1, deviceWorktreePath: tree, baseCommit: "b-base", targetCommit: null, isWorktreeSnapshot: false,
      options: { autonomy: "L4" as const, priority: 0, confirmEach: false }, diffFingerprint: null, contextPaths: [],
      createdAt: "2026-12-11T00:00:00Z", updatedAt: "2026-12-11T00:00:00Z",
    };
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command !== "lead_execution") return original(command, args);
      const { action, proposal } = args as {
        action: { kind: string; ticket?: string; preview?: boolean; chat?: string; intentId?: string; desktopConfirmed?: boolean; evidenceSpan?: { startByte: number; endByte: number } };
        proposal: string;
      };
      if (action.kind === "listIntents") return [];
      if (action.kind === "saveIntent") return null;
      if (action.kind === "saveRequirementSnapshot") return null;
      if (action.kind === "cancelIntent") return { revoked: 1 };
      if (action.kind === "review" && action.preview) {
        if (stale) throw new Error("baseline");
        if (mode === "changed") {
          const input = screen.getByRole("textbox", { name: "Message the Lead" });
          fireEvent.change(input, { target: { value: "Hold on" } });
          fireEvent.keyDown(input, { key: "Enter" });
        }
        return { ticket: null, files: null };
      }
      if (action.kind === "review" && !action.ticket) {
        if (stale) throw new Error("baseline");
        if (action.chat) {
          expect(action.desktopConfirmed).toBe(true);
          expect(action.intentId).toBeTruthy();
          expect(action.evidenceSpan).toBeDefined();
        }
        return { ticket: "native", files: null };
      }
      if (action.kind === "review") {
        expect(action).toMatchObject({ ticket: "native", policy: 4, level: "L4", online: false, cross: false });
        if (action.chat) {
          expect(action.desktopConfirmed).toBe(true);
          expect(action.intentId).toBeTruthy();
          expect(action.evidenceSpan).toBeDefined();
        }
        await saveAgentTask(task);
        const topic = query.getQueryData<Awaited<ReturnType<typeof loadDiscussion>>>(["agent-discussion", "repo", main, null])!.snapshot().current;
        pipelineFixture = { ...pipeline, leadRequests: [{ proposal, topic,
          taskId: task.id, taskRevision: 1, revision: 1, plan: null, version: null, state: "pending" }] };
        return { taskId: task.id };
      }
      if (action.kind === "start") {
        pipelineFixture = { ...pipeline, leadRequests: pipelineFixture!.leadRequests!.map(row => ({ ...row, state: "planning" })) };
        return { task, run: "native-plan" };
      }
      return null;
    });
    const query = client();
    query.setQueryData(["agent-pipeline-runtime"], { distribution: "community" });
    const session = new Session();
    session.root = { id: "docs", key: "folder", path: "/notes", git: null, name: null, watching: true };
    const openDocs = vi.fn();
    let needsDecision = mode === "decision" || mode === "empty";
    let finishReview: () => void = () => {};
    const held = new Promise<void>(resolve => { finishReview = resolve; });
    let document = "";
    const file = () => Promise.resolve({ text: document, version: "version" });
    const spies = [
      vi.spyOn(session, "init").mockResolvedValue(),
      vi.spyOn(docs, "mkdir").mockResolvedValue(),
      vi.spyOn(docs, "save").mockImplementation((_folder, _path, content) => {
        document = content;
        return file();
      }),
      vi.spyOn(docs, "read").mockImplementation(file),
      vi.spyOn(docs, "proposalBaseline").mockResolvedValue({ headCommit: "b-base", fingerprint: "b-tree", dirtyFiles: [] }),
    ];
    try {
      vi.mocked(runAgentCliTurn).mockImplementation(input => {
        const message = mode === "discuss" ? "开始执行" : "就照咱们商量的办，辛苦你了";
        const select = input.prompt.endsWith(JSON.stringify(message));
        const content = select ? mode === "discuss" ? "Discussing the words only." : JSON.stringify({
          request: input.requestId, evidence: message, reply: "Understood.",
          tool: mode === "reuse" ? "execute_reviewed" : mode === "review-only" ? "review_plan" : "implement",
        }) : input.prompt.includes("Draft a concrete") ? JSON.stringify({
          title: "Home refresh", goal: "Keep login", scope: "Home only", approach: "Layout change",
          evidence: "index.html", risk: "Rollback layout", decisions: "Keep header", delivery: "No new packages",
          focus: "Accessibility", checks: [{ id: "AC-01", condition: "Login remains visible", method: "Keyboard navigation" }],
        }) : input.prompt.includes("independent reviewer")
          ? JSON.stringify(needsDecision ? { verdict: "decision", evidence: "Missing scope", issues: [
            { severity: "choice", problem: "Choose site", evidence: "No files", recommendation: "Clarify" },
          ] } : { verdict: "pass", evidence: "Login anchor exists", issues: [], checkedCriteria: [{ id: "AC-01", status: "pass" }] }) : "Keep the login link";
        const response = { requestId: input.requestId, content, exitCode: 0, providerSessionId: null, completedAt: "now" };
        return mode === "switch-view" && input.prompt.includes("independent reviewer")
          ? held.then(() => response) : Promise.resolve(response);
      });
      const code = project();
      if (mode === "empty" || mode === "standalone") {
        const ready = await code.current();
        if (!ready) throw new Error("Missing fixture");
        code.current = () => Promise.resolve({ ...ready, git: "noBaseline", baseline: null });
        vi.mocked(computeWorkspaceDiffFingerprint).mockImplementation(path => Promise.resolve(path === main
          ? { headCommit: null, fingerprint: "empty", dirtyFiles: [mode === "standalone" ? "existing.js" : "docs/Nodal-Plans/home/draft-v001.md"] }
          : { headCommit: "b-base", fingerprint: "b-tree", dirtyFiles: [] }));
      }
      render(<DocsContext.Provider value={{ session, repo: "repo", canTask: true, register: vi.fn(), forward: vi.fn(),
        clear: vi.fn(), openCode: vi.fn(), openDocs, located: vi.fn() }}>{workspace(code, query)}</DocsContext.Provider>);
      fireEvent.click(await screen.findByRole("button", { name: "Lead chat" }));
      const input = await screen.findByRole("textbox", { name: "Message the Lead" });
      fireEvent.change(input, { target: { value: "Discuss homepage" } });
      const send = screen.getByRole("button", { name: "Send" });
      await waitFor(() => expect(send).toBeEnabled());
      fireEvent.click(send);
      const options = await screen.findByText("Proposal and review options");
      if (mode === "manual" || mode === "conflict" || mode === "reuse") {
        fireEvent.click(options);
        fireEvent.click(await screen.findByRole("button", { name: "Draft & review" }));
        expect(await screen.findByText("Review passed")).toBeVisible();
      }
      if (mode === "manual" || mode === "conflict") {
        expect(runAgentCliTurn).toHaveBeenCalledTimes(3);
        expect(docs.save).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText("Proposal and review options"));
        fireEvent.click(screen.getByRole("button", { name: "Save to Docs" }));
        const open = await waitFor(() => {
          const button = screen.getByRole("button", { name: "Open in Docs" });
          expect(button).toBeEnabled();
          return button;
        }, { timeout: 3_500 });
        fireEvent.click(open);
        await waitFor(() => expect(openDocs).toHaveBeenCalledOnce());
        expect(session.active?.path).toMatch(/^Nodal-Plans\/[^/]+\/v001\.md$/);
        expect(document).toContain("AC-01");
        expect(document).not.toContain("Discuss homepage");
        expect(await listAgentTasks("repo")).toHaveLength(0);
        expect(invoke).not.toHaveBeenCalledWith("code_review_create_managed_worktree", expect.anything());
        fireEvent.click(screen.getByText(/Read proposal/));
        fireEvent.click(await screen.findByRole("button", { name: "Check execution settings" }));
        const launch = await screen.findByRole("button", { name: "Confirm and execute" }, { timeout: 3_500 });
        expect(runAgentCliTurn).toHaveBeenCalledTimes(3);
        expect(await listAgentTasks("repo")).toHaveLength(0);
        if (mode === "conflict") {
          document += "External edit";
          fireEvent.click(launch);
          await screen.findByRole("alert");
          expect(await listAgentTasks("repo")).toHaveLength(0);
          expect(runAgentCliTurn).toHaveBeenCalledTimes(3);
          return;
        }
        fireEvent.click(launch);
      } else {
        const start = () => {
          fireEvent.change(input, { target: { value: mode === "discuss" ? "开始执行" : "就照咱们商量的办，辛苦你了" } });
          fireEvent.keyDown(input, { key: "Enter" });
        };
        if (mode === "standalone") {
          const option = await screen.findByRole("checkbox", { name: /Standalone site/ });
          expect(option).not.toBeChecked();
          fireEvent.click(option);
          start();
          // Standalone stays sticky per topic view so follow-ups preserve isolation.
          expect(option).toBeChecked();
        } else start();
        if (mode === "discuss" || mode === "review-only") {
          await screen.findByText(mode === "discuss" ? "Discussing the words only." : "Review passed");
          expect(invoke).not.toHaveBeenCalledWith("lead_execution", expect.anything());
          return;
        }
        if (mode === "chat") start();
        if (mode === "switch-view") {
          await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(4));
          for (const [request] of vi.mocked(runAgentCliTurn).mock.calls.slice(2)) {
            expect(request.prompt).toContain("The user requested execution");
            expect(request.prompt).toContain("does not grant new permissions");
          }
          fireEvent.click(screen.getByRole("button", { name: "Task board" }));
          fireEvent.click(screen.getByRole("button", { name: /^Lead chat/ }));
          await act(async () => { finishReview(); await held; });
          expect(screen.queryByText(/project, version or authorization changed/i)).toBeNull();
        }
        if (stale) {
          await screen.findByText("Project files changed or could not be verified. Create a new version.");
          expect(await listAgentTasks("repo")).toHaveLength(0);
          stale = false;
          start();
        }
        if (needsDecision) {
          expect(await screen.findByText(/The review needs your input/)).toHaveTextContent("Choose site");
          expect(invoke).not.toHaveBeenCalledWith("lead_execution", expect.anything());
          if (mode === "decision") return;
          needsDecision = false;
          start();
          await waitFor(() => expect(vi.mocked(runAgentCliTurn).mock.calls[5][0].prompt).toContain("Choose site"));
        }
        if (mode === "changed") {
          await screen.findByText("Hold on");
          expect(await listAgentTasks("repo")).toHaveLength(0);
          return;
        }
        // Desktop confirmation card MUST appear before any ticket issuance or task execution.
        const confirmCard = await screen.findByRole("region", { name: "Confirm execution" });
        expect(await listAgentTasks("repo")).toHaveLength(0);
        const preClickTickets = vi.mocked(invoke).mock.calls.filter(([name, arg]) => {
          if (name !== "lead_execution") return false;
          const act = (arg as { action: { kind: string; preview?: boolean } }).action;
          return act.kind === "review" && !act.preview;
        });
        expect(preClickTickets).toHaveLength(0);
        if (mode === "chat") {
          // Verify cancelling the confirmation card prevents execution and cannot be replayed.
          fireEvent.click(within(confirmCard).getByRole("button", { name: "Cancel" }));
          await waitFor(() => expect(screen.queryByRole("region", { name: "Confirm execution" })).toBeNull());
          expect(await listAgentTasks("repo")).toHaveLength(0);
          start();
          const reconfirmedCard = await screen.findByRole("region", { name: "Confirm execution" });
          expect(await listAgentTasks("repo")).toHaveLength(0);
          fireEvent.click(within(reconfirmedCard).getByRole("button", { name: "Confirm and execute" }));
        } else {
          fireEvent.click(within(confirmCard).getByRole("button", { name: "Confirm and execute" }));
        }
        await waitFor(() => {
          const confirmations = vi.mocked(invoke).mock.calls.filter(([name, arg]) => {
            if (name !== "lead_execution") return false;
            const act = (arg as { action: { kind: string; ticket?: string } }).action;
            return act.kind === "review" && Boolean(act.ticket);
          });
          expect(confirmations).toHaveLength(1);
          const confirmation = confirmations[0][1];
          expect(confirmation).toMatchObject({
            action: { kind: "review", ticket: "native", document: null, standalone: mode === "standalone", desktopConfirmed: true },
          });
          if (mode === "standalone") {
            for (const [request] of vi.mocked(runAgentCliTurn).mock.calls.slice(1, 4)) {
              expect(request.prompt).toContain("selected a standalone site");
              if (request.proposalStage) expect(request.prompt).toContain("Only AFTER approval");
            }
          }
          const action = (confirmation as { action: { chat: string } }).action;
          expect(action.chat).toMatch(/^[a-f0-9-]{36}$/);
        });
        expect(docs.save).not.toHaveBeenCalled();
      }
      const count = mode === "manual" || mode === "conflict" ? 4
        : mode === "empty" || mode === "baseline" ? 8 : mode === "chat" ? 9 : 5;
      await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(count), { timeout: 3_500 });
      expect(screen.queryByText(/Run v1 · L4/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Check execution settings" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Confirmed · Waiting to start" })).toBeNull();
      const planning = vi.mocked(runAgentCliTurn).mock.calls[count - 1][0];
      expect(planning.orchestration).toMatchObject({ leadRunId: "native-plan", taskId: task.id,
        backgroundTaskRevision: 1, autonomyLevel: "L4", backgroundProjectPath: main });
      expect(planning.prompt).toContain("AC-01");
      expect(planning.prompt).toContain("Drafting and proposal review have ended");
      expect(planning.prompt).toContain("No publishing.");
      expect(planning.prompt).toContain("Submit the execution plan now with nodal_plan_upsert");
      expect(planning.prompt.match(/AC-01/g)).toHaveLength(1);
      expect(screen.getByRole("textbox", { name: "Message the Lead" })).toBeVisible();
    } finally {
      spies.forEach(spy => spy.mockRestore());
    }
  });

  it("discusses an empty folder without requesting Git setup or a task", async () => {
    const query = client();
    query.setQueryData(["agent-pipeline-runtime"], { distribution: "community" });
    const code = project();
    const ready = await code.current();
    if (!ready) throw new Error("Missing fixture");
    code.current = () => Promise.resolve({ ...ready, git: "folder", baseline: null });
    code.changes = () => Promise.resolve({ files: [], limited: false, git: null });
    render(workspace(code, query));
    fireEvent.click(await screen.findByRole("button", { name: "Lead chat" }));
    const input = await screen.findByRole("textbox", { name: "Message the Lead" });
    fireEvent.change(input, { target: { value: "How should we build this?" } });
    const send = screen.getByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(1));
    const wire = vi.mocked(runAgentCliTurn).mock.calls[0][0];
    expect(wire.worktreePath).toBe(main);
    expect(wire.prompt).not.toContain("git init");
    expect(wire.cliSandbox).toBe("plan_readonly");
    expect(wire.orchestration).toBeUndefined();
    expect(await listAgentTasks("repo")).toHaveLength(0);
  });

  it("opens Lead chat without creating work and remembers a deliberate switch to the board", async () => {
    const code = project(tree);
    const mount = () => {
      const query = client();
      query.setQueryData(["agent-pipeline-runtime"], { distribution: "community" });
      return render(workspace(code, query));
    };
    const initial = mount();
    expect(screen.queryByRole("heading", { name: "Task pipeline" })).toBeNull();
    expect(await screen.findByRole("textbox", { name: "Message the Lead" })).toBeVisible();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    expect(await listAgentTasks("repo")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Task board" }));
    initial.unmount();
    const reopened = mount();
    expect(await screen.findByRole("button", { name: "Task board", pressed: true })).toBeVisible();
    expect(await screen.findByRole("heading", { name: "Task pipeline" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Lead chat" }));
    reopened.unmount();
    mount();
    expect(await screen.findByRole("textbox", { name: "Message the Lead" })).toBeVisible();
  });

  function boardClient() {
    localStorage.setItem(JSON.stringify(["nodalstudio:lead", "repo", main]), "0");
    const query = client();
    query.setQueryData(["agent-pipeline-runtime"], { distribution: "community" });
    return query;
  }

  it("asks a write specialist to initialize Git for a plain project and refreshes the queue after setup", async () => {
    const query = boardClient();
    const code = project();
    const ready = await code.current();
    if (!ready) throw new Error("Missing fixture");
    const gitChanges = await code.changes(ready.id);
    let initialized = false;
    code.current = () => Promise.resolve(initialized ? ready : { ...ready, git: "folder", baseline: null });
    code.changes = () => Promise.resolve(initialized ? gitChanges : { files: [], limited: false, git: null });
    vi.mocked(runAgentCliTurn).mockImplementationOnce(input => {
      initialized = true;
      return Promise.resolve({ requestId: input.requestId, providerSessionId: "native-new", content: "Ready", exitCode: 0, completedAt: new Date().toISOString() });
    });
    render(workspace(code, query));
    await screen.findByText(/This folder has no Git repository/);
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Chat with Taoist Brows" }));
    fireEvent.change(await screen.findByPlaceholderText(/Message Codex/), { target: { value: "Build an export tool" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(1));
    const wire = vi.mocked(runAgentCliTurn).mock.calls[0][0];
    expect(wire.worktreePath).toBe(main);
    expect(wire.prompt).toContain("Build an export tool");
    expect(wire.prompt).toContain("git init");
    expect(wire.prompt).toContain("Keep the Lead read-only");
    expect(wire.prompt).toContain("Never change Git for questions");
    expect(wire.prompt).toContain("nested");
    await waitFor(() => expect(query.getQueryData(codeReviewKeys.current)).toMatchObject({ git: "ready" }));
    expect(await screen.findByRole("button", { name: "New Task" })).toBeVisible();
  });

  it("respects a saved pipeline preference and opens temporary chat only after selecting a sidebar conversation control", async () => {
    const query = boardClient();
    const code = project(tree);
    const view = render(workspace(code, query));
    const role = await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ });
    expect(await screen.findByRole("heading", { name: "Task pipeline" })).toBeVisible();
    const canvas = () => view.container.querySelector(".agents-workspace-session-canvas");
    expect(canvas()).not.toBeVisible();

    const expand = screen.getByRole("button", { name: "Expand conversations for Taoist Brows" });
    fireEvent.click(expand);
    expect(canvas()).not.toBeVisible();
    expect(screen.getByRole("heading", { name: "Task pipeline" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Chat with Taoist Brows" }));
    expect(canvas()).toBeVisible();
    expect(screen.getByRole("region", { name: "Temporary conversation" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Task pipeline" })).toBeVisible();
    fireEvent.keyDown(screen.getByRole("button", { name: "Close conversation" }), { key: "Escape" });
    expect(canvas()).not.toBeVisible();

    fireEvent.click(role);
    expect(canvas()).toBeVisible();
    view.rerender(workspace(code, query, undefined, false, false));
    view.rerender(workspace(code, query));
    expect(screen.getByRole("heading", { name: "Task pipeline" })).toBeVisible();
    expect(canvas()).not.toBeVisible();
  });

  it("saves the verification rollout against the displayed revision without executing commands", async () => {
    const query = boardClient();
    const policy = { revision: 7, autonomy: "L4", rollout: "observe" } as const;
    pipelineFixture = { policy, plans: [], runs: [], events: [], limits: { project: 2, codex: 2, claude_code: 2, antigravity: 2 } };
    render(workspace(project(tree), query));
    const settings = await screen.findByRole("button", { name: "Project settings" });
    await waitFor(() => expect(settings).toBeEnabled());
    fireEvent.click(settings);
    const dialog = within(screen.getByRole("dialog", { name: "Project settings" }));
    fireEvent.click(dialog.getByRole("button", { name: "Verification" }));
    fireEvent.click(dialog.getByRole("radio", { name: /Enforce checks and allow corrections/ }));
    fireEvent.click(dialog.getByRole("button", { name: "Save verification" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("update_agent_pipeline", {
      repoKey: "repo", projectPath: main, action: { kind: "set_policy", policy: { ...policy, rollout: "auto" } },
    }));
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("shows detected engines and preserves undetected queue limits when stepping the project limit", async () => {
    const query = boardClient();
    const limits = { project: 2, codex: 1, claude_code: 3, antigravity: 4 };
    pipelineFixture = { limits, policy: { revision: 5, autonomy: null, rollout: "observe" }, plans: [], runs: [], events: [] };
    render(workspace(project(tree), query));
    const settings = await screen.findByRole("button", { name: "Project settings" });
    await waitFor(() => expect(settings).toBeEnabled());
    fireEvent.click(settings);
    const panel = within(screen.getByRole("dialog", { name: "Project settings" }));
    expect(await panel.findByText("Installed")).toBeVisible();
    expect(panel.getAllByText("Not detected")).toHaveLength(2);
    expect(panel.getByRole("button", { name: "Decrease Codex limit" })).toBeDisabled();
    fireEvent.click(panel.getByRole("button", { name: "Increase Project total limit" }));
    expect(panel.getByRole("spinbutton", { name: "Project total" })).toHaveValue(3);
    fireEvent.click(panel.getByRole("button", { name: "Save limits" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("update_agent_pipeline", {
      repoKey: "repo", projectPath: main, action: { kind: "configure", revision: 5, limits: { ...limits, project: 3 } },
    }));
  });

  it("edits project settings before the first task and preserves drafts across refreshes", async () => {
    const query = boardClient();
    render(workspace(project(tree), query));
    const settings = await screen.findByRole("button", { name: "Project settings" });
    await waitFor(() => expect(settings).toBeEnabled());
    fireEvent.click(settings);
    const dialog = screen.getByRole("dialog", { name: "Project settings" });
    const panel = within(dialog);
    expect(panel.getByRole("spinbutton", { name: "Project total" })).toHaveValue(2);
    expect(panel.getByRole("spinbutton", { name: "Google Antigravity" })).toHaveValue(2);
    expect(panel.queryByRole("spinbutton", { name: "OpenCode" })).not.toBeInTheDocument();
    fireEvent.click(panel.getByRole("button", { name: "Tests" }));
    fireEvent.click(panel.getByRole("checkbox"));
    const program = panel.getByPlaceholderText("pnpm");
    fireEvent.change(program, { target: { value: "python3" } });
    fireEvent.change(panel.getByPlaceholderText("test"), { target: { value: "-B\n-m\nunittest\n-v" } });
    await act(() => query.invalidateQueries({ queryKey: ["agent-pipeline"] }));
    expect(program).toHaveValue("python3");
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(panel.getByRole("button", { name: "Continue editing" }));
    expect(program).toHaveValue("python3");
    fireEvent.click(panel.getByRole("button", { name: "Save test command" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("update_agent_pipeline", {
      repoKey: "repo", projectPath: main, action: { kind: "set_test_command", command: {
        program: "python3", args: ["-B", "-m", "unittest", "-v"],
      } },
    }));
    await panel.findByText("Settings saved");
    fireEvent.click(panel.getByRole("button", { name: "Packaging" }));
    expect(panel.getByRole("checkbox")).not.toBeChecked();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(dialog).not.toBeInTheDocument();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("requires an explicit save to remove a project test and blocks overwriting newer settings", async () => {
    const query = boardClient();
    pipelineFixture = { limits: { project: 2, codex: 2, claude_code: 2, antigravity: 2 },
      plans: [], runs: [], events: [], testCommand: { program: "python3", args: ["-B"] } };
    render(workspace(project(tree), query));
    const settings = await screen.findByRole("button", { name: "Project settings" });
    await waitFor(() => expect(settings).toBeEnabled());
    fireEvent.click(settings);
    const dialog = within(screen.getByRole("dialog", { name: "Project settings" }));
    fireEvent.click(dialog.getByRole("button", { name: "Tests" }));
    fireEvent.change(dialog.getByPlaceholderText("pnpm"), { target: { value: "python" } });
    pipelineFixture = { ...pipelineFixture, testCommand: { program: "npm", args: ["test"] } };
    await act(() => query.invalidateQueries({ queryKey: ["agent-pipeline"] }));
    const submit = dialog.getByRole("button", { name: "Save test command" });
    await waitFor(() => expect(submit).toBeDisabled());
    expect(dialog.getByPlaceholderText("pnpm")).toHaveValue("python");
    fireEvent.click(dialog.getByRole("button", { name: "Concurrency" }));
    fireEvent.click(dialog.getByRole("button", { name: "Discard changes" }));
    fireEvent.click(dialog.getByRole("button", { name: "Tests" }));
    expect(dialog.getByPlaceholderText("pnpm")).toHaveValue("npm");
    fireEvent.click(dialog.getByRole("checkbox"));
    expect(invoke).not.toHaveBeenCalledWith("update_agent_pipeline", expect.anything());
    fireEvent.click(dialog.getByRole("button", { name: "Save test command" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("update_agent_pipeline", {
      repoKey: "repo", projectPath: main, action: { kind: "set_test_command", command: null },
    }));
  });

  it("keeps the project policy separate from the global default and other projects", async () => {
    const query = boardClient();
    const key = "nodalstudio.agents.leadPrefs.v1";
    localStorage.setItem(key, JSON.stringify({ autonomy: "L2", pipelineByRepo: { other: "L1" } }));
    const first = render(workspace(project(tree), query));
    const select = await screen.findByRole("button", { name: "Project autonomy" });
    expect(select).toHaveTextContent("Use global · L2");
    fireEvent.keyDown(select, { key: "ArrowDown" });
    expect(screen.getByRole("menuitemradio", { name: /Use global · L2/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(select).toHaveFocus();
    fireEvent.click(select);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^L4 ·/ }));
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ autonomy: "L2", pipelineByRepo: { repo: "L4", other: "L1" } });
    first.unmount();
    render(workspace(project(tree), query));
    const restored = await screen.findByRole("button", { name: "Project autonomy" });
    expect(restored).toHaveTextContent("L4");
    fireEvent.click(restored);
    expect(screen.getByRole("menuitemradio", { name: /^L4 ·/ })).toHaveFocus();
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Use global · L2/ }));
    expect(restored).toHaveTextContent("Use global · L2");
    expect(JSON.parse(localStorage.getItem(key)!)).toHaveProperty("pipelineByRepo", { other: "L1" });
  });

  it("dismisses the drawer outside without consuming the workflow click or stealing its focus", async () => {
    const query = boardClient();
    const view = render(workspace(project(tree), query));
    await screen.findByRole("radio", { name: "Workers and usage" });
    const chat = await screen.findByRole("button", { name: "Chat with Taoist Brows" });
    fireEvent.click(chat);
    const drawer = screen.getByRole("region", { name: "Temporary conversation" });
    fireEvent.click(within(drawer).getByRole("tab", { name: "Context" }));
    expect(drawer).toBeVisible();
    const workers = screen.getByRole("radio", { name: "Workers and usage" });
    workers.focus();
    fireEvent.click(workers);
    expect(workers).toBeChecked();
    expect(workers).toHaveFocus();
    expect(drawer).not.toBeVisible();

    fireEvent.click(chat);
    fireEvent.click(view.container.querySelector(".agents-pipeline-page")!);
    expect(drawer).not.toBeVisible();
    fireEvent.click(chat);
    fireEvent.click(view.container.querySelector(".agents-workspace-main > header")!);
    expect(drawer).not.toBeVisible();
  });

  it("keeps exiting content inert and ignores a superseded exit when the agent reopens", async () => {
    const query = boardClient();
    render(workspace(project(tree), query));
    await screen.findByRole("radio", { name: "Workers and usage" });
    const chat = await screen.findByRole("button", { name: "Chat with Taoist Brows" });
    fireEvent.click(chat);
    const drawer = screen.getByRole("region", { name: "Temporary conversation" });
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    Object.defineProperty(drawer, "getAnimations", { value: () => [{ finished }] });
    fireEvent.click(screen.getByRole("button", { name: "Close conversation" }));
    expect(drawer).toHaveAttribute("inert");
    expect(drawer).not.toHaveAttribute("hidden");
    expect(chat).toHaveFocus();
    fireEvent.click(chat);
    await act(async () => { finish(); await finished; });
    expect(drawer).toBeVisible();
    expect(drawer).not.toHaveAttribute("inert");
    fireEvent.keyDown(drawer, { key: "Escape" });
    await waitFor(() => expect(drawer).not.toBeVisible());
  });

  it.each([false, true])("changes only the right canvas and restores the open agent conversation (expanded %s)", async expanded => {
    discoverable = [];
    rows = [{ ...summary, source: "nodal", roleId: "lead" }];
    const view = render(workspace(project(tree), boardClient()));
    const mainChat = await screen.findByRole("button", { name: "Lead chat" });
    const board = screen.getByRole("button", { name: "Task board" });
    fireEvent.click(mainChat);
    const topics = await screen.findByRole("navigation", { name: "Topics" });
    fireEvent.change(screen.getByRole("textbox", { name: "Message the Lead" }), { target: { value: "Lead draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Expand conversations for Taoist Brows" }));
    const row = await screen.findByRole("tab", { name: /Migration conversation/ });
    fireEvent.click(row);
    const drawer = screen.getByRole("region", { name: "Temporary conversation" });
    const chat = within(drawer);
    const editor = await chat.findByPlaceholderText(/Message Codex/);
    fireEvent.change(editor, { target: { value: "Unsent agent draft" } });
    if (expanded) fireEvent.click(chat.getByRole("button", { name: "Fill the conversation area" }));
    fireEvent.click(chat.getByRole("tab", { name: "Context" }));
    const sidebar = view.container.querySelector<HTMLElement>(".agents-workspace-sessions-body")!;
    sidebar.scrollTop = 35;

    expect(board.closest("[inert]")).toBeNull();
    board.focus();
    fireEvent.click(board);
    expect(await screen.findByRole("heading", { name: "Task pipeline" })).toBeVisible();
    expect(drawer).not.toBeVisible();
    expect(board).toHaveFocus();
    expect(row).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /Migration conversation/ })).toBe(row);
    expect(screen.getByRole("navigation", { name: "Topics" })).toBe(topics);
    expect(sidebar.scrollTop).toBe(35);

    mainChat.focus();
    fireEvent.click(mainChat);
    expect(screen.getByRole("region", { name: "Temporary conversation" })).toBe(drawer);
    expect(mainChat).toHaveFocus();
    expect(chat.getByRole("tab", { name: "Context" })).toHaveAttribute("aria-selected", "true");
    expect(drawer.hasAttribute("data-expanded")).toBe(expanded);
    fireEvent.click(chat.getByRole("tab", { name: "Chat" }));
    expect(chat.getByPlaceholderText(/Message Codex/)).toBe(editor);
    expect(editor).toHaveValue("Unsent agent draft");
    fireEvent.click(chat.getByRole("button", { name: "Close conversation" }));
    expect(screen.getByRole("textbox", { name: "Message the Lead" })).toHaveValue("Lead draft");
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("shortens an evidence-only title and restores a resized conversation with its draft intact", async () => {
    const fullTitle = "Please investigate and address the attached evidence in the active repository.";
    discoverable = [];
    rows = [{ ...summary, source: "nodal", roleId: "lead", title: fullTitle },
      { ...unviewed, source: "nodal", roleId: "lead" }];
    const view = render(workspace(project(tree), boardClient()));
    fireEvent.click(await screen.findByRole("button", { name: "Expand conversations for Taoist Brows" }));
    const conversation = await screen.findByRole("tab", { name: /Please investigate.*attached evidence/ });
    fireEvent.click(conversation);
    const drawer = screen.getByRole("region", { name: "Temporary conversation" });
    expect(within(drawer).getByTitle(fullTitle)).toHaveTextContent("Review attached evidence");
    const input = await within(drawer).findByPlaceholderText(/Message Codex/);
    fireEvent.change(input, { target: { value: "Keep this draft" } });
    const divider = screen.getByRole("separator", { name: /Resize conversation/i });
    fireEvent.click(divider);
    expect(drawer).toBeVisible();
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(divider).toHaveAttribute("aria-valuenow", "756");
    expect(localStorage.getItem("nodalstudio:agents:conversation-width")).toBe("756");

    const expand = within(drawer).getByRole("button", { name: "Fill the conversation area" });
    fireEvent.click(expand);
    expect(drawer).toHaveAttribute("data-expanded", "true");
    expect(screen.queryByRole("separator", { name: /Resize conversation/i })).toBeNull();
    expect(conversation.closest("[inert]")).toBeNull();
    expect(view.container.querySelector(".agents-pipeline-slot")).toHaveAttribute("inert");
    expect(within(drawer).getByPlaceholderText(/Message Codex/)).toBe(input);
    expect(input).toHaveValue("Keep this draft");
    fireEvent.click(within(drawer).getByRole("button", { name: "Restore conversation size" }));
    expect(screen.getByRole("separator", { name: /Resize conversation/i })).toHaveAttribute("aria-valuenow", "756");
    fireEvent.click(within(drawer).getByRole("button", { name: "Fill the conversation area" }));
    fireEvent.keyDown(input, { key: "Escape" });
    expect(drawer).not.toHaveAttribute("data-expanded");
    expect(view.container.querySelector(".agents-pipeline-slot")).not.toHaveAttribute("inert");
    expect(screen.getByRole("separator", { name: /Resize conversation/i })).toHaveAttribute("aria-valuenow", "756");
    expect(input).toHaveValue("Keep this draft");

    fireEvent.click(within(drawer).getByRole("button", { name: "Fill the conversation area" }));
    fireEvent.click(screen.getByRole("tab", { name: /Unviewed conversation/ }));
    expect(within(drawer).getByTitle("Unviewed conversation")).toBeVisible();
    expect(drawer).toHaveAttribute("data-expanded");
    fireEvent.click(conversation);
    expect(within(drawer).getByPlaceholderText(/Message Codex/)).toHaveValue("Keep this draft");
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("keeps recent project activity in the right sidebar across board, workers and task views", async () => {
    await saveAgentTask({
      id: "activity-task", repoKey: "repo", title: "Audit totals", goal: "Check totals",
      acceptanceCriteria: "", stage: "review", revision: 1, deviceWorktreePath: tree,
      baseCommit: null, targetCommit: null, isWorktreeSnapshot: false, diffFingerprint: null,
      contextPaths: [], createdAt: "2026-12-11", updatedAt: "2026-12-11",
    });
    pipelineFixture = {
      plans: [{ planId: "plan", planVersion: 1, repoKey: "repo", taskId: "activity-task", worktreePath: tree, paused: false }],
      runs: [], limits: { project: 2, codex: 2, antigravity: 2, claude_code: 2 },
      events: [{ planId: "plan", planVersion: 1, sequence: 1, atMs: 1000, kind: "submitted", runId: null }],
    };
    const query = boardClient();
    const code = project(tree);
    const workspaceWithSidebar = (open: boolean) => <ActiveTaskProvider repoKey="repo">
      <QueryClientProvider client={query}>
        <AgentsWorkspace nativeSessionsEnabled codeReview={code} managedWorktrees={[]} workflowDrawerOpen={open} />
      </QueryClientProvider>
    </ActiveTaskProvider>;
    const view = render(workspaceWithSidebar(false));
    await screen.findByRole("button", { name: /Audit totals/ });
    expect(screen.queryByRole("log")).toBeNull();
    view.rerender(workspaceWithSidebar(true));
    const sidebar = screen.getByRole("complementary", { name: "Recent project activity" });
    const log = within(sidebar).getByRole("log");
    expect(screen.getAllByRole("log")).toEqual([log]);
    fireEvent.click(screen.getByRole("radio", { name: "Workers and usage" }));
    expect(screen.getAllByRole("log")).toEqual([log]);
    fireEvent.click(within(log).getByRole("button", { name: "Audit totals" }));
    expect(await screen.findByRole("heading", { name: "Audit totals" })).toBeVisible();
    expect(log).toBeVisible();
    view.rerender(workspaceWithSidebar(false));
    expect(screen.queryByRole("log")).toBeNull();
    expect(screen.getByRole("heading", { name: "Audit totals" })).toBeVisible();
  });

  it("shows worktree details directly and blocks the entire Agents workspace behind step documents", async () => {
    await saveAgentTask({
      id: "report-task", repoKey: "repo", title: "Review totals", goal: "Check the total",
      acceptanceCriteria: "", stage: "review", revision: 1, deviceWorktreePath: tree,
      baseCommit: null, targetCommit: null, isWorktreeSnapshot: false, diffFingerprint: null,
      contextPaths: [], createdAt: "2026-12-11", updatedAt: "2026-12-11",
    });
    pipelineFixture = {
      plans: [{ planId: "plan", planVersion: 1, repoKey: "repo", taskId: "report-task", worktreePath: tree, paused: false }],
      runs: [{ id: "worker", planId: "plan", planVersion: 1, stepId: "implementation", engine: "codex", writes: true,
        attempt: 1, state: "completed", decisionId: null, cancelRequested: false, updatedAtMs: 13, recoveredAtMs: null,
        resultJson: JSON.stringify({ artifactId: "report", context: { sources: [] } }) }],
      limits: { project: 2, codex: 2, antigravity: 2, claude_code: 2 }, events: [],
    };
    const query = boardClient();
    const code = project(tree);
    const renderMode = (visible: boolean) =>
      <ActiveTaskProvider repoKey="repo">{workspace(code, query, undefined, false, visible)}</ActiveTaskProvider>;
    const view = render(renderMode(true));
    fireEvent.click(await screen.findByRole("button", { name: /Review totals/ }));
    const heading = await screen.findByRole("heading", { name: "Worktree details" });
    expect(heading.closest("details")).toBeNull();
    const details = within(heading.parentElement!);
    expect(details.getByText(tree)).toBeVisible();
    expect(details.getByRole("button", { name: "Local Changes" })).toBeVisible();
    expect(details.getByRole("button", { name: "Committed changes" })).toBeVisible();

    fireEvent.click(await screen.findByRole("button", { name: /Implement task/ }));
    fireEvent.click(screen.getByRole("button", { name: "View report" }));
    const drawer = screen.getByRole("dialog", { name: /Report.*Implement task/ });
    const workspaceRoot = view.container.querySelector(".agents-workspace")!;
    const sidebar = workspaceRoot.querySelector(".agents-workspace-left")!;
    const main = workspaceRoot.querySelector(".agents-workspace-main")!;
    const overlay = drawer.closest(".pipeline-document-overlay")!;
    expect(overlay.parentElement).toBe(workspaceRoot);
    expect(drawer.closest("[inert]")).toBeNull();
    expect(sidebar).toHaveAttribute("inert");
    expect(main).toHaveAttribute("inert");
    expect(workspaceRoot.querySelector(".agents-workspace-toolbar")?.closest("[inert]")).toBe(main);
    expect(drawer).not.toHaveAttribute("aria-modal");
    expect(within(drawer).getByRole("tabpanel")).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape", isComposing: true });
    expect(drawer).toBeVisible();
    fireEvent.mouseDown(overlay, { button: 0 });
    expect(drawer).not.toBeInTheDocument();
    expect(sidebar).not.toHaveAttribute("inert");
    expect(main).not.toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: "View report" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Context sources" }));
    expect(sidebar).toHaveAttribute("inert");
    const context = screen.getByRole("dialog", { name: /Context sources.*Implement task/ });
    view.rerender(renderMode(false));
    expect(context).not.toBeInTheDocument();
    expect(sidebar).not.toHaveAttribute("inert");
    expect(main).not.toHaveAttribute("inert");
    view.rerender(renderMode(true));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "View report" })).toBeVisible();
  });

  it("keeps read-only PR tasks out of writable project planning", async () => {
    await saveAgentTask({
      id: "review-only", repoKey: "repo", title: "Audit PR", goal: "Review changes",
      acceptanceCriteria: "", stage: "review", interactionMode: "review", revision: 1,
      deviceWorktreePath: tree, baseCommit: null, targetCommit: "b-base", isWorktreeSnapshot: false,
      diffFingerprint: null, contextPaths: [], createdAt: "2026-12-11", updatedAt: "2026-12-11",
    });
    const query = boardClient();
    render(<ActiveTaskProvider repoKey="repo">{workspace(project(tree), query)}</ActiveTaskProvider>);
    fireEvent.click(await screen.findByRole("button", { name: /Audit PR/ }));
    expect(await screen.findByRole("heading", { name: "Audit PR" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Ask Lead to plan" })).not.toBeInTheDocument();
  });

  async function planCheckoutTask(path: string, collaboration?: import("../code-view/agents/agent-types").PipelineCollaboration, configure = false) {
    discoverable = [];
    await saveAgentTask({
      options: { collaboration, autonomy: "L2", confirmEach: false, budget: 2, priority: 0, verification: "Check embedded commas" },
      id: "checkout-task", repoKey: "repo", title: "Plan checkout", goal: "Export selected rows",
      acceptanceCriteria: "Include the headers", stage: "plan", revision: 1, deviceWorktreePath: path,
      baseCommit: "base", targetCommit: "b-base", isWorktreeSnapshot: false, diffFingerprint: null,
      contextPaths: [], createdAt: "2026-12-11", updatedAt: "2026-12-11",
    });
    const query = boardClient();
    render(<ActiveTaskProvider repoKey="repo">{workspace(project(main), query)}</ActiveTaskProvider>);
    fireEvent.click(await screen.findByRole("button", { name: /Plan checkout.*Ready to plan/ }));
    if (configure) {
      fireEvent.click(await screen.findByRole("button", { name: "Choose models" }));
      const sheet = within(screen.getByRole("dialog", { name: "Choose models" }));
      fireEvent.click(sheet.getByRole("checkbox", { name: "Assign models for implementation and review" }));
      expect(sheet.getByRole("combobox", { name: "Pipeline implementer" })).toHaveValue(JSON.stringify(["antigravity", null]));
      expect(sheet.getByRole("combobox", { name: "Pipeline reviewer" })).toHaveValue(JSON.stringify(["codex", null]));
      fireEvent.click(sheet.getByRole("button", { name: "Ask Lead to plan" }));
      return;
    }
    fireEvent.click(await screen.findByRole("button", { name: "Ask Lead to plan" }));
  }

  it("assigns an Antigravity writer to an existing primary checkout draft before planning on a new tree", async () => {
    const installed = await detectNativeAgentTools();
    vi.mocked(detectNativeAgentTools).mockResolvedValueOnce([...installed, {
      ...installed[0], id: "antigravity", displayName: "Google Antigravity", binaryName: "agy",
    }]);
    await saveAgentRole(createLeadAgent("repo", "Lead", "Plan", "codex"));
    await planCheckoutTask(main, undefined, true);
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledOnce());
    const collaboration = { developer: { engine: "antigravity", model: null }, reviewer: { engine: "codex", model: null } };
    expect(vi.mocked(runAgentCliTurn).mock.calls[0][0].orchestration?.collaboration).toEqual(collaboration);
    expect((await listAgentTasks("repo"))[0]).toMatchObject({
      deviceWorktreePath: tree, revision: 2, options: { collaboration, budget: 2, verification: "Check embedded commas", autonomy: "L2" },
    });
  });

  it("sends only the selected implementation and review models to the read-only planner", async () => {
    const installed = await detectNativeAgentTools();
    vi.mocked(detectNativeAgentTools).mockResolvedValueOnce([...installed, {
      ...installed[0], id: "claude_code", displayName: "Claude Code", binaryName: "claude",
    }]);
    const pair = {
      developer: { engine: "claude_code" as const, model: "sonnet" },
      reviewer: { engine: "codex" as const, model: "gpt-5.4" },
    };
    await saveAgentRole(createLeadAgent("repo", "Lead", "Plan", "codex"));
    await planCheckoutTask(tree, pair);
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledOnce());
    const config = vi.mocked(runAgentCliTurn).mock.calls[0][0].orchestration;
    expect(config?.collaboration).toEqual(pair);
    expect(config?.roster.filter(role => !role.isLead)).toMatchObject([
      { presetKey: "developer", nativeTool: "claude_code", model: "sonnet", canEditWorkspace: true, cliSandbox: "workspace_write" },
      { presetKey: "reviewer", nativeTool: "codex", model: "gpt-5.4", canEditWorkspace: false, cliSandbox: "plan_readonly" },
    ]);
  });

  it("moves a primary checkout task to its own tree and reports a failed plan tool even after exit 0", async () => {
    vi.mocked(runAgentCliTurn).mockResolvedValueOnce({
      requestId: "req", providerSessionId: null, exitCode: 0, content: "Unable to submit", completedAt: new Date().toISOString(),
      toolActivities: [{ id: "item", category: "mcp_tool_call", label: "nodal_orchestrator.nodal_plan_upsert", phase: "failed" }],
    });
    await saveAgentRole({ ...createLeadAgent("repo", "Lead", "Plan", "codex"), runtime: { model: "gpt-6.2-sol" } });
    await planCheckoutTask(main);
    expect(await screen.findByText(/The Lead could not submit the plan/)).toBeVisible();
    const create = vi.mocked(invoke).mock.calls.find(([command]) => command === "code_review_create_managed_worktree");
    expect(create?.[1]).toMatchObject({ input: { baseRef: "b-base" }, authorizeCreatedCheckout: true });
    const launch = vi.mocked(runAgentCliTurn).mock.calls[0][0];
    expect(launch.worktreePath).toBe(tree);
    expect(launch.orchestration?.autonomyLevel).toBe("L2");
    expect(launch.prompt).toContain("Additional task verification required: Check embedded commas");
    expect(launch.model).toBe("gpt-6.2-sol");
    expect(launch.orchestration?.roster.filter(member => !member.isLead).map(member => member.model))
      .toEqual(["gpt-6.2-sol", "gpt-6.2-sol"]);
    expect((await listAgentTasks("repo"))[0]).toMatchObject({ deviceWorktreePath: tree, revision: 2 });
  });

  it("keeps uncommitted primary changes out of the queue without rebinding the task", async () => {
    vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({ headCommit: "b-base", fingerprint: "dirty", dirtyFiles: ["draft.ts"] });
    await planCheckoutTask(main);
    expect(await screen.findByText(/The main worktree has uncommitted changes/)).toBeVisible();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("code_review_create_managed_worktree", expect.anything());
    expect((await listAgentTasks("repo"))[0]).toMatchObject({ deviceWorktreePath: main, revision: 1 });
  });

  it.each([
    ["cli_failed::The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.", /gpt-6.3-astra.*Update Codex CLI.*another available model/],
    ["worktree_required::The project queue requires a separate task worktree.", /The queue needs a separate worktree/],
  ] as const)("keeps the actionable planning error on the task for %s", async (error, notice) => {
    vi.mocked(runAgentCliTurn).mockRejectedValueOnce(error);
    await planCheckoutTask(tree);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(notice));
    expect(screen.queryByText(error)).toBeNull();
    expect(screen.getAllByText(notice)).toHaveLength(1);
    expect(invoke).not.toHaveBeenCalledWith("code_review_create_managed_worktree", expect.anything());
  });

  it("keeps planning and its approval live when an independent Lead chat is stopped", async () => {
    discoverable = [];
    const task = {
      id: "pipeline-fixture", repoKey: "repo", title: "Export selected rows", goal: "Export selected rows to CSV",
      acceptanceCriteria: "Include the headers", stage: "plan" as const, revision: 1, deviceWorktreePath: null,
      baseCommit: "b-base", targetCommit: null, isWorktreeSnapshot: false, diffFingerprint: null,
      contextPaths: [], createdAt: "2026-12-11T00:00:00Z", updatedAt: "2026-12-11T00:00:00Z",
    };
    await saveAgentTask(task);
    let finish: (() => void) | undefined;
    vi.mocked(runAgentCliTurn).mockImplementationOnce(({ requestId }) => new Promise(resolve => {
      finish = () => resolve({ requestId, providerSessionId: null, content: "Queued", exitCode: 0, completedAt: new Date().toISOString() });
    }));
    const query = boardClient();
    const view = render(<ActiveTaskProvider repoKey="repo">{workspace(project(tree), query)}</ActiveTaskProvider>);
    fireEvent.click(await screen.findByRole("button", { name: /Export selected rows.*Ready to plan/ }));
    fireEvent.click(screen.getByRole("button", { name: "Project autonomy" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^L2 ·/ }));
    const taskPage = view.container.querySelector(".agents-pipeline-page");
    fireEvent.click(screen.getByRole("button", { name: "Chat with Taoist Brows" }));
    expect(taskPage).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close conversation" }));
    expect(screen.getByRole("heading", { name: task.title })).toBeVisible();
    expect(view.container.querySelector(".agents-pipeline-page")).toBe(taskPage);
    fireEvent.click(await screen.findByRole("button", { name: "Ask Lead to plan" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(1));
    const planningCall = vi.mocked(runAgentCliTurn).mock.calls[0][0];
    expect(planningCall.projectMemoryRepoKey).toBe("repo");
    expect((await listAgentTasks(task.repoKey)).find(item => item.id === task.id))
      .toMatchObject({ deviceWorktreePath: tree, revision: task.revision, acceptanceCriteria: task.acceptanceCriteria });
    expect(planningCall.prompt).not.toContain("Local Git setup");
    expect(planningCall.orchestration?.autonomyLevel).toBe("L2");
    expect(planningCall.nativeSession?.localSessionId).toMatch(/.+/);
    expect(invoke).toHaveBeenCalledWith("code_review_create_managed_worktree", expect.objectContaining({
      projectId: "code", authorizeCreatedCheckout: true,
    }));
    const config = vi.mocked(runAgentCliTurn).mock.calls[0][0].orchestration;
    if (!config?.leadRunId || !emitOrchestrator) throw new Error("Expected an active planning turn");
    expect(config.roster).toEqual(expect.arrayContaining([
      expect.objectContaining({ nativeTool: "codex", presetKey: "developer", canEditWorkspace: true }),
      expect.objectContaining({ nativeTool: "codex", presetKey: "reviewer", defaultReadOnly: true, canEditWorkspace: false }),
    ]));
    expect(view.container.querySelector(".agents-workspace-session-canvas")).not.toBeVisible();
    expect(screen.getByRole("heading", { name: "Lead is preparing the plan" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Chat with Taoist Brows" }));
    const chat = screen.getByRole("region", { name: "Temporary conversation" });
    const message = within(chat).getByRole("textbox", { name: "Message" });
    fireEvent.change(message, { target: { value: "Which field deduplicates payments?" } });
    let stopForeground: (() => void) | undefined;
    vi.mocked(runAgentCliTurn).mockImplementationOnce(() => new Promise((_resolve, reject) => {
      stopForeground = () => reject(new Error("cancelled::Stopped"));
    }));
    fireEvent.click(within(chat).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(2));
    const foreground = vi.mocked(runAgentCliTurn).mock.calls[1][0];
    expect(foreground.requestId).not.toBe(planningCall.requestId);
    expect(foreground.localSessionId).toBeTruthy();
    expect(foreground.localSessionId).not.toBe(planningCall.localSessionId);
    expect(foreground.nativeSession).toBeUndefined();
    expect(foreground.prompt).not.toContain(task.goal);
    expect(foreground.orchestration?.backgroundProjectPath).toBeFalsy();
    fireEvent.click(within(chat).getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(cancelAgentCliTurn).toHaveBeenCalledExactlyOnceWith(foreground.requestId));
    await act(() => { stopForeground?.(); return Promise.resolve(); });
    fireEvent.click(within(chat).getByRole("button", { name: "Close conversation" }));
    const roster = within(screen.getByRole("list", { name: "Project Agent Roster" }));
    fireEvent.click(roster.getByRole("button", { name: "View live output" }));
    const liveDrawer = screen.getByRole("region", { name: "Task conversation" });
    expect(within(liveDrawer).getByRole("heading", { name: task.title })).toBeVisible();
    expect(taskPage).toBeVisible();
    const planningRequest = vi.mocked(runAgentCliTurn).mock.calls[0][0].requestId;
    act(() => emitCli?.({ requestId: planningRequest, kind: "delta", text: "Planning the export checks." }));
    expect(await within(liveDrawer).findByText("Planning the export checks.")).toBeVisible();
    fireEvent.click(within(liveDrawer).getByRole("button", { name: "Close conversation" }));
    const event = { contextId: "pipeline-context", repoKey: config.repoKey, leadSessionId: config.leadSessionId, leadRunId: config.leadRunId };
    const plan: OrchestratorPlan = {
      id: "pipeline-plan", repoKey: config.repoKey, taskId: task.id, leadRunId: config.leadRunId, version: 1,
      title: "Plan CSV export", userRequest: task.goal, acceptanceCriteria: [task.acceptanceCriteria],
      constraints: [], autonomyLevel: "L2", approved: false, status: "awaiting_approval", steps: [],
      createdAt: task.createdAt, updatedAt: task.updatedAt,
    };
    act(() => {
      emitOrchestrator?.({ ...event, kind: "human_question", decisionId: "pipeline-question", question: "Which rows should be exported?", options: ["Selected rows"] });
      emitOrchestrator?.({ ...event, kind: "plan_updated", plan, decisionId: "pipeline-approval" });
    });
    const decisions = screen.getByRole("region", { name: "Decision Needed" });
    fireEvent.click(within(decisions).getByRole("button", { name: "Selected rows" }));
    fireEvent.click(within(decisions).getByRole("button", { name: "View Full Plan" }));
    const details = await screen.findByRole("dialog", { name: plan.title });
    fireEvent.keyDown(details, { key: "Escape" });
    fireEvent.click(within(decisions).getByRole("button", { name: "Approve & Run" }));
    expect(respondAgentOrchestratorDecision).toHaveBeenCalledWith({ decisionId: "pipeline-question", approved: true, answer: "Selected rows" });
    expect(respondAgentOrchestratorDecision).toHaveBeenCalledWith({ decisionId: "pipeline-approval", approved: true, answer: null });
    expect(view.container.querySelector(".agents-workspace-session-canvas")).not.toBeVisible();
    await act(() => { finish?.(); return Promise.resolve(); });
  });

  it("archives stopped tasks, keeps unresolved failures visible and restores without restarting", async () => {
    const task = {
      id: "blocked", repoKey: "repo", title: "Build website", goal: "Site", acceptanceCriteria: "Working links",
      stage: "develop" as const, revision: 1, deviceWorktreePath: tree, baseCommit: null, targetCommit: null,
      isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [],
      createdAt: "2026-12-14T00:00:00Z", updatedAt: "2026-12-14T00:00:00Z",
    };
    await saveAgentTask(task);
    await saveAgentTask({ ...task, id: "stopped" });
    const plans = ["blocked", "stopped"].map(id => ({
      planId: id, planVersion: 1, repoKey: "repo", taskId: id, worktreePath: tree,
      paused: id === "stopped", taskCancelled: id === "stopped",
    }));
    pipelineFixture = {
      plans, events: [], limits: { project: 2, codex: 2, antigravity: 2, claude_code: 2 },
      runs: plans.map(({ planId }) => ({
        id: planId, planId, planVersion: 1, stepId: "implement", engine: "codex", writes: true,
        attempt: 1, state: "blocked", decisionId: null, cancelRequested: false, updatedAtMs: 10, recoveredAtMs: null, resultJson: null,
      })),
    };
    const query = boardClient();
    render(<ActiveTaskProvider repoKey="repo">{workspace(project(main), query)}</ActiveTaskProvider>);
    await screen.findByRole("radio", { name: "Archived (1)" });
    expect(screen.getByRole("button", { name: /Need attention\s*1/ })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Archive “Build website”" }));
    fireEvent.click(await screen.findByRole("radio", { name: "Archived (2)" }));
    expect(screen.getByText(/Manually archived/)).toBeVisible();
    const stopped = screen.getByText(/Task cancelled · Auto-archived/).closest("li")!;
    fireEvent.click(within(stopped).getByRole("button", { name: "Restore to board" }));
    await screen.findByRole("radio", { name: "Archived (1)" });
    fireEvent.click(screen.getByRole("radio", { name: "Task board" }));
    await act(() => query.invalidateQueries({ queryKey: ["agent-pipeline"] }));
    expect(screen.getByRole("button", { name: /Need attention\s*1/ })).toBeVisible();
    expect(document.querySelector("[data-pipeline-task=stopped]")).toBeVisible();
    expect(document.querySelector("[data-pipeline-task=blocked]")).toBeNull();
  });

  it("follows temporary workers, engine fallback, local commands and replanning without creating chat roles", async () => {
    const task = {
      id: "site", repoKey: "repo", title: "Nodal Studio website", goal: "Build a website", acceptanceCriteria: "Working links",
      stage: "develop" as const, revision: 1, deviceWorktreePath: tree, baseCommit: null, targetCommit: null,
      isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [],
      createdAt: "2026-12-14T00:00:00Z", updatedAt: "2026-12-14T00:00:00Z",
    };
    await saveAgentTask(task);
    const step = {
      id: "implement", title: "Build site", goal: "Write HTML", assigneeRoleId: "writer",
      assigneeLabel: "Developer", assigneeTool: "codex" as const, dependsOn: [], mode: "write" as const, state: "running",
      attempt: 1, stale: false, contractViolation: false, crossEngine: false,
    };
    const plan: OrchestratorPlan = {
      id: "site-plan", repoKey: "repo", taskId: task.id, version: 1, title: task.title, userRequest: task.goal,
      acceptanceCriteria: [task.acceptanceCriteria], constraints: [], autonomyLevel: "L4", approved: true, status: "in_progress",
      steps: [step, { ...step, id: "review", title: "Check links", assigneeRoleId: "reader", assigneeLabel: "Auditor", mode: "read_only" }],
      createdAt: task.createdAt, updatedAt: task.updatedAt,
    };
    const first = { id: "rejected", planId: plan.id, planVersion: 1, stepId: "implement", engine: "codex", writes: true,
      attempt: 1, state: "blocked", decisionId: null, cancelRequested: false, updatedAtMs: 10, recoveredAtMs: null, resultJson: null } as const;
    const fallback = { ...first, id: "agy", state: "running", attempt: 2, engine: "antigravity" } as const;
    const audit = { ...first, id: "check", stepId: "review", writes: false, state: "queued" } as const;
    const fixture = {
      plans: [{ planId: plan.id, planVersion: 1, repoKey: "repo", taskId: task.id, worktreePath: tree, paused: false }],
      runs: [first, fallback, audit], limits: { project: 2, codex: 2, antigravity: 2, claude_code: 2 }, events: [],
    };
    pipelineFixture = fixture;
    const query = boardClient();
    const refresh = async (runs: ProjectPipeline["runs"]) => {
      pipelineFixture = { ...fixture, runs };
      await act(() => query.invalidateQueries({ queryKey: ["agent-pipeline"] }));
    };
    render(<ActiveTaskProvider repoKey="repo">{workspace(project(main), query)}</ActiveTaskProvider>);
    const roster = within(await screen.findByRole("list", { name: "Project Agent Roster" }));
    await roster.findByText("Coordinating · Nodal Studio website");
    act(() => emitOrchestrator?.({ kind: "plan_updated", repoKey: "repo", contextId: "queue", leadSessionId: "lead", plan }));
    expect(await roster.findByRole("button", { name: /Auditor.*Codex.*Queued/ })).toBeVisible();
    fireEvent.click(roster.getByRole("button", { name: /Developer.*Antigravity.*Implementing/ }));
    const drawer = within(screen.getByRole("region", { name: "Task conversation" }));
    expect(drawer.getByText(/Developer · .*Antigravity/)).toBeVisible();
    act(() => emitCli?.({ requestId: "agy", kind: "delta", text: "Writing landing page." }));
    expect(await drawer.findByText("Writing landing page.")).toBeVisible();
    fireEvent.click(drawer.getByRole("button", { name: "Close conversation" }));
    const built = { ...fallback, state: "completed" } as const;
    const local = { ...first, id: "local", engine: "local_test", stepId: "project-tests", state: "running", writes: false } as const;
    await refresh([first, built, local, audit]);
    await waitFor(() => expect(roster.queryByText("Developer")).toBeNull());
    fireEvent.click(await roster.findByRole("button", { name: /Local runner.*Running tests/ }));
    expect(screen.getByRole("heading", { name: task.title })).toBeVisible();
    expect(screen.getByRole("button", { name: /Project test/i, expanded: true })).toHaveFocus();
    await refresh([{ ...first, id: "replan", writes: false, stepId: "nodal-replan", state: "running" }, audit]);
    expect(await roster.findByText("Replanning · Nodal Studio website")).toBeVisible();
    expect(roster.queryByText("Local runner")).toBeNull();
    await refresh([built, { ...audit, id: "claude", attempt: 2, engine: "claude_code", state: "running" }]);
    expect(await roster.findByRole("button", { name: /Auditor.*Claude Code.*Reviewing/ })).toBeVisible();
    fireEvent.click(roster.getByRole("button", { name: /Coordinating/ }));
    const leadChat = screen.getByRole("region", { name: "Temporary conversation" });
    expect(within(leadChat).getByRole("textbox", { name: "Message" })).toBeEnabled();
    fireEvent.click(within(leadChat).getByRole("button", { name: "Close conversation" }));
    fireEvent.click(roster.getAllByRole("button", { name: "Open task · Nodal Studio website" })[0]);
    expect(screen.getByRole("heading", { name: task.title })).toBeVisible();
    await refresh([built, { ...audit, state: "completed" }]);
    await waitFor(() => expect(roster.queryByText("Auditor")).toBeNull());
    expect(roster.queryByText(/Coordinating/)).toBeNull();
    expect((await listAgentRoles("repo")).some(role => ["writer", "reader"].includes(role.id))).toBe(false);
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("opens an active worker run across worktrees and shows only its own streaming output", async () => {
    const builder = createSpecialistAgent({ id: "live-builder", repoKey: "repo", label: "Live builder", nativeTool: "codex" });
    await saveAgentRole(builder);
    const task = {
      id: "active-build", repoKey: "repo", title: "Fix totals", goal: "Sum cart prices",
      acceptanceCriteria: "Return zero for an empty cart.", stage: "develop" as const, revision: 1,
      deviceWorktreePath: tree, baseCommit: null, targetCommit: null, isWorktreeSnapshot: false, diffFingerprint: null,
      contextPaths: [], createdAt: "2026-12-11T00:00:00Z", updatedAt: "2026-12-11T00:00:00Z",
    };
    await saveAgentTask(task);
    const plan: OrchestratorPlan = {
      id: "active-plan", repoKey: "repo", taskId: task.id, version: 1, title: task.title, userRequest: task.goal,
      acceptanceCriteria: [task.acceptanceCriteria], constraints: [], autonomyLevel: "L2", approved: true, status: "in_progress",
      steps: [{
        id: "implementation", title: "Implement the sum", goal: "Edit cart.py", assigneeRoleId: builder.id,
        assigneeLabel: builder.label, assigneeTool: "codex", dependsOn: [], mode: "write", state: "running",
        attempt: 1, stale: false, contractViolation: false, crossEngine: false,
      }],
      createdAt: task.createdAt, updatedAt: task.updatedAt,
    };
    pipelineFixture = {
      plans: [{ planId: plan.id, planVersion: 1, repoKey: "repo", taskId: task.id, worktreePath: tree, paused: false }],
      runs: [{ id: "worker-run", planId: plan.id, planVersion: 1, stepId: "implementation", engine: "codex", writes: true,
        attempt: 1, state: "running", decisionId: null, cancelRequested: false, startedAtMs: 12, updatedAtMs: 13,
        recoveredAtMs: null, resultJson: null }],
      limits: { project: 2, codex: 2, antigravity: 2, claude_code: 2 }, events: [],
    };
    const query = boardClient();
    render(<ActiveTaskProvider repoKey="repo">{workspace(project(main), query)}</ActiveTaskProvider>);
    await screen.findByRole("heading", { name: "Task pipeline" });
    act(() => emitOrchestrator?.({ kind: "plan_updated", repoKey: "repo", contextId: "queue", leadSessionId: "lead", plan }));
    await screen.findByText("Implementing · Fix totals");
    const roles = within(screen.getByRole("list", { name: "Project Agent Roster" }));
    expect(roles.getAllByText("Live builder")).toHaveLength(1);
    pipelineFixture = { ...pipelineFixture, runs: [{ ...pipelineFixture.runs[0], engine: "antigravity", attempt: 2 }] };
    await act(() => query.invalidateQueries({ queryKey: ["agent-pipeline"] }));
    expect(await roles.findByRole("button", { name: /Live builder.*Antigravity.*Implementing/ })).toBeVisible();
    expect(roles.getAllByText("Live builder")).toHaveLength(1);
    fireEvent.click(await screen.findByRole("button", { name: "Chat with Live builder" }));
    const drawer = screen.getByRole("region", { name: "Task conversation" });
    expect(within(drawer).getByText("Implement the sum")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Worktree scope" })).toHaveValue("current");
    act(() => {
      emitCli?.({ requestId: "another-run", kind: "delta", text: "Unrelated stream." });
      emitCli?.({ requestId: "worker-run", kind: "delta", text: "Updated cart.py." });
    });
    expect(await within(drawer).findByText("Updated cart.py.")).toBeVisible();
    expect(within(drawer).queryByText("Unrelated stream.")).toBeNull();
    const drawerQueries = within(drawer);
    fireEvent.click(drawerQueries.getByRole("tab", { name: "Context" }));
    const context = within(drawerQueries.getByRole("tabpanel", { name: "Context" }));
    expect(context.getByText(tree)).toBeVisible();
    expect(context.getByText(task.goal)).toBeVisible();
    expect(context.getByText(task.acceptanceCriteria, { exact: false })).toBeVisible();
    fireEvent.click(drawerQueries.getByRole("tab", { name: "Task" }));
    expect(drawerQueries.getByRole("tabpanel", { name: "Task" })).toBeVisible();
    fireEvent.click(drawerQueries.getByRole("tab", { name: "Chat" }));
    expect(drawerQueries.getByText("Updated cart.py.")).toBeVisible();
    fireEvent.click(screen.getByRole("heading", { name: "Task pipeline" }));
    expect(drawer).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Chat with Live builder" }));
    expect(drawerQueries.getByText("Updated cart.py.")).toBeVisible();
    fireEvent.click(drawerQueries.getByRole("button", { name: "Open task" }));
    expect(drawer).not.toBeVisible();
    expect(screen.getByRole("heading", { name: task.title })).toBeVisible();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("keeps a Codex native approval, progress and replay linked through a workspace switch", async () => {
    discoverable = [];
    turns = [];
    const prompt = "Update the disposable fixture";
    let finish: (() => void) | undefined;
    vi.mocked(runAgentCliTurn).mockImplementationOnce(({ requestId, codexAppServerRunId }) => new Promise(resolve => {
      if (!codexAppServerRunId) throw new Error("Missing pilot run identity");
      finish = () => {
        turns.push({
          id: "native-turn",
          items: [
            { id: "user", role: "user", text: prompt },
            { id: "progress", role: "assistant", text: "Checking the fixture scope." },
            { id: "final", role: "assistant", text: "Fixture updated." },
          ],
          codex: {
            clientMessageId: codexAppServerRunId, status: "completed",
            phases: { progress: "commentary", final: "final_answer" },
          },
        });
        resolve({
          requestId, providerSessionId: "native-fixture", nativeTurnId: "native-turn",
          content: "Fixture updated.", exitCode: 0, completedAt: new Date().toISOString(),
        });
      };
    }));
    const query = client();
    const code = project(tree);
    const openWorktree = vi.fn();
    const view = render(workspace(code, query, openWorktree));
    const roster = await screen.findByRole("list", { name: "Project Agent Roster" });
    fireEvent.click(await within(roster).findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await within(roster).findByRole("button", { name: "New conversation" }));
    fireEvent.change(await screen.findByPlaceholderText(/Message Codex/), { target: { value: prompt } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(1));
    const wire = vi.mocked(runAgentCliTurn).mock.calls[0][0];
    expect(wire.prompt).not.toContain("Local Git setup");
    const approval = { id: "approve-fixture", itemId: "command-1", kind: "command" as const,
      cwd: tree, detail: "printf fixture > fixture.txt", status: "pending" as const };
    act(() => {
      emitCodex?.({ requestId: wire.requestId, kind: "started", turnId: "native-turn" });
      emitCodex?.({ requestId: wire.requestId, kind: "message",
        item: { id: "progress", phase: "commentary", text: "Checking the fixture scope." } });
      emitCodex?.({ requestId: "unrelated", kind: "approval", approval: { ...approval, id: "other-approval" } });
      emitCodex?.({ requestId: wire.requestId, kind: "approval", approval });
    });
    expect(screen.getByText("Checking the fixture scope.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    expect(respondCodexNativeApproval).toHaveBeenCalledWith(wire.requestId, approval.id, true);
    const composer = screen.getByPlaceholderText(/Message Codex/);
    const conversation = screen.getByRole("tab", { selected: true, name: prompt });
    fireEvent.change(composer, { target: { value: "Follow-up draft" } });
    view.rerender(workspace(code, query, openWorktree, false, false));
    expect(composer).not.toBeVisible();
    await act(() => {
      emitCodex?.({ requestId: wire.requestId, kind: "approval", approval: { ...approval, status: "approved" } });
      finish?.();
      return Promise.resolve();
    });
    view.rerender(workspace(code, query, openWorktree));
    expect(screen.getByRole("tab", { selected: true, name: prompt })).toBe(conversation);
    expect(screen.getByPlaceholderText(/Message Codex/)).toBe(composer);
    expect(composer).toHaveValue("Follow-up draft");
    expect(runAgentCliTurn).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Fixture updated.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    expect(screen.getByText("Allowed · Run this command")).toBeVisible();
    view.unmount();
    render(workspace(code, client()));
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Untitled conversation|Update the disposable fixture/ }));
    expect(await screen.findByText("Fixture updated.")).toBeVisible();
    expect(screen.getAllByText(prompt, { selector: ".agents-chat-messages p" })).toHaveLength(1);
    expect(screen.getByText("Allowed · Run this command")).toBeVisible();
  });

  it("places plan approval and questions only inside the turn that requested them", async () => {
    discoverable = [];
    rows = [{ ...summary, roleId: "lead", source: "nodal" }];
    let finish: (() => void) | undefined;
    vi.mocked(runAgentCliTurn).mockImplementationOnce(({ requestId }) => new Promise((resolve) => {
      finish = () => resolve({ requestId, providerSessionId: "native-A", content: "Finished", exitCode: 0, completedAt: new Date().toISOString() });
    }));
    render(workspace(project(tree), client()));
    const roster = await screen.findByRole("list", { name: "Project Agent Roster" });
    fireEvent.click(await within(roster).findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await within(roster).findByRole("tab", { name: /Migration conversation/ }));
    const input = await screen.findByPlaceholderText(/Message Codex/);
    fireEvent.change(input, { target: { value: "Prepare workspace updates" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(1));
    const config = vi.mocked(runAgentCliTurn).mock.calls[0][0].orchestration;
    if (!config?.leadRunId || !emitOrchestrator) throw new Error("Expected an active orchestration turn");

    const plan: OrchestratorPlan = {
      id: "fixture-plan", repoKey: config.repoKey, version: 1, leadRunId: config.leadRunId,
      title: "Apply workspace updates", userRequest: "Prepare workspace updates", acceptanceCriteria: ["Preserve existing work"],
      constraints: [], autonomyLevel: "L2", approved: false, status: "awaiting_approval", steps: [],
      createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
    };
    const event = { contextId: "ctx-fixture", repoKey: config.repoKey, leadSessionId: config.leadSessionId, leadRunId: config.leadRunId };
    act(() => {
      emitOrchestrator?.({ ...event, kind: "plan_updated", plan, decisionId: "approve-fixture" });
      emitOrchestrator?.({ ...event, kind: "human_question", decisionId: "question-fixture", question: "Preserve these files?", options: ["Keep existing work"] });
      emitOrchestrator?.({ ...event, kind: "human_question", leadSessionId: "local-Z", decisionId: "other-question", question: "Question for another conversation" });
    });
    const turn = screen.getByText("Prepare workspace updates", { selector: ".agents-chat-bubble-user p" }).closest(".agents-chat-turn");
    if (!(turn instanceof HTMLElement)) throw new Error("Expected the turn in the transcript");
    expect(within(turn).getByRole("button", { name: "Approve & Run" })).toBeVisible();
    expect(within(turn).getByRole("button", { name: "Keep existing work" })).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Approve & Run" })).toHaveLength(1);
    expect(screen.queryByText("Question for another conversation")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Review Git cleanup" })).not.toBeInTheDocument();

    fireEvent.click(within(turn).getByRole("button", { name: "View Full Plan" }));
    const details = await screen.findByRole("dialog", { name: plan.title });
    expect(within(details).queryByRole("button", { name: "Approve & Run" })).not.toBeInTheDocument();
    fireEvent.keyDown(details, { key: "Escape" });
    fireEvent.click(within(turn).getByRole("button", { name: "Approve & Run" }));
    fireEvent.click(within(turn).getByRole("button", { name: "Keep existing work" }));
    expect(respondAgentOrchestratorDecision).toHaveBeenCalledWith({ decisionId: "approve-fixture", approved: true, answer: null });
    expect(respondAgentOrchestratorDecision).toHaveBeenCalledWith({ decisionId: "question-fixture", approved: true, answer: "Keep existing work" });
    await act(() => {
      finish?.();
      return Promise.resolve();
    });
  });

  it("places New conversation first and routes archive, restore and delete through the desktop", async () => {
    discoverable = [];
    const updatedAt = Date.now() - (2 * 24 * 60 + 10) * 60_000;
    rows = [{ ...summary, roleId: "lead", source: "nodal", updatedAt }];
    render(workspace(project(tree), client()));
    const roster = await screen.findByRole("list", { name: "Project Agent Roster" });
    fireEvent.click(await within(roster).findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    const create = await within(roster).findByRole("button", { name: "New conversation" });
    const entry = await within(roster).findByRole("tab", { name: "Migration conversation" });
    expect(create.compareDocumentPosition(entry) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(entry).getByText("2d")).toHaveAttribute("datetime", new Date(updatedAt).toISOString());
    expect(within(entry).queryByText("Codex")).not.toBeInTheDocument();
    fireEvent.contextMenu(entry);
    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map(item => item.textContent?.trim())).toEqual(["Archive", "Delete conversation"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Archive" }));
    await waitFor(() => expect(within(roster).queryByRole("tab", { name: /Migration conversation/ })).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Archived conversations" }));
    const archived = await screen.findByRole("button", { name: "Migration conversation" });
    expect(within(archived).getByText("Codex")).toBeVisible();
    expect(within(archived).getByText("2d")).toHaveAttribute("datetime", new Date(updatedAt).toISOString());
    fireEvent.click(archived);
    fireEvent.click(screen.getByRole("menuitem", { name: "Unarchive" }));
    const restored = await within(roster).findByRole("tab", { name: /Migration conversation/ });
    fireEvent.keyDown(restored, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete conversation" }));
    const confirmation = screen.getByRole("dialog", { name: "Delete conversation" });
    expect(within(confirmation).getByRole("button", { name: "Cancel" })).toHaveFocus();
    fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel" }));
    expect(sessionStates.get(summary.localSessionId)).toBe("active");
    fireEvent.contextMenu(restored);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete conversation" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(within(roster).queryByRole("tab", { name: /Migration conversation/ })).not.toBeInTheDocument());
    expect(sessionStates.get(summary.localSessionId)).toBe("deleted");
    expect(rows[0]?.providerSessionId).toBe(summary.providerSessionId);
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("reflects native Codex archiving and restoring in the project lists after a refresh", async () => {
    const session = { ...summary, roleId: "lead" };
    discoverable = [session];
    render(workspace(project(tree), client()));
    const roster = await screen.findByRole("list", { name: "Project Agent Roster" });
    fireEvent.click(await within(roster).findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    expect(await within(roster).findByRole("tab", { name: /Migration conversation/ })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Archived conversations" }));

    discoverable = [];
    nativeArchived = [session];
    fireEvent.click(screen.getByRole("button", { name: "Refresh conversations" }));
    expect(await screen.findByRole("button", { name: "Migration conversation" })).toBeVisible();
    expect(within(roster).queryByRole("tab", { name: /Migration conversation/ })).not.toBeInTheDocument();

    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh conversations" })).toBeEnabled());
    nativeArchived = [];
    discoverable = [session];
    fireEvent.click(screen.getByRole("button", { name: "Refresh conversations" }));
    expect(await within(roster).findByRole("tab", { name: /Migration conversation/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Migration conversation" })).not.toBeInTheDocument();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("puts refresh beside Add Agent and localizes existing blank titles in the archive", async () => {
    discoverable = [];
    const blank = { ...summary, engine: "antigravity" as const, source: "nodal" as const, providerSessionId: null, title: "新建会话" };
    rows = [blank];
    sessionStates.set(blank.localSessionId, "archived");
    render(workspace(project(tree), client()));
    const refresh = await screen.findByRole("button", { name: "Refresh conversations" });
    expect(refresh.closest(".code-review-header-actions")).toContainElement(screen.getByRole("button", { name: "Add Agent" }));
    expect(screen.queryByRole("button", { name: /Search agents/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Archived conversations" }));
    const result = await screen.findByText("Untitled conversation");
    expect(result.closest("button")).toHaveTextContent("AGY");
  });

  it("starts a read-only review after confirming criteria in an ordinary conversation", async () => {
    discoverable = [];
    const installed = await detectNativeAgentTools();
    vi.mocked(detectNativeAgentTools).mockResolvedValueOnce([...installed, {
      ...installed[0], id: "claude_code", displayName: "Claude Code", binaryName: "claude",
    }]);
    const code = project(tree, main, [{
      path: "ledger.sql", kind: "modified", previousPath: null, staged: false, indexOnly: false, evidence: null,
    }]);
    render(<ActiveTaskProvider repoKey="repo">{workspace(code, client())}</ActiveTaskProvider>);
    const roster = await screen.findByRole("list", { name: "Project Agent Roster" });
    fireEvent.click(await within(roster).findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await within(roster).findByRole("button", { name: "New conversation" }));
    fireEvent.change(await screen.findByPlaceholderText(/Message Codex/), { target: { value: "Unsent follow-up" } });
    expect(screen.queryByRole("button", { name: "Convert to task" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Task" }));
    fireEvent.click(await screen.findByRole("button", { name: "AI Review" }));
    let dialog = screen.getByRole("dialog", { name: "Start read-only review" });
    expect(within(dialog).getByText("Worktree · B")).toBeVisible();
    expect(within(dialog).getByLabelText("Reviewer")).toHaveValue("codex");
    const criteriaName = "Acceptance criteria for this review";
    const submitName = "Send for read-only review";
    expect(within(dialog).getByLabelText(criteriaName)).toHaveValue("");
    expect(within(dialog).getByRole("button", { name: submitName })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    expect(screen.getByPlaceholderText(/Message Codex/)).toHaveValue("Unsent follow-up");

    fireEvent.click(screen.getByRole("tab", { name: "Task" }));
    fireEvent.click(screen.getByRole("button", { name: "AI Review" }));
    dialog = screen.getByRole("dialog", { name: "Start read-only review" });
    fireEvent.change(within(dialog).getByLabelText(criteriaName), { target: { value: "Check the schema diff" } });
    const submit = within(dialog).getByRole("button", { name: submitName });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(1));
    const firstReview = vi.mocked(runAgentCliTurn).mock.calls[0][0];
    expect(firstReview).toMatchObject({
      tool: "codex", worktreePath: tree, cliSandbox: "plan_readonly", orchestration: null,
    });
    expect(firstReview.prompt).toContain("Acceptance criteria:\nCheck the schema diff");
    expect(firstReview.prompt).not.toContain("Unsent follow-up");
    expect(await within(roster).findByRole("tab", { name: /Read-only review/ })).toBeVisible();
    expect(await listAgentTasks("repo")).toHaveLength(0);
    expect(rows.every(row => !row.taskId)).toBe(true);
    fireEvent.click(await within(roster).findByRole("tab", { name: /Unsent follow-up/ }));
    expect(screen.getByPlaceholderText(/Message Codex/)).toHaveValue("Unsent follow-up");
  });

  it("keeps an Antigravity draft when the selected sandbox requires enforced read-only mode", async () => {
    const installed = await detectNativeAgentTools();
    vi.mocked(detectNativeAgentTools).mockResolvedValueOnce([...installed, {
      ...installed[0], id: "antigravity", displayName: "Google Antigravity", binaryName: "agy",
    }]);
    await saveAgentRole({ ...createLeadAgent("repo", "Project lead", "Check the project", "antigravity"),
      runtime: { cliSandbox: "plan_readonly" } });
    discoverable = [];
    render(workspace(project(tree), client()));
    const roster = await screen.findByRole("list", { name: "Project Agent Roster" });
    fireEvent.click(await within(roster).findByRole("button", { name: /Project lead.*AGY/ }));
    fireEvent.click(await within(roster).findByRole("button", { name: "New conversation" }));
    const editor = await screen.findByPlaceholderText(/Message Google Antigravity/);
    fireEvent.change(editor, { target: { value: "Check without editing" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText(/Google Antigravity can't enforce read-only mode here/)).toBeVisible();
    expect(editor).toHaveValue("Check without editing");
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("routes an Antigravity lead in Auto to Direct without changing its workspace sandbox", async () => {
    const installed = await detectNativeAgentTools();
    vi.mocked(detectNativeAgentTools).mockResolvedValueOnce([...installed, {
      ...installed[0], id: "antigravity", displayName: "Google Antigravity", binaryName: "agy",
    }]);
    await saveAgentRole({ ...createLeadAgent("repo", "Project lead", "Check the project", "antigravity"),
      runtime: { cliSandbox: "workspace_write" } });
    vi.mocked(runAgentCliTurn).mockImplementationOnce(({ requestId, localSessionId, prompt }) => {
      const answer = "## Antigravity reply";
      if (localSessionId) externalTurns[localSessionId] = [turn(1, { question: prompt, answer })];
      return Promise.resolve({ requestId, providerSessionId: "native-agy", content: answer, exitCode: 0, completedAt: new Date().toISOString() });
    });
    discoverable = [];
    render(workspace(project(tree), client()));
    const roster = await screen.findByRole("list", { name: "Project Agent Roster" });
    fireEvent.click(await within(roster).findByRole("button", { name: /Project lead.*AGY/ }));
    fireEvent.click(await within(roster).findByRole("button", { name: "New conversation" }));
    await within(roster).findByRole("tab", { name: "Untitled conversation", selected: true });
    const editor = await screen.findByPlaceholderText(/Message Google Antigravity/);
    expect(screen.getByText("Current agent only")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Current agent only" })).toBeNull();
    fireEvent.change(editor, { target: { value: "Reply with a short greeting" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledWith(expect.objectContaining({
      tool: "antigravity", cliSandbox: "workspace_write", orchestration: null,
      prompt: "Agent role: Check the project\n\nTask: Reply with a short greeting",
    })));
    const transcript = within(screen.getByRole("region", { name: "Conversations" }));
    expect(await transcript.findByText("Run context", { selector: "summary" })).toBeVisible();
    expect(transcript.getAllByRole("heading", { name: "Antigravity reply", level: 2 })).toHaveLength(1);
    expect(transcript.getByText("Reply with a short greeting")).toBeVisible();
    expect(transcript.getByText("Agent role: Check the project", { exact: false })).not.toBeVisible();
  });

  it("shows a clean worktree without diff actions", async () => {
    render(workspace(project(tree), client(), vi.fn()));
    fireEvent.click(await screen.findByRole("tab", { name: "Task" }));
    expect(await screen.findByText("No uncommitted changes in the active worktree.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Code View|View changes in Code|Review in Code|AI Review/ })).not.toBeInTheDocument();
  });

  it("discovers another worktree, previews, resumes in the original subdirectory and opens the right diff", async () => {
    const updatedAt = Date.now() - (3 * 60 + 10) * 60_000;
    discoverable = [{ ...summary, updatedAt }, unviewed];
    turns = [turn(1, {
      question: "Question 1\n\n**请检查迁移结果。**",
      answer: [
        "Answer 1",
        "## Migration notes",
        "**可以做。** [Migration guide](docs/migration.md:12)",
        "| Step | Status |\n| --- | --- |\n| Index | Ready |",
      ].join("\n\n"),
    })];
    const open = vi.fn();
    const file = { projectId: "code", path: "docs/migration.md", position: { line: 11, character: 0 } };
    const codeNavigation = { projectId: file.projectId, resolve: vi.fn().mockResolvedValue(file), open: vi.fn() };
    render(<QueryClientProvider client={client()}>
      <AgentsWorkspace nativeSessionsEnabled codeReview={project()} codeNavigation={codeNavigation}
        managedWorktrees={[]} onOpenWorktreeChanges={open} />
    </QueryClientProvider>);
    await screen.findByRole("combobox", { name: "Worktree scope" });
    await waitFor(() => expect(rows).toHaveLength(2));
    expect(screen.queryByRole("tab", { name: /Migration conversation/ })).toBeNull();
    changeScope();
    fireEvent.click(await screen.findByRole("button", { name: "Ungrouped conversations" }));
    const ungrouped = await screen.findByRole("tab", { name: "Migration conversation" });
    expect(within(ungrouped).getByText("Codex")).toBeVisible();
    expect(within(ungrouped).getByText("3h")).toHaveAttribute("datetime", new Date(updatedAt).toISOString());
    fireEvent.click(ungrouped);
    expect(await screen.findByText("Read-only preview")).toBeVisible();
    const preview = screen.getByRole("region", { name: "Conversations" });
    expect(await within(preview).findByRole("heading", { name: "Migration notes", level: 2 })).toBeVisible();
    expect(within(preview).getByText("Answer 1")).toBeVisible();
    expect(within(preview).getByText("请检查迁移结果。").tagName).toBe("STRONG");
    expect(within(preview).getByText("可以做。").tagName).toBe("STRONG");
    const table = within(preview).getByRole("table");
    expect(within(table).getByRole("cell", { name: "Ready" })).toBeVisible();
    fireEvent.click(within(preview).getByRole("button", { name: "Migration guide" }));
    expect(codeNavigation.resolve).toHaveBeenCalledWith({ path: "docs/migration.md", absolute: false, line: 12, column: undefined }, cwd);
    await waitFor(() => expect(codeNavigation.open).toHaveBeenCalledWith(file));
    expect(screen.queryByPlaceholderText(/Message Codex/)).not.toBeInTheDocument();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Task" }));
    expect(screen.queryByText("No uncommitted changes in the active worktree.")).not.toBeInTheDocument();
    expect(screen.getByText("Changes are unavailable for this worktree.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open Code View" }));
    expect(open).toHaveBeenCalledWith(tree, "local");
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue this conversation" }));
    const editor = await screen.findByPlaceholderText(/Message Codex/);
    await waitFor(() => expect(editor).toBeVisible());
    expect(invoke).toHaveBeenCalledWith("validate_codex_session_execution", {
      projectPath: main, session: { cwd, worktreePath: tree, profile: summary.profile, providerSessionId: summary.providerSessionId },
    });
    fireEvent.change(editor, { target: { value: "Question 2" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(1));
    expect(runAgentCliTurn).toHaveBeenCalledWith(expect.objectContaining({
      tool: "codex", worktreePath: cwd, providerSessionId: "native-A",
      nativeSession: { projectPath: main, localSessionId: "local-A" }, orchestration: null,
    }));
    turns.push(turn(3)); // A later native-client turn appears on explicit refresh.
    for (let i = 0; i < 2; i += 1) {
      const refresh = within(preview).getByRole("button", { name: "Refresh" });
      await waitFor(() => expect(refresh).toBeEnabled());
      const previousReads = vi.mocked(invoke).mock.calls.filter(([c]) => c === "read_codex_session_page").length;
      fireEvent.click(refresh);
      await waitFor(() => expect(vi.mocked(invoke).mock.calls.filter(([c]) => c === "read_codex_session_page").length).toBeGreaterThan(previousReads));
      expect(await within(preview).findByText("Answer 3")).toBeVisible();
    }
    for (let n = 1; n <= 3; n += 1) {
      expect(screen.getAllByText("Question " + n)).toHaveLength(1);
      expect(screen.getAllByText("Answer " + n)).toHaveLength(1);
    }
    expect(runAgentCliTurn).toHaveBeenCalledTimes(1);
  });

  it("discovers Claude Code and Antigravity history without Codex and previews both with the chat renderer", async () => {
    discoverable = [];
    vi.mocked(detectNativeAgentTools).mockResolvedValue([
      { id: "claude_code", displayName: "Claude Code", binaryName: "claude", available: true,
        launchSupported: true, resolvedPath: "/bin/claude", launchMode: "terminal" },
      { id: "antigravity", displayName: "Google Antigravity", binaryName: "agy", available: true,
        launchSupported: true, resolvedPath: "/bin/agy", launchMode: "terminal" },
    ]);
    externalSessions = [
      { ...summary, source: "native", engine: "claude_code", title: "External Claude conversation" },
      { ...unviewed, source: "native", engine: "antigravity", title: "External Antigravity conversation" },
    ];
    externalTurns = {
      "local-A": Array.from({ length: 13 }, (_, index) => turn(index + 1, { answer: `## Claude reply ${index + 1}` })),
      "local-Z": [turn(1, { answer: "## Antigravity history" })],
    };
    render(workspace(project(tree), client()));
    fireEvent.click(await screen.findByRole("button", { name: "Ungrouped conversations" }));
    fireEvent.click(await screen.findByRole("tab", { name: "External Claude conversation" }));
    expect(await screen.findByText("Read-only preview")).toBeVisible();
    expect(await screen.findByRole("heading", { name: "Claude reply 13", level: 2 })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Earlier messages" }));
    expect(await screen.findByRole("heading", { name: "Claude reply 1", level: 2 })).toBeVisible();

    fireEvent.click(await screen.findByRole("tab", { name: "External Antigravity conversation" }));
    expect(await screen.findByRole("heading", { name: "Antigravity history", level: 2 })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Claude reply 13" })).not.toBeInTheDocument();
    expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).not.toContain("discover_codex_sessions");
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("expands agents into their own chats and carries the lead, worker and their respective models into execution", async () => {
    const installed = await detectNativeAgentTools();
    vi.mocked(detectNativeAgentTools).mockResolvedValueOnce([...installed, {
      ...installed[0], id: "claude_code", displayName: "Claude Code", binaryName: "claude",
    }]);
    await saveAgentRole({ ...createLeadAgent("repo", "Project lead", "Plan and delegate", "codex"), runtime: { model: "lead-model" } });
    await saveAgentRole(createSpecialistAgent({ repoKey: "repo", id: "reviewer", label: "Schema reviewer",
      nativeTool: "claude_code", mandate: "Check migration safety", runtime: { model: "review-model" } }));
    rows = [{ ...summary, source: "nodal", roleId: "lead" },
      { ...unviewed, source: "nodal", roleId: "reviewer", engine: "claude_code" }];
    discoverable = [];
    render(workspace(project(tree), client()));
    const roster = await screen.findByRole("list", { name: "Project Agent Roster" });
    const lead = await within(roster).findByRole("button", { name: /Project lead.*lead-model/, description: "Plan and delegate" });
    const worker = await within(roster).findByRole("button", { name: /Schema reviewer.*review-model/, description: "Check migration safety" });
    const leadDisclosure = within(roster).getByRole("button", { name: "Expand conversations for Project lead" });
    expect(within(roster).getAllByRole("button")[0]).toBe(leadDisclosure);
    expect(leadDisclosure).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("tab", { name: /Migration conversation/ })).toBeNull();
    fireEvent.click(lead);
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    expect(screen.queryByRole("tab", { name: /Unviewed conversation/ })).toBeNull();
    const editor = await screen.findByPlaceholderText(/Message Codex/);
    fireEvent.change(editor, { target: { value: "Lead draft" } });
    fireEvent.click(within(roster).getByRole("button", { name: "Expand conversations for Schema reviewer" }));
    expect(await screen.findByRole("tab", { name: /Unviewed conversation/ })).toBeVisible();
    expect(screen.getByRole("tab", { name: /Migration conversation/ })).toHaveAttribute("aria-selected", "true");
    expect(editor).toHaveValue("Lead draft");
    fireEvent.click(within(roster).getByRole("button", { name: "Collapse conversations for Schema reviewer" }));
    expect(screen.queryByRole("tab", { name: /Unviewed conversation/ })).toBeNull();
    const send = async (placeholder: RegExp, message: string) => {
      fireEvent.change(await screen.findByPlaceholderText(placeholder), { target: { value: message } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    };
    await send(/Message Codex/, "Check the schema");
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(1));
    const leadTurn = vi.mocked(runAgentCliTurn).mock.calls[0][0];
    expect(leadTurn).toMatchObject({ tool: "codex", model: "lead-model", providerSessionId: "native-A" });
    expect(leadTurn.orchestration).toMatchObject({ leadRoleId: "lead", leadSessionId: "local-A" });
    expect(leadTurn.orchestration?.roster.find(role => role.id === "lead")).toMatchObject({ isLead: true, model: "lead-model" });
    expect(leadTurn.orchestration?.roster.find(role => role.id === "reviewer")).toMatchObject({
      isLead: false, nativeTool: "claude_code", model: "review-model", mandate: "Check migration safety",
    });
    fireEvent.click(worker);
    fireEvent.click(await screen.findByRole("tab", { name: /Unviewed conversation/ }));
    vi.mocked(runAgentCliTurn).mockImplementationOnce(({ requestId }) => Promise.resolve({
      requestId, providerSessionId: "native-Z", content: "## Claude Code reply",
      exitCode: 0, completedAt: new Date().toISOString(),
    }));
    await send(/Message Claude/, "Inspect the change");
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(2));
    const workerTurn = vi.mocked(runAgentCliTurn).mock.calls[1][0];
    expect(workerTurn).toMatchObject({ tool: "claude_code", model: "review-model", providerSessionId: "native-Z", orchestration: null });
    expect(workerTurn.prompt).toContain("Check migration safety");
    expect(await screen.findByRole("heading", { name: "Claude Code reply", level: 2 })).toBeVisible();
  });

  it("adds a project agent and creates a child conversation with that agent’s identity", async () => {
    discoverable = [];
    render(workspace(project(tree), client()));
    const roster = await screen.findByRole("list", { name: "Project Agent Roster" });
    const add = screen.getByRole("button", { name: "Add Agent" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    const specialist = await waitFor(async () => {
      const role = (await listAgentRoles("repo")).find(r => !r.isLead);
      expect(role).toBeDefined();
      return role!;
    });
    const card = await within(roster).findByRole("button", { name: new RegExp(specialist.label + ".*Codex") });
    expect(rows).toHaveLength(0);
    fireEvent.click(card);
    fireEvent.click(await within(roster).findByRole("button", { name: "New conversation" }));
    await waitFor(() => expect(rows.some(row => row.roleId === specialist.id && row.engine === "codex")).toBe(true));
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("opens the Add Agent menu on the first click when multiple engines are available", async () => {
    discoverable = [];
    vi.mocked(detectNativeAgentTools).mockResolvedValue([
      { id: "codex", displayName: "Codex", binaryName: "codex", available: true,
        launchSupported: true, resolvedPath: "/bin/codex", launchMode: "terminal" },
      { id: "claude_code", displayName: "Claude Code", binaryName: "claude", available: true,
        launchSupported: true, resolvedPath: "/bin/claude", launchMode: "terminal" },
    ]);
    render(workspace(project(tree), client()));
    const add = await screen.findByRole("button", { name: "Add Agent" });
    await waitFor(() => expect(add).toHaveAttribute("aria-haspopup", "menu"));
    fireEvent.click(add);
    expect(screen.getByRole("menuitem", { name: "Codex" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Claude Code" })).toBeVisible();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(add).toHaveFocus();
    expect(add).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(add);
    expect(screen.getByRole("menuitem", { name: "Codex" })).toBeVisible();
  });

  it("finds an agent’s older chat even when the first project page is filled by other conversations", async () => {
    discoverable = [];
    rows = [...Array.from({ length: 50 }, (_, i) => ({ ...unviewed, localSessionId: "external-" + i, providerSessionId: "provider-" + i })),
      { ...summary, roleId: "lead", source: "nodal" }];
    render(workspace(project(tree), client()));
    const role = await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ });
    fireEvent.click(role);
    expect(await screen.findByRole("tab", { name: /Migration conversation/ })).toBeVisible();
    expect(invoke).toHaveBeenCalledWith("list_local_agent_sessions", {
      projectRoot: main, worktreePath: tree, offset: 0, filter: { roleId: "lead" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Collapse conversations for Taoist Brows" }));
    expect(screen.queryByRole("tab", { name: /Migration conversation/ })).toBeNull();
  });

  it("keeps drafts and collaboration overrides separate for conversations using the same lead and worktree", async () => {
    rows = [summary, unviewed].map(session => ({ ...session, source: "nodal", roleId: "lead" }));
    discoverable = [];
    localStorage.setItem("nodalstudio.agents.leadPrefs.v1", JSON.stringify({ mode: "direct", autonomy: "L1" }));
    const open = () => render(workspace(project(tree), client()));
    const initial = open();
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    const first = await screen.findByRole("tab", { name: /Migration conversation/ });
    const second = await screen.findByRole("tab", { name: /Unviewed conversation/ });
    function openDelegationSettings() {
      fireEvent.click(screen.getByRole("button", { name: /^Step-by-step · / }));
      const dialog = screen.getByRole("dialog", { name: "Execution settings" });
      fireEvent.click(within(dialog).getByText("Task delegation", { selector: "summary" }));
      return within(dialog);
    }
    fireEvent.click(first);
    fireEvent.click(openDelegationSettings().getByRole("radio", { name: "Force orchestration" }));
    expect(screen.getByRole("button", { name: "Step-by-step · Orchestrate" })).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    first.focus();
    fireEvent.keyDown(first, { key: "End" });
    expect(second).toHaveFocus();
    expect(first).toHaveAttribute("aria-selected", "true");
    const input = () => screen.getByPlaceholderText(/Message Codex/);
    fireEvent.change(input(), { target: { value: "Draft for A" } });
    fireEvent.click(second);
    expect(openDelegationSettings().getByRole("radio", { name: "Delegate as needed" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Step-by-step · Delegate" })).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Step-by-step · Orchestrate" })).toBeNull();
    expect(input()).toHaveValue("");
    fireEvent.change(input(), { target: { value: "Draft for Z" } });
    fireEvent.click(first);
    expect(input()).toHaveValue("Draft for A");
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    for (const [id, title, mode] of [
      ["local-A", /Migration conversation/, "orchestrate"], ["local-Z", /Unviewed conversation/, "auto"],
    ] as const) {
      fireEvent.click(await screen.findByRole("tab", { name: title }));
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(vi.mocked(runAgentCliTurn).mock.calls.at(-1)?.[0].orchestration)
        .toMatchObject({ leadRoleId: "lead", leadSessionId: id, orchestratorMode: mode, autonomyLevel: "L1" }));
    }
    initial.unmount();
    open();
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    expect(openDelegationSettings().getByRole("radio", { name: "Force orchestration" })).toBeChecked();
  });

  it("keeps database selections separate and sends the previewed scope with the macOS composer shortcut", async () => {
    rows = [summary, unviewed].map((session) => ({ ...session, source: "nodal", roleId: "lead" }));
    discoverable = [];
    const loadDatabaseContext = vi.fn(() => Promise.resolve(databaseFixture()));
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const paths = ["migrations/002.sql", ...Array.from({ length: 40 }, (_, index) => `notes/changed-${index + 1}.md`)];
      render(<QueryClientProvider client={client()}>
        <AgentsWorkspace nativeSessionsEnabled codeReview={project(tree, main, paths.map(path => ({
          path, kind: "modified", previousPath: null, staged: false, indexOnly: false, evidence: null,
        })))}
          databaseChoices={[{ label: "Fixture database", value: "fixture" }]} loadDatabaseContext={loadDatabaseContext} />
      </QueryClientProvider>);
      fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
      const first = await screen.findByRole("tab", { name: /Migration conversation/ });
      const second = await screen.findByRole("tab", { name: /Unviewed conversation/ });
      const scope = within(screen.getByRole("group", { name: "Message context" }));
      function openPicker(name: string | RegExp) {
        fireEvent.click(scope.getByRole("button", { name }));
        return within(screen.getByRole("dialog", { name: "Database Context" }));
      }
      function chooseSource() {
        const picker = openPicker("Choose Database…").getByRole("combobox", { name: "Database source" });
        fireEvent.click(picker);
        fireEvent.keyDown(picker, { key: "Enter" });
      }
      const closePicker = () => fireEvent.keyDown(screen.getByRole("dialog", { name: "Database Context" }), { key: "Escape" });
      const attachDatabase = () => screen.getByRole("switch", { name: "Use database context" });
      const attachChanges = () => scope.getByRole("button", { name: "Changed paths (41)" });
      fireEvent.click(first);
      expect(scope.queryByRole("checkbox")).not.toBeInTheDocument();
      expect(attachChanges()).toHaveAttribute("aria-pressed", "true");
      expect(attachChanges()).toHaveTextContent("First 40 attached");
      chooseSource();
      const orders = await screen.findByRole("checkbox", { name: "main.orders" });
      expect(attachDatabase()).toBeDisabled();
      fireEvent.click(orders);
      expect(attachDatabase()).toBeChecked();
      fireEvent.click(within(screen.getByRole("dialog", { name: "Database Context" })).getByRole("button", { name: "Preview Context" }));
      const preview = screen.getByText(/### Database: fixtures/);
      expect(preview).toBeVisible();
      expect(preview).toHaveTextContent("main.orders");
      expect(preview).not.toHaveTextContent("main.invoices");
      closePicker();
      const attached = scope.getByRole("button", { name: /fixtures.*Schema lookup off.*Structure attached to message/ });
      expect(attached).toHaveAttribute("data-included", "true");
      expect(attached).toHaveFocus();
      fireEvent.click(screen.getByRole("tab", { name: "Context" }));
      const dock = within(screen.getByRole("tabpanel", { name: "Context" }));
      const codeContext = within(dock.getByRole("region", { name: "Code Context" }));
      fireEvent.click(codeContext.getByRole("button", { name: "Preview Context" }));
      expect(codeContext.getByText("migrations/002.sql")).toBeVisible();
      expect(dock.queryByRole("button", { name: "Copy text" })).not.toBeInTheDocument();
      expect(dock.queryByText("Attached automatically to chat messages")).not.toBeInTheDocument();

      fireEvent.click(second);
      chooseSource();
      expect(await screen.findByRole("checkbox", { name: "main.orders" })).not.toBeChecked();
      fireEvent.click(screen.getByRole("checkbox", { name: "main.invoices" }));
      closePicker();
      fireEvent.click(first);
      const picker = openPicker(/fixtures/);
      expect(picker.getByRole("checkbox", { name: "main.orders" })).toBeChecked();
      expect(picker.getByRole("checkbox", { name: "main.invoices" })).not.toBeChecked();
      expect(attachDatabase()).toHaveFocus();
      fireEvent.click(attachDatabase());
      expect(attachDatabase()).not.toBeChecked();
      closePicker();
      expect(scope.getByRole("button", { name: /fixtures.*Paused/ })).toHaveAttribute("data-included", "false");
      fireEvent.click(attachChanges());
      expect(attachChanges()).toHaveAttribute("aria-pressed", "false");
      expect(attachChanges()).toHaveTextContent("Not attached");
      const input = screen.getByRole("textbox", { name: "Message" });
      fireEvent.change(input, { target: { value: "Inspect the orders schema" } });
      fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      fireEvent.keyDown(input, { key: "Enter", repeat: true });
      expect(runAgentCliTurn).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(1));
      const disabledRequest = vi.mocked(runAgentCliTurn).mock.calls[0][0];
      expect(disabledRequest.attachedDatabaseSourceId).toBeNull();
      expect(disabledRequest.prompt).not.toContain("main.orders");
      expect(disabledRequest.prompt).not.toContain("migrations/002.sql");
      openPicker(/fixtures.*Paused/);
      fireEvent.click(attachDatabase());
      closePicker();
      fireEvent.click(attachChanges());
      fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Inspect the same scope again" } });
      await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(2));
      const request = vi.mocked(runAgentCliTurn).mock.calls[1][0];
      expect(request.attachedDatabaseSourceId).toBe("fixture");
      expect(request.prompt).toContain("main.orders");
      expect(request.prompt).not.toContain("main.invoices");
      expect(request.prompt).toContain("`migrations/002.sql`");
      expect(request.prompt).toContain("`notes/changed-39.md`");
      expect(request.prompt).not.toContain("`notes/changed-40.md`");

      const modePicker = openPicker(/fixtures/);
      fireEvent.click(modePicker.getByRole("switch", { name: "Attach structure to message" }));
      expect(modePicker.queryByRole("checkbox", { name: "main.orders" })).not.toBeInTheDocument();
      fireEvent.click(modePicker.getByRole("switch", { name: "Let the agent look up structure" }));
      expect(modePicker.getByRole("radio", { name: "Selected objects" })).toBeChecked();
      expect(modePicker.getByRole("checkbox", { name: "main.orders" })).toBeChecked();
      expect(scope.getByRole("button", { name: /Lookup: 1 tables.*Structure not attached/ })).toBeVisible();
      fireEvent.click(modePicker.getByRole("switch", { name: "Attach structure to message" }));
      expect(scope.getByRole("button", { name: /Lookup: 1 tables.*Structure attached to message/ })).toBeVisible();
      fireEvent.click(modePicker.getByRole("switch", { name: "Attach structure to message" }));
      fireEvent.click(modePicker.getByRole("radio", { name: "This database" }));
      expect(modePicker.queryByRole("checkbox", { name: "main.orders" })).not.toBeInTheDocument();
      expect(scope.getByRole("button", { name: /Database-wide schema lookup.*Structure not attached/ })).toBeVisible();
      closePicker();
      fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Find a matching table" } });
      await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(3));
      const lookup = vi.mocked(runAgentCliTurn).mock.calls[2][0];
      expect(lookup).toMatchObject({
        attachedDatabaseSourceId: "fixture", hasStaticDbContext: false,
        allowDynamicDbTools: true, allowFullSchemaDbMcp: true, selectedDbTableKeys: [],
      });
      expect(lookup.prompt).not.toContain("main.orders");
    } finally {
      platform.mockRestore();
    }
  });

  it("edits and removes queued messages and delivers them in order against the original checkout after switching projects", async () => {
    discoverable = [];
    rows = [summary, unviewed].map((session) => ({ ...session, source: "nodal", roleId: "lead" }));
    const finish: ((exitCode: number) => void)[] = [];
    vi.mocked(runAgentCliTurn).mockImplementation(input => new Promise<AgentCliTurnResult>(resolve => {
      finish.push(exitCode => resolve({
        requestId: input.requestId, providerSessionId: input.providerSessionId ?? null,
        content: "Response", exitCode, completedAt: new Date().toISOString(),
      }));
    }));
    vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({ headCommit: "b-after", fingerprint: "b-after-diff", dirtyFiles: ["fresh.ts"] });
    const queryClient = client();
    const code = project(tree);
    const loadDatabaseContext = vi.fn(() => Promise.resolve(databaseFixture()));
    render(<QueryClientProvider client={queryClient}>
      <AgentsWorkspace nativeSessionsEnabled codeReview={code} databaseChoices={[{ value: "fixture", label: "Fixture database" }]}
        loadDatabaseContext={loadDatabaseContext} />
    </QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    fireEvent.click(screen.getByRole("button", { name: "Choose Database…" }));
    const source = screen.getByRole("combobox", { name: "Database source" });
    fireEvent.click(source);
    fireEvent.keyDown(source, { key: "Enter" });
    fireEvent.click(await screen.findByRole("checkbox", { name: "main.orders" }));
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Database Context" }), { key: "Escape" });
    const input = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: "First turn" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(finish).toHaveLength(1));
    for (const value of ["Edit this", "Remove this", "Run after edited"]) {
      fireEvent.change(input, { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: "More send options" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Add to Queue" }));
    }
    expect(input).toHaveValue("");
    const queue = screen.getByRole("region", { name: "Queued messages" });
    fireEvent.contextMenu(within(queue).getByText("Remove this"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
    fireEvent.click(within(queue).getByRole("button", { name: /More actions for Edit this/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Enter" });
    const editor = within(queue).getByRole("textbox", { name: "Edit queued message" });
    fireEvent.change(editor, { target: { value: "Edited first follow-up" } });
    await act(() => { finish[0](0); return Promise.resolve(); });
    expect(finish).toHaveLength(1);
    fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
    await waitFor(() => expect(finish).toHaveLength(2));

    await act(async () => {
      queryClient.setQueryData(codeReviewKeys.current, { ...await code.current(), id: "different", key: "different", name: "Other Project" });
    });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Queued messages" })).not.toBeInTheDocument());
    await act(() => { finish[1](0); return Promise.resolve(); });
    await waitFor(() => expect(finish).toHaveLength(3));
    const [edited, last] = vi.mocked(runAgentCliTurn).mock.calls.slice(1).map(([request]) => request);
    expect(edited.prompt).toContain("Edited first follow-up");
    expect(last.prompt).toContain("Run after edited");
    for (const request of [edited, last]) {
      expect(request).toMatchObject({ localSessionId: "local-A", providerSessionId: "native-A", worktreePath: cwd,
        attachedDatabaseSourceId: "fixture", hasStaticDbContext: true });
      expect(request.prompt).toContain("`fresh.ts`");
      expect(request.prompt).toContain("main.orders");
      expect(request.prompt).not.toContain("main.invoices");
      expect(request.prompt).not.toContain("Remove this");
    }
    await act(() => { finish[2](0); return Promise.resolve(); });
    await waitFor(() => expect(vi.mocked(runAgentCliTurn)).toHaveBeenCalledTimes(3));
  });

  it("preserves an editable follow-up while the first conversation is being saved, then queues it", async () => {
    discoverable = [];
    let resumeSave: (() => void) | undefined;
    beforeSessionSave = () => new Promise(resolve => { resumeSave = resolve; });
    let finishFirst: (() => void) | undefined;
    vi.mocked(runAgentCliTurn).mockImplementationOnce(input => new Promise(resolve => {
      finishFirst = () => resolve({ requestId: input.requestId, providerSessionId: null, content: "Done", exitCode: 0, completedAt: new Date().toISOString() });
    }));
    render(workspace(project(tree), client()));
    const input = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: "Start a conversation" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(resumeSave).toBeDefined());

    fireEvent.change(input, { target: { value: "A follow-up during setup" } });
    const interruptAndSend = screen.getByRole("button", { name: "Interrupt & Send" });
    expect(interruptAndSend).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("A follow-up during setup");
    expect(screen.queryByRole("region", { name: "Queued messages" })).not.toBeInTheDocument();

    beforeSessionSave = undefined;
    await act(() => { resumeSave?.(); return Promise.resolve(); });
    await waitFor(() => expect(finishFirst).toBeDefined());
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("A follow-up during setup");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "Enter", altKey: true });
    const queue = screen.getByRole("region", { name: "Queued messages" });
    expect(within(queue).getByText("A follow-up during setup")).toBeVisible();
    await act(() => { finishFirst?.(); return Promise.resolve(); });
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(2));
    const [first, followUp] = vi.mocked(runAgentCliTurn).mock.calls;
    expect(followUp[0].localSessionId).toBe(first[0].localSessionId);
    expect(followUp[0].prompt).toContain("A follow-up during setup");
  });

  it("keeps queued messages paused after a stop and a failed send until explicitly resumed", async () => {
    discoverable = [];
    rows = [{ ...summary, source: "nodal", roleId: "lead" }];
    vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({ headCommit: "b-base", fingerprint: "b-tree", dirtyFiles: [] });
    const complete: ((exitCode: number) => void)[] = [];
    const stop: (() => void)[] = [];
    vi.mocked(runAgentCliTurn).mockImplementation(input => new Promise<AgentCliTurnResult>((resolve, reject) => {
      stop.push(() => reject(new Error("cancelled::Stopped")));
      complete.push(exitCode => resolve({ requestId: input.requestId, providerSessionId: null, content: "Response", exitCode, completedAt: new Date().toISOString() }));
    }));
    render(workspace(project(tree), client()));
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    const input = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: "Running first" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(complete).toHaveLength(1));
    fireEvent.change(input, { target: { value: "Follow-up to retain" } });
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    const queue = screen.getByRole("region", { name: "Queued messages" });
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await act(() => { stop[0](); return Promise.resolve(); });
    expect(within(queue).getByText("Paused after the run was stopped.")).toBeVisible();
    expect(complete).toHaveLength(1);
    fireEvent.click(within(queue).getByRole("button", { name: "Resume Sending" }));
    await waitFor(() => expect(complete).toHaveLength(2));
    expect(within(queue).getByText(/Sending…/)).toBeVisible();
    await act(() => { complete[1](1); return Promise.resolve(); });
    expect(within(queue).getByText("Paused after the last run failed.")).toBeVisible();
    expect(within(queue).getByText("Follow-up to retain")).toBeVisible();
    expect(complete).toHaveLength(2);
    fireEvent.click(within(queue).getByRole("button", { name: "Resume Sending" }));
    await waitFor(() => expect(complete).toHaveLength(3));
    expect(vi.mocked(runAgentCliTurn).mock.calls[2][0].prompt).toContain("Follow-up to retain");
    await act(() => { complete[2](0); return Promise.resolve(); });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Queued messages" })).not.toBeInTheDocument());
  });

  it("pauses a queued database attachment after authorization is revoked and sends after the reference is removed", async () => {
    discoverable = [];
    rows = [{ ...summary, source: "nodal", roleId: "lead" }];
    let allowed = true;
    const loadDatabaseContext = vi.fn(() => Promise.resolve(databaseFixture(allowed, allowed)));
    let finishFirst: (() => void) | undefined;
    const successfulTurn = (requestId: string): AgentCliTurnResult => ({ requestId, providerSessionId: null, content: "Done", exitCode: 0, completedAt: new Date().toISOString() });
    vi.mocked(runAgentCliTurn).mockImplementationOnce(input => new Promise(resolve => {
      finishFirst = () => resolve(successfulTurn(input.requestId));
    })).mockImplementation(input => Promise.resolve(successfulTurn(input.requestId)));
    render(<QueryClientProvider client={client()}>
      <AgentsWorkspace nativeSessionsEnabled codeReview={project(tree)} databaseChoices={[{ value: "fixture", label: "Fixture database" }]}
        loadDatabaseContext={loadDatabaseContext} />
    </QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    fireEvent.click(screen.getByRole("button", { name: "Choose Database…" }));
    const source = screen.getByRole("combobox", { name: "Database source" });
    fireEvent.click(source);
    fireEvent.keyDown(source, { key: "Enter" });
    fireEvent.click(await screen.findByRole("checkbox", { name: "main.orders" }));
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Database Context" }), { key: "Escape" });
    const input = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(finishFirst).toBeDefined());
    fireEvent.change(input, { target: { value: "Follow-up with a database reference" } });
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    allowed = false;
    await act(() => { finishFirst?.(); return Promise.resolve(); });
    expect(await screen.findByText(/The database scope or access changed/)).toBeVisible();
    expect(runAgentCliTurn).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /More actions for Follow-up/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit…" }));
    const queue = screen.getByRole("region", { name: "Queued messages" });
    fireEvent.click(within(queue).getByRole("button", { name: "Remove fixtures" }));
    fireEvent.click(within(queue).getByRole("button", { name: "Save" }));
    fireEvent.click(within(queue).getByRole("button", { name: "Resume Sending" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(2));
    expect(vi.mocked(runAgentCliTurn).mock.calls[1][0]).toMatchObject({ attachedDatabaseSourceId: null, hasStaticDbContext: false });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Queued messages" })).not.toBeInTheDocument());
  });

  it("checks the pinned commit for direct and queued messages in a saved review conversation", async () => {
    discoverable = [];
    const date = new Date().toISOString();
    await saveAgentTask({
      id: "pinned-review", repoKey: "repo", title: "Review", goal: "Verify the change", acceptanceCriteria: "Check the pinned checkout",
      interactionMode: "review", stage: "review", revision: 1, deviceWorktreePath: tree, baseCommit: "b-base", targetCommit: "b-base",
      isWorktreeSnapshot: false, diffFingerprint: "b-tree", contextPaths: [], createdAt: date, updatedAt: date,
    });
    rows = [{ ...summary, source: "nodal", roleId: "lead", taskId: "pinned-review" }];
    let headCommit = "b-different";
    vi.mocked(computeWorkspaceDiffFingerprint).mockImplementation(() => Promise.resolve({ headCommit, fingerprint: headCommit, dirtyFiles: [] }));
    let finishFirst: (() => void) | undefined;
    vi.mocked(runAgentCliTurn).mockImplementationOnce(input => new Promise(resolve => {
      finishFirst = () => resolve({ requestId: input.requestId, providerSessionId: null, content: "Done", exitCode: 0, completedAt: date });
    }));
    render(workspace(project(tree), client()));
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    const input = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: "Start a pinned review" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findAllByText(/no longer matches the review’s pinned commit/)).not.toHaveLength(0);
    await waitFor(() => expect(input).toHaveValue("Start a pinned review"));
    expect(runAgentCliTurn).not.toHaveBeenCalled();

    headCommit = "b-base";
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(finishFirst).toBeDefined());
    fireEvent.change(input, { target: { value: "Review the same commit" } });
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    headCommit = "b-different";
    await act(() => { finishFirst?.(); return Promise.resolve(); });
    const queue = screen.getByRole("region", { name: "Queued messages" });
    expect(await within(queue).findByText(/no longer matches the review’s pinned commit/)).toBeVisible();
    expect(runAgentCliTurn).toHaveBeenCalledTimes(1);
    headCommit = "b-base";
    fireEvent.click(screen.getByRole("button", { name: "Resume Sending" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(2));
    expect(vi.mocked(runAgentCliTurn).mock.calls[1][0]).toMatchObject({ cliSandbox: "plan_readonly", worktreePath: cwd });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Queued messages" })).not.toBeInTheDocument());
  });

  it("delivers a delayed GitHub draft without taking focus back from another conversation of the same role", async () => {
    discoverable = [];
    await saveAgentTask({
      id: "task-42", repoKey: "repo", revision: 1, stage: "review", deviceWorktreePath: tree,
      title: "Review", goal: "", acceptanceCriteria: "", baseCommit: null, targetCommit: null,
      isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [], createdAt: "", updatedAt: "",
    });
    rows = [
      { ...summary, source: "nodal", roleId: "lead", taskId: "task-42" },
      { ...unviewed, source: "nodal", roleId: "lead" },
    ];
    const query = client();
    const codeReview = project(tree);
    const receipt = vi.fn();
    const view = (dispatch = false) => <QueryClientProvider client={query}>
      <AgentsWorkspace nativeSessionsEnabled codeReview={codeReview} managedWorktrees={[]} onPromptReceipt={receipt}
        promptRequest={dispatch ? { id: 42, source: "github-task", prompt: "Review packaging", taskId: "task-42", taskRevision: 1, worktreePath: tree } : undefined} />
    </QueryClientProvider>;
    const rendered = render(view());
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    let release: (() => void) | undefined;
    beforeTaskLookup = () => new Promise(resolve => { release = resolve; });
    rendered.rerender(view(true));
    await waitFor(() => expect(release).toBeDefined());
    const other = screen.getByRole("tab", { name: /Unviewed conversation/ });
    fireEvent.click(other);
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "New conversation draft" } });
    other.focus();
    beforeTaskLookup = undefined;
    vi.useFakeTimers();
    try {
      await act(() => { release?.(); return Promise.resolve(); });
      // Let the delayed composer focus request fire if one was incorrectly scheduled.
      await act(() => vi.advanceTimersByTimeAsync(50).then(() => undefined));
    } finally {
      vi.useRealTimers();
    }
    expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ id: 42, state: "draft" }));
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("New conversation draft");
    expect(other).toHaveFocus();
    fireEvent.click(screen.getByRole("tab", { name: /Migration conversation/ }));
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Review packaging");
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("does not start a second GitHub turn while the first native session is being saved", async () => {
    discoverable = [];
    const receipt = vi.fn();
    const query = client();
    const codeReview = project(tree);
    let resumeSave: (() => void) | undefined;
    beforeSessionSave = () => new Promise(resolve => { resumeSave = resolve; });
    const dispatch = (id: number) => <QueryClientProvider client={query}>
      <AgentsWorkspace nativeSessionsEnabled codeReview={codeReview} managedWorktrees={[]} onPromptReceipt={receipt}
        promptRequest={{ id, source: "github-task", prompt: `Dispatch ${id}`, autoStart: true, worktreePath: tree,
          interactionMode: "develop", externalRef: { provider: "github", host: "github.com", repoId: "fixture/repo",
            owner: "fixture", repo: "repo", kind: "issue", number: 42, url: "https://github.com/fixture/repo/issues/42" } }} />
    </QueryClientProvider>;
    const view = render(dispatch(1));
    await waitFor(() => expect(resumeSave).toBeDefined());
    view.rerender(dispatch(2));
    await waitFor(() => expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ id: 2, state: "draft" })));
    expect(screen.getByDisplayValue("Dispatch 2")).toBeVisible();
    beforeSessionSave = undefined;
    await act(() => { resumeSave?.(); return Promise.resolve(); });
    await waitFor(() => expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ id: 1, state: "completed" })));
    expect(runAgentCliTurn).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue("Dispatch 2")).toBeVisible();
  });

  it("returns a failed quick dispatch to the top bar without inserting a second draft in the role", async () => {
    discoverable = [];
    const presenceStore = createAgentPresenceStore();
    const report = vi.fn();
    vi.mocked(runAgentCliTurn).mockRejectedValueOnce(new Error("Unable to launch"));
    render(<QueryClientProvider client={client()}>
      <AgentsWorkspace nativeSessionsEnabled codeReview={project(tree)} managedWorktrees={[]} presenceStore={presenceStore} />
    </QueryClientProvider>);
    await screen.findByRole("textbox", { name: "Message" });
    await waitFor(() => expect(presenceStore.getState().members.some(item => item.isLead)).toBe(true));
    act(() => presenceStore.getState().actions.dispatchQuickPrompt?.({
      roleId: "lead", originRepoKey: "repo", prompt: "Top bar only", switchToAgents: false, onDispatchStatus: report,
    }));
    await waitFor(() => expect(report).toHaveBeenCalledWith("failed"));
    expect(runAgentCliTurn).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("");
  });

  it("keeps a GitHub review request as a pinned draft when automatic launch sees another commit", async () => {
    discoverable = [];
    const headSha = "a".repeat(40);
    let headCommit = "b".repeat(40);
    vi.mocked(computeWorkspaceDiffFingerprint).mockImplementation(() => Promise.resolve({ headCommit, fingerprint: headCommit, dirtyFiles: [] }));
    const codeReview = project(tree);
    render(<QueryClientProvider client={client()}>
      <AgentsWorkspace nativeSessionsEnabled codeReview={codeReview} managedWorktrees={[]} promptRequest={{
        id: 1, source: "github-task", prompt: "Review pull request 42", autoStart: true,
        worktreePath: tree, interactionMode: "review",
        externalRef: {
          provider: "github", host: "github.com", repoId: "fixture/repo", owner: "fixture", repo: "repo",
          kind: "pr", number: 42, url: "https://github.com/fixture/repo/pull/42", headSha,
        },
      }} />
    </QueryClientProvider>);

    expect(await screen.findAllByText(/no longer matches the review’s pinned commit/)).not.toHaveLength(0);
    const input = await screen.findByDisplayValue("Review pull request 42");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(vi.mocked(computeWorkspaceDiffFingerprint)).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(input).toHaveValue("Review pull request 42"));
    expect(runAgentCliTurn).not.toHaveBeenCalled();

    headCommit = headSha;
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(1));
    expect(vi.mocked(runAgentCliTurn).mock.calls[0][0]).toMatchObject({ cliSandbox: "plan_readonly", worktreePath: tree });
  });

  it("checks the pinned commit before opening a review conversation in the interactive terminal", async () => {
    discoverable = [];
    const date = new Date().toISOString();
    await saveAgentTask({
      id: "terminal-review", repoKey: "repo", title: "Review with the terminal", goal: "Validate the migration", acceptanceCriteria: "",
      interactionMode: "review", stage: "review", revision: 1, deviceWorktreePath: tree, baseCommit: "b-base", targetCommit: "b-base",
      isWorktreeSnapshot: false, diffFingerprint: "b-tree", contextPaths: [], createdAt: date, updatedAt: date,
    });
    rows = [{ ...summary, source: "nodal", roleId: "lead", taskId: "terminal-review" }];
    let headCommit = "b-different";
    vi.mocked(computeWorkspaceDiffFingerprint).mockImplementation(() => Promise.resolve({ headCommit, fingerprint: headCommit, dirtyFiles: [] }));
    const spawn = vi.fn<TerminalPlatform["spawn"]>().mockResolvedValue({
      sessionId: "review-pty", initialCwd: cwd, shellName: "codex", agentStarted: true,
    });
    const terminal: TerminalPlatform = {
      spawn, listProfiles: () => Promise.resolve([]), getCwd: () => Promise.resolve(null),
      write: vi.fn(), resize: vi.fn(), kill: vi.fn().mockResolvedValue(undefined), ack: vi.fn(), openUrl: vi.fn(),
    };
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    try {
      render(<QueryClientProvider client={client()}>
        <AgentsWorkspace nativeSessionsEnabled codeReview={project(tree)} managedWorktrees={[]} terminal={terminal} />
      </QueryClientProvider>);
      fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
      fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
      fireEvent.click(screen.getByRole("tab", { name: "Task" }));
      expect(await screen.findByText("Validate the migration")).toBeVisible();
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
      const launch = screen.getByRole("button", { name: "Open interactive terminal" });
      fireEvent.click(launch);
      expect(await screen.findByText(/no longer matches the review’s pinned commit/)).toBeVisible();
      expect(spawn).not.toHaveBeenCalled();

      headCommit = "b-base";
      fireEvent.click(launch);
      await waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
      expect(spawn.mock.calls[0][0].agent).toMatchObject({ runtime: { cliSandbox: "plan_readonly" } });
    } finally { vi.unstubAllGlobals(); }
  });

  it("treats /context as draft text and handles IME, Escape, Tab and modified Return for /compare", async () => {
    discoverable = [];
    rows = [{ ...summary, source: "nodal", roleId: "lead" }];
    render(workspace(project(tree), client()));
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    act(() => editor.focus());
    fireEvent.change(editor, { target: { value: "/context" } });
    expect(editor).toHaveValue("/context");
    expect(screen.queryByRole("listbox", { name: "Composer actions" })).not.toBeInTheDocument();
    const text = "review /compare now";
    const offset = text.indexOf(" now");
    function typeCommand() {
      fireEvent.change(editor, { target: { value: text } });
      editor.setSelectionRange(0, 0);
      fireEvent.select(editor);
      editor.setSelectionRange(offset, offset);
      fireEvent.select(editor);
    }
    fireEvent.compositionStart(editor);
    typeCommand();
    fireEvent.keyDown(editor, { key: "Return", keyCode: 229 });
    fireEvent.keyDown(editor, { key: "Escape", isComposing: true });
    expect(screen.queryByRole("listbox", { name: "Composer actions" })).not.toBeInTheDocument();
    fireEvent.compositionEnd(editor);
    expect(screen.getByRole("option", { name: /\/compare/ })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
    fireEvent.keyDown(editor, { key: "Enter", repeat: true });
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Compare Agents" })).not.toBeInTheDocument();
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(editor).toHaveValue(text);
    expect(editor.selectionStart).toBe(offset);
    expect(screen.queryByRole("listbox", { name: "Composer actions" })).not.toBeInTheDocument();

    fireEvent.change(editor, { target: { value: "" } });
    typeCommand();
    fireEvent.keyDown(editor, { key: "Tab" });
    expect(editor).toHaveValue(text);
    expect(screen.queryByRole("listbox", { name: "Composer actions" })).not.toBeInTheDocument();

    fireEvent.change(editor, { target: { value: "" } });
    typeCommand();
    expect(screen.getByRole("option", { name: /\/compare/ })).toBeVisible();
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(editor).toHaveValue("review now");
    expect(screen.getByRole("dialog", { name: "Compare Agents" })).toBeVisible();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("opens the compare dialog from / with the surrounding draft and restores focus on dismiss", async () => {
    discoverable = [];
    rows = [{ ...summary, source: "nodal", roleId: "lead" }];
    render(workspace(project(tree), client()));
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    expect(screen.queryByRole("button", { name: "Compare Run" })).not.toBeInTheDocument();
    act(() => editor.focus());
    const text = "Review / the migration";
    const caret = text.indexOf(" the");
    fireEvent.change(editor, { target: { value: text } });
    editor.setSelectionRange(caret, caret);
    fireEvent.select(editor);
    const commands = screen.getByRole("listbox", { name: "Composer actions" });
    expect(within(commands).getAllByRole("option")).toHaveLength(1);
    expect(within(commands).getByRole("option", { name: /\/compare.*Compare Run/ })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(editor, { key: "Enter" });
    const dialog = screen.getByRole("dialog", { name: "Compare Agents" });
    const task = within(dialog).getByRole("textbox", { name: "Task" });
    expect(task).toHaveValue("Review the migration");
    expect(task).toHaveFocus();
    fireEvent.keyDown(task, { key: "Escape" });
    expect(dialog).not.toBeInTheDocument();
    expect(editor).toHaveValue("Review the migration");
    expect(editor).toHaveFocus();
    fireEvent.change(editor, { target: { value: "Review the migration @Taoist" } });
    expect(await screen.findByRole("option", { name: /Taoist Brows/ })).toBeVisible();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("queues explicit table, view, file and agent references and revalidates files before delivering", async () => {
    discoverable = [];
    rows = [{ ...summary, source: "nodal", roleId: "lead" }];
    await saveAgentRole(createSpecialistAgent({ repoKey: "repo", label: "Review Agent", nativeTool: "codex" }));
    const fixture = databaseFixture(false, true);
    const view = { key: { kind: "view" as const, schema: "main", name: "open_orders" }, definition: "SELECT 'contains-no-attachment'", materialized: false, comment: null };
    const loadDatabaseContext = vi.fn(() => Promise.resolve({ ...fixture, snapshot: { ...fixture.snapshot,
      schemas: fixture.snapshot.schemas.map(schema => ({ ...schema, views: [view] })) } }));
    const files = ["docs/orders.ts.notes.md", "src/orders.ts", "src/obsolete.ts"];
    let missing = false;
    const agentReferencePaths = vi.fn((_: string, referenced?: readonly string[]) => Promise.resolve({
      paths: referenced?.filter(path => !missing || path !== "src/obsolete.ts") ?? files, limited: false,
    }));
    const code = { ...project(tree), agentReferencePaths };
    let finishFirst: (() => void) | undefined;
    vi.mocked(runAgentCliTurn).mockImplementationOnce(input => new Promise(resolve => {
      finishFirst = () => resolve({ requestId: input.requestId, providerSessionId: null, content: "Done", exitCode: 0, completedAt: new Date().toISOString() });
    }));
    render(<QueryClientProvider client={client()}>
      <AgentsWorkspace nativeSessionsEnabled codeReview={code} databaseChoices={[{ value: "fixture", label: "Fixture database" }]}
        loadDatabaseContext={loadDatabaseContext} />
    </QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    fireEvent.change(editor, { target: { value: "Start" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(finishFirst).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Choose Database…" }));
    const source = screen.getByRole("combobox", { name: "Database source" });
    fireEvent.click(source);
    fireEvent.keyDown(source, { key: "Enter" });
    await screen.findByRole("switch", { name: "Let the agent look up structure" });
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Database Context" }), { key: "Escape" });
    act(() => editor.focus());

    async function choose(text: string, label: RegExp, caret = text.length) {
      fireEvent.change(editor, { target: { value: text } });
      editor.setSelectionRange(caret, caret);
      fireEvent.select(editor);
      fireEvent.click(await screen.findByRole("option", { name: label }));
    }
    await choose("＠Review", /Review Agent/);
    expect(editor).toHaveValue("@Review Agent ");
    expect(screen.getByRole("button", { name: "Interrupt & Send" })).toBeEnabled();
    editor.setSelectionRange("@Review Agent".length, "@Review Agent".length);
    fireEvent.select(editor);
    fireEvent.keyDown(editor, { key: "Backspace" });
    expect(screen.queryByRole("group", { name: "Message references" })).not.toBeInTheDocument();
    expect(editor).toHaveFocus();
    expect(editor).toHaveValue("");
    await choose("@Review Inspect", /Review Agent/, "@Review".length);
    await choose(`${editor.value} @main.orders`, /main\.orders/);
    await choose(`${editor.value}@open_orders`, /main\.open_orders/);
    const fileDraft = `${editor.value}@orders.ts`;
    fireEvent.change(editor, { target: { value: fileDraft } });
    editor.setSelectionRange(fileDraft.length, fileDraft.length);
    fireEvent.select(editor);
    const exactFile = await screen.findByRole("option", { name: (_name, option) => option?.getAttribute("title") === "src/orders.ts" });
    expect(exactFile).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("option", { name: (_name, option) => option?.getAttribute("title") === "docs/orders.ts.notes.md" })).toBeInTheDocument();
    fireEvent.keyDown(editor, { key: "Enter" });
    await choose(`${editor.value}@obsolete`, /obsolete\.ts/);
    expect(editor).toHaveValue("@Review Agent Inspect @main.orders @main.open_orders @orders.ts @obsolete.ts ");
    expect(screen.queryByRole("group", { name: "Message references" })).not.toBeInTheDocument();
    fireEvent.keyDown(editor, { key: "Enter", altKey: true });
    expect(screen.queryByRole("group", { name: "Message references" })).not.toBeInTheDocument();
    expect(screen.getByText(/References \(5\)/)).toBeVisible();

    missing = true;
    await act(() => { finishFirst?.(); return Promise.resolve(); });
    expect(await screen.findByText(/A reference is unavailable or no longer matches/)).toBeVisible();
    expect(runAgentCliTurn).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /More actions for @Review Agent Inspect/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit…" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove obsolete.ts" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "Resume Sending" }));
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(2));
    const delivered = vi.mocked(runAgentCliTurn).mock.calls[1][0];
    expect(delivered.prompt).toContain("@Review Agent Inspect @main.orders @main.open_orders @src/orders.ts");
    expect(delivered.prompt).toContain('<message_references>');
    expect(delivered.prompt).toContain('"kind": "table"');
    expect(delivered.prompt).toContain('"name": "main.open_orders"');
    expect(delivered.prompt).toContain('"path": "src/orders.ts"');
    expect(delivered.prompt).toContain('"name": "Review Agent"');
    expect(delivered.prompt).not.toContain('"path": "src/obsolete.ts"');
    expect(delivered.prompt).not.toContain("contains-no-attachment");
    expect(delivered.hasStaticDbContext).toBe(false);
    expect(agentReferencePaths).toHaveBeenLastCalledWith(tree, ["src/orders.ts"]);
  });

  it("restores the last history page after reopening without starting a turn", async () => {
    turns = Array.from({ length: 26 }, (_, i) => turn(i + 1));
    const open = () => render(workspace(project(tree), client()));
    const initial = open();
    fireEvent.click(await screen.findByRole("button", { name: "Ungrouped conversations" }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Earlier messages" }));
    expect(await screen.findByText("Answer 3")).toBeVisible();
    expect(bookmarks.get("local-A")).toBe("14");
    initial.unmount();
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Ungrouped conversations" }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    expect(await screen.findByText("Answer 26")).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: "Last reading position" }));
    expect(await screen.findByText("Answer 3")).toBeVisible();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it.each([true, false])("opens a separately registered B with its existing task binding (task available %s)", async available => {
    const originalScope = "original-code-project";
    const taskId = "task-existing";
    rows = [{ ...summary, source: "nodal", taskId }];
    discoverable = [];
    const run: AgentRunRecord = {
      id: "original-run", taskId, repoKey: originalScope, roleId: "lead", roleLabel: "Lead", mode: "native_agent",
      isOverride: false, connectionId: null, connectionName: null, provider: null, model: null, endpointHost: null,
      baseCommit: null, targetCommit: null, worktreePath: tree, prompt: "Original",
      contextSummary: [], responseText: null, status: "completed", errorCode: null, errorMessage: null,
      startedAt: "2026-01-01", completedAt: "2026-01-02",
    };
    links[run.id] = summary.localSessionId;
    linkedRuns = [run];
    if (available) await saveAgentTask({
      id: taskId, repoKey: originalScope, title: "Migrate", goal: "Task goal from main",
      acceptanceCriteria: "Verify the original schema", interactionMode: "review",
      stage: "review", revision: 2, deviceWorktreePath: tree, baseCommit: "b-base", targetCommit: "b-base",
      isWorktreeSnapshot: false, diffFingerprint: "b-tree", contextPaths: [], createdAt: run.startedAt, updatedAt: run.startedAt,
    });
    render(workspace(project(tree, tree), client()));
    fireEvent.click(await screen.findByRole("button", { name: "Ungrouped conversations" }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    const composer = await screen.findByPlaceholderText(/Message Codex/);
    fireEvent.change(composer, { target: { value: "Continue existing task" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    if (available) {
      await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledWith(expect.objectContaining({
        cliSandbox: "plan_readonly",
        worktreePath: cwd, nativeSession: { projectPath: tree, localSessionId: summary.localSessionId },
      })));
      expect(vi.mocked(runAgentCliTurn).mock.calls[0][0].prompt).toContain("Verify the original schema");
      expect(computeWorkspaceDiffFingerprint).toHaveBeenCalledWith(tree);
    } else {
      await waitFor(() => expect(screen.getAllByText(/The original task is unavailable/).length).toBeGreaterThan(0));
      await waitFor(() => expect(composer).toHaveValue("Continue existing task"));
      expect(runAgentCliTurn).not.toHaveBeenCalled();
    }
  });

  it("opens the original comparison from linked B, preserving the cleaned result as a summary", async () => {
    discoverable = [];
    const candidate = { ...summary, roleId: "cmp-a", compareRunId: "board", source: "nodal" } as const;
    rows = [candidate];
    linkedBoards = [{
      id: "board", repoKey: "original-project", prompt: "Compare migration approaches", baseBranch: "main",
      baseCommitSha: "b123", selectedWinnerId: null, createdAt: "2026-01-01", updatedAt: "2026-01-02",
      candidates: [
        { id: "a", agentId: "author", label: "First approach", tool: "codex", model: null, sessionId: "cmp-a",
          worktreePath: tree, worktreeName: "B", branch: "B" },
        { id: "b", agentId: "critic", label: "Earlier approach", tool: "claude_code", model: null, sessionId: "cmp-b",
          worktreePath: "/deleted", worktreeName: "old", branch: "old", cleaned: true,
          lastDiff: { changedFiles: 1, additions: 22, deletions: 2, headCommit: "deadbeef", commitsAhead: 1 } },
      ],
    }];
    render(workspace(project(tree, tree), client()));
    fireEvent.click(await screen.findByRole("button", { name: "Compare runs" }));
    fireEvent.click(await screen.findByRole("tab", { name: /Compare migration approaches/ }));
    expect(screen.queryByRole("tab", { name: /Migration conversation/ })).toBeNull();
    expect(await screen.findByText("1 files · +22 / -2")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Session" }));
    expect(await screen.findByText("Read-only preview")).toBeVisible();
    expect(invoke).toHaveBeenCalledWith("list_local_agent_sessions", {
      projectRoot: tree, filter: { compareRunId: "board", roleId: candidate.roleId }, offset: 0,
    });
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("keeps a viewed page offline and distinguishes a discovered-only summary without starting a reader", async () => {
    const query = client();
    const code = project(tree);
    const view = render(workspace(code, query));
    fireEvent.click(await screen.findByRole("button", { name: "Ungrouped conversations" }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    expect(await screen.findByText("Answer 1")).toBeVisible();
    vi.mocked(invoke).mockClear();
    view.rerender(workspace(code, query, vi.fn(), true));
    expect(await screen.findByText("Showing locally available messages.")).toBeVisible();
    expect(screen.getByText("Answer 1")).toBeVisible();
    fireEvent.click(await screen.findByRole("tab", { name: /Unviewed conversation/ }));
    expect(await screen.findByText(/Only the summary is available/)).toBeVisible();
    expect(screen.queryByText("Answer 1")).toBeNull();
    expect(screen.getByRole("button", { name: "Continue this conversation" })).toBeDisabled();
    expect(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)).not.toContain("read_codex_session_page");
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("retains locally readable text when the installed history reader fails", async () => {
    const query = client();
    const code = project(tree);
    render(workspace(code, query));
    fireEvent.click(await screen.findByRole("button", { name: "Ungrouped conversations" }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    expect(await screen.findByText("Answer 1")).toBeVisible();
    readerError = "tool_not_found::Codex was removed";
    const preview = screen.getByRole("region", { name: "Conversations" });
    fireEvent.click(within(preview).getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText(/Showing locally available messages.*Native conversation history couldn’t be loaded/)).toBeVisible();
    expect(screen.queryByText(/tool_not_found::/)).not.toBeInTheDocument();
    expect(screen.getByText("Answer 1")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: /Unviewed conversation/ }));
    expect(await screen.findByText(/Only the summary is available.*Native conversation history couldn’t be loaded/)).toBeVisible();
    expect(screen.queryByText("Answer 1")).toBeNull();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("keeps saved conversations usable while Codex discovery is unavailable and retries from the sidebar", async () => {
    rows = [summary];
    discoveryError = "reader_unavailable::Codex timed out during thread/list.";
    render(workspace(project(tree), client()));
    expect(await screen.findByText("Native conversation history couldn’t be loaded. Use Refresh to try again.")).toBeVisible();
    expect(screen.queryByText(/thread\/list/)).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Ungrouped conversations" }));
    expect(screen.getByRole("tab", { name: /Migration conversation/ })).toBeVisible();
    discoveryError = null;
    fireEvent.click(screen.getByRole("button", { name: "Refresh conversations" }));
    await waitFor(() => expect(screen.queryByText(/Native conversation history couldn’t be loaded/)).not.toBeInTheDocument());
    expect(screen.getByRole("tab", { name: /Migration conversation/ })).toBeVisible();
  });

  it("hands Codex resume to a directly spawned PTY once and preserves shell-backed startup", async () => {
    const spawn = vi.fn<TerminalPlatform["spawn"]>()
      .mockResolvedValueOnce({ sessionId: "bound", initialCwd: cwd, shellName: "codex", agentStarted: true })
      .mockResolvedValueOnce({ sessionId: "shell", initialCwd: cwd, shellName: "zsh", agentStarted: false });
    const write = vi.fn<TerminalPlatform["write"]>().mockResolvedValue(undefined);
    const kill = vi.fn<TerminalPlatform["kill"]>().mockResolvedValue(undefined);
    const api: TerminalPlatform = {
      spawn, listProfiles: () => Promise.resolve([]), getCwd: () => Promise.resolve(null),
      write, resize: vi.fn().mockResolvedValue(undefined), kill, ack: vi.fn(), openUrl: vi.fn(),
    };
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const runtime = { model: "fixture", reasoningEffort: "high", cliSandbox: "plan_readonly", fastMode: true } as const;
    const nativeSession = { projectPath: main, localSessionId: summary.localSessionId };
    try {
      const view = render(<>
        <AgentSessionTerminal tool="codex" cwd={cwd} visible terminalApi={api} providerSessionId="native-A"
          nativeSession={nativeSession} runtime={runtime} localSessionId={summary.localSessionId} />
        <AgentSessionTerminal tool="claude_code" cwd={cwd} visible terminalApi={api} providerSessionId="native-B" />
      </>);
      await waitFor(() => expect(write).toHaveBeenCalled());
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(spawn.mock.calls[0][0].agent).toEqual(expect.objectContaining({
        tool: "codex", nativeSession, runtime, providerSessionId: "native-A", localSessionId: "local-A",
      }));
      // The shell-backed sibling has reached its deferred launch, so both launch timers have elapsed.
      expect(write.mock.calls.map(([sessionId]) => sessionId)).toEqual(["shell"]);
      view.unmount();
      expect(kill).toHaveBeenCalledWith("bound");
    } finally { vi.unstubAllGlobals(); }
  });

  it("hides disabled submit while running, lets Enter interrupt-and-send on Codex, and lets queued rows interrupt immediately", async () => {
    discoverable = [];
    rows = [{ ...summary, source: "nodal", roleId: "lead" }];
    vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({ headCommit: "b-base", fingerprint: "b-tree", dirtyFiles: [] });
    const cancels: (() => void)[] = [];
    const completes: (() => void)[] = [];
    vi.mocked(runAgentCliTurn).mockImplementation(input => new Promise<AgentCliTurnResult>((resolve, reject) => {
      cancels.push(() => reject(new Error("cancelled::Request cancelled by user.")));
      completes.push(() => resolve({ requestId: input.requestId, providerSessionId: "native-A", content: "Done", exitCode: 0, completedAt: new Date().toISOString() }));
    }));
    render(workspace(project(tree), client()));
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    const input = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: "Initial long turn" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(cancels).toHaveLength(1));

    // Empty composer while running shows Stop only, with no disabled Send / Add to Queue button.
    expect(screen.getByRole("button", { name: "Stop" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add to Queue" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Interrupt & Send" })).not.toBeInTheDocument();

    // Typing reveals compact Stop + Interrupt & Send (default Enter) + dropdown Add to Queue.
    fireEvent.change(input, { target: { value: "Steer direction now" } });
    expect(screen.getByRole("button", { name: "Stop" })).toHaveClass("agents-composer-stop-compact");
    expect(screen.getByRole("button", { name: "Interrupt & Send" })).toBeEnabled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("");

    await act(() => { cancels[0](); return Promise.resolve(); });
    await waitFor(() => expect(cancels).toHaveLength(2));
    expect(input).toHaveValue("");
    expect(vi.mocked(runAgentCliTurn).mock.calls[1][0].prompt).toContain("Steer direction now");

    // Queue a later message with Alt+Enter, then click its inline Interrupt & Send button.
    fireEvent.change(input, { target: { value: "Queued then promoted" } });
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    const queue = screen.getByRole("region", { name: "Queued messages" });
    expect(cancels).toHaveLength(2);
    fireEvent.click(within(queue).getByRole("button", { name: /Interrupt and send Queued then promoted/ }));

    await act(() => { cancels[1](); return Promise.resolve(); });
    await waitFor(() => expect(cancels).toHaveLength(3));
    expect(vi.mocked(runAgentCliTurn).mock.calls[2][0].prompt).toContain("Queued then promoted");
    await act(() => { completes[2](); return Promise.resolve(); });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Queued messages" })).not.toBeInTheDocument());
  });

  it("defaults Enter to Add to Queue on Antigravity while still allowing Alt+Enter interrupt-and-send", async () => {
    discoverable = [];
    const installed = await detectNativeAgentTools();
    vi.mocked(detectNativeAgentTools).mockResolvedValueOnce([
      ...installed,
      { ...installed[0], id: "antigravity", displayName: "Google Antigravity", binaryName: "agy" },
    ]);
    await saveAgentRole({ ...createLeadAgent("repo", "Project lead", "Check the project", "antigravity"),
      runtime: { cliSandbox: "workspace_write" } });
    rows = [{ ...summary, engine: "antigravity", source: "nodal", roleId: "lead" }];
    vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValue({ headCommit: "b-base", fingerprint: "b-tree", dirtyFiles: [] });
    const cancels: (() => void)[] = [];
    const completes: (() => void)[] = [];
    vi.mocked(runAgentCliTurn).mockImplementation(input => new Promise<AgentCliTurnResult>((resolve, reject) => {
      cancels.push(() => reject(new Error("cancelled::Request cancelled by user.")));
      completes.push(() => resolve({ requestId: input.requestId, providerSessionId: "native-A", content: "Done", exitCode: 0, completedAt: new Date().toISOString() }));
    }));
    render(workspace(project(tree), client()));
    fireEvent.click(await screen.findByRole("button", { name: /Project lead.*AGY/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    const input = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: "First Antigravity turn" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(cancels).toHaveLength(1));

    // Antigravity primary action on Enter is Add to Queue.
    fireEvent.change(input, { target: { value: "Wait for Antigravity" } });
    expect(screen.getByRole("button", { name: "Add to Queue" })).toBeEnabled();
    fireEvent.keyDown(input, { key: "Enter" });
    const queue = screen.getByRole("region", { name: "Queued messages" });
    expect(within(queue).getByText("Wait for Antigravity")).toBeVisible();
    expect(cancels).toHaveLength(1);

    // Alt+Enter on Antigravity still interrupts and prioritizes ahead of the queued message.
    fireEvent.change(input, { target: { value: "Urgent redirect" } });
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    await act(() => { cancels[0](); return Promise.resolve(); });
    await waitFor(() => expect(cancels).toHaveLength(2));
    expect(vi.mocked(runAgentCliTurn).mock.calls[1][0].prompt).toContain("Urgent redirect");
    await act(() => { completes[1](); return Promise.resolve(); });
    await waitFor(() => expect(cancels).toHaveLength(3));
    expect(vi.mocked(runAgentCliTurn).mock.calls[2][0].prompt).toContain("Wait for Antigravity");
    await act(() => { completes[2](); return Promise.resolve(); });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Queued messages" })).not.toBeInTheDocument());
  });

  // Explicit benchmark. Measures React mount to DOM content on a warm QueryClient in jsdom,
  // excluding WebView paint, disk and the native CLI (measured by verify_native_codex.py).
  it.runIf(process.env.NODAL_BENCH_NATIVE_UI === "1")("measures warm first screen and recent history P95", async () => {
    discoverable = [];
    for (const [name, summaryCount, turnCount] of [
      ["empty", 0, 0], ["1000-summaries", 1000, 1], ["long-200-turns", 1, 200],
    ] as const) {
      rows = Array.from({ length: summaryCount }, (_, i) => ({
        ...summary, localSessionId: "row-" + i, providerSessionId: "native-" + i,
        title: "Cached conversation " + i, updatedAt: summary.updatedAt - i,
      }));
      turns = Array.from({ length: turnCount }, (_, i) => turn(i + 1));
      const code = project(tree);
      const query = client();
      const lists: number[] = [];
      const histories: number[] = [];
      // Cycle zero warms metadata, the first 50 summaries and the most recent 12 turns.
      for (let cycle = 0; cycle <= 20; cycle++) {
        const start = performance.now();
        const view = render(workspace(code, query));
        const roster = await view.findByRole("list", { name: "Project Agent Roster" });
        await within(roster).findByRole("button", { name: /Taoist Brows.*Lead Agent/ });
        if (cycle) lists.push(performance.now() - start);
        if (turnCount) {
          fireEvent.click(await view.findByRole("button", { name: "Ungrouped conversations" }));
          const list = await view.findByRole("tablist", { name: "Conversations" });
          await waitFor(() => expect(within(list).getAllByRole("tab")).toHaveLength(Math.min(50, summaryCount)), { interval: 5 });
          const first = within(list).getAllByRole("tab")[0];
          const clicked = performance.now();
          fireEvent.click(first);
          expect(await view.findByText("Answer " + turnCount)).toBeVisible();
          if (cycle) histories.push(performance.now() - clicked);
        }
        view.unmount();
      }
      const p95 = (samples: number[]) => samples.length
        ? samples.sort((a, b) => a - b)[Math.ceil(0.95 * samples.length) - 1].toFixed(1) : "n/a";
      process.stdout.write(`${name}: warm list P95 ${p95(lists)} ms, history P95 ${p95(histories)} ms (20 runs)\n`);
      query.clear();
    }
  }, 120_000);
});
