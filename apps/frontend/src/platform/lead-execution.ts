import { invoke } from "./desktop-invoke";
import type { AgentTaskRecord, PipelineCollaboration } from "../components/code-view/agents/agent-types";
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

export interface LeadEvidenceSpan {
  startByte: number;
  endByte: number;
}

export interface LeadRequirementSnapshotInput {
  id: string;
  repositoryId?: string | null;
  topic: string;
  revision: number;
  sourceIds: string[];
  payload: Record<string, unknown>;
  digest: string;
  schemaVersion?: number;
}

export interface LeadIntentInput {
  id: string;
  topic: string;
  turnId: string;
  proposalId?: string | null;
  state: "drafting" | "awaiting_confirmation" | "cancelled" | "failed";
  confirmationReasons: readonly string[];
  evidenceSpan?: LeadEvidenceSpan | null;
  collaboration?: PipelineCollaboration | null;
  budget?: number | null;
  standalone?: boolean;
  requestId?: string | null;
  level?: AutonomyLevel | null;
  policyRevision?: number | null;
  files?: string[] | null;
  requirementDigest?: string | null;
  previousProposal?: string | null;
}

export interface StoredLeadIntent {
  id: string;
  repo: string;
  topic: string;
  turnId: string;
  proposalId: string | null;
  state: string;
  confirmationReasonsJson: string;
  evidenceStartByte: number | null;
  evidenceEndByte: number | null;
  collaborationJson: string | null;
  budget: number | null;
  standalone: boolean;
  requestId: string | null;
  level: string | null;
  policyRevision: number | null;
  filesJson: string | null;
  requirementDigest: string | null;
  previousProposal: string | null;
  updatedAt: number;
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
  requestId?: string;
  collaboration?: PipelineCollaboration | null;
  budget?: number | null;
  requirementDigest?: string | null;
  requirementSnapshot?: LeadRequirementSnapshotInput | null;
}

export type ChatTerms = Omit<Terms, "display" | "document" | "online" | "cross"> & {
  chat: string;
  document: string | null;
  previous: string | null;
  online: false;
  cross: false;
  standalone?: boolean;
  intentId?: string;
  evidenceSpan?: LeadEvidenceSpan | null;
  desktopConfirmed?: boolean;
};

export interface Ticket { ticket: string; files: string[] | null }
export interface PreviewTicket { ticket: string | null; files: string[] | null }

export function execution(projectPath: string, repoKey: string, proposal: string) {
  function request<T>(action: Record<string, unknown>) {
    return invoke<T>("lead_execution", { projectPath, repoKey, proposal, action });
  }
  return {
    preview: (terms: Terms | ChatTerms) => request<PreviewTicket>({ kind: "review", ...terms, preview: true }),
    review: (terms: Terms | ChatTerms) => request<Ticket>({ kind: "review", ...terms }),
    confirm: (terms: Terms | ChatTerms, ticket: string) => request<{ taskId: string }>({ kind: "review", ...terms, ticket }),
    saveRequirementSnapshot: (snapshot: LeadRequirementSnapshotInput) =>
      request<void>({ kind: "saveRequirementSnapshot", snapshot }),
    saveIntent: (intent: LeadIntentInput) => request<void>({ kind: "saveIntent", intent }),
    listIntents: () => request<StoredLeadIntent[]>({ kind: "listIntents" }),
    cancelIntent: (topic: string, proposalId?: string | null, intentId?: string | null) =>
      request<{ revoked: number }>({ kind: "cancelIntent", topic, proposalId: proposalId ?? null, intentId: intentId ?? null }),
    start: (project: string, retry: boolean) => request<{ task: AgentTaskRecord; run: string }>({ kind: "start", project, retry }),
    finish: (run: string, waiting: boolean) => request<void>({ kind: "finish", run, waiting }),
    freeze: () => request<void>({ kind: "freeze" }),
  };
}

// The worker scheduler runs even when the board isn't polling. Publish only
// the next eligible question, and let the hint expire if the window closes.
export function signalLeadDemand(
  projectPath: string,
  repo: string,
  tool: string,
  requestId: string,
  waiting: boolean,
) {
  return invoke<void>("set_lead_demand", { projectPath, repo, tool, requestId, waiting });
}
