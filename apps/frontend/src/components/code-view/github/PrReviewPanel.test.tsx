import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../../i18n";
import { useGitHubSyncStore } from "../../../lib/github-sync";
import { invoke } from "../../../platform/desktop-invoke";
import type { GitHubTaskItem } from "../../../platform/github";
import { assertUpdateCanRestart } from "../../../platform/update-guard";
import { changeCodeProject, pendingCodeWork } from "../code-project-change";
import { CodeTaskDetail } from "./CodeTaskDetail";
import { PrReviewPanel, ReviewDraftBoundary } from "./PrReviewPanel";
import { originalUrl, requiredChecks, threadFeedback, readReview, type ReviewSnapshot, type ReviewThread } from "./pr-review";

vi.mock("../../../platform/desktop-invoke", () => ({ invoke: vi.fn() }));
afterEach(() => { cleanup(); useGitHubSyncStore.getState().resetAll(); vi.resetAllMocks(); });

const item: GitHubTaskItem = {
  host: "github.com", owner: "org", repo: "test", number: 22, kind: "pr", title: "Fix", isDraft: false,
  baseRef: "main", headRef: "topic", headSha: "a".repeat(40), baseSha: "b".repeat(40), repoId: "r",
  state: "open", author: "dev", authorAssociation: "OWNER", assignees: [], requestedReviewers: [], isFork: false,
  linkedPrNumbers: [], updatedAt: "now", url: "https://github.com/org/test/pull/22", checkState: "pending",
};
const root = { id: "root", body: "fix the parser", author: { login: "dev" }, url: item.url + "#discussion_r2",
  originalCommit: { oid: "c".repeat(40) }, updatedAt: "now" };
const thread: ReviewThread = {
  id: "thread", path: "src/file name.ts", line: 7, originalLine: 3, diffSide: "RIGHT", isResolved: false, isOutdated: false,
  viewerCanReply: true, viewerCanResolve: true, comments: { totalCount: 2, nodes: [root, { ...root, id: "second", body: "also test" }] },
};
const snapshot: ReviewSnapshot = {
  accountId: "account", viewer: "dev", version: "v1",
  pull: {
    number: 22, headSha: item.headSha!, baseSha: item.baseSha!, state: "OPEN", isDraft: false, locked: false,
    reviewDecision: "REVIEW_REQUIRED", mergeable: "CONFLICTING", mergeStateStatus: "BLOCKED",
    baseRef: { branchProtectionRule: {
      requiresApprovingReviews: true, requiredApprovingReviewCount: 2,
      requiresStatusChecks: true, requiredStatusCheckContexts: ["frontend", "rust"],
    } },
    reviewThreads: { totalCount: 1, nodes: [thread] },
    statusCheckRollup: { contexts: { totalCount: 2, nodes: [
      { name: "frontend", status: "COMPLETED", conclusion: "SKIPPED", state: null, isRequired: true },
      { name: "extra", status: "COMPLETED", conclusion: "SUCCESS", state: null, isRequired: false },
    ] } },
  },
};
const props: ComponentProps<typeof PrReviewPanel> = {
  item, checks: [], accountId: "account", matched: true, offline: false, onChanged: vi.fn(), onRequestFix: vi.fn(), openExternal: vi.fn(),
};

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nProvider value={useI18n("en")}>{children}</I18nProvider>;
}

async function openPanel(data = snapshot) {
  vi.mocked(invoke).mockResolvedValueOnce(data);
  const view = render(<PrReviewPanel {...props} />, { wrapper: Wrapper });
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Check on GitHub"));
  await screen.findByText("Conflicting changes");
  return view;
}

function reviewWithCheck(conclusion: string): ReviewSnapshot {
  return { ...snapshot, pull: { ...snapshot.pull, baseRef: null, statusCheckRollup: { contexts: {
    totalCount: 1, nodes: [{ name: "frontend", status: "COMPLETED", conclusion, state: null, isRequired: true }],
  } } } };
}

