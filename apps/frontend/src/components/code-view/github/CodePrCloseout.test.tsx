import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "../../../platform/desktop-invoke";
import type { GitHubTaskItem } from "../../../platform/github";
import { prCloseout, type CloseoutPreview } from "../../../platform/pr-closeout";
import { listWorkspaceRecords, upsertWorkspaceRecord } from "../../../platform/workspace-records";
import { listAgentTasks } from "../agents/agent-storage";
import type { AgentTaskRecord } from "../agents/agent-types";
import { CodePrCloseout } from "./CodePrCloseout";
import { archiveCandidate, archiveMergedTask } from "./pr-closeout-archive";

vi.mock("../../../platform/desktop-invoke", () => ({ invoke: vi.fn() }));
vi.mock("../agents/agent-storage", () => ({ listAgentTasks: vi.fn() }));
vi.mock("../../../platform/workspace-records", async original => ({
  ...await original<typeof import("../../../platform/workspace-records")>(),
  listWorkspaceRecords: vi.fn(), upsertWorkspaceRecord: vi.fn(),
}));
vi.mock("../../../platform/agent-pipeline", async original => ({
  ...await original<typeof import("../../../platform/agent-pipeline")>(),
  getAgentPipeline: vi.fn().mockResolvedValue({ plans: [], runs: [] }),
}));

const item = { kind: "pr", repo: "demo", owner: "acme", host: "github.com", state: "merged", number: 1,
  headSha: "1".repeat(40), headRef: "feature", baseRef: "main", isFork: false } as GitHubTaskItem;
const target = { projectId: "project", repoKey: "key", remote: "origin", accountId: "a", item };
const props = { ...target, inPrimary: true, primaryPath: "/demo", unavailable: false, pendingEdits: false,
  busy: false, offline: false, onRefresh: vi.fn() };
const preview: CloseoutPreview = { currentBranch: "main", currentHead: "2".repeat(40), mergeSha: "3".repeat(40),
  account: "a", remoteBase: "2".repeat(40), localBase: "2".repeat(40), remoteHead: item.headSha,
  localHead: item.headSha, worktreePath: null, sync: "done", local: "ready", remote: "ready", worktree: "done" };

beforeEach(() => {
  vi.mocked(invoke).mockReset().mockResolvedValue(preview);
  vi.mocked(listAgentTasks).mockReset().mockResolvedValue([]);
  vi.mocked(listWorkspaceRecords).mockResolvedValue([]);
  vi.mocked(upsertWorkspaceRecord).mockClear();
});

it("requires a verified preview and separate confirmation for deleting the exact remote head", async () => {
  render(<CodePrCloseout {...props} />);
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Finish merged PR"));
  fireEvent.click(await screen.findByText("Delete remote"));
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  fireEvent.click(screen.getByText("Cancel"));
  expect(invoke).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("Delete remote"));
  vi.mocked(invoke).mockResolvedValueOnce(null).mockResolvedValueOnce({ ...preview, remote: "done" });
  const confirm = screen.getByText("Confirm remote deletion");
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await waitFor(() => expect(props.onRefresh).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(vi.mocked(invoke).mock.calls[1][1]).toMatchObject({ input: {
    expected: preview, action: "remote", confirmRemoteRef: "feature",
    pull: { number: 1, headSha: item.headSha, accountId: "a" },
  } });
  expect(screen.queryByText("Delete remote")).toBeNull();
  expect(screen.getByText("Delete local")).toBeVisible();
});

it("rejects unsupported PRs before IPC and defers dirty editor transitions", async () => {
  await expect(prCloseout({ ...target, item: { ...item, state: "closed" } })).rejects.toThrow();
  await expect(prCloseout({ ...target, item: { ...item, isFork: true } })).rejects.toThrow();
  render(<CodePrCloseout {...props} pendingEdits />);
  fireEvent.click(screen.getByText("Finish merged PR"));
  expect(screen.getByText(/pending edits/)).toBeVisible();
  expect(invoke).not.toHaveBeenCalled();
});

