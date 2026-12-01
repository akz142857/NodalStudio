import {
  deleteWorkspaceRecord,
  isDesktopRecordStoreAvailable,
  listWorkspaceRecords,
  upsertWorkspaceRecord,
} from "../../../platform/workspace-records";
import type {
  AgentConnectionRecord,
  AgentRoleKey,
  AgentRoleRecord,
  AgentRunRecord,
  AgentTaskRecord,
} from "./agent-types";

export const AGENT_RECORDS_CHANGED_EVENT = "nodalstudio:agent-records-changed";

// In-memory store used only when desktop SQLite is unavailable (e.g. Vitest / browser preview).
// Never writes to localStorage so all desktop persistence stays in SQLite `workspace_records`.
const memoryConnections = new Map<string, AgentConnectionRecord>();
const memoryRoles = new Map<string, Map<string, AgentRoleRecord>>();
const memoryTasks = new Map<string, Map<string, AgentTaskRecord>>();
const memoryRuns = new Map<string, Map<string, AgentRunRecord>>();

export function resetInMemoryAgentStoreForTests(): void {
  memoryConnections.clear();
  memoryRoles.clear();
  memoryTasks.clear();
  memoryRuns.clear();
}

function notifyAgentRecordsChanged(): void {
  try {
    window.dispatchEvent(new Event(AGENT_RECORDS_CHANGED_EVENT));
  } catch {
    // Ignore non-browser environments.
  }
}