it("withdraws a passed requirement when Refresh reports a failure on the same PR commit", async () => {
  const detail = (conclusion: string) => ({
    item: { ...item, checkState: conclusion }, accountId: "account", body: "Review", hasHiddenHtmlComments: false,
    comments: [], linkedPrs: [], fetchedAt: new Date().toISOString(), fromCache: false,
    checks: [{ name: "frontend", status: "completed", conclusion, detailsUrl: null }],
  });
  vi.mocked(invoke).mockResolvedValueOnce(detail("success")).mockResolvedValueOnce(reviewWithCheck("SUCCESS"))
    .mockResolvedValueOnce(detail("failure")).mockResolvedValueOnce(reviewWithCheck("SUCCESS"))
    .mockResolvedValueOnce(reviewWithCheck("FAILURE"));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(<QueryClientProvider client={client}>
    <CodeTaskDetail item={item} accountId="account" onBackToFiles={vi.fn()} onStartWork={vi.fn()}
      onContinueWork={vi.fn()} onReviewPrInCode={vi.fn()} onSendToAgent={vi.fn()}
      onOpenDraftPr={vi.fn()} onOpenReviewSummary={vi.fn()} onCleanWorktree={vi.fn()} />
  </QueryClientProvider>, { wrapper: Wrapper });
  fireEvent.click(await screen.findByText("Check on GitHub"));
  expect(await screen.findByText("1 of 1 passed")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText("Checks failing")).toBeVisible();
  expect(screen.queryByText("1 of 1 passed")).toBeNull();
  expect(screen.getByText(/CI results changed/)).toBeVisible();
  fireEvent.click(screen.getByText("Refresh reviews"));
  expect(await screen.findByText(/CI results changed/)).toBeVisible();
  expect(screen.queryByText("1 of 1 passed")).toBeNull();
  fireEvent.click(screen.getByText("Refresh reviews"));
  expect(await screen.findByText("0 of 1 passed")).toBeVisible();
  expect(screen.queryByText(/CI results changed/)).toBeNull();
  expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).toEqual([
    "github_get_task_detail", "github_review_snapshot", "github_get_task_detail", "github_review_snapshot", "github_review_snapshot",
  ]);
});

