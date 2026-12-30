import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { CodeReviewProject } from "../../platform/code-review";
import { onWorkspaceStorageReset, workspaceGeneration } from "../../platform/workspace-storage";

const guards = new Set<symbol>();
const listeners = new Set<() => void>();
let operation: object | undefined;

function publish() {
  for (const notify of listeners) notify();
}

const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
};

export const codeProjectChanging = () => operation !== undefined;
export const useCodeProjectChanging = () => useSyncExternalStore(subscribe, codeProjectChanging);
export const pendingCodeWork = () => guards.size > 0;

// A passive update from a shared query can bypass a mutation's preflight.
// Keep the old editor (and its close/quit protection) mounted while dirty.
// The shared cache remains authoritative and may change again in the meantime.
export function useProtectedProject(current: CodeReviewProject | null | undefined) {
  const [displayed, setDisplayed] = useState(current);
  const changing = displayed !== undefined &&
    (current === undefined || current?.id !== displayed?.id || current?.key !== displayed?.key);
  // Avoid rendering the entire parent workspace on each clean/dirty transition.
  const deferred = useSyncExternalStore(subscribe, () => changing && pendingCodeWork());
  if (!deferred && displayed !== current) setDisplayed(current);
  return { data: deferred ? displayed : current, deferred };
}

export function useCodeWorkGuard(pending: boolean) {
  useLayoutEffect(() => {
    if (!pending) return;
    const guard = Symbol();
    guards.add(guard);
    publish();
    return () => {
      guards.delete(guard);
      publish();
    };
  }, [pending]);
}

export function isCodeWorkBlocked(error: unknown) {
  return error instanceof Error && error.message === "codeEditPending";
}

// A shared project is changed by the native call itself. Reject overlapping
// requests instead of replaying the second one against a new active project.
export async function changeCodeProject<T>(run: () => Promise<T> | T): Promise<T> {
  if (operation || pendingCodeWork()) throw new Error("codeEditPending");
  const generation = workspaceGeneration();
  const current = {};
  operation = current;
  publish();
  try {
    const result = await run();
    if (current !== operation || generation !== workspaceGeneration()) throw new Error("changed");
    return result;
  } finally {
    if (current === operation) {
      operation = undefined;
      publish();
    }
  }
}

onWorkspaceStorageReset(() => {
  guards.clear();
  operation = undefined;
  publish();
});