it("repairs stale records only after a separate confirmation and a fresh preview", async () => {
  const missing: CloseoutPreview = {
    ...preview, worktree: "repair", worktreePath: "/managed/demo", local: "removeFirst", remote: "removeFirst",
    binding: { repoKey: "key", externalKey: "pr", branch: "feature", headSha: null,
      worktreePath: "/managed/demo", purpose: "develop", updatedAt: "1" },
    taskCheckout: ["record", 2, "/managed/demo"],
  };
  vi.mocked(invoke).mockResolvedValueOnce(missing).mockResolvedValueOnce(null);
  render(<CodePrCloseout {...props} />);
  fireEvent.click(screen.getByText("Finish merged PR"));
  fireEvent.click(await screen.findByText("Repair records"));
  expect(screen.getByText(/Files and branches stay unchanged/)).toBeVisible();
  expect(screen.queryByText("Remove worktree")).toBeNull();
  expect(screen.queryByText("Delete local")).toBeNull();
  fireEvent.click(screen.getByText("Cancel"));
  expect(invoke).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("Repair records"));
  fireEvent.click(screen.getByText("Confirm repair"));
  expect(await screen.findByText("Delete local")).toBeVisible();
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(vi.mocked(invoke).mock.calls[1][1]).toMatchObject({ input: { action: "repair", expected: missing } });
});

it("never auto-retries a write after losing confirmation", async () => {
  vi.mocked(invoke).mockResolvedValueOnce(preview).mockRejectedValueOnce(new Error("closeout_unknown"));
  render(<CodePrCloseout {...props} />);
  fireEvent.click(screen.getByText("Finish merged PR"));
  fireEvent.click(await screen.findByText("Delete remote"));
  fireEvent.click(screen.getByText("Confirm remote deletion"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Outcome unknown");
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("Delete remote")).toBeNull();
});

it("does not request a preview offline or offer actions without GitHub access", async () => {
  const view = render(<CodePrCloseout {...props} offline />);
  fireEvent.click(screen.getByText("Finish merged PR"));
  expect(screen.getByText(/Reconnect/)).toBeVisible();
  expect(invoke).not.toHaveBeenCalled();
  view.unmount();
  vi.mocked(invoke).mockRejectedValueOnce(new Error("forbidden"));
  render(<CodePrCloseout {...props} />);
  fireEvent.click(screen.getByText("Finish merged PR"));
  expect(await screen.findByRole("alert")).toHaveTextContent(/permissions/);
  expect(screen.queryByText("Delete remote")).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("Refresh"));
  expect(await screen.findByText("Delete remote")).toBeVisible();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("discards delayed previews after Escape and reports an independently blocked cleanup", async () => {
  let resolve!: (value: CloseoutPreview) => void;
  vi.mocked(invoke).mockReturnValueOnce(new Promise<CloseoutPreview>(done => { resolve = done; }))
    .mockResolvedValueOnce({ ...preview, remote: "notMerged", local: "occupied" });
  render(<CodePrCloseout {...props} />);
  fireEvent.click(screen.getByText("Finish merged PR"));
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  fireEvent.click(screen.getByText("Finish merged PR"));
  expect(await screen.findByText(/squash or rebase/)).toBeVisible();
  await act(async () => { resolve(preview); await Promise.resolve(); });
  expect(screen.queryByText("Delete remote")).toBeNull();
  expect(screen.getByText(/shared worktrees/)).toBeVisible();
});

it("archives only a uniquely linked completed task and pins the decision to its revision", async () => {
  const task: AgentTaskRecord = {
    repoKey: "key", stage: "done", id: "t", revision: 3, title: "Test",
    goal: "", acceptanceCriteria: "", deviceWorktreePath: null, baseCommit: null, targetCommit: null,
    isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [], createdAt: "", updatedAt: "",
    externalRef: { host: item.host, owner: item.owner, repo: item.repo, repoId: "1", url: "",
      provider: "github", kind: "issue", number: 23, linkedPrNumber: 1 },
  };
  vi.mocked(listAgentTasks).mockResolvedValue([task]);
  const candidate = await archiveCandidate(target, "/demo");
  expect(candidate?.id).toBe("t");
  await archiveMergedTask(target, "/demo", candidate!, preview.mergeSha, () => true);
  const [saved] = vi.mocked(upsertWorkspaceRecord).mock.calls[0];
  expect(saved).toMatchObject({ recordKey: "t", entityType: "agent_task_archive" });
  expect(saved.payloadJson).toContain(preview.mergeSha);
  vi.mocked(listAgentTasks).mockResolvedValue([{ ...task, revision: 4 }]);
  await expect(archiveMergedTask(target, "/demo", candidate!, preview.mergeSha, () => true)).rejects.toThrow();
  vi.mocked(listAgentTasks).mockResolvedValue([task, { ...task, id: "other" }]);
  expect(await archiveCandidate(target, "/demo")).toBeUndefined();
  expect(upsertWorkspaceRecord).toHaveBeenCalledTimes(1);
});
