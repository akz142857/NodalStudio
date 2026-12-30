import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentPresenceStore,
  sortPresenceMembers,
  type AgentPresenceActions,
  type AgentPresenceMember,
} from "./agent-presence-store";
import { TopbarAgentHub } from "./TopbarAgentHub";
import { buildManagedWorktreeItems } from "./managed-worktree-items";

function renderHub(props: Parameters<typeof TopbarAgentHub>[0]) {
  return render(<TopbarAgentHub {...props} />);
}

describe("TopbarAgentHub & agent-presence-store", () => {
  it("opens on mouse hover, tolerates the gap and closes after leaving the whole hub", () => {
    vi.useFakeTimers();
    try {
      const refresh = vi.fn();
      renderHub({ store: createAgentPresenceStore(), inAgentsMode: true, onOpenAgentsWorkspace: vi.fn(), onRefreshWorktrees: refresh });
      const trigger = screen.getByRole("button", { name: "Active agents squad" });
      const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
      fireEvent.pointerOver(trigger, { pointerType: "mouse" });
      fireEvent.pointerOut(trigger, { pointerType: "mouse" });
      advance(300);
      expect(refresh).not.toHaveBeenCalled();
      fireEvent.pointerOver(trigger, { pointerType: "mouse" });
      advance(150);
      const panel = screen.getByRole("dialog");
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      fireEvent.pointerDown(trigger, { pointerType: "mouse" });
      fireEvent.click(trigger, { detail: 1 });
      fireEvent.pointerOut(trigger, { pointerType: "mouse" });
      advance(100);
      fireEvent.pointerOver(panel, { pointerType: "mouse" });
      advance(300);
      expect(panel).toBeVisible();
      expect(refresh).toHaveBeenCalledOnce();
      fireEvent.pointerOut(panel, { pointerType: "mouse" });
      advance(300);
      expect(panel).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a focused prompt open and ignores touch hover", () => {
    vi.useFakeTimers();
    try {
      renderHub({ store: createAgentPresenceStore(), inAgentsMode: false, onOpenAgentsWorkspace: vi.fn() });
      const trigger = screen.getByRole("button", { name: "Active agents squad" });
      fireEvent.pointerOver(trigger, { pointerType: "touch" });
      act(() => { vi.advanceTimersByTime(300); });
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.pointerOver(trigger, { pointerType: "mouse" });
      act(() => { vi.advanceTimersByTime(300); });
      const prompt = screen.getByRole("textbox");
      prompt.focus();
      fireEvent.pointerOut(prompt, { pointerType: "mouse" });
      act(() => { vi.advanceTimersByTime(300); });
      expect(prompt).toHaveFocus();
      fireEvent.keyDown(prompt, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(trigger).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it("prioritizes needs_attention > error > running > unread > idle members", () => {
    const base: Omit<AgentPresenceMember, "id" | "status" | "isLead"> = {
      repoKey: "repo",
      label: "Agent",
      portraitId: "taoist-brows",
      pinned: false,
      tool: "codex",
      toolLabel: "Codex",
      modelLabel: "GPT-5.4",
      effortLabel: "High",
      fastMode: false,
      statusSnippet: null,
      activeRequestId: null,
    };
    const sorted = sortPresenceMembers([
      { ...base, id: "idle", status: "idle", isLead: true },
      { ...base, id: "unread", status: "unread", isLead: false },
      { ...base, id: "running", status: "running", isLead: false },
      { ...base, id: "failed", status: "error", isLead: false },
      { ...base, id: "approval", status: "needs_attention", isLead: false },
    ]);
    expect(sorted.map((m) => m.id)).toEqual(["approval", "failed", "running", "unread", "idle"]);
  });

  it("highlights error urgency above running and exposes ready-to-review diff jumps", () => {
    const store = createAgentPresenceStore();
    const openRunDiff = vi.fn();
    store.getState().setActions({ openRunDiff });
    store.getState().setSnapshot({
      members: [],
      pendingDecisions: [],
      reviewItems: [
        {
          runId: "run_1",
          roleId: "dev",
          roleLabel: "Builder",
          worktreePath: "/tmp/wt-fix",
          changedCount: 3,
          summary: "Fix failing unit tests",
        },
      ],
      activeRoleId: null,
      runningCount: 1,
      pendingDecisionCount: 0,
      unreadCount: 0,
      errorCount: 1,
    });

    const view = renderHub({
      store,
      inAgentsMode: false,
      compact: false,
      onOpenAgentsWorkspace: vi.fn(),
    });
    const trigger = screen.getByRole("button", { name: "Active agents squad" });
    expect(trigger).toHaveAttribute("data-urgency", "error");
    expect(trigger.textContent).toContain("1 failed");

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Inspect Diff" }));
    expect(openRunDiff).toHaveBeenCalledWith(expect.objectContaining({
      runId: "run_1",
      worktreePath: "/tmp/wt-fix",
    }));

    // When errors clear, review urgency surfaces above running.
    store.getState().setSnapshot({
      members: [],
      pendingDecisions: [],
      reviewItems: [
        {
          runId: "run_1",
          roleId: "dev",
          roleLabel: "Builder",
          worktreePath: "/tmp/wt-fix",
          changedCount: 3,
          summary: "Fix failing unit tests",
        },
      ],
      activeRoleId: null,
      runningCount: 1,
      pendingDecisionCount: 0,
      unreadCount: 0,
      errorCount: 0,
    });
    view.rerender(<TopbarAgentHub store={store} inAgentsMode={false} compact={false} onOpenAgentsWorkspace={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Active agents squad" })).toHaveAttribute("data-urgency", "review");
  });

  it("shows project decisions once per task alongside the actual running count", () => {
    const store = createAgentPresenceStore();
    const openPipeline = vi.fn();
    store.getState().setActions({ openPipeline });
    store.getState().setSnapshot({
      members: [],
      activeRoleId: null,
      runningCount: 4,
      pendingDecisions: [],
      pendingDecisionCount: 0,
      unreadCount: 0,
      errorCount: 0,
      reviewItems: [{ runId: "write", roleId: "builder", roleLabel: "Builder", worktreePath: "/tmp/task", changedCount: 1, summary: "Unviewed diff" }],
      pipeline: {
        repoKey: "repo", runningCount: 2, decisionIds: [],
        attention: [{
          taskId: "cart", title: "Fix cart",
          reasons: [{ kind: "planApproval", detail: "Approve scope" }, { kind: "question", detail: "Which behavior?" }],
        }],
        worktrees: new Map([["/tmp/task", { taskId: "cart", title: "Fix cart", expectedChanges: true }]]),
      },
    });
    renderHub({
      store, projectRepoKey: "repo", inAgentsMode: false, onOpenAgentsWorkspace: vi.fn(),
      managedWorktrees: [{
        reference: null, agents: [],
        entry: {
          name: "task", path: "/private/tmp/task", branch: null, exists: true, needsAttention: true,
          dirtyFiles: 1, untrackedFiles: 0, unpushedCommits: 0, safeToClean: false,
          activeCliSessions: 0, activeTerminalSessions: 0, blockReasons: ["dirty_files"],
        },
      }],
    });
    const trigger = screen.getByRole("button", { name: "Active agents squad" });
    expect(trigger).toHaveAccessibleDescription(/Needs your input 1.*2 running/);
    fireEvent.click(trigger);
    const taskActions = screen.getByRole("region", { name: "Needs your input 1" });
    expect(within(taskActions).getByText("Approve scope")).toBeVisible();
    expect(within(taskActions).getByText("Which behavior?")).toBeVisible();
    expect(screen.queryByText("Unviewed diff")).toBeNull();
    expect(screen.queryByText(/managed worktree/)).toBeNull();
    fireEvent.click(within(taskActions).getByRole("button", { name: "Resolve · Fix cart" }));
    expect(openPipeline).toHaveBeenCalledWith("cart");
  });

  it("renders approval status, resolves pending decisions in place, and dispatches background prompts without jumping", () => {
    const store = createAgentPresenceStore();
    const resolveDecision = vi.fn();
    const dispatchQuickPrompt = vi.fn<NonNullable<AgentPresenceActions["dispatchQuickPrompt"]>>();
    const cancelTurn = vi.fn();
    const focusAgent = vi.fn();

    store.getState().setActions({
      resolveDecision,
      dispatchQuickPrompt,
      cancelTurn,
      focusAgent,
    });
    store.getState().setSnapshot({
      activeRoleId: "lead",
      runningCount: 1,
      pendingDecisionCount: 1,
      unreadCount: 0,
      errorCount: 0,
      pendingDecisions: [
        {
          decisionId: "dec_1",
          repoKey: "repo_1",
          kind: "plan_approval",
          roleId: "lead",
          roleLabel: "Taoist Brows",
          portraitId: "taoist-brows",
          question: "Approve index migration plan?",
          options: [],
        },
      ],
      members: [
        {
          id: "lead",
          repoKey: "repo_1",
          label: "Taoist Brows",
          portraitId: "taoist-brows",
          isLead: true,
          pinned: true,
          tool: "codex",
          toolLabel: "Codex",
          modelLabel: "GPT-5.4",
          effortLabel: "High",
          fastMode: true,
          status: "needs_attention",
          statusSnippet: "Waiting",
          activeRequestId: null,
        },
        {
          id: "dev",
          repoKey: "repo_1",
          label: "Builder",
          portraitId: "zhang-heng",
          isLead: false,
          pinned: false,
          tool: "claude_code",
          toolLabel: "Claude",
          modelLabel: "Sonnet",
          effortLabel: null,
          fastMode: false,
          status: "running",
          statusSnippet: "Checking tests",
          activeRequestId: "req_42",
        },
      ],
    });

    renderHub({
      store,
      inAgentsMode: false,
      compact: false,
      contextChips: [{ id: "table:orders", label: "Table: public.orders", promptPrefix: "[Context Table: public.orders]" }],
      onOpenAgentsWorkspace: vi.fn(),
    });

    const trigger = screen.getByRole("button", { name: "Active agents squad" });
    expect(trigger).toHaveAttribute("data-urgency", "approval");
    expect(trigger.textContent).toContain("1 approval");

    fireEvent.click(trigger);

    // Block 1: approve pending decision directly in place
    fireEvent.click(screen.getByRole("button", { name: "Approve & continue" }));
    expect(resolveDecision).toHaveBeenCalledWith("dec_1", true, undefined);

    // Block 2: stop running agent directly & switch assign target in one click from squad list
    fireEvent.click(screen.getByRole("button", { name: "Stop: Builder" }));
    expect(cancelTurn).toHaveBeenCalledWith("req_42");

    fireEvent.click(screen.getByRole("button", { name: "Assign: Builder" }));
    expect(screen.getByRole("button", { name: "Assign: Builder" })).toHaveAttribute("aria-pressed", "true");

    // Block 3: quick dispatch with Enter stays on current mode (switchToAgents: false) and targets Builder
    const textarea = screen.getByPlaceholderText(/Run in background/);
    fireEvent.change(textarea, { target: { value: "Review indexes" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(dispatchQuickPrompt.mock.calls[0][0]).toMatchObject({
      roleId: "dev",
      originRepoKey: "repo_1",
      prompt: "[Context Table: public.orders]\n\nReview indexes",
      switchToAgents: false,
    });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Assign: Taoist Brows" }));
    const composer = screen.getByPlaceholderText(/Run in background/);
    fireEvent.change(composer, { target: { value: "Lead draft" } });
    act(() => dispatchQuickPrompt.mock.calls[0][0].onDispatchStatus("failed"));
    expect(composer).toHaveValue("Lead draft");
    fireEvent.click(screen.getByRole("button", { name: "Assign: Builder" }));
    expect(composer).toHaveValue("Review indexes");
  });

  it("restores a quick draft if the queued fallback is rejected after Agents mounts", () => {
    const fallback = vi.fn<NonNullable<Parameters<typeof TopbarAgentHub>[0]["onDispatchFallback"]>>().mockReturnValue(true);
    renderHub({ store: createAgentPresenceStore(), inAgentsMode: false, onOpenAgentsWorkspace: vi.fn(), onDispatchFallback: fallback });
    const trigger = screen.getByRole("button", { name: "Active agents squad" });
    fireEvent.click(trigger);
    const input = screen.getByPlaceholderText(/Run in background/);
    fireEvent.change(input, { target: { value: "Keep this" } });
    fireEvent.keyDown(input, { key: "Enter" });
    act(() => fallback.mock.calls[0][0].onRejected());
    fireEvent.click(trigger);
    expect(screen.getByPlaceholderText(/Run in background/)).toHaveValue("Keep this");
  });

  it("keeps Worktree warnings independent from agent activity and routes each row", () => {
    const store = createAgentPresenceStore();
    store.getState().setSnapshot({
      members: [], pendingDecisions: [], activeRoleId: null, runningCount: 1,
      pendingDecisionCount: 0, unreadCount: 0, errorCount: 0,
    });
    const entries = [293, 297].map((number) => ({
      name: `pr-${number}-review`, path: `/tmp/pr-${number}-review`, branch: null,
      exists: true, dirtyFiles: 0, untrackedFiles: 0, unpushedCommits: 1,
      activeCliSessions: 0, activeTerminalSessions: 0, safeToClean: false, needsAttention: true,
      blockReasons: ["unpushed_commits"],
    }));
    const unrelated = { id: "wrong", repoKey: "another-repo", label: "Outside repo", worktreePath: entries[0].path };
    const reviewingAgent = { id: "review", repoKey: "repo", label: "PR reviewer", worktreePath: "/private/tmp/pr-297-review" };
    const onInspectWorktrees = vi.fn();
    const props = { store, inAgentsMode: false, onOpenAgentsWorkspace: vi.fn(), onInspectWorktrees };
    const view = renderHub({
      ...props,
      managedWorktrees: buildManagedWorktreeItems(entries, "repo", undefined, [unrelated, reviewingAgent]),
    });
    const trigger = screen.getByRole("button", { name: "Active agents squad" });
    expect(trigger).toHaveAttribute("data-urgency", "running");
    expect(trigger).toHaveAccessibleDescription(/2 managed worktree/);
    fireEvent.click(trigger);
    const alerts = screen.getByRole("region", { name: /2 managed worktree/ });
    expect(within(alerts).getByText("No linked agent")).toBeVisible();
    expect(within(alerts).getByText("PR reviewer")).toBeVisible();
    expect(within(alerts).queryByText("Outside repo")).toBeNull();
    fireEvent.click(within(alerts).getByRole("button", { name: "Inspect pr-293-review" }));
    expect(onInspectWorktrees).toHaveBeenLastCalledWith(entries[0].path);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "View all 2" }));
    expect(onInspectWorktrees).toHaveBeenLastCalledWith(null);
    view.rerender(<TopbarAgentHub {...props} managedWorktrees={buildManagedWorktreeItems(entries.slice(1), "repo")} />);
    expect(trigger).toHaveAccessibleDescription(/1 managed worktree/);
    fireEvent.click(trigger);
    expect(screen.getByText("No linked agent")).toBeVisible();
    expect(screen.queryByRole("button", { name: "View all 2" })).toBeNull();
  });

  it("hides duplicate quick-dispatch input when already in Agents mode and avoids an empty popover", () => {
    const store = createAgentPresenceStore();
    const view = renderHub({
      store,
      inAgentsMode: true,
      compact: false,
      onOpenAgentsWorkspace: vi.fn(),
    });
    fireEvent.click(screen.getByRole("button", { name: "Active agents squad" }));
    expect(screen.queryByPlaceholderText(/Run in background/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Agents Workspace" })).toBeNull();
    expect(screen.getByText("Open Agents Workspace to configure your squad.")).toBeVisible();

    const createNewAgent = vi.fn();
    store.getState().setActions({ createNewAgent });
    view.rerender(<TopbarAgentHub store={store} inAgentsMode={true} compact={false} onOpenAgentsWorkspace={vi.fn()} />);
    expect(screen.queryByText("Open Agents Workspace to configure your squad.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New Agent" }));
    expect(createNewAgent).toHaveBeenCalledTimes(1);
  });

  it("hides the Active Squad section unless more than one agent exists while keeping stop control for a single running agent", () => {
    const store = createAgentPresenceStore();
    const createNewAgent = vi.fn();
    const cancelTurn = vi.fn();
    store.getState().setActions({ createNewAgent, cancelTurn });
    const baseMember: AgentPresenceMember = {
      id: "lead",
      repoKey: "repo_1",
      label: "Taoist Brows",
      portraitId: "taoist-brows",
      isLead: true,
      pinned: true,
      tool: "codex",
      toolLabel: "Codex",
      modelLabel: "GPT-5.4",
      effortLabel: "High",
      fastMode: false,
      status: "idle",
      statusSnippet: null,
      activeRequestId: null,
    };

    // 0 members -> squad section hidden
    const view = renderHub({
      store,
      inAgentsMode: false,
      compact: false,
      onOpenAgentsWorkspace: vi.fn(),
    });
    fireEvent.click(screen.getByRole("button", { name: "Active agents squad" }));
    expect(screen.queryByText("Active Squad")).toBeNull();
    expect(screen.getByRole("button", { name: "New Agent" })).toBeVisible();

    // 1 running member -> squad section still hidden, but stop button remains reachable in quick dispatch
    store.getState().setSnapshot({
      members: [{ ...baseMember, status: "running", activeRequestId: "req_solo" }],
      pendingDecisions: [],
      activeRoleId: "lead",
      runningCount: 1,
      pendingDecisionCount: 0,
      unreadCount: 0,
      errorCount: 0,
    });
    view.rerender(<TopbarAgentHub store={store} inAgentsMode={false} compact={false} onOpenAgentsWorkspace={vi.fn()} />);
    expect(screen.queryByText("Active Squad")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop: Taoist Brows" }));
    expect(cancelTurn).toHaveBeenCalledWith("req_solo");

    // 2 members -> squad section shown
    store.getState().setSnapshot({
      members: [
        baseMember,
        { ...baseMember, id: "dev", label: "Builder", isLead: false, pinned: false },
      ],
      pendingDecisions: [],
      activeRoleId: "lead",
      runningCount: 0,
      pendingDecisionCount: 0,
      unreadCount: 0,
      errorCount: 0,
    });
    view.rerender(<TopbarAgentHub store={store} inAgentsMode={false} compact={false} onOpenAgentsWorkspace={vi.fn()} />);
    expect(screen.getByText("Active Squad")).toBeVisible();

    // Pipeline updates keep the same non-collapsible list and a single creation action.
    store.setState({ pipeline: {
      repoKey: "repo_1", runningCount: 0, decisionIds: [], attention: [], worktrees: new Map(),
    } });
    view.rerender(<TopbarAgentHub store={store} inAgentsMode onOpenAgentsWorkspace={vi.fn()} />);
    expect(screen.getByText("Active Squad").closest("details")).toBeNull();
    expect(screen.getByText("Builder")).toBeVisible();
    expect(screen.getByRole("button", { name: "New Agent" })).toBeVisible();
  });
});
