import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { TaskMission } from "./TaskMission";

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
