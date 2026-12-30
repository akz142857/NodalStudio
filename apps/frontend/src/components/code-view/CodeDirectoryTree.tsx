import { Fragment, memo, useCallback, useMemo, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type CSSProperties, type KeyboardEvent, type MouseEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import type { CodeReviewChange, CodeReviewCompactFolders, CodeReviewPlatform } from "../../platform/code-review";
import { CODE_SHORTCUTS, formatCommandShortcut } from "../command-shortcuts";
import { IconButton } from "../IconButton";
import { SchemaObjectMenu } from "../SchemaObjectMenu";
import { FileTreeRow, InlineEntryField, type InlineEntryEdit } from "./FileTreeEntry";
export type { InlineEntryEdit } from "./FileTreeEntry";
import type { ReadingMode } from "./code-review-checks";
import { codeReviewKeys } from "./code-review-query-keys";
import { treeEntryKey, type ChangedPaths, type TreeEntry } from "./code-directory-tree-utils";
import { compareFileNames } from "./file-sort";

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

export function FileViewOptions({ compactFolders, showHidden, hideGitIgnored, toggleCompactFolders, toggleHidden, toggleHideGitIgnored, wordWrap, toggleWordWrap, autoSave, toggleAutoSave, confirmPaste }: {
  compactFolders: boolean;
  showHidden: boolean;
  hideGitIgnored: boolean;
  toggleCompactFolders: () => void;
  toggleHidden: () => void;
  toggleHideGitIgnored: () => void;
  wordWrap: boolean;
  toggleWordWrap: () => void;
  autoSave: boolean;
  toggleAutoSave?: () => void;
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
        { label: t("codeReview.hideGitIgnored"), checked: hideGitIgnored, checkbox: true, run: toggleHideGitIgnored },
        { label: t("codeReview.wordWrap"), checked: wordWrap, checkbox: true, separatorBefore: true, run: toggleWordWrap,
          trailing: <kbd className="schema-menu-shortcut" aria-hidden="true">{formatCommandShortcut(CODE_SHORTCUTS["word-wrap"])}</kbd> },
        ...(toggleAutoSave ? [{ label: t("codeReview.edit.autoSave"), checked: autoSave, checkbox: true, run: toggleAutoSave }] : []),
        ...(confirmPaste ? [{ label: t("codeReview.files.confirmFinderPaste"), checked: confirmPaste.checked, checkbox: true, run: confirmPaste.toggle }] : []),
      ]} onClose={(restoreFocus) => {
        setAnchor(undefined);
        if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
      }} />}
  </>;
}

const noChangedPaths: ChangedPaths = new Map();

interface DirectoryProps {
  api: Pick<CodeReviewPlatform, "directory">;
  projectId: string;
  path: string;
  depth?: number;
  active?: string;
  selection?: ReadonlySet<string>;
  multiSelect?: boolean;
  onPickPasteFolder?: (row: HTMLButtonElement, path: string) => void;
  onOpen: (path: string, mode: ReadingMode, options?: { preview?: boolean }) => void;
  onFileMenu?: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, path: string, source: "tree") => void;
  onFolderMenu?: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, path: string) => void;
  reveal?: { path: string };
  showHidden: boolean;
  hideGitIgnored?: boolean;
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
  movable?: boolean;
}

// The workspace recreates menu and editor callbacks on status changes. Keep
// the tree stable while calling the latest committed handlers on interaction.
function useTreeAction<Args extends unknown[]>(action: (...args: Args) => void) {
  const latest = useRef(action);
  useLayoutEffect(() => { latest.current = action; }, [action]);
  return useCallback((...args: Args) => latest.current(...args), []);
}

export function DirectoryTree(props: DirectoryProps) {
  const open = useTreeAction(props.onOpen);
  const toggle = useTreeAction(props.onToggle);
  const pick = useTreeAction((row: HTMLButtonElement, path: string) => props.onPickPasteFolder?.(row, path));
  const fileMenu = useTreeAction((event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, path: string) => props.onFileMenu?.(event, path, "tree"));
  const folderMenu = useTreeAction((event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, path: string) => props.onFolderMenu?.(event, path));
  return <DirectoryBranch {...props} onOpen={open} onToggle={toggle}
    onPickPasteFolder={props.onPickPasteFolder && pick} onFileMenu={props.onFileMenu && fileMenu}
    onFolderMenu={props.onFolderMenu && folderMenu} />;
}

