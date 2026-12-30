import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AgentToolActivity } from "@nodalstudio/agent-renderer";
import type {
  AgentCliSandboxMode,
  AgentNativeTool,
  AgentReasoningEffort,
  PipelineCollaboration,
  CodexNativeApproval,
  CodexNativeMessage,
} from "../components/code-view/agents/agent-types";
import { invoke } from "./desktop-invoke";
import { isDesktopRecordStoreAvailable } from "./workspace-records";

export type OrchestratorMode = "auto" | "orchestrate" | "direct";
export type AutonomyLevel = "L1" | "L2" | "L3" | "L4";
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
  taskId?: string | null;
  leadRunId?: string;
  repoKey: string;
  backgroundProjectPath?: string;
  backgroundTaskRevision?: number;
  backgroundPolicyRevision?: number;
  collaboration?: PipelineCollaboration;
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
  issue?: "file_count" | "byte_limit" | "unreadable" | "git";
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
  assigneeModel?: string | null;
  mode: StepExecutionMode;
  dependsOn: string[];
  goal: string;
  state: string;
  attempt: number;
  consecutiveFailures?: number;
  artifactId?: string | null;
  boundDiffFingerprint?: string | null;
  specialistVerdict?: string | null;
  stale: boolean;
  contractViolation: boolean;
  crossEngine: boolean;
}

export interface OrchestratorPlan {
  background?: boolean;
  taskId?: string | null;
  leadRunId?: string;
  preflightIssues?: Array<{
    stepId?: string | null;
    reason: "lead_assignee" | "engine_unavailable" | "read_only_unsupported" | "assignee_read_only"
      | "no_independent_verifier" | "no_independent_verification_step";
  }>;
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
  headCommitAtApproval?: string | null;
  diffFingerprintAtApproval?: string | null;
  totalDispatches?: number;
  createdAt: string;
  updatedAt: string;
}

export interface ResumePlanPreparation {
  plan: OrchestratorPlan;
  currentHeadCommit: string | null;
  currentDiffFingerprint: string;
  workspaceDrifted: boolean;
  requiresReapproval: boolean;
  staleStepIds: string[];
  revertedWriteStepIds: string[];
  checkpointPrompt: string;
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
  taskRevision?: number | null;
  taskId?: string | null;
  leadRunId?: string;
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
    | "verdict_recorded"
    | "verdict_rejected";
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
  planVersion?: number;
  stepId?: string | null;
  targetRoleId?: string | null;
  targetRoleLabel?: string | null;
  targetTool?: AgentNativeTool | null;
  mode?: StepExecutionMode | null;
  title?: string | null;
  goal?: string | null;
  status?: string | null;
  background?: boolean;
  testExitCode?: number;
  crossEngine?: boolean | null;
  contractViolation?: boolean | null;
  violationReason?: string | null;
  headCommit?: string | null;
  beforeFingerprint?: string | null;
  afterFingerprint?: string | null;
  dirtyFilesDelta?: string[] | null;
  artifact?: OrchestratorArtifact | null;
  providerSessionId?: string | null;
  verdict?: "accepted" | "needs_changes" | "blocked" | null;
  summary?: string | null;
  verifiedCriteria?: VerifiedCriterion[] | null;
  objectiveChecksPassed?: boolean | null;
  gateFailures?: string[] | null;
}

export interface AgentCliTurnEvent {
  requestId: string;
  kind: "session" | "delta" | "thinking" | "tool" | "image" | "done" | "error";
  text?: string | null;
  toolName?: string | null;
  toolActivity?: Omit<AgentToolActivity, "label">;
  providerSessionId?: string | null;
}

export interface ProjectContextTurnBinding {
  taskMaterialDigest: string;
  policyRevision: number;
  paths: string[];
}

export interface RunAgentCliTurnInput {
  taskBinding?: { repoKey: string; id: string; revision: number; deviceWorktreePath: string; projectPath: string };
  discussionOnly?: boolean;
  discussionRepo?: string;
  proposalStage?: boolean;
  handoffId?: string;
  projectMemoryRepoKey?: string;
  projectContextBinding?: ProjectContextTurnBinding;
  localSessionId?: string;
  runtimeRoleId?: string;
  codexAppServerRunId?: string;
  nativeSession?: NativeSessionExecution;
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
  hasStaticDbContext?: boolean;
  allowDynamicDbTools?: boolean;
  allowFullSchemaDbMcp?: boolean;
  selectedDbTableKeys?: string[];
  enableBrowserMcp?: boolean;
  browserMcpMode?: "observe_only" | "interactive";
  defaultPreviewUrl?: string | null;
  browserProfileMode?: "ephemeral" | "project";
  browserRepoKey?: string | null;
  browserBinaryPath?: string | null;
}

