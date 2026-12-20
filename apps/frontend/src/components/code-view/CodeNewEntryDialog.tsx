import { DialogGrip } from "../../design-system/DialogGrip";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";

export function CodeRenameEntryDialog({ currentName, path, rename, onRenamed, onDismiss }: {
  currentName: string;
  path: string;
  rename: (newName: string) => Promise<string>;
  onRenamed: (nextPath: string) => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(currentName);
  const mutation = useMutation({ mutationFn: rename, onSuccess: onRenamed, networkMode: "always" });
  const title = t("codeReview.files.renameTitle");
  const error = String(mutation.error);
  const message = error === "codeReviewEntryInvalidName" ? "codeReview.files.invalidName"
    : error === "codeReviewEntryExists" ? "codeReview.files.alreadyExists" : "codeReview.files.renameFailed";
  const trimmed = name.trim();
  return <ModalSurface label={title} onDismiss={() => { if (!mutation.isPending) onDismiss(); }}>
    <form className="code-project-group-form ds-surface" onSubmit={(event) => {
      event.preventDefault();
      if (trimmed && trimmed !== currentName && !mutation.isPending) mutation.mutate(trimmed);
    }}>
      <h2>{title}</h2>
      <p><code>{path}</code></p>
      <label>{t("codeReview.files.entryName")}<input type="text" value={name} maxLength={255} data-modal-focus
        aria-invalid={mutation.isError || undefined} disabled={mutation.isPending}
        onChange={(event) => { setName(event.target.value); mutation.reset(); }} /></label>
      {mutation.isError && <p role="alert">{t(message)}</p>}
      <div className="code-review-note-actions">
        <Button disabled={mutation.isPending} onClick={onDismiss}>{t("codeReview.cancel")}</Button>
        <Button type="submit" variant="primary" busy={mutation.isPending} disabled={!trimmed || trimmed === currentName}>{t("codeReview.files.renameAction")}</Button>
      </div>
      <DialogGrip windowKey="code-new-entry" />
    </form>
  </ModalSurface>;
}
