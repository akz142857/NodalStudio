import type {
  StoredDeliveryReport,
  UnifiedDeliveryVerdict,
} from "../../platform/delivery-evidence";

export interface DeliveryReportFreshnessContext {
  repoKey: string;
  taskId: string;
  verdict?: UnifiedDeliveryVerdict | null;
  buildDigest?: string | null;
  headCommit?: string | null;
}

interface ParsedDeliveryReportMetadata {
  schemaVersion?: number;
  reportKind?: string;
  scopeId?: string;
  verdictDigest?: string | null;
  headCommit?: string | null;
  fingerprint?: string | null;
  referencedPlanIds?: string[];
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (trimmed) result.push(trimmed);
  }
  return result;
}

function parseJsonStringArray(raw: string): string[] | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parseStringArray(parsed);
  } catch {
    return null;
  }
}

function asOptionalString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === "string" ? value.trim() : undefined;
}

function parseDeliveryReportMetadata(raw: string): ParsedDeliveryReportMetadata | null {
  const obj = parseJsonObject(raw);
  if (!obj) return null;
  const referencedPlanIds =
    obj.referencedPlanIds === undefined
      ? undefined
      : parseStringArray(obj.referencedPlanIds) ?? undefined;
  return {
    schemaVersion: typeof obj.schemaVersion === "number" ? obj.schemaVersion : undefined,
    reportKind: typeof obj.reportKind === "string" ? obj.reportKind.trim() : undefined,
    scopeId: typeof obj.scopeId === "string" ? obj.scopeId.trim() : undefined,
    verdictDigest: asOptionalString(obj.verdictDigest),
    headCommit: asOptionalString(obj.headCommit),
    fingerprint: asOptionalString(obj.fingerprint),
    referencedPlanIds,
  };
}

/**
 * Verifies whether a stored delivery report strictly matches the current authoritative build
 * (per `reports.rs` metadata schema). Never uses string `.includes()`, never compares report
 * `revision` against `verdict.taskRevision`, never accepts external/archived reports, and
 * never claims current when `verdict` or comparable build bindings are absent.
 */
export function isDeliveryReportCurrent(
  rep: StoredDeliveryReport,
  ctx: DeliveryReportFreshnessContext,
): boolean {
  if (rep.archived) return false;
  if (rep.sourceOrigin !== "native_generated") return false;
  if (rep.repoKey !== ctx.repoKey) return false;
  if (rep.scopeId !== ctx.taskId) return false;
  if (rep.reportKind === "project_overview_roadmap" || rep.reportKind === "external_claim") {
    return false;
  }

  const verdict = ctx.verdict;
  if (!verdict) return false;
  if (verdict.repoKey !== ctx.repoKey || verdict.taskId !== ctx.taskId) {
    return false;
  }

  const meta = parseDeliveryReportMetadata(rep.metadataJson);
  if (!meta) return false;
  if (meta.scopeId !== undefined && meta.scopeId !== ctx.taskId) return false;
  if (meta.reportKind !== undefined && meta.reportKind !== rep.reportKind) return false;

  const expectedVerdictDigest = verdict.verdictDigest.trim();
  const expectedFingerprint = (ctx.buildDigest ?? verdict.currentFingerprint ?? "").trim();
  const expectedHeadCommit = (ctx.headCommit ?? verdict.currentHeadCommit ?? "").trim();
  const expectedPlanId = verdict.planId.trim();

  const metaVerdictDigest = meta.verdictDigest ? meta.verdictDigest.trim() : "";
  const metaFingerprint = meta.fingerprint ? meta.fingerprint.trim() : "";
  const metaHeadCommit = meta.headCommit ? meta.headCommit.trim() : "";

  // Must carry at least one comparable build binding (verdictDigest or fingerprint);
  // milestone/overview or legacy reports without comparable build bindings are historical.
  if (!metaVerdictDigest && !metaFingerprint) {
    return false;
  }
  if (metaVerdictDigest && (!expectedVerdictDigest || metaVerdictDigest !== expectedVerdictDigest)) {
    return false;
  }
  if (metaFingerprint && (!expectedFingerprint || metaFingerprint !== expectedFingerprint)) {
    return false;
  }
  if (expectedVerdictDigest && !metaVerdictDigest) {
    return false;
  }
  if (expectedFingerprint && !metaFingerprint) {
    return false;
  }
  if (metaHeadCommit && (!expectedHeadCommit || metaHeadCommit !== expectedHeadCommit)) {
    return false;
  }
  if (expectedHeadCommit && !metaHeadCommit && meta.headCommit === null) {
    return false;
  }

  const referencedPlanIds = parseJsonStringArray(rep.referencedPlanIdsJson);
  if (expectedPlanId) {
    if (!referencedPlanIds || !referencedPlanIds.some((id) => id === expectedPlanId)) {
      return false;
    }
    if (
      meta.referencedPlanIds !== undefined &&
      !meta.referencedPlanIds.some((id) => id === expectedPlanId)
    ) {
      return false;
    }
  }

  return true;
}

function compareReportsNewestFirst(a: StoredDeliveryReport, b: StoredDeliveryReport): number {
  if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
  if (b.revision !== a.revision) return b.revision - a.revision;
  return b.id.localeCompare(a.id);
}

/**
 * Selects the primary report to open for a task, handling out-of-order lists:
 * 1. Newest strictly-current native report for this task/build
 * 2. Else newest non-archived native task report (flagged historical by `isDeliveryReportCurrent`)
 * 3. Else newest non-archived task report, else newest archived task report
 */
export function selectPrimaryDeliveryReport(
  reports: readonly StoredDeliveryReport[],
  ctx: DeliveryReportFreshnessContext,
): StoredDeliveryReport | null {
  const scoped = reports.filter((rep) => rep.repoKey === ctx.repoKey && rep.scopeId === ctx.taskId);
  if (scoped.length === 0) return null;

  const currentNative = scoped
    .filter((rep) => isDeliveryReportCurrent(rep, ctx))
    .sort(compareReportsNewestFirst);
  if (currentNative.length > 0) return currentNative[0];

  const activeNative = scoped
    .filter((rep) => !rep.archived && rep.sourceOrigin === "native_generated")
    .sort(compareReportsNewestFirst);
  if (activeNative.length > 0) return activeNative[0];

  const activeAny = scoped.filter((rep) => !rep.archived).sort(compareReportsNewestFirst);
  if (activeAny.length > 0) return activeAny[0];

  return [...scoped].sort(compareReportsNewestFirst)[0] ?? null;
}
