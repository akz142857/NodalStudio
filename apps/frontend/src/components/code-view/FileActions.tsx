import type { ReactNode } from "react";
import { useI18n } from "../../i18n";
import type { CodeNewEntryKind } from "../../platform/code-review";
import { IconButton } from "../IconButton";

type CreateEntry = (kind: CodeNewEntryKind, trigger: HTMLElement) => void;

export function FileToolbarActions({
  onRefresh,
  refreshing,
  onCreate,
  onCollapseAll,
  collapseDisabled,
  disabled,
  shortcut,
  children,
}: {
  onRefresh: () => void;
  refreshing?: boolean;
  onCreate?: CreateEntry;
  onCollapseAll?: () => void;
  collapseDisabled?: boolean;
  disabled?: boolean;
  shortcut?: string;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <>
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
      <IconButton
        icon="refresh"
        className="code-review-tool"
        label={t("codeReview.refreshFiles")}
        disabled={disabled || refreshing}
        onClick={onRefresh}
      />
      {onCollapseAll && (
        <IconButton
          icon="collapse"
          className="code-review-tool"
          label={t("docs.collapseAll")}
          disabled={disabled || collapseDisabled}
          onClick={onCollapseAll}
        />
      )}
      {children}
    </>
  );
}
