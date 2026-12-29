import { workspaceGeneration } from "../../platform/workspace-storage";
import { NATIVE_HISTORY_ENGINES } from "../../platform/agent-engine-registry";
import type { AgentToolActivity } from "@nodalstudio/agent-renderer";
import { invoke } from "../../platform/desktop-invoke";
import type { CodexMessagePhase } from "../code-view/agents/agent-types";

export { NATIVE_HISTORY_ENGINES };
export type NativeHistoryEngine = typeof NATIVE_HISTORY_ENGINES[number];
type ExternalHistoryEngine = Exclude<NativeHistoryEngine, "codex">;

export interface NativePreviewItem {
  id: string;
  role: "user" | "assistant";
  text: string;
  images?: (string | null)[];
  promptDigests?: string[];
}

export interface NativePreviewTurn {
  id: string;
  items: NativePreviewItem[];
  codex?: {
    clientMessageId?: string;
    status?: string | null;
    phases: Record<string, CodexMessagePhase>;
    toolActivities?: AgentToolActivity[];
  };
}

export interface NativeHistoryPage {
  turns: NativePreviewTurn[];
  nextCursor: string | null;
}

export function discoverExternalAgentSessions(projectPath: string, engine: ExternalHistoryEngine, cursor: string | null) {
  const workspaceResetGeneration = workspaceGeneration();
  if (workspaceResetGeneration === undefined) return Promise.reject(new Error("Workspace reset status unavailable."));
  return invoke<{ count: number; nextCursor: string | null }>("discover_external_agent_sessions", {
    projectPath, engine, cursor, workspaceResetGeneration,
  });
}

export function readExternalAgentSessionPage(projectPath: string, localSessionId: string, cursor: string | null) {
  return invoke<NativeHistoryPage>("read_external_agent_session_page", { projectPath, localSessionId, cursor });
}
