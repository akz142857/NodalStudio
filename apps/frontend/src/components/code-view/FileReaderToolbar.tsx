import type { ReactNode } from "react";
import type { EditorView } from "@codemirror/view";
import { openSearchPanel } from "@codemirror/search";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { copyColumnBlock, selectedText } from "./code-column-selection";
import { CodeFileIcon } from "./CodeFileIcon";
import { isCodeContextMenuKey, useCodeContextMenu } from "./use-code-context-menu";

export function FileReaderToolbar({
  viewSwitcher,
  heading,
  children,
  editor,
  copy,
  text,
}: {
  viewSwitcher?: ReactNode;
  heading: ReactNode;
  children?: ReactNode;
  editor?: { readonly current?: EditorView | null };
  copy?: (value: string) => void;
  text?: string;
}) {
  const { t } = useI18n();
  return (
    <div className="code-review-reader-toolbar">
      <div className="code-review-reader-context">
        {viewSwitcher}
        {heading}
      </div>
      <div className="code-review-reader-actions" role="group" aria-label={t("codeReview.readerActions")}>
        {children}
        {editor && (
          <IconButton
            icon="search"
            className="code-review-tool"
            data-code-find=""
            label={t("codeReview.find")}
            onClick={() => {
              if (editor.current) openSearchPanel(editor.current);
            }}
          />
        )}
        {copy && (
          <IconButton
            icon="copy"
            className="code-review-tool"
            label={t("codeReview.copy")}
            onClick={() => {
              const view = editor?.current;
              if (view && copyColumnBlock(view)) return;
              const state = view?.state;
              const selection = state && selectedText(state);
              copy(selection || (state && !state.readOnly ? state.doc.toString() : text || ""));
            }}
          />
        )}
      </div>
    </div>
  );
}

export function CodeDocumentBreadcrumb({
  displayPath,
  onRevealFolderInTree,
  onRevealFileInTree,
  onRevealInFinder,
  onRevealFolderInFinder,
}: {
  displayPath: string;
  onRevealFolderInTree?: (folderPath: string) => void;
  onRevealFileInTree?: (filePath: string) => void;
  onRevealInFinder?: () => void;
  onRevealFolderInFinder?: (folderPath: string) => void;
}) {
  const { t } = useI18n();
  const contextMenu = useCodeContextMenu();
  const normalizedPath = displayPath.replaceAll("\\", "/");
  const parts = normalizedPath.split("/").filter(Boolean);
  const filename = parts.pop() ?? displayPath;

  const finderMenu = <T extends HTMLElement>(name: string, reveal?: () => void, addTabIndex = false) =>
    reveal
      ? {
          ...(addTabIndex ? { tabIndex: 0 } : {}),
          "aria-haspopup": "menu" as const,
          "aria-keyshortcuts": "Shift+F10",
          onContextMenu: (event: React.MouseEvent<T>) => contextMenu.showFinder(event, name, reveal),
          onKeyDown: (event: React.KeyboardEvent<T>) => {
            if (isCodeContextMenuKey(event)) contextMenu.showFinder(event, name, reveal);
          },
        }
      : {};

  return (
    <>
      <nav className="code-review-document-path" aria-label={t("codeReview.filePath")} title={displayPath}>
        <ol role="list">
          {parts.length > 1 && (
            <li className="code-review-document-overflow" aria-hidden="true">
              …
            </li>
          )}
          {parts.map((part, index) => {
            const folderPath = parts.slice(0, index + 1).join("/");
            const revealInFinder = onRevealFolderInFinder ? () => onRevealFolderInFinder(folderPath) : undefined;
            return (
              <li key={folderPath} className="code-review-document-folder">
                {index > 0 && <ActionIcon name="chevronRight" />}
                {onRevealFolderInTree ? (
                  <button
                    type="button"
                    className="code-review-crumb-btn"
                    title={t("codeReview.revealFolderInFiles", { path: folderPath })}
                    onClick={() => onRevealFolderInTree(folderPath)}
                    {...finderMenu<HTMLButtonElement>(part, revealInFinder)}
                  >
                    <span>{part}</span>
                  </button>
                ) : (
                  <span {...finderMenu<HTMLSpanElement>(part, revealInFinder, true)}>{part}</span>
                )}
              </li>
            );
          })}
          <li className="code-review-document-file" aria-current="page">
            {parts.length > 0 && <ActionIcon name="chevronRight" />}
            <h2>
              {onRevealFileInTree ? (
                <button
                  type="button"
                  className="code-review-crumb-btn code-review-crumb-file-btn"
                  title={t("codeReview.revealFileInFiles", { path: normalizedPath })}
                  onClick={() => onRevealFileInTree(normalizedPath)}
                  {...finderMenu<HTMLButtonElement>(filename, onRevealInFinder)}
                >
                  <CodeFileIcon path={displayPath} />
                  <span>{filename}</span>
                </button>
              ) : (
                <span
                  className="code-review-crumb-file-static"
                  {...finderMenu<HTMLSpanElement>(filename, onRevealInFinder, true)}
                >
                  <CodeFileIcon path={displayPath} />
                  <span>{filename}</span>
                </span>
              )}
            </h2>
          </li>
        </ol>
      </nav>
      {contextMenu.surface}
    </>
  );
}
