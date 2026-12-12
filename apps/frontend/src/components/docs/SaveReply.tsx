import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
export function SaveReply({ text }: { text: string }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="agents-chat-reply-action"
      onClick={() => window.dispatchEvent(new CustomEvent("nodalstudio:save-reply", { detail: text }))}
    >
      <ActionIcon name="documentAdd" />
      <span>{t("docs.saveReply")}</span>
    </button>
  );
}
