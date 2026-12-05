import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";

export function TerminalInputPausedBanner({ onResume }: { onResume: () => void }) {
  const { t } = useI18n();
  return (
    <div className="terminal-pane-status-banner terminal-input-paused">
      <span role="alert">{t("terminal.inputPaused")}</span>
      <Button type="button" size="small" onClick={onResume}>
        {t("terminal.resumeInput")}
      </Button>
    </div>
  );
}
