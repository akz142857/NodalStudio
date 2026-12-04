import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeReviewPlatform } from "../../platform/code-review";
import { LocalAdaptationEnabled } from "../../platform/local-adaptation";
import type { DatabaseSnapshot, SemanticBundle } from "../../platform/types";
import { clearWorkingSet, recordWorkingTable } from "../../platform/working-set";
import { objectId } from "../../graph/snapshot-search-index";
import {
  createLeadAgent,
  resetInMemoryAgentStoreForTests,
  saveAgentRole,
} from "../code-view/agents/agent-storage";
import { buildInteractiveCliCommand } from "./agent-cli-command";
import { ALL_AVATAR_PORTRAIT_REGISTRY, HIDDEN_AVATAR_PORTRAIT_REGISTRY } from "./avatar";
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
  codeReview?: CodeReviewPlatform;
  promptRequest?: AgentPromptRequest;
  onConsumePromptRequest?: (id: number) => void;
  localAdaptationEnabled?: boolean;
  historyPreview?: boolean;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <LocalAdaptationEnabled.Provider value={props?.localAdaptationEnabled ?? false}>
      <QueryClientProvider client={queryClient}>
        <AgentsWorkspace
          codeReview={props?.codeReview}
          snapshot={mockSnapshot}
          historyPreview={props?.historyPreview ?? false}
          semantics={mockSemantics}
          ontologyDefinitions={[]}
          sidebarOpen={props?.sidebarOpen ?? true}
          contextDockOpen={props?.contextDockOpen ?? true}
          promptRequest={props?.promptRequest}
          onConsumePromptRequest={props?.onConsumePromptRequest}
          onOpenModelSettings={vi.fn()}
        />
      </QueryClientProvider>
    </LocalAdaptationEnabled.Provider>,
  );
}

