import { DocsContext, snapshotDoc } from "../docs/handoff";
import { Session } from "../docs/session";
import { docs } from "../../platform/docs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCliTurnEvent,
  AgentCliTurnResult,
  AgentOrchestratorEvent,
  CreateCompareWorktreesInput,
  RunAgentCliTurnInput,
} from "../../platform/agent-cli-driver";
import { detectNativeAgentTools } from "../../platform/agent-tools";
import type { CodeReviewPlatform } from "../../platform/code-review";
import type { TerminalPlatform } from "../../platform/terminal";
import { LocalAdaptationEnabled } from "../../platform/local-adaptation";
import type { DatabaseSnapshot, SemanticBundle } from "../../platform/types";
import { clearWorkingSet, recordWorkingTable } from "../../platform/working-set";
import { resetWorkspaceStorage } from "../../platform/workspace-records";
import { selectWorkspaceGeneration, workspaceStorage } from "../../platform/workspace-storage";
import { objectId } from "../../graph/snapshot-search-index";
import {
  createLeadAgent,
  createSpecialistAgent,
  listAgentRoles,
  listAgentRuns,
  resetInMemoryAgentStoreForTests,
  saveAgentRole,
} from "../code-view/agents/agent-storage";
import * as compareStorage from "./compare/compare-run";
import * as reviewRounds from "../code-view/code-review-rounds";
import { buildInteractiveCliCommand } from "./agent-cli-command";
import { ALL_AVATAR_PORTRAIT_REGISTRY, HIDDEN_AVATAR_PORTRAIT_REGISTRY } from "./avatar";
import { AgentsWorkspace, type AgentPromptRequest } from "./AgentsWorkspace";
import { buildTerminalAttachment } from "./agent-draft-attachments";
import type { ManagedWorktreeItem, WorktreeInspectRequest } from "./managed-worktree-items";

const driverMocks = vi.hoisted(() => ({
  computeWorkspaceDiffFingerprint: vi.fn((path: string) => Promise.resolve({ headCommit: path.endsWith("review") ? "review-head" : "task-head", fingerprint: "task-file-diff", dirtyFiles: ["migration.sql"] })),
  runAgentCliTurn: vi.fn(),
  createCompareWorktrees: vi.fn(),
  cleanupManagedWorktree: vi.fn(),
  respondAgentOrchestratorDecision: vi.fn(),
  orchestratorListeners: [] as Array<(ev: AgentOrchestratorEvent) => void>,
  cliTurnListeners: [] as Array<(ev: AgentCliTurnEvent) => void>,
}));

vi.mock("../../platform/agent-cli-driver", async () => {
  const actual = await vi.importActual<typeof import("../../platform/agent-cli-driver")>(
    "../../platform/agent-cli-driver",
  );
  return {
    ...actual,
    computeWorkspaceDiffFingerprint: driverMocks.computeWorkspaceDiffFingerprint,
    runAgentCliTurn: driverMocks.runAgentCliTurn,
    createCompareWorktrees: driverMocks.createCompareWorktrees,
    cleanupManagedWorktree: driverMocks.cleanupManagedWorktree,
    respondAgentOrchestratorDecision: driverMocks.respondAgentOrchestratorDecision,
    listenAgentOrchestratorEvents: vi.fn((handler: (ev: AgentOrchestratorEvent) => void) => {
      driverMocks.orchestratorListeners.push(handler);
      return Promise.resolve(() => {
        const idx = driverMocks.orchestratorListeners.indexOf(handler);
        if (idx >= 0) driverMocks.orchestratorListeners.splice(idx, 1);
      });
    }),
    listenAgentCliTurnEvents: vi.fn((handler: (ev: AgentCliTurnEvent) => void) => {
      driverMocks.cliTurnListeners.push(handler);
      return Promise.resolve(() => {
        const idx = driverMocks.cliTurnListeners.indexOf(handler);
        if (idx >= 0) driverMocks.cliTurnListeners.splice(idx, 1);
      });
    }),
  };
});

vi.mock("../../platform/agent-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../platform/agent-tools")>();
  return {
    ...actual,
    detectNativeAgentTools: vi.fn().mockResolvedValue([{
      id: "codex", displayName: "Codex", binaryName: "codex", available: true,
      launchSupported: true, resolvedPath: "/bin/codex", launchMode: "terminal",
    }]),
  };
});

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
  docsBridge?: React.ContextType<typeof DocsContext>;
  sidebarOpen?: boolean;
  workflowDrawerOpen?: boolean;
  managedWorktrees?: readonly ManagedWorktreeItem[];
  worktreeInspectRequest?: WorktreeInspectRequest;
  onOpenWorktreeChanges?: (path: string, view: "local" | "branch" | "auto") => void;
  codeReview?: CodeReviewPlatform;
  terminal?: TerminalPlatform;
  promptRequest?: AgentPromptRequest;
  onConsumePromptRequest?: (id: number) => void;
  onPromptReceipt?: React.ComponentProps<typeof AgentsWorkspace>["onPromptReceipt"];
  onRevealTerminalCommand?: React.ComponentProps<typeof AgentsWorkspace>["onRevealTerminalCommand"];
  localAdaptationEnabled?: boolean;
  historyPreview?: boolean;
  offlineMode?: boolean;
  remoteAiAllowed?: boolean;
  databaseRemoteAiAllowed?: boolean;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <LocalAdaptationEnabled.Provider value={props?.localAdaptationEnabled ?? false}>
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider value={props?.docsBridge ?? null}>
        <AgentsWorkspace
          codeReview={props?.codeReview}
          terminal={props?.terminal}
          snapshot={mockSnapshot}
          offlineMode={props?.offlineMode ?? false}
          remoteAiAllowed={props?.remoteAiAllowed ?? true}
          databaseRemoteAiAllowed={props?.databaseRemoteAiAllowed ?? true}
          historyPreview={props?.historyPreview ?? false}
          semantics={mockSemantics}
          ontologyDefinitions={[]}
          sidebarOpen={props?.sidebarOpen ?? true}
          workflowDrawerOpen={props?.workflowDrawerOpen}
          managedWorktrees={props?.managedWorktrees}
          worktreeInspectRequest={props?.worktreeInspectRequest}
          onOpenWorktreeChanges={props?.onOpenWorktreeChanges}
          promptRequest={props?.promptRequest}
          onConsumePromptRequest={props?.onConsumePromptRequest}
          onPromptReceipt={props?.onPromptReceipt}
          onRevealTerminalCommand={props?.onRevealTerminalCommand}
          onOpenModelSettings={vi.fn()}
        />
        </DocsContext.Provider>
      </QueryClientProvider>
    </LocalAdaptationEnabled.Provider>,
  );
}

