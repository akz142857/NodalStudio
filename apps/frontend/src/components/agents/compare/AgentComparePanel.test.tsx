import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CompareWorktreeDiffEntry, WorktreeBootstrapConfigPreview } from "../../../platform/agent-cli-driver";
import type { AgentNativeTool } from "../../code-view/agents/agent-types";
import { usesAppleKeyboard } from "../../command-shortcuts";
import { buildDefaultWorkspaceConfig, resolveEffectiveAgentRuntime } from "../model-picker/engine-capabilities";
import { AgentCompareModal, type AgentCompareLaunchRequest } from "./AgentCompareModal";
import { AgentComparePanel } from "./AgentComparePanel";
import type { CompareAgentOption, CompareRunRecord } from "./compare-run";

const TOOL_LABELS: Record<AgentNativeTool, string> = {
  codex: "Codex",
  claude_code: "Claude Code",
  antigravity: "Google Antigravity",
  opencode: "OpenCode",
};

const WORKSPACE_DEFAULTS = buildDefaultWorkspaceConfig("codex");
const AGENTS: CompareAgentOption[] = ([
  { id: "coder", label: "Coder", nativeTool: "codex", model: "gpt-5.4" },
  { id: "reviewer", label: "Reviewer", nativeTool: "codex", model: null },
  { id: "tester", label: "Tester", nativeTool: "antigravity", model: null },
  { id: "planner", label: "Planner", nativeTool: "claude_code", model: null },
] as const).map(({ id, label, nativeTool, model }) => ({
  id,
  label,
  portraitId: "taoist-brows",
  runtime: resolveEffectiveAgentRuntime({ nativeTool, model }, WORKSPACE_DEFAULTS, nativeTool),
}));

