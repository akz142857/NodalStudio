import { invoke } from "./desktop-invoke";
import { isDesktopRecordStoreAvailable } from "./workspace-records";
import type { AgentNativeTool } from "../components/code-view/agents/agent-types";

export interface NativeAgentToolStatus {
  id: AgentNativeTool;
  displayName: string;
  binaryName: string;
  available: boolean;
  launchSupported: boolean;
  resolvedPath: string | null;
  launchMode: "terminal" | "app" | "copy_only";
}

export interface LaunchNativeToolResult {
  launched: boolean;
  tool: AgentNativeTool;
  launchedAt: string;
  launchMode: string;
  message: string;
}

const FALLBACK_TOOLS: NativeAgentToolStatus[] = [
  { id: "codex", displayName: "Codex", binaryName: "codex", available: false, launchSupported: false, resolvedPath: null, launchMode: "copy_only" },
  { id: "claude_code", displayName: "Claude Code", binaryName: "claude", available: false, launchSupported: false, resolvedPath: null, launchMode: "copy_only" },
  { id: "gemini_cli", displayName: "Gemini CLI", binaryName: "gemini", available: false, launchSupported: false, resolvedPath: null, launchMode: "copy_only" },
  { id: "antigravity", displayName: "Google Antigravity", binaryName: "agy", available: false, launchSupported: false, resolvedPath: null, launchMode: "copy_only" },
  { id: "opencode", displayName: "OpenCode", binaryName: "opencode", available: false, launchSupported: false, resolvedPath: null, launchMode: "copy_only" },
];

export function detectNativeAgentTools(): Promise<NativeAgentToolStatus[]> {
  if (!isDesktopRecordStoreAvailable()) return Promise.resolve(FALLBACK_TOOLS);
  return invoke<NativeAgentToolStatus[]>("detect_native_agent_tools");
}

export function launchNativeAgentTool(tool: AgentNativeTool, worktreePath: string): Promise<LaunchNativeToolResult> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(new Error("tool_not_found::Native tool launching requires the desktop app."));
  }
  return invoke<LaunchNativeToolResult>("launch_native_agent_tool", {
    input: { tool, worktreePath },
  });
}
