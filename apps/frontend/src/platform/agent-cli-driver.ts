import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AgentNativeTool } from "../components/code-view/agents/agent-types";
import { invoke } from "./desktop-invoke";
import { isDesktopRecordStoreAvailable } from "./workspace-records";

export interface AgentCliTurnEvent {
  requestId: string;
  kind: "session" | "delta" | "tool" | "done" | "error";
  text?: string | null;
  toolName?: string | null;
  providerSessionId?: string | null;
}

export interface RunAgentCliTurnInput {
  requestId: string;
  tool: AgentNativeTool;
  worktreePath: string;
  prompt: string;
  providerSessionId?: string | null;
}

export interface AgentCliTurnResult {
  requestId: string;
  providerSessionId: string | null;
  content: string;
  exitCode: number | null;
  completedAt: string;
}

export async function listenAgentCliTurnEvents(
  handler: (event: AgentCliTurnEvent) => void,
): Promise<UnlistenFn> {
  if (!isDesktopRecordStoreAvailable()) {
    return () => undefined;
  }
  try {
    return await listen<AgentCliTurnEvent>("agent-cli-turn-event", (event) => {
      handler(event.payload);
    });
  } catch {
    return () => undefined;
  }
}

export function runAgentCliTurn(input: RunAgentCliTurnInput): Promise<AgentCliTurnResult> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(
      new Error("desktop_only::Streaming local CLI sessions require the Nodal Studio desktop app."),
    );
  }
  return invoke<AgentCliTurnResult>("run_agent_cli_turn", { input });
}

export function cancelAgentCliTurn(requestId: string): Promise<boolean> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.resolve(false);
  }
  return invoke<boolean>("cancel_agent_cli_turn", { requestId });
}
