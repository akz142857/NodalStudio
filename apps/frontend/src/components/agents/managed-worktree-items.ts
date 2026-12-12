import { useQuery } from "@tanstack/react-query";
import type { useI18n } from "../../i18n";
import { listManagedWorktreeHygiene, type ManagedWorktreeHygieneEntry } from "../../platform/agent-cli-driver";
import { githubListManagedWorktrees, type GitHubManagedWorktreeRecord } from "../../platform/github";
import { listAgentRoles, listAgentTasks } from "../code-view/agents/agent-storage";
import type { AgentRoleRecord, AgentTaskRecord, GitHubExternalRef } from "../code-view/agents/agent-types";
import { githubExternalKey } from "../github/github-url";

export const managedWorktreeHygieneKey = ["managed-worktree-hygiene"] as const;
export const managedWorktreeLinksKey = ["managed-worktree-links"] as const;

export interface WorktreeInspectRequest {
  repoKey: string;
  path: string | null;
  nonce: number;
}

interface WorktreeAgent {
  id: string;
  repoKey: string;
  label: string;
  worktreePath?: string | null;
}

export interface ManagedWorktreeItem {
  entry: ManagedWorktreeHygieneEntry;
  reference: string | null;
  agents: Pick<WorktreeAgent, "id" | "label">[];
  taskTitle?: string;
}

interface WorktreeLinks {
  roles: AgentRoleRecord[];
  tasks: AgentTaskRecord[];
  records: GitHubManagedWorktreeRecord[];
}

export function useManagedWorktreeHygiene(path: string | null, enabled = true) {
  return useQuery({
    queryKey: [...managedWorktreeHygieneKey, path],
    queryFn: () => listManagedWorktreeHygiene(path ?? ""),
    enabled: Boolean(path && enabled),
    networkMode: "always",
    staleTime: 30_000,
    retry: false,
  });
}

export function useManagedWorktreeLinks(repoKey: string | null, enabled: boolean) {
  return useQuery({
    queryKey: [...managedWorktreeLinksKey, repoKey],
    queryFn: async () => {
      const [roles, tasks, records] = await Promise.all([
        listAgentRoles(repoKey!),
        listAgentTasks(repoKey!),
        githubListManagedWorktrees(repoKey!),
      ]);
      return { roles, tasks, records };
    },
    enabled: Boolean(repoKey && enabled),
    networkMode: "always",
    staleTime: 30_000,
    retry: false,
  });
}

function externalKey(ref: GitHubExternalRef) {
  return githubExternalKey(ref.host, ref.owner, ref.repo, ref.kind, ref.number);
}

export function worktreePathKey(path: string) {
  return path.replaceAll("\\", "/")
    .replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\/(?=[A-Za-z]:\/)/, "")
    .replace(/^[A-Z](?=:\/)/, drive => drive.toLowerCase())
    .replace(/^\/private\/(var|tmp)\//, "/$1/").replace(/\/+$/, "");
}

export function buildManagedWorktreeItems(
  entries: readonly ManagedWorktreeHygieneEntry[],
  repoKey: string | null,
  links?: WorktreeLinks,
  members: readonly WorktreeAgent[] = [],
): ManagedWorktreeItem[] {
  const tasks = links?.tasks.filter((task) => task.repoKey === repoKey) ?? [];
  const records = links?.records.filter((record) => record.repoKey === repoKey) ?? [];
  const roles = links?.roles.filter((role) => role.repoKey === repoKey) ?? [];
  const repoMembers = members.filter((member) => member.repoKey === repoKey);
  const persistedPaths = new Map<string, string>();
  for (const role of roles) {
    if (!role.externalRef) continue;
    const key = externalKey(role.externalRef);
    const assignedPaths = new Set(tasks.flatMap((task) => task.deviceWorktreePath && task.externalRef
      && externalKey(task.externalRef) === key ? [worktreePathKey(task.deviceWorktreePath)] : []));
    const candidatePaths = assignedPaths.size > 0 ? assignedPaths : new Set(
      records.filter((record) => record.externalKey === key).map((record) => worktreePathKey(record.worktreePath)),
    );
    if (candidatePaths.size === 1) {
      for (const path of candidatePaths) persistedPaths.set(role.id, path);
    }
  }

  const agentsById = new Map<string, WorktreeAgent>(roles.map((role) => [role.id, role]));
  for (const member of repoMembers) agentsById.set(member.id, member);

  return entries.map((entry) => {
    const path = worktreePathKey(entry.path);
    const matchingTasks = tasks.filter(task => task.deviceWorktreePath && worktreePathKey(task.deviceWorktreePath) === path);
    const task = matchingTasks.find(task => task.externalRef) ?? matchingTasks[0];
    const persistedRef = task?.externalRef;
    const recordedRef = records.find((record) => worktreePathKey(record.worktreePath) === path)
      ?.externalKey.match(/#(pr|issue):(\d+)$/);
    const nameRef = entry.name.match(/^pr-(\d+)-review$/);
    const reference = persistedRef
      ? `${persistedRef.kind === "pr" ? "PR " : ""}#${persistedRef.number}`
      : recordedRef
        ? `${recordedRef[1] === "pr" ? "PR " : ""}#${recordedRef[2]}`
        : nameRef ? `PR #${nameRef[1]}` : null;
    const agents = Array.from(agentsById.values()).filter((agent) => {
      const boundPath = agent.worktreePath ? worktreePathKey(agent.worktreePath) : persistedPaths.get(agent.id);
      return boundPath === path;
    }).map(({ id, label }) => ({ id, label }));
    return { entry, reference, agents, taskTitle: task?.title };
  }).sort((a, b) => Number(b.entry.needsAttention) - Number(a.entry.needsAttention));
}

export function worktreeReasons(entry: ManagedWorktreeHygieneEntry, t: ReturnType<typeof useI18n>["t"]) {
  return [
    !entry.exists && t("agentsWorkspace.worktreeMissing"),
    entry.blockReasons.includes("unverified_head") && t("agentsWorkspace.worktreeUnknownHead"),
    entry.dirtyFiles > 0 && t("agentsWorkspace.worktreeModified", { count: entry.dirtyFiles }),
    entry.untrackedFiles > 0 && t("agentsWorkspace.worktreeUntracked", { count: entry.untrackedFiles }),
    entry.unpushedCommits > 0 && t(entry.branch
      ? "agentsWorkspace.worktreeUnpushed" : "agentsWorkspace.worktreeDetachedCommits", { count: entry.unpushedCommits }),
    entry.blockReasons.includes("active_workspace") && t("agentsWorkspace.worktreeHygieneActiveWorkspace"),
    entry.activeCliSessions > 0 && t("agentsWorkspace.worktreeAgentInUse", { count: entry.activeCliSessions }),
    entry.activeTerminalSessions > 0 && t("agentsWorkspace.worktreeTerminalInUse", { count: entry.activeTerminalSessions }),
  ].filter(Boolean).join(" · ");
}
