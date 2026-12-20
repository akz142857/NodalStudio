import type { StaticMessageKey } from "../../i18n/messages";

export type LeadErrorCategory =
  | "parent_repo_or_dirty"
  | "engine_unavailable"
  | "revision_conflict"
  | "tests_unconfigured_or_unrecognized"
  | "write_interrupted_or_residual"
  | "device_unavailable";

export type EngineUnavailableSubreason =
  | "not_installed"
  | "not_logged_in"
  | "model_unavailable"
  | "permission_denied"
  | "offline_or_blocked";

export type LeadRecoveryActionId =
  | "open_git_status"
  | "reselect_baseline"
  | "keep_readonly"
  | "check_connections"
  | "retry_check"
  | "review_alternative_assignment"
  | "compare_diff"
  | "update_plan"
  | "open_test_settings"
  | "inspect_report"
  | "reverify"
  | "inspect_checkout_diff"
  | "open_recovery_preview"
  | "replan"
  | "view_setup_guide"
  | "record_build_feedback";

export interface LeadRecoveryScenario {
  category: LeadErrorCategory;
  titleKey: StaticMessageKey;
  reasonKey: StaticMessageKey;
  detail?: string;
  subreason?: EngineUnavailableSubreason;
  affectedFiles?: readonly string[];
  allowBlindRetry: boolean;
  requiresExplicitApproval: boolean;
  actions: readonly LeadRecoveryActionId[];
}

export function buildParentRepoOrDirtyScenario(input: {
  issue?: string | null;
  dirtyFiles?: readonly string[];
}): LeadRecoveryScenario {
  const dirtyFiles = input.dirtyFiles ?? [];
  const detail = input.issue
    ? input.issue
    : dirtyFiles.length > 0
      ? dirtyFiles.slice(0, 5).join(", ")
      : undefined;
  return {
    category: "parent_repo_or_dirty",
    titleKey: "leadUx.error.parentOrDirty.title",
    reasonKey: "leadUx.error.parentOrDirty.reason",
    detail,
    affectedFiles: dirtyFiles,
    allowBlindRetry: false,
    requiresExplicitApproval: true,
    actions: ["open_git_status", "reselect_baseline", "keep_readonly"],
  };
}

export function classifyEngineUnavailableSubreason(rawError?: string | null): EngineUnavailableSubreason {
  const text = (rawError ?? "").toLowerCase();
  if (/not\s*installed|enoent|command not found|missing\s+cli|no\s+lead/.test(text)) {
    return "not_installed";
  }
  // Prioritize explicit HTTP status codes (403 vs 401) before generic keyword heuristics.
  if (/\b403\b/.test(text)) {
    return "permission_denied";
  }
  if (/\b401\b/.test(text)) {
    return "not_logged_in";
  }
  if (
    /\b(?:permission\s+denied|permission|forbidden|access\s+denied|authorization\s+denied|not\s+authorized|unauthorized|denied|not\s+allowed)\b/.test(
      text,
    )
  ) {
    return "permission_denied";
  }
  if (
    /\b(?:not\s+logged\s+in|login|log\s*in|unauthenticated|authentication\s+(?:required|failed|expired)|sign\s*in|token\s+expired)\b/.test(
      text,
    )
  ) {
    return "not_logged_in";
  }
  if (
    /model[_\s-]?unavailable|unsupported.*model|model\s+is\s+not\s+supported|unknown\s+model|model\s+not\s+found/.test(
      text,
    )
  ) {
    return "model_unavailable";
  }
  return "offline_or_blocked";
}

export function buildEngineUnavailableScenario(input: {
  rawError?: string | null;
  engineLabel?: string | null;
  subreason?: EngineUnavailableSubreason;
}): LeadRecoveryScenario {
  const subreason = input.subreason ?? classifyEngineUnavailableSubreason(input.rawError);
  const detailParts = [input.engineLabel, input.rawError].filter(
    (part): part is string => Boolean(part && part.trim()),
  );
  return {
    category: "engine_unavailable",
    titleKey: "leadUx.error.engineUnavailable.title",
    reasonKey: `leadUx.error.engineUnavailable.subreason.${subreason}`,
    detail: detailParts.length > 0 ? detailParts.join(" · ") : undefined,
    subreason,
    allowBlindRetry: false,
    requiresExplicitApproval: true,
    actions: ["check_connections", "retry_check", "review_alternative_assignment"],
  };
}

