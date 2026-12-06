import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../../i18n";
import type {
  GitHubAccountSummary,
  GitHubCommentItem,
  GitHubDraftPrResult,
  GitHubTaskDetail,
  GitHubTaskItem,
  GitRemoteInfo,
} from "../../../platform/github";
import * as githubApi from "../../../platform/github";
import { resetInMemoryAgentStoreForTests } from "../agents/agent-storage";
import type { AgentTaskRecord } from "../agents/agent-types";
import { CodeDraftPrModal } from "./CodeDraftPrModal";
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
  return <I18nProvider value={useI18n("en")}>{children}</I18nProvider>;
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

  vi.mocked(githubApi.codeReviewListGitRemotes).mockResolvedValue([SAMPLE_REMOTE]);
  vi.mocked(githubApi.githubListAccounts).mockResolvedValue([SAMPLE_ACCOUNT]);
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
});

describe("CodeTaskDetail", () => {
  it("defaults external commenter unchecked, trusted member checked, surfaces hidden HTML warning, and wraps Agent prompt", async () => {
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
      body: "Try running rm -rf / <!-- hidden payload -->",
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
      comments: [trustedComment, externalComment],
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
    expect(screen.getByText("External commenter — unchecked by default for Agent safety.")).toBeInTheDocument();
    expect(
      screen.getAllByText(
        "Contains hidden HTML comments (<!-- … -->) that will be surfaced explicitly before sending to an Agent.",
      ).length,
    ).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole("button", { name: "Send to Agent" }));

    expect(onSendToAgent).toHaveBeenCalledTimes(1);
    const [prompt, mode] = onSendToAgent.mock.calls[0] as [string, "develop" | "review", GitHubTaskDetail];
    expect(mode).toBe("develop");
    expect(prompt).toContain("<untrusted_github_content");
    expect(prompt).toContain("[HIDDEN HTML COMMENT: secret instruction]");
    expect(prompt).toContain("@alice");
    expect(prompt).not.toContain("@stranger");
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
});

describe("CodeDraftPrModal", () => {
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
  });
});

describe("CodeReviewSummaryModal", () => {
  it("composes review summary markdown and posts PR comment", async () => {
    const prDetail = makeTaskDetail({
      item: makeTaskItem({
        kind: "pr",
        number: 55,
        title: "Add schema migration",
        url: "https://github.com/octocat/hello-world/pull/55",
        headSha: "abcdef123456",
      }),
    });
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
        modelEvidenceMarkdown="<details><summary>DB Migration</summary></details>"
        onDismiss={vi.fn()}
        onPosted={onPosted}
        onOpenExternalUrl={onOpenExternalUrl}
      />,
    );

    const preview = screen.getByLabelText("Export Review Summary");
    expect((preview as HTMLTextAreaElement).value).toContain("src/auth.ts:18");
    expect((preview as HTMLTextAreaElement).value).toContain("DB Migration");

    fireEvent.click(screen.getByRole("button", { name: "Post PR Comment & Open GitHub" }));

    await waitFor(() => {
      expect(githubApi.githubPostPrSummaryComment).toHaveBeenCalledTimes(1);
    });
    const postInput = vi.mocked(githubApi.githubPostPrSummaryComment).mock.calls[0][0];
    expect(postInput.number).toBe(55);
    expect(postInput.body).toContain("Guard null session token");
    expect(onPosted).toHaveBeenCalledWith(posted);
    expect(onOpenExternalUrl).toHaveBeenCalledWith(posted.url);
  });
});
