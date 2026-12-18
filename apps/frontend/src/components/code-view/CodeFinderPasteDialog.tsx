import { DialogGrip } from "../../design-system/DialogGrip";
import { useId, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";

export function CodeFinderPasteDialog({ names, destination, onCancel, onPaste }: {
  names: readonly string[];
  destination?: string;
  onCancel: () => void;
  onPaste: (dontAskAgain: boolean) => void;
}) {
  const { t } = useI18n();
  const [dontAskAgain, setDontAskAgain] = useState(false);
  const title = useId();
  const detail = useId();
  return <ModalSurface labelledBy={title} describedBy={destination ? detail : undefined} onDismiss={onCancel}>
    <div className="code-definition-dialog code-finder-paste-dialog ds-surface">
      <h2 id={title}>{names.length === 1 ? t("codeReview.files.confirmPasteOne", { name: names[0] })
        : t("codeReview.files.confirmPasteMany", { count: names.length })}</h2>
      {destination && <p id={detail}>{t("codeReview.files.pasteDestination", { path: destination })}</p>}
      {names.length > 1 && <ul className="code-finder-paste-items">
        {names.map((name, index) => <li key={`${index}:${name}`}>{name}</li>)}
      </ul>}
      <label className="code-finder-paste-option">
        <input type="checkbox" checked={dontAskAgain} onChange={(event) => setDontAskAgain(event.target.checked)} />
        {t("codeReview.files.pasteDontAskAgain")}
      </label>
      <div className="code-review-note-actions">
        <Button data-modal-focus onClick={onCancel}>{t("codeReview.cancel")}</Button>
        <Button variant="primary" onClick={() => onPaste(dontAskAgain)}>{t("codeReview.files.pasteItem")}</Button>
      </div>
      <DialogGrip windowKey="finder-paste" />
    </div>
  </ModalSurface>;
}
