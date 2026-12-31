import { useEffect, useEffectEvent, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";

/** One cancellable attempt after a confirmed outage. A failed login cannot arm another. */
export function SshReconnectCountdown({ onRetry, onCancel }: { onRetry: () => void; onCancel: () => void }) {
  const { t } = useI18n();
  const [seconds, setSeconds] = useState(() => navigator.onLine ? 3 : null);
  const retry = useEffectEvent(onRetry);
  const cancel = useEffectEvent(onCancel);
  useEffect(() => {
    let onlineSince = navigator.onLine ? Date.now() : undefined;
    const networkDeadline = Date.now() + 30_000;
    const changed = () => {
      onlineSince = navigator.onLine ? Date.now() : undefined;
      setSeconds(navigator.onLine ? 3 : null);
    };
    const timer = window.setInterval(() => {
      const now = Date.now();
      // A late return still gets the full cancellation window. Never reconnect
      // if the WebView wakes from a long suspension with a stale countdown.
      if (now >= networkDeadline && (onlineSince === undefined || onlineSince >= networkDeadline
        || !navigator.onLine || now >= networkDeadline + 3_000)) {
        window.clearInterval(timer);
        cancel();
      } else if (onlineSince !== undefined && navigator.onLine) {
        const remaining = Math.ceil((onlineSince + 3_000 - now) / 1000);
        if (remaining > 0) setSeconds(remaining);
        else {
          window.clearInterval(timer);
          retry();
        }
      }
    }, 1000);
    window.addEventListener("online", changed);
    window.addEventListener("offline", changed);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("online", changed);
      window.removeEventListener("offline", changed);
    };
  }, []);

  return (
    <span className="terminal-ssh-countdown">
      <span>{seconds === null ? t("terminal.graceReconnect.waiting") : t("terminal.graceReconnect.countdown", { seconds })}</span>
      <Button type="button" size="small" variant="ghost" onClick={onCancel}>
        {t("terminal.graceReconnect.cancel")}
      </Button>
    </span>
  );
}

export function PreviousSshOutput({ output, onCopy, onDismiss }: {
  output: string;
  onCopy: () => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  return (
    <details className="terminal-ssh-previous">
      <summary>{t("terminal.graceReconnect.previous")}</summary>
      <div className="terminal-ssh-previous-actions">
        <span>{t("terminal.graceReconnect.hint")}</span>
        {output && (
          <Button type="button" size="small" variant="secondary" onClick={onCopy}>
            {t("terminal.graceReconnect.copy")}
          </Button>
        )}
        <Button type="button" size="small" variant="ghost" onClick={onDismiss}>
          {t("terminal.graceReconnect.clear")}
        </Button>
      </div>
      {output ? <pre tabIndex={0}>{output}</pre> : <span>{t("terminal.noRecentOutput")}</span>}
    </details>
  );
}
