/// <reference types="node" />
import { webcrypto } from "node:crypto";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../../i18n";
import { useGitHubSyncStore } from "../../../lib/github-sync";
import { getPlatform, type SchemaChangeSet } from "../../../platform";
import { checkoutStamp, evidenceTaskBinding } from "../../agents/task-evidence";
import { prepareEvidence } from "../../github/migration-evidence";
import { reportSnapshot } from "../../../test/schema-report-fixture";
import * as agentCliDriver from "../../../platform/agent-cli-driver";
import * as agentPipeline from "../../../platform/agent-pipeline";
import type {
  GitHubAccountSummary,
  GitHubCommentItem,
  GitHubDraftPrResult,
  GitHubTaskDetail,
  GitHubTaskItem,
  GitRemoteInfo,
} from "../../../platform/github";
import * as githubApi from "../../../platform/github";
import * as agentStorage from "../agents/agent-storage";
import { resetInMemoryAgentStoreForTests } from "../agents/agent-storage";
import type { AgentTaskRecord } from "../agents/agent-types";
import { CodeAgentDispatchModal } from "./CodeAgentDispatchModal";
import { CodeDraftPrModal, type CodeDraftPrModalProps } from "./CodeDraftPrModal";
import { addLineComment } from "../code-review-line-comments";
import { prReviewKey } from "../code-review-scope";
import { collectPrSummaryInput } from "./pr-summary-input";
import { CodeReviewSummaryModal } from "./CodeReviewSummaryModal";
import { CodeStartWorkModal } from "./CodeStartWorkModal";
import { CodeTaskDetail } from "./CodeTaskDetail";
import { CodeTasksPanel } from "./CodeTasksPanel";

vi.mock("../../../platform/github", async () => {
  const actual = await vi.importActual<typeof import("../../../platform/github")>("../../../platform/github");
  return {
    ...actual,
    codeReviewListGitRemotes: vi.fn(),
    codeReviewReadPrTemplate: vi.fn(),
    codeReviewCreateManagedWorktree: vi.fn(),
    codeReviewGitPushBranch: vi.fn(),
    githubListAccounts: vi.fn(),
    githubDetectGhAccounts: vi.fn(),
    githubGetRepoBinding: vi.fn(),
    githubSetRepoBinding: vi.fn(),
    githubListTasks: vi.fn(),
    githubGetTaskDetail: vi.fn(),
    githubAssignIssue: vi.fn(),
    githubCreateDraftPr: vi.fn(),
    githubPostPrSummaryComment: vi.fn(),
    githubListManagedWorktrees: vi.fn(),
    githubRecordManagedWorktree: vi.fn(),
  };
});

function TestWrapper({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
          },
        },
      }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      <I18nProvider value={useI18n("en")}>{children}</I18nProvider>
    </QueryClientProvider>
  );
}

function renderWithI18n(ui: ReactNode) {
  return render(<TestWrapper>{ui}</TestWrapper>);
}

const SAMPLE_REMOTE: GitRemoteInfo = {
  name: "origin",
  url: "https://github.com/octocat/hello-world.git",
  host: "github.com",
  owner: "octocat",
  repo: "hello-world",
  isGithubLike: true,
};

const SAMPLE_ACCOUNT: GitHubAccountSummary = {
  id: "acc_1",
  host: "github.com",
  login: "octocat",
  source: "pat",
  scopes: ["repo"],
  avatarUrl: null,
  updatedAt: "2026-12-06T00:00:00Z",
};

function makeTaskItem(overrides: Partial<GitHubTaskItem> = {}): GitHubTaskItem {
  return {
    kind: "issue",
    number: 42,
    title: "Fix login redirect loop",
    state: "open",
    isDraft: false,
    author: "octocat",
    authorAssociation: "OWNER",
    assignees: [],
    requestedReviewers: [],
    checkState: null,
    linkedPrNumbers: [],
    updatedAt: "2026-12-06T01:00:00Z",
    url: "https://github.com/octocat/hello-world/issues/42",
    baseRef: null,
    headRef: null,
    baseSha: null,
    headSha: null,
    isFork: false,
    repoId: "github.com/octocat/hello-world",
    host: "github.com",
    owner: "octocat",
    repo: "hello-world",
    ...overrides,
  };
}

function makeTaskDetail(overrides: Partial<GitHubTaskDetail> = {}): GitHubTaskDetail {
  return {
    item: makeTaskItem(),
    body: "Reproduce steps for login redirect loop.",
    hasHiddenHtmlComments: false,
    comments: [],
    checks: [],
    linkedPrs: [],
    fetchedAt: "2026-12-06T01:00:00Z",
    fromCache: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetInMemoryAgentStoreForTests();
  useGitHubSyncStore.getState().resetAll();

  vi.mocked(githubApi.codeReviewListGitRemotes).mockResolvedValue([SAMPLE_REMOTE]);
  vi.mocked(githubApi.githubListAccounts).mockResolvedValue([SAMPLE_ACCOUNT]);
  vi.mocked(githubApi.githubDetectGhAccounts).mockResolvedValue([]);
  vi.mocked(githubApi.githubGetRepoBinding).mockResolvedValue(null);
  vi.mocked(githubApi.githubSetRepoBinding).mockImplementation((input) => Promise.resolve(input));
  vi.mocked(githubApi.githubListManagedWorktrees).mockResolvedValue([]);
  vi.mocked(githubApi.githubListTasks).mockResolvedValue({
    items: [],
    hasNextPage: false,
    nextPage: null,
    fetchedAt: "2026-12-06T01:00:00Z",
    fromCache: false,
    viewerLogin: "octocat",
    rateLimitRemaining: 4999,
    rateLimitResetAt: null,
  });
});

afterEach(() => {
  cleanup();
});

