import {
  deleteWorkspaceRecord,
  isDesktopRecordStoreAvailable,
  listWorkspaceRecords,
  upsertWorkspaceRecord,
} from "../../../platform/workspace-records";
import {
  LEAD_AGENT_ID,
  type AgentConnectionRecord,
  type AgentRoleKey,
  type AgentRoleRecord,
  type AgentRunRecord,
  type AgentTaskRecord,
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

export function createLeadAgent(
  repoKey: string,
  label: string,
  mandate = "",
  nativeTool: AgentRoleRecord["nativeTool"] = "claude_code",
): AgentRoleRecord {
  const now = new Date().toISOString();
  return {
    id: LEAD_AGENT_ID,
    repoKey,
    roleKey: LEAD_AGENT_ID,
    label,
    isLead: true,
    mandate,
    mode: "native_agent",
    connectionId: null,
    model: null,
    nativeTool,
    avatarShape: "circle",
    avatarColor: "violet",
    avatarExpression: "calm",
    presetKey: "lead",
    pinned: true,
    createdBy: "system",
    createdAt: now,
    updatedAt: now,
  };
}

export function createSpecialistAgent(params: {
  repoKey: string;
  label: string;
  mandate?: string;
  mode?: AgentRoleRecord["mode"];
  connectionId?: string | null;
  model?: string | null;
  nativeTool?: AgentRoleRecord["nativeTool"];
  avatarShape?: AgentRoleRecord["avatarShape"];
  avatarColor?: AgentRoleRecord["avatarColor"];
  avatarExpression?: AgentRoleRecord["avatarExpression"];
  presetKey?: AgentRoleRecord["presetKey"];
  pinned?: boolean;
  createdBy?: AgentRoleRecord["createdBy"];
}): AgentRoleRecord {
  const id = generateAgentRecordId("agent");
  const now = new Date().toISOString();
  const mode = params.mode ?? "native_agent";
  return {
    id,
    repoKey: params.repoKey,
    roleKey: id,
    label: params.label.trim(),
    isLead: false,
    mandate: (params.mandate ?? "").trim(),
    mode,
    connectionId: mode === "model_api" ? (params.connectionId ?? null) : null,
    model: mode === "model_api" ? (params.model ?? null) : null,
    nativeTool: mode === "native_agent" ? (params.nativeTool ?? "claude_code") : null,
    ...(params.avatarShape ? { avatarShape: params.avatarShape } : {}),
    ...(params.avatarColor ? { avatarColor: params.avatarColor } : {}),
    ...(params.avatarExpression ? { avatarExpression: params.avatarExpression } : {}),
    ...(params.presetKey ? { presetKey: params.presetKey } : {}),
    ...(params.pinned !== undefined ? { pinned: params.pinned } : {}),
    createdBy: params.createdBy ?? "user",
    createdAt: now,
    updatedAt: now,
  };
}

function sortAgentRoles(roles: AgentRoleRecord[]): AgentRoleRecord[] {
  return [...roles].sort((a, b) => {
    const aLead = a.id === LEAD_AGENT_ID || a.isLead === true;
    const bLead = b.id === LEAD_AGENT_ID || b.isLead === true;
    if (aLead !== bLead) return aLead ? -1 : 1;
    const aPinned = a.pinned === true;
    const bPinned = b.pinned === true;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    const aTime = a.createdAt ?? a.updatedAt;
    const bTime = b.createdAt ?? b.updatedAt;
    return aTime.localeCompare(bTime);
  });
}

export async function listAgentRoles(repoKey: string): Promise<AgentRoleRecord[]> {
  if (!repoKey) return [];
  if (!isDesktopRecordStoreAvailable()) {
    const map = memoryRoles.get(repoKey);
    return map ? sortAgentRoles([...map.values()]) : [];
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
  return sortAgentRoles(parsed);
}

export async function saveAgentRole(role: AgentRoleRecord): Promise<void> {
  const now = new Date().toISOString();
  const isLead = role.id === LEAD_AGENT_ID || role.isLead === true;
  const next: AgentRoleRecord = {
    id: isLead ? LEAD_AGENT_ID : role.id,
    repoKey: role.repoKey,
    roleKey: isLead ? LEAD_AGENT_ID : (role.roleKey || role.id),
    label: role.label.trim() || (isLead ? "Lead Agent" : role.id),
    isLead,
    mandate: (role.mandate ?? "").trim(),
    mode: role.mode,
    connectionId: role.connectionId ?? null,
    model: role.model?.trim() || null,
    nativeTool: role.nativeTool ?? null,
    ...(role.avatarShape ? { avatarShape: role.avatarShape } : {}),
    ...(role.avatarColor ? { avatarColor: role.avatarColor } : {}),
    ...(role.avatarExpression ? { avatarExpression: role.avatarExpression } : {}),
    ...(role.presetKey ? { presetKey: role.presetKey } : {}),
    ...(role.pinned !== undefined ? { pinned: role.pinned } : isLead ? { pinned: true } : {}),
    createdBy: role.createdBy ?? (isLead ? "system" : "user"),
    createdAt: role.createdAt ?? now,
    updatedAt: now,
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

export async function deleteAgentRole(repoKey: string, roleId: AgentRoleKey): Promise<boolean> {
  if (!repoKey || !roleId || roleId === LEAD_AGENT_ID) {
    return false;
  }
  if (!isDesktopRecordStoreAvailable()) {
    const map = memoryRoles.get(repoKey);
    const deleted = map ? map.delete(roleId) : false;
    if (deleted) notifyAgentRecordsChanged();
    return deleted;
  }
  await deleteWorkspaceRecord("agent_role", repoKey, roleId);
  notifyAgentRecordsChanged();
  return true;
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