export function generateAgentRecordId(prefix: string): string {
  const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
    : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${random}`;
}

export async function listAgentConnections(): Promise<AgentConnectionRecord[]> {
  if (!isDesktopRecordStoreAvailable()) {
    return [...memoryConnections.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  const records = await listWorkspaceRecords("agent_connection", "global");
  const parsed: AgentConnectionRecord[] = [];
  for (const record of records) {
    try {
      const item = JSON.parse(record.payloadJson) as AgentConnectionRecord;
      if (item && typeof item.id === "string") parsed.push(item);
    } catch {
      // Ignore malformed rows.
    }
  }
  return parsed.sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveAgentConnection(connection: AgentConnectionRecord): Promise<void> {
  const sanitized: AgentConnectionRecord = {
    id: connection.id,
    name: connection.name.trim(),
    provider: connection.provider,
    endpoint: connection.endpoint.trim(),
    confirmedHost: connection.confirmedHost,
    defaultModel: connection.defaultModel.trim(),
    availableModels: [...new Set(connection.availableModels.map((m) => m.trim()).filter(Boolean))],
    credentialRef: `nodalstudio.agent.connection.${connection.id}`,
    createdAt: connection.createdAt,
    updatedAt: new Date().toISOString(),
  };
  if (!isDesktopRecordStoreAvailable()) {
    memoryConnections.set(sanitized.id, sanitized);
    notifyAgentRecordsChanged();
    return;
  }
  await upsertWorkspaceRecord({
    entityType: "agent_connection",
    scopeKey: "global",
    recordKey: sanitized.id,
    payloadJson: JSON.stringify(sanitized),
  });
  notifyAgentRecordsChanged();
}

export async function deleteAgentConnection(connectionId: string): Promise<void> {
  if (!isDesktopRecordStoreAvailable()) {
    memoryConnections.delete(connectionId);
    notifyAgentRecordsChanged();
    return;
  }
  await deleteWorkspaceRecord("agent_connection", "global", connectionId);
  notifyAgentRecordsChanged();
}

export function createDefaultRole(repoKey: string, roleKey: AgentRoleKey, label: string): AgentRoleRecord {
  return {
    id: roleKey,
    repoKey,
    roleKey,
    label,
    mode: "model_api",
    connectionId: null,
    model: null,
    nativeTool: null,
    updatedAt: new Date().toISOString(),
  };
}

export async function listAgentRoles(repoKey: string): Promise<AgentRoleRecord[]> {
  if (!repoKey) return [];
  if (!isDesktopRecordStoreAvailable()) {
    const map = memoryRoles.get(repoKey);
    return map ? [...map.values()] : [];
  }
  const records = await listWorkspaceRecords("agent_role", repoKey);
  const parsed: AgentRoleRecord[] = [];
  for (const record of records) {
    try {
      const item = JSON.parse(record.payloadJson) as AgentRoleRecord;
      if (item && typeof item.id === "string") parsed.push(item);
    } catch {
      // Ignore malformed rows.
    }
  }
  return parsed;
}

export async function saveAgentRole(role: AgentRoleRecord): Promise<void> {
  const next: AgentRoleRecord = {
    ...role,
    updatedAt: new Date().toISOString(),
  };
  if (!isDesktopRecordStoreAvailable()) {
    let map = memoryRoles.get(next.repoKey);
    if (!map) {
      map = new Map();
      memoryRoles.set(next.repoKey, map);
    }
    map.set(next.id, next);
    notifyAgentRecordsChanged();
    return;
  }
  await upsertWorkspaceRecord({
    entityType: "agent_role",
    scopeKey: next.repoKey,
    recordKey: next.id,
    payloadJson: JSON.stringify(next),
  });
  notifyAgentRecordsChanged();
}

export async function listAgentTasks(repoKey: string): Promise<AgentTaskRecord[]> {
  if (!repoKey) return [];
  if (!isDesktopRecordStoreAvailable()) {
    const map = memoryTasks.get(repoKey);
    return map
      ? [...map.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      : [];
  }
  const records = await listWorkspaceRecords("agent_task", repoKey);
  const parsed: AgentTaskRecord[] = [];
  for (const record of records) {
    try {
      const item = JSON.parse(record.payloadJson) as AgentTaskRecord;
      if (item && typeof item.id === "string") parsed.push(item);
    } catch {
      // Ignore malformed rows.
    }
  }
  return parsed.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function saveAgentTask(task: AgentTaskRecord): Promise<void> {
  const next: AgentTaskRecord = {
    ...task,
    title: task.title.trim(),
    updatedAt: new Date().toISOString(),
  };
  if (!isDesktopRecordStoreAvailable()) {
    let map = memoryTasks.get(next.repoKey);
    if (!map) {
      map = new Map();
      memoryTasks.set(next.repoKey, map);
    }
    map.set(next.id, next);
    notifyAgentRecordsChanged();
    return;
  }
  await upsertWorkspaceRecord({
    entityType: "agent_task",
    scopeKey: next.repoKey,
    recordKey: next.id,
    status: next.stage === "done" ? "resolved" : "open",
    payloadJson: JSON.stringify(next),
  });
  notifyAgentRecordsChanged();
}

export async function deleteAgentTask(repoKey: string, taskId: string): Promise<void> {
  if (!isDesktopRecordStoreAvailable()) {
    memoryTasks.get(repoKey)?.delete(taskId);
    notifyAgentRecordsChanged();
    return;
  }
  await deleteWorkspaceRecord("agent_task", repoKey, taskId);
  notifyAgentRecordsChanged();
}

export async function listAgentRuns(repoKey: string): Promise<AgentRunRecord[]> {
  if (!repoKey) return [];
  if (!isDesktopRecordStoreAvailable()) {
    const map = memoryRuns.get(repoKey);
    return map
      ? [...map.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      : [];
  }
  const records = await listWorkspaceRecords("agent_run", repoKey);
  const parsed: AgentRunRecord[] = [];
  for (const record of records) {
    try {
      const item = JSON.parse(record.payloadJson) as AgentRunRecord;
      if (item && typeof item.id === "string") parsed.push(item);
    } catch {
      // Ignore malformed rows.
    }
  }
  return parsed.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export async function saveAgentRun(run: AgentRunRecord): Promise<void> {
  if (!isDesktopRecordStoreAvailable()) {
    let map = memoryRuns.get(run.repoKey);
    if (!map) {
      map = new Map();
      memoryRuns.set(run.repoKey, map);
    }
    map.set(run.id, run);
    notifyAgentRecordsChanged();
    return;
  }
  await upsertWorkspaceRecord({
    entityType: "agent_run",
    scopeKey: run.repoKey,
    recordKey: run.id,
    status: run.status === "completed" ? "resolved" : "open",
    payloadJson: JSON.stringify(run),
  });
  notifyAgentRecordsChanged();
}
