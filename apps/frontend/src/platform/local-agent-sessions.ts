import type { AgentNativeTool, AgentRunRecord } from "../components/code-view/agents/agent-types";
import { invoke } from "./desktop-invoke";
import { workspaceGeneration, workspaceStorage } from "./workspace-storage";
import { isDesktopRecordStoreAvailable } from "./workspace-records";

export const PROVIDER_SESSIONS_STORAGE_KEY = "nodalstudio.agents.providerSessions.v1";
export type LocalSessionEngine = AgentNativeTool | "model_api";
export type LocalSessionState = "active" | "archived" | "deleted";

export interface LocalAgentSession {
  localSessionId: string;
  repositoryId: string;
  engine: LocalSessionEngine;
  profile: string;
  providerSessionId: string | null;
  source: "nodal" | "codex" | "native" | "legacy" | "history";
  title: string;
  cwd: string | null;
  worktreePath: string | null;
  worktreeId?: string | null;
  branch: string | null;
  roleId: string | null;
  taskId: string | null;
  compareRunId: string | null;
  pipelineReadOnly?: boolean;
  updatedAt: number;
}

export interface LocalAgentSessionInput {
  providerCreatedAt?: number | null;
  repoKey?: string;
  localSessionId?: string | null;
  engine: LocalSessionEngine;
  profile?: string | null;
  providerSessionId?: string | null;
  source: "codex" | "nodal";
  title: string;
  cwd: string;
  worktreePath: string;
  roleId?: string | null;
  taskId?: string | null;
  compareRunId?: string | null;
  runId?: string | null;
  updatedAt: number;
}

let startupRaw: string | undefined;
let staging: Promise<void> | undefined;

export function discardLegacyAgentSnapshot(): void {
  startupRaw = "{}";
  staging = undefined;
  workspaceStorage.removeItem(PROVIDER_SESSIONS_STORAGE_KEY);
}

/** Read localStorage synchronously at startup. Retry failed SQLite writes with the original bytes. */
export function snapshotLegacyAgentSessions(): Promise<void> {
  if (!isDesktopRecordStoreAvailable() || workspaceGeneration() === undefined) return Promise.resolve();
  try {
    startupRaw ??= workspaceStorage.getItem(PROVIDER_SESSIONS_STORAGE_KEY) ?? "{}";
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error("Could not read the saved conversation mapping."));
  }
  staging ??= invoke<void>("snapshot_legacy_agent_sessions", { rawJson: startupRaw }).catch(error => {
    staging = undefined;
    throw error;
  });
  return staging;
}

export async function claimLegacyAgentSessions(projectRoot: string, repoKey: string, roleIds: string[], worktreePaths: string[]): Promise<void> {
  await snapshotLegacyAgentSessions();
  return invoke("claim_legacy_agent_sessions", { projectRoot, repoKey, roleIds, worktreePaths });
}

export async function migrateLocalAgentRuns(projectRoot: string, repoKey: string, runs: AgentRunRecord[]): Promise<void> {
  const workspaceResetGeneration = workspaceGeneration();
  if (workspaceResetGeneration === undefined) throw new Error("Workspace reset status unavailable.");
  for (let i = 0; i < runs.length; i += 100) {
    if (workspaceResetGeneration !== workspaceGeneration()) return;
    const historical = runs.slice(i, i + 100).map(run => {
      const binding = run as AgentRunRecord & { providerSessionId?: string; profile?: string };
      return {
        id: run.id, engine: run.nativeTool ?? "model_api", roleId: run.roleId, taskId: run.taskId,
        title: run.prompt.trim().split("\n", 1)[0]?.slice(0, 320) || run.roleLabel,
        worktreePath: run.worktreePath, updatedAt: Date.parse(run.completedAt ?? run.startedAt) || 0,
        profile: binding.profile, providerSessionId: binding.providerSessionId,
      };
    });
    await invoke("migrate_local_agent_runs", { projectRoot, repoKey, runs: historical, workspaceResetGeneration });
  }
}

export function listLocalAgentSessions(projectRoot: string, worktreePath: string | null = null, offset = 0, roleId?: string): Promise<LocalAgentSession[]> {
  return invoke("list_local_agent_sessions", { projectRoot, worktreePath, offset, ...(roleId && { filter: { roleId } }) });
}

export function listArchivedAgentSessions(projectRoot: string, worktreePath: string | null, offset: number): Promise<LocalAgentSession[]> {
  return invoke("list_local_agent_sessions", { projectRoot, worktreePath, offset, filter: { archived: true } });
}

export function setLocalAgentSessionState(projectRoot: string, localSessionId: string, sessionState: LocalSessionState): Promise<void> {
  return invoke("set_local_agent_session_state", { projectRoot, localSessionId, sessionState });
}

export function listCompareCandidateSessions(projectRoot: string, compareRunId: string, roleId: string): Promise<LocalAgentSession[]> {
  return invoke("list_local_agent_sessions", { projectRoot, filter: { compareRunId, roleId }, offset: 0 });
}

export function readLocalSessionCursor(projectRoot: string, localSessionId: string | null, profile?: string): Promise<string | null> {
  return invoke("read_local_session_cursor", { projectRoot, localSessionId, profile });
}

export function saveLocalSessionCursor(projectRoot: string, localSessionId: string | null, cursor: string | null, profile?: string): Promise<void> {
  const workspaceResetGeneration = workspaceGeneration();
  if (workspaceResetGeneration === undefined) return Promise.reject(new Error("Workspace reset status unavailable."));
  return invoke("save_local_session_cursor", { projectRoot, localSessionId, cursor, profile, workspaceResetGeneration });
}

export function listLocalSessionRunLinks(projectRoot: string): Promise<Record<string, string>> {
  return invoke("list_local_session_run_links", { projectRoot });
}

export async function listLocalSessionRuns(projectRoot: string, localSessionId: string, offset = 0): Promise<AgentRunRecord[]> {
  const rows = await invoke<string[]>("list_local_session_runs", { projectRoot, localSessionId, offset });
  return rows.flatMap(raw => {
    try {
      const run = JSON.parse(raw) as AgentRunRecord;
      return typeof run?.id === "string" ? [run] : [];
    } catch { return []; }
  });
}

export function getLegacySessionEngines(): Promise<AgentNativeTool[]> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve([]);
  return invoke("get_legacy_session_engines");
}

export function validateLocalSessionExecution(projectRoot: string, localSessionId: string): Promise<LocalAgentSession> {
  return invoke("validate_local_session_execution", { projectRoot, localSessionId });
}

export function findTaskLocalSession(projectRoot: string, taskId: string, roleId: string, worktreePath: string, forDelegation?: boolean): Promise<LocalAgentSession | null> {
  return invoke("find_task_local_session", { projectRoot, taskId, roleId, worktreePath, forDelegation });
}

export function saveLocalAgentSessions(projectRoot: string, inputs: LocalAgentSessionInput[]): Promise<LocalAgentSession[]> {
  const workspaceResetGeneration = workspaceGeneration();
  if (workspaceResetGeneration === undefined) return Promise.reject(new Error("Workspace reset status unavailable."));
  return invoke("save_local_agent_sessions", { projectRoot, inputs, workspaceResetGeneration });
}

export async function saveLocalAgentSession(projectRoot: string, input: LocalAgentSessionInput): Promise<LocalAgentSession> {
  const [session] = await saveLocalAgentSessions(projectRoot, [input]);
  if (!session) throw new Error("Conversation binding was not saved.");
  return session;
}
