import { DialogGrip } from "../../design-system/DialogGrip";
import { type ComponentPropsWithRef, type Ref, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import { ModalSurface } from "../../design-system/ModalSurface";
import { ActionIcon } from "../ActionIcon";
import { Segmented } from "../Segmented";
import { CodeFileIcon } from "./CodeFileIcon";

export type FileSearchMode = "files" | "content";

export function QuickOpenDialog({
  children,
  onDismiss,
  panel,
  menu,
}: {
  children: ReactNode;
  onDismiss: () => void;
  panel?: Ref<HTMLDivElement>;
  menu?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <ModalSurface label={t("codeReview.quickOpen")} onDismiss={onDismiss}>
      <div
        className="code-quick-open-overlay"
        onClick={(event) => {
          if (event.target === event.currentTarget) onDismiss();
        }}
      >
        <div ref={panel} className="code-quick-open ds-surface" data-code-quick-open-modal="true">
          {children}
          <DialogGrip windowKey="code-search" titleSelector=".code-quick-open-field" />
        </div>
      </div>
      {menu}
    </ModalSurface>
  );
}

export function FileSearchScope({
  value,
  onChange,
  className = "",
}: {
  value: FileSearchMode;
  onChange: (mode: FileSearchMode) => void;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <Segmented
      className={("code-quick-open-scope " + className).trim()}
      label={t("codeReview.searchScope")}
      value={value}
      options={[
        { value: "files", label: t("codeReview.searchFilesScope") },
        { value: "content", label: t("codeReview.projectContent") },
      ]}
      onChange={onChange}
    />
  );
}

export function FileSearchField({ children, className = "", ...input }: ComponentPropsWithRef<"input">) {
  return (
    <div className={("code-quick-open-field " + className).trim()}>
      <ActionIcon name="search" />
      <input spellCheck={false} autoComplete="off" {...input} />
      {children}
    </div>
  );
}

export function QuickFileOption({
  path,
  name,
  detail,
  ...props
}: ComponentPropsWithRef<"li"> & {
  path: string;
  name: ReactNode;
  detail: ReactNode;
}) {
  return (
    <li role="option" onMouseDown={(event) => event.preventDefault()} {...props}>
      <CodeFileIcon path={path} />
      <strong>{name}</strong>
      <span>{detail}</span>
    </li>
  );
}
