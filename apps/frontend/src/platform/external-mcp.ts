import { invoke } from "./desktop-invoke";
import { DEFAULT_EXTERNAL_MCP_PORT } from "./settings-defaults";
import type { AiContextScope, ExternalMcpSettings } from "./settings-types";

export type ExternalMcpClientKind = "claude_code" | "codex" | "antigravity" | "opencode";
export type ExternalMcpAuditStatus =
  | "ok"
  | "policy_blocked"
  | "offline_blocked"
  | "budget_exceeded"
  | "rate_limited"
  | "project_unbound"
  | "error";

export interface ExternalMcpStatus {
  supported: boolean;
  unsupportedReason?: string | null;
  enabled: boolean;
  paused: boolean;
  running: boolean;
  configuredPort: number;
  boundPort?: number | null;
  blockedByPolicy: boolean;
  blockedReason?: string | null;
  activeProfileCount: number;
  lastError?: string | null;
}

export interface ExternalMcpProfileSummary {
  id: string;
  name: string;
  sourceId: string;
  projectId?: string | null;
  contextScope: AiContextScope;
  allowFullSchema: boolean;
  selectedTableKeys: string[];
  includeComments: boolean;
  includeConfirmedSemantics: boolean;
  allowLocalAdaptation: boolean;
  enabled: boolean;
  tokenConfigured: boolean;
  tokenRotatedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface SaveExternalMcpProfileInput {
  id?: string | null;
  name: string;
  sourceId: string;
  projectId?: string | null;
  contextScope: AiContextScope;
  allowFullSchema: boolean;
  selectedTableKeys: string[];
  includeComments: boolean;
  includeConfirmedSemantics: boolean;
  allowLocalAdaptation: boolean;
  enabled: boolean;
}

export interface ExternalMcpProfileMutationResult {
  profile: ExternalMcpProfileSummary;
  token?: string | null;
}

export interface ExternalMcpTokenResult {
  profileId: string;
  token: string;
  tokenRotatedAt: string;
}

export interface ExternalMcpClientConfig {
  client: ExternalMcpClientKind;
  endpointUrl: string;
  configFormat: "json" | "toml";
  snippet: string;
  cliCommand?: string | null;
  envSnippet?: string | null;
}

export interface ExternalMcpAuditEntry {
  id: string;
  profileId: string;
  toolName: string;
  tableCount: number;
  status: ExternalMcpAuditStatus;
  createdAt: string;
}

export interface ExternalMcpPlatform {
  getStatus(): Promise<ExternalMcpStatus>;
  /** Omit `enabled` to change only the port and keep the persisted enabled setting. */
  setConfig(input: { enabled?: boolean; port: number }): Promise<ExternalMcpStatus>;
  setPaused(input: { paused: boolean }): Promise<ExternalMcpStatus>;
  listProfiles(): Promise<ExternalMcpProfileSummary[]>;
  saveProfile(input: SaveExternalMcpProfileInput): Promise<ExternalMcpProfileMutationResult>;
  deleteProfile(input: { profileId: string }): Promise<void>;
  rotateToken(input: { profileId: string }): Promise<ExternalMcpTokenResult>;
  getClientConfig(input: {
    profileId: string;
    client: ExternalMcpClientKind;
    includeToken: boolean;
  }): Promise<ExternalMcpClientConfig>;
  listAuditLog(input?: { profileId?: string; limit?: number }): Promise<ExternalMcpAuditEntry[]>;
  clearAuditLog(input?: { profileId?: string }): Promise<number>;
}

export function createTauriExternalMcpPlatform(): ExternalMcpPlatform {
  return {
    getStatus: () => invoke<ExternalMcpStatus>("external_mcp_get_status"),
    setConfig: (input) => invoke<ExternalMcpStatus>("external_mcp_set_config", { input }),
    setPaused: (input) => invoke<ExternalMcpStatus>("external_mcp_set_paused", { input }),
    listProfiles: () => invoke<ExternalMcpProfileSummary[]>("external_mcp_list_profiles"),
    saveProfile: (input) =>
      invoke<ExternalMcpProfileMutationResult>("external_mcp_save_profile", { input }),
    deleteProfile: (input) => invoke<void>("external_mcp_delete_profile", { input }),
    rotateToken: (input) => invoke<ExternalMcpTokenResult>("external_mcp_rotate_token", { input }),
    getClientConfig: (input) =>
      invoke<ExternalMcpClientConfig>("external_mcp_get_client_config", { input }),
    listAuditLog: (input) =>
      invoke<ExternalMcpAuditEntry[]>("external_mcp_list_audit_log", { input: input ?? {} }),
    clearAuditLog: (input) =>
      invoke<number>("external_mcp_clear_audit_log", { input: input ?? {} }),
  };
}

export function createWebExternalMcpPlatform(): ExternalMcpPlatform {
  const unsupported = (action: string): Promise<never> =>
    Promise.reject(new Error(`Local External MCP (${action}) is only available in the desktop app.`));

  const unsupportedStatus: ExternalMcpStatus = {
    supported: false,
    unsupportedReason: "Local External MCP server requires the Nodal Studio desktop app.",
    enabled: false,
    paused: false,
    running: false,
    configuredPort: DEFAULT_EXTERNAL_MCP_PORT,
    boundPort: null,
    blockedByPolicy: false,
    blockedReason: null,
    activeProfileCount: 0,
    lastError: null,
  };

  return {
    getStatus: () => Promise.resolve(unsupportedStatus),
    setConfig: () => unsupported("setConfig"),
    setPaused: () => unsupported("setPaused"),
    listProfiles: () => Promise.resolve([]),
    saveProfile: () => unsupported("saveProfile"),
    deleteProfile: () => unsupported("deleteProfile"),
    rotateToken: () => unsupported("rotateToken"),
    getClientConfig: () => unsupported("getClientConfig"),
    listAuditLog: () => Promise.resolve([]),
    clearAuditLog: () => unsupported("clearAuditLog"),
  };
}

export type { ExternalMcpSettings };