export interface NativeSessionExecution {
  projectPath: string;
  localSessionId: string;
}

export interface AgentCliTurnResult {
  nativePromptDigest?: string;
  requestId: string;
  providerSessionId: string | null;
  content: string;
  thinkingText?: string | null;
  toolsUsed?: string[] | null;
  toolActivities?: AgentToolActivity[];
  exitCode: number | null;
  completedAt: string;
  nativeTurnId?: string;
  nativeMessages?: CodexNativeMessage[];
  nativeApprovals?: CodexNativeApproval[];
}

export type CodexAppServerTurnEvent = { requestId: string } & (
  | { kind: "started"; turnId: string }
  | { kind: "message"; item: CodexNativeMessage }
  | { kind: "approval"; approval: CodexNativeApproval }
);

export async function listenCodexAppServerTurnEvents(
  handler: (event: CodexAppServerTurnEvent) => void,
): Promise<UnlistenFn> {
  if (!isDesktopRecordStoreAvailable()) return () => undefined;
  try {
    return await listen<CodexAppServerTurnEvent>("codex-app-server-turn-event", (event) => handler(event.payload));
  } catch {
    return () => undefined;
  }
}

export function respondCodexNativeApproval(requestId: string, approvalId: string, approved: boolean): Promise<boolean> {
  return invoke<boolean>("respond_codex_native_approval", { requestId, approvalId, approved });
}

// Render the first text fragment immediately. Coalesce bursts within a frame,
// flushing before tool/terminal events so ordering and per-request isolation hold.
export function bufferAgentText(deliver: (event: AgentCliTurnEvent) => void) {
  const bursts = new Map<string, { text: string; timer: ReturnType<typeof setTimeout> }>();
  function flush(requestId: string) {
    const block = bursts.get(requestId);
    if (!block) return;
    bursts.delete(requestId);
    clearTimeout(block.timer);
    if (block.text) deliver({ requestId, kind: "delta", text: block.text });
  }
  return {
    accept(event: AgentCliTurnEvent) {
      const { requestId } = event;
      if (event.kind !== "delta" || !event.text) {
        flush(requestId);
        deliver(event);
        return;
      }
      const block = bursts.get(requestId);
      if (!block) {
        bursts.set(requestId, { text: "", timer: setTimeout(() => flush(requestId), 16) });
        deliver(event);
        return;
      }
      block.text += event.text;
      if (block.text.length >= 8192) flush(requestId);
    },
    dispose() {
      for (const block of bursts.values()) clearTimeout(block.timer);
      bursts.clear();
    },
  };
}

export async function listenAgentCliTurnEvents(
  handler: (event: AgentCliTurnEvent) => void,
): Promise<UnlistenFn> {
  if (!isDesktopRecordStoreAvailable()) {
    return () => undefined;
  }
  try {
    const stream = bufferAgentText(handler);
    const stop = await listen<AgentCliTurnEvent>("agent-cli-turn-event", event => stream.accept(event.payload));
    return () => {
      stop();
      stream.dispose();
    };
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

/** Only after a new conversation is saved. Never pass a prompt, resume ID or attached tools. */
export function prepareAgentChat(projectRoot: string, localSessionId: string, requestId: string,
  tool: AgentNativeTool, runtime: Pick<RunAgentCliTurnInput, "model" | "reasoningEffort" | "fastMode" | "cliSandbox">,
  interactive = false) {
  if (!isDesktopRecordStoreAvailable()) return;
  void invoke("prepare_agent_chat", { projectRoot, localSessionId, requestId, tool, runtime, interactive })
    .catch(() => undefined); // The foreground launch validates independently and handles errors.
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

export function listAgentOrchestratorPlans(
  repoKey?: string | null,
): Promise<OrchestratorPlan[]> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.resolve([]);
  }
  return invoke<OrchestratorPlan[]>("list_agent_orchestrator_plans", {
    repoKey: repoKey ?? null,
  });
}

export function countInterruptedAgentPlans(
  repoKey?: string | null,
): Promise<number> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.resolve(0);
  }
  return invoke<number>("count_interrupted_agent_plans", {
    repoKey: repoKey ?? null,
  });
}

export function prepareResumeAgentOrchestratorPlan(
  planId: string,
  resetRevertedWrites = false,
): Promise<ResumePlanPreparation> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(
      new Error("desktop_only::Plan checkpoint recovery requires the Nodal Studio desktop app."),
    );
  }
  return invoke<ResumePlanPreparation>("prepare_resume_agent_orchestrator_plan", {
    planId,
    resetRevertedWrites,
  });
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
  conversation?: { projectPath: string; localSessionId: string },
): Promise<string> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(
      new Error("desktop_only::Local image previews require the Nodal Studio desktop app."),
    );
  }
  return invoke<string>("read_agent_preview_image", { worktreePath, imagePath, conversation });
}

