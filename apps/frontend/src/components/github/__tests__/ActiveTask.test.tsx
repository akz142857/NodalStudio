import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGitHubSyncStore } from "../../../lib/github-sync";
import * as githubApi from "../../../platform/github";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  listAgentTasks,
  resetInMemoryAgentStoreForTests,
  saveAgentTask,
} from "../../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../../code-view/agents/agent-types";
import { ActiveTaskBar } from "../ActiveTaskBar";
import { ActiveTaskProvider, useActiveTask } from "../ActiveTaskContext";

function makeTask(overrides?: Partial<AgentTaskRecord>): AgentTaskRecord {
  return {
    id: "task-1",
    repoKey: "repo-1",
    title: "Add GitHub task bar polish",
    goal: "Improve active task bar",
    acceptanceCriteria: "Tests pass",
    stage: "develop",
    revision: 1,
    deviceWorktreePath: "/tmp/wt-task-1",
    baseCommit: "abc123",
    targetCommit: "def456",
    isWorktreeSnapshot: false,
    diffFingerprint: null,
    contextPaths: [],
    externalRef: {
      provider: "github",
      host: "github.com",
      repoId: "acme/nodal",
      owner: "acme",
      repo: "nodal",
      kind: "issue",
      number: 42,
      url: "https://github.com/acme/nodal/issues/42",
    },
    interactionMode: "develop",
    attachedEvidence: null,
    createdAt: "2026-12-06T00:00:00Z",
    updatedAt: "2026-12-06T00:00:00Z",
    ...overrides,
  };
}

function ContextHarness({
  onContext,
}: {
  onContext: (ctx: ReturnType<typeof useActiveTask>) => void;
}) {
  const ctx = useActiveTask();
  onContext(ctx);
  return <ActiveTaskBar />;
}

