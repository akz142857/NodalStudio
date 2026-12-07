import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CompareWorktreeDiffEntry, WorktreeBootstrapConfigPreview } from "../../../platform/agent-cli-driver";
import type { NativeAgentToolStatus } from "../../../platform/agent-tools";
import type { AgentNativeTool } from "../../code-view/agents/agent-types";
import { AgentCompareModal, type AgentCompareLaunchRequest } from "./AgentCompareModal";
import { AgentComparePanel } from "./AgentComparePanel";
import type { CompareRunRecord } from "./compare-run";

const TOOL_LABELS: Record<AgentNativeTool, string> = {
  codex: "Codex",
  claude_code: "Claude Code",
  antigravity: "Google Antigravity",
  opencode: "OpenCode",
};

const NATIVE_TOOLS: NativeAgentToolStatus[] = [
  { id: "claude_code", displayName: "Claude Code", binaryName: "claude", available: true, launchSupported: true, resolvedPath: "/usr/local/bin/claude", launchMode: "terminal" },
  { id: "codex", displayName: "Codex", binaryName: "codex", available: true, launchSupported: true, resolvedPath: "/usr/local/bin/codex", launchMode: "terminal" },
];

describe("AgentCompareModal", () => {
  it("shows locked base commit, bootstrap status, and launches with 2 candidates", () => {
    const onLaunch = vi.fn<(req: AgentCompareLaunchRequest) => void>();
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
        nativeTools={NATIVE_TOOLS}
        defaultTool="claude_code"
        toolLabels={TOOL_LABELS}
        launching={false}
        onDismiss={vi.fn()}
        onLaunch={onLaunch}
      />,
    );

    expect(screen.getByText("main@abcdef12")).toBeTruthy();
    expect(screen.getByText(/Bootstrap: 1 copy · 1 link/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Launch Compare" }));

    expect(onLaunch).toHaveBeenCalledTimes(1);
    expect(onLaunch.mock.calls[0][0].prompt).toBe("Fix login timeout retry");
    expect(onLaunch.mock.calls[0][0].candidates).toHaveLength(2);
    expect(onLaunch.mock.calls[0][0].candidates[0].tool).toBe("claude_code");
    expect(onLaunch.mock.calls[0][0].candidates[1].tool).toBe("codex");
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

    render(
      <AgentComparePanel
        compareRun={compareRun}
        activeSessionId="cmp-1-cand-1"
        diffsByPath={diffsByPath}
        liveTurnsBySessionId={{}}
        latestRunBySessionId={new Map()}
        toolLabels={TOOL_LABELS}
        refreshingDiff={false}
        onRefreshDiff={vi.fn()}
        onSelectSession={onSelectSession}
        onStopCandidate={vi.fn()}
        onReviewInCode={onReviewInCode}
        onCleanCandidate={vi.fn()}
        onKeepAndCleanOthers={onKeepAndCleanOthers}
        onDismiss={vi.fn()}
      />,
    );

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
  });
});
