import { invoke } from "./desktop-invoke";

export type VerdictStatus =
  | "not_required"
  | "unconfigured"
  | "not_run"
  | "unavailable"
  | "failed"
  | "passed"
  | "expired";

export type CriterionMethod =
  | "code_review"
  | "automated_test"
  | "runtime_interaction"
  | "performance_sample"
  | "human_experience";

export type CriterionOwner =
  | "reviewer"
  | "test_runner"
  | "browser_runner"
  | "user"
  | "external";

export type ApplicableBuild = "any" | "candidate" | "real_device";

export interface DimensionVerdict {
  dimension:
    | "implementation"
    | "independent_review"
    | "project_tests"
    | "runtime_verification"
    | "human_experience";
  status: VerdictStatus;
  summary: string;
  reasons: string[];
  evidenceIds: string[];
}

export interface CriterionEvidenceSummary {
  id: string;
  evidenceType: string;
  sourceKind: string;
  adapter: string | null;
  status: string;
  originRole: string;
  fingerprint: string | null;
  buildId: string | null;
  artifactIds: string[];
  summary: string;
  createdAtMs: number;
}

export interface CriterionVerdict {
  criterionId: string;
  definitionDigest: string;
  displayOrder: number;
  statement: string;
  method: CriterionMethod;
  owner: CriterionOwner;
  applicableBuild: ApplicableBuild;
  requiredEvidenceTypes: string[];
  status: VerdictStatus;
  missingEvidenceTypes: string[];
  failureReasons: string[];
  evidence: CriterionEvidenceSummary[];
  canRetest: boolean;
}

export interface UnifiedDeliveryVerdict {
  schemaVersion: number;
  repoKey: string;
  taskId: string;
  taskRevision: number;
  planId: string;
  planVersion: number;
  currentHeadCommit: string | null;
  currentFingerprint: string;
  overallStatus: VerdictStatus;
  dimensions: DimensionVerdict[];
  criteria: CriterionVerdict[];
  blockingReasons: string[];
  legacyRecordNeedsReverification: boolean;
  canAutoArchive: boolean;
  canWritebackDocs: boolean;
  canCreatePr: boolean;
  canAdvanceMilestone: boolean;
  verdictDigest: string;
}

export interface StoredTaskArchiveState {
  repoKey: string;
  taskId: string;
  status: "active" | "archived" | "kept_open";
  reason: string;
  replacementTaskId: string | null;
  replacementPlanId: string | null;
  replacementPlanVersion: number | null;
  replacementFingerprint: string | null;
  verdictDigest: string | null;
  updatedAtMs: number;
}

export interface ArchiveEvaluation {
  originalTaskId: string;
  replacementTaskId: string | null;
  eligible: boolean;
  blockingReasons: string[];
  verdictDigest: string | null;
  replacementFingerprint: string | null;
  currentState: StoredTaskArchiveState | null;
}

export interface ExpectedCriterionDigest {
  criterionId: string;
  definitionDigest: string;
}

export interface DocsWritebackGateResult {
  allowed: boolean;
  blockingReasons: string[];
  verifiedCriterionIds: string[];
  currentFingerprint: string;
  verdictDigest: string;
  verdict: UnifiedDeliveryVerdict;
}

export interface PrReadinessGateResult {
  allowed: boolean;
  blockingReasons: string[];
  headSha: string | null;
  currentFingerprint: string;
  verdictDigest: string;
  verdict: UnifiedDeliveryVerdict;
}

export interface RetestRequestResult {
  accepted: boolean;
  action?: "requeued" | "requires_replan" | "record_human_feedback";
  planId: string;
  planVersion: number;
  criterionId: string;
  targetStepId?: string | null;
  message: string;
}

export interface ControlledArtifactInspection {
  id: string;
  kind: string;
  mimeType: string;
  fileName: string;
  byteSize: number;
  sha256: string;
  previewText: string | null;
  imageDataUrl: string | null;
}

export type DeliveryReportKind =
  | "project_overview_roadmap"
  | "task_brief"
  | "dev_report"
  | "review_report"
  | "delivery_report";

export interface StoredDeliveryReport {
  id: string;
  repoKey: string;
  reportKind: DeliveryReportKind | "external_claim";
  scopeId: string;
  revision: number;
  title: string;
  language: string;
  contentMarkdown: string;
  contentDigest: string;
  metadataJson: string;
  evidenceIdsJson: string;
  referencedPlanIdsJson: string;
  referencedArtifactIdsJson: string;
  sourceOrigin: "native_generated" | "external_imported";
  externalVerified: boolean;
  archived: boolean;
  exportPath: string | null;
  exportDigest: string | null;
  exportVersion: number;
  exportedAtMs: number | null;
  createdAtMs: number;
}

export interface ExportFirstChange {
  line: number;
  expectedLine: string;
  diskLine: string;
}