describe("AgentsWorkspace Agent Roster", () => {
  beforeEach(() => {
    resetInMemoryAgentStoreForTests();
    clearWorkingSet();
    localStorage.clear();
    driverMocks.runAgentCliTurn.mockReset();
    driverMocks.createCompareWorktrees.mockReset();
    driverMocks.cleanupManagedWorktree.mockReset().mockResolvedValue(undefined);
    driverMocks.respondAgentOrchestratorDecision.mockReset();
    driverMocks.orchestratorListeners.length = 0;
    driverMocks.cliTurnListeners.length = 0;
  });

  it("remembers a project chosen in Agents and reopens it on a fresh Agents-only launch", async () => {
    const key = "nodalstudio:code-review:last-project-id";
    const saved = [
      { id: "first", name: "First", path: "/tmp/first", pinned: true },
      { id: "cart", name: "CartDemo", path: "/tmp/cart", pinned: false },
    ];
    const project = (id: string) => ({
      id: "session-" + id, savedProjectId: id, name: saved.find(p => p.id === id)!.name,
      key: id, git: "folder" as const, baseline: null,
    });
    const open = vi.fn((id: string) => Promise.resolve(project(id)));
    const remove = vi.fn(() => Promise.resolve(null));
    const codeReview: CodeReviewPlatform = {
      current: () => Promise.resolve(project("first")),
      choose: vi.fn(), directory: vi.fn(), file: vi.fn(),
      changes: () => Promise.resolve({ files: [], limited: false }),
      projects: {
        list: () => Promise.resolve({ projects: saved, groups: [] }),
        open, remove, pin: vi.fn(), relocate: vi.fn(), editGroups: vi.fn(),
      },
    };

    const first = renderWorkspace({ codeReview });
    await screen.findByRole("button", { name: "Switch project · First" });
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "All Projects" }));
    fireEvent.click(await screen.findByRole("button", { name: "CartDemo" }));
    await screen.findByRole("button", { name: "Switch project · CartDemo" });
    await waitFor(() => expect(localStorage.getItem(key)).toBe("cart"));
    first.unmount();

    open.mockClear();
    renderWorkspace({ codeReview: { ...codeReview, current: () => Promise.resolve(null) } });
    await screen.findByRole("button", { name: "Switch project · CartDemo" });
    expect(open).toHaveBeenCalledExactlyOnceWith("cart");

    fireEvent.click(screen.getByRole("button", { name: "All Projects" }));
    const panel = within(await screen.findByRole("complementary", { name: "Projects" }));
    fireEvent.contextMenu(await panel.findByRole("button", { name: "CartDemo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from List" }));
    await waitFor(() => expect(localStorage.getItem(key)).toBeNull());
    expect(remove).toHaveBeenCalledWith("cart");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("returns from an empty project list to the Agents sidebar with the back button", async () => {
    renderWorkspace({ codeReview: {
      current: () => Promise.resolve(null),
      choose: vi.fn(),
      changes: vi.fn(),
      directory: vi.fn(),
      file: vi.fn(),
      projects: {
        list: () => Promise.resolve({ projects: [], groups: [] }),
        open: vi.fn(), pin: vi.fn(), relocate: vi.fn(), remove: vi.fn(), editGroups: vi.fn(),
      },
    } });
    fireEvent.click(await screen.findByRole("button", { name: "All Projects" }));
    const projects = within(await screen.findByRole("complementary", { name: "Projects" }));
    expect(await projects.findByText("Add a local project folder.")).toBeVisible();
    fireEvent.click(projects.getByRole("button", { name: "Back to Agents" }));

    const agents = within(await screen.findByRole("complementary", { name: "Agents" }));
    expect(agents.getByRole("tablist", { name: "Project Agent Roster" })).toBeVisible();
    await waitFor(() => expect(agents.getByRole("button", { name: /Switch project/ })).toHaveFocus());
  });

  it("keeps the toolbar model menu outside the clipped conversation and within the viewport", async () => {
    const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const workspace = (visible: boolean) => (
      <QueryClientProvider client={query}>
        <AgentsWorkspace visible={visible} sidebarOpen onOpenModelSettings={vi.fn()} />
      </QueryClientProvider>
    );
    const view = render(workspace(true));
    const trigger = await screen.findByRole("button", { name: /Engine: Codex/ });
    const triggerBounds = vi.spyOn(trigger, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(250, 80, 96, 28));
    fireEvent.click(trigger);
    const menu = screen.getByRole("dialog", { name: /Codex · Model/ });
    expect(menu.closest(".agents-workspace-main")).toBeNull();
    expect(menu).toHaveAttribute("data-floating");
    expect(menu.closest(".ds-surface")).not.toBeNull();
    vi.spyOn(menu, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 352, 428));
    fireEvent.resize(window);
    expect(menu.style.left).toBe("12px");
    expect(menu.style.top).toBe("114px");
    triggerBounds.mockReturnValue(new DOMRect(420, window.innerHeight - 220, 96, 28));
    fireEvent.resize(window);
    expect(menu.style.left).toBe("164px");
    expect(menu.style.top).toBe(`${window.innerHeight - 220 - 6 - 428}px`);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(menu).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    const reopened = screen.getByRole("dialog", { name: /Codex · Model/ });
    view.rerender(workspace(false));
    expect(reopened).not.toBeInTheDocument();
  });

  it("creates a new agent in 1 click named after its avatar, filters by search, keeps toolbar free of handoff clutter, and mounts DB context", async () => {
    renderWorkspace();

    const allPortraitLabels = new Set(ALL_AVATAR_PORTRAIT_REGISTRY.map((item) => item.label));

    // Default sidebar view opens directly on the Agent Roster with 1 Lead Agent named after its portrait
    const rosterList = await screen.findByRole("tablist", { name: "Project Agent Roster" });
    expect(rosterList.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(screen.getByRole("tab", { name: /Taoist Brows/ })).toBeTruthy();

    // Top toolbar no longer has the clunky Handoff button
    expect(screen.queryByRole("button", { name: "Handoff" })).toBeNull();

    const modelTrigger = screen.getByRole("button", { name: /Engine: Codex/ });
    fireEvent.click(modelTrigger);
    const modelMenu = screen.getByRole("dialog", { name: /Codex · Model/ });
    const modelList = within(modelMenu).getByRole("listbox", { name: "Codex" });
    const moreModels = within(modelMenu).getByRole("button", { name: /More models/ });
    expect(modelList).not.toContainElement(moreModels);
    fireEvent.click(moreModels);
    fireEvent.click(within(modelMenu).getByRole("button", { name: /CLI Sandbox/ }));
    expect(within(modelMenu).getByRole("radiogroup", { name: "CLI Sandbox" })).toBeVisible();
    expect(within(modelMenu).getByRole("radiogroup", { name: "Reasoning effort" })).toBeVisible();
    // Selecting a model within the agent's bound engine updates the trigger and closes the menu
    fireEvent.click(screen.getByRole("option", { name: "GPT-5.4" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Engine: Codex · GPT-5\.4/ })).toBeTruthy();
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

    // Hover opens the agent chat directly. The pass stays in the agent menu.
    fireEvent.click(screen.getByRole("button", { name: `Chat with ${createdAgentName}` }));
    expect(screen.queryByRole("dialog", { name: /NODAL STUDIO/ })).not.toBeInTheDocument();

    // Right-click context menu stays clean & single-level (Pass / Shuffle / Pin / danger Remove)
    fireEvent.contextMenu(screen.getByRole("tab", { name: new RegExp(createdAgentName) }));
    expect(screen.getByRole("menuitem", { name: "View Agent Pass" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Shuffle Avatar" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Pin" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Remove agent" })).toHaveAttribute("data-danger", "true");
    expect(screen.queryByRole("menuitem", { name: "Engine" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "View Agent Pass" }));
    expect(screen.getByRole("dialog", { name: /NODAL STUDIO/ })).toBeTruthy();
    expect(screen.getByLabelText("Name")).not.toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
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

  it.each([false, true])("launches isolated comparison worktrees only in the original workspace (reset during creation = %s)", async (reset) => {
    const project: CodeReviewPlatform = {
      current: () => Promise.resolve({ id: "proj-compare", key: "repo-compare", name: "Demo", git: "ready", baseline: "abcd1234" }),
      choose: () => Promise.resolve(null),
      changes: vi.fn().mockResolvedValue({
        files: [],
        limited: false,
        git: {
          head: "abcd1234",
          branch: "main",
          worktrees: [{ path: "/tmp/compare-repo", current: true, branch: "main", head: "abcd1234", main: true }],
        },
      }),
      directory: () => Promise.resolve({ entries: [], limited: false }),
      file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
    };
    await saveAgentRole(createSpecialistAgent({
      id: "existing-reviewer",
      repoKey: "repo-compare",
      label: "Schema Reviewer",
      mandate: "Inspect the schema.",
      nativeTool: "antigravity",
      runtime: { model: "gemini-3.1-pro" },
    }));
    await saveAgentRole(createSpecialistAgent({
      id: "existing-planner",
      repoKey: "repo-compare",
      label: "Migration Planner",
      nativeTool: "codex",
    }));
    const codex = {
      id: "codex", displayName: "Codex", binaryName: "codex", available: true,
      launchSupported: true, resolvedPath: "/bin/codex", launchMode: "terminal",
    } as const;
    const antigravityApp = {
      id: "antigravity", displayName: "Antigravity", binaryName: "agy", available: true,
      launchSupported: true, resolvedPath: "/Applications/Antigravity.app", launchMode: "app",
    } as const;
    vi.mocked(detectNativeAgentTools).mockResolvedValueOnce([codex, antigravityApp]);
    driverMocks.createCompareWorktrees.mockRejectedValueOnce(new Error("Unable to prepare the worktree"))
      .mockImplementation((request: CreateCompareWorktreesInput) => Promise.resolve({
        baseCommitSha: "abcd1234",
        baseBranch: "main",
        candidates: request.candidates.map((candidate, index) => ({
          id: candidate.id,
          path: `/tmp/compare-${index}`,
          name: `compare-${index}`,
          branch: `compare/${index}`,
        })),
      }));
    driverMocks.runAgentCliTurn.mockResolvedValue({ content: "Candidate output", exitCode: 0 });

    renderWorkspace({ codeReview: project });
    const composer = await screen.findByRole("textbox", { name: "Message" });
    act(() => composer.focus());
    fireEvent.change(composer, { target: { value: "/compare" } });
    fireEvent.click(await screen.findByRole("option", { name: /\/compare.*Compare Run/ }));
    const modal = screen.getByRole("dialog", { name: "Compare Agents" });
    expect(screen.queryByRole("tab", { name: /Schema Reviewer/ })).not.toBeInTheDocument();
    expect(within(modal).queryByRole("checkbox", { name: /Schema Reviewer/ })).not.toBeInTheDocument();
    expect(within(modal).getByText(/Add at least two specialists/)).toBeInTheDocument();
    expect(within(modal).queryByRole("checkbox", { name: /Taoist Brows/ })).not.toBeInTheDocument();

    vi.mocked(detectNativeAgentTools).mockResolvedValueOnce([
      codex, { ...antigravityApp, resolvedPath: "/bin/agy", launchMode: "terminal" },
    ]);
    fireEvent(window, new Event("focus"));
    fireEvent.click(await within(modal).findByRole("checkbox", { name: "Schema Reviewer" }));
    fireEvent.click(within(modal).getByRole("checkbox", { name: "Migration Planner" }));
    const reviewerSettings = within(modal).getByRole("button", { name: "Run settings for Schema Reviewer" });
    fireEvent.click(reviewerSettings);
    const modelPicker = () => within(modal).getByRole("dialog", { name: "Google Antigravity · Model" });
    fireEvent.click(within(modelPicker()).getByRole("option", { name: "Gemini 4 Neon" }));
    fireEvent.click(reviewerSettings);
    fireEvent.click(within(modelPicker()).getByRole("radio", { name: "High" }));
    const task = within(modal).getByRole("textbox", { name: "Task" });
    fireEvent.change(task, { target: { value: "Check migrations" } });
    fireEvent.click(within(modal).getByRole("button", { name: "Start Comparison" }));
    expect(await within(modal).findByRole("alert")).toHaveTextContent("Unable to prepare the worktree");
    expect(task).toHaveValue("Check migrations");
    expect(reviewerSettings).toHaveTextContent("High");
    expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();
    if (reset) {
      const save = vi.spyOn(compareStorage, "saveCompareRun");
      try {
        fireEvent.click(within(modal).getByRole("button", { name: "Start Comparison" }));
        expect(driverMocks.createCompareWorktrees).toHaveBeenCalledTimes(2);
        act(() => { resetWorkspaceStorage("after-compare"); });
        await waitFor(() => expect(driverMocks.cleanupManagedWorktree).toHaveBeenCalledTimes(2));
        expect(save).not.toHaveBeenCalled();
        expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();
      } finally {
        save.mockRestore();
        selectWorkspaceGeneration(null);
      }
      return;
    }
    fireEvent.click(within(modal).getByRole("button", { name: "Start Comparison" }));

    await waitFor(() => expect(driverMocks.runAgentCliTurn).toHaveBeenCalledTimes(2));
    expect(driverMocks.runAgentCliTurn).toHaveBeenCalledWith(expect.objectContaining({
      tool: "antigravity",
      worktreePath: "/tmp/compare-0",
      model: "gemini-4-neon",
      reasoningEffort: "high",
      prompt: "Agent role: Inspect the schema.\n\nTask: Check migrations",
      providerSessionId: null,
    }));
    expect(driverMocks.runAgentCliTurn).toHaveBeenCalledWith(expect.objectContaining({ tool: "codex", worktreePath: "/tmp/compare-1" }));
    const savedRoles = await listAgentRoles("repo-compare");
    expect(savedRoles.map((agent) => agent.id).sort()).toEqual(["existing-planner", "existing-reviewer"]);
    expect(savedRoles.find((agent) => agent.id === "existing-reviewer")?.runtime).toEqual({ model: "gemini-3.1-pro" });
    expect(await screen.findAllByText("View result")).toHaveLength(2);
  });

  it("opens the profile sheet from the toolbar identity button, randomizes avatar in 1 click, and allows overriding with a custom name", async () => {
    renderWorkspace();

    // Click toolbar identity button directly (no hunting for "..." menu)
    fireEvent.click(await screen.findByRole("button", { name: /Edit Profile: Taoist Brows/ }));

    expect(screen.queryByRole("button", { name: "Browse Avatars" })).not.toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Change Avatar" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change Avatar" }));

    // Pass card is a clean identity sheet with read-only engine stamp (no engine radio cards or model form)
    const passDialog = screen.getByRole("dialog", { name: /NODAL STUDIO/ });
    expect(screen.queryByRole("radio", { name: /Claude Code/ })).toBeNull();
    expect(passDialog.querySelector('[aria-label="Engine: Codex"]')).toBeTruthy();

    const nameInput = screen.getByPlaceholderText(/Schema Migration Reviewer/i);
    fireEvent.change(nameInput, { target: { value: "Tomi" } });
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => {
      const updatedTab = screen.getByRole("tab", { name: /Tomi/ });
      expect(updatedTab).toBeTruthy();
      const portrait = updatedTab.querySelector(".agent-avatar-img");
      expect(portrait).toHaveAttribute("src", expect.not.stringContaining("taoist-brows.webp"));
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

    fireEvent.click(await screen.findByRole("button", { name: /Edit Profile: Taoist Brows/ }));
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

  it("keeps project activity separate from conversation tabs and preserves the chat draft", async () => {
    const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const project = { id: "draft-project", key: "draft-project", name: "Draft project", savedProjectId: "draft-project", baseline: null, git: "folder" } as const;
    const codeReview: CodeReviewPlatform = {
      current: () => Promise.resolve(project), choose: vi.fn(),
      changes: () => Promise.resolve({ files: [], limited: false }),
      directory: vi.fn(), file: vi.fn(),
      projects: {
        list: () => Promise.resolve({ projects: [{ id: project.id, name: project.name, path: "/tmp/draft-project", pinned: false, missing: false }], groups: [] }),
        open: vi.fn(), relocate: vi.fn(), remove: vi.fn(), pin: vi.fn(), editGroups: vi.fn(),
      },
    };
    const workspace = (workflowDrawerOpen: boolean) => (
      <QueryClientProvider client={query}>
        <AgentsWorkspace codeReview={codeReview} sidebarOpen={false} workflowDrawerOpen={workflowDrawerOpen} workflowDrawerId="workflow"
          onOpenModelSettings={vi.fn()} />
      </QueryClientProvider>
    );
    const view = render(workspace(false));
    expect(screen.queryByRole("complementary")).toBeNull();
    const composer = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(composer, { target: { value: "Check the checkout" } });
    const tabs = within(screen.getByRole("tablist", { name: "Conversation views" }));
    const chat = tabs.getByRole("tab", { name: "Chat" });
    const context = tabs.getByRole("tab", { name: "Context" });
    fireEvent.keyDown(chat, { key: "End" });
    expect(context).toHaveFocus();
    const contextPanel = screen.getByRole("tabpanel", { name: "Context" });
    expect(contextPanel.id).toBe(context.getAttribute("aria-controls"));
    expect(composer).not.toBeVisible();

    view.rerender(workspace(true));
    expect(screen.getByRole("complementary", { name: "Recent project activity" })).toHaveTextContent("No recent project activity.");
    expect(contextPanel).toBeVisible();
    view.rerender(workspace(false));
    expect(screen.queryByRole("complementary")).toBeNull();

    fireEvent.keyDown(context, { key: "ArrowLeft" });
    expect(tabs.getByRole("tab", { name: "Task" })).toHaveFocus();
    expect(screen.getByRole("tabpanel", { name: "Task" })).toBeVisible();
    fireEvent.click(chat);
    expect(composer).toBeVisible();
    expect(composer).toHaveValue("Check the checkout");
  });

  function reviewProject(git: "ready" | "noBaseline" = "ready"): CodeReviewPlatform {
    return {
      current: () => Promise.resolve({ id: "review", key: "repo-review", name: "Review", git, baseline: "base" }),
      choose: vi.fn(), changes: () => Promise.resolve({ files: [], limited: false, git: {
        branch: "main", head: "head", baseline: "base", baselineChanged: false, indexRevision: "review",
        worktrees: [{ name: "review", path: "/tmp/review", current: true, branch: "main", head: "head", primary: true }],
      } }),
      directory: () => Promise.resolve({ entries: [], limited: false }), file: vi.fn(),
    };
  }

  function reviewPrompt(roundId?: string, headSha = "review-head"): AgentPromptRequest {
    return { id: 88, source: "code-comments", deliveryMode: "attach", prompt: "Review attached comments",
      worktreePath: "/tmp/review", attachments: [{
        kind: "code_review_batch", id: "review-comments", title: "Repair comments", excerpt: "app.ts:2 — Check bounds",
        truncated: false, redactedCount: 0, meta: { roundId, reviewKey: "repo-review", changesView: "local",
          worktreePath: "/tmp/review", headSha, diffFingerprint: "task-file-diff", filePaths: ["app.ts"],
          commentIds: ["comment"], staleCount: 0 },
      }] };
  }

  async function confirmReviewPrompt(remove = false) {
    const input = await screen.findByRole("textbox", { name: "Message" });
    await screen.findByText("Repair comments");
    fireEvent.change(input, { target: { value: "Fix the reported issue" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const review = within(await screen.findByRole("dialog", { name: "Review before sending" }));
    if (remove) fireEvent.click(review.getByRole("button", { name: "Remove Repair comments" }));
    fireEvent.click(review.getByRole("button", { name: "Confirm and send" }));
    return input;
  }

  it.each(["legacy", "missing round"])("restores the draft and stops before CLI launch on %s drift", async mode => {
    renderWorkspace({ codeReview: reviewProject(), promptRequest: mode === "legacy"
      ? reviewPrompt(undefined, "old-head") : reviewPrompt("missing") });
    const input = await confirmReviewPrompt();
    expect((await screen.findAllByText(/return to Code to send the comments again/i))[0]).toBeVisible();
    expect(input).toHaveValue("Fix the reported issue");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(within(await screen.findByRole("dialog", { name: "Review before sending" })).getByText("Repair comments")).toBeVisible();
    expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();
  });

  it("checks a queued round at delivery time and leaves it paused with its attachment when the review changed", async () => {
    const client = new QueryClient();
    const api = reviewProject();
    const view = (request?: AgentPromptRequest) => <QueryClientProvider client={client}>
      <AgentsWorkspace codeReview={api} promptRequest={request} />
    </QueryClientProvider>;
    let finish!: () => void;
    driverMocks.runAgentCliTurn.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ content: "Ready", exitCode: 0, completedAt: new Date().toISOString() });
    }));
    const validate = vi.spyOn(reviewRounds, "validateRoundAttachments").mockRejectedValue(new Error("changed"));
    const report = vi.spyOn(reviewRounds, "reportRoundRun").mockImplementation(() => {});
    try {
      const ui = render(view());
      const input = await screen.findByPlaceholderText(/Message Codex/);
      fireEvent.change(input, { target: { value: "Initial change" } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(driverMocks.runAgentCliTurn).toHaveBeenCalledOnce());
      ui.rerender(view(reviewPrompt("queued-round")));
      await screen.findByText("Repair comments");
      fireEvent.change(input, { target: { value: "Repair when finished" } });
      fireEvent.click(screen.getByRole("button", { name: "More send options" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Add to Queue" }));
      fireEvent.click(await screen.findByRole("button", { name: "Confirm and queue" }));
      expect(validate).not.toHaveBeenCalled();
      await act(() => { finish(); return Promise.resolve(); });
      const queue = within(await screen.findByRole("region", { name: "Queued messages" }));
      expect(await queue.findByText(/edit the queued message/i)).toBeVisible();
      expect(queue.getByText("Repair when finished")).toBeVisible();
      expect(validate).toHaveBeenCalledOnce();
      expect(report).not.toHaveBeenCalled();
      expect(driverMocks.runAgentCliTurn).toHaveBeenCalledOnce();
    } finally {
      validate.mockRestore();
      report.mockRestore();
    }
  });

  it.each(["storage", "stale"])("keeps the draft and never launches when claiming the batch fails (%s)", async error => {
    const validate = vi.spyOn(reviewRounds, "validateRoundAttachments").mockResolvedValue(undefined);
    const report = vi.spyOn(reviewRounds, "reportRoundRun").mockImplementation(() => { throw new Error(error); });
    try {
      renderWorkspace({ codeReview: reviewProject(), promptRequest: reviewPrompt("already-sent") });
      const input = await confirmReviewPrompt();
      const expected = error === "storage" ? /check local storage and retry/i : /return to Code to send the comments again/i;
      expect((await screen.findAllByText(expected))[0]).toBeVisible();
      expect(input).toHaveValue("Fix the reported issue");
      expect(report.mock.calls.map(call => call[2])).toEqual(["accepted"]);
      expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();
    } finally {
      validate.mockRestore();
      report.mockRestore();
    }
  });

  it.each(["attached", "removed"])("binds receipts only to submitted review attachments (%s)", async mode => {
    const validate = vi.spyOn(reviewRounds, "validateRoundAttachments").mockResolvedValue(undefined);
    const report = vi.spyOn(reviewRounds, "reportRoundRun").mockImplementation(() => {});
    const request = reviewPrompt("round-1");
    const codeReview = reviewProject();
    try {
      driverMocks.runAgentCliTurn.mockImplementationOnce((input: RunAgentCliTurnInput) => {
        for (const receive of driverMocks.cliTurnListeners) {
          receive({ requestId: input.requestId, kind: "delta", text: "running" });
        }
        return Promise.resolve({ content: "Done", exitCode: 0, completedAt: new Date().toISOString() });
      });
      renderWorkspace({ codeReview, promptRequest: request });
      await confirmReviewPrompt(mode === "removed");
      await waitFor(async () => expect((await listAgentRuns("repo-review")).at(0)?.status).toBe("completed"));
      expect(driverMocks.runAgentCliTurn).toHaveBeenCalledTimes(1);
      if (mode === "removed") {
        expect(validate).not.toHaveBeenCalled();
        expect(report).not.toHaveBeenCalled();
      } else {
        const runId = (await listAgentRuns("repo-review"))[0].id;
        expect(validate).toHaveBeenCalledWith(request.attachments, codeReview,
          expect.objectContaining({ repoKey: "repo-review", worktreePath: "/tmp/review", runId }));
        expect(report.mock.calls).toEqual(["accepted", "started", "completed"].map(state => [request.attachments, runId, state]));
      }
    } finally {
      validate.mockRestore();
      report.mockRestore();
    }
  });

  it("keeps a pending read-only PR draft pinned with no task ID when a tracked batch is attached", async () => {
    const validate = vi.spyOn(reviewRounds, "validateRoundAttachments").mockResolvedValue(undefined);
    const report = vi.spyOn(reviewRounds, "reportRoundRun").mockImplementation(() => {});
    const client = new QueryClient();
    const api = reviewProject();
    const view = (request: AgentPromptRequest) => <QueryClientProvider client={client}>
      <AgentsWorkspace codeReview={api} promptRequest={request} />
    </QueryClientProvider>;
    try {
      driverMocks.runAgentCliTurn.mockResolvedValueOnce({ content: "Failed", exitCode: 1, completedAt: new Date().toISOString() });
      const ui = render(view({ id: 87, source: "github-task", prompt: "Audit PR", taskId: null, interactionMode: "review",
        worktreePath: "/tmp/review", externalRef: { provider: "github", host: "github.com", repoId: "acme/repo",
          owner: "acme", repo: "repo", kind: "pr", number: 1, headSha: "review-head", url: "https://github.com/acme/repo/pull/1" } }));
      expect(await screen.findByText("Read-Only Review")).toBeVisible();
      ui.rerender(view(reviewPrompt("round")));
      await screen.findByText("Repair comments");
      expect(screen.getByText("Read-Only Review")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Preview" }));
      expect(screen.getByRole("textbox", { name: "Repair comments" })).toHaveAttribute("readonly");
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      fireEvent.click(await screen.findByRole("button", { name: "Confirm and send" }));
      await waitFor(() => expect(report.mock.calls.map(call => call[2])).toEqual(["accepted", "failed"]));
      expect(driverMocks.runAgentCliTurn).toHaveBeenCalledWith(expect.objectContaining({ cliSandbox: "plan_readonly" }));
      expect(screen.getByText("Read-Only Review")).toBeVisible();
      expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Audit PR");
    } finally {
      validate.mockRestore();
      report.mockRestore();
    }
  });

  it.each(["CLI success", "CLI failure", "final diff"])("discards late %s and provider sessions after a workspace reset", async (stage) => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const codeReview = reviewProject();
    const changes = codeReview.changes.bind(codeReview);
    const inFinalDiff = vi.fn();
    driverMocks.runAgentCliTurn.mockImplementationOnce(async () => {
      if (stage === "final diff") {
        codeReview.changes = async (...args) => {
          inFinalDiff();
          await pending;
          return changes(...args);
        };
      } else {
        await pending;
      }
      if (stage === "CLI failure") throw new Error("provider disconnected");
      return { content: "old result", providerSessionId: "old-provider", exitCode: 0 };
    });
    const ui = renderWorkspace({ codeReview });
    try {
      const prompt = await screen.findByPlaceholderText(/Message Codex/);
      fireEvent.change(prompt, { target: { value: "old prompt" } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(driverMocks.runAgentCliTurn).toHaveBeenCalledOnce());
      if (stage === "final diff") await waitFor(() => expect(inFinalDiff).toHaveBeenCalled());
      expect(await listAgentRuns("repo-review")).toMatchObject([{ status: "running" }]);
      const { requestId } = driverMocks.runAgentCliTurn.mock.calls[0][0] as RunAgentCliTurnInput;
      await act(async () => {
        // A stream event can queue a storage update just before the reset receipt.
        for (const listen of driverMocks.cliTurnListeners) {
          listen({ requestId, kind: "session", providerSessionId: "old-stream" });
        }
        resetWorkspaceStorage("fresh");
        resetInMemoryAgentStoreForTests();
        release();
        await pending;
      });
      expect(await listAgentRuns("repo-review")).toEqual([]);
      expect(workspaceStorage.getItem("nodalstudio.agents.providerSessions.v1")).toBeNull();
    } finally {
      ui.unmount();
      selectWorkspaceGeneration(null);
    }
  });

  it("ignores an orphaned delegation completion in a remounted workspace after reset", async () => {
    const event = {
      contextId: "ctx", repoKey: "repo", worktreePath: "/tmp/task", leadSessionId: "lead",
      requestId: "local", delegationId: "test", targetRoleId: "reviewer", targetTool: "codex", mode: "verify",
    } as const;
    const old = renderWorkspace();
    act(() => {
      for (const listen of driverMocks.orchestratorListeners) listen({ ...event, kind: "delegation_started" });
    });
    expect(await listAgentRuns("repo")).toHaveLength(1);
    old.unmount();
    resetWorkspaceStorage("fresh");
    resetInMemoryAgentStoreForTests();
    const fresh = renderWorkspace();
    try {
      await waitFor(() => expect(driverMocks.orchestratorListeners).toHaveLength(1));
      act(() => {
        for (const listen of driverMocks.orchestratorListeners) {
          listen({ ...event, kind: "delegation_completed", providerSessionId: "old-provider", status: "completed" });
        }
      });
      expect(await listAgentRuns("repo")).toEqual([]);
      expect(workspaceStorage.getItem("nodalstudio.agents.providerSessions.v1")).toBeNull();
    } finally {
      fresh.unmount();
      selectWorkspaceGeneration(null);
    }
  });

  it.each([["other", "snap-1"], ["src-1", "old"]])("rejects queued tables from a stale scope %s/%s", async (sourceId, snapshotId) => {
    const consume = vi.fn();
    renderWorkspace({
      codeReview: reviewProject(),
      promptRequest: { id: 8, source: "model", prompt: "stale prompt",
        tableContext: { sourceId, snapshotId, ids: ["public.orders"] } },
      onConsumePromptRequest: consume,
    });
    expect(await screen.findByText(/database or snapshot changed/i)).toBeVisible();
    expect(consume).toHaveBeenCalledExactlyOnceWith(8);
    expect(await screen.findByPlaceholderText(/Message Codex/)).toHaveValue("");
    expect(screen.queryByRole("checkbox", { name: "public.orders", checked: true })).toBeNull();
    expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();
  });

  it.each([false, true])("requires confirmation for a terminal question and sends its selected excerpt once (SSH %s)", async (isRemote) => {
    const consume = vi.fn();
    const question = "Count the project folders";
    const output = "fixture terminal output";
    driverMocks.runAgentCliTurn.mockResolvedValue({ content: "done", exitCode: 0 });
    renderWorkspace({
      codeReview: reviewProject("noBaseline"),
      promptRequest: { id: 12, source: "terminal-output", prompt: question, deliveryMode: "attach",
        attachments: [buildTerminalAttachment({ kind: "terminal_selection", paneId: "fixture",
          cwd: "/tmp/shell", rawText: output, titleFallback: "Terminal selection",
          isRemote, sshHostName: isRemote ? "Private Staging" : undefined })] },
      onConsumePromptRequest: consume,
    });
    const input = await screen.findByRole("textbox", { name: "Message" });
    await waitFor(() => expect(input).toHaveValue(question));
    expect(consume).toHaveBeenCalledExactlyOnceWith(12);
    expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();
    const card = within(screen.getByText("Terminal selection").closest<HTMLElement>(".agents-composer-attachment-card")!);
    fireEvent.click(card.getByRole("button", { name: "Preview" }));
    expect(card.getByText("/tmp/shell")).toBeVisible();
    if (isRemote) expect(card.getByText("Private Staging")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const review = within(await screen.findByRole("dialog", { name: "Review before sending" }));
    expect(review.getByText(question)).toBeVisible();
    expect(review.getByText(output)).toBeVisible();
    expect(review.getByText("/tmp/review")).toBeVisible();
    if (isRemote) expect(review.getByText("Private Staging")).toBeVisible();
    expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();
    fireEvent.click(review.getByRole("button", { name: "Confirm and send" }));
    await waitFor(() => expect(driverMocks.runAgentCliTurn).toHaveBeenCalledTimes(1));
    const sent = driverMocks.runAgentCliTurn.mock.calls[0][0] as RunAgentCliTurnInput;
    expect(sent.prompt.split(question)).toHaveLength(2);
    expect(sent.prompt.split(output)).toHaveLength(2);
    expect(sent.worktreePath).toBe("/tmp/review");
    expect(sent.prompt).toContain(isRemote ? "Source: SSH (remote)" : "Source: local shell");
    expect(JSON.stringify(sent)).not.toContain("Private Staging");
  });

  it.each([true, false])("reveals only the original tracked command and preserves the unsent draft (available %s)", async (available) => {
    const reveal = vi.fn(() => available);
    const input = { paneId: "pane-3", rawText: "original", isRemote: true, cwd: "/srv/test" };
    renderWorkspace({
      codeReview: reviewProject("noBaseline"),
      onRevealTerminalCommand: reveal,
      promptRequest: {
        id: 13, source: "terminal-output", prompt: "Investigate", deliveryMode: "attach",
        attachments: [
          buildTerminalAttachment({ ...input, kind: "terminal_selection", titleFallback: "Selection" }),
          buildTerminalAttachment({ ...input, kind: "terminal_command", titleFallback: "No command ID" }),
          buildTerminalAttachment({ ...input, kind: "terminal_command", titleFallback: "Drawer command",
            paneId: "quick-drawer-pane", commandId: "drawer-id" }),
          buildTerminalAttachment({ ...input, kind: "terminal_command", titleFallback: "Tracked command", commandId: "run-1:c2" }),
        ],
      },
    });
    const message = await screen.findByRole("textbox", { name: "Message" });
    await waitFor(() => expect(message).toHaveValue("Investigate"));
    const preview = (title: string) => {
      const card = within(screen.getByText(title).closest<HTMLElement>(".agents-composer-attachment-card")!);
      fireEvent.click(card.getByRole("button", { name: "Preview" }));
      return card;
    };
    const name = "Show command in terminal";
    for (const title of ["Selection", "No command ID", "Drawer command"]) {
      expect(preview(title).queryByRole("button", { name })).toBeNull();
    }
    const card = preview("Tracked command");
    const excerpt = card.getByRole("textbox");
    fireEvent.change(excerpt, { target: { value: "edited excerpt" } });
    fireEvent.click(card.getByRole("button", { name }));
    expect(reveal).toHaveBeenCalledExactlyOnceWith("pane-3", "run-1:c2");
    const warning = /original command is no longer available/i;
    if (available) expect(screen.queryByText(warning)).toBeNull();
    else expect(await screen.findByText(warning)).toBeVisible();
    expect(message).toHaveValue("Investigate");
    expect(excerpt).toHaveValue("edited excerpt");
    expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();
  });

  it.each([false, true])("Docs handoff requires review, blocks changed files and sends only the selected excerpt (inline %s)", async (inline) => {
    const session = new Session();
    session.root = { id: "docs1", key: "folder", path: "/private", git: null, watching: true, name: null };
    const disk = { version: "1", text: "Share only this\nPRIVATE-APPENDIX" };
    const read = vi.spyOn(docs, "read").mockResolvedValue(disk);
    const links = vi.spyOn(docs, "links").mockResolvedValue({ projects: [], sources: [] });
    try {
      const source = await snapshotDoc(session, "repo-review", "private-name.md", "Share only this");
      const clear = vi.fn();
      driverMocks.runAgentCliTurn.mockResolvedValue({ content: "done", exitCode: 0 });
      renderWorkspace({
        codeReview: reviewProject("noBaseline"),
        docsBridge: { repo: source.repo, session, canTask: true, register: vi.fn(), openCode: vi.fn(),
          openDocs: vi.fn(), located: vi.fn(), clear, forward: vi.fn(), offer: { kind: "chat", source, draft: inline ? { message: "Check policy" } : undefined } },
        promptRequest: { id: 10, source: "docs", docsId: source.id, prompt: "", deliveryMode: "attach", originRepoKey: source.repo },
      });
      const input = await screen.findByRole("textbox", { name: "Message" });
      if (inline) {
        await waitFor(() => expect(input).toHaveValue("Check policy"));
        expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();
      } else {
        const attach = await screen.findByRole("button", { name: "Attach here" });
        fireEvent.change(input, { target: { value: "Check policy" } });
        fireEvent.click(attach);
      }
      expect(clear).toHaveBeenCalledWith(source.id);
      expect(input).toHaveValue("Check policy");
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      const review = await screen.findByRole("dialog", { name: "Review before sending" });
      expect(review).toHaveTextContent("Full prompt to send");
      const reviewed = review.querySelector("details pre")?.textContent;
      expect(review).toHaveTextContent("Share only this");
      expect(review).not.toHaveTextContent("PRIVATE-APPENDIX");
      const confirm = within(review).getByRole("button", { name: "Confirm and send" });
      read.mockResolvedValueOnce({ ...disk, version: "modified" });
      fireEvent.click(confirm);
      await screen.findByText(/A source or target changed/);
      expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();
      expect(input).toHaveValue("Check policy");
      fireEvent.click(confirm);
      await waitFor(() => expect(driverMocks.runAgentCliTurn).toHaveBeenCalledTimes(1));
      const sent = driverMocks.runAgentCliTurn.mock.calls[0][0] as RunAgentCliTurnInput;
      expect(reviewed).toContain("### Local Git setup");
      expect(sent.prompt).toBe(reviewed);
      expect(sent.prompt.split("Share only this")).toHaveLength(2);
      expect(sent.prompt).not.toMatch(/PRIVATE-APPENDIX|private-name|\/private/);
      const runs = await listAgentRuns(source.repo);
      const record = runs.find(run => run.prompt === "Check policy");
      expect(record?.attachedEvidenceSummaries).toEqual([{ kind: "docs", title: "Docs" }]);
      expect(JSON.stringify(record)).not.toMatch(/PRIVATE-APPENDIX|Share only this|private-name|\/private/);
    } finally {
      read.mockRestore();
      links.mockRestore();
    }
  });

  it("consumes cross-mode promptRequest into the composer, auto-mounts tables, and keeps Chat selected", async () => {
    const onConsumePromptRequest = vi.fn();
    renderWorkspace({
      codeReview: reviewProject(),
      promptRequest: {
        id: 7,
        source: "model",
        prompt: "Analyze public.orders schema",
        tableContext: { sourceId: mockSnapshot.sourceId, snapshotId: mockSnapshot.id, ids: ["public.orders"] },
        notice: "Mounted 1 table(s) and sent to Agent.",
      },
      onConsumePromptRequest,
    });

    await waitFor(() => {
      expect(onConsumePromptRequest).toHaveBeenCalledWith(7);
    });
    expect(screen.getByText("Mounted 1 table(s) and sent to Agent.")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("tab", { name: "Context" }));
    expect(screen.getByLabelText("public.orders")).toBeChecked();
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const preview = await screen.findByRole("dialog", { name: "Review before sending" });
    expect(preview).toHaveTextContent("public.orders");
    fireEvent.click(screen.getByRole("button", { name: "Exclude database context" }));
    expect(screen.queryByRole("button", { name: "Exclude database context" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to draft" }));
    expect(screen.getByPlaceholderText(/Message Codex/)).toHaveValue("Analyze public.orders schema");
    expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("tab", { name: "Task" }));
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

  it("keeps task delegation folded into the lead's execution settings beside Send", async () => {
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

    fireEvent.click(screen.getByRole("tab", { name: "Task" }));
    const task = within(screen.getByRole("tabpanel", { name: "Task" }));
    expect(task.queryByRole("button", { name: /Collaboration Mode|Task delegation/ })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    const autonomyTrigger = await screen.findByRole("button", { name: "Auto · Delegate" });
    expect(autonomyTrigger.parentElement?.parentElement).toContainElement(screen.getByRole("button", { name: "Send" }));
    expect(screen.queryByText("Codex · Delegate as needed")).toBeNull();
    expect(autonomyTrigger).toHaveAttribute("title", "Automatic execution · Delegate as needed");

    fireEvent.click(autonomyTrigger);
    const settings = screen.getByRole("dialog", { name: "Execution settings" });
    const delegation = within(settings).getByText("Task delegation", { selector: "summary" });
    expect(delegation.closest("details")).not.toHaveAttribute("open");
    const slider = screen.getByRole("slider", { name: "Confirmation policy" });
    expect(slider).toHaveAttribute("aria-valuenow", "3");
    expect(slider).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Reset to default" })).toBeNull();
    fireEvent.keyDown(slider, { key: "Home" });
    expect(slider).toHaveAttribute("aria-valuetext", "Step-by-Step (L1)");
    expect(slider.style.getPropertyValue("--agents-autonomy-position")).toBe("0");
    expect(autonomyTrigger).toHaveAccessibleName("Step-by-step · Delegate");
    fireEvent.keyDown(slider, { key: "End" });
    expect(slider).toHaveAttribute("aria-valuetext", "Goal-driven autonomy (L4)");
    expect(slider.style.getPropertyValue("--agents-autonomy-position")).toBe("1");
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(slider).toHaveAttribute("aria-valuetext", "Automatic execution (L3)");
    expect(autonomyTrigger).toHaveAccessibleName("Auto · Delegate");
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(slider).toHaveAttribute("aria-valuenow", "3");
    expect(slider).toHaveFocus();
    fireEvent.click(delegation);
    expect(screen.getByRole("radio", { name: "Delegate as needed" })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "Current agent only" }));
    const directTrigger = screen.getByRole("button", { name: "Current agent only" });
    expect(directTrigger).toBe(autonomyTrigger);
    expect(screen.queryByRole("slider", { name: "Confirmation policy" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(directTrigger).toHaveFocus();
    fireEvent.click(directTrigger);
    const reopenedDelegation = screen.getByText("Task delegation", { selector: "summary" });
    expect(reopenedDelegation).toHaveFocus();
    fireEvent.click(reopenedDelegation);
    fireEvent.click(screen.getByRole("radio", { name: "Force orchestration" }));
    expect(autonomyTrigger).toHaveAccessibleName("Auto · Orchestrate");
    const orchestratedSlider = screen.getByRole("slider", { name: "Confirmation policy" });
    fireEvent.keyDown(orchestratedSlider, { key: "Home" });
    expect(autonomyTrigger).toHaveAccessibleName("Step-by-step · Orchestrate");
    fireEvent.keyDown(orchestratedSlider, { key: "End" });
    expect(autonomyTrigger).toHaveAccessibleName("L4 · Orchestrate");

    fireEvent.click(screen.getByRole("button", { name: "Add Agent" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /· Orchestrate$|^Current agent only$/ })).toBeNull();
    });
  });

  it("renders auditable local habits checkbox as opt-in by default, mounts on check, and hides on history preview", async () => {
    recordWorkingTable(mockSnapshot.sourceId, objectId({ kind: "table", schema: "public", name: "orders" }));

    const view = renderWorkspace({ localAdaptationEnabled: true });
    fireEvent.click(screen.getByRole("tab", { name: "Context" }));

    const localCheckbox = screen.getByLabelText("Include local frequent tables & join habits");
    // Must be opt-in by default (unchecked, 0 chars mounted).
    expect(localCheckbox).not.toBeChecked();
    expect(screen.getByText("No objects attached")).toBeVisible();
    expect(screen.getByText(/Inspect local context \(1\)/)).toBeTruthy();

    // Checking opts in and mounts the local context.
    fireEvent.click(localCheckbox);
    expect(localCheckbox).toBeChecked();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Preview Context" })).toBeVisible();
    });

    // Unchecking disables Local Working Context and drops mounted char count back to 0.
    fireEvent.click(localCheckbox);
    expect(localCheckbox).not.toBeChecked();
    await waitFor(() => {
      expect(screen.getByText("No objects attached")).toBeVisible();
    });

    // Historical snapshot preview suppresses local context entirely.
    view.unmount();
    renderWorkspace({ localAdaptationEnabled: true, historyPreview: true });
    fireEvent.click(screen.getByRole("tab", { name: "Context" }));
    expect(screen.queryByLabelText("Include local frequent tables & join habits")).toBeNull();
  });

  it("blocks CLI turns when remoteAiAllowed is false and passes attachedDatabaseSourceId only when DB context is mounted", async () => {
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

    // 1. remoteAiAllowed=false blocks sending and disables DB context checkboxes.
    const blockedView = renderWorkspace({ codeReview: mockCodeReview, remoteAiAllowed: false });
    const blockedInput = await screen.findByPlaceholderText(/Message Codex/);
    fireEvent.change(blockedInput, { target: { value: "Hello" } });
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.click(screen.getByRole("tab", { name: "Context" }));
    expect(screen.getByRole("switch", { name: "Attach structure to message" })).toBeDisabled();
    expect(screen.queryByLabelText("public.orders")).not.toBeInTheDocument();
    blockedView.unmount();

    // 2. databaseRemoteAiAllowed=false prevents attaching DB context while allowing non-DB turns.
    driverMocks.runAgentCliTurn.mockResolvedValue({
      requestId: "req-1",
      providerSessionId: null,
      content: "OK",
      exitCode: 0,
      completedAt: "2026-12-04T00:00:00Z",
    });
    const dbBlockedView = renderWorkspace({ codeReview: mockCodeReview, databaseRemoteAiAllowed: false });
    const dbBlockedInput = await screen.findByPlaceholderText(/Message Codex/);
    fireEvent.click(screen.getByRole("tab", { name: "Context" }));
    expect(screen.getByRole("switch", { name: "Attach structure to message" })).toBeDisabled();
    expect(screen.queryByLabelText("public.orders")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    fireEvent.change(dbBlockedInput, { target: { value: "Explain build script" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(driverMocks.runAgentCliTurn).toHaveBeenCalledTimes(1);
    });
    const dbBlockedCall = driverMocks.runAgentCliTurn.mock.calls[0]?.[0] as { attachedDatabaseSourceId?: string | null } | undefined;
    expect(dbBlockedCall?.attachedDatabaseSourceId).toBeNull();
    dbBlockedView.unmount();

    // 3. When DB context is explicitly selected & allowed, attachedDatabaseSourceId is sent!
    driverMocks.runAgentCliTurn.mockClear();
    renderWorkspace({ codeReview: mockCodeReview, remoteAiAllowed: true, databaseRemoteAiAllowed: true });
    const input = await screen.findByPlaceholderText(/Message Codex/);
    fireEvent.click(screen.getByRole("tab", { name: "Context" }));
    fireEvent.click(screen.getByLabelText("public.orders"));
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    fireEvent.change(input, { target: { value: "Inspect orders schema" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(driverMocks.runAgentCliTurn).toHaveBeenCalledTimes(1);
    });
    const allowedCall = driverMocks.runAgentCliTurn.mock.calls[0]?.[0] as { attachedDatabaseSourceId?: string | null } | undefined;
    expect(allowedCall?.attachedDatabaseSourceId).toBe("src-1");
  });

  it("focuses the requested Worktree, distinguishes the saved project, and opens changes on demand", async () => {
    const project = { id: "review", key: "repo-review", name: "pr-297-review", git: "ready", baseline: "base", savedProjectId: "saved" } as const;
    const switchWorktree = vi.fn();
    const reviewPath = "/tmp/pr-297-review";
    const warningPath = "/tmp/pr-293-review";
    const codeReview: CodeReviewPlatform = {
      current: () => Promise.resolve(project), choose: () => Promise.resolve(null),
      changes: () => Promise.resolve({ files: [], limited: false, git: {
        branch: null, head: "fd8c0304", baseline: "base", baselineChanged: false, indexRevision: "review",
        worktrees: [{ name: "pr-297-review", path: reviewPath, current: true, branch: null, head: "fd8c0304", primary: false }],
      } }),
      directory: () => Promise.resolve({ entries: [], limited: false }),
      file: vi.fn(), switchWorktree,
      projects: {
        list: () => Promise.resolve({ projects: [{ id: "saved", name: "Opsique", path: "/tmp/opsique", pinned: false, missing: false }], groups: [] }),
        open: vi.fn(), relocate: vi.fn(), remove: vi.fn(), pin: vi.fn(), editGroups: vi.fn(),
      },
    };
    const linked = createSpecialistAgent({ repoKey: "repo-review", label: "PR reviewer", nativeTool: "codex", mandate: "Review PRs" });
    await saveAgentRole(linked);
    const entry = {
      name: "pr-293-review", path: warningPath, branch: null, headSha: "38d1554e",
      exists: true, dirtyFiles: 0, untrackedFiles: 0, unpushedCommits: 1,
      activeCliSessions: 0, activeTerminalSessions: 0, safeToClean: false, needsAttention: true,
      blockReasons: ["unpushed_commits"],
    };
    const onOpenWorktreeChanges = vi.fn();
    renderWorkspace({
      codeReview, onOpenWorktreeChanges,
      managedWorktrees: [{ entry, reference: "PR #293", agents: [{ id: linked.id, label: linked.label }] }],
      worktreeInspectRequest: { repoKey: "repo-review", path: warningPath, nonce: 1 },
    });

    const row = await screen.findByRole("article", { name: "pr-293-review" });
    await waitFor(() => expect(row).toHaveFocus());
    expect(screen.getByRole("tab", { name: "Context" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("button", { name: "Switch project · Opsique" })).toBeVisible();
    expect(await screen.findByText("Worktree · pr-297-review · fd8c0304", { exact: false })).toBeVisible();
    expect(switchWorktree).not.toHaveBeenCalled();
    fireEvent.click(await within(row).findByRole("button", { name: "Open linked agent PR reviewer" }));
    expect(screen.getByRole("tab", { name: /PR reviewer/ })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("tab", { name: "Context" }));
    fireEvent.click(within(screen.getByRole("article", { name: "pr-293-review" })).getByRole("button", { name: "View changes" }));
    expect(onOpenWorktreeChanges).toHaveBeenCalledWith(warningPath, "branch");
  });

  it("shows live and failed run activity in Terminal without resuming the in-flight session", async () => {
    const project = { id: "review", key: "repo-review", name: "Review", git: "ready", baseline: "base" } as const;
    const codeReview: CodeReviewPlatform = {
      current: () => Promise.resolve(project), choose: () => Promise.resolve(null),
      changes: () => Promise.resolve({ files: [], limited: false, git: {
        branch: null, head: "head", baseline: "base", baselineChanged: false, indexRevision: "review",
        worktrees: [{ name: "pr-297-review", path: "/tmp/pr-297-review", current: true, branch: null, head: "head", primary: false }],
      } }),
      directory: () => Promise.resolve({ entries: [], limited: false }),
      file: vi.fn(),
    };
    const spawn = vi.fn<TerminalPlatform["spawn"]>().mockResolvedValue({
      sessionId: "interactive-review", shellName: "zsh", initialCwd: "/tmp/pr-297-review",
    });
    const kill = vi.fn<TerminalPlatform["kill"]>().mockResolvedValue(undefined);
    const terminal: TerminalPlatform = {
      listProfiles: () => Promise.resolve([]), spawn, write: vi.fn().mockResolvedValue(undefined), resize: vi.fn(), ack: vi.fn(), kill,
      getCwd: () => Promise.resolve(null), openUrl: vi.fn(),
    };
    let fail: ((reason: string) => void) | undefined;
    driverMocks.runAgentCliTurn.mockImplementationOnce(() => new Promise<never>((_, reject) => { fail = reject; }));
    renderWorkspace({ codeReview, terminal });

    const prompt = await screen.findByPlaceholderText(/Message Codex/);
    fireEvent.change(prompt, { target: { value: "Audit the PR" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(driverMocks.runAgentCliTurn).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Starting Codex and waiting for its first event")).toBeVisible();
    const { requestId } = driverMocks.runAgentCliTurn.mock.calls[0][0] as { requestId: string };
    act(() => {
      for (const listen of driverMocks.cliTurnListeners) {
        listen({ requestId, kind: "session", providerSessionId: "session-297" });
        listen({ requestId, kind: "delta", text: "Fetched the changed files." });
        listen({ requestId, kind: "tool", toolName: "/bin/zsh -lc 'git --no-pager diff base...HEAD'",
          toolActivity: { id: "item_1", category: "command_execution", phase: "running" } });
      }
    });
    expect(screen.getByText("Checking the Git diff")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    expect(screen.getByText("Run activity")).toBeVisible();
    expect(screen.getByText("Checking the Git diff")).toBeVisible();
    const transcript = within(screen.getByText("Run activity").closest<HTMLElement>(".agents-chat-studio")!);
    expect(transcript.getByText("Fetched the changed files.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open interactive terminal" })).toBeNull();
    expect(spawn).not.toHaveBeenCalled();

    act(() => { fail?.("cli_failed::This conversation is open in another app"); });
    expect(await transcript.findByText(/Close it there, then return to Chat/)).toBeVisible();
    expect(transcript.getByText("Fetched the changed files.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Open interactive terminal" })).toBeEnabled();
    expect(spawn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Edit and retry" }));
    expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByPlaceholderText(/Message Codex/)).toHaveValue("Audit the PR");
    expect(driverMocks.runAgentCliTurn).toHaveBeenCalledTimes(1);

    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    try {
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
      fireEvent.click(screen.getByRole("button", { name: "Open interactive terminal" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Close interactive terminal" })).toBeEnabled());
      const toolbar = screen.getByRole("tab", { name: "Terminal" }).closest("header")!;
      expect(within(toolbar).getByRole("button", { name: "Close interactive terminal" })).toBeVisible();
      fireEvent.click(screen.getByRole("tab", { name: "Context" }));
      expect(screen.getByRole("tabpanel", { name: "Context" })).toBeVisible();
      expect(within(toolbar).queryByRole("button", { name: "Close interactive terminal" })).toBeNull();
      expect(kill).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
      expect(within(toolbar).getByRole("button", { name: "Close interactive terminal" })).toBeVisible();
      expect(spawn).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
      expect(within(toolbar).getByRole("status")).toHaveTextContent("Interactive terminal open");
      expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();
      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();

      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
      fireEvent.click(within(toolbar).getByRole("button", { name: "Close interactive terminal" }));
      await waitFor(() => expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true"));
      expect(kill).toHaveBeenCalledWith("interactive-review");
      expect(screen.getByPlaceholderText(/Message Codex/)).toHaveValue("Audit the PR");
      expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("records project checks as local tests even when the reviewer owns the dependency", async () => {
    renderWorkspace();
    await waitFor(() => expect(driverMocks.orchestratorListeners.length).toBeGreaterThan(0));
    const event = {
      contextId: "ctx", repoKey: "repo", worktreePath: "/tmp/task", leadSessionId: "lead",
      background: true, taskId: "task", taskRevision: 3, requestId: "local", delegationId: "test",
      targetRoleId: "reviewer", targetTool: "codex", stepId: "project-tests", mode: "verify",
    } as const;
    act(() => {
      for (const listener of driverMocks.orchestratorListeners) {
        listener({ ...event, kind: "delegation_started" });
        listener({ ...event, kind: "delegation_completed", status: "cancelled" });
      }
    });
    await waitFor(async () => expect(await listAgentRuns("repo")).toContainEqual(expect.objectContaining({
      id: "local", roleLabel: "Local tests", connectionName: "Local tests", nativeTool: null, status: "cancelled",
    })));
  });

  it.each(["cancelled", "blocked"] as const)("persists a %s pipeline review without reporting success", async status => {
    renderWorkspace();
    await waitFor(() => expect(driverMocks.orchestratorListeners.length).toBeGreaterThan(0));
    const event = {
      contextId: "ctx", repoKey: "repo", worktreePath: "/tmp/task", leadSessionId: "lead",
      background: true, taskId: "task", taskRevision: 7, requestId: "run", delegationId: "delegation", targetRoleId: "role",
      targetTool: "codex", mode: "read_only", title: "Review",
    } as const;
    act(() => {
      for (const listener of driverMocks.orchestratorListeners) {
        listener({ ...event, kind: "delegation_started" });
        listener({ ...event, kind: "delegation_completed", status });
      }
    });
    await waitFor(async () => expect(await listAgentRuns("repo")).toContainEqual(expect.objectContaining({
      id: "run", taskId: "task", taskRevision: 7, cliSandbox: "plan_readonly", status: status === "blocked" ? "failed" : "cancelled",
    })));
  });

  it("binds delegation providerSessionId to the event worktreePath even after switching active worktrees, and marks expired decisions interrupted", async () => {
    const mockProject = {
      id: "proj-1",
      key: "repo-demo",
      name: "DemoRepo",
      baseline: null,
      git: "ready" as const,
      savedProjectId: "saved-1",
    };
    const mockCodeReview: CodeReviewPlatform = {
      current: () => Promise.resolve(mockProject),
      choose: () => Promise.resolve(null),
      changes: () => Promise.resolve({
        files: [],
        limited: false,
        git: {
          branch: "main",
          baseline: "abc1234",
          head: "abc1234",
          baselineChanged: false,
          indexRevision: "rev-1",
          worktrees: [
            { path: "/tmp/wt-a", name: "wt-a", branch: "feat-a", head: "abc1234", primary: true, current: false, bare: false, detached: false },
            { path: "/tmp/wt-b", name: "wt-b", branch: "feat-b", head: "abc1234", primary: false, current: true, bare: false, detached: false },
          ],
        },
      }),
      directory: () => Promise.resolve({ entries: [], limited: false }),
      file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
      projects: {
        list: () => Promise.resolve({
          projects: [{ id: "saved-1", name: "DemoRepo", path: "/tmp/wt-b", pinned: false, missing: false }],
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
    await screen.findByPlaceholderText(/Message Codex/);
    await waitFor(() => {
      expect(driverMocks.orchestratorListeners.length).toBeGreaterThan(0);
      expect(driverMocks.cliTurnListeners.length).toBeGreaterThan(0);
    });

    // Emit delegation_started + streaming session + delegation_completed for /tmp/wt-a while active worktree is /tmp/wt-b!
    act(() => {
      for (const listener of driverMocks.orchestratorListeners) {
        listener({
          contextId: "ctx_wt_a",
          repoKey: "repo-demo",
          worktreePath: "/tmp/wt-a",
          leadSessionId: "lead",
          kind: "delegation_started",
          delegationId: "dlg_wt_a",
          requestId: "req_wt_a",
          targetRoleId: "role_dev",
          targetRoleLabel: "Dev",
          targetTool: "claude_code",
          mode: "read_only",
          title: "Review A",
          goal: "Inspect A",
        });
      }
    });
    act(() => {
      for (const listener of driverMocks.cliTurnListeners) {
        listener({
          requestId: "req_wt_a",
          kind: "session",
          providerSessionId: "sess_stream_a",
        });
      }
    });
    act(() => {
      for (const listener of driverMocks.orchestratorListeners) {
        listener({
          contextId: "ctx_wt_a",
          repoKey: "repo-demo",
          worktreePath: "/tmp/wt-a",
          leadSessionId: "lead",
          kind: "delegation_completed",
          delegationId: "dlg_wt_a",
          requestId: "req_wt_a",
          targetRoleId: "role_dev",
          targetRoleLabel: "Dev",
          targetTool: "claude_code",
          mode: "read_only",
          status: "completed",
          providerSessionId: "sess_final_a",
        });
      }
    });

    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("nodalstudio.agents.providerSessions.v1") ?? "{}") as Record<string, string>;
      expect(stored["repo-demo:/tmp/wt-a:role_dev:claude_code"]).toBe("sess_final_a");
      expect(stored["repo-demo:/tmp/wt-b:role_dev:claude_code"]).toBeUndefined();
    });

    // Start the turn that requests approval before simulating an expired response.
    let finishTurn: (() => void) | undefined;
    driverMocks.runAgentCliTurn.mockImplementationOnce((input: RunAgentCliTurnInput) => new Promise<AgentCliTurnResult>((resolve) => {
      finishTurn = () => resolve({ requestId: input.requestId, providerSessionId: null, content: "Interrupted",
        exitCode: 0, completedAt: new Date().toISOString() });
    }));
    fireEvent.change(screen.getByPlaceholderText(/Message Codex/), { target: { value: "Write code" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(driverMocks.runAgentCliTurn).toHaveBeenCalledTimes(1));
    const { orchestration } = driverMocks.runAgentCliTurn.mock.calls[0][0] as RunAgentCliTurnInput;
    if (!orchestration?.leadRunId) throw new Error("Expected a lead turn for the pending approval");
    driverMocks.respondAgentOrchestratorDecision.mockResolvedValue(false);
    act(() => {
      for (const listener of driverMocks.orchestratorListeners) {
        listener({
          contextId: "ctx_wt_a",
          repoKey: "repo-demo",
          worktreePath: "/tmp/wt-b",
          leadSessionId: orchestration.leadSessionId,
          leadRunId: orchestration.leadRunId,
          kind: "plan_updated",
          decisionId: "dec_expired_1",
          plan: {
            id: "plan_exp_1",
            repoKey: "repo-demo",
            leadRunId: orchestration.leadRunId,
            worktreePath: "/tmp/wt-b",
            title: "Approve write",
            userRequest: "Write code",
            acceptanceCriteria: ["Done"],
            constraints: [],
            autonomyLevel: "L2",
            approved: false,
            status: "awaiting_approval",
            steps: [],
            createdAt: "2026-12-04T00:00:00Z",
            updatedAt: "2026-12-04T00:00:00Z",
          },
        });
      }
    });

    const approveBtn = await screen.findByRole("button", { name: "Approve & Run" });
    fireEvent.click(approveBtn);
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("nodalstudio.agents.orchestration.v1") ?? "{}") as Record<string, {
        plansById: Record<string, { status: string }>;
        decisions: Array<{ decisionId: string; resolved: boolean; approved: boolean | null }>;
      }>;
      expect(stored["repo-demo"]?.plansById.plan_exp_1?.status).toBe("interrupted");
      expect(stored["repo-demo"]?.decisions[0]).toMatchObject({
        decisionId: "dec_expired_1",
        resolved: true,
        approved: false,
      });
    });
    await act(() => {
      finishTurn?.();
      return Promise.resolve();
    });
  });

  it("scopes GitHub review metadata per session, preserves review pill when taskId is null, persists externalRef, and clears on dispatch or non-GitHub prompt", async () => {
    const { listAgentRuns } = await import("../code-view/agents/agent-storage");
    const mockCodeReview: CodeReviewPlatform = {
      current: vi.fn().mockResolvedValue({
        id: "proj-gh",
        key: "repo-gh",
        name: "nodal-repo",
        git: "git",
        baseline: "abc1234",
      }),
      choose: vi.fn().mockResolvedValue(null),
      changes: vi.fn().mockResolvedValue({
        files: [],
        limited: false,
        git: {
          baseline: "abc1234",
          head: "def5678",
          worktrees: [{ path: "/tmp/wt-gh", current: true, branch: "main", head: "def5678", main: true }],
        },
      }),
      directory: vi.fn().mockResolvedValue({ entries: [], limited: false }),
      file: vi.fn().mockResolvedValue({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
    };

    const prRef = {
      provider: "github" as const,
      host: "github.com",
      repoId: "acme/nodal",
      owner: "acme",
      repo: "nodal",
      kind: "pr" as const,
      number: 108,
      url: "https://github.com/acme/nodal/pull/108",
    };

    driverMocks.runAgentCliTurn.mockResolvedValue({
      content: "Looks good",
      exitCode: 0,
      completedAt: "2026-12-06T00:10:00Z",
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const renderWithPrompt = (promptRequest?: AgentPromptRequest) => (
      <LocalAdaptationEnabled.Provider value={false}>
        <QueryClientProvider client={queryClient}>
          <AgentsWorkspace
            codeReview={mockCodeReview}
            snapshot={mockSnapshot}
            offlineMode={false}
            remoteAiAllowed={true}
            databaseRemoteAiAllowed={true}
            semantics={mockSemantics}
            ontologyDefinitions={[]}
            sidebarOpen={true}
            promptRequest={promptRequest}
            onOpenModelSettings={vi.fn()}
          />
        </QueryClientProvider>
      </LocalAdaptationEnabled.Provider>
    );

    const rendered = render(
      renderWithPrompt({
        id: 1,
        source: "github-task",
        prompt: "Audit PR #108",
        taskId: null,
        interactionMode: "review",
        externalRef: prRef,
      }),
    );

    // Review pill appears on the dedicated #108 PR session (keeping Lead Agent clean).
    expect(await screen.findByText("Read-Only Review")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /#108/ })).toHaveAttribute("aria-selected", "true");

    // Switching to Lead session does not leak the review pill.
    fireEvent.click(screen.getByRole("tab", { name: /Taoist Brows/ }));
    await waitFor(() => {
      expect(screen.queryByText("Read-Only Review")).toBeNull();
    });

    // Switch back to dedicated #108 session -> review pill is still intact on #108.
    fireEvent.click(screen.getByRole("tab", { name: /#108/ }));
    expect(await screen.findByText("Read-Only Review")).toBeInTheDocument();
    const composer = await screen.findByPlaceholderText(/Message Codex/);
    fireEvent.change(composer, { target: { value: "Keep this unsent draft" } });

    // Non-GitHub promptRequest clears GitHub metadata for the active session.
    rendered.rerender(
      renderWithPrompt({
        id: 2,
        source: "code-comments",
        prompt: "Unrelated question",
      }),
    );
    await waitFor(() => {
      expect(screen.queryByText("Read-Only Review")).toBeNull();
      expect(screen.getByPlaceholderText(/Message Codex/)).toHaveValue("Keep this unsent draft\n\nUnrelated question");
    });
    expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const reviewDialog = await screen.findByRole("dialog", { name: "Review before sending" });
    expect(reviewDialog).toHaveTextContent("Keep this unsent draft");
    expect(reviewDialog).toHaveTextContent("Unrelated question");
    expect(reviewDialog).toHaveTextContent("Code review");
    fireEvent.click(screen.getByRole("button", { name: "Back to draft" }));
    expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();

    // Send a new GitHub prompt with externalRef and dispatch the turn.
    const { saveAgentTask } = await import("../code-view/agents/agent-storage");
    await saveAgentTask({
      id: "task-108", repoKey: "repo-gh", revision: 2, stage: "review", deviceWorktreePath: "/tmp/wt-gh",
      title: "Review", goal: "", acceptanceCriteria: "", externalRef: prRef, baseCommit: null, targetCommit: null,
      isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [], createdAt: "", updatedAt: "",
    });
    rendered.rerender(
      renderWithPrompt({
        id: 3,
        source: "github-task",
        prompt: "Audit PR #108 carefully",
        worktreePath: "/tmp/wt-gh",
        taskId: "task-108",
        taskRevision: 2,
        interactionMode: "review",
        externalRef: prRef,
      }),
    );
    expect(await screen.findByText("Read-Only Review")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const preserved = await screen.findByRole("dialog", { name: "Review before sending" });
    expect(preserved).toHaveTextContent("Keep this unsent draft");
    expect(preserved).toHaveTextContent("Audit PR #108 carefully");
    fireEvent.click(within(preserved).getByRole("button", { name: "Confirm and send" }));

    // Review pill clears right after dispatch and persisted run carries externalRef + taskId + plan_readonly sandbox.
    await waitFor(() => {
      expect(screen.queryByText("Read-Only Review")).toBeNull();
    });
    expect(driverMocks.runAgentCliTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        cliSandbox: "plan_readonly",
      }),
    );
    await waitFor(async () => {
      const runs = await listAgentRuns("repo-gh");
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        roleId: "gh-pr-108",
        taskId: "task-108",
        taskRevision: 2,
        externalRef: prRef,
      });
    });
  });

  it.each(["disabled", "running", "failure", "completed"])("reports GitHub dispatch only after CLI evidence (%s)", async outcome => {
    const receipt = vi.fn<NonNullable<React.ComponentProps<typeof AgentsWorkspace>["onPromptReceipt"]>>();
    let finish!: (result: AgentCliTurnResult) => void;
    let fail!: (reason: Error) => void;
    driverMocks.runAgentCliTurn.mockImplementationOnce(() => new Promise<AgentCliTurnResult>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    }));
    const codeReview: CodeReviewPlatform = {
      current: vi.fn().mockResolvedValue({ id: "repo", key: "repo", name: "demo", git: "ready", baseline: "abc" }),
      choose: vi.fn(), directory: vi.fn(), file: vi.fn(),
      changes: vi.fn().mockResolvedValue({ files: [], limited: false, git: { branch: "main", head: "abc",
        worktrees: [{ path: "/tmp/dispatch", branch: "main", current: true, primary: true }] } }),
    };
    renderWorkspace({ codeReview, remoteAiAllowed: outcome !== "disabled", onPromptReceipt: receipt,
      promptRequest: { id: 18, source: "github-task", prompt: "Fix packaging", interactionMode: "develop",
        externalRef: { provider: "github", host: "github.com", repoId: "acme/app", owner: "acme", repo: "app",
          kind: "issue", number: 18, url: "https://github.com/acme/app/issues/18" },
        worktreePath: "/tmp/dispatch", autoStart: true, notice: "Already started" } });
    const states = () => receipt.mock.calls.map(([item]) => item.state);
    if (outcome === "disabled") {
      await waitFor(() => expect(states()).toContain("draft"));
      expect(screen.getByDisplayValue("Fix packaging")).toBeVisible();
      expect(driverMocks.runAgentCliTurn).not.toHaveBeenCalled();
      expect(screen.queryByText("Already started")).toBeNull();
      return;
    }
    await waitFor(() => expect(driverMocks.runAgentCliTurn).toHaveBeenCalledOnce());
    expect(states()).toEqual(["accepted"]);
    const { requestId } = driverMocks.runAgentCliTurn.mock.calls[0][0] as RunAgentCliTurnInput;
    const emit = (id: string) => act(() => driverMocks.cliTurnListeners.forEach(handler => handler({ requestId: id, kind: "delta", text: "Hello" })));
    emit("not-this-turn");
    expect(states()).toEqual(["accepted"]);
    if (outcome === "running") {
      emit(requestId);
      emit(requestId);
      expect(states()).toEqual(["accepted", "started"]);
    }
    if (outcome === "failure") fail(new Error("launch failed"));
    else finish({ requestId, providerSessionId: null, content: "ok", exitCode: 0, completedAt: "2026-12-06T00:12:00Z" });
    await waitFor(() => expect(states().at(-1)).toBe(outcome === "failure" ? "failed" : "completed"));
    if (outcome === "failure") expect(states()).not.toContain("started");
    emit(requestId);
    expect(states().at(-1)).toBe(outcome === "failure" ? "failed" : "completed");
  });

  it("auto-starts a dedicated read-only PR session in the isolated worktree when autoStart is true and reuses the session", async () => {
    const { listAgentRoles } = await import("../code-view/agents/agent-storage");
    const mockCodeReview: CodeReviewPlatform = {
      current: vi.fn().mockResolvedValue({
        id: "proj-gh-auto",
        key: "repo-gh-auto",
        name: "nodal-repo",
        git: "git",
        baseline: "abc1234",
      }),
      choose: vi.fn().mockResolvedValue(null),
      changes: vi.fn().mockResolvedValue({
        files: [],
        limited: false,
        git: {
          baseline: "abc1234",
          head: "def5678",
          worktrees: [{ path: "/tmp/wt-main", current: true, branch: "main", head: "def5678", main: true }],
        },
      }),
      directory: vi.fn().mockResolvedValue({ entries: [], limited: false }),
      file: vi.fn().mockResolvedValue({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
    };

    const prRef = {
      provider: "github" as const,
      host: "github.com",
      repoId: "acme/nodal",
      owner: "acme",
      repo: "nodal",
      kind: "pr" as const,
      number: 42,
      url: "https://github.com/acme/nodal/pull/42",
    };

    let finishReview!: () => void;
    driverMocks.runAgentCliTurn.mockImplementationOnce((input: RunAgentCliTurnInput) => new Promise<AgentCliTurnResult>(resolve => {
      finishReview = () => resolve({ requestId: input.requestId, providerSessionId: null, content: "Done",
        exitCode: 0, completedAt: "2026-12-06T00:12:00Z" });
    })).mockResolvedValue({
      content: "Audit complete: no blocking issues.",
      exitCode: 0,
      completedAt: "2026-12-06T00:12:00Z",
    });

    const onConsumePromptRequest = vi.fn();
    const receipt = vi.fn<NonNullable<React.ComponentProps<typeof AgentsWorkspace>["onPromptReceipt"]>>();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderWithReq = (promptRequest?: AgentPromptRequest) => (
      <LocalAdaptationEnabled.Provider value={false}>
        <QueryClientProvider client={queryClient}>
          <AgentsWorkspace
            codeReview={mockCodeReview}
            snapshot={mockSnapshot}
            offlineMode={false}
            remoteAiAllowed={true}
            databaseRemoteAiAllowed={true}
            semantics={mockSemantics}
            ontologyDefinitions={[]}
            sidebarOpen={true}
            promptRequest={promptRequest}
            onConsumePromptRequest={onConsumePromptRequest}
            onPromptReceipt={receipt}
            onOpenModelSettings={vi.fn()}
          />
        </QueryClientProvider>
      </LocalAdaptationEnabled.Provider>
    );

    const { saveAgentTask } = await import("../code-view/agents/agent-storage");
    await saveAgentTask({
      id: "task-pr-42", repoKey: "repo-gh-auto", revision: 1, stage: "review", deviceWorktreePath: "/tmp/wt-pr-42-review",
      title: "Review", goal: "", acceptanceCriteria: "", externalRef: prRef, baseCommit: null, targetCommit: null,
      isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [], createdAt: "", updatedAt: "",
    });
    const rendered = render(
      renderWithReq({
        id: 50,
        taskId: "task-pr-42",
        taskRevision: 1,
        source: "github-task",
        prompt: "Review PR #42 in isolated worktree",
        sessionLabel: "#42 feat(auth): Global provisioning",
        worktreePath: "/tmp/wt-pr-42-review",
        interactionMode: "review",
        externalRef: prRef,
        autoStart: true,
        notice: "Launched local Agent for #42.",
      }),
    );

    await waitFor(() => {
      expect(driverMocks.runAgentCliTurn).toHaveBeenCalledTimes(1);
    });
    expect(onConsumePromptRequest).toHaveBeenCalledWith(50);
    const cliTurnCall = driverMocks.runAgentCliTurn.mock.calls[0]?.[0] as {
      worktreePath: string;
      cliSandbox?: string;
      prompt: string;
    };
    expect(cliTurnCall.worktreePath).toBe("/tmp/wt-pr-42-review");
    expect(cliTurnCall).toMatchObject({ taskBinding: {
      repoKey: "repo-gh-auto", id: "task-pr-42", revision: 1, deviceWorktreePath: "/tmp/wt-pr-42-review",
    } });
    expect(driverMocks.computeWorkspaceDiffFingerprint).toHaveBeenCalledWith("/tmp/wt-pr-42-review");
    expect(cliTurnCall.cliSandbox).toBe("plan_readonly");
    expect(cliTurnCall.prompt).toContain("Review PR #42 in isolated worktree");

    const savedRoles = await listAgentRoles("repo-gh-auto");
    const dedicated = savedRoles.find((r) => r.id === "gh-pr-42");
    expect(dedicated).toMatchObject({
      id: "gh-pr-42",
      label: "#42 feat(auth): Global provisioning",
      runtime: { useWorkspaceDefault: true, cliSandbox: "plan_readonly" },
      externalRef: prRef,
    });

    // A busy dedicated session leaves a second dispatch as a draft.
    rendered.rerender(
      renderWithReq({
        id: 51,
        source: "github-task",
        prompt: "Follow up on PR #42",
        sessionLabel: "#42 feat(auth): Global provisioning",
        worktreePath: "/tmp/wt-pr-42-review",
        interactionMode: "review",
        externalRef: prRef,
        autoStart: true,
      }),
    );

    await waitFor(() => {
      expect(onConsumePromptRequest).toHaveBeenCalledWith(51);
    });
    const rosterTabs = screen.getByRole("tablist", { name: "Project Agent Roster" }).querySelectorAll('[role="tab"]');
    expect(rosterTabs).toHaveLength(2);
    expect(screen.getByDisplayValue("Follow up on PR #42")).toBeInTheDocument();
    expect(driverMocks.runAgentCliTurn).toHaveBeenCalledOnce();
    expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ id: 51, state: "draft" }));
    finishReview();
    await waitFor(() => expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ id: 50, state: "completed" })));
    for (const [id, taskRevision, worktreePath] of [
      [95, 2, "/tmp/wt-pr-42-review"], [96, 1, "/tmp/wt-main"], [97, 1, null],
    ] as const) {
      rendered.rerender(renderWithReq({ id, source: "github-task", prompt: "Do not dispatch",
        taskId: "task-pr-42", taskRevision, worktreePath, externalRef: prRef, autoStart: true }));
      await waitFor(() => expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ id, state: "rejected" })));
      expect(driverMocks.runAgentCliTurn).toHaveBeenCalledOnce();
    }
    rendered.rerender(renderWithReq({ id: 99, source: "github-task", prompt: "Wrong host", worktreePath: "/tmp/wt-pr-42-review",
      interactionMode: "review", externalRef: { ...prRef, host: "enterprise.example.org" }, autoStart: true }));
    await waitFor(() => expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ id: 99, state: "rejected" })));
    expect(driverMocks.runAgentCliTurn).toHaveBeenCalledOnce();
    rendered.rerender(renderWithReq({ id: 52, source: "github-task", prompt: "One more detail", worktreePath: "/tmp/wt-pr-42-review",
      interactionMode: "review", externalRef: prRef, autoStart: false }));
    await waitFor(() => expect(onConsumePromptRequest).toHaveBeenCalledWith(52));
    expect(screen.getByPlaceholderText(/Message Codex/)).toHaveValue("Follow up on PR #42\n\nOne more detail");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(driverMocks.runAgentCliTurn).toHaveBeenCalledTimes(2));
    expect(driverMocks.runAgentCliTurn).toHaveBeenLastCalledWith(expect.objectContaining({
      worktreePath: "/tmp/wt-pr-42-review",
    }));
    await waitFor(() => expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ id: 52, state: "completed" })));
    expect(screen.queryByDisplayValue("Follow up on PR #42")).not.toBeInTheDocument();
  });
});
