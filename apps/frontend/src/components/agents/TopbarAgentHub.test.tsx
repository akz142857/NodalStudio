import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentPresenceStore,
  sortPresenceMembers,
  type AgentPresenceMember,
} from "./agent-presence-store";
import { TopbarAgentHub } from "./TopbarAgentHub";

function renderHub(props: Parameters<typeof TopbarAgentHub>[0]) {
  return render(<TopbarAgentHub {...props} />);
}

describe("TopbarAgentHub & agent-presence-store", () => {
  it("prioritizes needs_attention > running > error > unread > idle members", () => {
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
      { ...base, id: "approval", status: "needs_attention", isLead: false },
    ]);
    expect(sorted.map((m) => m.id)).toEqual(["approval", "running", "unread", "idle"]);
  });

  it("renders approval status, resolves pending decisions in place, and dispatches background prompts without jumping", () => {
    const store = createAgentPresenceStore();
    const resolveDecision = vi.fn();
    const dispatchQuickPrompt = vi.fn();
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

    // Block 2: stop running agent directly
    fireEvent.click(screen.getByRole("button", { name: "Stop: Builder" }));
    expect(cancelTurn).toHaveBeenCalledWith("req_42");

    // Block 3: quick dispatch with Enter stays on current mode (switchToAgents: false)
    const textarea = screen.getByPlaceholderText(/Run in background/);
    fireEvent.change(textarea, { target: { value: "Review indexes" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(dispatchQuickPrompt).toHaveBeenCalledWith({
      roleId: "lead",
      prompt: "[Context Table: public.orders]\n\nReview indexes",
      switchToAgents: false,
    });
  });

  it("hides duplicate quick-dispatch input when already in Agents mode", () => {
    const store = createAgentPresenceStore();
    renderHub({
      store,
      inAgentsMode: true,
      compact: false,
      onOpenAgentsWorkspace: vi.fn(),
    });
    fireEvent.click(screen.getByRole("button", { name: "Active agents squad" }));
    expect(screen.queryByPlaceholderText(/Run in background/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Agents Workspace" })).toBeNull();
  });
});
