import type { DatabaseSnapshot, NodalStudioPlatform, SchemaChangeSet } from "../../platform";
import type { ChangeReviewWorkspace, StructureRiskSummary } from "../../platform/change-review-types";
import { runSchemaPreflight, type PreflightReport } from "../../preflight/schema-preflight";
import type { TaskSchemaComparison } from "../code-view/agents/agent-types";
import { capturedComparison, matchesSchemaEvidence } from "../agents/task-evidence";
import { buildModelMigrationEvidenceMarkdown } from "./github-evidence";

type Review = {
  kind: "review";
  platform: NodalStudioPlatform;
  sourceId: string;
  snapshot?: DatabaseSnapshot;
  data?: ChangeReviewWorkspace;
};

type History = {
  kind: "history";
  platform: NodalStudioPlatform;
  changeSet: SchemaChangeSet;
  before?: DatabaseSnapshot;
  snapshot: DatabaseSnapshot;
};

type Preflight = { kind: "preflight"; snapshot: DatabaseSnapshot; report?: PreflightReport };
export type EvidenceSource = Review | History | Preflight;

function pair(data: ChangeReviewWorkspace) {
  return data.completed ? data.completedComparison : {
    beforeSnapshotId: data.baseline, beforeAt: data.baselineAt, afterAt: data.targetAt,
    afterSnapshotId: data.target,
    structureRiskSummary: data.structureRiskSummary,
  };
}

export function unavailableReason(input: EvidenceSource) {
  if (input.kind === "preflight") return input.report ? null : "modelEvidence.unavailable";
  if (input.kind === "history") {
    return capturedComparison(input.changeSet, input.before, input.snapshot) ? null : "modelEvidence.baseline";
  }
  const { data, sourceId, snapshot } = input;
  if (data?.initialized !== true || typeof data.completed !== "boolean" || !data.baseline || !data.roundId || !data.baselineAt) return "modelEvidence.baseline";
  if (data.identityChanged !== false || data.coverage !== "observedMetadataOnly" || data.blockedCoverage !== false) {
    return "modelEvidence.coverage";
  }
  if (!snapshot || data.sourceId !== sourceId || snapshot.sourceId !== sourceId
    || data.target !== snapshot.id || !data.revision) return "modelEvidence.stale";
  const selected = pair(data);
  if (!selected?.beforeSnapshotId || selected.afterSnapshotId !== data.target
    || selected.beforeSnapshotId === selected.afterSnapshotId) {
    return data.completed ? "modelEvidence.completed" : "modelEvidence.baseline";
  }
  const summary = selected.structureRiskSummary;
  if (!summary || !risks.every(level => Number.isSafeInteger(summary[level]) && summary[level] >= 0)
    || !Number.isSafeInteger(data.pendingCount) || data.pendingCount < 0
    || (data.completed ? data.pendingCount !== 0 || data.baseline !== data.target
      : data.structureCount !== risks.reduce((sum, level) => sum + summary[level], 0))) return "modelEvidence.unavailable";
  if (!selected.beforeAt || !(Date.parse(selected.beforeAt) <= Date.parse(selected.afterAt))
    || Date.parse(data.targetAt) !== Date.parse(snapshot.capturedAt)
    || Date.parse(selected.afterAt) !== Date.parse(snapshot.capturedAt)
    || (data.completed && Date.parse(data.baselineAt) !== Date.parse(data.targetAt))) return "modelEvidence.stale";
  return null;
}

const risks = ["high", "medium", "low", "informational"] as const;
class Changed extends Error {}

function sameSummary(left?: StructureRiskSummary, right?: StructureRiskSummary) {
  return left && right && risks.every(risk => left[risk] === right[risk]);
}

// Stored comparisons can predate the current diff engine. Match the operations
// shown on screen, ignoring generated change-set ids and serialization order.
function sameOperations(shown: SchemaChangeSet, fresh: SchemaChangeSet) {
  if (shown.operations.length !== fresh.operations.length) return false;
  return shown.operations.every((op, index) => {
    const actual = fresh.operations[index];
    return op.operationType === actual.operationType && op.risk === actual.risk
      && op.object.kind === actual.object.kind && op.object.schema === actual.object.schema
      && op.object.name === actual.object.name && op.before === actual.before && op.after === actual.after;
  });
}

async function verifyReview(input: Review) {
  const latest = await input.platform.getChangeReview(input.sourceId, { limit: 1 });
  const expected = input.data && pair(input.data);
  const current = pair(latest);
  if (!expected || !current || unavailableReason({ ...input, data: latest })
    || latest.revision !== input.data?.revision || latest.roundId !== input.data.roundId
    || latest.completed !== input.data.completed || latest.pendingCount !== input.data.pendingCount
    || current.beforeAt !== expected.beforeAt || current.afterAt !== expected.afterAt
    || current.beforeSnapshotId !== expected.beforeSnapshotId
    || current.afterSnapshotId !== expected.afterSnapshotId
    || !sameSummary(current.structureRiskSummary, expected.structureRiskSummary)) throw new Changed();
}

