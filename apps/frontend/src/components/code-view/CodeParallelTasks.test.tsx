import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { getAgentPipeline, type ProjectPipeline } from "../../platform/agent-pipeline";
import { setTaskExecuting } from "../agents/task-execution";
import type { AgentTaskRecord, GitHubExternalRef } from "./agents/agent-types";
import { scopedTask, taskForExternalRef, taskRefKey, taskWorktree } from "./code-parallel";
import { CodeParallelTasks } from "./CodeParallelTasks";

vi.mock("../../platform/agent-pipeline", async (original) => ({
  ...(await original<typeof import("../../platform/agent-pipeline")>()),
  getAgentPipeline: vi.fn(),
  onAgentPipelineChange: vi.fn().mockResolvedValue(() => undefined),
}));

const ref: GitHubExternalRef = { provider: "github", owner: "company", repo: "example", repoId: "123",
  kind: "issue", number: 9, host: "github.com", url: "https://github.com/company/example/issues/9" };
const first = { id: "first", repoKey: "repo", stage: "develop", title: "Stock", revision: 2,
  deviceWorktreePath: "/private/tmp/stock", externalRef: ref } as AgentTaskRecord;
const second = { ...first, id: "second", title: "Orders", deviceWorktreePath: "/tmp/orders" };
const stock = { name: "Stock", path: "/tmp/stock", branch: "fix/stock", head: "abc", primary: true, current: true };
const orders = { ...stock, name: "Orders", path: "/tmp/orders", branch: "fix/orders", primary: false, current: false };
const trees = [stock, orders];
const managed = trees.map(tree => ({ repoKey: "repo", externalKey: taskRefKey(ref), worktreePath: tree.path,
  headSha: null, branch: tree.branch, purpose: "develop" as const, updatedAt: "" }));

it("requires a deliberate choice for a shared issue or checkout and verifies the managed branch", () => {
  expect(scopedTask([first, second])).toBeUndefined();
  expect(scopedTask([first, second], second.id)).toBe(second);
  expect(scopedTask([second])).toBe(second);
  expect(taskForExternalRef(ref, "repo", [first, second], managed)).toEqual({ task: null, managed: null, ambiguous: true });
  expect(taskForExternalRef(ref, "repo", [first, second], managed, second.id))
    .toEqual({ task: second, managed: managed[1], ambiguous: false });
  expect(taskForExternalRef({ ...ref, host: "other.example.com" }, "repo", [first], managed).task).toBeNull();
  expect(taskForExternalRef(ref, "other", [first], managed).task).toBeNull();
  expect(taskWorktree(first, trees, managed)).toEqual(stock);
  expect(taskWorktree(first, [orders], managed)).toBeNull();
  expect(taskWorktree(first, [{ ...stock, branch: "main" }], managed)).toBeNull();
  expect(taskWorktree(first, [stock, stock], managed)).toBeNull();
  expect(taskWorktree({ ...first, deviceWorktreePath: null }, trees, managed)).toBeNull();
});

it("uses only live acknowledgements and current plan revisions, and never opens a missing checkout", async () => {
  const data: ProjectPipeline = {
    limits: { project: 2, codex: 1, claude_code: 1, antigravity: 1 },
    plans: [first, second].map((task, i) => ({
      planId: task.id, planVersion: 1, repoKey: task.repoKey, taskId: task.id,
      taskRevision: i ? 2 : 1, worktreePath: task.deviceWorktreePath!, paused: false, taskCancelled: i === 1,
    })),
    runs: [{ id: "run", planId: "first", planVersion: 1, state: "running", stepId: "write", writes: true, engine: "codex", attempt: 1,
      cancelRequested: false, decisionId: null, updatedAtMs: 100, recoveredAtMs: null, resultJson: null }],
    events: [],
  };
  vi.mocked(getAgentPipeline).mockResolvedValue(data);
  const onOpen = vi.fn().mockResolvedValue(undefined);
  const tasks = [first, second, { ...second, id: "shared", title: "Audit" },
    { ...first, id: "missing", title: "Missing", deviceWorktreePath: "/tmp/removed" },
    { ...first, id: "other", title: "Foreign", repoKey: "another" }];
  render(<QueryClientProvider client={new QueryClient()}>
    <CodeParallelTasks repoKey="repo" projectPath="/tmp/stock" tasks={tasks}
      worktrees={trees} managed={managed} busy={false} onOpen={onOpen} />
  </QueryClientProvider>);
  expect(getAgentPipeline).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Task worktrees (4)"));
  expect(await screen.findByText("Cancelled")).toBeVisible();
  expect(screen.queryByText("Running")).toBeNull();
  expect(screen.queryByText("Foreign")).toBeNull();
  expect(screen.getAllByText(/one writer/)).toHaveLength(2);
  act(() => setTaskExecuting("running", first));
  expect(screen.getByText("Running")).toBeVisible();
  act(() => setTaskExecuting("running", null));
  expect(screen.queryByText("Running")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Missing/ }));
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Orders/ }));
  expect(onOpen).toHaveBeenCalledWith(second);
  await waitFor(() => expect(screen.getByRole("button", { name: /Orders/ })).toBeEnabled());
});
