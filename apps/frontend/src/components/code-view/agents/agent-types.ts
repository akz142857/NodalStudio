import type { AgentErrorCode, AgentProviderKind } from "../../../platform/agent-models";

export interface AgentConnectionRecord {
  id: string;
  name: string;
  provider: AgentProviderKind;
  endpoint: string;
  /** Hostname confirmed when API key was saved/verified; triggers re-confirmation if changed. */
  confirmedHost: string | null;
  defaultModel: string;
  availableModels: string[];
  /** Always `nodalstudio.agent.connection.${id}` — NEVER the raw API key. */
  credentialRef: string;
  createdAt: string;
  updatedAt: string;
}

export type AgentRoleKey = "plan" | "develop" | "review" | "test";
export type AgentRunMode = "model_api" | "native_agent";
export type AgentNativeTool = "codex" | "claude_code" | "antigravity" | "opencode";

export interface AgentRoleRecord {
  id: string;
  repoKey: string;
  roleKey: AgentRoleKey;
  label: string;
  mode: AgentRunMode;
  connectionId: string | null;
  model: string | null;
  nativeTool: AgentNativeTool | null;
  systemPromptHint?: string;
  updatedAt: string;
}

export type AgentRunStatus = "running" | "completed" | "cancelled" | "failed";

export interface AgentContextItemSummary {
  kind: "file" | "diff" | "note";
  path?: string;
  truncated: boolean;
  charCount: number;
}

export interface AgentRunRecord {
  id: string;
  repoKey: string;
  roleId: string;
  roleLabel: string;
  mode: AgentRunMode;
  isOverride: boolean;
  connectionId: string | null;
  connectionName: string | null;
  provider: AgentProviderKind | null;
  model: string | null;
  endpointHost: string | null;
  baseCommit: string | null;
  targetCommit: string | null;
  prompt: string;
  contextSummary: AgentContextItemSummary[];
  responseText: string | null;
  status: AgentRunStatus;
  errorCode: AgentErrorCode | null;
  errorMessage: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  startedAt: string;
  completedAt: string | null;
}

export const DEFAULT_AGENT_ROLE_KEYS: readonly AgentRoleKey[] = ["plan", "develop", "review", "test"];
