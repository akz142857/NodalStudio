import { type ComponentPropsWithRef, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import type { CodeNewEntryKind } from "../../platform/code-review";
import { isCodeContextMenuKey } from "./use-code-context-menu";
import { ActionIcon } from "../ActionIcon";
import { CodeFolderIcon } from "./CodeFileIcon";
import { supportsCodeNavigation } from "./code-review-file-types";
import "./file-tree-entry.css";

export function FileTreeIcon({ folder, path, open }: { folder: boolean; path: string; open: boolean }) {
  return (
    <>
      <span className="code-review-disclosure">
        {folder && <ActionIcon name={open ? "chevronDown" : "chevronRight"} />}
      </span>
      {folder ? (
        <CodeFolderIcon open={open} className="code-review-folder-icon" />
      ) : (
        <ActionIcon
          name={supportsCodeNavigation(path) ? "codeDocument" : "document"}
          className="code-review-tree-file-icon"
        />
      )}
    </>
  );
}

export function FileTreeName({ filename, folder }: { filename: string; folder: boolean }) {
  const extensionStart = folder ? -1 : filename.lastIndexOf(".");
  const extension = extensionStart > 0 && filename.length - extensionStart <= 12 ? filename.slice(extensionStart) : "";
  const name = extension ? filename.slice(0, extensionStart) : filename;
  return (
    <span className="code-review-filename code-review-tree-name" aria-hidden="true">
      <span className="code-review-tree-name-stem" dir="auto">
        {name}
      </span>
      {extension && <span className="code-review-tree-extension">{extension}</span>}
    </span>
  );
}

export function FileTreeRow({
  path,
  folder,
  open,
  label,
  current,
  children,
  nameContent,
  onMenu,
  onActivate,
  focusTree,
  onKeep,
  ...button
}: Omit<ComponentPropsWithRef<"button">, "onClick" | "onContextMenu" | "onDoubleClick"> & {
  path: string;
  folder: boolean;
  open: boolean;
  label: string;
  current: boolean;
  nameContent?: ReactNode;
  onMenu?: (event: React.MouseEvent<HTMLButtonElement> | React.KeyboardEvent<HTMLButtonElement>) => void;
  onActivate: (event: React.MouseEvent<HTMLButtonElement>) => void;
  focusTree?: () => void;
  onKeep?: () => void;
}) {
  return (
    <button
      type="button"
      data-code-row=""
      aria-current={current || undefined}
      aria-haspopup={onMenu ? "menu" : undefined}
      aria-keyshortcuts={onMenu ? "Shift+F10" : undefined}
      aria-label={label}
      aria-expanded={folder ? open : undefined}
      title={path}
      {...button}
      onContextMenu={onMenu}
      onKeyDown={
        onMenu
          ? (event) => {
              if (isCodeContextMenuKey(event)) onMenu(event);
            }
          : undefined
      }
      onClick={(event) => {
        if (focusTree) focusTree();
        else event.currentTarget.focus({ preventScroll: true });
        onActivate(event);
      }}
      onDoubleClick={folder ? undefined : onKeep}
    >
      <FileTreeIcon folder={folder} open={open} path={path} />
      {nameContent ?? <FileTreeName filename={label} folder={folder} />}
      {children}
    </button>
  );
}

export interface InlineEntryEdit {
  id: number;
  directory: string;
  kind: CodeNewEntryKind;
  initialName?: string;
  failure?: (error: unknown) => string;
  rename?: { path: string; name: string };
  save: (name: string) => Promise<string>;
  onSaved: (path: string) => void;
  onDismiss: (restoreFocus?: boolean) => void;
}

export function InlineEntryField({ entry, expanded = false }: { entry: InlineEntryEdit; expanded?: boolean }) {
  const { t } = useI18n();
  const [name, setName] = useState(entry.rename?.name ?? entry.initialName ?? "");
  const inputRef = useRef<HTMLInputElement>(null);
  const closedRef = useRef(false);
  const submittingRef = useRef(false);
  const errorId = useId();
  const mutation = useMutation({
    mutationFn: entry.save,
    onSuccess: (savedPath) => {
      closedRef.current = true;
      entry.onSaved(savedPath);
    },
    onError: () => {
      submittingRef.current = false;
    },
    networkMode: "always",
  });
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.scrollIntoView?.({ block: "nearest" });
    input.focus({ preventScroll: true });
    input.select();
  }, []);
  useLayoutEffect(() => {
    if (mutation.isError) inputRef.current?.focus({ preventScroll: true });
  }, [mutation.isError]);
  const error = mutation.error instanceof Error ? mutation.error.message : String(mutation.error);
  const errorMessage =
    error === "invalid" || error === "codeReviewEntryInvalidName"
      ? "codeReview.files.invalidName"
      : error === "exists" || error === "codeReviewEntryExists"
        ? "codeReview.files.alreadyExists"
        : entry.rename
          ? "codeReview.files.renameFailed"
          : "codeReview.files.createFailed";
  const cancel = (restoreFocus: boolean) => {
    if (closedRef.current || submittingRef.current) return;
    closedRef.current = true;
    entry.onDismiss(restoreFocus);
  };
  const trimmed = name.trim();
  const submit = (restoreFocus: boolean) => {
    if (closedRef.current || submittingRef.current) return;
    if (!trimmed || name === entry.rename?.name || trimmed === entry.rename?.name) {
      cancel(restoreFocus && Boolean(entry.rename));
      return;
    }
    submittingRef.current = true;
    mutation.mutate(trimmed);
  };
  return (
    <>
      <div className="code-review-tree-inline-row">
        <FileTreeIcon folder={entry.kind === "folder"} path={name} open={expanded} />
        <input
          ref={inputRef}
          type="text"
          className="code-review-tree-inline-input"
          value={name}
          maxLength={255}
          readOnly={mutation.isPending}
          aria-busy={mutation.isPending || undefined}
          aria-label={t(
            entry.rename
              ? "codeReview.files.renameTitle"
              : entry.kind === "file"
                ? "codeReview.files.newFile"
                : "codeReview.files.newFolder",
          )}
          aria-invalid={mutation.isError || undefined}
          aria-describedby={mutation.isError ? errorId : undefined}
          aria-errormessage={mutation.isError ? errorId : undefined}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            if (mutation.isPending) return;
            setName(event.target.value);
            if (mutation.isError) mutation.reset();
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancel(true);
            } else if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              submit(true);
            }
          }}
          onBlur={(event) => {
            const movingToToolbar =
              event.relatedTarget instanceof Element &&
              Boolean(event.relatedTarget.closest(".code-review-header-actions, .code-review-activity"));
            if (movingToToolbar || mutation.isError) cancel(false);
            else submit(false);
          }}
        />
      </div>
      {mutation.isError && (
        <div id={errorId} className="code-review-tree-inline-error" role="alert">
          {entry.failure?.(mutation.error) ?? t(errorMessage)}
        </div>
      )}
    </>
  );
}
