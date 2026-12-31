import type { ObjectKey, OperationType, RiskLevel } from "./types";
export interface ChangeReviewItem {
  operationType?: OperationType;
  risk?: RiskLevel;
  key: string; kind: string; title: string; object: ObjectKey | null; reason: string;
  before: unknown; after: unknown; evidence: string; status: string; note: string; actions: string[];
}
export interface ChangeReviewEvent { id: string; at: string; action: string; item: ChangeReviewItem | null; text: string; items?: ChangeReviewItem[]; restorable?: boolean }
export interface ChangeReviewSummary { target: string; pendingCount: number }
export type StructureRiskSummary = Record<RiskLevel, number>;
export interface CompletedComparison {
  beforeSnapshotId: string;
  afterSnapshotId: string;
  beforeAt: string;
  afterAt: string;
  structureRiskSummary: StructureRiskSummary;
}

export interface ChangeReviewWorkspace {
  structureRiskSummary?: StructureRiskSummary;
  pendingStructureRiskSummary?: StructureRiskSummary;
  completedComparison?: CompletedComparison | null;
  blockedCoverage?: boolean;
  sourceId: string; roundId: string | null; baseline: string | null; target: string;
  baselineAt: string | null; targetAt: string; revision: string; initialized: boolean;
  pendingCount: number; impactCount: number; structureCount: number; total: number; nextCursor: string | null;
  completed: boolean; identityChanged: boolean; items: ChangeReviewItem[]; events: ChangeReviewEvent[]; coverage: string;
}
export interface ChangeReviewRequest {
  sourceId: string; revision: string; preparedAt: string; operationId: string; action: string; itemKey: string | null; itemKeys?: string[]; text: string | null;
}

export interface ChangeReviewQuery {
  risk?: RiskLevel;
  status?: "pending" | "deferred";
  view?: string; search?: string; itemKey?: string; cursor?: string | null; limit?: number;
}
