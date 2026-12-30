import type { PipelineEngine } from "./agent-engine-registry";
import { listen } from "@tauri-apps/api/event";
import type { AgentToolActivity } from "@nodalstudio/agent-renderer";
import type { AgentNativeTool } from "../components/code-view/agents/agent-types";
import type { WorkspaceFingerprint } from "./agent-cli-driver";
import type { UnifiedDeliveryVerdict } from "./delivery-evidence";
import type { GitHubCheckItem } from "./github";
import { invoke } from "./desktop-invoke";
import type { LocalAgentSession } from "./local-agent-sessions";

export type PipelineRunState = "awaiting_approval" | "queued" | "claimed" | "running"
  | "completed" | "failed" | "blocked" | "cancelled" | "interrupted";

export interface PipelinePlan {
  planId: string;
  planVersion: number;
  repoKey: string;
  taskId: string;
  taskRevision?: number | null;
  worktreePath: string;
  paused: boolean;
  taskCancelled?: boolean;
}

export interface PipelineRun {
  id: string;
  planId: string;
  planVersion: number;
  stepId: string;
  engine: AgentNativeTool | "local_test";
  writes: boolean;
  attempt: number;
  state: PipelineRunState;
  decisionId: string | null;
  cancelRequested: boolean;
  model?: string | null;
  startedAtMs?: number | null;
  updatedAtMs: number;
  recoveredAtMs: number | null;
  resultJson: string | null;
}

export function isPipelineImplementation(run: Pick<PipelineRun, "engine" | "writes">) {
  return run.writes && run.engine !== "local_test";
}

export function pipelineRunDisplayState(run: PipelineRun): PipelineRunState | "checking" | "cancelling" | "recovered" {
  if (run.state === "interrupted" && run.recoveredAtMs != null) return "recovered";
  if (run.state !== "running") return run.state;
  if (run.cancelRequested) return "cancelling";
  return isPipelineImplementation(run) ? "running" : "checking";
}

export interface PipelineContextSource {
  brief?: "handoff" | "rework" | null;
  stepId: string;
  engine: PipelineRun["engine"];
  planVersion: number;
  attempt: number;
  runId: string;
}

export interface PipelineDbGraphToolUsage {
  name: string;
  calls: number;
}

export interface PipelineDbGraphContext {
  tools: PipelineDbGraphToolUsage[];
  tableCount: number;
}

export type VerificationStatus = "incomplete" | "environment" | "passed" | "existing" | "regression" | "mixed" | "unstable"
  | "baseline_failure" | "uncertain" | "missing_evidence" | "reviewed" | "unconfigured" | "unknown"
  | "compile_failed" | "skipped";
export interface PipelinePolicy {
  revision: number;
  autonomy: "L1" | "L2" | "L3" | "L4" | null;
  rollout: "off" | "observe" | "verify" | "auto";
}

interface PipelineRunResult {
  specialistVerdict?: "REQUEST_CHANGES" | "APPROVE" | "FAIL" | "PASS";
  verification?: { classification: VerificationStatus; count?: number; failed?: number; baselineFailed?: number; covered?: number[] };
  hasConversation?: boolean;
  context?: {
    resumed?: PipelineContextSource | null;
    sources?: PipelineContextSource[];
    dbGraph?: PipelineDbGraphContext;
  };
  error?: unknown;
  recoveryReason?: unknown;
  artifactId?: unknown;
  headCommit?: unknown;
  afterFingerprint?: unknown;
  providerSessionId?: unknown;
  contractViolation?: unknown;
  executionStatus?: "completed" | "failed";
  providerFailure?: "rate_limit" | "connection" | "model_unavailable" | null;
  exitCode?: number | null;
  toolOutcomes?: Pick<AgentToolActivity, "category" | "phase" | "exitCode">[];
  usage?: { totalTokens?: unknown };
}

export function readPipelineResult(run: PipelineRun): PipelineRunResult | null {
  if (!run.resultJson) return null;
  try {
    return JSON.parse(run.resultJson) as PipelineRunResult | null;
  } catch {
    return null;
  }
}

export interface PipelineEvent {
  sequence: number;
  planId: string;
  planVersion: number;
  runId: string | null;
  kind: string;
  atMs: number;
}

export interface ProjectPipeline {
  leadRequests?: import("./lead-execution").LeadRequest[];
  milestones?: import("./agent-milestones").MilestoneGraph[];
  followUp?: import("./lead-follow-up").LeadFollowUpSnapshot;
  policy?: PipelinePolicy;
  limits: PipelineProjectLimits;
  testCommand?: PipelineTestCommand | null;
  packaging?: PipelinePackagingConfig | null;
  plans: PipelinePlan[];
  runs: PipelineRun[];
  events: PipelineEvent[];
}

