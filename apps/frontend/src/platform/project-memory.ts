import { invoke } from "./desktop-invoke";

export const PROJECT_MEMORY_KINDS = ["decision", "constraint", "convention", "pointer"] as const;
export type ProjectMemoryKind = typeof PROJECT_MEMORY_KINDS[number];

export const PROJECT_MEMORY_SOURCE_KINDS = [
  "session",
  "discussion",
  "document",
  "verification",
  "manual",
] as const;
export type ProjectMemorySourceKind = typeof PROJECT_MEMORY_SOURCE_KINDS[number];

export const PROJECT_MEMORY_ORIGIN_KINDS = [
  "user_decision",
  "verified_result",
  "model_suggestion",
] as const;
export type ProjectMemoryOriginKind = typeof PROJECT_MEMORY_ORIGIN_KINDS[number];

export const PROJECT_MEMORY_VERIFICATION_STATUSES = [
  "verified",
  "needs_review",
  "missing",
] as const;
export type ProjectMemoryVerificationStatus = typeof PROJECT_MEMORY_VERIFICATION_STATUSES[number];

export const PROJECT_CONTEXT_PURPOSES = [
  "discussion",
  "proposal_draft",
  "proposal_review",
  "implementation",
  "code_review",
  "rework",
  "manual_handoff",
] as const;
export type ProjectContextPurpose = typeof PROJECT_CONTEXT_PURPOSES[number];

export const SHARING_REDACTION_LEVELS = ["strict", "standard"] as const;
export type SharingRedactionLevel = typeof SHARING_REDACTION_LEVELS[number];

export const SHARING_POLICY_ENGINES = [
  "codex",
  "claude_code",
  "antigravity",
  "opencode",
] as const;
export type SharingPolicyEngine = typeof SHARING_POLICY_ENGINES[number];

export interface ProjectMemoryEntry {
  id: string;
  kind: ProjectMemoryKind;
  text: string;
  scopePath: string;
  tags: string;
  sourceSessionId: string;
  sourceAvailable: boolean;
  status: "active" | "superseded" | "revoked";
  supersedesId: string | null;
  confirmedAt: number;
  sourceKind?: ProjectMemorySourceKind;
  sourceRef?: string;
  sourceDigest?: string | null;
  sourceLocator?: string | null;
  originKind?: ProjectMemoryOriginKind;
  verificationStatus?: ProjectMemoryVerificationStatus;
  verificationNote?: string | null;
  revision?: number;
  updatedAt?: number;
}

export interface SaveProjectMemoryInput {
  projectRoot: string;
  repoKey?: string;
  sourceSessionId?: string;
  sourceKind?: ProjectMemorySourceKind;
  sourceRef?: string;
  sourceDigest?: string;
  sourceLocator?: string;
  originKind?: ProjectMemoryOriginKind;
  kind: ProjectMemoryKind;
  text: string;
  scopePath: string;
  tags: string;
  supersedesId?: string;
  expectedRevision?: number;
}

export interface ProjectBrief {
  repoKey: string | null;
  goal: string;
  principles: string;
  scopeSummary: string;
  exclusions: string;
  revision: number;
  updatedAt: number;
}

export interface SaveProjectBriefInput {
  projectRoot: string;
  repoKey?: string;
  goal: string;
  principles: string;
  scopeSummary: string;
  exclusions: string;
  expectedRevision?: number;
}

export interface ProjectSharingPolicy {
  repoKey: string | null;
  allowedEngines: string[];
  redactionLevel: string;
  allowRawLogs: boolean;
  allowRawScreenshots: boolean;
  allowAbsolutePaths: boolean;
  allowProjectDocs: boolean;
  revision: number;
  updatedAt: number;
}

export interface SaveProjectSharingPolicyInput {
  projectRoot: string;
  repoKey?: string;
  allowedEngines: string[];
  redactionLevel: string;
  allowRawLogs?: boolean;
  allowRawScreenshots?: boolean;
  allowAbsolutePaths: boolean;
  allowProjectDocs: boolean;
  expectedRevision?: number;
}

export interface ContextGap {
  code: string;
  severity: "critical" | "advisory";
  sourceRef?: string;
  message: string;
  remediation?: string[];
}

export interface ContextSourceRef {
  id: string;
  kind: "brief" | "decision" | "document";
  scopePath: string;
  sourceRef: string;
  digest?: string;
  locator?: string;
}

export interface ResolvedDocumentItem {
  relativePath: string;
  scopePath: string;
  sha256: string;
  byteSize: number;
  readAt: number;
  locator: string;
  excerpt: string;
  truncated: boolean;
  injectionNeutralized: boolean;
}

