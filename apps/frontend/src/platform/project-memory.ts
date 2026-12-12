import { invoke } from "./desktop-invoke";

export const PROJECT_MEMORY_KINDS = ["decision", "constraint", "convention", "pointer"] as const;
export type ProjectMemoryKind = typeof PROJECT_MEMORY_KINDS[number];

export interface ProjectMemoryEntry {
  id: string;
  kind: ProjectMemoryKind;
  text: string;
  scopePath: string;
  tags: string;
  sourceSessionId: string;
  sourceAvailable: boolean;
  status: "active" | "superseded" | "revoked";
  supersedesId: string | null;
  confirmedAt: number;
}

export function listProjectMemory(projectRoot: string) {
  return invoke<ProjectMemoryEntry[]>("list_agent_project_memory", { projectRoot });
}

export function saveProjectMemory(input: {
  projectRoot: string; sourceSessionId: string; kind: ProjectMemoryKind;
  text: string; scopePath: string; tags: string; supersedesId?: string;
}) {
  return invoke<ProjectMemoryEntry>("save_agent_project_memory", { input });
}

export function revokeProjectMemory(projectRoot: string, memoryId: string) {
  return invoke<void>("revoke_agent_project_memory", { projectRoot, memoryId });
}

// Same lexical component rules as commands/project_memory.rs.
function safeRelativePath(path: string) {
  return path.split("/").every(part => part && part !== "." && part !== ".."
    && !part.includes("\\") && !part.includes(":") && !part.includes("\0"));
}

export function memoryApplies(entry: ProjectMemoryEntry, paths: readonly string[]): boolean {
  if (entry.status !== "active" || !entry.sourceAvailable) return false;
  const scope = entry.scopePath;
  return !scope || (safeRelativePath(scope) && paths.some(path =>
    safeRelativePath(path) && (path === scope || path.startsWith(scope + "/"))));
}
