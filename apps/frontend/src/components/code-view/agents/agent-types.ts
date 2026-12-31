import type { AgentNativeTool, PipelineEngine } from "../../../platform/agent-engine-registry";
import type { AgentToolActivity } from "@nodalstudio/agent-renderer";
import type { AutonomyLevel } from "../../../platform/agent-cli-driver";
import type { AgentErrorCode, AgentProviderKind } from "../../../platform/agent-models";

export interface AgentConnectionRecord {
  id: string;
  name: string;
  provider: AgentProviderKind;
  endpoint: string;
  /** Hostname confirmed when API key was saved/verified; triggers re-confirmation if changed. */
  confirmedHost: string | null;
  defaultModel: string;
  availableModels: string[];
  /** Always `nodalstudio.agent.connection.${id}` — NEVER the raw API key. */
  credentialRef: string;
  createdAt: string;
  updatedAt: string;
}

export const LEAD_AGENT_ID = "lead";

export type AgentRoleKey = string;
export type AgentRunMode = "model_api" | "native_agent";
export type { AgentNativeTool };
export type AgentCreatedBy = "system" | "user" | "lead_suggestion";

export type AgentReasoningEffort =
  | "default"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type AgentCliSandboxMode =
  | "inherit"
  | "plan_readonly"
  | "workspace_write"
  | "full_access";

export interface AgentRuntimeConfig {
  /** True when this role inherits workspace/global default tool + model + effort + fast. */
  useWorkspaceDefault?: boolean;
  /** Model ID or alias; null/undefined uses the engine's default model. */
  model?: string | null;
  /** Reasoning/thinking effort level; "default" omits the CLI flag. */
  reasoningEffort?: AgentReasoningEffort;
  /** Fast / priority execution mode toggle. */
  fastMode?: boolean;
  /** Local CLI file/command sandbox policy; "inherit" follows workspace default. */
  cliSandbox?: AgentCliSandboxMode;
}

export interface AgentWorkspaceDefaults {
  nativeTool: AgentNativeTool;
  model: string | null;
  reasoningEffort: AgentReasoningEffort;
  fastMode: boolean;
  cliSandbox: Exclude<AgentCliSandboxMode, "inherit">;
  updatedAt?: string;
}

export type AgentAvatarPortraitId =
  | "taoist-brows"
  | "origami-sage"
  | "turban-virtuoso"
  | "paris-crescent"
  | "nordic-monolith"
  | "caramel-halos"
  | "peony-opera"
  | "jaipur-star"
  | "seoul-prism"
  | "oaxaca-braids"
  | "venice-curl"
  | "cairo-kohl"
  | "zhang-heng"
  | "seki-takakazu"
  | "aryabhata"
  | "ibn-al-haytham"
  | "al-biruni"
  | "hypatia"
  | "galileo-galilei"
  | "marie-curie"
  | "emmy-noether"
  | "caroline-herschel"
  | "benjamin-banneker"
  | "jose-antonio-de-alzate"
  | "nikola-tesla"
  | "pablo-picasso"
  | "archaeopteryx"
  | "woolly-mammoth"
  | "trilobite"
  | "qilin"
  | "simurgh"
  | "feathered-serpent"
  | "legend-einstein"
  | "legend-gauss"
  | "legend-laozi"
  | "legend-confucius"
  | "legend-ada"
  | "legend-ramanujan";

export type AgentPresetKey =
  | "lead"
  | "architect"
  | "developer"
  | "reviewer"
  | "tester"
  | "database"
  | "custom";

export interface AgentRoleRecord {
  id: string;
  repoKey: string;
  roleKey: AgentRoleKey;
  label: string;
  isLead?: boolean;
  mandate?: string;
  mode: AgentRunMode;
  connectionId: string | null;
  model: string | null;
  nativeTool: AgentNativeTool | null;
  runtime?: AgentRuntimeConfig;
  avatarId?: AgentAvatarPortraitId;
  presetKey?: AgentPresetKey;
  pinned?: boolean;
  externalRef?: GitHubExternalRef | null;
  createdBy?: AgentCreatedBy;
  createdAt?: string;
  updatedAt: string;
}

export interface AgentSpawnProposal {
  label: string;
  mandate: string;
  mode: AgentRunMode;
  nativeTool?: AgentNativeTool | null;
  suggestedModel?: string | null;
  reason?: string;
}

export type AgentRunStatus = "running" | "interrupted" | "opened" | "completed" | "cancelled" | "failed";
export type AgentTaskStage = "plan" | "develop" | "review" | "test" | "done";
export type AgentTaskInteractionMode = "develop" | "review";

export interface GitHubExternalRef {
  provider: "github";
  host: string;
  repoId: string;
  owner: string;
  repo: string;
  kind: "issue" | "pr";
  number: number;
  url: string;
  baseSha?: string | null;
  headSha?: string | null;
  linkedPrNumber?: number | null;
  linkedPrUrl?: string | null;
  pipelineVerifiedHeadSha?: string | null;
}

