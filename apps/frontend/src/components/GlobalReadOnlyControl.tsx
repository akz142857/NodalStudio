import { useId } from "react";
import { ModalSurface } from "../design-system/ModalSurface";
import { useI18n } from "../i18n";
import type { ConnectionEnvironment, GlobalReadOnlyStatus } from "../platform/types";
import { ActionIcon } from "./ActionIcon";
import { ConnectionEnvironmentBadge } from "./ConnectionEnvironmentBadge";
import "./global-read-only.css";

export interface GlobalReadOnlyControlProps {
  status: GlobalReadOnlyStatus;
  busy?: boolean;
  onRequestUnlock: () => void;
  onLockNow: () => void;
}

export function GlobalReadOnlyControl({
  status,
  busy = false,
  onRequestUnlock,
  onLockNow,
}: GlobalReadOnlyControlProps) {
  const { t } = useI18n();
  const state = status.enforcedByPolicy
    ? "policy"
    : status.enabled
      ? "locked"
      : "unlocked";
  const label = state === "policy"
    ? t("globalReadOnly.topbarPolicyLocked")
    : state === "locked"
      ? t("globalReadOnly.topbarReadOnly")
      : t("globalReadOnly.topbarWriteEnabled");
  const tooltip = state === "policy"
    ? t("globalReadOnly.topbarPolicyTooltip", { value0: status.policySource || "Organization Policy" })
    : state === "locked"
      ? t("globalReadOnly.topbarReadOnlyTooltip")
      : t("globalReadOnly.topbarWriteEnabledTooltip");

  return (
    <div className="global-readonly-control" data-testid="global-readonly-control">
      <button
        type="button"
        className="global-readonly-pill"
        data-state={state}
        aria-pressed={status.enabled}
        aria-label={tooltip}
        title={tooltip}
        disabled={busy || status.enforcedByPolicy}
        onClick={() => {
          if (status.enforcedByPolicy || busy) return;
          if (status.enabled) {
            onRequestUnlock();
          } else {
            onLockNow();
          }
        }}
      >
        <ActionIcon name={status.enabled ? "lock" : "unlock"} />
        <span>{label}</span>
      </button>
    </div>
  );
}

export interface GlobalReadOnlyUnlockDialogProps {
  environment?: ConnectionEnvironment;
  busy?: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function GlobalReadOnlyUnlockDialog({
  environment,
  busy = false,
  error,
  onCancel,
  onConfirm,
}: GlobalReadOnlyUnlockDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const isProd = environment === "production";

  return (
    <ModalSurface
      labelledBy={titleId}
      onDismiss={() => {
        if (!busy) onCancel();
      }}
    >
      <div className="global-readonly-dialog-backdrop" role="presentation">
        <section
          className="global-readonly-dialog ds-surface"
          aria-labelledby={titleId}
          data-environment={environment || undefined}
        >
          <header className="global-readonly-dialog-header">
            <span
              className="global-readonly-dialog-icon"
              data-prod={isProd ? "true" : undefined}
              aria-hidden="true"
            >
              <ActionIcon name={isProd ? "warning" : "unlock"} />
            </span>
            <div className="global-readonly-dialog-heading">
              <div className="global-readonly-dialog-title-row">
                <h3 id={titleId}>{t("globalReadOnly.unlockDialogTitle")}</h3>
                {environment ? <ConnectionEnvironmentBadge environment={environment} compact /> : null}
              </div>
              <p>{t("globalReadOnly.unlockDialogSummary")}</p>
            </div>
          </header>

          <ul className="global-readonly-notes">
            <li>
              <ActionIcon name="history" />
              <span>{t("globalReadOnly.unlockDialogSessionNote")}</span>
            </li>
            <li>
              <ActionIcon name="shield" />
              <span>{t("globalReadOnly.unlockDialogSafeguardsNote")}</span>
            </li>
          </ul>

          {isProd ? (
            <div className="global-readonly-banner" role="alert">
              <ActionIcon name="warning" />
              <span>{t("globalReadOnly.unlockDialogProdWarning")}</span>
            </div>
          ) : null}

          {error ? (
            <div className="global-readonly-banner" role="alert">
              <ActionIcon name="error" />
              <span>{error}</span>
            </div>
          ) : null}

          <div className="global-readonly-dialog-actions">
            <button type="button" data-modal-focus disabled={busy} onClick={onCancel}>
              {t("business.cancel")}
            </button>
            <button
              type="button"
              className={isProd ? "ds-danger" : "ds-primary"}
              disabled={busy}
              onClick={onConfirm}
            >
              {busy ? t("globalReadOnly.unlocking") : t("globalReadOnly.unlockDialogConfirm")}
            </button>
          </div>
        </section>
      </div>
    </ModalSurface>
  );
}
