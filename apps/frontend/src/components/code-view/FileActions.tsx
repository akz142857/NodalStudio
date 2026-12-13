import { useI18n } from "../../i18n";
import type { CodeNewEntryKind } from "../../platform/code-review";
import { IconButton } from "../IconButton";

type CreateEntry = (kind: CodeNewEntryKind, trigger: HTMLElement) => void;

export function FileToolbarActions({
  onRefresh,
  refreshing,
  onCreate,
  disabled,
  shortcut,
}: {
  onRefresh: () => void;
  refreshing?: boolean;
  onCreate?: CreateEntry;
  disabled?: boolean;
  shortcut?: string;
}) {
  const { t } = useI18n();
  return (
    <>
      <IconButton
        icon="refresh"
        className="code-review-tool"
        label={t("codeReview.refreshFiles")}
        disabled={disabled || refreshing}
        onClick={onRefresh}
      />
      {onCreate && (
        <>
          <IconButton
            icon="documentAdd"
            className="code-review-tool"
            label={t("codeReview.files.newFile")}
            disabled={disabled}
            description={shortcut}
            onClick={(event) => onCreate("file", event.currentTarget)}
          />
          <IconButton
            icon="folderAdd"
            className="code-review-tool"
            label={t("codeReview.files.newFolder")}
            disabled={disabled}
            onClick={(event) => onCreate("folder", event.currentTarget)}
          />
        </>
      )}
    </>
  );
}
