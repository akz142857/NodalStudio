import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSnapshot, SemanticBundle } from "../../platform/types";
import { resetInMemoryAgentStoreForTests } from "../code-view/agents/agent-storage";
import { buildInteractiveCliCommand } from "./agent-cli-command";
import { AgentsWorkspace, type AgentPromptRequest } from "./AgentsWorkspace";

const mockSnapshot: DatabaseSnapshot = {
  id: "snap-1",
  sourceId: "src-1",
  capturedAt: "2026-12-01T00:00:00Z",
  fingerprint: "fp-1",
  database: {
    name: "opsique_harness",
    databaseType: "postgreSql",
    version: "16.4",
  },
  schemas: [
    {
      name: "public",
      views: [],
      enums: [],
      tables: [
        {
          key: { kind: "table", schema: "public", name: "orders" },
          tableKind: "ordinary",
          comment: "Order table",
          primaryKey: { name: "orders_pkey", columns: ["id"] },
          foreignKeys: [],
          indexes: [],
          constraints: [],
          columns: [
            {
              name: "id",
              ordinalPosition: 1,
              formattedType: "uuid",
              typeSchema: "pg_catalog",
              typeName: "uuid",
              nullable: false,
              defaultValue: null,
              identity: null,
              generated: false,
              comment: null,
            },
          ],
        },
      ],
    },
  ],
};

const mockSemantics: SemanticBundle = {
  annotations: [],
  orphanedAnnotations: [],
  domainGroups: [],
  savedViews: [],
  layout: null,
  logicalRelationships: [],
  ignoredRelationshipInferences: [],
};

