import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { computeWorkspaceDiffFingerprint } from "../../platform/agent-cli-driver";
import type { AgentRunRecord, AgentTaskRecord } from "../code-view/agents/agent-types";
import { TaskMission } from "./TaskMission";

vi.mock("../../platform/agent-cli-driver", async (original) => ({
  ...await original<typeof import("../../platform/agent-cli-driver")>(),
  computeWorkspaceDiffFingerprint: vi.fn().mockResolvedValue({ headCommit: "head", fingerprint: "diff", dirtyFiles: [] }),
}));

it("shows the associated task and worktree without offering to start another conversation", () => {
  const task: AgentTaskRecord = {
    id: "task", repoKey: "repo", title: "Inspect the ledger", goal: "Inspect the ledger",
    acceptanceCriteria: "Check the schema diff", stage: "plan", revision: 1, deviceWorktreePath: "/tree/B",
    baseCommit: "base", targetCommit: "head", diffFingerprint: "diff", isWorktreeSnapshot: true,
    contextPaths: [], createdAt: "2026-12-08", updatedAt: "2026-12-08",
  };
  render(<QueryClientProvider client={new QueryClient()}>
    <TaskMission task={task} repoKey="repo" worktreeName="B" runs={[]} />
  </QueryClientProvider>);
  expect(screen.getByText("Inspect the ledger")).toBeVisible();
  expect(screen.getByText("Task worktree · B")).toBeVisible();
  expect(screen.getByText("Check the schema diff")).toBeVisible();
  expect(screen.queryByText("Verification")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /New task|Open conversation/ })).not.toBeInTheDocument();
});

it("surfaces localized verification status and flags stale test runs once checkout loads", async () => {
  vi.mocked(computeWorkspaceDiffFingerprint).mockResolvedValueOnce({ headCommit: "new-head", fingerprint: "new-diff", dirtyFiles: [] });
  const task: AgentTaskRecord = {
    id: "task-2", repoKey: "repo", title: "Verify billing", goal: "Verify billing end to end",
    acceptanceCriteria: "All tests pass", stage: "test", revision: 1, deviceWorktreePath: "/tree/B",
    baseCommit: "base", targetCommit: "head", diffFingerprint: "diff", isWorktreeSnapshot: false,
    contextPaths: [], createdAt: "2026-12-08", updatedAt: "2026-12-08",
    attachedEvidence: { modelMigrationMarkdown: "ALTER TABLE orders ADD COLUMN status TEXT;" },
  };
  const run: AgentRunRecord = {
    id: "run-1", repoKey: "repo", taskId: "task-2", roleId: "lead", roleLabel: "Lead",
    mode: "native_agent", nativeTool: "codex", isOverride: false, connectionId: null,
    connectionName: null, provider: null, model: null, endpointHost: null,
    prompt: "test", responseText: "ok", status: "completed", baseCommit: "base",
    targetCommit: "head", diffFingerprint: "diff", contextSummary: [], startedAt: "2026-12-08T00:00:00Z",
    completedAt: "2026-12-08T00:01:00Z", errorCode: null, errorMessage: null,
    testEvidence: { passed: false, summary: "1 assertion failed", command: "pnpm test" },
  };
  render(<QueryClientProvider client={new QueryClient()}>
    <TaskMission task={task} repoKey="repo" worktreeName="B" runs={[run]} />
  </QueryClientProvider>);
  expect(screen.getByText("Verify billing end to end")).toBeVisible();
  const summary = await screen.findByText(/Verification · Failed · Needs review/);
  expect(summary).toBeVisible();
  fireEvent.click(summary);
  expect(await screen.findByText(/Test result · Failed · Needs review/)).toBeVisible();
});
