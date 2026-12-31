import { webcrypto } from "node:crypto";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CodeReviewPlatform, CodeRoundSnapshot } from "../../../platform/code-review";
import { invoke } from "../../../platform/desktop-invoke";
import { githubGetTaskDetail, type GitHubTaskDetail, type GitHubTaskItem } from "../../../platform/github";
import { selectWorkspaceGeneration } from "../../../platform/workspace-storage";
import { listAgentTasks } from "../agents/agent-storage";
import type { AgentTaskRecord } from "../agents/agent-types";
import { decideItem, reportRoundRun, restoreFixDraft, returnToAgent, validateRoundAttachments } from "../code-review-rounds";
import { readRounds } from "../code-round-store";
import { CodeRoundAccess } from "../CodeRoundAccess";
import { CheckDiagnostics } from "./CheckDiagnostics";
import { CodePrFix } from "./CodePrFix";
import { ciFeedback, ciId } from "./pr-feedback";
import { preparePrFix } from "./pr-fix-round";
import { threadFeedback, type ReviewThread } from "./pr-review";

vi.mock("../../../platform/desktop-invoke", () => ({ invoke: vi.fn() }));
vi.mock("../../../platform/github", async original => ({
  ...await original<typeof import("../../../platform/github")>(), githubGetTaskDetail: vi.fn(),
}));
vi.mock("../agents/agent-storage", () => ({ listAgentTasks: vi.fn() }));
vi.mock("../../../platform/agent-cli-driver", () => ({
  computeWorkspaceDiffFingerprint: () => Promise.resolve({ headCommit: "aaaaaaa", fingerprint: "tree" }),
}));
vi.mock("../CodeRoundEvidence", () => ({ CodeRoundEvidence: () => null }));
vi.mock("../CodeReviewReader", () => ({ CodeReviewReader: () => null }));

const head = "a".repeat(40);
const item: GitHubTaskItem = {
  kind: "pr", number: 18, host: "github.com", owner: "org", repo: "shop", repoId: "shop", title: "Orders",
  headSha: head, baseSha: "b".repeat(40), headRef: "orders", baseRef: "main", isFork: false,
  isDraft: false, state: "open", checkState: "failure", assignees: [], updatedAt: "now", requestedReviewers: [],
  url: "https://github.com/org/shop/pull/18", linkedPrNumbers: [], author: "dev", authorAssociation: "OWNER",
};
const check = { name: "Integration", status: "completed", conclusion: "failure", runId: "123", detailsUrl: null };
const detail: GitHubTaskDetail = {
  item, accountId: "acct", fromCache: false, checks: [check], comments: [], linkedPrs: [],
  fetchedAt: "now", body: "", hasHiddenHtmlComments: false,
};
const request = { item, feedback: [ciFeedback(check)], accountId: "acct" };
const snapshot: CodeRoundSnapshot = {
  branch: "orders", head, indexRevision: "i", revision: "v", files: [], diverged: false, limited: false,
};
const project = { id: "session", key: "work", repoKey: "repo", name: "shop", git: "ready", baseline: head } as const;
const read = vi.fn<NonNullable<CodeReviewPlatform["reviewRound"]>>();
const api: CodeReviewPlatform = { current: () => Promise.resolve(project), reviewRound: read,
  choose: vi.fn(), directory: vi.fn(), changes: vi.fn(), file: vi.fn() };
const context = { branch: "orders", repoKey: "repo", projectKey: "work", projectId: "session",
  indexRevision: "i", path: "/work", api };
const labels = { title: "Review", lead: "Fix", file: "file", note: "comment" };
const valid = () => true;
const target = { repoKey: "repo", worktreePath: "/work", runId: "run" };

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  selectWorkspaceGeneration(null);
  vi.mocked(githubGetTaskDetail).mockResolvedValue(detail);
  vi.mocked(listAgentTasks).mockResolvedValue([]);
  read.mockResolvedValue(snapshot);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  selectWorkspaceGeneration(null);
});

it("loads steps only on demand and excludes raw output, URL parameters and arbitrary status names", async () => {
  const risky = { ...check, name: "https://ci.test/job?token=private" };
  expect(ciId({ ...risky, runId: undefined, statusId: "14" })).toBe("status:14");
  const onFix = vi.fn();
  vi.mocked(invoke).mockResolvedValue({ steps: ["Order test", "secret=x"], partial: true,
    annotations: [{ category: "assertion", line: 3, path: "orders.ts", rawDetails: "private" }] });
  render(<CheckDiagnostics item={item} checks={[risky]} accountId="acct" offline={false} onFix={onFix} />);
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Inspect failure"));
  await screen.findByText(/Assertion failed/);
  expect(invoke).toHaveBeenCalledWith("github_diagnose_check", { input: {
    host: "github.com", owner: "org", repo: "shop", number: 18, headSha: head, runId: "123", accountId: "acct",
  } });
  fireEvent.click(screen.getByText("Prepare fix…"));
  const contents = JSON.stringify(onFix.mock.calls[0][1]);
  expect(contents).toContain("Order test");
  expect(contents).not.toMatch(/private|secret|token/);
});

