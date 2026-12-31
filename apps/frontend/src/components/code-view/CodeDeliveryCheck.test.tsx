import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { useGitHubSyncStore } from "../../lib/github-sync/delta-store";
import { refreshDeliveryChecks } from "../../lib/github-sync/hooks";
import { githubGetTaskStatus, type GitHubTaskStatusSnapshot } from "../../platform/github";
import { selectWorkspaceGeneration } from "../../platform/workspace-storage";
import type { CodeReviewPlatform } from "../../platform/code-review";
import { CodeDeliveryCheck } from "./CodeDeliveryCheck";
import { checkResult } from "./delivery-ci";
import { matchingSample, useDeliverySamples } from "./delivery-samples";

vi.mock("../../platform/github", async original => ({
  ...(await original<typeof import("../../platform/github")>()), githubGetTaskStatus: vi.fn(),
}));
const head = "a".repeat(40);
const check = { name: "build", status: "completed", conclusion: "success", detailsUrl: null };
const snapshot = {
  kind: "pr", number: 4, headSha: head, checkState: "success", checks: [check],
  checksSyncedAt: "2026-12-31T01:00:00Z", fromCache: false,
} as GitHubTaskStatusSnapshot;

afterEach(() => {
  cleanup();
  useGitHubSyncStore.getState().resetAll();
  vi.resetAllMocks();
  localStorage.clear();
  selectWorkspaceGeneration(null);
});

it.each([
  [{}, "passed"],
  [{ headSha: "other" }, "mismatch"], [{ number: 7 }, "mismatch"],
  [{ fromCache: true }, "unknown"], [{ checksError: "limited" }, "unknown"],
  [{ checksSyncedAt: null }, "unknown"], [{ checksSyncedAt: "invalid" }, "unknown"],
  [{ checks: [] }, "empty"], [{ checks: [check, { ...check, conclusion: "neutral" }] }, "neutral"],
  [{ checks: [check, { ...check, conclusion: "skipped" }] }, "skipped"],
  [{ checks: [check, { ...check, status: "queued", conclusion: null }] }, "pending"],
  [{ checks: [{ ...check, status: "in_progress", conclusion: null }, { ...check, conclusion: "failure" }] }, "failed"],
  [{ checkState: "pending" }, "unknown"],
  [{ checksVerified: false }, "unknown"], [{ fromCache: true, checksVerified: true }, "passed"],
  [{ checks: [check, { ...check, conclusion: "cancelled" }] }, "cancelled"],
] satisfies [Partial<GitHubTaskStatusSnapshot>, string][])("classifies only complete CI for this PR and commit %j", (update, result) => {
  expect(checkResult({ ...snapshot, ...update }, 4, head)).toBe(result);
});

function fixture(offline = false) {
  const project = { key: "checkout", id: "current", git: "ready", name: "Example", baseline: null } as const;
  const state = { branch: "topic", head, indexRevision: "12345678ab", revision: "disk", limited: false, diverged: false, files: [] };
  const reviewRound = vi.fn<NonNullable<CodeReviewPlatform["reviewRound"]>>().mockResolvedValue(state);
  const api: CodeReviewPlatform = { current: () => Promise.resolve(project), reviewRound,
    changes: vi.fn(), choose: vi.fn(), directory: vi.fn(), file: vi.fn() };
  const props: ComponentProps<typeof CodeDeliveryCheck> = {
    context: { api, projectKey: project.key, projectId: project.id, repoKey: "repo", path: "/work",
      branch: state.branch, indexRevision: state.indexRevision, prHead: head, prKey: "pr" },
    reviewKey: "pr", watchKey: "draft", notesKey: "0", projectPath: "/work", tasks: [],
    git: { ...state, baseline: null, baselineChanged: false }, incomplete: false, staged: 2, comments: 1,
    pr: { host: "github.com", owner: "org", repo: "repo", number: 4 },
    accountId: "active", offline, onComments: vi.fn(), onRefresh: vi.fn(),
  };
  const client = new QueryClient();
  const app = (change: Partial<typeof props>) => <QueryClientProvider client={client}>
    <CodeDeliveryCheck {...props} {...change} />
  </QueryClientProvider>;
  const view = render(app({}));
  return { props, reviewRound, state, update: (change: Partial<typeof props>) => view.rerender(app(change)) };
}