export interface ExportReportResult {
  exported: boolean;
  conflict: boolean;
  relativePath: string;
  writtenDigest: string | null;
  diskDigest: string | null;
  firstChange: ExportFirstChange | null;
  exportVersion: number;
  worktreeBaselineChanged: boolean;
  newWorktreeFingerprint: string | null;
  report: StoredDeliveryReport;
}

export interface ExternalEvidenceCheck {
  path: string;
  declaredSha256: string | null;
  actualSha256: string | null;
  status: "matched_unverified" | "digest_mismatch" | "missing_file" | "unsafe_path";
  detail: string;
}

export interface ImportedExternalClaimResult {
  report: StoredDeliveryReport;
  status: "external_unverified";
  integrityIssues: string[];
  evidenceChecks: ExternalEvidenceCheck[];
}

export type FeedbackVerdict = "accepted" | "needs_adjustment" | "not_tested";

export interface ProductFeedbackAspectInput {
  criterionId?: string | null;
  criterionDigest?: string | null;
  aspect: string;
  verdict: FeedbackVerdict;
  note: string;
  preserveBehavior?: boolean;
  createDefectTodo?: boolean;
  scopePath?: string | null;
}

export interface StoredProductFeedback {
  id: string;
  repoKey: string;
  taskId: string;
  taskRevision: number;
  planId: string | null;
  planVersion: number | null;
  milestoneId: string | null;
  buildId: string;
  buildDigest: string;
  headCommit: string | null;
  criterionId: string | null;
  criterionDigest: string | null;
  aspect: string;
  verdict: FeedbackVerdict;
  note: string;
  preserveBehavior: boolean;
  linkedDecisionId: string | null;
  linkedDefectTaskId: string | null;
  evidenceId: string | null;
  createdAtMs: number;
}

export interface RecordedFeedbackOutcome {
  feedback: StoredProductFeedback;
  linkedDecisionId: string | null;
  linkedDefectTaskId: string | null;
  evidenceId: string | null;
}

export function canonicalTaskBuildId(
  planId: string,
  planVersion: number,
  buildDigest: string,
): string {
  return `${planId}@v${planVersion}:${buildDigest.trim().slice(0, 12)}`;
}

/**
 * Splits a multi-aspect natural-language user experience note into structured
 * build-bound feedback aspects (preserving accepted behaviors vs adjustment requests).
 */
export function splitFeedbackAspects(
  rawNote: string,
  defaultVerdict: FeedbackVerdict = "needs_adjustment",
  criterionId?: string | null,
  criterionDigest?: string | null,
): ProductFeedbackAspectInput[] {
  const segments = rawNote
    .split(/(?:[\n;；]+|(?:但是|不过|但|however|but)\s*)/i)
    .map(part => part.trim())
    .filter(Boolean);
  if (!segments.length) return [];
  return segments.map((segment, idx) => {
    const lower = segment.toLowerCase();
    const isPreserve = /(保留|挺好|很好|不错|自然|满意|keep|preserve|looks good|feels good|works well)/i.test(segment);
    const isAdjust = /(需要调整|太慢|太快|卡顿|偏移|修复|改一下|不对|问题|adjust|slow|fast|lag|bug|fix|broken|issue)/i.test(lower);
    const isNotTested = /(未测|没测|暂未|not tested|skipped|untested)/i.test(lower);
    const verdict: FeedbackVerdict = isNotTested
      ? "not_tested"
      : isAdjust
        ? "needs_adjustment"
        : isPreserve
          ? "accepted"
          : defaultVerdict;
    const aspectLabel = segment.split(/[:：,，]/)[0]?.trim().slice(0, 32) || `aspect-${idx + 1}`;
    return {
      criterionId: criterionId ?? null,
      criterionDigest: criterionDigest ?? null,
      aspect: aspectLabel,
      verdict,
      note: segment,
      preserveBehavior: verdict === "accepted" && isPreserve,
      createDefectTodo: verdict === "needs_adjustment",
    };
  });
}

export function getAgentDeliveryVerdict(
  projectPath: string,
  repoKey: string,
  taskId: string,
): Promise<UnifiedDeliveryVerdict | null> {
  return invoke("get_agent_delivery_verdict", { projectPath, repoKey, taskId });
}

export function evaluateAgentTaskArchive(
  projectPath: string,
  repoKey: string,
  originalTaskId: string,
  replacementTaskId?: string | null,
): Promise<ArchiveEvaluation> {
  return invoke("evaluate_agent_task_archive", {
    projectPath,
    repoKey,
    originalTaskId,
    replacementTaskId: replacementTaskId ?? null,
  });
}

export function saveAgentTaskArchiveChoice(
  projectPath: string,
  repoKey: string,
  taskId: string,
  choice: "archive" | "keep_open" | "restore",
  replacementTaskId?: string | null,
  expectedVerdictDigest?: string | null,
): Promise<StoredTaskArchiveState> {
  return invoke("save_agent_task_archive_choice", {
    projectPath,
    repoKey,
    taskId,
    choice,
    replacementTaskId: replacementTaskId ?? null,
    expectedVerdictDigest: expectedVerdictDigest ?? null,
  });
}