describe("ActiveTaskBar & ActiveTaskContext", () => {
  beforeEach(() => {
    resetInMemoryAgentStoreForTests();
    useGitHubSyncStore.getState().resetAll();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("applies ds-surface to ActiveTaskBar and shows Clean Worktree only when handler and deviceWorktreePath exist", async () => {
    const task = makeTask({ title: "#42 Add GitHub task bar polish" });
    await saveAgentTask(task);
    const onCleanWorktree = vi.fn();

    const rendered = render(
      <ActiveTaskProvider repoKey="repo-1" onCleanWorktree={onCleanWorktree}>
        <ActiveTaskBar />
      </ActiveTaskProvider>,
    );

    const region = await screen.findByRole("region", { name: "Active Task" });
    expect(region).toHaveClass("active-task-bar", "ds-surface");
    expect(screen.getByText("Add GitHub task bar polish")).toBeVisible();
    expect(screen.getByText("#42")).toBeVisible();

    const cleanButton = screen.getByRole("button", { name: "Clean Worktree" });
    fireEvent.click(cleanButton);
    expect(onCleanWorktree).toHaveBeenCalledWith(expect.objectContaining({ id: "task-1" }));

    // Without onCleanWorktree callback, Clean Worktree button is hidden.
    rendered.rerender(
      <ActiveTaskProvider repoKey="repo-1">
        <ActiveTaskBar />
      </ActiveTaskProvider>,
    );
    expect(screen.queryByRole("button", { name: "Clean Worktree" })).toBeNull();

    // Without deviceWorktreePath, Clean Worktree button is hidden even if handler is provided.
    await saveAgentTask({ ...task, deviceWorktreePath: null });
    rendered.rerender(
      <ActiveTaskProvider repoKey="repo-1" onCleanWorktree={onCleanWorktree}>
        <ActiveTaskBar />
      </ActiveTaskProvider>,
    );
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Clean Worktree" })).toBeNull();
    });
  });

  it.each(["checkout", "issue"])("waits for explicit selection for two tasks sharing the same %s", async kind => {
    await saveAgentTask(makeTask());
    await saveAgentTask(makeTask({ id: "task-2", ...(kind === "checkout"
      ? { deviceWorktreePath: "/private/tmp/wt-task-1", externalRef: null }
      : { deviceWorktreePath: "/tmp/other" }) }));
    let latest!: ReturnType<typeof useActiveTask>;
    render(<ActiveTaskProvider repoKey="repo-1">
      <ContextHarness onContext={ctx => { latest = ctx; }} />
    </ActiveTaskProvider>);
    await waitFor(() => expect(latest.tasks).toHaveLength(2));
    expect(latest.activeTask).toBeNull();
    act(() => latest.setActiveTaskId("task-2"));
    expect(latest.activeTask?.id).toBe("task-2");
    expect(latest.explicitTaskId).toBe("task-2");
  });

  it("serializes concurrent updateActiveTask and attachModelEvidence without clobbering fields", async () => {
    const task = makeTask();
    await saveAgentTask(task);
    let latestCtx: ReturnType<typeof useActiveTask> | null = null;

    render(
      <ActiveTaskProvider repoKey="repo-1">
        <ContextHarness onContext={(ctx) => { latestCtx = ctx; }} />
      </ActiveTaskProvider>,
    );

    await screen.findByRole("region", { name: "Active Task" });

    // Fire two concurrent mutations on the same task.
    await act(async () => {
      await Promise.all([
        latestCtx!.updateActiveTask({
          externalRef: {
            ...task.externalRef!,
            linkedPrNumber: 99,
            linkedPrUrl: "https://github.com/acme/nodal/pull/99",
          },
        }),
        latestCtx!.attachModelEvidence("<details>migration evidence</details>", "orders (3)"),
      ]);
    });

    const persisted = (await listAgentTasks("repo-1")).find((item) => item.id === "task-1");
    expect(persisted?.externalRef?.linkedPrNumber).toBe(99);
    expect(persisted?.attachedEvidence?.modelMigrationMarkdown).toBe("<details>migration evidence</details>");
    expect(persisted?.attachedEvidence?.modelSummaryLabel).toBe("orders (3)");
  });

  it.each(["rebound", "deleted", "closed", "switched"])("aborts a queued attachment if the task was %s during validation", async state => {
    const task = await saveAgentTask(makeTask());
    let latest!: ReturnType<typeof useActiveTask>;
    render(<ActiveTaskProvider repoKey={task.repoKey}>
      <ContextHarness onContext={ctx => { latest = ctx; }} />
    </ActiveTaskProvider>);
    await screen.findByRole("region", { name: "Active Task" });
    await act(async () => {
      let selected = true;
      const pending = latest.attachModelEvidence("do not attach", undefined, undefined, {
        kind: "preflight", isCurrent: () => selected,
        validate: async () => {
          if (state === "deleted") {
            const storage = await import("../../code-view/agents/agent-storage");
            await storage.deleteAgentTask(task.repoKey, task.id);
          } else if (state === "switched") {
            const other = await saveAgentTask(makeTask({ id: "other" }));
            latest.selectTask(other);
            selected = false;
          } else {
            await saveAgentTask(state === "closed" ? { ...task, stage: "done" }
              : { ...task, externalRef: { ...task.externalRef!, headSha: "new" } });
          }
        },
      });
      await expect(pending).rejects.toThrow(state === "deleted" ? /no longer exists/ : /Task changed/);
    });
    const records = await listAgentTasks(task.repoKey);
    expect(records.some(item => item.attachedEvidence)).toBe(false);
    if (state === "deleted") expect(records).toHaveLength(0);
  });

  it("clears the active task from ActiveTaskBar when marked done", async () => {
    const task = makeTask();
    await saveAgentTask(task);
    let latestCtx: ReturnType<typeof useActiveTask> | null = null;

    render(
      <ActiveTaskProvider repoKey="repo-1">
        <ContextHarness onContext={(ctx) => { latestCtx = ctx; }} />
      </ActiveTaskProvider>,
    );

    await screen.findByRole("region", { name: "Active Task" });
    act(() => {
      latestCtx!.selectTask(task);
    });
    expect(screen.getByRole("region", { name: "Active Task" })).toBeInTheDocument();

    await act(async () => {
      await latestCtx!.updateActiveTask({ stage: "done" });
    });

    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Active Task" })).toBeNull();
    });
  });

  it("ignores stale listAgentTasks reloads that finish after selectTask", async () => {
    const initialTask = makeTask({ id: "task-old", title: "Old task" });
    const newerTask = makeTask({
      id: "task-new",
      title: "Newly selected task",
      externalRef: {
        provider: "github",
        host: "github.com",
        repoId: "acme/nodal",
        owner: "acme",
        repo: "nodal",
        kind: "issue",
        number: 88,
        url: "https://github.com/acme/nodal/issues/88",
      },
    });
    await saveAgentTask(initialTask);
    let latestCtx: ReturnType<typeof useActiveTask> | null = null;

    // Intercept a reload triggered by AGENT_RECORDS_CHANGED_EVENT so we can resolve it late.
    let resolveDelayed: ((value: AgentTaskRecord[]) => void) | null = null;
    const storageModule = await import("../../code-view/agents/agent-storage");
    const originalList = storageModule.listAgentTasks;
    let callCount = 0;
    vi.spyOn(storageModule, "listAgentTasks").mockImplementation((key: string) => {
      callCount += 1;
      if (callCount === 2) {
        return new Promise<AgentTaskRecord[]>((resolve) => {
          resolveDelayed = resolve;
        });
      }
      return originalList(key);
    });

    render(
      <ActiveTaskProvider repoKey="repo-1">
        <ContextHarness onContext={(ctx) => { latestCtx = ctx; }} />
      </ActiveTaskProvider>,
    );

    await screen.findByText("Old task");

    // Start a slow reload, then call selectTask before the slow reload finishes.
    act(() => {
      window.dispatchEvent(new Event(AGENT_RECORDS_CHANGED_EVENT));
    });
    act(() => {
      latestCtx!.selectTask(newerTask);
    });
    expect(screen.getByText("Newly selected task")).toBeInTheDocument();

    // Now let the stale reload resolve with only initialTask; it must NOT clobber newerTask.
    await act(async () => {
      resolveDelayed?.([initialTask]);
      await Promise.resolve();
    });

    expect(screen.getByText("Newly selected task")).toBeInTheDocument();
  });

  it("displays live CI status badge (pending -> passing -> failing) and refreshes on click when wrapped in QueryClientProvider", async () => {
    const prTask = makeTask({
      id: "task-pr-42",
      title: "Implement global async GitHub sync",
      interactionMode: "review",
      externalRef: {
        provider: "github",
        host: "github.com",
        repoId: "acme/nodal",
        owner: "acme",
        repo: "nodal",
        kind: "pr",
        number: 42,
        url: "https://github.com/acme/nodal/pull/42",
      },
    });
    await saveAgentTask(prTask);

    vi.spyOn(githubApi, "isGitHubDesktopAvailable").mockReturnValue(true);
    let networkCall = 0;
    const statusSpy = vi.spyOn(githubApi, "githubGetTaskStatus").mockImplementation((input) => {
      if (input.cacheOnly) {
        return Promise.reject(new Error("cache_miss::cold"));
      }
      networkCall += 1;
      const checkState =
        networkCall === 1 ? "pending" : networkCall === 2 ? "success" : "failure";
      return Promise.resolve({
        kind: "pr",
        number: 42,
        title: "Implement global async GitHub sync",
        state: "open",
        isDraft: false,
        assignees: [],
        requestedReviewers: [],
        checkState,
        checks: [{ name: "build", status: checkState === "pending" ? "in_progress" : "completed",
          conclusion: checkState === "pending" ? null : checkState, detailsUrl: null }],
        checksSyncedAt: "2026-12-06T01:01:00Z",
        headSha: "sha-1",
        updatedAt: `2026-12-06T01:0${networkCall}:00Z`,
        fetchedAt: `2026-12-06T01:0${networkCall}:01Z`,
        fromCache: false,
        rateLimitRemaining: 4990,
        rateLimitResetAt: null,
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <ActiveTaskProvider repoKey="repo-1">
          <ActiveTaskBar />
        </ActiveTaskProvider>
      </QueryClientProvider>,
    );

    const pendingBtn = await screen.findByRole("button", { name: /CI Running/i });
    expect(pendingBtn).toHaveAttribute("data-tone", "pending");

    // Clicking the live CI badge forces an immediate refresh -> Passing
    fireEvent.click(pendingBtn);
    const passingBtn = await screen.findByRole("button", { name: /CI Passing/i });
    expect(passingBtn).toHaveAttribute("data-tone", "success");
    expect(statusSpy).toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));

    // Refresh again -> Failing
    fireEvent.click(passingBtn);
    const failingBtn = await screen.findByRole("button", { name: /CI Failing/i });
    expect(failingBtn).toHaveAttribute("data-tone", "failure");
  });

  it("displays merged remote state pill from live githubGetTaskStatus", async () => {
    const prTask = makeTask({
      id: "task-pr-77",
      title: "Land async cache layer",
      interactionMode: "review",
      externalRef: {
        provider: "github",
        host: "github.com",
        repoId: "acme/nodal",
        owner: "acme",
        repo: "nodal",
        kind: "pr",
        number: 77,
        url: "https://github.com/acme/nodal/pull/77",
      },
    });
    await saveAgentTask(prTask);

    vi.spyOn(githubApi, "isGitHubDesktopAvailable").mockReturnValue(true);
    vi.spyOn(githubApi, "githubGetTaskStatus").mockImplementation((input) => {
      if (input.cacheOnly) {
        return Promise.reject(new Error("cache_miss::cold"));
      }
      return Promise.resolve({
        kind: "pr",
        number: 77,
        title: "Land async cache layer",
        state: "merged",
        isDraft: false,
        assignees: [],
        requestedReviewers: [],
        checkState: "success",
        checks: [{ name: "build", status: "completed", conclusion: "success", detailsUrl: null }],
        checksSyncedAt: "2026-12-06T02:00:00Z",
        headSha: "sha-merged",
        updatedAt: "2026-12-06T02:00:00Z",
        fetchedAt: "2026-12-06T02:00:01Z",
        fromCache: false,
        rateLimitRemaining: 4990,
        rateLimitResetAt: null,
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <ActiveTaskProvider repoKey="repo-1">
          <ActiveTaskBar />
        </ActiveTaskProvider>
      </QueryClientProvider>,
    );

    const mergedPill = await screen.findByText("Merged");
    expect(mergedPill).toHaveClass("active-task-bar-status-pill");
    expect(mergedPill).toHaveAttribute("data-tone", "logical");
    expect(await screen.findByRole("button", { name: /CI Passing/i })).toBeInTheDocument();
  });
});
