import type { StaticMessageKey } from "../../i18n/messages";

export type TraceReferenceStatus =
  | "valid"
  | "historical"
  | "cross_project_blocked"
  | "missing";

export interface TraceReferenceValidation {
  status: TraceReferenceStatus;
  canNavigate: boolean;
  isHistorical: boolean;
  reasonKey: StaticMessageKey | null;
}

export interface ValidateTraceReferenceInput {
  currentRepoKey?: string | null;
  targetRepoKey?: string | null;
  sourceTaskId?: string | null;
  currentTaskId?: string | null;
  exists?: boolean;
  sourceRevision?: number | null;
  currentTaskRevision?: number | null;
  sourceVersion?: string | null;
  currentDocVersion?: string | null;
  dirty?: boolean;
}

/**
 * Validates Docs/Code/Report traceability links against current project, task, and revision/version.
 * Never permits cross-project or mismatched-task navigation or mutation side effects.
 */
export function validateTraceReference(
  input: ValidateTraceReferenceInput,
): TraceReferenceValidation {
  const currentRepo = input.currentRepoKey?.trim() ?? "";
  const targetRepo = input.targetRepoKey?.trim() ?? "";
  if (!currentRepo || !targetRepo || currentRepo !== targetRepo) {
    return {
      status: "cross_project_blocked",
      canNavigate: false,
      isHistorical: false,
      reasonKey: "leadUx.trace.crossProjectBlocked",
    };
  }
  const sourceTask = input.sourceTaskId?.trim() ?? "";
  const currentTask = input.currentTaskId?.trim() ?? "";
  if (sourceTask && currentTask && sourceTask !== currentTask) {
    return {
      status: "missing",
      canNavigate: false,
      isHistorical: true,
      reasonKey: "leadUx.trace.missingTarget",
    };
  }
  if (input.exists === false) {
    return {
      status: "missing",
      canNavigate: false,
      isHistorical: true,
      reasonKey: "leadUx.trace.missingTarget",
    };
  }
  const revisionDrifted =
    input.sourceRevision != null &&
    input.currentTaskRevision != null &&
    input.sourceRevision !== input.currentTaskRevision;
  const versionDrifted =
    Boolean(input.sourceVersion) &&
    Boolean(input.currentDocVersion) &&
    input.sourceVersion !== input.currentDocVersion;

  if (revisionDrifted || versionDrifted || input.dirty) {
    return {
      status: "historical",
      canNavigate: true,
      isHistorical: true,
      reasonKey: revisionDrifted
        ? "leadUx.trace.revisionChanged"
        : "leadUx.trace.documentChanged",
    };
  }

  return {
    status: "valid",
    canNavigate: true,
    isHistorical: false,
    reasonKey: null,
  };
}
