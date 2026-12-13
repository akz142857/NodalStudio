import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import type { CodeReviewChange, CodeReviewCompactFolders, CodeReviewPlatform } from "../../platform/code-review";
import { IconButton } from "../IconButton";
import { SchemaObjectMenu } from "../SchemaObjectMenu";
import { FileTreeIcon, FileTreeName, InlineEntryField, type InlineEntryEdit } from "./FileTreeEntry";
export type { InlineEntryEdit } from "./FileTreeEntry";
import type { ReadingMode } from "./code-review-checks";
import { codeReviewKeys } from "./code-review-query-keys";
import { treeEntryKey, type ChangedPaths, type TreeEntry } from "./code-directory-tree-utils";
import { isCodeContextMenuKey } from "./use-code-context-menu";

const fileStatusMarker: Record<CodeReviewChange["kind"], string> = {
  added: "A", modified: "M", deleted: "D", renamed: "R", conflict: "!",
};
const folderStatusMessage = {
  added: "codeReview.folderContainsAdded",
  modified: "codeReview.folderContainsChanges",
  deleted: "codeReview.folderContainsDeleted",
  renamed: "codeReview.folderContainsChanges",
  conflict: "codeReview.folderContainsConflicts",
} as const;
const folderStatusMarker: Partial<Record<CodeReviewChange["kind"], string>> = {
  added: "+", modified: "•", renamed: "•", deleted: "−", conflict: "!",
};

function folderRow(entry: TreeEntry, changedPaths: ChangedPaths, showHidden: boolean, compact: boolean, edit?: InlineEntryEdit) {
  const names = [entry.name];
  const paths = [entry.path];
  let path = entry.path;
  if (compact && entry.directory) {
    for (const name of entry.compactSegments ?? []) {
      if (edit?.directory === path || edit?.rename?.path === path) break;
      const child = `${path}/${name}`;
      const changed = changedPaths.get(path);
      if ((!showHidden && name.startsWith(".")) || (changed && [...changed.values()].some((sibling) =>
        (showHidden || !sibling.name.startsWith(".")) && (!sibling.directory || sibling.path !== child)))) break;
      names.push(name);
      paths.push(child);
      path = child;
    }
  }
  return { names, paths, tail: path };
}

export function FileViewOptions({ compactFolders, showHidden, toggleCompactFolders, toggleHidden, confirmPaste }: {
  compactFolders: boolean;
  showHidden: boolean;
  toggleCompactFolders: () => void;
  toggleHidden: () => void;
  confirmPaste?: { checked: boolean; toggle: () => void };
}) {
  const { t } = useI18n();
  const [anchor, setAnchor] = useState<HTMLButtonElement>();
  const label = t("codeReview.fileViewOptions");
  return <>
    <IconButton icon="sliders" label={label} className="code-review-tool" aria-haspopup="menu" aria-expanded={Boolean(anchor)}
      onClick={(event) => setAnchor(anchor ? undefined : event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown") return;
        event.preventDefault();
        setAnchor(event.currentTarget);
      }} />
    {anchor && <SchemaObjectMenu anchor={anchor} name={label} showName={false} className="code-review-view-options"
      actions={[
        { label: t("codeReview.compactFolders"), checked: compactFolders, checkbox: true, run: toggleCompactFolders },
        { label: t("codeReview.showHidden"), checked: showHidden, checkbox: true, run: toggleHidden },
        ...(confirmPaste ? [{ label: t("codeReview.files.confirmFinderPaste"), checked: confirmPaste.checked, checkbox: true, run: confirmPaste.toggle }] : []),
      ]} onClose={(restoreFocus) => {
        setAnchor(undefined);
        if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
      }} />}
  </>;
}

const noChangedPaths: ChangedPaths = new Map();