export function listAgentTaskArchiveStates(
  projectPath: string,
  repoKey: string,
): Promise<StoredTaskArchiveState[]> {
  return invoke("list_agent_task_archive_states", { projectPath, repoKey });
}

export function verifyAgentDocsWriteback(
  projectPath: string,
  repoKey: string,
  taskId: string,
  expectedCriteria: ExpectedCriterionDigest[],
  expectedFingerprint?: string | null,
): Promise<DocsWritebackGateResult> {
  return invoke("verify_agent_docs_writeback", {
    projectPath,
    repoKey,
    taskId,
    expectedCriteria,
    expectedFingerprint: expectedFingerprint ?? null,
  });
}

export function verifyAgentPrReadiness(
  projectPath: string,
  repoKey: string,
  taskId: string,
  expectedHeadSha?: string | null,
  expectedFingerprint?: string | null,
): Promise<PrReadinessGateResult> {
  return invoke("verify_agent_pr_readiness", {
    projectPath,
    repoKey,
    taskId,
    expectedHeadSha: expectedHeadSha ?? null,
    expectedFingerprint: expectedFingerprint ?? null,
  });
}

export function retestAgentCriterion(
  projectPath: string,
  repoKey: string,
  taskId: string,
  criterionId: string,
): Promise<RetestRequestResult> {
  return invoke("retest_agent_criterion", { projectPath, repoKey, taskId, criterionId });
}

export function inspectAgentControlledArtifact(
  projectPath: string,
  repoKey: string,
  artifactId: string,
): Promise<ControlledArtifactInspection> {
  return invoke("inspect_agent_controlled_artifact", { projectPath, repoKey, artifactId });
}

export function generateAgentDeliveryReport(input: {
  projectPath: string;
  repoKey: string;
  reportKind: DeliveryReportKind;
  scopeId: string;
  language?: "zh-CN" | "en" | null;
  milestoneId?: string | null;
}): Promise<StoredDeliveryReport> {
  return invoke("generate_agent_delivery_report", { input });
}

export function listAgentDeliveryReports(
  projectPath: string,
  repoKey: string,
  options?: { scopeId?: string | null; reportKind?: string | null; includeArchived?: boolean },
): Promise<StoredDeliveryReport[]> {
  return invoke("list_agent_delivery_reports", {
    projectPath,
    repoKey,
    scopeId: options?.scopeId ?? null,
    reportKind: options?.reportKind ?? null,
    includeArchived: options?.includeArchived ?? false,
  });
}

export function archiveAgentDeliveryReport(
  projectPath: string,
  repoKey: string,
  reportId: string,
  archived: boolean,
): Promise<boolean> {
  return invoke("archive_agent_delivery_report", { projectPath, repoKey, reportId, archived });
}

export function exportAgentDeliveryReport(input: {
  projectPath: string;
  repoKey: string;
  reportId: string;
  relativePath: string;
  expectedDiskDigest?: string | null;
  asRevisionedPath?: boolean;
  activeWorktreePath?: string | null;
}): Promise<ExportReportResult> {
  return invoke("export_agent_delivery_report", {
    projectPath: input.projectPath,
    repoKey: input.repoKey,
    reportId: input.reportId,
    relativePath: input.relativePath,
    expectedDiskDigest: input.expectedDiskDigest ?? null,
    asRevisionedPath: input.asRevisionedPath ?? false,
    activeWorktreePath: input.activeWorktreePath ?? null,
  });
}

export function importExternalDeliveryClaim(input: {
  projectPath: string;
  repoKey: string;
  scopeId: string;
  relativePath: string;
  declaredEvidenceFiles?: { path: string; sha256?: string | null }[];
}): Promise<ImportedExternalClaimResult> {
  return invoke("import_external_delivery_claim", {
    projectPath: input.projectPath,
    repoKey: input.repoKey,
    scopeId: input.scopeId,
    relativePath: input.relativePath,
    declaredEvidenceFiles: input.declaredEvidenceFiles ?? null,
  });
}

export function recordAgentProductFeedback(input: {
  projectPath: string;
  repoKey: string;
  taskId: string;
  taskRevision?: number | null;
  planId?: string | null;
  planVersion?: number | null;
  milestoneId?: string | null;
  buildId: string;
  buildDigest: string;
  headCommit?: string | null;
  items: ProductFeedbackAspectInput[];
}): Promise<RecordedFeedbackOutcome[]> {
  return invoke("record_agent_product_feedback", { input });
}

export function listAgentProductFeedback(
  projectPath: string,
  repoKey: string,
  taskId: string,
  milestoneId?: string | null,
): Promise<StoredProductFeedback[]> {
  return invoke("list_agent_product_feedback", {
    projectPath,
    repoKey,
    taskId,
    milestoneId: milestoneId ?? null,
  });
}