export interface ManagedWorktreeHygieneEntry {
  name: string;
  path: string;
  branch: string | null;
  headSha?: string | null;
  exists: boolean;
  dirtyFiles: number;
  untrackedFiles: number;
  unpushedCommits: number;
  activeCliSessions: number;
  activeTerminalSessions: number;
  safeToClean: boolean;
  needsAttention: boolean;
  blockReasons: string[];
}

export interface ManagedWorktreeHygieneSummary {
  repoRoot: string;
  managedRoot: string;
  entries: ManagedWorktreeHygieneEntry[];
  cleanableCount: number;
  warningCount: number;
}

export function listManagedWorktreeHygiene(
  repoPath: string,
): Promise<ManagedWorktreeHygieneSummary> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.resolve({
      repoRoot: repoPath,
      managedRoot: "",
      entries: [],
      cleanableCount: 0,
      warningCount: 0,
    });
  }
  return invoke<ManagedWorktreeHygieneSummary>("list_managed_worktree_hygiene", { repoPath });
}

export function cleanupManagedWorktree(
  repoPath: string,
  worktreePath: string,
  force = false,
): Promise<void> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(
      new Error("desktop_only::Managed worktree cleanup requires the Nodal Studio desktop app."),
    );
  }
  return invoke<void>("cleanup_managed_worktree", { repoPath, worktreePath, force });
}

export function preserveManagedWorktreeHead(
  repoPath: string,
  worktreePath: string,
  expectedHead: string,
): Promise<string> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(
      new Error("desktop_only::Managed worktree preservation requires the Nodal Studio desktop app."),
    );
  }
  return invoke<string>("preserve_managed_worktree_head", { repoPath, worktreePath, expectedHead });
}

export interface WorktreeBootstrapSummary {
  configSources: string[];
  copiedFiles: string[];
  symlinkedPaths: string[];
  skipped: string[];
  warnings: string[];
}

export interface WorktreeBootstrapConfigPreview {
  configSources: string[];
  copyPatterns: string[];
  symlinkPaths: string[];
  warnings: string[];
}

export function inspectWorktreeBootstrapConfig(
  repoPath: string,
): Promise<WorktreeBootstrapConfigPreview> {
  if (!isDesktopRecordStoreAvailable() || !repoPath.trim()) {
    return Promise.resolve({
      configSources: [],
      copyPatterns: [],
      symlinkPaths: [],
      warnings: [],
    });
  }
  return invoke<WorktreeBootstrapConfigPreview>("inspect_worktree_bootstrap_config", { repoPath });
}

export interface CompareCandidateSpec {
  id: string;
  label: string;
  branchSuffix: string;
}

export interface CreateCompareWorktreesInput {
  repoPath: string;
  runSlug: string;
  baseRef?: string | null;
  candidates: CompareCandidateSpec[];
}

export interface CompareCandidateWorktree {
  id: string;
  label: string;
  path: string;
  name: string;
  branch: string | null;
  head: string | null;
  reused: boolean;
  bootstrap?: WorktreeBootstrapSummary | null;
}

export interface CompareWorktreesResult {
  repoRoot: string;
  baseCommitSha: string;
  baseBranch: string | null;
  candidates: CompareCandidateWorktree[];
}

export interface CompareDiffFileStat {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface CompareWorktreeDiffEntry {
  worktreePath: string;
  exists: boolean;
  branch: string | null;
  headCommit: string | null;
  commitsAhead: number;
  changedFiles: number;
  additions: number;
  deletions: number;
  files: CompareDiffFileStat[];
  activeCliSessions: number;
  activeTerminalSessions: number;
  safeToClean: boolean;
  error?: string | null;
}

export function createCompareWorktrees(
  input: CreateCompareWorktreesInput,
): Promise<CompareWorktreesResult> {
  if (!isDesktopRecordStoreAvailable()) {
    return Promise.reject(
      new Error("desktop_only::Parallel compare worktrees require the Nodal Studio desktop app."),
    );
  }
  return invoke<CompareWorktreesResult>("create_compare_worktrees", { input });
}

export function inspectCompareWorktreesDiff(
  repoPath: string,
  baseCommitSha: string,
  worktreePaths: string[],
): Promise<CompareWorktreeDiffEntry[]> {
  if (!isDesktopRecordStoreAvailable() || !repoPath.trim() || !baseCommitSha.trim() || worktreePaths.length === 0) {
    return Promise.resolve([]);
  }
  return invoke<CompareWorktreeDiffEntry[]>("inspect_compare_worktrees_diff", {
    repoPath,
    baseCommitSha,
    worktreePaths,
  });
}
