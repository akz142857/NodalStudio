import { invoke } from "./desktop-invoke";
import { isDesktopRecordStoreAvailable } from "./workspace-records";
import type { AgentNativeTool, AgentReasoningEffort } from "../components/code-view/agents/agent-types";

export interface NativeAgentToolStatus {
  id: AgentNativeTool;
  displayName: string;
  binaryName: string;
  available: boolean;
  launchSupported: boolean;
  resolvedPath: string | null;
  launchMode: "terminal" | "app" | "copy_only";
  supportsDynamicModels?: boolean;
}

export function isInstalledAgentCli(tool: NativeAgentToolStatus): boolean {
  // Earlier desktop builds also reported the Antigravity app bundle here.
  return tool.available && (tool.launchMode === "terminal"
    || (tool.launchMode === "app" && Boolean(tool.resolvedPath) && !/\.app[\\/]?$/i.test(tool.resolvedPath ?? "")));
}

export interface NativeAgentModelDescriptor {
  id: string;
  displayName: string;
  tier: "primary" | "more";
  effortLevels: Exclude<AgentReasoningEffort, "default">[];
  supportsFast: boolean;
}

export interface NativeAgentModelCatalog {
  tool: AgentNativeTool;
  models: NativeAgentModelDescriptor[];
  supportsRefresh: boolean;
  source: "curated" | "local_cache" | "local_config" | "cli_probe";
  refreshedAt: string;
}

export interface LaunchNativeToolResult {
  launched: boolean;
  tool: AgentNativeTool;
  launchedAt: string;
  launchMode: string;
  message: string;
}

const FALLBACK_TOOLS: NativeAgentToolStatus[] = [
  { id: "codex", displayName: "Codex", binaryName: "codex", available: false, launchSupported: false, resolvedPath: null, launchMode: "copy_only", supportsDynamicModels: false },
  { id: "claude_code", displayName: "Claude Code", binaryName: "claude", available: false, launchSupported: false, resolvedPath: null, launchMode: "copy_only", supportsDynamicModels: false },
  { id: "antigravity", displayName: "Google Antigravity", binaryName: "agy", available: false, launchSupported: false, resolvedPath: null, launchMode: "copy_only", supportsDynamicModels: true },
  { id: "opencode", displayName: "OpenCode", binaryName: "opencode", available: false, launchSupported: false, resolvedPath: null, launchMode: "copy_only", supportsDynamicModels: true },
];

export const FALLBACK_MODELS_BY_TOOL: Record<AgentNativeTool, NativeAgentModelDescriptor[]> = {
  codex: [
    { id: "gpt-5.4", displayName: "GPT-5.4", tier: "primary", effortLevels: ["minimal", "low", "medium", "high", "xhigh"], supportsFast: true },
    { id: "gpt-5.4-mini", displayName: "GPT-5.4 Mini", tier: "primary", effortLevels: ["low", "medium", "high"], supportsFast: true },
    { id: "o4-mini", displayName: "o4-mini", tier: "primary", effortLevels: ["low", "medium", "high"], supportsFast: false },
    { id: "o3", displayName: "o3", tier: "primary", effortLevels: ["low", "medium", "high"], supportsFast: false },
    { id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", tier: "more", effortLevels: ["minimal", "low", "medium", "high", "xhigh"], supportsFast: true },
    { id: "gpt-5.2-codex", displayName: "GPT-5.2 Codex", tier: "more", effortLevels: ["low", "medium", "high", "xhigh"], supportsFast: false },
    { id: "gpt-4.1", displayName: "GPT-4.1", tier: "more", effortLevels: [], supportsFast: false },
    { id: "codex-mini-latest", displayName: "Codex Mini", tier: "more", effortLevels: ["low", "medium", "high"], supportsFast: false },
  ],
  claude_code: [
    { id: "opus", displayName: "Opus", tier: "primary", effortLevels: ["low", "medium", "high", "max"], supportsFast: true },
    { id: "sonnet", displayName: "Sonnet", tier: "primary", effortLevels: ["low", "medium", "high", "max"], supportsFast: true },
    { id: "haiku", displayName: "Haiku", tier: "primary", effortLevels: ["low", "medium", "high"], supportsFast: false },
    { id: "claude-opus-4-6", displayName: "Claude Opus 4.6", tier: "more", effortLevels: ["low", "medium", "high", "max"], supportsFast: true },
    { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", tier: "more", effortLevels: ["low", "medium", "high", "max"], supportsFast: true },
    { id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5", tier: "more", effortLevels: ["low", "medium", "high"], supportsFast: false },
  ],
  antigravity: [
    { id: "gemini-4-neon", displayName: "Gemini 4 Neon", tier: "primary", effortLevels: ["low", "medium", "high"], supportsFast: false },
    { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon", tier: "primary", effortLevels: ["low", "medium", "high"], supportsFast: false },
    { id: "gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen", tier: "primary", effortLevels: ["low", "medium", "high"], supportsFast: false },
    { id: "gemini-3.1-pro", displayName: "Gemini 3.1 Pro", tier: "primary", effortLevels: ["low", "medium", "high"], supportsFast: false },
    { id: "gemini-3-flash", displayName: "Gemini 3 Flash", tier: "primary", effortLevels: ["low", "medium", "high"], supportsFast: false },
    { id: "claude-opus-4-6", displayName: "Claude Opus 4.6", tier: "more", effortLevels: ["low", "medium", "high"], supportsFast: false },
    { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", tier: "more", effortLevels: ["low", "medium", "high"], supportsFast: false },
  ],
  opencode: [
    { id: "anthropic/claude-sonnet-4-6", displayName: "anthropic/claude-sonnet-4-6", tier: "primary", effortLevels: [], supportsFast: false },
    { id: "openai/gpt-5.4", displayName: "openai/gpt-5.4", tier: "primary", effortLevels: [], supportsFast: false },
    { id: "google/gemini-3.1-pro", displayName: "google/gemini-3.1-pro", tier: "primary", effortLevels: [], supportsFast: false },
    { id: "anthropic/claude-opus-4-6", displayName: "anthropic/claude-opus-4-6", tier: "primary", effortLevels: [], supportsFast: false },
  ],
};

export function fallbackModelCatalogForTool(tool: AgentNativeTool): NativeAgentModelCatalog {
  return {
    tool,
    models: FALLBACK_MODELS_BY_TOOL[tool],
    supportsRefresh: tool === "codex" || tool === "antigravity" || tool === "opencode",
    source: "curated",
    refreshedAt: "",
  };
}

export function detectNativeAgentTools(): Promise<NativeAgentToolStatus[]> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve(FALLBACK_TOOLS);
  return invoke<NativeAgentToolStatus[]>("detect_native_agent_tools");
}

export function listNativeAgentModels(
  tool: AgentNativeTool,
  forceRefresh = false,
): Promise<NativeAgentModelCatalog> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.resolve(fallbackModelCatalogForTool(tool));
  }
  return invoke<NativeAgentModelCatalog>("list_native_agent_models", {
    input: { tool, forceRefresh },
  });
}

export function launchNativeAgentTool(tool: AgentNativeTool, worktreePath: string): Promise<LaunchNativeToolResult> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(new Error("tool_not_found::Native tool launching requires the desktop app."));
  }
  return invoke<LaunchNativeToolResult>("launch_native_agent_tool", {
    input: { tool, worktreePath },
  });
}