it("rejects a stale preview, ambiguous worktree, replaced job or a successful rerun before dispatch", async () => {
  await expect(preparePrFix(context, request, labels, () => false)).rejects.toThrow("stale");
  vi.mocked(listAgentTasks).mockResolvedValueOnce([{ id: "other", repoKey: "repo", deviceWorktreePath: "/work",
    stage: "develop" } as AgentTaskRecord]);
  await expect(preparePrFix(context, request, labels, valid)).rejects.toThrow("scope");
  expect(readRounds()).toHaveLength(0);
  const { attachment } = await preparePrFix(context, request, labels, valid);
  expect(attachment.meta.filePaths).toEqual([]);
  await validateRoundAttachments([attachment], api, target);
  for (const update of [
    { accountId: "different" }, { fromCache: true }, { item: { ...item, headSha: "new" } },
    { checks: [{ ...check, runId: "124" }] }, { checks: [{ ...check, conclusion: "success" }] },
  ]) {
    vi.mocked(githubGetTaskDetail).mockResolvedValueOnce({ ...detail, ...update });
    await expect(validateRoundAttachments([attachment], api, target)).rejects.toThrow("stale");
  }
});

it("keeps PR review checkouts read-only and cancels a pending draft without saving it", async () => {
  let finish!: (detail: GitHubTaskDetail) => void;
  vi.mocked(githubGetTaskDetail).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const props = { request, context, watchKey: "v", onCancel: vi.fn(), onDraft: vi.fn() };
  const view = render(<CodePrFix {...props} available={false} />);
  expect(screen.queryByText("Add to Agent draft")).toBeNull();
  view.rerender(<CodePrFix {...props} available />);
  fireEvent.click(screen.getByText("Add to Agent draft"));
  fireEvent.click(screen.getByText("Cancel"));
  finish(detail);
  await waitFor(() => expect(read).toHaveBeenCalled());
  expect(props.onDraft).not.toHaveBeenCalled();
  expect(readRounds()).toHaveLength(0);
});

it("accepts and reopens a task-level failure without modifying any remote discussion", async () => {
  const payload = await preparePrFix(context, request, labels, valid);
  for (const state of ["accepted", "started", "completed"] as const) reportRoundRun([payload.attachment], "run", state);
  render(<QueryClientProvider client={new QueryClient()}><CodeRoundAccess context={context} tasks={[]}
    projectPath="/work" watchKey="v" onCopy={vi.fn()} /></QueryClientProvider>);
  fireEvent.click(screen.getByText("Review fixes"));
  await waitFor(() => expect(screen.getByText("Accept fix")).toBeEnabled());
  fireEvent.click(screen.getByText("Accept fix"));
  await waitFor(() => expect(screen.getByText("Reopen")).toBeEnabled());
  expect(screen.getByText("Feedback · 0 of 1 to review")).toBeVisible();
  fireEvent.click(screen.getByText("Reopen"));
  await waitFor(() => expect(screen.getByText("Accept fix")).toBeEnabled());
  expect(screen.getByText("Feedback · 1 of 1 to review")).toBeVisible();
  expect(invoke).not.toHaveBeenCalled();
});

it("reloads the selected thread on return, rejects resolution and never stores the comment in round metadata", async () => {
  const thread = { id: "node", path: "orders.ts", line: 4, diffSide: "RIGHT",
    comments: { totalCount: 1, nodes: [{ body: "private feedback", url: item.url + "#discussion_r123" }] } } as ReviewThread;
  const remote = { accountId: "acct", version: "1", pull: { ...item, state: "OPEN", reviewThreads: { nodes: [thread] } } };
  vi.mocked(invoke).mockResolvedValue(remote);
  const files = [{ path: "orders.ts", digest: "v", dirty: false, after: { state: "text" as const, text: "orders" } }];
  read.mockResolvedValue({ ...snapshot, files });
  const payload = await preparePrFix(context, { ...request, feedback: [threadFeedback(thread)!] }, labels, valid);
  expect(JSON.stringify(readRounds())).not.toContain("private feedback");
  for (const state of ["accepted", "started", "completed"] as const) reportRoundRun([payload.attachment], "run", state);
  await decideItem(api, "session", readRounds()[0], snapshot, 0, "returned", valid);
  const returned = await returnToAgent(context, readRounds()[0], snapshot, valid, labels);
  expect(returned.attachment.excerpt).toContain("private feedback");
  thread.isResolved = true;
  await expect(validateRoundAttachments([returned.attachment], api, target)).rejects.toThrow("stale");
});

