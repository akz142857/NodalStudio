import type { GitHubExternalRef } from "../code-view/agents/agent-types";
import { worktreePathKey } from "./worktree-path-key";
import type { AgentDraftAttachment } from "./agent-draft-attachments";

export interface AgentPromptRequest {
  /** Before Agents mounts, keep the quick composer as the recovery destination. */
  quickDispatch?: { roleId: string; onRejected: () => void };
  originRepoKey?: string;
  originDatabase?: string;
  id: number;
  docsId?: string;
  source: "docs" | "code-comments" | "query-sql" | "query-error" | "terminal-output" | "model" | "database" | "github-task";
  prompt: string;
  notice?: string;
  tableContext?: { sourceId: string; snapshotId: string; ids: readonly string[] };
  taskId?: string | null;
  taskRevision?: number;
  interactionMode?: "develop" | "review";
  externalRef?: GitHubExternalRef | null;
  sessionLabel?: string;
  worktreePath?: string | null;
  sourceCwd?: string | null;
  deliveryMode?: "attach" | "replace_draft" | "auto_start";
  switchToWorkspace?: boolean;
  attachments?: readonly AgentDraftAttachment[];
  autoStart?: boolean;
  background?: boolean;
}

export type DraftOrigin = Pick<AgentPromptRequest, "id" | "source" | "originDatabase">;

export function matchesCommit(head: string | null, expected: string) {
  if (!head) return false;
  const actual = head.toLowerCase();
  const fixed = expected.toLowerCase();
  return actual === fixed || (/^[a-f0-9]{7,40}$/.test(actual) && /^[a-f0-9]{7,40}$/.test(fixed)
    && (actual.startsWith(fixed) || fixed.startsWith(actual)));
}

export function matchWorktree(cwd: string | null | undefined, worktrees: readonly { path: string }[]) {
  if (!cwd) return null;
  const directory = worktreePathKey(cwd);
  let longest = 0;
  let result: string | null = null;
  for (const { path } of worktrees) {
    const root = worktreePathKey(path);
    if (root.length > longest && (directory === root || directory.startsWith(`${root}/`))) {
      result = path;
      longest = root.length;
    }
  }
  return result;
}

// A continued native session can run in a subdirectory. Its cwd must still
// belong to the checkout whose revision we are about to verify.
export function matchesReviewWorktree(cwd: string, path: string, worktrees: readonly { path: string }[]) {
  if (worktreePathKey(cwd).split("/").includes("..")) return false;
  return matchWorktree(cwd, [{ path }, ...worktrees]) === path;
}

export type Receipt = {
  id: number;
  state: "queued" | "draft" | "attached" | "accepted" | "started" | "completed" | "failed" | "stopped" | "uncertain" | "rejected";
  detail: string;
};

// Reserve synchronously, including multiple events before React commits.
// Only the consumer of the current head can advance the inbox.
export function createHandoffInbox() {
  const pending: AgentPromptRequest[] = [];
  let sequence = 0;
  let latest = 0;
  const beginDispatch = () => (latest = ++sequence);
  return {
    beginDispatch,
    enqueue(request: Omit<AgentPromptRequest, "id">) {
      const id = beginDispatch();
      const accepted = pending.length < 16;
      if (accepted) pending.push({ ...request, id });
      return { id, accepted, head: pending[0] };
    },
    consume(id: number) {
      if (pending[0]?.id === id) pending.shift();
      return pending[0];
    },
    isLatest(id: number) { return latest === id; },
    reset() { pending.length = 0; latest = 0; },
  };
}

export function mergeAttachments(existing: readonly AgentDraftAttachment[], incoming: readonly AgentDraftAttachment[]) {
  const byId = new Map(existing.map((item) => [item.id, item]));
  for (const item of incoming) byId.set(item.id, item);
  return byId.size <= 8 ? [...byId.values()] : undefined;
}

// A failed turn may race new edits. Preserve both sets until explicitly pruned.
export function recoverAttachments(submitted: readonly AgentDraftAttachment[], current: readonly AgentDraftAttachment[]) {
  return [...new Map([...submitted, ...current].map(item => [item.id, item])).values()];
}
