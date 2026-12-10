import { useEffect, useEffectEvent } from "react";
import { useI18n } from "../i18n";
import { ActionIcon } from "./ActionIcon";
import { IconButton } from "./IconButton";
import "./workspace-notification.css";

export interface WorkspaceNotificationMessage {
  text: string;
  tone: "success" | "info" | "warning" | "error";
}

export function WorkspaceNotification({ message, onDismiss }: {
  message?: WorkspaceNotificationMessage | null;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const dismiss = useEffectEvent((expired: WorkspaceNotificationMessage) => {
    if (message === expired) onDismiss();
  });
  useEffect(() => {
    if (message?.tone !== "success") return;
    const timer = window.setTimeout(() => dismiss(message), 4000);
    return () => window.clearTimeout(timer);
  }, [message]);

  const dismissible = message?.tone === "warning" || message?.tone === "error";
  const label = t("navigation.dismissNotification");
  return <div className="workspace-notification" data-tone={message?.tone}>
    {message && <ActionIcon name={message.tone === "success" ? "check" : message.tone} />}
    <div className="workspace-notification-text">
      <div aria-live="polite" aria-atomic="true">{message?.tone !== "error" ? message?.text : ""}</div>
      <div aria-live="assertive" aria-atomic="true">{message?.tone === "error" ? message.text : ""}</div>
    </div>
    {dismissible && <IconButton icon="close" label={label} floatingTooltip={label} onClick={onDismiss} />}
  </div>;
}
