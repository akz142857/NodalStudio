import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../../i18n";
import { invoke } from "../../../platform/desktop-invoke";
import type { GitHubTaskItem } from "../../../platform/github";
import { assertUpdateCanRestart } from "../../../platform/update-guard";
import { changeCodeProject, pendingCodeWork } from "../code-project-change";
import { PrReviewPanel, ReviewDraftBoundary } from "./PrReviewPanel";
import { originalUrl, requiredChecks, threadFeedback, readReview, type ReviewSnapshot, type ReviewThread } from "./pr-review";

vi.mock("../../../platform/desktop-invoke", () => ({ invoke: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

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
  item, accountId: "account", matched: true, offline: false, onChanged: vi.fn(), onRequestFix: vi.fn(), openExternal: vi.fn(),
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