function renderWorkspace(props?: {
  sidebarOpen?: boolean;
  contextDockOpen?: boolean;
  promptRequest?: AgentPromptRequest;
  onConsumePromptRequest?: (id: number) => void;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AgentsWorkspace
        snapshot={mockSnapshot}
        semantics={mockSemantics}
        ontologyDefinitions={[]}
        sidebarOpen={props?.sidebarOpen ?? true}
        contextDockOpen={props?.contextDockOpen ?? true}
        promptRequest={props?.promptRequest}
        onConsumePromptRequest={props?.onConsumePromptRequest}
        onOpenModelSettings={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

describe("AgentsWorkspace Agent Roster", () => {
  beforeEach(() => {
    resetInMemoryAgentStoreForTests();
    localStorage.clear();
  });

  it("creates a new agent in 1 click, filters by search, keeps toolbar free of handoff clutter, and mounts DB context", async () => {
    renderWorkspace();

    // Default sidebar view opens directly on the Agent Roster with 1 Lead Agent
    const rosterList = screen.getByRole("tablist", { name: "Project Agent Roster" });
    expect(rosterList.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(screen.getByRole("tab", { name: /Lead Agent/ })).toBeTruthy();

    // Top toolbar no longer has the clunky Handoff button
    expect(screen.queryByRole("button", { name: "Handoff" })).toBeNull();

    // Clicking the toolbar engine pill opens the 2x2 engine card popover directly
    fireEvent.click(screen.getByRole("button", { name: /Engine: Codex/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Google Antigravity/ }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Engine: Google Antigravity/ })).toBeTruthy();
    });

    // 1-click "+" immediately creates a New Agent with zero modal friction
    fireEvent.click(screen.getByRole("button", { name: "Add Agent" }));

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /New Agent/ })).toBeTruthy();
    });

    // Search filters the roster
    fireEvent.click(screen.getByRole("button", { name: "Search agents" }));
    const searchInput = screen.getByRole("searchbox", { name: "Search agents" });
    fireEvent.change(searchInput, { target: { value: "New Agent" } });
    expect(rosterList.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(screen.getByRole("tab", { name: /New Agent/ })).toBeTruthy();
    fireEvent.change(searchInput, { target: { value: "" } });
    expect(rosterList.querySelectorAll('[role="tab"]')).toHaveLength(2);

    // Right Context Dock shows connected DB and lets user opt-in to mount a table
    expect(screen.getByLabelText("Shared Context Dock")).toBeTruthy();
    expect(screen.getByText("opsique_harness")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("public.orders"));
    const virtualRelCheckbox = screen.getByLabelText("Include related virtual relationships");
    fireEvent.click(virtualRelCheckbox);
    expect(virtualRelCheckbox).not.toBeChecked();

    await waitFor(() => {
      expect(screen.getByText(/202 \/ 12,000 chars/)).toBeTruthy();
    });
  });

  it("opens the profile sheet from the toolbar identity button, randomizes avatar in 1 click, and selects engine directly", async () => {
    renderWorkspace();

    // Click toolbar identity button directly (no hunting for "..." menu)
    fireEvent.click(screen.getByRole("button", { name: /Edit Profile: Lead Agent/ }));

    // Pure 1-click randomize via large hero portrait — no cluttered gallery grid
    expect(screen.queryByRole("radiogroup", { name: "Change Avatar" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change Avatar" }));

    // Direct-select engine card grid
    fireEvent.click(screen.getByRole("radio", { name: /Claude Code/ }));

    const nameInput = screen.getByPlaceholderText(/Schema Migration Reviewer/i);
    fireEvent.change(nameInput, { target: { value: "Tomi" } });
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => {
      const updatedTab = screen.getByRole("tab", { name: /Tomi/ });
      expect(updatedTab).toBeTruthy();
      expect(screen.getByRole("tab", { name: /Claude/ })).toBeTruthy();
      expect(updatedTab.querySelector(".agent-avatar-img")).toBeTruthy();
    });
  });

  it("rolls through animated preview portraits and surprises with a hidden legend when clicking Change Avatar", async () => {
    renderWorkspace();

    fireEvent.click(screen.getByRole("button", { name: /Edit Profile: Lead Agent/ }));

    const changeAvatarBtn = screen.getByRole("button", { name: "Change Avatar" });
    // First click immediately begins the slot-reel animation
    fireEvent.click(changeAvatarBtn);
    expect(changeAvatarBtn).toHaveAttribute("data-rolling", "true");

    // 3 more clicks trigger the guaranteed hidden legend drop (4th roll) and settle cleanly
    fireEvent.click(changeAvatarBtn);
    fireEvent.click(changeAvatarBtn);
    fireEvent.click(changeAvatarBtn);

    await waitFor(() => {
      expect(changeAvatarBtn).toHaveAttribute("data-rolling", "false");
    }, { timeout: 2000 });

    // Confirming saves the chosen hidden legend (or whichever roll hit a hidden legend)
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => {
      const leadTab = screen.getByRole("tab", { name: /Lead Agent/ });
      expect(leadTab.querySelector(".agent-avatar-img")).toBeTruthy();
    });
  });

  it("hides left sidebar and right context dock when controlled off by global header toggles", () => {
    renderWorkspace({ sidebarOpen: false, contextDockOpen: false });
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.queryByLabelText("Shared Context Dock")).toBeNull();
  });

  it("consumes cross-mode promptRequest into the composer, auto-mounts tables, and switches right inspector tabs", async () => {
    const onConsumePromptRequest = vi.fn();
    renderWorkspace({
      promptRequest: {
        id: 7,
        source: "model",
        prompt: "Analyze public.orders schema",
        mountTableIds: ["public.orders"],
        notice: "Mounted 1 table(s) and sent to Agent.",
      },
      onConsumePromptRequest,
    });

    await waitFor(() => {
      expect(onConsumePromptRequest).toHaveBeenCalledWith(7);
    });
    expect(screen.getByText("Mounted 1 table(s) and sent to Agent.")).toBeTruthy();
    expect(screen.getByLabelText("public.orders")).toBeChecked();

    // Right inspector switches between Context, Artifacts, and Changes tabs cleanly
    fireEvent.click(screen.getByRole("tab", { name: "Artifacts" }));
    expect(screen.getByText(/Files, database tables, SQL snippets/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Changes" }));
    expect(screen.getByText("Workspace Changes")).toBeTruthy();
  });

  it("builds safe interactive CLI resume commands for shared chat/terminal sessions", () => {
    expect(buildInteractiveCliCommand("codex", "019abc-def")).toBe("codex resume 019abc-def");
    expect(buildInteractiveCliCommand("claude_code", "sess_123")).toBe("claude --resume sess_123");
    expect(buildInteractiveCliCommand("opencode", "oc-99")).toBe("opencode --session oc-99");
    expect(buildInteractiveCliCommand("antigravity", "conv.42")).toBe("agy --resume conv.42");
    expect(buildInteractiveCliCommand("codex", null)).toBe("codex");
    // Unsafe characters or leading dashes fall back to bare command
    expect(buildInteractiveCliCommand("codex", "abc; rm -rf /")).toBe("codex");
    expect(buildInteractiveCliCommand("claude_code", "--evil")).toBe("claude");
  });
});
