import { beforeEach, describe, expect, it } from "vitest";
import type { NativeAgentToolStatus } from "../../../platform/agent-tools";
import type { AgentNativeTool } from "../../code-view/agents/agent-types";
import {
  buildCompareBranchSuffix,
  buildDefaultCompareCandidates,
  deleteCompareRun,
  listCompareRuns,
  resetInMemoryCompareRunsForTests,
  saveCompareRun,
  type CompareRunRecord,
} from "./compare-run";

const TOOL_LABELS: Record<AgentNativeTool, string> = {
  codex: "Codex",
  claude_code: "Claude Code",
  antigravity: "Google Antigravity",
  opencode: "OpenCode",
};

describe("compare-run helpers", () => {
  beforeEach(() => {
    resetInMemoryCompareRunsForTests();
  });

  it("prefers two distinct installed streamable engines by default", () => {
    const tools: NativeAgentToolStatus[] = [
      { id: "claude_code", displayName: "Claude Code", binaryName: "claude", available: true, launchSupported: true, resolvedPath: "/usr/local/bin/claude", launchMode: "terminal" },
      { id: "codex", displayName: "Codex", binaryName: "codex", available: true, launchSupported: true, resolvedPath: "/usr/local/bin/codex", launchMode: "terminal" },
      { id: "antigravity", displayName: "Google Antigravity", binaryName: "agy", available: true, launchSupported: true, resolvedPath: "/Applications/Antigravity.app", launchMode: "app" },
    ];
    const candidates = buildDefaultCompareCandidates(tools, "claude_code", TOOL_LABELS);
    expect(candidates).toHaveLength(2);
    expect(candidates[0].tool).toBe("claude_code");
    expect(candidates[1].tool).toBe("codex");
    expect(candidates[0].label).toBe("Claude Code");
    expect(candidates[1].label).toBe("Codex");
  });

  it("falls back to A/B slots of the same engine when only one streamable engine is installed", () => {
    const tools: NativeAgentToolStatus[] = [
      { id: "codex", displayName: "Codex", binaryName: "codex", available: true, launchSupported: true, resolvedPath: "/usr/local/bin/codex", launchMode: "terminal" },
    ];
    const candidates = buildDefaultCompareCandidates(tools, "codex", TOOL_LABELS);
    expect(candidates).toHaveLength(2);
    expect(candidates[0].tool).toBe("codex");
    expect(candidates[1].tool).toBe("codex");
    expect(candidates[0].label).toBe("Codex A");
    expect(candidates[1].label).toBe("Codex B");
  });

  it("sanitizes candidate branch suffixes safely", () => {
    expect(buildCompareBranchSuffix({ label: "Claude Code (Fast)!", tool: "claude_code" }, 0)).toBe(
      "1-claude-code-fast",
    );
    expect(buildCompareBranchSuffix({ label: "方案一", tool: "codex" }, 1)).toBe("2-opt-2");
  });

  it("persists, sorts, and deletes compare runs in memory when desktop store is unavailable", async () => {
    const run1: CompareRunRecord = {
      id: "cmp-1",
      repoKey: "repo-demo",
      prompt: "Refactor auth flow",
      baseCommitSha: "abc1234567890",
      baseBranch: "main",
      candidates: [
        {
          id: "cand-1",
          label: "Claude Code",
          tool: "claude_code",
          model: null,
          sessionId: "cmp-1-cand-1",
          worktreePath: "/tmp/wt-1",
          worktreeName: "compare-1-a",
          branch: "compare/1/a",
        },
        {
          id: "cand-2",
          label: "Codex",
          tool: "codex",
          model: null,
          sessionId: "cmp-1-cand-2",
          worktreePath: "/tmp/wt-2",
          worktreeName: "compare-1-b",
          branch: "compare/1/b",
        },
      ],
      selectedWinnerId: null,
      createdAt: "2026-12-07T08:00:00Z",
      updatedAt: "2026-12-07T08:00:00Z",
    };
    await saveCompareRun(run1);
    const listed = await listCompareRuns("repo-demo");
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe("cmp-1");

    await deleteCompareRun("repo-demo", "cmp-1");
    expect(await listCompareRuns("repo-demo")).toHaveLength(0);
  });
});
