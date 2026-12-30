import { webcrypto } from "node:crypto";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CodeReviewPlatform, CodeRoundSnapshot } from "../../platform/code-review";
import { selectWorkspaceGeneration } from "../../platform/workspace-storage";
import type { CodeReviewAgentHandoffPayload } from "../agents/agent-draft-attachments";
import { CodeRoundAccess } from "./CodeRoundAccess";
import { addLineComment, loadLineComments, setLineCommentStatus } from "./code-review-line-comments";
import { prepareRound, reportRoundRun } from "./code-review-rounds";
import { readRounds } from "./code-round-store";

vi.mock("./CodeReviewReader", () => ({ CodeReviewReader: ({ text, original }: { text: string; original: string }) =>
  <pre>{original} → {text}</pre> }));
vi.mock("./CodeRoundEvidence", () => ({ CodeRoundEvidence: () => null }));
vi.mock("../../platform/agent-cli-driver", () => ({
  computeWorkspaceDiffFingerprint: () => Promise.resolve({ headCommit: "abcd123", fingerprint: "tree" }),
}));

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  localStorage.clear();
  selectWorkspaceGeneration(null);
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  selectWorkspaceGeneration(null);
});

async function mount() {
  const tree = "/tmp/shop";
  const path = "orders.sql";
  const head = "abcd123".padEnd(40, "4");
  const [comment] = addLineComment(tree, path, 1, "Reject nulls", "worktree", { lineText: "select id" });
  const baseline: CodeRoundSnapshot = { head, branch: "fix", indexRevision: "idx", revision: "v1", limited: false, diverged: false,
    files: [{ path, digest: "a", dirty: true, after: { state: "text", text: "select id" } }] };
  let current = baseline;
  const api: CodeReviewPlatform = {
    file: vi.fn(), current: vi.fn(), choose: vi.fn(), directory: vi.fn(), changes: vi.fn(),
    reviewRound: vi.fn(() => Promise.resolve(current)),
  };
  const context = { projectId: "p", path: tree, branch: "fix", indexRevision: "idx", repoKey: "r", projectKey: tree, api };
  const payload = await prepareRound(context, { prompt: "fix", attachment: {
    title: "fix", excerpt: "Reject nulls", truncated: false, redactedCount: 0, id: "draft", kind: "code_review_batch",
    meta: { reviewKey: tree, worktreePath: tree, headSha: head, changesView: "local", commentIds: [comment.id], filePaths: [path], staleCount: 0 },
  } }, [{ path, comments: [comment] }], new Map([[comment.id, 1]]), () => true);
  reportRoundRun([payload.attachment], "run", "accepted");
  reportRoundRun([payload.attachment], "run", "completed");
  current = { ...baseline, revision: "v2", files: [{
    path, digest: "b", dirty: true, after: { state: "text", text: "-- test\nselect id" },
  }] };
  const client = new QueryClient();
  const send = vi.fn<(payload: CodeReviewAgentHandoffPayload) => void>();
  const show = (prKey?: string) => <QueryClientProvider client={client}>
    <CodeRoundAccess context={{ ...context, prKey }} tasks={[]} projectPath={tree} onSend={send} watchKey="v2" onCopy={vi.fn()} />
  </QueryClientProvider>;
  const view = render(show("another-pr"));
  expect(screen.queryByText("Review fixes")).toBeNull();
  view.rerender(show());
  fireEvent.click(screen.getByText("Review fixes"));
  const dialog = within(screen.getByRole("dialog"));
  expect(await dialog.findByText("Now at line 2")).toBeVisible();
  return { dialog, path, tree, comment, send, drift: () => { current = { ...current, revision: "v3" }; } };
}

it("refreshes a human decision when the same comment is reopened or the checkout changes", async () => {
  const { dialog, tree, path, comment, drift } = await mount();
  fireEvent.click(dialog.getByText("Accept fix"));
  await waitFor(() => expect(dialog.getByText("Feedback · 0 of 1 to review")).toBeVisible());
  expect(loadLineComments(tree, path)).toHaveLength(0);
  act(() => { setLineCommentStatus(tree, path, comment.id, "open"); });
  expect(await dialog.findByText("Feedback · 1 of 1 to review")).toBeVisible();
  drift();
  fireEvent.click(dialog.getByText("Accept fix"));
  expect(await dialog.findByRole("alert")).toHaveTextContent("Refresh");
  expect(loadLineComments(tree, path)).toHaveLength(1);
  expect(dialog.getByText("Accept fix")).toBeDisabled();
});

it("hands only requested changes back and makes the original round read-only for that comment", async () => {
  const { dialog, send } = await mount();
  fireEvent.click(dialog.getByText("Needs work"));
  fireEvent.click(await dialog.findByText("Send 1 back to Agent"));
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0][0].attachment.excerpt).toContain("orders.sql:2");
  expect(readRounds()).toHaveLength(2);
  fireEvent.click(screen.getByText("Review fixes"));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: readRounds()[1].id } });
  expect((await screen.findAllByText("Continued in a newer round"))[0]).toBeVisible();
  expect(screen.queryByText("Accept fix")).toBeNull();
});