const DirectoryBranch = memo(function DirectoryBranch({
  api, projectId, path, depth = 0, active, selection, multiSelect, onPickPasteFolder, onOpen, onFileMenu, onFolderMenu, reveal,
  showHidden, hideGitIgnored = false, compact, changedPaths = noChangedPaths, expanded, onToggle, inlineEdit,
  emptyMessage, showLoading = true, onRefreshError, readDirectory = true, dropFolders, movable,
}: DirectoryProps) {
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
  const showDirectoryError = readDirectory && directory.isError && !(failedRefresh && onRefreshError);
  const changed = changedPaths.get(path);
  const newEntry = inlineEdit?.directory === path && !inlineEdit.rename ? inlineEdit : undefined;
  const isCreatingHere = Boolean(newEntry);
  const { present, visible } = useMemo(() => {
    const workingEntries = readDirectory ? directory.data?.entries ?? [] : [];
    const present = new Set(workingEntries.map(treeEntryKey));
    const missing = [...(changed?.values() ?? [])].filter((entry) => !present.has(treeEntryKey(entry)));
    // Changes can contain files absent from the working tree, including a deleted directory's last file.
    const entries = [...workingEntries, ...missing].sort((a, b) =>
      Number(b.directory) - Number(a.directory) || compareFileNames(a.name, b.name));
    const visible = entries.filter((entry) =>
      (showHidden || !entry.name.startsWith(".")) &&
      (!hideGitIgnored || !entry.ignored || changed?.has(treeEntryKey(entry))));
    return { present, visible };
  }, [readDirectory, directory.data, changed, showHidden, hideGitIgnored]);
  // Cache the common (closed, unselected) case. Expanding one folder
  // should not allocate a new React element for every sibling in the project.
  const live = !directory.isPlaceholderData && !directory.isError;
  const rows = useMemo(() => visible.map(entry => {
    const key = treeEntryKey(entry);
    const onDisk = present.has(key);
    const folder = entry.directory
      ? folderRow(entry, changedPaths, showHidden, Boolean(compact && onDisk && live), inlineEdit)
      : undefined;
    const props = {
      entry, kind: changed?.get(key)?.kind, onDisk, folder, multiSelect, canDrag: movable && onDisk && live,
      rename: inlineEdit?.rename?.path === entry.path && onDisk ? inlineEdit : undefined,
      onOpen, onFileMenu, onFolderMenu, onToggle, onPickPasteFolder, dropFolders,
    };
    return { key, props, idle: <EntryRow key={key} {...props} isOpen={false} isCurrent={false} /> };
  }), [visible, present, changed, changedPaths, showHidden, compact, live, inlineEdit, movable, multiSelect,
    onOpen, onFileMenu, onFolderMenu, onToggle, onPickPasteFolder, dropFolders]);
  // Reusing individual rows still leaves React reconciling every sibling on
  // each arrow key. Keep idle groups intact without adding DOM to the tree.
  // While editing, keep a flat keyed list throughout the tree so inserted
  // siblings cannot move the active input into a different group.
  const groups = useMemo(() => {
    const blocks = [];
    for (let i = 0; i < rows.length; i += 96) {
      const block = rows.slice(i, i + 96);
      blocks.push({ block, idle: <Fragment key={i}>{block.map(row => row.idle)}</Fragment> });
    }
    return blocks;
  }, [rows]);
  const root = useRef<HTMLUListElement>(null);
  const tabStop = useRef<HTMLButtonElement | null>(null);
  // Roving focus changes only two buttons. Keep the last focused row as
  // the keyboard entry point until it is removed or hidden.
  useLayoutEffect(() => {
    const tree = root.current;
    if (!tree || tabStop.current && tree.contains(tabStop.current)) return;
    const row = tree.querySelector<HTMLButtonElement>('button[data-code-row][aria-current="true"]')
      ?? tree.querySelector<HTMLButtonElement>("button[data-code-row]");
    if (row) row.tabIndex = 0;
    tabStop.current = row;
  });
  if (readDirectory && directory.isPending) return showLoading ? <p role="status">{t("navigation.loadingWorkspace")}</p> : null;
  if (showDirectoryError && !changed && !isCreatingHere) return <p role="alert">{t("codeReview.folderFailed")}</p>;
  const isRoot = path === "";
  const firstFileIndex = !newEntry ? -1 : visible.findIndex((entry) => !entry.directory);
  const inlineInsertIndex = !newEntry ? -1
    : newEntry.kind === "folder" ? 0
    : firstFileIndex === -1 ? visible.length : firstFileIndex;
  const renderEntry = ({ key, props, idle }: typeof rows[number]) => {
    const { entry, folder, onDisk } = props;
    const isOpen = entry.directory && expanded.has(entry.path);
    const tail = folder?.tail ?? entry.path;
    const isCurrent = entry.path === active;
    const isSelected = selection ? onDisk && selection.has(tail) : isCurrent;
    const revealThis = reveal && (folder ? folder.paths.includes(reveal.path) : entry.path === reveal.path);
    if (!isOpen && !isSelected && !isCurrent && !revealThis) return idle;
    return <EntryRow key={key} {...props} isOpen={isOpen} isCurrent={isCurrent} isSelected={isSelected} revealRow={revealThis ? revealRow : undefined}
      dragSelection={isSelected && selection && selection.size > 1}>
      {entry.directory && isOpen && <DirectoryBranch api={api} projectId={projectId} path={tail} depth={depth + 1} active={active} selection={selection} multiSelect={multiSelect}
        onPickPasteFolder={onPickPasteFolder} onOpen={onOpen}
        onFileMenu={onFileMenu} onFolderMenu={onFolderMenu} reveal={reveal}
        showHidden={showHidden} hideGitIgnored={hideGitIgnored} compact={compact} changedPaths={changedPaths} expanded={expanded} onToggle={onToggle}
        inlineEdit={inlineEdit} emptyMessage={emptyMessage} showLoading={showLoading} onRefreshError={onRefreshError}
        readDirectory={onDisk || Boolean(readDirectory && directory.data?.limited)} dropFolders={dropFolders} movable={movable} />}
    </EntryRow>;
  };
  return <>
    {showDirectoryError && <p role="alert">{t("codeReview.folderFailed")}</p>}
    {readDirectory && directory.data?.limited && <p role="status">{t("codeReview.limited")}</p>}
    {readDirectory && directory.isSuccess && visible.length === 0 && !isCreatingHere && emptyMessage && <p>{emptyMessage}</p>}
    {(visible.length > 0 || isCreatingHere) && <ul className="code-review-tree" role={isRoot ? "tree" : "group"}
      ref={isRoot ? root : undefined} aria-multiselectable={isRoot && multiSelect || undefined}
      data-code-tree-folder={dropFolders ? path : undefined}
      onFocusCapture={isRoot ? (event) => {
        const row = event.target;
        if (!(row instanceof HTMLButtonElement) || !row.hasAttribute("data-code-row")) return;
        if (tabStop.current === row) return;
        if (tabStop.current) tabStop.current.tabIndex = -1;
        row.tabIndex = 0;
        tabStop.current = row;
      } : undefined}
      aria-label={isRoot ? t("codeReview.files") : undefined}
      style={{ "--code-tree-depth": depth } as CSSProperties}>
      {newEntry ? <>
        {rows.slice(0, inlineInsertIndex).map(renderEntry)}
        <li key={`edit:${newEntry.id}`} className="code-review-tree-inline-edit" role="treeitem">
          <InlineEntryField entry={newEntry} />
        </li>
        {rows.slice(inlineInsertIndex).map(renderEntry)}
      </> : inlineEdit ? rows.map(renderEntry) : groups.map(({ block, idle }) => {
        const touched = block.some(({ props: { entry, folder } }) => entry.path === active
          || selection?.has(folder?.tail ?? entry.path) || (entry.directory && expanded.has(entry.path))
          || (reveal && (folder ? folder.paths.includes(reveal.path) : entry.path === reveal.path)));
        return touched ? <Fragment key={idle.key}>{block.map(renderEntry)}</Fragment> : idle;
      })}
    </ul>}
  </>;
});