export async function prepareEvidence(input: EvidenceSource) {
  const after = input.snapshot;
  if (!after || unavailableReason(input)) throw new Changed();
  if (input.kind === "preflight") {
    return {
      markdown: buildModelMigrationEvidenceMarkdown({
        dialect: input.report!.dialect, databaseVersion: after.database.version, preflightReport: input.report, after,
      }),
      comparison: null, changes: null, validate: async () => {},
    };
  }

  const { platform } = input;
  if (input.kind === "review") await verifyReview(input);
  const selected = input.kind === "review" ? pair(input.data!)! : input.changeSet;
  const beforeId = selected.beforeSnapshotId!;
  const afterId = selected.afterSnapshotId;
  const loadPair = () => Promise.all([platform.getSnapshot(beforeId), platform.getSnapshot(afterId)]);
  const [[before, target], changes] = await Promise.all([
    loadPair(),
    platform.compareSnapshots(beforeId, afterId),
  ]);
  const comparison = capturedComparison(changes, before, target);
  if (!comparison || comparison.sourceId !== after.sourceId || comparison.beforeId !== beforeId
    || comparison.afterId !== after.id || comparison.afterFingerprint !== after.fingerprint
    || target.capturedAt !== after.capturedAt
    || (input.kind === "history" && (comparison.beforeFingerprint !== input.before?.fingerprint
      || !sameSummary(input.changeSet.riskSummary, changes.riskSummary)
      || !sameOperations(input.changeSet, changes)))
    || (input.kind === "review" && !sameSummary(pair(input.data!)?.structureRiskSummary, changes.riskSummary))) {
    throw new Changed();
  }
  if (input.kind === "review") {
    if (Date.parse(pair(input.data!)!.beforeAt!) !== Date.parse(before.capturedAt)) throw new Changed();
    await verifyReview(input);
  }

  const preflightReport = runSchemaPreflight(target);
  const data = input.kind === "review" ? input.data : undefined;
  const markdown = buildModelMigrationEvidenceMarkdown({
    dialect: preflightReport.dialect, databaseVersion: target.database.version,
    before, after: target, changeSet: changes, preflightReport,
    review: data ? { completed: data.completed, pending: data.pendingCount } : undefined,
  });
  // The dialog can stay open through a refresh or snapshot retention pass.
  async function validate() {
    const fresh = await platform.compareSnapshots(beforeId, afterId);
    const [start, end] = await loadPair();
    if (!capturedComparison(fresh, start, end) || start.sourceId !== before.sourceId
      || start.id !== before.id || end.id !== target.id
      || start.capturedAt !== before.capturedAt || end.capturedAt !== target.capturedAt
      || start.fingerprint !== before.fingerprint || end.fingerprint !== target.fingerprint
      || !sameOperations(fresh, changes) || !sameSummary(fresh.riskSummary, changes.riskSummary)) throw new Changed();
    if (input.kind === "review") await verifyReview(input);
  }
  const origin: TaskSchemaComparison["origin"] = data
    ? { kind: "review", revision: data.revision, roundId: data.roundId!, completed: data.completed }
    : { kind: "history" };
  return { markdown, changes, comparison: { ...comparison, origin }, validate };
}

export const evidenceError = (error: unknown) =>
  error instanceof Changed ? "modelEvidence.stale" : "modelEvidence.unavailable";

/** Reconstruct only from the original immutable captures and the current diff
 * engine. A legacy task with no recorded provenance cannot gain a new claim. */
export async function confirmRecordedComparison(
  platform: NodalStudioPlatform, recorded: TaskSchemaComparison,
  before: DatabaseSnapshot, after: DatabaseSnapshot, markdown: string,
): Promise<boolean> {
  const origin = recorded.origin;
  if (!origin || (origin.kind !== "review" && origin.kind !== "history")) return false;
  const sourceId = recorded.sourceId;
  const data = origin.kind === "review" ? await platform.getChangeReview(sourceId, { limit: 1 }) : undefined;
  if (origin.kind === "review") {
    if (!data || data.revision !== origin.revision || data.roundId !== origin.roundId || data.completed !== origin.completed) return false;
    const expected = pair(data);
    const input: Review = { kind: "review", sourceId, data, platform, snapshot: after };
    if (unavailableReason(input) || !expected || expected.beforeSnapshotId !== before.id
      || expected.afterSnapshotId !== after.id || Date.parse(expected.beforeAt!) !== Date.parse(before.capturedAt)) return false;
  }
  const changes = await platform.compareSnapshots(before.id, after.id);
  if (changes.beforeSnapshotId !== before.id || changes.afterSnapshotId !== after.id) return false;
  // A retention pass can run while compareSnapshots is in flight.
  const [start, end] = await Promise.all([platform.getSnapshot(before.id), platform.getSnapshot(after.id)]);
  if (!matchesSchemaEvidence(recorded, start, end) || start.capturedAt !== before.capturedAt
    || end.capturedAt !== after.capturedAt) return false;
  if (data) {
    if (!sameSummary(pair(data)?.structureRiskSummary, changes.riskSummary)) return false;
    await verifyReview({ kind: "review", sourceId, data, platform, snapshot: after });
  }
  const preflightReport = runSchemaPreflight(after);
  return markdown === buildModelMigrationEvidenceMarkdown({
    dialect: preflightReport.dialect, databaseVersion: after.database.version,
    before, after, changeSet: changes, preflightReport,
    review: data ? { completed: data.completed, pending: data.pendingCount } : undefined,
  });
}
