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

export type AgentRunStatus = "running" | "opened" | "completed" | "cancelled" | "failed";
export type AgentTaskStage = "plan" | "develop" | "review" | "test" | "done";

export interface AgentTaskRecord {
  id: string;
  repoKey: string;
  title: string;
  goal: string;
  acceptanceCriteria: string;
  stage: AgentTaskStage;
  revision: number;
  /** Local absolute worktree path (device-bound metadata; re-bound on other devices). */
  deviceWorktreePath: string | null;
  baseCommit: string | null;
  targetCommit: string | null;
  isWorktreeSnapshot: boolean;
  diffFingerprint: string | null;
  contextPaths: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentReviewFinding {
  path: string;
  line: number | null;
  verdict: "needsChanges" | "reviewed";
  summary: string;
  importedToComments: boolean;
}

export interface AgentTestEvidence {
  command: string;
  passed: boolean;
  summary: string;
}

export interface AgentContextItemSummary {
  kind: "file" | "diff" | "note" | "database";
  path?: string;
  truncated: boolean;
  charCount: number;
}

export interface AgentRunRecord {
  id: string;
  repoKey: string;
  taskId?: string | null;
  taskRevision?: number | null;
  roleId: string;
  roleLabel: string;
  mode: AgentRunMode;
  nativeTool?: AgentNativeTool | null;
  isOverride: boolean;
  connectionId: string | null;
  connectionName: string | null;
  provider: AgentProviderKind | null;
  model: string | null;
  endpointHost: string | null;
  baseCommit: string | null;
  targetCommit: string | null;
  isWorktreeSnapshot?: boolean;
  diffFingerprint?: string | null;
  prompt: string;
  contextSummary: AgentContextItemSummary[];
  responseText: string | null;
  reviewFinding?: AgentReviewFinding | null;
  testEvidence?: AgentTestEvidence | null;
  status: AgentRunStatus;
  errorCode: AgentErrorCode | null;
  errorMessage: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  startedAt: string;
  completedAt: string | null;
}

export const DEFAULT_AGENT_ROLE_KEYS: readonly AgentRoleKey[] = ["plan", "develop", "review", "test"];
