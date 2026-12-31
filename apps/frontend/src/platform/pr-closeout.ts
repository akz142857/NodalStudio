import { invoke } from "./desktop-invoke";
import type { GitHubManagedWorktreeRecord, GitHubTaskItem } from "./github";

export type CloseoutAction = "sync" | "worktree" | "local" | "remote" | "repair";
type Availability = "ready" | "done" | "dirty" | "occupied" | "unverified" | "changed" | "syncFirst"
  | "wrongBranch" | "notMerged" | "removeFirst";

export type CloseoutPreview = Record<"sync" | "local" | "remote", Availability> & {
  account: string;
  mergeSha: string;
  currentBranch: string;
  currentHead: string;
  localBase: string;
  remoteBase: string;
  localHead: string | null;
  remoteHead: string | null;
  worktree: Availability | "repair";
  worktreePath: string | null;
  binding?: GitHubManagedWorktreeRecord | null;
  taskCheckout?: [string, number, string] | null;
};

export interface CloseoutTarget {
  projectId: string;
  repoKey: string;
  remote: string;
  item: GitHubTaskItem;
  accountId: string | null;
}

export function prCloseout(target: CloseoutTarget, step?: {
  action: CloseoutAction;
  expected: CloseoutPreview;
  confirmRemoteRef?: string;
}) {
  const { projectId, repoKey, remote, accountId, item } = target;
  const { host, owner, repo, number, headSha, headRef, baseRef } = item;
  if (item.kind !== "pr" || item.state !== "merged" || item.isFork || !headRef || !headSha || !baseRef || headRef === baseRef) {
    return Promise.reject(new Error("closeout_unverified"));
  }
  return invoke<CloseoutPreview | null>("code_review_pr_closeout", {
    input: { projectId, repoKey, remote, pull: { host, owner, repo, number, headSha, headRef, baseRef, accountId }, ...step },
  });
}
