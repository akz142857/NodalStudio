import type { CodeReviewWorktree } from "../../platform/code-review";
import type { GitHubManagedWorktreeRecord } from "../../platform/github";
import { worktreePathKey } from "../agents/worktree-path-key";
import { githubExternalKey } from "../github/github-url";
import type { AgentTaskRecord, GitHubExternalRef } from "./agents/agent-types";

export function taskRefKey(ref: Pick<GitHubExternalRef, "host" | "owner" | "repo" | "kind" | "number">) {
  return githubExternalKey(ref.host, ref.owner, ref.repo, ref.kind, ref.number).toLowerCase();
}

export function scopedTask(tasks: readonly AgentTaskRecord[], explicitId?: string | null) {
  return tasks.length === 1 ? tasks[0] : tasks.find(task => task.id === explicitId);
}

export function taskWorktree(
  task: AgentTaskRecord,
  worktrees: readonly CodeReviewWorktree[],
  managed: readonly GitHubManagedWorktreeRecord[],
) {
  if (!task.deviceWorktreePath) return null;
  const path = worktreePathKey(task.deviceWorktreePath);
  const matches = worktrees.filter(tree => worktreePathKey(tree.path) === path);
  if (matches.length !== 1) return null;
  const tree = matches[0];
  const bindings = managed.filter(entry => entry.repoKey === task.repoKey && worktreePathKey(entry.worktreePath) === path);
  if (bindings.length > 1) return null;
  const binding = bindings[0];
  if (binding && ((binding.branch && binding.branch !== tree.branch)
    || (task.externalRef && taskRefKey(task.externalRef) !== binding.externalKey.toLowerCase())
    || (binding.purpose === "review" && binding.headSha && binding.headSha !== tree.head))) return null;
  return tree;
}

export function taskForExternalRef(
  ref: Parameters<typeof taskRefKey>[0],
  stableRepoKey: string,
  pool: readonly AgentTaskRecord[],
  managedWorktrees: readonly GitHubManagedWorktreeRecord[],
  explicitTaskId?: string | null,
) {
  const key = taskRefKey(ref);
  const matches = pool.filter(task => task.repoKey === stableRepoKey && task.externalRef && taskRefKey(task.externalRef) === key);
  const open = matches.filter(task => task.stage !== "done");
  const task = scopedTask(open.length ? open : matches, explicitTaskId) ?? null;
  const trees = managedWorktrees.filter(tree => tree.repoKey === stableRepoKey && tree.externalKey.toLowerCase() === key
    && (!task || worktreePathKey(tree.worktreePath) === worktreePathKey(task.deviceWorktreePath ?? "")));
  const ambiguous = (!task && matches.length > 1) || trees.length > 1;
  return { task, managed: !ambiguous && trees.length === 1 ? trees[0] : null, ambiguous };
}