describe("AgentsWorkspace Agent Roster", () => {
  beforeEach(() => {
    resetInMemoryAgentStoreForTests();
    clearWorkingSet();
    localStorage.clear();
  });

  it("creates a new agent in 1 click named after its avatar, filters by search, keeps toolbar free of handoff clutter, and mounts DB context", async () => {
    renderWorkspace();

    const allPortraitLabels = new Set(ALL_AVATAR_PORTRAIT_REGISTRY.map((item) => item.label));

    // Default sidebar view opens directly on the Agent Roster with 1 Lead Agent named after its portrait
    const rosterList = screen.getByRole("tablist", { name: "Project Agent Roster" });
    expect(rosterList.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(screen.getByRole("tab", { name: /Taoist Brows/ })).toBeTruthy();

    // Top toolbar no longer has the clunky Handoff button
    expect(screen.queryByRole("button", { name: "Handoff" })).toBeNull();

    // Clicking the toolbar engine pill opens the 2x2 engine card popover directly
    fireEvent.click(screen.getByRole("button", { name: /Engine: Codex/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Google Antigravity/ }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Engine: Google Antigravity/ })).toBeTruthy();
    });

    // 1-click "+" immediately creates a specialist agent named after its rolled portrait
    fireEvent.click(screen.getByRole("button", { name: "Add Agent" }));

    let createdAgentName = "";
    await waitFor(() => {
      const tabs = rosterList.querySelectorAll('[role="tab"]');
      expect(tabs).toHaveLength(2);
      const titleEl = tabs[1]?.querySelector(".agents-workspace-roster-title");
      createdAgentName = titleEl?.textContent?.trim() ?? "";
      expect(allPortraitLabels.has(createdAgentName)).toBe(true);
      expect(createdAgentName).not.toBe("Taoist Brows");
    });

    // Hover pill opens the hanging Staff ID Pass directly in 1 click (no "..." button)
    const passBtn = screen.getByRole("button", { name: `View Agent Pass: ${createdAgentName}` });
    fireEvent.click(passBtn);
    expect(screen.getByRole("dialog", { name: /NODAL STUDIO/ })).toBeTruthy();
    expect(screen.getByLabelText("Name")).not.toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Right-click context menu stays clean & single-level (Pass / Shuffle / Pin / danger Remove)
    fireEvent.contextMenu(screen.getByRole("tab", { name: new RegExp(createdAgentName) }));
    expect(screen.getByRole("menuitem", { name: "View Agent Pass" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Shuffle Avatar" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Pin" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Remove agent" })).toHaveAttribute("data-danger", "true");
    expect(screen.queryByRole("menuitem", { name: "Engine" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // Search filters the roster by portrait name
    fireEvent.click(screen.getByRole("button", { name: "Search agents" }));
    const searchInput = screen.getByRole("searchbox", { name: "Search agents" });
    fireEvent.change(searchInput, { target: { value: createdAgentName } });
    expect(rosterList.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(screen.getByRole("tab", { name: new RegExp(createdAgentName) })).toBeTruthy();
    fireEvent.change(searchInput, { target: { value: "" } });
    expect(rosterList.querySelectorAll('[role="tab"]')).toHaveLength(2);

    // Right Inspector opens on Mission Control by default and switches cleanly to Context to mount DB tables
    expect(screen.getByLabelText("Shared Context Dock")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Mission" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("tab", { name: "Context" }));
    expect(screen.getByText("opsique_harness")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("public.orders"));
    const virtualRelCheckbox = screen.getByLabelText("Include related virtual relationships");
    fireEvent.click(virtualRelCheckbox);
    expect(virtualRelCheckbox).not.toBeChecked();

    await waitFor(() => {
      expect(screen.getByText(/202 \/ 12,000 chars/)).toBeTruthy();
    });
  });

  it("opens the profile sheet from the toolbar identity button, randomizes avatar in 1 click, and allows overriding with a custom name", async () => {
    renderWorkspace();

    // Click toolbar identity button directly (no hunting for "..." menu)
    fireEvent.click(screen.getByRole("button", { name: /Edit Profile: Taoist Brows/ }));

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

    // Shuffling avatar on a custom-named agent preserves the user's custom name
    fireEvent.contextMenu(screen.getByRole("tab", { name: /Tomi/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Shuffle Avatar" }));
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Tomi/ })).toBeTruthy();
    });
  });

  it("syncs default agent name to the landed portrait name (including hidden legends) when clicking Change Avatar", async () => {
    // Seed a legacy saved Lead Agent named "Lead Agent" to verify it also syncs on avatar change
    await saveAgentRole(createLeadAgent("global-workspace", "Lead Agent", "Coordinate project", "codex"));
    renderWorkspace();

    const allPortraitLabels = new Set(ALL_AVATAR_PORTRAIT_REGISTRY.map((item) => item.label));
    const hiddenLegendLabels = new Set(HIDDEN_AVATAR_PORTRAIT_REGISTRY.map((item) => item.label));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Edit Profile: Lead Agent/ })).toBeTruthy();
    });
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

    const nameInput = screen.getByLabelText<HTMLInputElement>("Name");
    expect(allPortraitLabels.has(nameInput.value)).toBe(true);
    expect(nameInput.value).not.toBe("Lead Agent");
    const rolledName = nameInput.value;
    // At least if the final roll itself is a hidden legend, it carries the ★ LEGEND serial
    if (hiddenLegendLabels.has(rolledName)) {
      expect(screen.getByText("★ LEGEND")).toBeTruthy();
    }

    // Confirming saves the rolled portrait's name
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => {
      const leadTab = screen.getByRole("tab", { name: new RegExp(rolledName) });
      expect(leadTab.querySelector(".agent-avatar-img")).toBeTruthy();
    });

    // Right-click Shuffle Avatar on a portrait-named agent also updates its name to the new portrait
    fireEvent.contextMenu(screen.getByRole("tab", { name: new RegExp(rolledName) }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Shuffle Avatar" }));

    await waitFor(() => {
      const rosterList = screen.getByRole("tablist", { name: "Project Agent Roster" });
      const titleEl = rosterList.querySelector(".agents-workspace-roster-title");
      const shuffledName = titleEl?.textContent?.trim() ?? "";
      expect(allPortraitLabels.has(shuffledName)).toBe(true);
      expect(shuffledName).not.toBe(rolledName);
    });
  });

  it("commits the target portrait name when clicking Done mid-roll", async () => {
    renderWorkspace();

    const allPortraitLabels = new Set(ALL_AVATAR_PORTRAIT_REGISTRY.map((item) => item.label));

    fireEvent.click(screen.getByRole("button", { name: /Edit Profile: Taoist Brows/ }));
    fireEvent.click(screen.getByRole("button", { name: "Change Avatar" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => {
      const rosterList = screen.getByRole("tablist", { name: "Project Agent Roster" });
      const titleEl = rosterList.querySelector(".agents-workspace-roster-title");
      const savedName = titleEl?.textContent?.trim() ?? "";
      expect(allPortraitLabels.has(savedName)).toBe(true);
      expect(savedName).not.toBe("Taoist Brows");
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

    // Right inspector switches cleanly back to Mission Control showing Overview standby card and Workspace Changes (without dead empty 0-count sections)
    fireEvent.click(screen.getByRole("tab", { name: "Mission" }));
    expect(screen.getByText("Overview")).toBeTruthy();
    expect(screen.getByText("No Active Mission")).toBeTruthy();
    expect(screen.getByText("Workspace Changes")).toBeTruthy();
    expect(screen.queryByText("Plan Steps")).toBeNull();
    expect(screen.queryByText("Delegations")).toBeNull();
    expect(screen.queryByText("Artifacts")).toBeNull();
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

  it("exposes Lead Agent Auto/Orchestrate/Direct upward menu and tactile L1/L2/L3 autonomy slider in the composer footer only on the Lead session", async () => {
    const mockProject = {
      id: "proj-1",
      key: "repo-demo",
      name: "DemoRepo",
      baseline: null,
      git: "folder" as const,
      savedProjectId: "saved-1",
    };
    const mockCodeReview: CodeReviewPlatform = {
      current: () => Promise.resolve(mockProject),
      choose: () => Promise.resolve(null),
      changes: () => Promise.resolve({ files: [], limited: false }),
      directory: () => Promise.resolve({ entries: [], limited: false }),
      file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
      projects: {
        list: () => Promise.resolve({
          projects: [{ id: "saved-1", name: "DemoRepo", path: "/tmp/demo-repo", pinned: false, missing: false }],
          groups: [],
        }),
        open: () => Promise.resolve(mockProject),
        relocate: () => Promise.resolve(null),
        remove: () => Promise.resolve(null),
        pin: () => Promise.resolve(undefined),
        editGroups: () => Promise.resolve(undefined),
      },
    };
    renderWorkspace({ codeReview: mockCodeReview });

    // Default mode is Auto, autonomy trigger shows Guided (L2), and Quick Prompts button is removed
    const modeTrigger = await screen.findByRole("button", { name: /Lead Agent operating mode: Auto/ });
    expect(modeTrigger).toHaveTextContent("Auto");
    expect(screen.queryByRole("button", { name: "Quick Prompts" })).toBeNull();

    const autonomyTrigger = screen.getByRole("button", { name: /Autonomy level: Guided \(L2\)/ });
    expect(autonomyTrigger).toHaveTextContent("Guided");

    // Open clean minimal slider popover (no decorative reset button or sparkle dots) and adjust via keyboard & scale buttons
    fireEvent.click(autonomyTrigger);
    const slider = screen.getByRole("slider", { name: "Autonomy level" });
    expect(slider).toHaveAttribute("aria-valuenow", "2");
    expect(screen.queryByRole("button", { name: /Reset to default/ })).toBeNull();
    expect(document.querySelector(".agents-autonomy-sparkle")).toBeNull();
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(screen.getByRole("slider", { name: "Autonomy level" })).toHaveAttribute("aria-valuenow", "3");
    fireEvent.click(screen.getByRole("button", { name: "Guided" }));
    expect(screen.getByRole("slider", { name: "Autonomy level" })).toHaveAttribute("aria-valuenow", "2");
    fireEvent.keyDown(document, { key: "Escape" });

    // Open Image-3 style mode menu and switch to Direct -> hides autonomy slider trigger
    fireEvent.click(modeTrigger);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Direct/ }));
    expect(screen.getByRole("button", { name: /Lead Agent operating mode: Direct/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Autonomy level:/ })).toBeNull();

    // Switch to Orchestrate -> autonomy slider returns; switching to a specialist hides Lead controls
    fireEvent.click(screen.getByRole("button", { name: /Lead Agent operating mode: Direct/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Orchestrate/ }));
    expect(screen.getByRole("button", { name: /Autonomy level: Guided \(L2\)/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add Agent" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Lead Agent operating mode:/ })).toBeNull();
    });
  });

  it("renders auditable local habits checkbox and collapsible preview in Context tab, and hides it on history preview", async () => {
    recordWorkingTable(mockSnapshot.sourceId, objectId({ kind: "table", schema: "public", name: "orders" }));

    const view = renderWorkspace({ localAdaptationEnabled: true });
    fireEvent.click(screen.getByRole("tab", { name: "Context" }));

    const localCheckbox = screen.getByLabelText("Include local frequent tables & join habits");
    expect(localCheckbox).toBeChecked();
    expect(screen.getByText(/Inspect local context \(1\)/)).toBeTruthy();

    // Unchecking disables Local Working Context and drops mounted char count back to 0.
    fireEvent.click(localCheckbox);
    expect(localCheckbox).not.toBeChecked();
    await waitFor(() => {
      expect(screen.getByText(/0 \/ 12,000 chars/)).toBeTruthy();
    });

    // Historical snapshot preview suppresses local context entirely.
    view.unmount();
    renderWorkspace({ localAdaptationEnabled: true, historyPreview: true });
    fireEvent.click(screen.getByRole("tab", { name: "Context" }));
    expect(screen.queryByLabelText("Include local frequent tables & join habits")).toBeNull();
  });
});