it("binds even a late review read to its check runs, independent of their order and optional failures", async () => {
  const required = { name: "frontend", runId: "10", status: "completed", conclusion: "success", detailsUrl: null };
  const optional = { ...required, name: "extra", runId: "11", conclusion: "failure" };
  const unchanged = { ...props, item: { ...item, checkState: "failure" } };
  let resolve!: (value: ReviewSnapshot) => void;
  const pending = new Promise<ReviewSnapshot>(done => { resolve = done; });
  vi.mocked(invoke).mockReturnValueOnce(pending).mockResolvedValueOnce(reviewWithCheck("SUCCESS"));
  const view = render(<PrReviewPanel {...unchanged} checks={[required, optional]} />, { wrapper: Wrapper });
  fireEvent.click(screen.getByText("Check on GitHub"));
  const rerun = { ...required, runId: "12" };
  view.rerender(<PrReviewPanel {...unchanged} checks={[rerun, optional]} />);
  await act(async () => { resolve(reviewWithCheck("SUCCESS")); await pending; });
  expect(screen.getByText(/CI results changed/)).toBeVisible();
  expect(screen.getByText("Conflicting changes")).toBeVisible();
  expect(screen.getByText("Review required")).toBeVisible();
  expect(screen.queryByText(/BLOCKED|Required check details|1 of 1 passed/)).toBeNull();
  fireEvent.click(screen.getByText("Refresh reviews"));
  expect(await screen.findByText("1 of 1 passed")).toBeVisible();
  expect(screen.getByText(/BLOCKED/)).toBeVisible();
  view.rerender(<PrReviewPanel {...unchanged} checks={[optional, rerun]} />);
  expect(screen.getByText("1 of 1 passed")).toBeVisible();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it.each(["checks", "rollup", "both"])("preserves non-CI conditions when %s contain same-named required and optional jobs", async source => {
  const success = { name: "build", runId: "11", status: "completed", conclusion: "success", detailsUrl: null };
  const failure = { ...success, runId: "12", conclusion: "failure" };
  const required = { name: "build", status: "COMPLETED", conclusion: "SUCCESS", state: null, isRequired: true };
  const optional = { ...required, isRequired: false, conclusion: "FAILURE" };
  const nodes = source === "checks" ? [required] : [required, optional];
  const data: ReviewSnapshot = { ...snapshot, pull: { ...snapshot.pull,
    baseRef: { branchProtectionRule: { ...snapshot.pull.baseRef!.branchProtectionRule!, requiredStatusCheckContexts: ["build"] } },
    statusCheckRollup: { contexts: { totalCount: nodes.length, nodes } },
  } };
  vi.mocked(invoke).mockResolvedValue(data);
  render(<PrReviewPanel {...props} checks={source === "rollup" ? [failure] : [success, failure]} />, { wrapper: Wrapper });
  for (const action of ["Check on GitHub", "Refresh reviews"]) {
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(await screen.findByText(/CI checks share a name/)).toBeVisible();
    expect(screen.queryByText(/CI results changed|BLOCKED|Required check details|1 of 1 passed|build · SUCCESS/)).toBeNull();
    expect(screen.getByText(item.headSha!.slice(0, 12))).toBeVisible();
    expect(screen.getByText("Review required · Minimum 2")).toBeVisible();
    expect(screen.getByText("Conflicting changes")).toBeVisible();
    expect(screen.getByText("Protected")).toBeVisible();
    expect(screen.getByText("Unresolved", { selector: "dt" }).nextElementSibling).toHaveTextContent("1");
    expect(screen.getByText("Reply to thread")).toBeEnabled();
  }
  fireEvent.click(screen.getByRole("button", { name: "Open on GitHub" }));
  expect(props.openExternal).toHaveBeenCalledWith(item.url);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("keeps an editable reply and never replays a write across same-head CI reruns", async () => {
  const view = await openPanel(reviewWithCheck("SUCCESS"));
  fireEvent.click(screen.getByText("Reply to thread"));
  const field = screen.getByRole("textbox");
  fireEvent.change(field, { target: { value: "Still drafting" } });
  // The aggregate can stay pending while an individual job changes.
  const check = { name: "frontend", status: "completed", conclusion: "failure", detailsUrl: null };
  view.rerender(<PrReviewPanel {...props} checks={[check]} />);
  expect(screen.queryByText("1 of 1 passed")).toBeNull();
  expect(field).toHaveValue("Still drafting");
  expect(field).not.toHaveAttribute("readonly");
  fireEvent.change(field, { target: { value: "Updated after rerun" } });
  fireEvent.click(screen.getByText("Preview"));
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  vi.mocked(invoke).mockReturnValueOnce(pending).mockResolvedValueOnce(reviewWithCheck("SUCCESS"));
  fireEvent.click(screen.getByText("Confirm on GitHub"));
  view.rerender(<PrReviewPanel {...props} checks={[{ ...check, conclusion: "success" }]} />);
  await act(async () => { finish(); await pending; });
  expect(await screen.findByText("GitHub confirmed the action.")).toBeVisible();
  const writes = vi.mocked(invoke).mock.calls.filter(([name]) => name === "github_submit_review_action");
  expect(writes).toHaveLength(1);
  expect(writes[0][1]).toMatchObject({ action: { kind: "reply", threadId: thread.id, body: "Updated after rerun" } });
});

it("identifies the original revision and forwards only selected complete feedback", async () => {
  await openPanel();
  expect(screen.getByText(/0 of 1 passed/)).toHaveTextContent("Incomplete");
  fireEvent.click(screen.getByText("View original revision"));
  expect(props.openExternal).toHaveBeenCalledWith(`https://github.com/org/test/blob/${root.originalCommit.oid}/src/file%20name.ts#L3`);
  expect(screen.queryByText(/Prepare fixes/)).toBeNull();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByText(/Prepare fixes/));
  expect(props.onRequestFix).toHaveBeenCalledWith(item, [expect.objectContaining({
    id: "thread", path: "src/file name.ts", line: 7, text: "@dev · fix the parser\n\n@dev · also test",
  })], "account");
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("blocks stale feedback and distinguishes partial, hidden, outdated and deleted anchors", async () => {
  vi.mocked(invoke).mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ ...snapshot, pull: { ...snapshot.pull, headSha: "new" } });
  await expect(readReview(item, "account")).resolves.toEqual(snapshot);
  await expect(readReview(item, "account")).rejects.toThrow("stale");
  for (const changed of [{ isResolved: true }, { isOutdated: true }, { comments: { ...thread.comments, totalCount: 7 } },
    { comments: { totalCount: 1, nodes: [{ ...root, body: "<!--hidden-->" }] } }]) {
    expect(threadFeedback({ ...thread, ...changed })).toBeNull();
  }
  expect(originalUrl(item, { ...thread, diffSide: "LEFT" })).toBeNull();
  expect(threadFeedback({ ...thread, diffSide: "LEFT" })?.line).toBeUndefined();
  expect(requiredChecks(snapshot.pull)).toMatchObject({ incomplete: true, missing: ["rust"], passed: 0 });
  vi.mocked(invoke).mockClear();
  await openPanel({ ...snapshot, pull: { ...snapshot.pull, reviewThreads: { totalCount: 20,
    nodes: [{ ...thread, comments: { ...thread.comments, totalCount: 12 } }] } } });
  expect(screen.getByText(/Showing 1 of 20/)).toBeVisible();
  expect(screen.queryByText("Reply to thread")).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it.each([
  ["reply", "Reply to thread"],
  ["review", "Submit a review comment"],
  ["resolve", "Resolve thread"],
])("requires a preview with account and version for %s and refreshes after confirmation", async (kind, label) => {
  await openPanel();
  fireEvent.click(screen.getByText(label));
  const modal = within(screen.getByRole("dialog"));
  if (kind !== "resolve") {
    const field = modal.getByRole("textbox");
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: "Review body" } });
    fireEvent.click(modal.getByText("Preview"));
    expect(modal.getByText("Review body")).toBeVisible();
  }
  expect(invoke).toHaveBeenCalledTimes(1);
  vi.mocked(invoke).mockResolvedValueOnce(undefined).mockResolvedValueOnce(snapshot);
  const submit = modal.getByText("Confirm on GitHub");
  fireEvent.click(submit);
  fireEvent.click(submit);
  await screen.findByText("GitHub confirmed the action.");
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(invoke).toHaveBeenNthCalledWith(2, "github_submit_review_action", {
    input: { owner: "org", repo: "test", host: "github.com", number: 22, accountId: "account", headSha: item.headSha, baseSha:item.baseSha },
    action: { kind, version: "v1", ...(kind !== "review" && { threadId: thread.id }), ...(kind !== "resolve" && { body: "Review body" }) },
  });
  expect(props.onChanged).toHaveBeenCalledOnce();
});

it("does not resubmit after an unknown result, and Escape cancels without writing", async () => {
  await openPanel();
  const opener = screen.getByText("Reply to thread");
  opener.focus();
  fireEvent.click(opener);
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(opener).toHaveFocus();
  expect(invoke).toHaveBeenCalledTimes(1);
  vi.mocked(invoke).mockRejectedValueOnce("comment_unconfirmed::unknown");
  fireEvent.click(screen.getByText("Resolve thread"));
  fireEvent.click(screen.getByText("Confirm on GitHub"));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("uncertain"));
  expect(screen.queryByText("Confirm on GitHub")).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("keeps an unsent reply through Escape, project changes and restart until explicit discard", async () => {
  await openPanel();
  fireEvent.click(screen.getByText("Reply to thread"));
  const dialog = screen.getByRole("dialog");
  const modal = within(dialog);
  const field = modal.getByRole("textbox");
  expect(pendingCodeWork()).toBe(false);
  fireEvent.change(field, { target: { value: "Please keep this reply" } });
  expect(pendingCodeWork()).toBe(true);
  expect(assertUpdateCanRestart).toThrow();
  const switchProject = vi.fn();
  await expect(changeCodeProject(switchProject)).rejects.toThrow("codeEditPending");
  expect(switchProject).not.toHaveBeenCalled();
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(modal.getByText("Keep draft")).toHaveFocus();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(field).toHaveValue("Please keep this reply");
  expect(field).toHaveFocus();
  fireEvent.click(modal.getByText("Preview"));
  fireEvent.click(modal.getByText("Cancel"));
  fireEvent.click(modal.getByText("Discard and close"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(pendingCodeWork()).toBe(false);
  expect(assertUpdateCanRestart).not.toThrow();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it.each([false, true])("keeps only the user's local text when an account reset removes the PR (attempted: %s)", async attempted => {
  vi.mocked(invoke).mockResolvedValueOnce(snapshot);
  const view = render(<ReviewDraftBoundary><PrReviewPanel {...props} /></ReviewDraftBoundary>, { wrapper: Wrapper });
  fireEvent.click(screen.getByText("Check on GitHub"));
  fireEvent.click(await screen.findByText("Reply to thread"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "My private draft" } });
  if (attempted) {
    fireEvent.click(screen.getByText("Preview"));
    vi.mocked(invoke).mockRejectedValueOnce("comment_unconfirmed::unknown");
    fireEvent.click(screen.getByText("Confirm on GitHub"));
    await screen.findByRole("alert");
  }
  view.rerender(<ReviewDraftBoundary>{null}</ReviewDraftBoundary>);
  const modal = within(screen.getByRole("dialog"));
  expect(modal.getByRole("textbox")).toHaveValue("My private draft");
  expect(modal.getByRole("button", { name: "Resize window" }).parentElement).toHaveAttribute("data-dialog-window", "pr-review-draft");
  expect(modal.getByRole("textbox")).toHaveAttribute("readonly");
  expect(modal.queryByText(/org\/test|@dev|fix the parser|Confirm on GitHub/)).toBeNull();
  expect(Boolean(modal.queryByRole("alert"))).toBe(attempted);
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(assertUpdateCanRestart).toThrow();
  expect(pendingCodeWork()).toBe(true);
  fireEvent.click(modal.getByText("Discard and close"));
  expect(pendingCodeWork()).toBe(false);
  expect(assertUpdateCanRestart).not.toThrow();
  expect(invoke).toHaveBeenCalledTimes(attempted ? 2 : 1);
});

it("drops late results after a task switch and skips network while offline", async () => {
  let resolve!: (value: ReviewSnapshot) => void;
  const pending = new Promise<ReviewSnapshot>(done => { resolve = done; });
  vi.mocked(invoke).mockReturnValueOnce(pending);
  const view = render(<PrReviewPanel {...props} key="first" />, { wrapper: Wrapper });
  fireEvent.click(screen.getByText("Check on GitHub"));
  view.rerender(<PrReviewPanel {...props} key="next" offline />);
  await act(async () => { resolve(snapshot); await pending; });
  expect(screen.getByText(/Offline/)).toBeVisible();
  expect(screen.queryByText("Reply to thread")).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it.each([
  ["Reply to thread", { item: { ...item, headSha: "d".repeat(40) } }, false],
  ["Submit a review comment", { item: { ...item, baseSha: "d".repeat(40) } }, true],
  ["Reply to thread", { item: { ...item, state: "closed" as const } }, true],
  ["Reply to thread", { offline: true }, false],
  ["Submit a review comment", { matched: false }, true],
] as const)("preserves %s across background changes (%o) without retargeting the draft", async (label, change, preview) => {
  const view = await openPanel();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByText(label));
  const modal = within(screen.getByRole("dialog"));
  fireEvent.change(modal.getByRole("textbox"), { target: { value: "Unsent review text" } });
  if (preview) fireEvent.click(modal.getByText("Preview"));
  view.rerender(<PrReviewPanel {...props} {...change} />);
  expect(modal.getByRole("alert")).toHaveTextContent("Copy your draft");
  expect(modal.getByRole("textbox")).toHaveValue("Unsent review text");
  expect(modal.getByRole("textbox")).toHaveAttribute("readonly");
  expect(modal.getByText(item.headSha!.slice(0, 12))).toBeVisible();
  expect(screen.queryByText(/Prepare fixes/)).toBeNull();
  view.rerender(<PrReviewPanel {...props} />);
  expect(modal.queryByText("Confirm on GitHub")).toBeNull();
  expect(modal.queryByText("Preview")).toBeNull();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  fireEvent.click(modal.getByText("Discard and close"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("Check on GitHub")).toBeVisible();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it.each(["confirmed", "uncertain"])("retains an in-flight %s result across disconnection without replay", async outcome => {
  const view = await openPanel();
  let finish!: () => void;
  const pending = new Promise<void>((resolve, reject) => {
    finish = () => outcome === "confirmed" ? resolve() : reject(new Error("comment_unconfirmed::unknown"));
  });
  vi.mocked(invoke).mockReturnValueOnce(pending);
  fireEvent.click(screen.getByText("Resolve thread"));
  fireEvent.click(screen.getByText("Confirm on GitHub"));
  view.rerender(<PrReviewPanel {...props} offline />);
  expect(screen.getByRole("dialog")).toBeVisible();
  await act(async () => { finish(); await pending.catch(() => undefined); });
  if (outcome === "confirmed") {
    expect(screen.getByRole("status")).toHaveTextContent("GitHub confirmed");
  } else {
    expect(screen.getByRole("alert")).toHaveTextContent("uncertain");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  }
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(props.onChanged).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("keeps unsupported clients read-only and offers the PR fallback", async () => {
  vi.mocked(invoke).mockRejectedValueOnce(new Error("unknown command"));
  render(<PrReviewPanel {...props} />, { wrapper: Wrapper });
  fireEvent.click(screen.getByText("Check on GitHub"));
  const alert = await screen.findByRole("alert");
  fireEvent.click(within(alert).getByRole("button"));
  expect(props.openExternal).toHaveBeenCalledWith(item.url);
  expect(screen.queryByText("Resolve thread")).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(1);
});
