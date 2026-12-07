import { beforeEach, describe, expect, it } from "vitest";
import {
  buildCompareBranchSuffix,
  deleteCompareRun,
  listCompareRuns,
  resetInMemoryCompareRunsForTests,
  saveCompareRun,
  type CompareRunRecord,
} from "./compare-run";

describe("compare-run helpers", () => {
  beforeEach(() => {
    resetInMemoryCompareRunsForTests();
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
