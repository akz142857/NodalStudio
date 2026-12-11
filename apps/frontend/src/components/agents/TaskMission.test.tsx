import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { getPlatform, type SchemaChangeSet } from "../../platform";
import { computeWorkspaceDiffFingerprint } from "../../platform/agent-cli-driver";
import { reportSnapshot } from "../../test/schema-report-fixture";
import type { AgentRunRecord, AgentTaskRecord } from "../code-view/agents/agent-types";
import { TaskMission } from "./TaskMission";

vi.mock("../../platform/agent-cli-driver", async (original) => ({
  ...await original<typeof import("../../platform/agent-cli-driver")>(),
  computeWorkspaceDiffFingerprint: vi.fn().mockResolvedValue({ headCommit: "head", fingerprint: "diff", dirtyFiles: [] }),
}));

afterEach(() => vi.restoreAllMocks());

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

it.each([false, true])("revalidates the task's saved Model pair on open (snapshot replaced: %s)", async (replaced) => {
  const before = { ...reportSnapshot, id: "before", fingerprint: "old-schema" };
  const after = { ...reportSnapshot, id: "after", fingerprint: "new-schema" };
  const changes: SchemaChangeSet = {
    id: "schema-diff", beforeSnapshotId: before.id, afterSnapshotId: after.id, createdAt: after.capturedAt,
    operations: [], riskSummary: { high: 0, medium: 0, low: 0, informational: 0 },
  };
  const platform = getPlatform();
  let replaceOnOpen = false;
  const getSnapshot = vi.spyOn(platform, "getSnapshot").mockImplementation(id => Promise.resolve(id === before.id ? before : {
    ...after, fingerprint: replaceOnOpen ? "different-schema" : after.fingerprint,
  }));
  const compare = vi.spyOn(platform, "compareSnapshots").mockResolvedValue(changes);
  const task: AgentTaskRecord = {
    id: "migration", repoKey: "repo", title: "Migrate orders", goal: "Migrate orders", acceptanceCriteria: "Check schema",
    stage: "develop", revision: 1, deviceWorktreePath: "/tree/migration", baseCommit: "base", targetCommit: "head",
    diffFingerprint: "diff", isWorktreeSnapshot: false, contextPaths: [], createdAt: "2026-12-08", updatedAt: "2026-12-08",
    attachedEvidence: { schemaComparison: {
      sourceId: before.sourceId, beforeId: before.id, beforeFingerprint: before.fingerprint,
      afterId: after.id, afterFingerprint: after.fingerprint, headCommit: "previous-head", diffFingerprint: "previous-diff",
    } },
  };
  const onOpenCodeDiff = vi.fn();
  const onOpenModelComparison = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <TaskMission task={task} repoKey="repo" runs={[]} onOpenCodeDiff={onOpenCodeDiff} onOpenModelComparison={onOpenModelComparison} />
  </QueryClientProvider>);

  fireEvent.click(screen.getByRole("button", { name: "Local Changes" }));
  fireEvent.click(screen.getByRole("button", { name: "Committed changes" }));
  expect(onOpenCodeDiff.mock.calls).toEqual([[task.deviceWorktreePath, "local"], [task.deviceWorktreePath, "branch"]]);
  fireEvent.click(await screen.findByText(/Verification ·.*review/i));
  replaceOnOpen = replaced;
  fireEvent.click(screen.getByRole("button", { name: "Open Model comparison" }));

  if (replaced) {
    expect(await screen.findByRole("alert")).toHaveTextContent("The attached snapshot comparison is unavailable or has changed.");
    expect(compare).not.toHaveBeenCalled();
    expect(onOpenModelComparison).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(onOpenModelComparison).toHaveBeenCalledExactlyOnceWith(after, changes));
    expect(compare).toHaveBeenCalledExactlyOnceWith(before.id, after.id);
  }
  expect(getSnapshot.mock.calls).toEqual([[before.id], [after.id], [before.id], [after.id]]);
});