it("loads on demand and drops the previous result immediately on refresh or checkout change", async () => {
  vi.mocked(githubGetTaskStatus).mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error("unavailable"));
  const { props, reviewRound, state, update } = fixture();
  expect(reviewRound).not.toHaveBeenCalled();
  expect(githubGetTaskStatus).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Delivery checks"));
  expect(await screen.findByText(/2 files staged/)).toHaveTextContent("12345678");
  expect(await screen.findByText(/All checks reported/)).toBeVisible();
  expect(githubGetTaskStatus).toHaveBeenCalledWith(expect.objectContaining({
    number: 4, accountId: "active", forceRefresh: true, includeChecks: true, knownHeadSha: head,
  }));
  reviewRound.mockResolvedValueOnce({ ...state, indexRevision: "other" });
  fireEvent.click(screen.getByText("Refresh"));
  expect(screen.queryByText(/All checks reported/)).toBeNull();
  expect(await screen.findByText(/Incomplete results/)).toBeVisible();
  expect(screen.queryByText(/2 files staged/)).toBeNull();
  update({ git: { ...props.git, head: "other" }, watchKey: "changed" });
  expect(screen.getAllByText(/local checkout differs/).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByText("Open comments (1)"));
  expect(props.onComments).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("reflects later CI failures from the same account and invalidates a changed PR head", async () => {
  const failed = { ...snapshot, checkState: "failure", checks: [{ ...check, conclusion: "failure" }] };
  vi.mocked(githubGetTaskStatus).mockResolvedValueOnce(snapshot).mockResolvedValueOnce(failed)
    .mockResolvedValueOnce(failed).mockResolvedValueOnce({ ...snapshot, headSha: "different" });
  const { props } = fixture();
  fireEvent.click(screen.getByText("Delivery checks"));
  expect(await screen.findByText(/All checks reported/)).toBeVisible();
  const refresh = async (accountId: string) => {
    await act(async () => {
      await refreshDeliveryChecks({ ...props.pr!, accountId, kind: "pr" }, new AbortController().signal);
    });
  };
  await refresh("other");
  expect(screen.getByText(/All checks reported/)).toBeVisible();
  await refresh("active");
  expect(await screen.findByText(/Checks failed or stopped/)).toBeVisible();
  expect(screen.getByText(/build · failure/)).toBeVisible();
  await refresh("active");
  expect(await screen.findByText(/The PR changed/)).toBeVisible();
  expect(screen.queryByText(/All checks reported/)).toBeNull();
});

it("keeps offline checks local and reports storage issues", async () => {
  localStorage.setItem("nodalstudio.code-rounds.v1", "bad");
  fixture(true);
  fireEvent.click(screen.getByText("Delivery checks"));
  expect(await screen.findByText(/Could not read fix history/)).toBeVisible();
  expect(screen.getByText(/Offline/)).toBeVisible();
  expect(githubGetTaskStatus).not.toHaveBeenCalled();
});

it("discards aggregates across scope or task switches and verifies both disk and round revisions", () => {
  const { result, rerender } = renderHook(({ key, task }) => useDeliverySamples(key, "watch", "topic", "t", task),
    { initialProps: { key: "a", task: 1 } });
  const value = { label: "orders", at: 1, queryId: "q", sampled: 2, nulls: 1, durationMs: 1 };
  act(() => result.current.sink.save("disk", value, true));
  const version = result.current.sample!.roundVersion!;
  expect(matchingSample(result.current.sample, "disk", version)).toEqual(value);
  expect(matchingSample(result.current.sample, "other", version)).toBeUndefined();
  expect(matchingSample(result.current.sample, "disk", version + 1)).toBeUndefined();
  rerender({ key: "a", task: 2 });
  expect(result.current.sample).toBeUndefined();
  act(() => result.current.sink.save("disk", value, false));
  rerender({ key: "b", task: 2 });
  rerender({ key: "a", task: 2 });
  expect(result.current.sample).toBeUndefined();
});


it("checks the revision twice even without a linked task", async () => {
  const { reviewRound, state } = fixture(true);
  reviewRound.mockResolvedValueOnce(state).mockResolvedValueOnce({ ...state, revision: "different content" });
  fireEvent.click(screen.getByText("Delivery checks"));
  await screen.findAllByText(/Could not verify the checkout/);
  expect(reviewRound).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/files staged/)).toBeNull();
});

it("counts follow-up items only within the same task, version and base", async () => {
  const shared = {
    projectKey: "checkout", repoKey: "repo", path: "/work", branch: "topic", createdAt: 1,
    head, reviewKey: "pr", source: "pr", revision: "disk", fingerprint: "diff", excerptHash: "digest",
    files: [], items: [{ version: "reply", path: "a.ts" }],
  };
  localStorage.setItem("nodalstudio.code-rounds.v1", JSON.stringify([
    { ...shared, id: "another-task", taskId: "other", taskRevision: 2 },
    { ...shared, id: "another-target", base: "old" },
    { ...shared, id: "current", items: [...shared.items, { version: "current-only", path: "b.ts" }] },
    { ...shared, id: "earlier" },
  ]));
  fixture(true);
  fireEvent.click(screen.getByText("Delivery checks"));
  expect(await screen.findByText(/1 of 1/)).toBeVisible();
  expect(screen.getByText(/1 continued in another/)).toBeVisible();
});