type EntryRowProps = Pick<DirectoryProps, "onOpen" | "onFileMenu" | "onFolderMenu" | "onToggle" | "onPickPasteFolder" | "dropFolders" | "multiSelect"> & {
  entry: TreeEntry;
  kind?: TreeEntry["kind"];
  onDisk: boolean;
  canDrag?: boolean;
  isOpen: boolean;
  isCurrent: boolean;
  isSelected?: boolean;
  dragSelection?: boolean;
  rename?: InlineEntryEdit;
  folder?: ReturnType<typeof folderRow>;
  revealRow?: React.Ref<HTMLButtonElement>;
  children?: ReactNode;
};

// Only the selected, expanded or changed rows need to rebuild their icons,
// labels and handlers. React Query shares unchanged entries across refreshes.
const EntryRow = memo(function EntryRow({ entry, kind, onDisk, canDrag, isOpen, isCurrent, isSelected = false, dragSelection, rename, folder, multiSelect,
  revealRow, onOpen, onFileMenu, onFolderMenu, onToggle, onPickPasteFolder, dropFolders, children }: EntryRowProps) {
  const { t } = useI18n();
  const { names, paths, tail } = folder ?? { names: [entry.name], paths: [entry.path], tail: entry.path };
  const ignored = !kind && entry.ignored;
  const status = kind ? t(entry.directory ? folderStatusMessage[kind] : `codeReview.kind.${kind}`)
    : ignored ? t("codeReview.gitIgnored") : undefined;
  const compacted = names.length > 1;
  const label = compacted ? names.join(" / ") : entry.name;
  const menu = entry.directory
    ? onDisk && onFolderMenu && ((event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => {
      const folder = event.type === "contextmenu" && event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-code-folder-path]")?.dataset.codeFolderPath : undefined;
      onFolderMenu(event, folder ?? tail);
    })
    : onFileMenu && ((event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => onFileMenu(event, entry.path, "tree"));
  return <li role="treeitem" aria-label={rename ? undefined : label} aria-expanded={entry.directory ? isOpen : undefined}
    className={rename ? "code-review-tree-inline-edit" : undefined}
    aria-selected={multiSelect ? (onDisk ? isSelected : undefined) : entry.directory && !isCurrent ? undefined : isCurrent}>
    {rename ? <InlineEntryField key={rename.id} entry={rename} expanded={isOpen} /> : <FileTreeRow path={entry.path} folder={entry.directory} open={isOpen} label={label} current={isCurrent && isSelected} tabIndex={-1}
      data-code-entry={multiSelect && onDisk ? tail : undefined}
      data-code-paste-folder={onPickPasteFolder && onDisk ? (entry.directory ? tail : tail.substring(0, tail.lastIndexOf("/"))) : undefined}
      data-code-move-path={canDrag ? tail : undefined}
      data-code-drop-folder={(canDrag || dropFolders) && entry.directory && onDisk ? tail : undefined}
      data-folder-change={entry.directory ? kind : undefined}
      data-ignored={ignored || undefined}
      data-has-status={kind ? "true" : undefined}
      ref={revealRow}
      onMenu={menu || undefined}
      title={status ? `${tail} · ${status}` : tail} aria-description={status}
      onActivate={(event) => {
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
      onKeep={() => onOpen(entry.path, onDisk ? "source" : "diff", { preview: false })}
      nameContent={compacted ? <span className="code-review-compact-name" aria-hidden="true">
        <span className="code-review-filename code-review-compact-prefix">{names.slice(0, -1).map((name, index) => <Fragment key={paths[index]}>
          {index ? " / " : ""}<span data-code-move-path={canDrag && !dragSelection ? paths[index] : undefined}
            data-code-folder-path={paths[index]}>{name}</span>
        </Fragment>)}</span>
        <span className="code-review-compact-separator">/</span>
        <span className="code-review-filename code-review-compact-tail" data-code-folder-path={tail}>{names.at(-1)}</span>
      </span> : undefined}>
      {kind && (entry.directory ? <span className="code-review-tree-folder-status" aria-hidden="true">{folderStatusMarker[kind]}</span>
        : <span className="code-review-kind code-review-tree-file-status" data-kind={kind} aria-hidden="true">{fileStatusMarker[kind]}</span>)}
    </FileTreeRow>}
    {children}
  </li>;
});
