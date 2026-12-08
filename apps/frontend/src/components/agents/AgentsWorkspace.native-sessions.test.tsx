import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { detectNativeAgentTools } from "../../platform/agent-tools";
import { invoke } from "../../platform/desktop-invoke";
import { computeWorkspaceDiffFingerprint, runAgentCliTurn } from "../../platform/agent-cli-driver";
import type { CodeReviewPlatform } from "../../platform/code-review";
import type { TerminalPlatform } from "../../platform/terminal";
import type { LocalAgentSession, LocalAgentSessionInput } from "../../platform/local-agent-sessions";
import type { AgentRunRecord } from "../code-view/agents/agent-types";
import { createLeadAgent, createSpecialistAgent, listAgentRoles, resetInMemoryAgentStoreForTests, saveAgentRole, saveAgentTask } from "../code-view/agents/agent-storage";
import { AgentsWorkspace } from "./AgentsWorkspace";
import type { CompareRunRecord } from "./compare/compare-run";
import { AgentSessionTerminal } from "./AgentSessionTerminal";
import type { CodexPreviewTurn } from "./native-codex-reader";

vi.mock("../../platform/desktop-invoke", () => ({ invoke: vi.fn() }));
vi.mock("../../platform/agent-cli-driver", async (original) => ({
  ...await original<typeof import("../../platform/agent-cli-driver")>(), runAgentCliTurn: vi.fn(),
  computeWorkspaceDiffFingerprint: vi.fn().mockResolvedValue({ headCommit: "b-base", fingerprint: "b-tree", dirtyFiles: [] }),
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

function turn(n: number): CodexPreviewTurn {
  return { id: "turn-" + n, items: [
    { id: "question-" + n, role: "user", text: "Question " + n },
    { id: "answer-" + n, role: "assistant", text: "Answer " + n },
  ] };
}

function project(activeTree = main, savedRoot = main): CodeReviewPlatform {
  const current = { id: "code", savedProjectId: "saved", key: "repo", name: "Project", git: "ready" as const, baseline: "123456" };
  return {
    current: () => Promise.resolve(current),
    choose: () => Promise.resolve(null),
    changes: vi.fn().mockResolvedValue({ files: [], limited: false, git: {
      head: current.baseline, branch: activeTree === main ? "main" : "B",
      worktrees: [main, tree].map(path => ({ path, branch: path === main ? "main" : "B", current: path === activeTree, main: path === main })),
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
let turns: CodexPreviewTurn[];
let readerError: string | null;
let discoverable: LocalAgentSession[];
let bookmarks: Map<string, string>;

function transport() {
  vi.mocked(invoke).mockImplementation(async (command, rawArgs) => {
    await Promise.resolve(); // The transport always replies on a later microtask.
    const args = rawArgs as Record<string, unknown> | undefined;
    switch (command) {
      case "discover_codex_sessions":
        return { nextCursor: null, sessions: discoverable.map(s => ({ ...s, updatedAt: new Date(s.updatedAt).toISOString() })) };
      case "list_local_agent_sessions": {
        const filter = args?.worktreePath;
        const scope = args?.filter as { compareRunId?: string; roleId?: string; taskId?: string } | undefined;
        const offset = Number(args?.offset ?? 0);
        return rows.filter(s => (!filter || s.worktreePath === filter) && (!scope?.compareRunId || s.compareRunId === scope.compareRunId)
          && (!scope?.roleId || s.roleId === scope.roleId) && (!scope?.taskId || s.taskId === scope.taskId)).slice(offset, offset + 50);
      }
      case "list_local_session_run_links": return { ...links };
      case "list_local_session_runs": return linkedRuns.filter(run => links[run.id] === args?.localSessionId).map(run => JSON.stringify(run));
      case "get_legacy_session_engines": return [];
      case "list_linked_comparisons": return linkedBoards.map(board => JSON.stringify(board));
      case "read_local_session_cursor": return bookmarks.get(String(args?.localSessionId)) ?? null;
      case "save_local_session_cursor": {
        const key = String(args?.localSessionId);
        if (typeof args?.cursor === "string") bookmarks.set(key, args.cursor);
        else bookmarks.delete(key);
        return;
      }
      case "read_codex_session_page": {
        if (readerError) throw new Error(readerError);
        const before = args?.cursor == null ? turns.length : Number(args.cursor);
        const start = Math.max(0, before - 12);
        return { turns: turns.slice(start, before), nextCursor: start ? String(start) : null };
      }
      case "save_local_agent_sessions": {
        const inputs = args?.inputs as LocalAgentSessionInput[];
        return inputs.map(input => {
          const prior = rows.find(s => s.providerSessionId === input.providerSessionId);
          const seed = input.providerSessionId === unviewed.providerSessionId ? unviewed : summary;
          const saved: LocalAgentSession = { ...seed, ...prior, ...input,
            profile: input.profile ?? seed.profile, localSessionId: prior?.localSessionId ?? seed.localSessionId };
          rows = [...rows.filter(s => s.localSessionId !== saved.localSessionId), saved];
          if (input.runId) links[input.runId] = saved.localSessionId;
          return saved;
        });
      }
      case "validate_local_session_execution": return rows.find(s => s.localSessionId === args?.localSessionId);
      case "validate_codex_session_execution":
      case "snapshot_legacy_agent_sessions":
      case "claim_legacy_agent_sessions":
      case "migrate_local_agent_runs": return;
      default: throw new Error("Unexpected desktop IPC " + command);
    }
  });
}

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });

function workspace(codeReview: CodeReviewPlatform, queryClient: QueryClient, onOpen = vi.fn(), offlineMode = false) {
  return <QueryClientProvider client={queryClient}>
    <AgentsWorkspace nativeSessionsEnabled codeReview={codeReview} offlineMode={offlineMode}
      managedWorktrees={[]} onOpenWorktreeChanges={onOpen} />
  </QueryClientProvider>;
}

function changeScope() {
  fireEvent.change(screen.getByRole("combobox", { name: "Worktree scope" }), { target: { value: "all" } });
}

describe("project-native Codex conversations", () => {
  beforeEach(() => {
    resetInMemoryAgentStoreForTests();
    localStorage.clear();
    vi.clearAllMocks();
    rows = [];
    discoverable = [summary, unviewed];
    links = {};
    linkedRuns = [];
    linkedBoards = [];
    bookmarks = new Map();
    turns = [turn(1)];
    readerError = null;
    transport();
    vi.mocked(runAgentCliTurn).mockImplementation(async input => {
      await Promise.resolve();
      turns.push(turn(2));
      return { requestId: input.requestId, providerSessionId: "native-A", content: "Answer 2", exitCode: 0, completedAt: new Date().toISOString() };
    });
  });

  it("discovers another worktree, previews, resumes in the original subdirectory and opens the right diff", async () => {
    const open = vi.fn();
    render(workspace(project(), client(), open));
    await screen.findByRole("combobox", { name: "Worktree scope" });
    await waitFor(() => expect(rows).toHaveLength(2));
    expect(screen.queryByRole("tab", { name: /Migration conversation/ })).toBeNull();
    changeScope();
    fireEvent.click(await screen.findByRole("button", { name: "Other project conversations" }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    expect(await screen.findByText("Read-only preview")).toBeVisible();
    expect(await screen.findByText("Answer 1")).toBeVisible();
    expect(screen.getByPlaceholderText(/Message Codex/)).not.toBeVisible();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "View changes in Code" }));
    expect(open).toHaveBeenCalledWith(tree, "local");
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
    const preview = screen.getByRole("region", { name: "Conversations" });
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
    const lead = await within(roster).findByRole("button", { name: /Project lead.*Plan and delegate.*lead-model/ });
    const worker = await within(roster).findByRole("button", { name: /Schema reviewer.*Check migration safety.*review-model/ });
    expect(within(roster).getAllByRole("button")[0]).toBe(lead);
    expect(lead).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("tab", { name: /Migration conversation/ })).toBeNull();
    fireEvent.click(lead);
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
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
    await send(/Message Claude/, "Inspect the change");
    await waitFor(() => expect(runAgentCliTurn).toHaveBeenCalledTimes(2));
    const workerTurn = vi.mocked(runAgentCliTurn).mock.calls[1][0];
    expect(workerTurn).toMatchObject({ tool: "claude_code", model: "review-model", providerSessionId: "native-Z", orchestration: null });
    expect(workerTurn.prompt).toContain("Check migration safety");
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
    fireEvent.click(role);
    expect(screen.queryByRole("tab", { name: /Migration conversation/ })).toBeNull();
  });

  it("keeps drafts and orchestration identities separate for two conversations using the same lead and worktree", async () => {
    rows = [summary, unviewed].map(session => ({ ...session, source: "nodal", roleId: "lead" }));
    discoverable = [];
    render(workspace(project(tree), client()));
    fireEvent.click(await screen.findByRole("button", { name: /Taoist Brows.*Lead Agent/ }));
    const first = await screen.findByRole("tab", { name: /Migration conversation/ });
    const second = await screen.findByRole("tab", { name: /Unviewed conversation/ });
    fireEvent.click(first);
    const input = () => screen.getByPlaceholderText(/Message Codex/);
    fireEvent.change(input(), { target: { value: "Draft for A" } });
    fireEvent.click(second);
    expect(input()).toHaveValue("");
    fireEvent.change(input(), { target: { value: "Draft for Z" } });
    fireEvent.click(first);
    expect(input()).toHaveValue("Draft for A");
    expect(runAgentCliTurn).not.toHaveBeenCalled();
    for (const [id, title] of [["local-A", /Migration conversation/], ["local-Z", /Unviewed conversation/]] as const) {
      fireEvent.click(await screen.findByRole("tab", { name: title }));
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(vi.mocked(runAgentCliTurn).mock.calls.at(-1)?.[0].orchestration)
        .toMatchObject({ leadRoleId: "lead", leadSessionId: id }));
    }
  });

  it("restores the last history page after reopening without starting a turn", async () => {
    turns = Array.from({ length: 26 }, (_, i) => turn(i + 1));
    const open = () => render(workspace(project(tree), client()));
    const initial = open();
    fireEvent.click(await screen.findByRole("button", { name: "Other project conversations" }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Earlier messages" }));
    expect(await screen.findByText("Answer 3")).toBeVisible();
    expect(bookmarks.get("local-A")).toBe("14");
    initial.unmount();
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Other project conversations" }));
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
    fireEvent.click(await screen.findByRole("button", { name: "Other project conversations" }));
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
    fireEvent.click(await screen.findByRole("button", { name: "Other project conversations" }));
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
    fireEvent.click(await screen.findByRole("button", { name: "Other project conversations" }));
    fireEvent.click(await screen.findByRole("tab", { name: /Migration conversation/ }));
    expect(await screen.findByText("Answer 1")).toBeVisible();
    readerError = "tool_not_found::Codex was removed";
    const preview = screen.getByRole("region", { name: "Conversations" });
    fireEvent.click(within(preview).getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText(/Showing locally available messages.*Codex was removed/)).toBeVisible();
    expect(screen.getByText("Answer 1")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: /Unviewed conversation/ }));
    expect(await screen.findByText(/Only the summary is available.*Codex was removed/)).toBeVisible();
    expect(screen.queryByText("Answer 1")).toBeNull();
    expect(runAgentCliTurn).not.toHaveBeenCalled();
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
          fireEvent.click(await view.findByRole("button", { name: "Other project conversations" }));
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
