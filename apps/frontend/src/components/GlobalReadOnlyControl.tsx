import { DialogGrip } from "../design-system/DialogGrip";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { ModalSurface } from "../design-system/ModalSurface";
import { useI18n } from "../i18n";
import type { ConnectionEnvironment, GlobalReadOnlyStatus } from "../platform/types";
import { ActionIcon } from "./ActionIcon";
import { ConnectionEnvironmentBadge } from "./ConnectionEnvironmentBadge";
import "./global-read-only.css";

function formatRemainingCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export interface GlobalReadOnlyControlProps {
  status: GlobalReadOnlyStatus;
  busy?: boolean;
  onRequestUnlock: () => void;
  onLockNow: () => void;
  onUnlockExpired?: () => void;
}

export function GlobalReadOnlyControl({
  status,
  busy = false,
  onRequestUnlock,
  onLockNow,
  onUnlockExpired,
}: GlobalReadOnlyControlProps) {
  const { t } = useI18n();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const expiresMs = !status.enabled && status.unlockExpiresAt ? Date.parse(status.unlockExpiresAt) : Number.NaN;
  const hasCountdown = Number.isFinite(expiresMs);
  const fireUnlockExpired = useEffectEvent(() => {
    onUnlockExpired?.();
  });
  const expiredFiredForRef = useRef<number | null>(null);

  useEffect(() => {
    if (!hasCountdown) {
      expiredFiredForRef.current = null;
      return;
    }
    let timerId: number | undefined;
    const tick = () => {
      const current = Date.now();
      setNowMs(current);
      if (current >= expiresMs) {
        if (timerId !== undefined) {
          window.clearInterval(timerId);
          timerId = undefined;
        }
        if (expiredFiredForRef.current !== expiresMs) {
          expiredFiredForRef.current = expiresMs;
          fireUnlockExpired();
        }
      }
    };
    const onVisibilityOrFocus = () => {
      if (document.visibilityState === "hidden") return;
      tick();
    };
    tick();
    if (Date.now() < expiresMs) {
      timerId = window.setInterval(tick, 1000);
    }
    window.addEventListener("focus", onVisibilityOrFocus);
    document.addEventListener("visibilitychange", onVisibilityOrFocus);
    return () => {
      if (timerId !== undefined) window.clearInterval(timerId);
      window.removeEventListener("focus", onVisibilityOrFocus);
      document.removeEventListener("visibilitychange", onVisibilityOrFocus);
    };
  }, [expiresMs, hasCountdown]);

  const remainingMs = hasCountdown ? Math.max(0, expiresMs - nowMs) : undefined;
  const state = status.enforcedByPolicy
    ? "policy"
    : status.enabled
      ? "locked"
      : "unlocked";
  const label = state === "policy"
    ? t("globalReadOnly.topbarPolicyLocked")
    : state === "locked"
      ? t("globalReadOnly.topbarReadOnly")
      : remainingMs !== undefined
        ? `${t("globalReadOnly.topbarWriteEnabled")} · ${formatRemainingCountdown(remainingMs)}`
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
  onConfirm: (durationMinutes?: number) => void;
}

const UNLOCK_DURATION_OPTIONS: ReadonlyArray<{ value: number | "session"; key: "globalReadOnly.duration5m" | "globalReadOnly.duration15m" | "globalReadOnly.duration30m" | "globalReadOnly.durationSession" }> = [
  { value: 5, key: "globalReadOnly.duration5m" },
  { value: 15, key: "globalReadOnly.duration15m" },
  { value: 30, key: "globalReadOnly.duration30m" },
  { value: "session", key: "globalReadOnly.durationSession" },
];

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
  const [duration, setDuration] = useState<number | "session">(isProd ? 5 : 15);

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

          <fieldset className="global-readonly-duration" disabled={busy}>
            <legend>{t("globalReadOnly.unlockDurationLabel")}</legend>
            <div className="global-readonly-duration-options">
              {UNLOCK_DURATION_OPTIONS.map((option) => (
                <button
                  key={String(option.value)}
                  type="button"
                  aria-pressed={duration === option.value}
                  onClick={() => setDuration(option.value)}
                >
                  {t(option.key)}
                </button>
              ))}
            </div>
          </fieldset>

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
              onClick={() => onConfirm(duration === "session" ? undefined : duration)}
            >
              {busy ? t("globalReadOnly.unlocking") : t("globalReadOnly.unlockDialogConfirm")}
            </button>
          </div>
          <DialogGrip windowKey="global-readonly" />
        </section>
      </div>
    </ModalSurface>
  );
}
