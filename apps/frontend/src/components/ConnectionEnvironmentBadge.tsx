import { useI18n } from "../i18n";
import type { ConnectionEnvironment } from "../platform";
import { ActionIcon } from "./ActionIcon";
import "./connection-environment-badge.css";

export interface ConnectionEnvironmentBadgeProps {
  environment?: ConnectionEnvironment;
  readOnlyLock?: boolean;
  readOnlyLabel?: string;
  compact?: boolean;
  className?: string;
}

const environmentBadgeKey = {
  production: "connectionSafety.badge.production",
  staging: "connectionSafety.badge.staging",
  development: "connectionSafety.badge.development",
} as const;

const environmentTitleKey = {
  production: "connectionSafety.badgeTitle.production",
  staging: "connectionSafety.badgeTitle.staging",
  development: "connectionSafety.badgeTitle.development",
} as const;

export function ConnectionEnvironmentBadge({
  environment,
  readOnlyLock,
  readOnlyLabel,
  compact = false,
  className,
}: ConnectionEnvironmentBadgeProps) {
  const { t } = useI18n();
  if (!environment && !readOnlyLock) return null;

  return (
    <span
      className={className ? `connection-env-badges ${className}` : "connection-env-badges"}
      data-compact={compact || undefined}
    >
      {environment ? (
        <span
          role="img"
          className="connection-env-badge"
          data-environment={environment}
          title={t(environmentTitleKey[environment])}
          aria-label={t(environmentTitleKey[environment])}
        >
          {t(environmentBadgeKey[environment])}
        </span>
      ) : null}
      {readOnlyLock ? (
        <span
          role="img"
          className="connection-env-badge connection-env-badge-lock"
          data-readonly-lock="true"
          title={t("connectionSafety.badgeTitle.readOnly")}
          aria-label={t("connectionSafety.badgeTitle.readOnly")}
        >
          <ActionIcon name="lock" />
          <span>{readOnlyLabel ?? t("connectionSafety.badge.readOnly")}</span>
        </span>
      ) : null}
    </span>
  );
}
