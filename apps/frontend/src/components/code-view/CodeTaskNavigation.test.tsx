import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { CodeReviewPlatform } from "../../platform/code-review";
import { codeReviewPrDiffFiles, type GitHubTaskDetail } from "../../platform/github";
import { ActiveTaskProvider } from "../github/ActiveTaskContext";
import { resetInMemoryAgentStoreForTests, saveAgentTask } from "./agents/agent-storage";
import type { AgentTaskRecord } from "./agents/agent-types";
import { CodeReviewWorkspace } from "./CodeReviewWorkspace";
import type { CodeTaskDetailProps } from "./github/CodeTaskDetail";

vi.mock("../../platform/github", async (original) => ({
  ...(await original<typeof import("../../platform/github")>()),
  codeReviewCreateManagedWorktree: vi.fn(() => Promise.resolve({ ...prTree, reused: true })),
  githubRecordManagedWorktree: vi.fn().mockResolvedValue(undefined),
  githubListManagedWorktrees: vi.fn().mockResolvedValue([]),
  codeReviewPrDiffFiles: vi.fn(() => Promise.resolve({ baseSha, headSha, mergeBaseSha: baseSha, files: [] })),
}));

vi.mock("./github/CodeTaskDetail", () => ({
  CodeTaskDetail: ({ item, onReviewPrInCode, onSendToAgent }: CodeTaskDetailProps) => {
    const detail: GitHubTaskDetail = { item, body: "", hasHiddenHtmlComments: false, comments: [],
      checks: [], linkedPrs: [], fetchedAt: item.updatedAt, fromCache: true };
    return <>
      <button onClick={() => void onReviewPrInCode(detail)}>Open test PR</button>
      <button onClick={() => onSendToAgent("Check", "review", detail)}>Prepare test PR</button>
    </>;
  },
}));

const baseSha = "1".repeat(40);
const headSha = "2".repeat(40);
const prTree = { path: "/tmp/pr", name: "PR", head: headSha, branch: null, primary: false };
const issueTree = { path: "/tmp/issue", name: "Issue", head: baseSha, branch: "feature", primary: true };
const project = { id: "pr", key: "pr-root", repoKey: "repo", name: "PR", git: "ready", baseline: headSha } as const;
const destination = { ...project, id: "issue", key: "issue-root", name: "Issue", baseline: baseSha };
const issue: AgentTaskRecord = {
  id: "issue-b", repoKey: "repo", title: "Issue B", goal: "", acceptanceCriteria: "", stage: "develop",
  revision: 1, deviceWorktreePath: issueTree.path, baseCommit: null, targetCommit: null, isWorktreeSnapshot: false,
  diffFingerprint: null, contextPaths: [], createdAt: "2026-01-01", updatedAt: "2026-01-01",
};
const pr: AgentTaskRecord = {
  ...issue, id: "pr-a", title: "PR A", deviceWorktreePath: prTree.path,
  externalRef: { provider: "github", owner: "org", repo: "shop", repoId: "123", kind: "pr", number: 42,
    host: "github.com", url: "https://github.com/org/shop/pull/42", baseSha, headSha },
};

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  resetInMemoryAgentStoreForTests();
  await saveAgentTask(issue);
});

function openWorkspace() {
  const send = vi.fn(() => false);
  const changes = vi.fn((id: string) => Promise.resolve({
    files: [], staged: [], unstaged: [], limited: false,
    git: { branch: id === project.id ? null : issueTree.branch, baseline: baseSha, baselineChanged: false,
      indexRevision: "index", worktrees: [
        { ...prTree, current: id === project.id }, { ...issueTree, current: id === destination.id },
      ] },
  }));
  const switchWorktree = vi.fn().mockResolvedValue(destination);
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project), choose: vi.fn(), file: vi.fn(), changes,
    directory: () => Promise.resolve({ entries: [], limited: false }),
    switchWorktree,
  };
  const { container } = render(<QueryClientProvider client={new QueryClient()}>
    <ActiveTaskProvider repoKey="repo">
      <CodeReviewWorkspace api={api} sidebarId="project-sidebar" sidebarOpen setSidebarOpen={vi.fn()}
        outlineId="outline" outlineOpen={false} offlineMode onSendGitHubTaskToAgent={send}
        externalModalRequest={{ kind: "brief", task: pr, nonce: 1 }} />
    </ActiveTaskProvider>
  </QueryClientProvider>);
  return { container, send, changes, switchWorktree };
}

it("never loads a PR range when the Agent inbox refuses a prepared task", async () => {
  const { send, switchWorktree } = openWorkspace();
  fireEvent.click(await screen.findByText("Prepare test PR"));
  await waitFor(() => expect(send).toHaveBeenCalled());
  expect(codeReviewPrDiffFiles).not.toHaveBeenCalled();
  expect(switchWorktree).not.toHaveBeenCalled();
  expect(localStorage.getItem("nodalstudio:github:active-task:repo")).toBeNull();
});

it("drops PR A before the Issue B checkout loads its changes", async () => {
  const { container, changes, switchWorktree } = openWorkspace();
  fireEvent.click(await screen.findByText("Open test PR"));
  await screen.findByRole("region", { name: "#42" });
  expect(codeReviewPrDiffFiles).toHaveBeenCalledWith(project.id, baseSha, headSha);
  fireEvent.click(container.querySelector('button[data-navigation-item="tasks"]')!);
  fireEvent.click(await screen.findByText(/Task worktrees/));
  const panel = within(container.querySelector<HTMLElement>(".code-parallel-tasks")!);
  fireEvent.click(await panel.findByRole("button", { name: /Issue B/ }));
  await waitFor(() => expect(changes).toHaveBeenCalledWith(destination.id));
  expect(switchWorktree).toHaveBeenCalledWith(project.id, issueTree.path);
  expect(localStorage.getItem("nodalstudio:github:active-task:repo")).toBe(issue.id);
  expect(codeReviewPrDiffFiles).not.toHaveBeenCalledWith(destination.id, baseSha, headSha);
});

it("keeps the PR and task selection when a manual worktree switch is cancelled", async () => {
  const { switchWorktree } = openWorkspace();
  fireEvent.click(await screen.findByText("Open test PR"));
  await screen.findByRole("region", { name: "#42" });
  const selected = localStorage.getItem("nodalstudio:github:active-task:repo");
  switchWorktree.mockRejectedValueOnce(new Error("codeEditPending"));
  fireEvent.click(screen.getByLabelText(/Switch worktree ·/));
  const trees = within(screen.getByRole("group", { name: "Worktrees" }));
  fireEvent.click(trees.getByRole("button", { name: /\/tmp\/issue/ }));
  await screen.findByText(/Finish saving or discard your changes/);
  expect(screen.getByRole("region", { name: "#42" })).toBeVisible();
  expect(localStorage.getItem("nodalstudio:github:active-task:repo")).toBe(selected);
});