export function DirectoryTree({ api, projectId, path, depth = 0, active, focusedKey, onFocusRow, onPickPasteFolder, onOpen, onFileMenu, onFolderMenu, reveal, showHidden, compact, changedPaths = noChangedPaths, expanded, onToggle, inlineEdit, emptyMessage, showLoading = true, onRefreshError, readDirectory = true, dropFolders }: {
  api: Pick<CodeReviewPlatform, "directory">;
  projectId: string;
  path: string;
  depth?: number;
  active?: string;
  focusedKey?: string;
  onFocusRow?: (key: string) => void;
  onPickPasteFolder?: (row: HTMLButtonElement, path: string) => void;
  onOpen: (path: string, mode: ReadingMode, options?: { preview?: boolean }) => void;
  onFileMenu?: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, path: string, source: "tree") => void;
  onFolderMenu?: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, path: string) => void;
  reveal?: { path: string };
  showHidden: boolean;
  compact?: CodeReviewCompactFolders;
  changedPaths?: ChangedPaths;
  expanded: ReadonlySet<string>;
  onToggle: (paths: string[]) => void;
  inlineEdit?: InlineEntryEdit;
  emptyMessage?: string;
  showLoading?: boolean;
  onRefreshError?: () => void;
  readDirectory?: boolean;
  dropFolders?: boolean;
}) {
  const { t } = useI18n();
  const directory = useQuery({
    queryKey: codeReviewKeys.directory(projectId, path, compact),
    queryFn: () => api.directory(projectId, path, compact),
    placeholderData: (previous, query) => query?.queryKey[3] === path ? previous : undefined,
    retry: false,
    staleTime: Infinity,
    enabled: readDirectory,
  });
  const revealRow = useRef<HTMLButtonElement>(null);
  const lastReveal = useRef<typeof reveal>(undefined);
  const failedRefresh = readDirectory && directory.isRefetchError;
  useEffect(() => {
    if (failedRefresh) onRefreshError?.();
  }, [directory.errorUpdateCount, failedRefresh, onRefreshError]);
  useLayoutEffect(() => {
    const row = revealRow.current;
    if (!row || lastReveal.current === reveal) return;
    lastReveal.current = reveal;
    row.scrollIntoView?.({ block: "nearest" });
    row.focus({ preventScroll: true });
  }, [reveal, directory.data, changedPaths]);
  if (readDirectory && directory.isPending) return showLoading ? <p role="status">{t("navigation.loadingWorkspace")}</p> : null;
  const showDirectoryError = readDirectory && directory.isError && !(failedRefresh && onRefreshError);
  const changed = changedPaths.get(path);
  const newEntry = inlineEdit?.directory === path && !inlineEdit.rename ? inlineEdit : undefined;
  const isCreatingHere = Boolean(newEntry);
  if (showDirectoryError && !changed && !isCreatingHere) return <p role="alert">{t("codeReview.folderFailed")}</p>;
  const workingEntries = readDirectory ? directory.data?.entries ?? [] : [];
  const present = new Set(workingEntries.map(treeEntryKey));
  const missing = [...(changed?.values() ?? [])].filter((entry) => !present.has(treeEntryKey(entry)));
  // Changes can contain files absent from the working tree, including a deleted directory's last file.
  const entries = missing.length === 0 ? workingEntries : [...workingEntries, ...missing].sort((a, b) =>
    Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
  const visible = entries.filter((entry) => showHidden || !entry.name.startsWith("."));
  const isRoot = path === "";
  const firstFileIndex = visible.findIndex((entry) => !entry.directory);
  const inlineInsertIndex = !newEntry ? -1
    : newEntry.kind === "folder" ? 0
    : firstFileIndex === -1 ? visible.length : firstFileIndex;
  const hasVisibleFocused = focusedKey !== undefined && visible.some((entry) => treeEntryKey(entry) === focusedKey);
  const renderEntry = (entry: TreeEntry, index: number) => {
      const key = treeEntryKey(entry);
      const kind = changed?.get(key)?.kind;
      const status = kind ? t(entry.directory ? folderStatusMessage[kind] : `codeReview.kind.${kind}`) : undefined;
      const onDisk = present.has(key);
      const isOpen = expanded.has(entry.path);
      const isCurrent = entry.path === active;
      const rename = inlineEdit?.rename?.path === entry.path && onDisk ? inlineEdit : undefined;
      const { names, paths, tail } = folderRow(entry, changedPaths, showHidden,
        Boolean(compact && onDisk && !directory.isPlaceholderData && !directory.isError), inlineEdit);
      const compacted = names.length > 1;
      const label = compacted ? names.join(" / ") : entry.name;
      const menu = entry.directory
        ? onDisk && onFolderMenu && ((event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => {
          const folder = event.type === "contextmenu" && event.target instanceof Element
            ? event.target.closest<HTMLElement>("[data-code-folder-path]")?.dataset.codeFolderPath : undefined;
          onFolderMenu(event, folder ?? tail);
        })
        : onFileMenu && ((event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => onFileMenu(event, entry.path, "tree"));
      const tabbable = focusedKey ? key === focusedKey : isRoot && !hasVisibleFocused && (active ? entry.path === active : index === 0)
        ? true : isRoot && index === 0 && !visible.some((item) => !item.directory && item.path === active);
      return <li key={key} role="treeitem" aria-label={rename ? undefined : label} aria-expanded={entry.directory ? isOpen : undefined}
        className={rename ? "code-review-tree-inline-edit" : undefined}
        aria-selected={entry.directory && !isCurrent ? undefined : isCurrent}>
        {rename ? <InlineEntryField key={rename.id} entry={rename} expanded={isOpen} /> : <button type="button" data-code-row="" tabIndex={tabbable ? 0 : -1}
          data-code-paste-folder={onPickPasteFolder && entry.directory && onDisk ? tail : undefined}
          data-code-drop-folder={dropFolders && entry.directory && onDisk ? tail : undefined}
          aria-current={isCurrent || undefined}
          data-folder-change={entry.directory ? kind : undefined}
          data-has-status={status ? "true" : undefined}
          ref={reveal && paths.includes(reveal.path) ? revealRow : undefined}
          aria-haspopup={menu ? "menu" : undefined} aria-keyshortcuts={menu ? "Shift+F10" : undefined}
          onFocus={() => onFocusRow?.(key)}
          onContextMenu={menu || undefined}
          onKeyDown={menu ? (event) => { if (isCodeContextMenuKey(event)) menu(event); } : undefined}
          aria-label={label}
          title={status ? `${tail} · ${status}` : tail} aria-description={status}
          aria-expanded={entry.directory ? isOpen : undefined}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            if (!entry.directory) {
              onOpen(entry.path, onDisk ? "source" : "diff", { preview: true });
              return;
            }
            if (onDisk && onPickPasteFolder) {
              const segment = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-code-folder-path]") : null;
              onPickPasteFolder(event.currentTarget, segment?.dataset.codeFolderPath ?? tail);
            }
            onToggle(paths);
          }}
          onDoubleClick={entry.directory ? undefined : () => onOpen(entry.path, onDisk ? "source" : "diff", { preview: false })}>
          <FileTreeIcon folder={entry.directory} path={entry.path} open={isOpen} />
          {compacted ? <span className="code-review-compact-name" aria-hidden="true">
            <span className="code-review-filename code-review-compact-prefix">{names.slice(0, -1).map((name, index) => <Fragment key={paths[index]}>
              {index ? " / " : ""}<span data-code-folder-path={paths[index]}>{name}</span>
            </Fragment>)}</span>
            <span className="code-review-compact-separator">/</span>
            <span className="code-review-filename code-review-compact-tail" data-code-folder-path={tail}>{names.at(-1)}</span>
          </span> : <FileTreeName filename={entry.name} folder={entry.directory} />}
          {kind && (entry.directory ? <span className="code-review-tree-folder-status" aria-hidden="true">{folderStatusMarker[kind]}</span>
            : <span className="code-review-kind code-review-tree-file-status" data-kind={kind} aria-hidden="true">{fileStatusMarker[kind]}</span>)}
        </button>}
        {entry.directory && isOpen && <DirectoryTree api={api} projectId={projectId} path={tail} depth={depth + 1} active={active}
          focusedKey={focusedKey} onFocusRow={onFocusRow} onPickPasteFolder={onPickPasteFolder} onOpen={onOpen}
          onFileMenu={onFileMenu} onFolderMenu={onFolderMenu} reveal={reveal}
          showHidden={showHidden} compact={compact} changedPaths={changedPaths} expanded={expanded} onToggle={onToggle}
          inlineEdit={inlineEdit} emptyMessage={emptyMessage} showLoading={showLoading} onRefreshError={onRefreshError}
          readDirectory={onDisk || Boolean(readDirectory && directory.data?.limited)} dropFolders={dropFolders} />}
      </li>;
  };
  return <>
    {showDirectoryError && <p role="alert">{t("codeReview.folderFailed")}</p>}
    {readDirectory && directory.data?.limited && <p role="status">{t("codeReview.limited")}</p>}
    {readDirectory && directory.isSuccess && visible.length === 0 && !isCreatingHere && emptyMessage && <p>{emptyMessage}</p>}
    {(visible.length > 0 || isCreatingHere) && <ul className="code-review-tree" role={isRoot ? "tree" : "group"}
      aria-label={isRoot ? t("codeReview.files") : undefined}
      style={{ "--code-tree-depth": depth } as CSSProperties}>
      {newEntry ? <>
        {visible.slice(0, inlineInsertIndex).map((entry, index) => renderEntry(entry, index))}
        <li key={`edit:${newEntry.id}`} className="code-review-tree-inline-edit" role="treeitem">
          <InlineEntryField entry={newEntry} />
        </li>
        {visible.slice(inlineInsertIndex).map((entry, index) => renderEntry(entry, index + inlineInsertIndex))}
      </> : visible.map((entry, index) => renderEntry(entry, index))}
    </ul>}
  </>;
}
