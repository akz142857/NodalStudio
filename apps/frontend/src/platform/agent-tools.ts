import { AGENT_NATIVE_TOOLS, engineDefinition } from "./agent-engine-registry";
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

export function isInstalledAgentCli(tool: NativeAgentToolStatus | undefined): boolean {
  // Earlier desktop builds also reported the Antigravity app bundle here.
  return !!tool?.available && (tool.launchMode === "terminal"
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

const FALLBACK_TOOLS: NativeAgentToolStatus[] = AGENT_NATIVE_TOOLS.map(id => {
  const { displayName, binaryName, catalog } = engineDefinition(id);
  return {
    id, displayName, binaryName, available: false, launchSupported: false,
    resolvedPath: null, launchMode: "copy_only", supportsDynamicModels: catalog !== "curated",
  };
});

export const FALLBACK_MODELS_BY_TOOL = Object.fromEntries(
  AGENT_NATIVE_TOOLS.map(tool => [tool, engineDefinition(tool).models]),
) as Record<AgentNativeTool, NativeAgentModelDescriptor[]>;

export function fallbackModelCatalogForTool(tool: AgentNativeTool): NativeAgentModelCatalog {
  return {
    tool,
    models: FALLBACK_MODELS_BY_TOOL[tool],
    supportsRefresh: engineDefinition(tool).catalog !== "curated",
    source: "curated",
    refreshedAt: "",
  };
}

let detection: Promise<NativeAgentToolStatus[]> | undefined;

export function detectNativeAgentTools(): Promise<NativeAgentToolStatus[]> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve(FALLBACK_TOOLS);
  // Workspace and handoff panels can request the same scan on window focus.
  detection ??= invoke<NativeAgentToolStatus[]>("detect_native_agent_tools")
    .finally(() => { detection = undefined; });
  return detection;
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
