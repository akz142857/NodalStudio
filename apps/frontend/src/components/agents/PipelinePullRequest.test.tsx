import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useGitHubTaskStatusSync } from "../../lib/github-sync";
import { githubGetPackagingStatus, type GitHubTaskStatusSnapshot } from "../../platform/github";
import { listAgentTasks, saveAgentTask } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { PipelinePullRequest } from "./PipelinePullRequest";

vi.mock("../../lib/github-sync", async (original) => ({
  ...await original<typeof import("../../lib/github-sync")>(),
  useGitHubTaskStatusSync: vi.fn(),
}));
vi.mock("../code-view/agents/agent-storage", () => ({
  listAgentTasks: vi.fn(),
  saveAgentTask: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../platform/github", async original => ({
  ...await original<typeof import("../../platform/github")>(),
  githubGetPackagingStatus: vi.fn(),
}));

const task: AgentTaskRecord = {
  id: "task", repoKey: "repo", title: "Task", goal: "Deliver it", acceptanceCriteria: "Run tests",
  stage: "develop", revision: 1, deviceWorktreePath: "/worktrees/task",
  baseCommit: "base", targetCommit: "tested-head", isWorktreeSnapshot: false,
  diffFingerprint: "tested-diff", contextPaths: [], createdAt: "2026-12-11", updatedAt: "2026-12-11",
  externalRef: {
    provider: "github", host: "github.com", repoId: "1", owner: "sample", repo: "tasks",
    kind: "issue", number: 1, url: "https://github.com/sample/tasks/issues/1",
    linkedPrNumber: 9, linkedPrUrl: "https://github.com/sample/tasks/pull/9",
  },
};

function status(patch: Partial<GitHubTaskStatusSnapshot> = {}) {
  vi.mocked(useGitHubTaskStatusSync).mockReturnValue({
    data: {
      kind: "pr", number: 9, title: "Draft", state: "open", isDraft: true,
      checkState: "success", checks: [], headSha: "tested-head", assignees: [], requestedReviewers: [],
      checksSyncedAt: "2026-12-11T12:00:00Z",
      updatedAt: "2026-12-11", fetchedAt: "2026-12-11", fromCache: false,
      rateLimitRemaining: null, rateLimitResetAt: null, ...patch,
    },
    isLoading: false, isFetching: false, isRateLimitPaused: false, error: null, parsedError: null,
    lastSyncedAt: "2026-12-11", refreshNow: vi.fn().mockResolvedValue(undefined),
  });
}

beforeEach(() => vi.clearAllMocks());

it("shows that a different PR head requires verification even when its CI passed", () => {
  status({ headSha: "changed-head" });
  render(<PipelinePullRequest task={task} verifiedHead="tested-head" offline={false} />);
  expect(screen.getByText("PR head needs verification")).toBeVisible();
  expect(screen.queryByText("CI Passing")).not.toBeInTheDocument();
  expect(saveAgentTask).not.toHaveBeenCalled();
});

it("shows a verified PR with passing checks as awaiting merge after it leaves draft", () => {
  status({ isDraft: false });
  render(<PipelinePullRequest task={task} verifiedHead="tested-head" offline={false} />);
  expect(screen.getByText("Awaiting merge")).toBeVisible();
  expect(saveAgentTask).not.toHaveBeenCalled();
});