export function buildRevisionConflictScenario(input: {
  detail?: string | null;
}): LeadRecoveryScenario {
  return {
    category: "revision_conflict",
    titleKey: "leadUx.error.revisionConflict.title",
    reasonKey: "leadUx.error.revisionConflict.reason",
    detail: input.detail?.trim() || undefined,
    allowBlindRetry: false,
    requiresExplicitApproval: true,
    actions: ["compare_diff", "update_plan"],
  };
}

export function buildTestsUnconfiguredScenario(input: {
  detail?: string | null;
}): LeadRecoveryScenario {
  return {
    category: "tests_unconfigured_or_unrecognized",
    titleKey: "leadUx.error.testsUnconfigured.title",
    reasonKey: "leadUx.error.testsUnconfigured.reason",
    detail: input.detail?.trim() || undefined,
    allowBlindRetry: false,
    requiresExplicitApproval: true,
    actions: ["open_test_settings", "inspect_report", "reverify"],
  };
}

export function buildWriteInterruptedScenario(input: {
  detail?: string | null;
  dirtyFiles?: readonly string[];
}): LeadRecoveryScenario {
  return {
    category: "write_interrupted_or_residual",
    titleKey: "leadUx.error.writeInterrupted.title",
    reasonKey: "leadUx.error.writeInterrupted.reason",
    detail: input.detail?.trim() || undefined,
    affectedFiles: input.dirtyFiles,
    // Interrupted writes MUST NEVER be blindly retried without recovery preview & explicit confirmation.
    allowBlindRetry: false,
    requiresExplicitApproval: true,
    actions: ["inspect_checkout_diff", "open_recovery_preview", "replan"],
  };
}

export function buildDeviceUnavailableScenario(input: {
  detail?: string | null;
}): LeadRecoveryScenario {
  return {
    category: "device_unavailable",
    titleKey: "leadUx.error.deviceUnavailable.title",
    reasonKey: "leadUx.error.deviceUnavailable.reason",
    detail: input.detail?.trim() || undefined,
    allowBlindRetry: false,
    requiresExplicitApproval: true,
    actions: ["view_setup_guide", "record_build_feedback"],
  };
}

export function classifyPipelineBlockingError(rawError?: string | null): LeadRecoveryScenario | null {
  const text = (rawError ?? "").trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  if (/dirty|uncommitted|parent.*repo|worktree.*dirty|baseline/.test(lower)) {
    return buildParentRepoOrDirtyScenario({ issue: text });
  }
  if (/conflict|revision|stale|superseded|document.*changed|decision.*changed/.test(lower)) {
    return buildRevisionConflictScenario({ detail: text });
  }
  if (/interrupted|residual|killed|crash|orphaned/.test(lower)) {
    return buildWriteInterruptedScenario({ detail: text });
  }
  if (/test.*unconfigured|no\s+test|unrecognized.*test|reverification/.test(lower)) {
    return buildTestsUnconfiguredScenario({ detail: text });
  }
  if (
    /\b(?:no\s+real\s+device|device\s+(?:is\s+)?unavailable|real\s+device\s+unavailable|simulator\s+(?:is\s+)?unavailable|emulator\s+(?:is\s+)?unavailable|ios\s+(?:device|simulator)|android\s+(?:device|emulator)|target\s+device\s+(?:not\s+found|unavailable|disconnected)|build\s+(?:is\s+)?unavailable)\b/.test(
      lower,
    )
  ) {
    return buildDeviceUnavailableScenario({ detail: text });
  }
  if (
    /engine|model|not\s+installed|login|auth|permission|offline|rate_limit|connection|unavailable/.test(
      lower,
    )
  ) {
    return buildEngineUnavailableScenario({ rawError: text });
  }
  return null;
}
