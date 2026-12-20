import type { ReactNode } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { Translate } from "../../i18n/messages";
import { ActionIcon } from "../ActionIcon";
import type {
  LeadRecoveryActionId,
  LeadRecoveryScenario,
} from "./lead-error-recovery";

export interface LeadRecoveryHandlers {
  onOpenGitStatus?: () => void;
  onReselectBaseline?: () => void;
  onKeepReadOnly?: () => void;
  onCheckConnections?: () => void;
  onRetryCheck?: () => void;
  onReviewAlternativeAssignment?: () => void;
  onCompareDiff?: () => void;
  onUpdatePlan?: () => void;
  onOpenTestSettings?: () => void;
  onInspectReport?: () => void;
  onReverify?: () => void;
  onInspectCheckoutDiff?: () => void;
  onOpenRecoveryPreview?: () => void;
  onReplan?: () => void;
  onViewSetupGuide?: () => void;
  onRecordBuildFeedback?: () => void;
}

function actionLabel(action: LeadRecoveryActionId, t: Translate): string {
  switch (action) {
    case "open_git_status":
      return t("leadUx.recovery.openGitStatus");
    case "reselect_baseline":
      return t("leadUx.recovery.reselectBaseline");
    case "keep_readonly":
      return t("leadUx.recovery.keepReadOnly");
    case "check_connections":
      return t("leadUx.recovery.checkConnections");
    case "retry_check":
      return t("leadUx.recovery.retryCheck");
    case "review_alternative_assignment":
      return t("leadUx.recovery.reviewAlternative");
    case "compare_diff":
      return t("leadUx.recovery.compareDiff");
    case "update_plan":
      return t("leadUx.recovery.updatePlan");
    case "open_test_settings":
      return t("leadUx.recovery.openTestSettings");
    case "inspect_report":
      return t("leadUx.recovery.inspectReport");
    case "reverify":
      return t("leadUx.recovery.reverify");
    case "inspect_checkout_diff":
      return t("leadUx.recovery.inspectCheckoutDiff");
    case "open_recovery_preview":
      return t("leadUx.recovery.openRecoveryPreview");
    case "replan":
      return t("leadUx.recovery.replan");
    case "view_setup_guide":
      return t("leadUx.recovery.viewSetupGuide");
    case "record_build_feedback":
      return t("leadUx.recovery.recordBuildFeedback");
  }
}

function resolveHandler(
  action: LeadRecoveryActionId,
  handlers: LeadRecoveryHandlers,
): (() => void) | undefined {
  switch (action) {
    case "open_git_status":
      return handlers.onOpenGitStatus;
    case "reselect_baseline":
      return handlers.onReselectBaseline;
    case "keep_readonly":
      return handlers.onKeepReadOnly;
    case "check_connections":
      return handlers.onCheckConnections;
    case "retry_check":
      return handlers.onRetryCheck;
    case "review_alternative_assignment":
      return handlers.onReviewAlternativeAssignment;
    case "compare_diff":
      return handlers.onCompareDiff;
    case "update_plan":
      return handlers.onUpdatePlan;
    case "open_test_settings":
      return handlers.onOpenTestSettings;
    case "inspect_report":
      return handlers.onInspectReport;
    case "reverify":
      return handlers.onReverify;
    case "inspect_checkout_diff":
      return handlers.onInspectCheckoutDiff;
    case "open_recovery_preview":
      return handlers.onOpenRecoveryPreview;
    case "replan":
      return handlers.onReplan;
    case "view_setup_guide":
      return handlers.onViewSetupGuide;
    case "record_build_feedback":
      return handlers.onRecordBuildFeedback;
  }
}

export function LeadRecoveryStrip({
  scenario,
  handlers,
  recoveryPreviewSlot,
  compact = false,
}: {
  scenario: LeadRecoveryScenario;
  handlers: LeadRecoveryHandlers;
  recoveryPreviewSlot?: ReactNode;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const wiredActions = scenario.actions
    .map((action) => ({ action, run: resolveHandler(action, handlers) }))
    .filter((entry): entry is { action: LeadRecoveryActionId; run: () => void } =>
      Boolean(entry.run),
    );

  return (
    <section
      className="lead-recovery-strip"
      data-category={scenario.category}
      data-compact={compact || undefined}
      role="status"
      aria-live="polite"
      aria-label={t(scenario.titleKey)}
    >
      <div className="lead-recovery-head">
        <ActionIcon name="warning" />
        <strong>{t(scenario.titleKey)}</strong>
      </div>
      <p className="lead-recovery-reason">{t(scenario.reasonKey)}</p>
      {scenario.detail && <small className="lead-recovery-detail">{scenario.detail}</small>}
      {scenario.category === "write_interrupted_or_residual" && (
        <small className="lead-recovery-guard">{t("leadUx.error.writeInterrupted.noBlindRetry")}</small>
      )}
      {scenario.category === "engine_unavailable" && (
        <small className="lead-recovery-guard">{t("leadUx.error.engineUnavailable.noAutoSwitch")}</small>
      )}
      {scenario.affectedFiles && scenario.affectedFiles.length > 0 && (
        <details className="lead-recovery-files">
          <summary>
            {t("leadUx.recovery.affectedFiles", { count: scenario.affectedFiles.length })}
          </summary>
          <ul>
            {scenario.affectedFiles.slice(0, 12).map((file) => (
              <li key={file}>
                <code>{file}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
      {(wiredActions.length > 0 || recoveryPreviewSlot) && (
        <div className="lead-recovery-actions">
          {recoveryPreviewSlot}
          {wiredActions.map(({ action, run }, index) => (
            <Button
              key={action}
              size="small"
              variant={index === 0 && !recoveryPreviewSlot ? "secondary" : "ghost"}
              onClick={run}
            >
              {actionLabel(action, t)}
            </Button>
          ))}
        </div>
      )}
    </section>
  );
}