describe("AgentCompareModal", () => {
  it("compares existing agents, allows the same engine twice, and caps selection at three", () => {
    const onLaunch = vi.fn<(req: AgentCompareLaunchRequest) => Promise<string | null>>().mockResolvedValue(null);
    const onDismiss = vi.fn();
    const command = usesAppleKeyboard() ? { metaKey: true } : { ctrlKey: true };
    const bootstrapConfig: WorktreeBootstrapConfigPreview = {
      configSources: [".worktreeinclude", ".nodalstudio/worktree.json"],
      copyPatterns: [".env.local"],
      symlinkPaths: ["node_modules"],
      warnings: [],
    };

    render(
      <AgentCompareModal
        initialPrompt="Fix login timeout retry"
        baseCommit="abcdef1234567890"
        baseBranch="main"
        bootstrapConfig={bootstrapConfig}
        agents={AGENTS}
        toolLabels={TOOL_LABELS}
        workspaceDefaults={WORKSPACE_DEFAULTS}
        catalogs={{}}
        onLoadCatalog={vi.fn()}
        launching={false}
        onDismiss={onDismiss}
        onLaunch={onLaunch}
      />,
    );

    expect(screen.getByText("main@abcdef12")).toBeTruthy();
    expect(screen.getByText(/Bootstrap: 1 copy · 1 link/)).toBeTruthy();

    const launch = screen.getByRole("button", { name: "Start Comparison" });
    const task = screen.getByRole("textbox", { name: "Task" });
    expect(launch).toBeDisabled();
    fireEvent.keyDown(task, { key: "Enter", ...command });
    expect(onLaunch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: /Coder/ }));
    expect(launch).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /Reviewer/ }));
    expect(screen.getByRole("status")).toHaveTextContent("2 of 3 selected");
    const coderSettings = screen.getByRole("button", { name: "Run settings for Coder" });
    const reviewerSettings = screen.getByRole("button", { name: "Run settings for Reviewer" });
    expect(reviewerSettings).toHaveTextContent("Engine default");
    fireEvent.click(coderSettings);
    let modelPicker = screen.getByRole("dialog", { name: "Codex · Model" });
    expect(coderSettings.closest("li")).not.toContainElement(modelPicker);
    fireEvent.click(within(modelPicker).getByRole("option", { name: "GPT-5.4 Mini" }));
    expect(coderSettings).toHaveTextContent("GPT-5.4 Mini");
    fireEvent.click(reviewerSettings);
    expect(coderSettings).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(coderSettings);
    modelPicker = screen.getByRole("dialog", { name: "Codex · Model" });
    expect(reviewerSettings).toHaveAttribute("aria-expanded", "false");
    const model = within(modelPicker).getByRole("option", { name: "GPT-5.4 Mini", selected: true });
    model.focus();
    fireEvent.keyDown(model, { key: "Escape", isComposing: true });
    expect(coderSettings).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(model, { key: "Escape" });
    expect(coderSettings).toHaveFocus();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Codex · Model" })).not.toBeInTheDocument();
    fireEvent.keyDown(task, { key: "Enter" });
    fireEvent.keyDown(task, { key: "Enter", isComposing: true, ...command });
    expect(onLaunch).not.toHaveBeenCalled();
    fireEvent.keyDown(task, { key: "Enter", ...command });
    const request = onLaunch.mock.calls[0][0];
    expect(request.prompt).toBe("Fix login timeout retry");
    expect(request.agents.map(({ id }) => id)).toEqual(["coder", "reviewer"]);
    expect(request.agents[0].overrides?.model).toBe("gpt-5.4-mini");

    const tester = screen.getByRole("checkbox", { name: "Tester" });
    fireEvent.click(tester);
    expect(screen.getByRole("status")).toHaveTextContent("3 selected. Deselect one to choose another.");
    expect(screen.getByRole("checkbox", { name: /Planner/ })).toBeDisabled();
    fireEvent.click(tester);
    expect(screen.getByRole("checkbox", { name: /Planner/ })).toBeEnabled();
  });
  it("keeps chosen specialists above filtered results and retains selection across searches", () => {
    const agents = [
      ...AGENTS,
      ...Array.from({ length: 6 }, (_, i) => ({ ...AGENTS[2], id: `tester-${i + 1}`, label: `Tester ${i + 1}` })),
    ];
    render(
      <AgentCompareModal
        initialPrompt="Fix login timeout retry"
        baseCommit="abcdef1234567890"
        baseBranch="main"
        bootstrapConfig={null}
        agents={agents}
        toolLabels={TOOL_LABELS}
        workspaceDefaults={WORKSPACE_DEFAULTS}
        catalogs={{}}
        onLoadCatalog={vi.fn()}
        launching={false}
        onDismiss={vi.fn()}
        onLaunch={vi.fn()}
      />,
    );
    const search = screen.getByRole("searchbox", { name: "Search specialists" });
    fireEvent.change(search, { target: { value: "Tester 6" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Tester 6" }));
    fireEvent.change(search, { target: { value: "Codex" } });
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    expect(screen.getAllByRole("checkbox")[0]).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Tester 6" }).closest("li")).toHaveAttribute("data-pinned");
    expect(screen.queryByRole("checkbox", { name: "Tester 1" })).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Coder" })).toBeEnabled();
    fireEvent.change(search, { target: { value: "No match" } });
    expect(screen.getByText("No other matching specialists")).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "Tester 6" })).toBeChecked();
  });
});