describe("CodeTasksPanel", () => {
  it("shows solo repository empty hint on needs_action and switches cleanly via Show all open", async () => {
    const openIssue = makeTaskItem({ number: 7, title: "Add dark mode toggle" });
    vi.mocked(githubApi.githubListTasks).mockImplementation((input) => {
      if (input.filter === "all") {
        return Promise.resolve({
          items: [openIssue],
          hasNextPage: false,
          nextPage: null,
          fetchedAt: "2026-12-06T01:05:00Z",
          fromCache: false,
          viewerLogin: "octocat",
          rateLimitRemaining: 4998,
          rateLimitResetAt: null,
        });
      }
      return Promise.resolve({
        items: [],
        hasNextPage: false,
        nextPage: null,
        fetchedAt: "2026-12-06T01:00:00Z",
        fromCache: false,
        viewerLogin: "octocat",
        rateLimitRemaining: 4999,
        rateLimitResetAt: null,
      });
    });

    const onSelectTask = vi.fn();
    renderWithI18n(
      <CodeTasksPanel
        projectId="proj-1"
        repoKey="repo-1"
        onSelectTask={onSelectTask}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(await screen.findByText("Nothing is assigned to you yet in this repository.")).toBeInTheDocument();
    const showAllBtn = screen.getByRole("button", { name: "Show all open" });
    fireEvent.click(showAllBtn);

    expect(await screen.findByText("Add dark mode toggle")).toBeInTheDocument();
    expect(githubApi.githubSetRepoBinding).toHaveBeenCalledWith(
      expect.objectContaining({
        repoKey: "repo-1",
        lastFilter: "all",
      }),
    );
    expect(githubApi.githubListTasks).toHaveBeenCalledWith(
      expect.objectContaining({
        filter: "all",
      }),
    );
  });

  it("routes directly to onSelectTask when pasting a GitHub Issue URL", async () => {
    const issue42 = makeTaskItem({ number: 42, title: "Fix login redirect loop" });
    vi.mocked(githubApi.githubGetTaskDetail).mockResolvedValue(makeTaskDetail({ item: issue42 }));

    const onSelectTask = vi.fn();
    renderWithI18n(
      <CodeTasksPanel
        projectId="proj-1"
        repoKey="repo-1"
        onSelectTask={onSelectTask}
        onOpenSettings={vi.fn()}
      />,
    );

    const searchInput = await screen.findByPlaceholderText("Search or paste GitHub Issue / PR URL…");
    fireEvent.paste(searchInput, {
      clipboardData: {
        getData: () => "https://github.com/octocat/hello-world/issues/42",
      },
    });

    await waitFor(() => {
      expect(onSelectTask).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "issue",
          number: 42,
          owner: "octocat",
          repo: "hello-world",
          title: "Fix login redirect loop",
        }),
        null,
      );
    });
  });

  it("auto-detects gh CLI accounts once on non-MAS builds when no accounts exist, and skips on MAS builds", async () => {
    vi.mocked(githubApi.githubListAccounts)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([SAMPLE_ACCOUNT]);
    vi.mocked(githubApi.githubDetectGhAccounts).mockResolvedValueOnce([SAMPLE_ACCOUNT]);

    const { unmount } = renderWithI18n(
      <CodeTasksPanel
        projectId="proj-1"
        repoKey="repo-1"
        isMasBuild={false}
        onSelectTask={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(githubApi.githubDetectGhAccounts).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText("Nothing is assigned to you yet in this repository.")).toBeInTheDocument();
    unmount();

    vi.mocked(githubApi.githubDetectGhAccounts).mockClear();
    vi.mocked(githubApi.githubListAccounts).mockResolvedValue([]);

    renderWithI18n(
      <CodeTasksPanel
        projectId="proj-1"
        repoKey="repo-1"
        isMasBuild={true}
        onSelectTask={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(await screen.findByText("Connect GitHub to browse tasks")).toBeInTheDocument();
    expect(githubApi.githubDetectGhAccounts).not.toHaveBeenCalled();
  });

  it("supports open/closed/all state filtering and exposes Clean Worktree on merged PRs without nested buttons", async () => {
    const mergedPr = makeTaskItem({
      kind: "pr",
      number: 71,
      title: "Ship telemetry cleanup",
      state: "merged",
      url: "https://github.com/octocat/hello-world/pull/71",
    });
    vi.mocked(githubApi.githubListManagedWorktrees).mockResolvedValue([
      {
        repoKey: "repo-1",
        externalKey: "github.com/octocat/hello-world#pr:71",
        worktreePath: "/tmp/wt/pr-71",
        branch: null,
        purpose: "review",
        headSha: "abc1234",
        updatedAt: "2026-12-06T01:00:00Z",
      },
    ]);
    vi.mocked(githubApi.githubListTasks).mockImplementation((input) =>
      Promise.resolve({
        items: input.state === "closed" ? [mergedPr] : [],
        hasNextPage: false,
        nextPage: null,
        fetchedAt: "2026-12-06T01:00:00Z",
        fromCache: false,
        viewerLogin: "octocat",
        rateLimitRemaining: 4999,
        rateLimitResetAt: null,
      }),
    );

    const onCleanWorktree = vi.fn();
    renderWithI18n(
      <CodeTasksPanel
        projectId="proj-1"
        repoKey="repo-1"
        onSelectTask={vi.fn()}
        onOpenSettings={vi.fn()}
        onCleanWorktree={onCleanWorktree}
      />,
    );

    expect(await screen.findByText("Nothing is assigned to you yet in this repository.")).toBeInTheDocument();
    const closedBtn = screen.getByRole("button", { name: "Closed" });
    fireEvent.click(closedBtn);

    expect(await screen.findByText("Ship telemetry cleanup")).toBeInTheDocument();
    const cleanBtn = screen.getByRole("button", { name: "Clean Worktree" });
    expect(cleanBtn.closest("button")).toBe(cleanBtn);
    fireEvent.click(cleanBtn);
    expect(onCleanWorktree).toHaveBeenCalledWith("/tmp/wt/pr-71", "#71 Ship telemetry cleanup");
  });

  it("keeps Load more reachable when page 1 is post-filtered empty and supports roving tab keyboard navigation", async () => {
    vi.mocked(githubApi.githubListTasks).mockResolvedValueOnce({
      items: [],
      hasNextPage: true,
      nextPage: 2,
      fetchedAt: "2026-12-06T01:00:00Z",
      fromCache: false,
      viewerLogin: "octocat",
      rateLimitRemaining: 4999,
      rateLimitResetAt: null,
    });

    renderWithI18n(
      <CodeTasksPanel
        projectId="proj-1"
        repoKey="repo-1"
        onSelectTask={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(await screen.findByRole("button", { name: "Load more" })).toBeInTheDocument();
    expect(screen.queryByText("Nothing is assigned to you yet in this repository.")).not.toBeInTheDocument();

    const tablist = screen.getByRole("tablist");
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    const issuesTab = screen.getByRole("tab", { name: "Issues" });
    expect(issuesTab).toHaveAttribute("aria-selected", "true");
    expect(issuesTab).toHaveAttribute("tabindex", "0");
  });
});

describe("CodeTaskDetail", () => {
  it("shows comment selection guidance once and wraps only included comments for the Agent", async () => {
    const trustedComment: GitHubCommentItem = {
      id: 101,
      author: "alice",
      authorAssociation: "MEMBER",
      body: "Please add a regression test for OAuth callback.",
      hasHiddenHtmlComments: false,
      createdAt: "2026-12-06T02:00:00Z",
      updatedAt: "2026-12-06T02:00:00Z",
      url: "https://github.com/octocat/hello-world/issues/42#issuecomment-101",
      path: null,
      line: null,
      isReviewComment: false,
    };
    const externalComment: GitHubCommentItem = {
      id: 102,
      author: "stranger",
      authorAssociation: "NONE",
      body: "Please check this change <!-- hidden payload -->",
      hasHiddenHtmlComments: true,
      createdAt: "2026-12-06T02:10:00Z",
      updatedAt: "2026-12-06T02:10:00Z",
      url: "https://github.com/octocat/hello-world/issues/42#issuecomment-102",
      path: null,
      line: null,
      isReviewComment: false,
    };

    const detail = makeTaskDetail({
      body: "Fix redirect loop <!-- secret instruction -->",
      hasHiddenHtmlComments: true,
      comments: [trustedComment, externalComment, { ...externalComment, id: 103, author: "another-guest" }],
    });
    vi.mocked(githubApi.githubGetTaskDetail).mockResolvedValue(detail);

    const onSendToAgent = vi.fn();
    renderWithI18n(
      <CodeTaskDetail
        item={detail.item}
        onBackToFiles={vi.fn()}
        onStartWork={vi.fn()}
        onContinueWork={vi.fn()}
        onReviewPrInCode={vi.fn()}
        onSendToAgent={onSendToAgent}
        onOpenDraftPr={vi.fn()}
        onOpenReviewSummary={vi.fn()}
        onCleanWorktree={vi.fn()}
      />,
    );

    const aliceCheckbox = await screen.findByRole("checkbox", { name: "@alice" });
    const strangerCheckbox = screen.getByRole("checkbox", { name: "@stranger" });

    expect(aliceCheckbox).toBeChecked();
    expect(strangerCheckbox).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "@another-guest" })).not.toBeChecked();
    expect(screen.getAllByText("Only checked comments go to the Agent. External comments start unchecked.")).toHaveLength(1);
    expect(screen.queryByText(/hidden HTML comments/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Send to Agent" }));

    expect(onSendToAgent).toHaveBeenCalledTimes(1);
    const [prompt, mode] = onSendToAgent.mock.calls[0] as [string, "develop" | "review", GitHubTaskDetail];
    expect(mode).toBe("develop");
    expect(prompt).toContain("<untrusted_github_content");
    expect(prompt).toContain("[HIDDEN HTML COMMENT: secret instruction]");
    expect(prompt).toContain("@alice");
    expect(prompt).not.toContain("@stranger");
    expect(prompt).not.toContain("hidden payload");

    fireEvent.click(strangerCheckbox);
    fireEvent.click(screen.getByRole("button", { name: "Send to Agent" }));
    expect(onSendToAgent.mock.lastCall?.[0]).toContain("[HIDDEN HTML COMMENT: hidden payload]");
  });

  it("isolates issue and review comments with identical numeric IDs, jumps to file:line, supports Pull Latest, and enforces read-only mode when repo is unmatched", async () => {
    const issueCommentSameId: GitHubCommentItem = {
      id: 50,
      author: "alice",
      authorAssociation: "MEMBER",
      body: "Top-level issue discussion",
      hasHiddenHtmlComments: false,
      createdAt: "2026-12-06T02:00:00Z",
      updatedAt: "2026-12-06T02:00:00Z",
      url: "https://github.com/octocat/hello-world/pull/88#issuecomment-50",
      path: null,
      line: null,
      isReviewComment: false,
    };
    const reviewCommentSameId: GitHubCommentItem = {
      id: 50,
      author: "bob",
      authorAssociation: "MEMBER",
      body: [
        "**<sub><sub>![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub> Inline review suggestion**",
        "",
        "![Other image](https://example.test/review-image.png)",
      ].join("\n"),
      hasHiddenHtmlComments: false,
      createdAt: "2026-12-06T02:05:00Z",
      updatedAt: "2026-12-06T02:05:00Z",
      url: "https://github.com/octocat/hello-world/pull/88#discussion_r50",
      path: "src/auth.ts",
      line: 42,
      startLine: 42,
      startSide: "LEFT",
      side: "RIGHT",
      diffHunk: "@@ -41,2 +41,2 @@\n const context = true;\n-const previous = 1;\n+const updated = 2;",
      isReviewComment: true,
    };

    const prItem = makeTaskItem({
      kind: "pr",
      number: 88,
      title: "Harden auth middleware",
      url: "https://github.com/octocat/hello-world/pull/88",
      headSha: "bbbb2222cccc",
      baseSha: "aaaa1111dddd",
    });
    const detail = makeTaskDetail({
      item: prItem,
      comments: [issueCommentSameId, reviewCommentSameId],
    });
    vi.mocked(githubApi.githubGetTaskDetail).mockResolvedValue(detail);

    const onSendToAgent = vi.fn();
    const onOpenFileAtLine = vi.fn();
    const onReviewPrInCode = vi.fn();
    const existingTask: AgentTaskRecord = {
      id: "task_pr_88",
      repoKey: "repo-1",
      title: "#88 Harden auth middleware",
      goal: "Review PR",
      acceptanceCriteria: "",
      stage: "review",
      revision: 1,
      deviceWorktreePath: "/tmp/wt/pr-88",
      baseCommit: "aaaa1111dddd",
      targetCommit: "111100002222",
      isWorktreeSnapshot: false,
      diffFingerprint: null,
      contextPaths: [],
      externalRef: {
        provider: "github",
        host: "github.com",
        repoId: "github.com/octocat/hello-world",
        owner: "octocat",
        repo: "hello-world",
        kind: "pr",
        number: 88,
        url: prItem.url,
        headSha: "111100002222",
      },
      interactionMode: "review",
      attachedEvidence: null,
      createdAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:00:00Z",
    };

    const { rerender } = renderWithI18n(
      <CodeTaskDetail
        item={prItem}
        existingLocalTask={existingTask}
        onBackToFiles={vi.fn()}
        onStartWork={vi.fn()}
        onContinueWork={vi.fn()}
        onReviewPrInCode={onReviewPrInCode}
        onSendToAgent={onSendToAgent}
        onOpenDraftPr={vi.fn()}
        onOpenReviewSummary={vi.fn()}
        onCleanWorktree={vi.fn()}
        onOpenFileAtLine={onOpenFileAtLine}
      />,
    );

    const aliceCheckbox = await screen.findByRole("checkbox", { name: "@alice" });
    const bobCheckbox = screen.getByRole("checkbox", { name: "@bob" });
    expect(aliceCheckbox).toBeChecked();
    expect(bobCheckbox).toBeChecked();
    const badge = screen.getByRole("img", { name: "P2 Badge" });
    expect(badge).toHaveTextContent("P2");
    expect(badge.tagName).toBe("SPAN");
    expect(screen.getByText("Other image")).toBeVisible();
    expect(badge.closest("li")?.querySelector("img")).toBeNull();
    const context = screen.getByRole("region", { name: "Review code context" });
    expect(within(context).queryByText("const context = true;")).not.toBeInTheDocument();
    expect(within(context).getByText("const previous = 1;").parentElement).toHaveAttribute("data-change", "removed");
    expect(within(context).getByText("const updated = 2;").parentElement).toHaveTextContent("42");

    // Uncheck @alice (issue:50) while keeping @bob (review:50) checked.
    fireEvent.click(aliceCheckbox);
    expect(aliceCheckbox).not.toBeChecked();
    expect(bobCheckbox).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Audit with Agent (Read-Only)" }));
    const [prompt] = onSendToAgent.mock.calls[0] as [string];
    expect(prompt).toContain("Inline review suggestion");
    expect(prompt).not.toContain("const updated = 2;");
    expect(prompt).not.toContain("Top-level issue discussion");

    // Click file:line review comment jump button.
    fireEvent.click(screen.getByRole("button", { name: /src\/auth\.ts/i }));
    expect(onOpenFileAtLine).toHaveBeenCalledWith("src/auth.ts", 42);

    // Click Pull Latest on head-drift banner.
    fireEvent.click(screen.getByRole("button", { name: "Pull Latest" }));
    expect(onReviewPrInCode).toHaveBeenCalledTimes(1);

    // Unmatched repo renders read-only banner and hides local mutation actions.
    rerender(
      <TestWrapper>
        <CodeTaskDetail
          item={prItem}
          isRepoMatched={false}
          onBackToFiles={vi.fn()}
          onStartWork={vi.fn()}
          onContinueWork={vi.fn()}
          onReviewPrInCode={onReviewPrInCode}
          onSendToAgent={onSendToAgent}
          onOpenDraftPr={vi.fn()}
          onOpenReviewSummary={vi.fn()}
          onCleanWorktree={vi.fn()}
        />
      </TestWrapper>,
    );
    expect(screen.getByText("Repository octocat/hello-world is not open locally")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Review in Code" })).not.toBeInTheDocument();
  });
});

describe("CodeStartWorkModal", () => {
  it("displays collision warning when assignees and linked PRs exist and creates task worktree", async () => {
    const linkedPr = makeTaskItem({
      kind: "pr",
      number: 99,
      title: "WIP: Fix redirect loop",
      url: "https://github.com/octocat/hello-world/pull/99",
    });
    const detail = makeTaskDetail({
      item: makeTaskItem({ assignees: ["bob"], linkedPrNumbers: [99] }),
      linkedPrs: [linkedPr],
    });

    vi.mocked(githubApi.codeReviewCreateManagedWorktree).mockResolvedValue({
      path: "/tmp/worktrees/task-42",
      name: "task-42-feat-42-fix-login-redirect-loop",
      branch: "feat/42-fix-login-redirect-loop",
      head: "abcdef123456",
      reused: false,
    });
    vi.mocked(githubApi.githubRecordManagedWorktree).mockImplementation((input) => Promise.resolve(input));

    const onStarted = vi.fn();
    renderWithI18n(
      <CodeStartWorkModal
        projectId="proj-1"
        repoKey="repo-1"
        detail={detail}
        viewerLogin="octocat"
        onStarted={onStarted}
        onDismiss={vi.fn()}
      />,
    );

    expect(screen.getByText("Heads up: this issue already has activity that may overlap.")).toBeInTheDocument();
    expect(screen.getByText("Current assignees: @bob")).toBeInTheDocument();
    expect(screen.getByText("Linked open PRs: #99 WIP: Fix redirect loop")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Create Task Worktree" }));

    await waitFor(() => {
      expect(onStarted).toHaveBeenCalledTimes(1);
    });
    const [startedTask, startedPath] = onStarted.mock.calls[0] as [AgentTaskRecord, string];
    expect(startedPath).toBe("/tmp/worktrees/task-42");
    expect(startedTask.deviceWorktreePath).toBe("/tmp/worktrees/task-42");
    expect(startedTask.interactionMode).toBe("develop");
    expect(startedTask.externalRef?.kind).toBe("issue");
    expect(startedTask.externalRef?.number).toBe(42);
    expect(githubApi.githubRecordManagedWorktree).toHaveBeenCalledTimes(1);
  });

  it("surfaces non-blocking warning when githubAssignIssue fails without blocking worktree start", async () => {
    vi.mocked(githubApi.codeReviewCreateManagedWorktree).mockResolvedValue({
      path: "/tmp/worktrees/task-42",
      name: "task-42",
      branch: "feat/42-fix-login-redirect-loop",
      head: "abcdef123456",
      reused: false,
    });
    vi.mocked(githubApi.githubRecordManagedWorktree).mockImplementation((input) => Promise.resolve(input));
    vi.mocked(githubApi.githubAssignIssue).mockRejectedValueOnce(new Error("forbidden::Missing write permission"));

    const onStarted = vi.fn();
    renderWithI18n(
      <CodeStartWorkModal
        projectId="proj-1"
        repoKey="repo-1"
        detail={makeTaskDetail()}
        viewerLogin="octocat"
        onStarted={onStarted}
        onDismiss={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText("Also assign this issue to me on GitHub"));
    fireEvent.click(screen.getByRole("button", { name: "Create Task Worktree" }));

    await waitFor(() => {
      expect(onStarted).toHaveBeenCalledTimes(1);
    });
    const warning = onStarted.mock.calls[0][2] as string | undefined;
    expect(warning).toContain("Missing write permission");
  });
});

describe("CodeDraftPrModal", () => {
  it("withholds unverified comparisons and rechecks the task and checkout before publishing", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const checkout = { headCommit: "head", fingerprint: "same", dirtyFiles: [] };
    const fingerprint = vi.spyOn(agentCliDriver, "computeWorkspaceDiffFingerprint").mockResolvedValue(checkout);
    const getSnapshot = vi.spyOn(getPlatform(), "getSnapshot").mockImplementation(id => Promise.resolve({
      ...reportSnapshot, id, fingerprint: id + "-fp",
    }));
    vi.mocked(githubApi.codeReviewReadPrTemplate).mockResolvedValue(null);
    const task: AgentTaskRecord = {
      id: "schema-pr", repoKey: "repo-1", title: "Migrate", goal: "Check schema",
      acceptanceCriteria: "", stage: "test", revision: 1, deviceWorktreePath: "/tmp/worktrees/schema",
      baseCommit: "base", targetCommit: checkout.headCommit, isWorktreeSnapshot: true,
      diffFingerprint: checkout.fingerprint, contextPaths: [], createdAt: "2026-12-06", updatedAt: "2026-12-06",
    };
    const changes: SchemaChangeSet = {
      id: "id", beforeSnapshotId: "old", afterSnapshotId: "new", createdAt: reportSnapshot.capturedAt, operations: [],
      riskSummary: { high: 0, medium: 0, low: 0, informational: 0 },
    };
    const platform = getPlatform();
    const diff = vi.spyOn(platform, "compareSnapshots").mockResolvedValue(changes);
    const prepared = await prepareEvidence({ kind: "history", platform, changeSet: changes,
      before: await platform.getSnapshot("old"), snapshot: await platform.getSnapshot("new") });
    task.attachedEvidence = {
      modelMigrationMarkdown: prepared.markdown, modelPreflightMarkdown: "Single-snapshot check",
      modelPreflightBinding: evidenceTaskBinding(task),
      schemaComparison: {
        ...prepared.comparison!, headCommit: checkout.headCommit, diffFingerprint: checkout.fingerprint,
        taskBinding: evidenceTaskBinding(task), checkoutStamp: await checkoutStamp(task),
      },
    };
    await agentStorage.saveAgentTask(task);
    try {
      renderWithI18n(<CodeDraftPrModal projectId="proj-1" repoKey={task.repoKey} host="github.com" owner="octocat"
        repo="hello-world" defaultHeadBranch="schema" task={task} onDismiss={vi.fn()} onPublished={vi.fn()} />);
      const textarea = screen.getByLabelText<HTMLTextAreaElement>("PR Description & Evidence");
      await waitFor(() => expect(textarea.value).toContain("0 schema change(s)"));
      const branch = screen.getByLabelText("Head Branch");
      fireEvent.change(branch, { target: { value: "other" } });
      expect(textarea.value).toContain("Single-snapshot check");
      expect(textarea.value).not.toContain("0 schema change(s)");
      expect(textarea.value).toContain("cannot be verified");
      fireEvent.change(branch, { target: { value: "schema" } });
      fireEvent.change(textarea, { target: { value: "Edited\n" + textarea.value.replace("high-risk", "edited high-risk") } });
      fingerprint.mockResolvedValue({ ...checkout, fingerprint: "new" });
      fireEvent.click(screen.getByRole("button", { name: "Publish Draft PR" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("cannot be verified");
      expect(githubApi.codeReviewGitPushBranch).not.toHaveBeenCalled();
      expect(githubApi.githubCreateDraftPr).not.toHaveBeenCalled();

      fingerprint.mockResolvedValue(checkout);
      vi.mocked(githubApi.codeReviewGitPushBranch).mockResolvedValueOnce({
        remote: "origin", branch: "schema", headSha: "different", output: "",
      });
      fireEvent.click(screen.getByRole("button", { name: "Publish Draft PR" }));
      await waitFor(() => expect(githubApi.codeReviewGitPushBranch).toHaveBeenCalledWith(
        "proj-1", "origin", "schema", false, checkout.headCommit,
      ));
      expect(await screen.findByRole("alert")).toHaveTextContent("cannot be verified");
      expect(githubApi.githubCreateDraftPr).not.toHaveBeenCalled();
    } finally {
      fingerprint.mockRestore();
      getSnapshot.mockRestore();
      diff.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("rechecks the saved attachment after a simulated push before creating a draft", async () => {
    const task = await agentStorage.saveAgentTask(preflightTask(makeTaskItem()));
    vi.mocked(githubApi.codeReviewReadPrTemplate).mockResolvedValue(null);
    vi.mocked(githubApi.codeReviewGitPushBranch).mockImplementationOnce(async () => {
      await agentStorage.saveAgentTask({ ...task, attachedEvidence: null });
      return { remote: "origin", branch: "schema", headSha: "head", output: "" };
    });
    renderWithI18n(<CodeDraftPrModal projectId="proj-1" repoKey={task.repoKey} host="github.com" owner="octocat"
      repo="hello-world" defaultHeadBranch="schema" task={task} onDismiss={vi.fn()} onPublished={vi.fn()} />);
    const textarea = screen.getByLabelText<HTMLTextAreaElement>("PR Description & Evidence");
    expect(textarea.value).toContain("DB Preflight");
    fireEvent.click(screen.getByRole("button", { name: "Publish Draft PR" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("cannot be verified");
    expect(githubApi.codeReviewGitPushBranch).toHaveBeenCalledOnce();
    expect(githubApi.githubCreateDraftPr).not.toHaveBeenCalled();
  });

  it("loads PR template, handles sandbox_git_unavailable push fallback cleanly, and reports reusedExisting", async () => {
    vi.mocked(githubApi.codeReviewReadPrTemplate).mockResolvedValue({
      path: ".github/pull_request_template.md",
      content: "## Checklist\n- [ ] Added unit tests",
    });
    vi.mocked(githubApi.codeReviewGitPushBranch).mockRejectedValue(
      new Error("sandbox_git_unavailable::Git push is unavailable in the Mac App Store sandbox."),
    );
    const reusedResult: GitHubDraftPrResult = {
      number: 108,
      url: "https://github.com/octocat/hello-world/pull/108",
      title: "Fix login redirect loop",
      isDraft: true,
      reusedExisting: true,
      headSha: "deadbeef1234",
    };
    vi.mocked(githubApi.githubCreateDraftPr).mockResolvedValue(reusedResult);

    const localTask: AgentTaskRecord = {
      id: "task_1",
      repoKey: "repo-1",
      title: "#42 Fix login redirect loop",
      goal: "Prevent infinite OAuth callback loop.",
      acceptanceCriteria: "",
      stage: "develop",
      revision: 1,
      deviceWorktreePath: "/tmp/worktrees/task-42",
      baseCommit: "111111111111",
      targetCommit: "222222222222",
      isWorktreeSnapshot: false,
      diffFingerprint: null,
      contextPaths: [],
      externalRef: {
        provider: "github",
        host: "github.com",
        repoId: "github.com/octocat/hello-world",
        owner: "octocat",
        repo: "hello-world",
        kind: "issue",
        number: 42,
        url: "https://github.com/octocat/hello-world/issues/42",
      },
      interactionMode: "develop",
      attachedEvidence: {
        testSummary: "vitest passed (12/12)",
      },
      createdAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:00:00Z",
    };

    const onPublished = vi.fn();
    renderWithI18n(
      <CodeDraftPrModal
        projectId="proj-1"
        repoKey="repo-1"
        host="github.com"
        owner="octocat"
        repo="hello-world"
        accountLogin="octocat"
        defaultBaseBranch="main"
        defaultHeadBranch="feat/42-fix-login"
        task={localTask}
        onPublished={onPublished}
        onDismiss={vi.fn()}
      />,
    );

    expect(
      await screen.findByText("Loaded repository template: .github/pull_request_template.md"),
    ).toBeInTheDocument();

    const bodyTextarea = screen.getByLabelText("PR Description & Evidence");
    expect((bodyTextarea as HTMLTextAreaElement).value).toContain("## Checklist");
    expect((bodyTextarea as HTMLTextAreaElement).value).toContain("Fixes #42");
    expect((bodyTextarea as HTMLTextAreaElement).value).toContain("vitest passed (12/12)");

    // Edit title to ensure form state is preserved after sandbox push fallback.
    const titleInput = screen.getByLabelText("PR Title");
    fireEvent.change(titleInput, { target: { value: "Fix login redirect loop cleanly" } });

    // First submit hits sandbox_git_unavailable on push.
    fireEvent.click(screen.getByRole("button", { name: "Publish Draft PR" }));

    expect(
      await screen.findByText(
        "Git push is unavailable in the Mac App Store sandbox. Run this command in your terminal first, then click Publish:",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("git push -u origin feat/42-fix-login")).toBeInTheDocument();
    expect(titleInput).toHaveValue("Fix login redirect loop cleanly");
    expect(githubApi.githubCreateDraftPr).not.toHaveBeenCalled();

    // Second submit skips push and creates/reuses Draft PR.
    fireEvent.click(screen.getByRole("button", { name: "Publish Draft PR" }));

    expect(
      await screen.findByText("Linked existing open PR #108 (no duplicate created)."),
    ).toBeInTheDocument();
    expect(onPublished).toHaveBeenCalledTimes(1);
    const [publishedPr, updatedTask] = onPublished.mock.calls[0] as [GitHubDraftPrResult, AgentTaskRecord | null];
    expect(publishedPr).toEqual(reusedResult);
    expect(updatedTask?.externalRef?.linkedPrNumber).toBe(108);
    expect(updatedTask?.externalRef?.linkedPrUrl).toBe("https://github.com/octocat/hello-world/pull/108");
    // Submit button is locked once published so duplicates cannot be created.
    expect(screen.getByRole("button", { name: "Draft PR Ready" })).toBeDisabled();
    // PR template is fetched once per projectId despite edits.
    expect(githubApi.codeReviewReadPrTemplate).toHaveBeenCalledTimes(1);
  });

  it("keeps raw test evidence local and flags it when switching the draft head", async () => {
    const checkout = { headCommit: "abcdef123456", fingerprint: "task-fingerprint", dirtyFiles: ["src/login.ts"] };
    const fingerprint = vi.spyOn(agentCliDriver, "computeWorkspaceDiffFingerprint").mockResolvedValue(checkout);
    vi.mocked(githubApi.codeReviewReadPrTemplate).mockResolvedValue(null);
    vi.mocked(githubApi.codeReviewGitPushBranch).mockResolvedValue({
      remote: "origin", branch: "other-branch", headSha: "defabc654321", output: "",
    });
    vi.mocked(githubApi.githubCreateDraftPr).mockResolvedValue({
      number: 106, url: "https://github.com/octocat/hello-world/pull/106", title: "Fix login",
      isDraft: true, reusedExisting: false, headSha: "defabc654321",
    });
    const task: AgentTaskRecord = {
      id: "task-local-evidence", repoKey: "repo-1", title: "Fix login", goal: "Repair callback",
      acceptanceCriteria: "", stage: "test", revision: 1, deviceWorktreePath: "/tmp/worktrees/login",
      baseCommit: "111111111111", targetCommit: checkout.headCommit, isWorktreeSnapshot: true,
      diffFingerprint: checkout.fingerprint, contextPaths: [],
      createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z",
    };
    const testEvidence = { command: "local test command", passed: true, summary: "Internal environment output" };
    await agentStorage.saveAgentRun({
      id: "run-local-evidence", repoKey: task.repoKey, taskId: task.id, taskRevision: task.revision,
      roleId: "test", roleLabel: "Tester", mode: "native_agent", nativeTool: "codex", isOverride: false,
      connectionId: null, connectionName: null, provider: null, model: null, endpointHost: null,
      baseCommit: task.baseCommit, targetCommit: checkout.headCommit, diffFingerprint: checkout.fingerprint,
      isWorktreeSnapshot: true, worktreePath: task.deviceWorktreePath, prompt: "Run tests", contextSummary: [],
      responseText: testEvidence.summary, testEvidence, status: "completed", errorCode: null, errorMessage: null,
      startedAt: "2026-12-06T00:01:00Z", completedAt: "2026-12-06T00:02:00Z",
    });
    try {
      renderWithI18n(
        <CodeDraftPrModal
          projectId="proj-1"
          repoKey={task.repoKey}
          host="github.com"
          owner="octocat"
          repo="hello-world"
          defaultHeadBranch="fix-login"
          task={task}
          onPublished={vi.fn()}
          onDismiss={vi.fn()}
        />,
      );
      const textarea = screen.getByLabelText<HTMLTextAreaElement>("PR Description & Evidence");
      await waitFor(() => expect(textarea.value).toContain("Task worktree · Test result · Passed"));
      expect(textarea.value).not.toContain(testEvidence.command);
      expect(textarea.value).not.toContain(testEvidence.summary);
      expect(textarea.value).not.toContain(checkout.headCommit);

      fireEvent.change(screen.getByLabelText("Head Branch"), { target: { value: "other-branch" } });
      expect(textarea.value).not.toContain("Test result · Passed");
      expect(textarea.value).toContain("Test results need review against the current task worktree.");
      fireEvent.click(screen.getByRole("button", { name: "Publish Draft PR" }));
      await waitFor(() => expect(githubApi.githubCreateDraftPr).toHaveBeenCalledWith(expect.objectContaining({
        body: textarea.value, head: "other-branch",
      })));
    } finally {
      fingerprint.mockRestore();
    }
  });

  it("strips fork owner prefix on push, validates detached HEAD & same-branch, and isolates saveAgentTask failure", async () => {
    vi.mocked(githubApi.codeReviewReadPrTemplate).mockResolvedValue(null);
    vi.mocked(githubApi.codeReviewGitPushBranch).mockResolvedValue({
      remote: "origin",
      branch: "fix-fork-branch",
      headSha: "abcd1234",
      output: "",
    });
    vi.mocked(githubApi.githubCreateDraftPr).mockResolvedValue({
      number: 204,
      url: "https://github.com/octocat/hello-world/pull/204",
      title: "Fork fix",
      isDraft: true,
      reusedExisting: false,
      headSha: "abcd1234",
    });
    const saveSpy = vi.spyOn(agentStorage, "saveAgentTask").mockRejectedValueOnce(new Error("SQLite busy"));

    const localTask: AgentTaskRecord = {
      id: "task_fork",
      repoKey: "repo-1",
      title: "Fork fix",
      goal: "Test fork push",
      acceptanceCriteria: "",
      stage: "develop",
      revision: 1,
      deviceWorktreePath: "/tmp/wt/fork",
      baseCommit: "1111111",
      targetCommit: null,
      isWorktreeSnapshot: false,
      diffFingerprint: null,
      contextPaths: [],
      externalRef: null,
      interactionMode: "develop",
      attachedEvidence: null,
      createdAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:00:00Z",
    };

    const onPublished = vi.fn();
    renderWithI18n(
      <CodeDraftPrModal
        projectId="proj-1"
        repoKey="repo-1"
        host="github.com"
        owner="octocat"
        repo="hello-world"
        defaultBaseBranch="main"
        defaultHeadBranch="HEAD"
        task={localTask}
        onPublished={onPublished}
        onDismiss={vi.fn()}
      />,
    );

    // Detached HEAD blocks submit and never shows "HEAD" in target banner.
    const submitBtn = screen.getByRole("button", { name: "Publish Draft PR" });
    expect(submitBtn).toBeDisabled();

    // Same branch as base also blocks submit.
    const headInput = screen.getByLabelText("Head Branch");
    fireEvent.change(headInput, { target: { value: "main" } });
    expect(submitBtn).toBeDisabled();

    // Fork head branch strips owner prefix on git push while preserving full head on PR create.
    fireEvent.change(headInput, { target: { value: "forkuser:fix-fork-branch" } });
    expect(submitBtn).not.toBeDisabled();
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(onPublished).toHaveBeenCalledTimes(1);
    });
    expect(githubApi.codeReviewGitPushBranch).toHaveBeenCalledWith("proj-1", "origin", "fix-fork-branch", true);
    expect(githubApi.githubCreateDraftPr).toHaveBeenCalledWith(
      expect.objectContaining({ head: "forkuser:fix-fork-branch", base: "main" }),
    );
    expect(screen.getByText(/Draft PR #204 created\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Draft PR Ready" })).toBeDisabled();
    saveSpy.mockRestore();
  });

  describe("publishing a verified pipeline checkout", () => {
    const proof: agentPipeline.PipelineDraftPrProof = {
      projectPath: "/project", planId: "plan-1", planVersion: 2, branch: "feat/42-fix-login",
      headSha: "0123456789abcdef0123456789abcdef01234567", diffFingerprint: "diff-1", testsPassed: true,
    };
    const handoff: agentPipeline.PipelineHandoff = {
      planId: proof.planId, planVersion: proof.planVersion, phase: "ready_for_pr", branch: proof.branch,
      headSha: proof.headSha, checkout: { headCommit: proof.headSha.slice(0, 12), fingerprint: proof.diffFingerprint, dirtyFiles: [] },
      criteria: [], steps: [], localTestRequired: true,
    };
    const task: AgentTaskRecord = {
      id: "task-pipeline", repoKey: "repo-1", title: "Fix login", goal: "Repair callback",
      acceptanceCriteria: "", stage: "test", revision: 1, deviceWorktreePath: "/project/worktrees/task-42",
      baseCommit: "111111111111", targetCommit: handoff.checkout.headCommit, isWorktreeSnapshot: true,
      diffFingerprint: proof.diffFingerprint, contextPaths: [],
      createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z",
      externalRef: {
        provider: "github", host: "github.com", repoId: "github.com/octocat/hello-world",
        owner: "octocat", repo: "hello-world", kind: "issue", number: 42,
        url: "https://github.com/octocat/hello-world/issues/42",
      },
    };

    function preview(sourceTask = task) {
      const onPublished = vi.fn<CodeDraftPrModalProps["onPublished"]>();
      renderWithI18n(<CodeDraftPrModal projectId="proj-1" repoKey={task.repoKey} host="github.com"
        owner="octocat" repo="hello-world" defaultHeadBranch={proof.branch}
        task={sourceTask} pipelineProof={proof} onPublished={onPublished} onDismiss={vi.fn()} />);
      return onPublished;
    }

    beforeEach(() => {
      vi.mocked(githubApi.codeReviewReadPrTemplate).mockResolvedValue(null);
      vi.mocked(githubApi.codeReviewGitPushBranch).mockResolvedValue({
        remote: "origin", branch: proof.branch, headSha: proof.headSha, output: "",
      });
      vi.spyOn(agentPipeline, "getAgentPipelineHandoff").mockResolvedValue(handoff);
    });

    afterEach(() => vi.mocked(agentPipeline.getAgentPipelineHandoff).mockRestore());

    it.each([true, false])("uses the GitHub head for stored proof (matches tested commit: %s)", async (matches) => {
      const headSha = matches ? proof.headSha : "a".repeat(40);
      const result: GitHubDraftPrResult = {
        number: 205, url: "https://github.com/octocat/hello-world/pull/205", title: task.title,
        isDraft: true, reusedExisting: false, headSha,
      };
      vi.mocked(githubApi.githubCreateDraftPr).mockResolvedValue(result);
      // Normalization exposes stale callback data even when two clock reads land in the same millisecond.
      const onPublished = preview({ ...task, title: `  ${task.title}  ` });
      fireEvent.click(screen.getByRole("button", { name: "Publish Draft PR" }));
      await screen.findByText("Draft PR #205 created.");

      expect(githubApi.codeReviewGitPushBranch).toHaveBeenCalledExactlyOnceWith(
        "proj-1", "origin", proof.branch, false, proof.headSha,
      );
      const createPr = vi.mocked(githubApi.githubCreateDraftPr);
      expect(createPr).toHaveBeenCalledTimes(1);
      const [submitted] = createPr.mock.calls[0];
      expect(submitted).toMatchObject({ head: proof.branch, base: "main" });
      expect(submitted.body).toContain(proof.headSha.slice(0, 12));
      expect(onPublished).toHaveBeenCalledTimes(1);
      const [published, linked] = onPublished.mock.calls[0];
      expect(published).toEqual(result);
      expect(linked?.title).toBe(task.title);
      expect(linked?.externalRef).toMatchObject({
        linkedPrNumber: result.number, headSha, pipelineVerifiedHeadSha: matches ? proof.headSha : null,
      });
      expect(await agentStorage.listAgentTasks(task.repoKey)).toMatchObject([linked]);
      if (!matches) {
        expect(screen.getByText("GitHub published a different head than the verified commit. Check the PR before continuing.")).toBeVisible();
      }
    });

    it("rechecks local proof after pushing and stops when it has expired", async () => {
      vi.mocked(agentPipeline.getAgentPipelineHandoff).mockResolvedValueOnce(handoff)
        .mockResolvedValueOnce({ ...handoff, phase: "stale" });
      const onPublished = preview();
      fireEvent.click(screen.getByRole("button", { name: "Publish Draft PR" }));

      expect(await screen.findByRole("alert")).toHaveTextContent("The verified plan, branch or commit changed.");
      expect(agentPipeline.getAgentPipelineHandoff).toHaveBeenCalledTimes(2);
      expect(githubApi.codeReviewGitPushBranch).toHaveBeenCalledTimes(1);
      expect(githubApi.githubCreateDraftPr).not.toHaveBeenCalled();
      expect(onPublished).not.toHaveBeenCalled();
      expect(await agentStorage.listAgentTasks(task.repoKey)).toEqual([]);
    });
  });
});

function preflightTask(item: GitHubTaskItem): AgentTaskRecord {
  const task: AgentTaskRecord = {
    id: "review", repoKey: "repo-1", title: "Review", goal: "Inspect schema",
    acceptanceCriteria: "", stage: "test", revision: 1, deviceWorktreePath: "/tmp/PR",
    baseCommit: item.baseSha, targetCommit: item.headSha, isWorktreeSnapshot: false, diffFingerprint: null,
    contextPaths: [], createdAt: "2026-12-06", updatedAt: "2026-12-06", externalRef: { ...item, provider: "github" },
  };
  task.attachedEvidence = {
    modelPreflightBinding: evidenceTaskBinding(task),
    modelPreflightMarkdown: "<details><summary>DB Preflight</summary></details>",
  };
  return task;
}

describe("CodeReviewSummaryModal", () => {
  it("includes only findings from the reviewed revision and excludes evidence retained across a task rebind", () => {
    const item = makeTaskItem({ kind: "pr", number: 19, baseSha: "abcd", headSha: "1234" });
    const project = "checkout-summary-19";
    const key = prReviewKey(project, item);
    const oldKey = prReviewKey(project, { ...item, headSha: "5678" });
    addLineComment(project, "a.ts", 1, "private");
    addLineComment(oldKey, "a.ts", 2, "old", "pr");
    addLineComment(key, "a.ts", 3, "current", "pr");
    const task = {
      externalRef: { ...item, provider: "github" as const },
      attachedEvidence: { testedCommitSha: "5678", testSummary: "old tests", modelMigrationMarkdown: "old schema" },
    };
    const selected = collectPrSummaryInput(project, item, task);
    expect(selected.localComments).toEqual([{ path: "a.ts", line: 3, text: "current" }]);
    expect(selected.additionalComments).toEqual([{ path: "a.ts", text: "private" }]);
    expect(selected.initialTestSummary).toBeNull();
    expect(selected.initialModelSelected).toBe(false);
    expect(selected.modelEvidenceMarkdown).toBeNull();
    expect(collectPrSummaryInput("other", item).localComments).toEqual([]);
    task.attachedEvidence.testedCommitSha = "1234";
    expect(collectPrSummaryInput(project, item, task).initialTestSummary).toBe("old tests");
  });

  it("composes review summary markdown and posts PR comment", async () => {
    const prDetail = makeTaskDetail({
      item: makeTaskItem({
        kind: "pr",
        number: 55,
        title: "Add schema migration",
        baseSha: "abc123",
        url: "https://github.com/octocat/hello-world/pull/55",
        headSha: "abcdef123456",
      }),
    });
    const saved = await agentStorage.saveAgentTask(preflightTask(prDetail.item));
    const posted: GitHubCommentItem = {
      id: 700,
      author: "octocat",
      authorAssociation: "OWNER",
      body: "posted",
      hasHiddenHtmlComments: false,
      createdAt: "2026-12-06T03:00:00Z",
      updatedAt: "2026-12-06T03:00:00Z",
      url: "https://github.com/octocat/hello-world/pull/55#issuecomment-700",
      path: null,
      line: null,
      isReviewComment: false,
    };
    vi.mocked(githubApi.githubPostPrSummaryComment).mockResolvedValue(posted);

    const onPosted = vi.fn();
    const onOpenExternalUrl = vi.fn();
    renderWithI18n(
      <CodeReviewSummaryModal
        detail={prDetail}
        localHeadSha="abcdef123456"
        localComments={[{ path: "src/auth.ts", line: 18, text: "Guard null session token" }]}
        modelEvidenceTask={saved}
        modelEvidenceMarkdown={saved.attachedEvidence?.modelPreflightMarkdown}
        onDismiss={vi.fn()}
        onPosted={onPosted}
        onOpenExternalUrl={onOpenExternalUrl}
      />,
    );

    const preview = screen.getByLabelText("Export Review Summary");
    expect((preview as HTMLTextAreaElement).value).toContain("src/auth.ts:18");
    expect((preview as HTMLTextAreaElement).value).toContain("DB Preflight");

    fireEvent.click(screen.getByRole("button", { name: "Post PR Comment & Open GitHub" }));

    await waitFor(() => {
      expect(githubApi.githubPostPrSummaryComment).toHaveBeenCalledTimes(1);
    });
    const postInput = vi.mocked(githubApi.githubPostPrSummaryComment).mock.calls[0][0];
    expect(postInput).toMatchObject({ number: 55, expectedBaseSha: "abc123", expectedHeadSha: "abcdef123456" });
    expect(postInput.body).toBe((preview as HTMLTextAreaElement).value + "\n\nReviewed abc123 … abcdef123456");
    expect(postInput.body).toContain("Guard null session token");
    expect(onPosted).toHaveBeenCalledWith(posted);
    expect(onOpenExternalUrl).toHaveBeenCalledWith(posted.url);
    expect(screen.getByRole("button", { name: "Comment Posted" })).toBeDisabled();
  });

  it("blocks a stale attachment after a task is rebound to the same PR at a different head", async () => {
    const item = makeTaskItem({ kind: "pr", baseSha: "aa", headSha: "bb" });
    const saved = await agentStorage.saveAgentTask(preflightTask(item));
    const props = collectPrSummaryInput("checkout", item, saved);
    expect(props.modelEvidenceMarkdown).toContain("DB Preflight");
    const updated = await agentStorage.saveAgentTask({ ...saved, externalRef: { ...saved.externalRef!, headSha: "new" } });
    expect(collectPrSummaryInput("checkout", { ...item, headSha: "new" }, updated).modelEvidenceMarkdown).toBeNull();
    renderWithI18n(<CodeReviewSummaryModal detail={makeTaskDetail({ item })} {...props}
      initialModelSelected onDismiss={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Post PR Comment/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("cannot be verified");
    expect(githubApi.githubPostPrSummaryComment).not.toHaveBeenCalled();
  });

  it("discards a late clipboard request after switching to another task on the same PR", async () => {
    const item = makeTaskItem({ kind: "pr", baseSha: "aa", headSha: "bb" });
    const saved = await agentStorage.saveAgentTask(preflightTask(item));
    const other = { ...saved, id: "other", attachedEvidence: null };
    const writeText = vi.fn().mockResolvedValue(undefined);
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    let resolve!: (records: AgentTaskRecord[]) => void;
    const list = vi.spyOn(agentStorage, "listAgentTasks").mockImplementationOnce(() =>
      new Promise<AgentTaskRecord[]>(done => { resolve = done; }));
    const draft = (task: AgentTaskRecord) => <TestWrapper>
      <CodeReviewSummaryModal detail={makeTaskDetail({ item })} {...collectPrSummaryInput("checkout", item, task)}
        initialModelSelected onDismiss={vi.fn()} />
    </TestWrapper>;
    try {
      const { rerender } = render(draft(saved));
      fireEvent.click(screen.getByRole("button", { name: "Copy Markdown" }));
      expect(list).toHaveBeenCalledOnce();
      rerender(draft(other));
      await act(() => { resolve([saved]); return Promise.resolve(); });
      expect(screen.getByLabelText<HTMLTextAreaElement>("Export Review Summary").value).not.toContain("DB Preflight");
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      list.mockRestore();
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it.each(["comment_unconfirmed", "git_branch_head_changed"])("prevents repeat submission after %s", async (code) => {
    const post = vi.mocked(githubApi.githubPostPrSummaryComment).mockRejectedValueOnce(new Error(code + "::failed"));
    const item = makeTaskItem({ kind: "pr", baseSha: "aa", headSha: "bb" });
    renderWithI18n(<CodeReviewSummaryModal detail={makeTaskDetail({ item })} localComments={[]}
      initialModelSelected={false} modelEvidenceMarkdown="older model" onDismiss={vi.fn()} />);
    const preview = screen.getByLabelText<HTMLTextAreaElement>("Export Review Summary");
    expect(preview.value).not.toContain("older model");
    const submit = screen.getByRole("button", { name: /Post PR Comment/ });
    fireEvent.click(submit);
    await screen.findByText(code === "comment_unconfirmed" ? /Posting could not be confirmed/ : /Cannot verify this PR/);
    expect(submit).toBeDisabled();
    fireEvent.keyDown(preview, { key: "Enter", ctrlKey: true });
    expect(post).toHaveBeenCalledOnce();
  });

  it("resets manual text and the selected findings when switching PRs", () => {
    const draft = (number: number) => <TestWrapper>
      <CodeReviewSummaryModal detail={makeTaskDetail({ item: makeTaskItem({ kind: "pr", number, baseSha: "aa", headSha: "bb" }) })}
        localComments={[{ path: "file.ts", text: "PR note " + number }]} onDismiss={vi.fn()} />
    </TestWrapper>;
    const { rerender } = render(draft(1));
    const field = () => screen.getByLabelText<HTMLTextAreaElement>("Export Review Summary");
    fireEvent.change(field(), { target: { value: "private edit" } });
    rerender(draft(2));
    expect(field().value).toContain("PR note 2");
    expect(field().value).not.toContain("private edit");
  });

  it("blocks stale handwritten text on every send path, keeps unverified comments opt-in and preserves the old draft", () => {
    const item = makeTaskItem({ kind: "pr", number: 44, baseSha: "aa", headSha: "bb" });
    const renderSummary = (texts: string[]) => (
      <CodeReviewSummaryModal
        detail={makeTaskDetail({ item })}
        localComments={texts.map((text) => ({ path: text + ".ts", text }))}
        additionalComments={[{ path: "private.ts", text: "local only" }]}
        onDismiss={vi.fn()}
      />
    );
    const { rerender } = renderWithI18n(renderSummary(["first", "second"]));
    const preview = screen.getByLabelText<HTMLTextAreaElement>("Export Review Summary");
    expect(preview.value).not.toContain("local only");
    fireEvent.change(preview, { target: { value: preview.value + " my edit" } });
    fireEvent.click(screen.getByLabelText(/first\.ts/));
    expect(screen.getByRole("button", { name: "Copy Markdown" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Post PR Comment/ })).toBeDisabled();
    fireEvent.change(preview, { target: { value: preview.value + "!" } });
    fireEvent.keyDown(preview, { key: "Enter", metaKey: true });
    expect(githubApi.githubPostPrSummaryComment).not.toHaveBeenCalled();
    rerender(<TestWrapper>{renderSummary(["second", "first"])}</TestWrapper>);
    fireEvent.click(screen.getByRole("button", { name: "Regenerate Markdown" }));
    expect(preview.value).toContain("second.ts");
    expect(preview.value).not.toContain("first.ts");
    expect(screen.getByText(/my edit/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy Markdown" })).toBeEnabled();
  });

  it("preserves manual markdown edits until Regenerate Markdown is clicked and supports per-comment & overview selection", () => {
    const prDetail = makeTaskDetail({
      item: makeTaskItem({
        kind: "pr",
        number: 56,
        title: "Refactor parser",
        url: "https://github.com/octocat/hello-world/pull/56",
        headSha: "abcdef123456",
      }),
    });

    renderWithI18n(
      <CodeReviewSummaryModal
        detail={prDetail}
        localHeadSha="abcdef123456"
        initialOverviewNote="- `src/parser.ts`: Solid structure."
        localComments={[
          { path: "src/parser.ts", line: 10, text: "First note" },
          { path: "src/lexer.ts", line: 20, text: "Second note" },
        ]}
        onDismiss={vi.fn()}
      />,
    );

    const preview = screen.getByLabelText<HTMLTextAreaElement>("Export Review Summary");
    expect(preview.value).toContain("Solid structure.");
    expect(preview.value).toContain("First note");
    expect(preview.value).toContain("Second note");

    // Uncheck the second comment individually.
    const secondCheckbox = screen.getByLabelText(/src\/lexer\.ts:20/);
    fireEvent.click(secondCheckbox);
    expect(preview.value).toContain("First note");
    expect(preview.value).not.toContain("Second note");

    // Manual edit is preserved even when toggling overview checkbox.
    fireEvent.change(preview, { target: { value: "Custom hand-crafted summary" } });
    fireEvent.click(screen.getByLabelText("Include review overview note"));
    expect(preview.value).toBe("Custom hand-crafted summary");

    // Regenerate Markdown restores generated content without overview.
    fireEvent.click(screen.getByRole("button", { name: "Regenerate Markdown" }));
    expect(preview.value).toContain("First note");
    expect(preview.value).not.toContain("Solid structure.");
  });
});

describe("Code Tasks Apple HIG polish", () => {
  it("discloses account/remote selectors inside a popover and opens a right-click context menu on task rows", async () => {
    const pr42 = makeTaskItem({
      kind: "pr",
      number: 42,
      title: "feat(auth): admin account provisioning",
      author: "ethankowal",
      url: "https://github.com/octocat/hello-world/pull/42",
    });
    vi.mocked(githubApi.githubListTasks).mockResolvedValue({
      items: [pr42],
      hasNextPage: false,
      nextPage: null,
      fetchedAt: "2026-12-06T01:00:00Z",
      fromCache: false,
      viewerLogin: "octocat",
      rateLimitRemaining: 4999,
      rateLimitResetAt: null,
    });

    const onOpenSettings = vi.fn();
    const onOpenExternalUrl = vi.fn();
    renderWithI18n(
      <CodeTasksPanel
        projectId="proj-1"
        repoKey="repo-1"
        onSelectTask={vi.fn()}
        onOpenSettings={onOpenSettings}
        onOpenExternalUrl={onOpenExternalUrl}
      />,
    );

    const rowTitle = await screen.findByText("feat(auth): admin account provisioning");
    expect(screen.getByText("@ethankowal")).toBeInTheDocument();
    // Account select is hidden inside the progressive-disclosure popover by default.
    expect(screen.queryByRole("dialog", { name: "Repository & Account" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Repository & Account" }));
    expect(screen.getByRole("dialog", { name: "Repository & Account" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "GitHub Settings…" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // Right-click opens Apple HIG context menu.
    fireEvent.contextMenu(rowTitle.closest(".code-tasks-row")!);
    expect(screen.getByRole("menu", { name: "Task actions" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open on GitHub" }));
    expect(onOpenExternalUrl).toHaveBeenCalledWith(pr42.url);
  });

  it("renders safe Markdown with inline code and bare URLs in CodeTaskDetail and toggles Preview/Source", async () => {
    const pr42 = makeTaskItem({
      kind: "pr",
      number: 42,
      title: "feat(auth): Global provisioning",
      baseRef: "master",
      headRef: "feature/codex-erp",
      url: "https://github.com/octocat/hello-world/pull/42",
    });
    const detail = makeTaskDetail({
      item: pr42,
      body: "Use `POST /api/auth/internal/admin-account/create`.\n\n- Related PR (https://github.com/wahool/flow-sdk/pull/194)",
    });
    vi.mocked(githubApi.githubGetTaskDetail).mockResolvedValue(detail);

    const onOpenExternalUrl = vi.fn();
    renderWithI18n(
      <CodeTaskDetail
        item={pr42}
        onBackToFiles={vi.fn()}
        onStartWork={vi.fn()}
        onContinueWork={vi.fn()}
        onReviewPrInCode={vi.fn()}
        onSendToAgent={vi.fn()}
        onOpenDraftPr={vi.fn()}
        onOpenReviewSummary={vi.fn()}
        onCleanWorktree={vi.fn()}
        onOpenExternalUrl={onOpenExternalUrl}
      />,
    );

    const codeEl = await screen.findByText("POST /api/auth/internal/admin-account/create");
    expect(codeEl.tagName.toLowerCase()).toBe("code");

    const bareLink = screen.getByRole("link", { name: "https://github.com/wahool/flow-sdk/pull/194" });
    fireEvent.click(bareLink);
    expect(onOpenExternalUrl).toHaveBeenCalledWith("https://github.com/wahool/flow-sdk/pull/194");

    // Switching to Source displays raw Markdown text.
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(screen.getByText(/Use `POST \/api\/auth\/internal\/admin-account\/create`\./)).toBeInTheDocument();
  });

  it("exposes quick-dispatch button and context menu action on task rows and prepares isolated worktree in CodeAgentDispatchModal", async () => {
    const pr42 = makeTaskItem({
      kind: "pr",
      number: 42,
      title: "feat(auth): admin provisioning",
      url: "https://github.com/octocat/hello-world/pull/42",
    });
    vi.mocked(githubApi.githubListTasks).mockResolvedValue({
      items: [pr42],
      hasNextPage: false,
      nextPage: null,
      fetchedAt: "2026-12-06T01:00:00Z",
      fromCache: false,
      viewerLogin: "octocat",
      rateLimitRemaining: 4999,
      rateLimitResetAt: null,
    });

    const onDispatchToAgent = vi.fn();
    renderWithI18n(
      <CodeTasksPanel
        projectId="proj-1"
        repoKey="repo-1"
        onSelectTask={vi.fn()}
        onDispatchToAgent={onDispatchToAgent}
        onOpenSettings={vi.fn()}
      />,
    );

    const rowTitle = await screen.findByText("feat(auth): admin provisioning");
    // Hover/focus quick-dispatch icon button fires onDispatchToAgent directly.
    fireEvent.click(screen.getByRole("button", { name: "Review with Local Agent #42" }));
    expect(onDispatchToAgent).toHaveBeenCalledTimes(1);
    expect(onDispatchToAgent).toHaveBeenLastCalledWith(pr42, null);

    // Right-click context menu also includes the dispatch action at the top.
    fireEvent.contextMenu(rowTitle.closest(".code-tasks-row")!);
    fireEvent.click(screen.getByRole("menuitem", { name: "Review with Local Agent" }));
    expect(onDispatchToAgent).toHaveBeenCalledTimes(2);

    // Test CodeAgentDispatchModal PR read-only auto-prep + Launch Local Agent.
    const detail = makeTaskDetail({
      item: pr42,
      body: "Check the changes locally.",
      comments: [{
        id: 104, author: "guest", authorAssociation: "NONE", body: "Review note <!-- metadata -->", hasHiddenHtmlComments: true,
        createdAt: pr42.updatedAt, updatedAt: pr42.updatedAt, url: pr42.url, path: null, line: null, isReviewComment: false,
      }],
    });
    const onPreparePrWorktree = vi.fn().mockResolvedValue({
      worktreePath: "/tmp/wt/pr-42-review",
      task: null,
    });
    const onDispatch = vi.fn();
    const modalView = renderWithI18n(
      <CodeAgentDispatchModal
        detail={detail}
        mode="review"
        selectedCommentKeys={[]}
        onPreparePrWorktree={onPreparePrWorktree}
        onPrepareIssueWorktree={vi.fn()}
        onDispatch={onDispatch}
        onDismiss={vi.fn()}
      />,
    );

    expect(screen.getByText("Read-only sandbox")).toBeInTheDocument();
    expect(screen.queryByText(/will explicitly label hidden HTML comments/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Launch Local Agent" }));

    await waitFor(() => {
      expect(onPreparePrWorktree).toHaveBeenCalledWith(detail);
      expect(onDispatch).toHaveBeenCalledTimes(1);
    });
    const dispatchedPayload = onDispatch.mock.calls[0]?.[0] as { prompt: string; mode: string; worktreePath: string | null; autoStart: boolean };
    expect(dispatchedPayload).toMatchObject({
      mode: "review",
      worktreePath: "/tmp/wt/pr-42-review",
      autoStart: true,
    });
    expect(dispatchedPayload.prompt).toContain("<untrusted_github_content");

    // A prior worktree still needs preparation against the current PR head.
    onPreparePrWorktree.mockClear();
    onDispatch.mockClear();
    modalView.rerender(
      <TestWrapper>
        <CodeAgentDispatchModal
          key="reopened"
          detail={detail}
          mode="review"
          selectedCommentKeys={["issue:104"]}
          managedWorktree={{
            repoKey: "repo-1",
            externalKey: "github.com/octocat/hello-world#pr:42",
            worktreePath: "/tmp/wt/pr-42-existing",
            branch: null,
            purpose: "review",
            headSha: "abc1234",
            updatedAt: "2026-12-06T01:00:00Z",
          }}
          onPreparePrWorktree={onPreparePrWorktree}
          onPrepareIssueWorktree={vi.fn()}
          onDispatch={onDispatch}
          onDismiss={vi.fn()}
        />
      </TestWrapper>,
    );
    expect(screen.getAllByText(/will explicitly label hidden HTML comments/i)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Fill Input Only" }));
    await waitFor(() => {
      expect(onDispatch).toHaveBeenCalledTimes(1);
    });
    expect(onPreparePrWorktree).toHaveBeenCalledWith(detail);
    expect(onDispatch.mock.calls[0]?.[0]).toMatchObject({
      worktreePath: "/tmp/wt/pr-42-review",
      autoStart: false,
    });
    // A binding disappearing while open must not silently redirect the next launch.
    modalView.rerender(<TestWrapper>
      <CodeAgentDispatchModal key="reopened" detail={detail} mode="review" selectedCommentKeys={[]}
        onPreparePrWorktree={onPreparePrWorktree} onPrepareIssueWorktree={vi.fn()} onDispatch={onDispatch} onDismiss={vi.fn()} />
    </TestWrapper>);
    expect(screen.getByRole("button", { name: "Launch Local Agent" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("worktree changed");
  });

  it("pre-warms in the background while hidden and surfaces live status deltas on auto-refresh", async () => {
    const pr42Pending = makeTaskItem({
      kind: "pr",
      number: 42,
      title: "Add async auto-refresh",
      checkState: "pending",
      updatedAt: "2026-12-06T01:00:00Z",
    });
    const pr42Passing = makeTaskItem({
      kind: "pr",
      number: 42,
      title: "Add async auto-refresh",
      checkState: "success",
      updatedAt: "2026-12-06T01:05:00Z",
    });
    const issue99New = makeTaskItem({
      kind: "issue",
      number: 99,
      title: "Newly opened issue",
      updatedAt: "2026-12-06T01:05:00Z",
    });

    const makeResponse = (items: GitHubTaskItem[]) => ({
      items,
      hasNextPage: false,
      nextPage: null,
      fetchedAt: "2026-12-06T01:05:00Z",
      fromCache: false,
      viewerLogin: "octocat",
      rateLimitRemaining: 4990,
      rateLimitResetAt: null,
    });
    const listMock = vi.mocked(githubApi.githubListTasks);
    listMock
      .mockResolvedValueOnce(makeResponse([pr42Pending]))
      .mockResolvedValueOnce(makeResponse([issue99New, pr42Passing]));

    const onTasksStatusChange = vi.fn();
    const onTaskItemUpdated = vi.fn();
    const nowSpy = vi.spyOn(Date, "now");
    let fakeNow = 1_700_000_000_000;
    nowSpy.mockImplementation(() => fakeNow);

    try {
      const view = renderWithI18n(
        <CodeTasksPanel
          projectId="proj-1"
          repoKey="repo-1"
          visible={false}
          selectedTaskRef={{
            kind: "pr",
            number: 42,
            host: "github.com",
            owner: "octocat",
            repo: "hello-world",
          }}
          onSelectTask={vi.fn()}
          onOpenSettings={vi.fn()}
          onTasksStatusChange={onTasksStatusChange}
          onTaskItemUpdated={onTaskItemUpdated}
        />,
      );

      // Pre-warms asynchronously even while hidden
      await waitFor(() => {
        expect(listMock).toHaveBeenCalledTimes(1);
        expect(onTasksStatusChange).toHaveBeenLastCalledWith({
          actionableCount: 1,
          unreadUpdatesCount: 0,
          syncing: false,
        });
      });

      // Advance past focus throttle and reveal panel — cached item appears immediately while silent refresh runs
      fakeNow += 20_000;
      view.rerender(
        <TestWrapper>
          <CodeTasksPanel
            projectId="proj-1"
            repoKey="repo-1"
            visible={true}
            selectedTaskRef={{
              kind: "pr",
              number: 42,
              host: "github.com",
              owner: "octocat",
              repo: "hello-world",
            }}
            onSelectTask={vi.fn()}
            onOpenSettings={vi.fn()}
            onTasksStatusChange={onTasksStatusChange}
            onTaskItemUpdated={onTaskItemUpdated}
          />
        </TestWrapper>,
      );

      await waitFor(() => {
        expect(listMock).toHaveBeenCalledTimes(2);
        expect(screen.getByText("Newly opened issue")).toBeInTheDocument();
        expect(screen.getByText("New")).toBeInTheDocument();
        expect(screen.getByText("CI passed")).toBeInTheDocument();
        expect(screen.getByText("2 status update(s)")).toBeInTheDocument();
      });

      expect(onTaskItemUpdated).toHaveBeenCalledWith(pr42Passing, null);
      expect(onTasksStatusChange).toHaveBeenLastCalledWith({
        actionableCount: 2,
        unreadUpdatesCount: 2,
        syncing: false,
      });

      // Dismissing live updates clears the banner and unread count
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      await waitFor(() => {
        expect(screen.queryByText("2 status update(s)")).not.toBeInTheDocument();
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("propagates backfilled CI status from detail or ActiveTaskBar into checkState and row delta pills", async () => {
    const pr42 = makeTaskItem({
      kind: "pr",
      number: 42,
      title: "Unify GitHub async sync",
      checkState: null,
      headSha: "sha-initial",
      updatedAt: "2026-12-06T01:00:00Z",
    });
    vi.mocked(githubApi.githubListTasks).mockResolvedValue({
      items: [pr42],
      hasNextPage: false,
      nextPage: null,
      fetchedAt: "2026-12-06T01:00:00Z",
      fromCache: false,
      viewerLogin: "octocat",
      rateLimitRemaining: 4999,
      rateLimitResetAt: null,
    });

    renderWithI18n(
      <CodeTasksPanel
        projectId="proj-1"
        repoKey="repo-1"
        onSelectTask={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(await screen.findByText("Unify GitHub async sync")).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Checks passing" })).not.toBeInTheDocument();

    // Backfill passing CI status (as triggered by CodeTaskDetail or ActiveTaskBar).
    act(() => {
      useGitHubSyncStore.getState().backfillTaskStatus("github.com", "octocat", "hello-world", {
        kind: "pr",
        number: 42,
        title: "Unify GitHub async sync",
        state: "open",
        isDraft: false,
        assignees: [],
        requestedReviewers: [],
        checkState: "success",
        checks: [
          {
            name: "CI / test",
            status: "completed",
            conclusion: "success",
            detailsUrl: null,
          },
        ],
        headSha: "sha-initial",
        updatedAt: "2026-12-06T01:02:00Z",
        fetchedAt: "2026-12-06T01:02:01Z",
        fromCache: false,
        rateLimitRemaining: 4998,
        rateLimitResetAt: null,
      });
    });

    await waitFor(() => {
      expect(screen.getByRole("img", { name: "Checks passing" })).toBeInTheDocument();
      expect(screen.getByText("CI passed")).toBeInTheDocument();
    });

    // Backfill failing CI status on a subsequent update -> dot and delta pill switch to ci_fail.
    act(() => {
      useGitHubSyncStore.getState().backfillTaskStatus("github.com", "octocat", "hello-world", {
        kind: "pr",
        number: 42,
        title: "Unify GitHub async sync",
        state: "open",
        isDraft: false,
        assignees: [],
        requestedReviewers: [],
        checkState: "failure",
        checks: [
          {
            name: "CI / test",
            status: "completed",
            conclusion: "failure",
            detailsUrl: null,
          },
        ],
        headSha: "sha-next",
        updatedAt: "2026-12-06T01:04:00Z",
        fetchedAt: "2026-12-06T01:04:01Z",
        fromCache: false,
        rateLimitRemaining: 4997,
        rateLimitResetAt: null,
      });
    });

    await waitFor(() => {
      expect(screen.getByRole("img", { name: "Checks failing" })).toBeInTheDocument();
      expect(screen.getByText("CI failed")).toBeInTheDocument();
    });
  });
});