export interface ResolvedProjectContext {
  repositoryId: string;
  repoKey?: string;
  purpose: ProjectContextPurpose;
  engine: string;
  contextDigest: string;
  taskMaterialDigest?: string;
  policyRevision: number;
  brief?: ProjectBrief | null;
  decisions: ProjectMemoryEntry[];
  needsReview: ProjectMemoryEntry[];
  candidates: ProjectMemoryEntry[];
  documents: ResolvedDocumentItem[];
  includedSources: ContextSourceRef[];
  missingSources: ContextGap[];
  staleSources: ContextGap[];
  restrictedSources: ContextGap[];
  gaps: ContextGap[];
  hasCriticalGaps: boolean;
  estimatedBytes: number;
  budgetBytes: number;
  sessionReusable: boolean;
  sessionInvalidationReason?: string;
  renderedPromptBlock: string;
  cacheHit: boolean;
}

export interface ResolveProjectContextInput {
  projectRoot: string;
  repoKey?: string;
  topic?: string;
  taskId?: string;
  taskRevision?: number;
  paths?: string[];
  purpose: ProjectContextPurpose;
  engine: string;
  budgetBytes?: number;
  localSessionId?: string;
  currentInstruction?: string;
  requiredConstraints?: string[];
}

export function isProjectContextDesktopAvailable(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function listProjectMemory(projectRoot: string) {
  return invoke<ProjectMemoryEntry[]>("list_agent_project_memory", { projectRoot });
}

export function saveProjectMemory(input: SaveProjectMemoryInput) {
  return invoke<ProjectMemoryEntry>("save_agent_project_memory", { input });
}

export function confirmProjectMemory(
  projectRoot: string,
  memoryId: string,
  expectedRevision?: number,
) {
  return invoke<ProjectMemoryEntry>("confirm_agent_project_memory", {
    projectRoot,
    memoryId,
    expectedRevision: expectedRevision ?? null,
  });
}

export function revokeProjectMemory(projectRoot: string, memoryId: string) {
  return invoke<void>("revoke_agent_project_memory", { projectRoot, memoryId });
}

export function getProjectBrief(projectRoot: string) {
  return invoke<ProjectBrief | null>("get_agent_project_brief", { projectRoot });
}

export function saveProjectBrief(input: SaveProjectBriefInput) {
  return invoke<ProjectBrief>("save_agent_project_brief", { input });
}

export function getProjectSharingPolicy(projectRoot: string) {
  return invoke<ProjectSharingPolicy>("get_agent_project_sharing_policy", { projectRoot });
}

export function saveProjectSharingPolicy(input: SaveProjectSharingPolicyInput) {
  return invoke<ProjectSharingPolicy>("save_agent_project_sharing_policy", { input });
}

export function resolveProjectContext(input: ResolveProjectContextInput) {
  return invoke<ResolvedProjectContext>("resolve_agent_project_context", { input });
}

/**
 * Resolves project context through the native shared resolver when running in the desktop runtime.
 * Returns null only when desktop IPC is absent (e.g. non-desktop unit test harness); native policy
 * or store errors are never swallowed.
 */
export async function tryResolveProjectContext(
  input: ResolveProjectContextInput,
): Promise<ResolvedProjectContext | null> {
  if (!isProjectContextDesktopAvailable()) return null;
  return resolveProjectContext(input);
}

// Same lexical component rules as commands/project_memory.rs.
function safeRelativePath(path: string) {
  return path.split("/").every(part => part && part !== "." && part !== ".."
    && !part.includes("\\") && !part.includes(":") && !part.includes("\0"));
}

const RELATIVE_PATH_TOKEN_RE = /(?:^|[\s"'`([{:：，,。；;])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+)(?=$|[\s"'`)\]}:：，,。；;])/gu;

/**
 * Extracts deduplicated, safe project-relative paths referenced in discussion or proposal text
 * so the native context resolver can scope directory rules and path-bound decisions accurately.
 */
export function extractFocusPathsFromTexts(texts: readonly string[]): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(RELATIVE_PATH_TOKEN_RE)) {
      const candidate = match[1]?.replace(/^\.\//, "").replace(/\/+$/, "");
      if (!candidate || candidate.length > 160 || candidate.startsWith("http")) continue;
      if (safeRelativePath(candidate)) {
        found.add(candidate);
        if (found.size >= 32) return [...found].sort();
      }
    }
  }
  return [...found].sort();
}

export function memoryApplies(entry: ProjectMemoryEntry, paths: readonly string[]): boolean {
  if (entry.status !== "active" || !entry.sourceAvailable) return false;
  if (entry.originKind === "model_suggestion") return false;
  if (entry.verificationStatus && entry.verificationStatus !== "verified") return false;
  const scope = entry.scopePath;
  return !scope || (safeRelativePath(scope) && paths.some(path =>
    safeRelativePath(path) && (path === scope || path.startsWith(scope + "/"))));
}