describe("AgentComparePanel", () => {
  it("renders side-by-side diff scorecards, review in code, and keep-winner confirmation", () => {
    const onSelectSession = vi.fn();
    const onReviewInCode = vi.fn();
    const onKeepAndCleanOthers = vi.fn();

    const compareRun: CompareRunRecord = {
      id: "cmp-1",
      repoKey: "repo-1",
      prompt: "Optimize schema diff performance",
      baseCommitSha: "deadbeef1234",
      baseBranch: "main",
      selectedWinnerId: null,
      createdAt: "2026-12-07T08:00:00Z",
      updatedAt: "2026-12-07T08:00:00Z",
      candidates: [
        {
          id: "cand-1",
          label: "Claude Code",
          tool: "claude_code",
          model: null,
          sessionId: "cmp-1-cand-1",
          worktreePath: "/tmp/wt-claude",
          worktreeName: "compare-1-claude",
          branch: "compare/1/claude",
          bootstrap: {
            configSources: [".worktreeinclude"],
            copiedFiles: [".env.local"],
            symlinkedPaths: ["node_modules"],
            skipped: [],
            warnings: [],
          },
        },
        {
          id: "cand-2",
          label: "Codex",
          tool: "codex",
          model: null,
          sessionId: "cmp-1-cand-2",
          worktreePath: "/tmp/wt-codex",
          worktreeName: "compare-1-codex",
          branch: "compare/1/codex",
        },
      ],
    };

    const diffsByPath: Record<string, CompareWorktreeDiffEntry> = {
      "/tmp/wt-claude": {
        worktreePath: "/tmp/wt-claude",
        exists: true,
        branch: "compare/1/claude",
        headCommit: "deadbeef1234",
        commitsAhead: 0,
        changedFiles: 2,
        additions: 42,
        deletions: 10,
        files: [
          { path: "crates/schema-diff/src/lib.rs", status: "M", additions: 30, deletions: 10 },
          { path: "crates/schema-diff/src/index.rs", status: "A", additions: 12, deletions: 0 },
        ],
        activeCliSessions: 0,
        activeTerminalSessions: 0,
        safeToClean: false,
      },
      "/tmp/wt-codex": {
        worktreePath: "/tmp/wt-codex",
        exists: true,
        branch: "compare/1/codex",
        headCommit: "112233445566",
        commitsAhead: 1,
        changedFiles: 1,
        additions: 15,
        deletions: 4,
        files: [
          { path: "crates/schema-diff/src/lib.rs", status: "M", additions: 15, deletions: 4 },
        ],
        activeCliSessions: 0,
        activeTerminalSessions: 0,
        safeToClean: false,
      },
    };

    const panel = (record: CompareRunRecord) => <AgentComparePanel
        indexedCandidates
        compareRun={record}
        activeSessionId="cmp-1-cand-1"
        diffsByPath={diffsByPath}
        liveTurnsBySessionId={{}}
        latestRunBySessionId={new Map()}
        toolLabels={TOOL_LABELS}
        refreshingDiff={false}
        onRefreshDiff={vi.fn()}
        onSelectSession={onSelectSession}
        onCopy={vi.fn()}
        onStopCandidate={vi.fn()}
        onReviewInCode={onReviewInCode}
        onCleanCandidate={vi.fn()}
        onKeepAndCleanOthers={onKeepAndCleanOthers}
        onDismiss={vi.fn()}
      />;
    const { rerender } = render(panel(compareRun));

    expect(screen.getByText("2 files · +42 / -10")).toBeTruthy();
    expect(screen.getByText("1 files · +15 / -4")).toBeTruthy();
    expect(screen.getByText("1 commit(s) ahead")).toBeTruthy();
    expect(screen.getByText(/Bootstrapped: 1 copied · 1 linked/)).toBeTruthy();

    fireEvent.click(screen.getAllByRole("button", { name: "Review in Code" })[0]);
    expect(onReviewInCode).toHaveBeenCalledWith(compareRun.candidates[0]);

    // First click opens inline confirmation, second click invokes cleanup of others
    fireEvent.click(screen.getAllByRole("button", { name: "Keep & Clean Others" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm Clean 1" }));
    expect(onKeepAndCleanOthers).toHaveBeenCalledWith(compareRun.candidates[0]);

    fireEvent.click(screen.getAllByRole("button", { name: "Session" })[1]);
    expect(onSelectSession).toHaveBeenCalledWith(compareRun.candidates[1]);
    rerender(panel({ ...compareRun, candidates: compareRun.candidates.map((c, i) => i === 0 ? c : {
      ...c, agentId: "specialist", cleaned: true,
      lastDiff: { changedFiles: 3, additions: 17, deletions: 9, headCommit: "112233445566", commitsAhead: 1 },
    }) }));
    expect(screen.getByText("3 files · +17 / -9")).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Session" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Review in Code" })).toHaveLength(1);
  });
});