it("keeps published CI visible as history while the local checkout needs verification", () => {
  status({ checks: [{ name: "build", status: "completed", conclusion: "success", detailsUrl: null }] });
  const publishedTask = { ...task, externalRef: { ...task.externalRef!, pipelineVerifiedHeadSha: "tested-head" } };
  render(<PipelinePullRequest task={publishedTask} verifiedHead={null} offline={false} />);
  expect(screen.getByText("CI for the previously verified commit")).toBeVisible();
  expect(screen.getByText("build · success")).toBeVisible();
  expect(screen.queryByText("CI Passing")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Revise after CI failure" })).not.toBeInTheDocument();
});

it("hands the failed checks from the matching PR head into rework", () => {
  const failedCheck = { name: "test", status: "completed", conclusion: "failure", detailsUrl: null };
  status({ checkState: "failure", checks: [failedCheck] });
  const rework = vi.fn();
  render(<PipelinePullRequest task={task} verifiedHead="tested-head" offline={false} onRework={rework} />);
  fireEvent.click(screen.getByRole("button", { name: "Revise after CI failure" }));
  expect(rework).toHaveBeenCalledWith({ headSha: "tested-head", number: 9, checks: [failedCheck] });
});

it("updates the original linked task when GitHub confirms the merge", async () => {
  status({ state: "merged", mergeConfirmed: true });
  const latest = { ...task, title: "Updated task title" };
  vi.mocked(listAgentTasks).mockResolvedValue([latest]);
  render(<PipelinePullRequest task={task} verifiedHead="tested-head" offline={false} />);
  await waitFor(() => expect(saveAgentTask).toHaveBeenCalledWith({ ...latest, stage: "done" }));
});

it("keeps previously observed checks visible without reporting readiness when one check source failed", () => {
  status({ isDraft: false, checksError: "network::Check runs unavailable",
    checks: [{ name: "build", status: "completed", conclusion: "success", detailsUrl: null }] });
  render(<PipelinePullRequest task={task} verifiedHead="tested-head" offline={false} />);
  expect(screen.getByText("Waiting for CI results")).toBeVisible();
  expect(screen.getByText("Pending GitHub refresh")).toBeVisible();
  expect(screen.getByText("build · success")).toBeVisible();
  expect(screen.queryByText("Awaiting merge")).not.toBeInTheDocument();
});

it("allows rework from a live conditional check response that reuses the cached payload", () => {
  const failedCheck = { name: "test", status: "completed", conclusion: "failure", detailsUrl: null };
  status({ fromCache: true, checkState: "failure", checks: [failedCheck] });
  render(<PipelinePullRequest task={task} verifiedHead="tested-head" offline={false} onRework={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Revise after CI failure" })).toBeVisible();
});

it("tracks packages on the merge commit and requires every configured artifact", async () => {
  status({ state: "merged", headSha: "changed-head", mergeCommitSha: "merge-commit", baseBranch: "main" });
  vi.mocked(githubGetPackagingStatus).mockResolvedValue({
    sha: "merge-commit", fetchedAt: "2026-12-11T00:00:00Z",
    run: { id: 123, status: "completed", conclusion: "success" },
    artifacts: [{ name: "macOS", expiresAt: "2099-01-01T00:00:00Z" }],
  });
  render(<QueryClientProvider client={new QueryClient()}>
    <PipelinePullRequest task={task} verifiedHead="tested-head"
      packaging={{ workflow: "package.yml", artifacts: ["macOS", "Windows-${{ github.sha }}"] }} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByText("Required packaging artifacts unavailable"));
  expect(screen.getByText("Windows-merge-commit · Missing or expired")).toBeVisible();
  expect(githubGetPackagingStatus).toHaveBeenCalledWith({
    host: "github.com", owner: "sample", repo: "tasks", sha: "merge-commit", branch: "main",
    workflow: "package.yml", artifacts: ["macOS", "Windows-merge-commit"], background: true,
  });
  expect(saveAgentTask).not.toHaveBeenCalled();
});

it("shows cached packaging status offline without requesting GitHub", async () => {
  status({ state: "merged", mergeCommitSha: "merge-commit", baseBranch: "main", fromCache: true });
  vi.mocked(githubGetPackagingStatus).mockResolvedValue({
    sha: "merge-commit", fetchedAt: "2026-12-11T00:00:00Z",
    run: { id: 123, status: "completed", conclusion: "success" },
    artifacts: [{ name: "macOS", expiresAt: "2099-01-01T00:00:00Z" }],
  });
  render(<QueryClientProvider client={new QueryClient()}>
    <PipelinePullRequest task={task} verifiedHead="tested-head" offline
      packaging={{ workflow: "package.yml", artifacts: ["macOS"] }} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByText("Packaging artifacts available"));
  expect(screen.getByText("macOS · Available")).toBeVisible();
  expect(githubGetPackagingStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cacheOnly: true }));
  expect(saveAgentTask).not.toHaveBeenCalled();
});
