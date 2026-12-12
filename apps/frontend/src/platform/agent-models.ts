import { invoke } from "./desktop-invoke";
import { isDesktopRecordStoreAvailable } from "./workspace-records";

export type AgentProviderKind = "openai" | "anthropic" | "gemini" | "openai_compatible";

export interface AgentChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface AgentConnectionTestResult {
  ok: boolean;
  provider: AgentProviderKind;
  model: string | null;
  latencyMs: number;
  testedAt: string;
  message: string | null;
}

export interface AgentModelsListResult {
  models: string[];
  supported: boolean;
}

export interface AgentChatResponse {
  requestId: string;
  provider: AgentProviderKind;
  model: string;
  content: string;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
  completedAt: string;
}

export type AgentErrorCode =
  | "missing_key"
  | "auth_failed"
  | "rate_limited"
  | "cancelled"
  | "factory_reset"
  | "timeout"
  | "network_error"
  | "offline_mode"
  | "invalid_input"
  | "keyring_error"
  | "provider_error";

export interface ParsedAgentError {
  code: AgentErrorCode;
  message: string;
}

const KNOWN_ERROR_CODES = new Set<string>([
  "missing_key",
  "auth_failed",
  "rate_limited",
  "cancelled",
  "factory_reset",
  "timeout",
  "network_error",
  "offline_mode",
  "invalid_input",
  "keyring_error",
  "provider_error",
]);

export function unsupportedCodexChatGPTModel(message: string | undefined): string | undefined {
  return message?.match(/The ['"]([a-z0-9_.:/@-]{1,128})['"] model is not supported when using Codex with a ChatGPT account/i)?.[1];
}

export function parseAgentError(error: unknown): ParsedAgentError {
  const raw = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "Unknown error";
  const sep = raw.indexOf("::");
  if (sep > 0) {
    const prefix = raw.slice(0, sep).trim();
    const message = raw.slice(sep + 2).trim();
    if (KNOWN_ERROR_CODES.has(prefix)) {
      return { code: prefix as AgentErrorCode, message: message || raw };
    }
  }
  return { code: "provider_error", message: raw };
}

export function extractEndpointHost(endpoint: string): string | null {
  try {
    const url = new URL(endpoint.trim());
    return url.host.toLowerCase();
  } catch {
    return null;
  }
}

export function defaultEndpointForProvider(provider: AgentProviderKind): string {
  switch (provider) {
    case "openai":
      return "https://api.openai.com/v1";
    case "anthropic":
      return "https://api.anthropic.com";
    case "gemini":
      return "https://generativelanguage.googleapis.com/v1beta/openai";
    case "openai_compatible":
      return "https://";
  }
}

export function defaultModelsForProvider(provider: AgentProviderKind): string[] {
  switch (provider) {
    case "openai":
      return ["gpt-5.4", "gpt-5.4-mini", "o4-mini"];
    case "anthropic":
      return ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"];
    case "gemini":
      return ["gemini-3.1-pro", "gemini-3-flash", "gemini-2.5-pro"];
    case "openai_compatible":
      return [];
  }
}

export function saveAgentConnectionSecret(connectionId: string, apiKey: string): Promise<void> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve();
  return invoke<void>("save_agent_connection_secret", { input: { connectionId, apiKey } });
}

export function clearAgentConnectionSecret(connectionId: string): Promise<void> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve();
  return invoke<void>("clear_agent_connection_secret", { input: { connectionId } });
}

export function getAgentConnectionSecretStatuses(connectionIds: string[]): Promise<Record<string, boolean>> {
  if (!isDesktopRecordStoreAvailable() || connectionIds.length === 0) return Promise.resolve({});
  return invoke<Record<string, boolean>>("get_agent_connection_secret_statuses", {
    input: { connectionIds },
  });
}

export function listAgentConnectionModels(input: {
  connectionId: string;
  provider: AgentProviderKind;
  endpoint: string;
}): Promise<AgentModelsListResult> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.resolve({ models: defaultModelsForProvider(input.provider), supported: false });
  }
  return invoke<AgentModelsListResult>("list_agent_connection_models", { input });
}

export function testAgentConnection(input: {
  connectionId: string;
  provider: AgentProviderKind;
  endpoint: string;
  model?: string;
  timeoutSeconds?: number;
}): Promise<AgentConnectionTestResult> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(new Error("offline_mode::Desktop runtime is required to test model connections."));
  }
  return invoke<AgentConnectionTestResult>("test_agent_connection", {
    input: {
      connectionId: input.connectionId,
      provider: input.provider,
      endpoint: input.endpoint,
      model: input.model ?? null,
      timeoutSeconds: input.timeoutSeconds ?? 30,
    },
  });
}

export function sendAgentChatCompletion(input: {
  requestId: string;
  connectionId: string;
  provider: AgentProviderKind;
  endpoint: string;
  model: string;
  messages: AgentChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutSeconds?: number;
}): Promise<AgentChatResponse> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(new Error("offline_mode::Desktop runtime is required to send model requests."));
  }
  return invoke<AgentChatResponse>("send_agent_chat_completion", {
    input: {
      requestId: input.requestId,
      connectionId: input.connectionId,
      provider: input.provider,
      endpoint: input.endpoint,
      model: input.model,
      messages: input.messages,
      temperature: input.temperature ?? null,
      maxTokens: input.maxTokens ?? null,
      timeoutSeconds: input.timeoutSeconds ?? 90,
    },
  });
}

export function cancelAgentChatRequest(requestId: string): Promise<boolean> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve(false);
  return invoke<boolean>("cancel_agent_chat_request", { input: { requestId } });
}
