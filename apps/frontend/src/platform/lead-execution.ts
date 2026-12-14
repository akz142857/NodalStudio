import { invoke } from "./desktop-invoke";
import type { AgentTaskRecord } from "../components/code-view/agents/agent-types";
import type { AutonomyLevel } from "./agent-cli-driver";

export interface LeadRequest {
  topic: string;
  proposal: string;
  revision: number;
  taskId: string;
  taskRevision: number;
  state: "pending" | "planning" | "blocked" | "waiting" | "queued" | "frozen" | "settings";
  plan: string | null;
  version: number | null;
}
export interface Terms {
  level: AutonomyLevel;
  policy: number;
  cross: boolean;
  online: boolean;
  display: string;
  digest: string;
  document: string;
  previous: string | null;
}
type ChatTerms = Omit<Terms, "display" | "document" | "previous" | "online" | "cross"> & {
  chat: string; document: string | null; previous: null; online: false; cross: false;
  standalone?: boolean;
};
export interface Ticket { ticket: string; files: string[] | null }

export function execution(projectPath: string, repoKey: string, proposal: string) {
  function request<T>(action: Record<string, unknown>) {
    return invoke<T>("lead_execution", { projectPath, repoKey, proposal, action });
  }
  return {
    review: (terms: Terms | ChatTerms) => request<Ticket>({ kind: "review", ...terms }),
    confirm: (terms: Terms | ChatTerms, ticket: string) => request<{ taskId: string }>({ kind: "review", ...terms, ticket }),
    start: (project: string, retry: boolean) => request<{ task: AgentTaskRecord; run: string }>({ kind: "start", project, retry }),
    finish: (run: string, waiting: boolean) => request<void>({ kind: "finish", run, waiting }),
    freeze: () => request<void>({ kind: "freeze" }),
  };
}

// The worker scheduler runs even when the board isn't polling. Publish only
// the next eligible question, and let the hint expire if the window closes.
export function signalLeadDemand(repo: string, tool: string, requestId: string, waiting: boolean) {
  return invoke<void>("set_lead_demand", { repo, tool, requestId, waiting });
}
