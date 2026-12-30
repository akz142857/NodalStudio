import { Button } from "../../../design-system/Button";
import { useI18n } from "../../../i18n";
import type { HostTunnelRuntime, OpsSshAuth, SshHostProfile } from "../../../platform/ops";
import { agentFailureMessage } from "./ops-store";

export type RecoveryAuth = Exclude<OpsSshAuth, "agent">;
export type OpenAgentRecovery = (host: SshHostProfile, auth: RecoveryAuth) => void;

export function OpsAgentRecovery({ host, runtime, disabled, inTerminal, onSwitch }: {
  host: SshHostProfile;
  runtime?: HostTunnelRuntime;
  disabled?: boolean;
  inTerminal?: boolean;
  onSwitch: (auth: RecoveryAuth) => void;
}) {
  const { t } = useI18n();
  const diagnosis = agentFailureMessage(t, host, runtime);
  if (!diagnosis) return null;
  const affected = host.tunnels.filter(({ id }) => runtime?.agentFailures?.[id]);
  return (
    <div className="ops-modal-error ops-auth-recovery" data-terminal={inTerminal || undefined}>
      <div role={inTerminal ? "status" : "alert"}>
        <strong>{t("ops.recovery.title", {
          rules: affected.map((rule) => rule.name || String(rule.bindPort)).join(", "),
        })}</strong>
        <div>{diagnosis}</div>
      </div>
      <div className="ops-auth-actions">
        {inTerminal && <span>{t("ops.recovery.sessionIndependent")}</span>}
        <Button size="small" disabled={disabled} onClick={() => onSwitch("password")}>
          {t("ops.recovery.usePassword")}
        </Button>
        <Button size="small" disabled={disabled} onClick={() => onSwitch("privateKey")}>
          {t("ops.recovery.useKey")}
        </Button>
      </div>
    </div>
  );
}
