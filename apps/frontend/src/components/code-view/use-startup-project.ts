import { workspaceStorage, workspaceGeneration } from "../../platform/workspace-storage";
import { useEffect, useMemo } from "react";
import { useMutation, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { CodeProjectCatalog, CodeProjectLibrary, CodeReviewProject, CodeSavedProject, CodeSavedProjectGroup } from "../../platform/code-review";
import { deleteWorkspaceRecordInBackground, hydrateWorkspaceRecordsFromSqlite, syncWorkspaceRecordInBackground } from "../../platform/workspace-records";
import { codeReviewKeys } from "./code-review-query-keys";
import { changeCodeProject, isCodeWorkBlocked } from "./code-project-change";
import { readRecovery, scratchScope } from "./code-recovery";

const lastProjectIdKey = "nodalstudio:code-review:last-project-id";
export const projectMutationScope = { id: "code-review-active-project" };

function readLastProjectId(): string | undefined {
  try {
    const value = workspaceStorage.getItem(lastProjectIdKey)?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

function writeLastProjectId(id: string | undefined) {
  try {
    if (id) {
      if (readLastProjectId() === id) return;
      workspaceStorage.setItem(lastProjectIdKey, id);
      syncWorkspaceRecordInBackground({
        entityType: "user_preference",
        scopeKey: "global",
        recordKey: lastProjectIdKey,
        payloadJson: JSON.stringify({ value: id }),
      });
    } else {
      workspaceStorage.removeItem(lastProjectIdKey);
      deleteWorkspaceRecordInBackground("user_preference", "global", lastProjectIdKey);
    }
  } catch { /* ignore storage errors */ }
}

function firstSavedProject(
  savedProjects: readonly CodeSavedProject[],
  groups: readonly CodeSavedProjectGroup[],
): CodeSavedProject | undefined {
  const pinned = savedProjects.find((entry) => entry.pinned);
  if (pinned) return pinned;
  for (const group of groups) {
    const member = savedProjects.find((entry) => entry.groupId === group.id);
    if (member) return member;
  }
  return savedProjects.find((entry) => !entry.pinned && !entry.groupId) ?? savedProjects[0];
}

export function forgetRemovedProject(id: string) {
  if (readLastProjectId() === id) writeLastProjectId(undefined);
}

// Both workspaces can stay mounted. A deliberate removal must not trigger a
// second automatic selection, even when the other workspace mounts later.
const initialized = new WeakSet<QueryClient>();

export function useStartupProject(
  library: CodeProjectLibrary | undefined,
  current: UseQueryResult<CodeReviewProject | null>,
  catalog: UseQueryResult<CodeProjectCatalog>,
  locale: string,
  onRestored?: () => void,
) {
  const client = useQueryClient();
  const generation = workspaceGeneration();
  const entries = catalog.data?.projects;
  const savedProjects = useMemo(() => {
    if (!entries) return [];
    const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
    return [...entries].sort((a, b) => collator.compare(a.name, b.name)
      || collator.compare(a.path, b.path) || a.id.localeCompare(b.id));
  }, [entries, locale]);

  const { mutate: restore, status } = useMutation({
    networkMode: "always",
    scope: projectMutationScope,
    mutationFn: async (projects: CodeProjectLibrary) => {
      // Check again inside the same queue as manual project changes.
      if (initialized.has(client) || generation !== workspaceGeneration()) return;
      initialized.add(client);
      const first = firstSavedProject(savedProjects, catalog.data?.groups ?? []);
      if (!first) return;
      await hydrateWorkspaceRecordsFromSqlite();
      const stillEmpty = () => generation === workspaceGeneration() && client.getQueryData(codeReviewKeys.current) === null;
      if (!stillEmpty() || readRecovery(scratchScope).drafts.size) return;
      const id = readLastProjectId();
      const target = savedProjects.find(entry => entry.id === id) ?? first;
      try {
        return await changeCodeProject(() => projects.open(target.id));
      } catch (error) {
        if (!isCodeWorkBlocked(error) && target.id !== first.id && stillEmpty()) return changeCodeProject(() => projects.open(first.id));
      }
    },
    onSuccess: async opened => {
      if (!opened || generation !== workspaceGeneration() || client.getQueryData(codeReviewKeys.current) !== null) return;
      await client.cancelQueries({ queryKey: codeReviewKeys.current, exact: true });
      if (generation !== workspaceGeneration() || client.getQueryData(codeReviewKeys.current) !== null) return;
      client.setQueryData(codeReviewKeys.current, opened);
      await client.invalidateQueries({ queryKey: codeReviewKeys.projects });
    },
    retry: false,
  });

  const active = current.data;
  const ready = Boolean(library && current.isSuccess && active === null && catalog.isSuccess);
  useEffect(() => {
    if (active) {
      initialized.add(client);
      if (active.savedProjectId) writeLastProjectId(active.savedProjectId);
    } else if (ready && library && status === "idle") {
      restore(library, { onSuccess: opened => { if (opened) onRestored?.(); } });
    }
  }, [active, client, library, onRestored, ready, restore, status]);

  const awaitingStartupRestore = Boolean(library && !active && !current.isError && !catalog.isError
    && (status === "idle" || status === "pending") && (catalog.isPending || savedProjects.length > 0));
  return { savedProjects, awaitingStartupRestore };
}