/** Identities of the two captured snapshots and the task checkout at attachment time. */
export interface TaskSchemaComparison {
  // Missing on legacy records. Local inspection remains available, but sharing
  // requires a fresh attachment with its original evidence and task identity.
  origin?: { kind: "history" } | { kind: "review"; revision: string; roundId: string; completed: boolean };
  taskBinding?: string;
  checkoutStamp?: string;
  selectionChanged?: boolean;
  sourceId: string;
  beforeId: string;
  beforeFingerprint: string;
  afterId: string;
  afterFingerprint: string;
  headCommit: string | null;
  diffFingerprint: string | null;
}

export interface AgentTaskEvidenceBundle {
  schemaComparison?: TaskSchemaComparison | null;
  modelMigrationMarkdown?: string | null;
  /** An independent single-snapshot check cannot replace the migration pair. */
  modelPreflightMarkdown?: string | null;
  modelPreflightBinding?: string;
  modelSummaryLabel?: string | null;
  modelAttachedAt?: string | null;
  testSummary?: string | null;
  testedCommitSha?: string | null;
  unverifiedItems?: string[];
}

export interface PipelineAssignment {
  engine: PipelineEngine;
  model: string | null;
}

export interface PipelineCollaboration {
  developer: PipelineAssignment;
  reviewer: PipelineAssignment;
}

export interface AgentTaskRecord {
  relatedFailure?: { taskId: string; runId: string };
  options?: { autonomousRecovery?: boolean; crossEngineRecovery?: boolean; onlineDependencies?: boolean; collaboration?: PipelineCollaboration; priority: number; budget?: number; verification?: string; confirmEach: boolean; autonomy?: AutonomyLevel };
  id: string;
  repoKey: string;
  title: string;
  goal: string;
  acceptanceCriteria: string;
  stage: AgentTaskStage;
  revision: number;
  /** Local absolute worktree path (device-bound metadata; re-bound on other devices). */
  deviceWorktreePath: string | null;
  baseCommit: string | null;
  targetCommit: string | null;
  isWorktreeSnapshot: boolean;
  diffFingerprint: string | null;
  contextPaths: string[];
  externalRef?: GitHubExternalRef | null;
  interactionMode?: AgentTaskInteractionMode;
  attachedEvidence?: AgentTaskEvidenceBundle | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentReviewFinding {
  path: string;
  line: number | null;
  verdict: "needsChanges" | "reviewed";
  summary: string;
  importedToComments: boolean;
}

export interface AgentTestEvidence {
  command: string;
  passed: boolean;
  summary: string;
}

export interface AgentContextItemSummary {
  kind: "file" | "diff" | "note" | "database";
  path?: string;
  truncated: boolean;
  charCount: number;
}

export type CodexMessagePhase = "commentary" | "partial_answer" | "final_answer";

export interface CodexNativeMessage {
  id: string;
  phase?: CodexMessagePhase | null;
  text: string;
}

export interface CodexNativeApproval {
  id: string;
  itemId: string;
  kind: "command" | "files";
  detail: string;
  cwd?: string | null;
  status: "pending" | "approved" | "declined" | "expired";
}

export interface AgentRunRecord {
  id: string;
  repoKey: string;
  taskId?: string | null;
  taskRevision?: number | null;
  externalRef?: GitHubExternalRef | null;
  roleId: string;
  roleLabel: string;
  mode: AgentRunMode;
  nativeTool?: AgentNativeTool | null;
  isOverride: boolean;
  connectionId: string | null;
  connectionName: string | null;
  provider: AgentProviderKind | null;
  model: string | null;
  reasoningEffort?: AgentReasoningEffort | null;
  fastMode?: boolean;
  cliSandbox?: AgentCliSandboxMode | null;
  endpointHost: string | null;
  baseCommit: string | null;
  targetCommit: string | null;
  isWorktreeSnapshot?: boolean;
  diffFingerprint?: string | null;
  /** Local device worktree path where this run executed (never cloud-synced). */
  worktreePath?: string | null;
  /** Snapshot of modified file paths observed when this run finished. */
  changedFilesSummary?: string[];
  /** Compact summary of evidence attachments submitted with this run. */
  attachedEvidenceSummaries?: { kind: string; title: string }[];
  outputImages?: string[];
  prompt: string;
  /** Matches the submitted input without storing a second copy of attached context. */
  nativePromptDigest?: string;
  /** Reproducible scope without copying schema names or SQL into run metadata. */
  databaseContextReceipt?: { fingerprint: string; tableCount: number; tableDigest?: string; lookup: "full" | "scoped" | "off" };
  codexAppServer?: boolean;
  nativeTurnId?: string;
  nativeMessages?: CodexNativeMessage[];
  nativeApprovals?: CodexNativeApproval[];
  contextSummary: AgentContextItemSummary[];
  responseText: string | null;
  thinkingText?: string | null;
  toolsUsed?: string[];
  toolActivities?: AgentToolActivity[];
  durationMs?: number | null;
  reviewFinding?: AgentReviewFinding | null;
  testEvidence?: AgentTestEvidence | null;
  status: AgentRunStatus;
  errorCode: AgentErrorCode | null;
  errorMessage: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  startedAt: string;
  completedAt: string | null;
}

export { NATIVE_TOOL_LABELS, AGENT_NATIVE_TOOLS } from "../../../platform/agent-engine-registry";
