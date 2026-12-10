import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";

export type TerminalPasteChoice = "text" | "image";
const PREVIEW_LENGTH = 4096;

export function TerminalPasteReview({ text, image, target, onChoose }: {
  text: string;
  image: boolean;
  target: string;
  onChoose: (choice?: TerminalPasteChoice) => void;
}) {
  const { t } = useI18n();
  const lines = text.split(/\r\n|[\r\n]/u).length;
  return (
    <ModalSurface label={t("terminal.pasteReview.title")} onDismiss={() => onChoose()}>
      <div className="terminal-dialog-backdrop">
        <div className="ds-surface terminal-dialog">
          <h2>{t("terminal.pasteReview.title")}</h2>
          <p>{t("terminal.pasteReview.target")} <bdi>{target}</bdi></p>
          <p>{lines > 1 ? t("terminal.pasteReview.lines", { count: lines }) : t("terminal.pasteReview.checkText")}</p>
          <pre>{text.slice(0, PREVIEW_LENGTH)}{text.length > PREVIEW_LENGTH ? "…" : ""}</pre>
          <div className="terminal-dialog-actions">
            <Button type="button" variant="ghost" data-modal-focus onClick={() => onChoose()}>{t("ops.cancel")}</Button>
            {image && <Button type="button" variant="secondary" onClick={() => onChoose("image")}>
              {t("terminal.pasteReview.uploadImage", { value0: target })}
            </Button>}
            <Button type="button" onClick={() => onChoose("text")}>{t("terminal.pasteReview.pasteText")}</Button>
          </div>
        </div>
      </div>
    </ModalSurface>
  );
}
