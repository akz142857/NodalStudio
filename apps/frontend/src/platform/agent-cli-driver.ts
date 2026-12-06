import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AgentCliSandboxMode,
  AgentNativeTool,
  AgentReasoningEffort,
} from "../components/code-view/agents/agent-types";
import { invoke } from "./desktop-invoke";
import { isDesktopRecordStoreAvailable } from "./workspace-records";

export type OrchestratorMode = "auto" | "orchestrate" | "direct";
export type AutonomyLevel = "L1" | "L2" | "L3";
export type StepExecutionMode = "read_only" | "write" | "verify";

export interface OrchestratorRosterMember {
  id: string;
  label: string;
  presetKey?: string | null;
  mandate?: string | null;
  isLead: boolean;
  nativeTool: AgentNativeTool | null;
  model?: string | null;
  reasoningEffort?: AgentReasoningEffort | null;
  fastMode?: boolean;
  cliSandbox?: AgentCliSandboxMode | null;
  toolInstalled: boolean;
  providerSessionId?: string | null;
  defaultReadOnly: boolean;
  canEditWorkspace: boolean;
}

export interface OrchestratorTurnConfig {
  repoKey: string;
  leadSessionId: string;
  leadRoleId: string;
  leadLabel: string;
  orchestratorMode: OrchestratorMode;
  autonomyLevel: AutonomyLevel;
  preferCrossEngineReview: boolean;
  roster: OrchestratorRosterMember[];
  contextFiles: string[];
}

export interface WorkspaceFingerprint {
  headCommit: string | null;
  fingerprint: string;
  dirtyFiles: string[];
}

export interface OrchestratorPlanStep {
  id: string;
  title: string;
  assigneeRoleId: string;
  assigneeLabel: string;
  assigneeTool: AgentNativeTool | null;
  mode: StepExecutionMode;
  dependsOn: string[];
  goal: string;
  state: string;
  attempt: number;
  artifactId?: string | null;
  boundDiffFingerprint?: string | null;
  specialistVerdict?: string | null;
  stale: boolean;
  contractViolation: boolean;
  crossEngine: boolean;
}

export interface OrchestratorPlan {
  id: string;
  repoKey: string;
  worktreePath?: string;
  version?: number;
  approvedVersion?: number | null;
  approvedByHuman?: boolean;
  title: string;
  userRequest: string;
  acceptanceCriteria: string[];
  constraints: string[];
  autonomyLevel: AutonomyLevel;
  approved: boolean;
  status: string;
  steps: OrchestratorPlanStep[];
  lastWriteTool?: AgentNativeTool | null;
  lastWriteFingerprint?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrchestratorArtifact {
  id: string;
  planId?: string | null;
  stepId?: string | null;
  delegationId: string;
  targetRoleId: string;
  targetRoleLabel: string;
  targetTool: AgentNativeTool;
  mode: StepExecutionMode;
  title: string;
  content: string;
  beforeFingerprint: string;
  afterFingerprint: string;
  contractViolation: boolean;
  violationReason?: string | null;
  dirtyFilesDelta: string[];
  crossEngine: boolean;
  specialistVerdict?: string | null;
  createdAt: string;
}

export interface VerifiedCriterion {
  criterion: string;
  passed: boolean;
  evidence: string;
}

export interface AgentOrchestratorEvent {
  contextId: string;
  repoKey: string;
  worktreePath?: string;
  leadSessionId: string;
  kind:
    | "plan_updated"
    | "delegation_started"
    | "delegation_completed"
    | "human_question"
    | "decision_resolved"
    | "verdict_recorded";
  plan?: OrchestratorPlan | null;
  decisionId?: string | null;
  question?: string | null;
  options?: string[] | null;
  questionContext?: string | null;
  approved?: boolean | null;
  answer?: string | null;
  delegationId?: string | null;
  requestId?: string | null;
  planId?: string | null;
  stepId?: string | null;
  targetRoleId?: string | null;
  targetRoleLabel?: string | null;
  targetTool?: AgentNativeTool | null;
  mode?: StepExecutionMode | null;
  title?: string | null;
  goal?: string | null;
  status?: string | null;
  crossEngine?: boolean | null;
  contractViolation?: boolean | null;
  violationReason?: string | null;
  beforeFingerprint?: string | null;
  afterFingerprint?: string | null;
  dirtyFilesDelta?: string[] | null;
  artifact?: OrchestratorArtifact | null;
  providerSessionId?: string | null;
  verdict?: "accepted" | "needs_changes" | "blocked" | null;
  summary?: string | null;
  verifiedCriteria?: VerifiedCriterion[] | null;
  objectiveChecksPassed?: boolean | null;
}

export interface AgentCliTurnEvent {
  requestId: string;
  kind: "session" | "delta" | "thinking" | "tool" | "done" | "error";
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
  sandboxMode?: "read_only" | "workspace_write" | null;
  model?: string | null;
  reasoningEffort?: AgentReasoningEffort | null;
  fastMode?: boolean;
  cliSandbox?: AgentCliSandboxMode | null;
  orchestration?: OrchestratorTurnConfig | null;
  attachedDatabaseSourceId?: string | null;
}

export interface AgentCliTurnResult {
  requestId: string;
  providerSessionId: string | null;
  content: string;
  thinkingText?: string | null;
  toolsUsed?: string[] | null;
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

export async function listenAgentOrchestratorEvents(
  handler: (event: AgentOrchestratorEvent) => void,
): Promise<UnlistenFn> {
  if (!isDesktopRecordStoreAvailable()) {
    return () => undefined;
  }
  try {
    return await listen<AgentOrchestratorEvent>("agent-orchestrator-event", (event) => {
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

export function respondAgentOrchestratorDecision(input: {
  decisionId: string;
  approved: boolean;
  answer?: string | null;
}): Promise<boolean> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.resolve(false);
  }
  return invoke<boolean>("respond_agent_orchestrator_decision", { input });
}

export function getAgentOrchestratorArtifact(
  artifactId: string,
): Promise<OrchestratorArtifact | null> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.resolve(null);
  }
  return invoke<OrchestratorArtifact | null>("get_agent_orchestrator_artifact", { artifactId });
}

export function computeWorkspaceDiffFingerprint(
  worktreePath: string,
): Promise<WorkspaceFingerprint> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(
      new Error("desktop_only::Workspace fingerprinting requires the Nodal Studio desktop app."),
    );
  }
  return invoke<WorkspaceFingerprint>("compute_workspace_diff_fingerprint", { worktreePath });
}

export function readAgentPreviewImage(
  worktreePath: string | null,
  imagePath: string,
): Promise<string> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(
      new Error("desktop_only::Local image previews require the Nodal Studio desktop app."),
    );
  }
  return invoke<string>("read_agent_preview_image", { worktreePath, imagePath });
}
