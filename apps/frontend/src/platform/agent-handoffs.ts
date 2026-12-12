import { HANDOFF_ENGINES } from "./agent-engine-registry";
import type { LocalAgentSession } from "./local-agent-sessions";
import { invoke } from "./desktop-invoke";

export { HANDOFF_ENGINES };
export type HandoffEngine = typeof HANDOFF_ENGINES[number];

export interface LocalAgentHandoff {
  id: string;
  sourceSessionId: string;
  targetSessionId: string | null;
  targetEngine: HandoffEngine;
  taskId: string;
  taskRevision: number;
  readOnly: boolean;
  headCommit: string | null;
  fingerprint: string;
  schemaVersion: number;
  content: string;
  memoryRevoked: boolean;
  state: "draft" | "uncertain" | "acknowledged";
  createdAt: number;
}

export function prepareAgentHandoff(input: {
  projectRoot: string;
  sourceSessionId: string;
  targetEngine: HandoffEngine;
  taskId: string;
  repoKey: string;
  taskRevision: number;
  nextAction: string;
  recentContext: string;
  readOnly: boolean;
}) {
  return invoke<LocalAgentHandoff>("prepare_agent_handoff", { input });
}

export function readAgentHandoff(projectRoot: string, sessionId: string) {
  return invoke<LocalAgentHandoff | null>("read_agent_handoff", { projectRoot, sessionId });
}

export function bindAgentHandoff(projectRoot: string, handoffId: string, roleId: string) {
  return invoke<LocalAgentSession>("bind_agent_handoff", { projectRoot, handoffId, roleId });
}
