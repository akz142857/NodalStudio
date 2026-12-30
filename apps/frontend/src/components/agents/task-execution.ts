import { createStore, useStore } from "zustand";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { worktreePathKey } from "./worktree-path-key";

type Binding = Pick<AgentTaskRecord, "repoKey" | "id" | "revision" | "deviceWorktreePath">;

export function sameTaskBinding(task: Binding, expected: Binding) {
  return task.repoKey === expected.repoKey && task.id === expected.id && task.revision === expected.revision
    && Boolean(task.deviceWorktreePath && expected.deviceWorktreePath
      && worktreePathKey(task.deviceWorktreePath) === worktreePathKey(expected.deviceWorktreePath));
}

// Only live CLI acknowledgements count as running. Keep metadata, never transcripts.
const active = createStore(() => new Map<string, Binding>());

export function setTaskExecuting(requestId: string, task: Binding | null) {
  if (!task && !active.getState().has(requestId)) return;
  const next = new Map(active.getState());
  if (task) {
    const { repoKey, id, revision, deviceWorktreePath } = task;
    next.set(requestId, { repoKey, id, revision, deviceWorktreePath });
  } else next.delete(requestId);
  active.setState(next, true);
}

export function useExecutingTasks() {
  return useStore(active);
}
