import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "../../design-system/Button";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { CodeReviewPlatform } from "../../platform/code-review";
import { CodeReviewReader } from "./CodeReviewReader";

export interface CompareCopy {
  projectId: string;
  path: string;
  text: string;
}

export function CompareWithDisk({ api, item, close }: { api: CodeReviewPlatform; item: CompareCopy; close: () => void }) {
  const { t } = useI18n();
  const [copyStatus, setCopyStatus] = useState<string>();
  const { projectId, path, text } = item;
  const disk = useQuery({
    queryKey: ["code-recovery-disk", projectId, path],
    queryFn: () => api.file(projectId, path, false),
    retry: false,
    gcTime: 0,
  });
  return <ModalSurface label={t("codeReview.edit.compare")} onDismiss={close}>
    <div className="code-definition-dialog code-recovery-dialog ds-surface">
      <h2>{t("codeReview.edit.compare")}</h2>
      {disk.isFetching ? <p role="status">{t("navigation.loadingWorkspace")}</p>
        : disk.isError || disk.data?.after.state !== "text" ? <p role="alert">{t("codeReview.edit.noDisk")}</p>
          : <CodeReviewReader path={path} text={text} original={disk.data.after.text}
              lineCommentsEnabled={false} comparison={t("codeReview.edit.compareDirection")}
              heading={<span>{path}</span>} onCopy={(value) => {
                void Promise.resolve().then(() => navigator.clipboard.writeText(value))
                  .then(() => setCopyStatus(t("codeReview.copied"))).catch(() => setCopyStatus(t("codeReview.copyFailed")));
              }} />}
      <div className="code-review-note-actions">
        {copyStatus && <span role="status">{copyStatus}</span>}
        <Button data-modal-focus onClick={close}>{t("codeReview.editor.close")}</Button>
      </div>
      <DialogGrip windowKey="code-disk-comparison" minWidth={440} />
    </div>
  </ModalSurface>;
}