export interface PipelineTestCommand {
  program: string;
  args: string[];
}

export interface PipelinePackagingConfig {
  workflow: string;
  artifacts: string[];
}

export interface PipelineHandoff {
  taskRevision?: number;
  taskId?: string;
  repoKey?: string;
  taskGoal?: string | null;
  worktreePath?: string;
  policy?: PipelinePolicy | null;
  testCommand?: PipelineTestCommand | null;
  autonomy?: PipelinePolicy["autonomy"];
  taskCancelled?: boolean;
  corrections?: number;
  starts?: number;
  goalVerified?: boolean;
  projectStatus?: VerificationStatus;
  planId: string;
  planVersion: number;
  phase: "waiting" | "blocked" | "cancelled" | "needs_changes" | "stale" | "verified" | "ready_for_pr";
  checkout: WorkspaceFingerprint;
  branch: string | null;
  headSha: string | null;
  criteria: string[];
  localTestRequired: boolean;
  verdict?: UnifiedDeliveryVerdict | null;
  steps: {
    runId: string;
    stepId: string;
    title: string;
    state: PipelineRunState;
    artifactId: string | null;
    exitCode: number | null;
    verdict: string | null;
    detail: string | null;
    review?: { headCommit: string | null; fingerprint: string | null; passed: number[]; failed: number[] };
  }[];
}

export interface PipelineDraftPrProof {
  projectPath: string;
  planId: string;
  planVersion: number;
  headSha: string;
  diffFingerprint: string;
  branch: string;
  testsPassed: boolean;
}

export interface PipelineCiFailure {
  number: number;
  headSha: string;
  checks: GitHubCheckItem[];
}

export type PipelineProjectLimits = Record<"project" | PipelineEngine, number>;

export type PipelineAction =
  | { kind: "set_policy"; policy: PipelinePolicy }
  | { kind: "cancel_task"; planId: string; planVersion: number }
  | { kind: "confirm_merge"; proof: {
      taskId: string; taskRevision: number; planId: string; planVersion: number;
      host: string; owner: string; repo: string; number: number; headSha: string;
    } }
  | { kind: "pause"; planId: string; planVersion: number; paused: boolean }
  | { kind: "cancel"; runId: string }
  | { kind: "decide"; decisionId: string; approved: boolean }
  | { kind: "repair_review"; runId: string; fingerprint: string }
  | { kind: "recover"; runId: string; fingerprint: string; retry: boolean }
  | { kind: "configure"; revision?: number; limits: PipelineProjectLimits }
  | { kind: "set_test_command"; revision?: number; command: PipelineTestCommand | null }
  | { kind: "set_packaging"; revision?: number; config: PipelinePackagingConfig | null };

export interface PipelineRecovery {
  workspace: WorkspaceFingerprint;
  requiresReapproval: boolean;
}

/** Current project state plus at most the newest 200 events after the cursor, in ascending order. */
export function getAgentPipeline(projectPath: string, repoKey: string, after: number): Promise<ProjectPipeline> {
  return invoke("get_agent_pipeline", { projectPath, repoKey, after });
}

// Single-flight deduplication prevents N concurrent callers from triggering
// duplicate Git worktree scans for the same (projectPath, repoKey, taskId).
const inFlightHandoffs = new Map<string, Promise<PipelineHandoff | null>>();

export function getAgentPipelineHandoff(projectPath: string, repoKey: string, taskId: string): Promise<PipelineHandoff | null> {
  const key = JSON.stringify([projectPath, repoKey, taskId]);
  const existing = inFlightHandoffs.get(key);
  if (existing) return existing;
  const promise = invoke<PipelineHandoff | null>("get_agent_pipeline_handoff", { projectPath, repoKey, taskId })
    .finally(() => {
      if (inFlightHandoffs.get(key) === promise) inFlightHandoffs.delete(key);
    });
  inFlightHandoffs.set(key, promise);
  return promise;
}

export function openAgentPipelineConversation(projectPath: string, repoKey: string, runId: string): Promise<LocalAgentSession> {
  return invoke("open_agent_pipeline_conversation", { projectPath, repoKey, runId });
}

export function updateAgentPipeline(projectPath: string, repoKey: string, action: PipelineAction): Promise<boolean> {
  return invoke("update_agent_pipeline", { projectPath, repoKey, action });
}

export function inspectAgentPipelineRecovery(projectPath: string, repoKey: string, runId: string): Promise<PipelineRecovery> {
  return invoke("inspect_agent_pipeline_recovery", { projectPath, repoKey, runId });
}

export function onAgentPipelineChange(handler: (repoKey: string) => void) {
  return listen<string>("agent-pipeline-changed", event => handler(event.payload));
}