it("restores unrelated drafts but prevents dispatching a superseded batch from the queue", async () => {
  const other = { ...check, runId: "124", name: "Build" };
  vi.mocked(githubGetTaskDetail).mockResolvedValue({ ...detail, checks: [check, other] });
  const draft = await preparePrFix(context, request, labels, valid);
  const first = readRounds()[0];
  const separate = await preparePrFix(context, { ...request, feedback: [ciFeedback(other)] }, labels, valid);
  expect((await restoreFixDraft(context, first, valid, labels.lead)).attachment).toEqual(draft.attachment);
  await validateRoundAttachments([draft.attachment, separate.attachment], api, target);
  const replacement = await preparePrFix(context, request, labels, valid);
  await expect(restoreFixDraft(context, first, valid, labels.lead)).rejects.toThrow("stale");
  await expect(validateRoundAttachments([draft.attachment], api, target)).rejects.toThrow("stale");
  await validateRoundAttachments([replacement.attachment, separate.attachment], api, target);
  render(<QueryClientProvider client={new QueryClient()}><CodeRoundAccess context={context} tasks={[]}
    projectPath="/work" watchKey="v" onCopy={vi.fn()} onSend={vi.fn()} /></QueryClientProvider>);
  fireEvent.click(screen.getByText("Review fixes"));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: first.id } });
  expect(screen.getByText("Continued in a newer round")).toBeVisible();
  expect(screen.queryByText("Restore Agent draft")).toBeNull();
  fireEvent.change(screen.getByRole("combobox"), { target: { value: separate.attachment.meta.roundId } });
  expect(screen.getByText("Restore Agent draft")).toBeVisible();
});

it("reconstructs an unsent draft by ID and rechecks an unbound checkout on the actual turn", async () => {
  const draft = await preparePrFix(context, request, labels, valid);
  const [saved] = readRounds(true);
  expect(JSON.stringify(saved)).not.toContain(check.name);
  const recovered = await restoreFixDraft(context, saved, valid, labels.lead);
  expect(recovered.attachment).toEqual(draft.attachment);
  expect(readRounds()).toHaveLength(1);
  const binding = { id: "new-task", repoKey: "repo", deviceWorktreePath: "/work",
    stage: "develop", revision: 2 } as AgentTaskRecord;
  await expect(validateRoundAttachments([draft.attachment], api, {
    ...target, taskId: binding.id, taskRevision: binding.revision,
  })).rejects.toThrow("scope");
  vi.mocked(listAgentTasks).mockResolvedValue([binding]);
  await expect(validateRoundAttachments([draft.attachment], api, target)).rejects.toThrow("scope");
  await expect(restoreFixDraft(context, saved, valid, labels.lead)).rejects.toThrow("scope");
});

it("rejects a changed task revision, mode or issue association after preview", async () => {
  const binding = { id: "orders", repoKey: "repo", deviceWorktreePath: "/work", stage: "develop", revision: 7,
    interactionMode: "develop", externalRef: { host: item.host, owner: item.owner, repo: item.repo, kind: "issue",
      number: 7, linkedPrNumber: item.number, provider: "github", repoId: "shop", url: "https://github.com/org/shop/issues/7" },
    title: "Orders", goal: "", acceptanceCriteria: "", baseCommit: null, targetCommit: head, diffFingerprint: null,
    contextPaths: [], isWorktreeSnapshot: false, createdAt: "now", updatedAt: "now" } satisfies AgentTaskRecord;
  const bound = { taskId: binding.id, taskRevision: binding.revision };
  vi.mocked(listAgentTasks).mockResolvedValue([binding]);
  const draft = await preparePrFix({ ...context, ...bound }, request, labels, valid);
  await validateRoundAttachments([draft.attachment], api, { ...target, ...bound });
  for (const patch of [{ revision: 8 }, { interactionMode: "review" as const },
    { externalRef: { ...binding.externalRef, linkedPrNumber: 17 } }]) {
    vi.mocked(listAgentTasks).mockResolvedValueOnce([{ ...binding, ...patch }]);
    await expect(validateRoundAttachments([draft.attachment], api, { ...target, ...bound })).rejects.toThrow("scope");
  }
});
