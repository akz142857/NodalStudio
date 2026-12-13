import { useContext } from "react";
import { DocsContext } from "./handoff";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
export function SaveReply({ text }: { text: string }) {
  const { t } = useI18n();
  const bridge = useContext(DocsContext);
  return (
    <>
      <button
        type="button"
        className="agents-chat-reply-action"
        onClick={() => window.dispatchEvent(new CustomEvent("nodalstudio:save-reply", { detail: text }))}
      >
        <ActionIcon name="documentAdd" />
        <span>{t("docs.saveReply")}</span>
      </button>
      {bridge?.updateDocument && (
        <button
          type="button"
          className="agents-chat-reply-action"
          onClick={() => bridge.updateDocument?.({ text })}
        >
          <ActionIcon name="edit" />
          <span>{t("docs.updateExisting")}</span>
        </button>
      )}
    </>
  );
}
