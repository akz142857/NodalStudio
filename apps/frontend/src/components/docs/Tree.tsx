import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { treeNavigation } from "../code-view/code-directory-tree-utils";
import { navigateFileResults, parseFileTarget } from "../code-view/file-search-shortcuts";
import {
  FileSearchField,
  FileSearchScope,
  QuickOpenDialog,
  QuickFileOption,
  type FileSearchMode,
} from "../code-view/FileSearch";
import { useTreeMove } from "../code-view/use-tree-move";
import { useNativeTreeDrop, type SystemFileProps } from "../code-view/use-system-files";
import { usesAppleKeyboard } from "../command-shortcuts";
import { usePopupPointerFocus } from "../use-popup-pointer-focus";
import { revealListItem } from "../popup-layout";
import { useI18n } from "../../i18n";
import { docs, type DocsListOptions, type Entry, type Root, type Results } from "../../platform/docs";
import { ActionIcon } from "../ActionIcon";
import { FileTreeRow, InlineEntryField, type InlineEntryEdit } from "../code-view/FileTreeEntry";
import { CodeFileIcon } from "../code-view/CodeFileIcon";
import { isKeyboardComposing } from "../keyboard-composition";
import { leaf, parent, topLevelPaths, under, isText } from "./session";
import { errorText } from "./error";
import { collectTreeSelection } from "./tree-selection";

export type TreeShortcutAction =
  | { kind: "rename"; entry: Entry; row: number }
  | { kind: "trash"; paths: string[] }
  | { kind: "cut"; paths: string[] }
  | { kind: "copy"; paths: string[] }
  | { kind: "paste"; targetDir: string }
  | { kind: "selectAll"; paths: string[] }
  | { kind: "clearSelection" };

interface TreeProps {
  root: Root;
  revision: number;
  hidden?: boolean;
  selected: string[];
  active?: string;
  choose: (path: string, multi: boolean) => void;
  menu: (event: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>, entry: Entry, index: number) => void;
  edit?: InlineEntryEdit & { row: number };
  keep?: (path: string) => void;
  reveal?: { path: string; active?: string };
  revealParent: (path: string) => void;
  expanded?: string[];
  onExpandedChange?: (next: string[] | ((prev: string[]) => string[])) => void;
  listOptions?: DocsListOptions;
  autoReveal?: boolean;
  dirtyPaths?: ReadonlySet<string>;
  cutPaths?: ReadonlySet<string>;
  onSelectChange?: (paths: string[]) => void;
  onFocusEntry?: (entry: Entry | undefined, row: number) => void;
  onMove?: (sources: string[], targetDir: string) => void;
  onShortcutAction?: (action: TreeShortcutAction) => void;
  movable?: boolean;
  treeDrop?: SystemFileProps["treeDrop"];
  onFinderDrop?: (folder: string, token: string | null) => void;
}

const rowHeight = 28;
interface SelectionRequest {
  clipboard?: "copy" | "cut";
}
function pageAt(top: number) {
  // Native pages hold 128 rows. Recenter in 32-row steps, with overlap in both directions.
  return Math.max(0, Math.floor(top / rowHeight / 32) * 32 - 32);
}

function ancestorDirs(path: string): string[] {
  if (!path.includes("/")) return [];
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

function folderAncestors(dir: string): string[] {
  if (!dir) return [];
  const parts = dir.split("/");
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

export function Tree({
  root,
  revision,
  active,
  selected,
  choose,
  menu,
  hidden,
  edit,
  keep,
  reveal,
  revealParent,
  expanded: controlledExpanded,
  onExpandedChange,
  listOptions,
  autoReveal = true,
  dirtyPaths,
  cutPaths,
  onSelectChange,
  onFocusEntry,
  onMove,
  onShortcutAction,
  movable = false,
  treeDrop,
  onFinderDrop,
}: TreeProps) {
  const { t } = useI18n();
  const id = useId();
  const [localExpanded, setLocalExpanded] = useState<string[]>([]);
  const expanded = controlledExpanded ?? localExpanded;
  const toggle = onExpandedChange ?? setLocalExpanded;
  const [prior, remember] = useState<string>();
  const [cursor, move] = useState<number>();
  const [typeahead, setTypeahead] = useState("");
  const typeaheadTimer = useRef<number | undefined>(undefined);
  const anchorRef = useRef<{ index: number; key: string } | undefined>(undefined);
  const pending = useRef<SelectionRequest | undefined>(undefined);
  const [selection, setSelection] = useState<{ owner: string; key: string; failed?: string }>();
  const selectedPaths = useMemo(() => new Set(selected), [selected]);

  const focus = reveal && reveal.active === active ? reveal.path : autoReveal ? active : undefined;
  const [request, requested] = useState(reveal);
  if (focus !== prior || request !== reveal) {
    requested(reveal);
    move(undefined);
    remember(focus);
  }

  const editDirectory = edit?.directory;
  useLayoutEffect(() => {
    const needed = [
      ...(focus?.includes("/") ? ancestorDirs(focus) : []),
      ...(editDirectory ? folderAncestors(editDirectory) : []),
    ];
    if (needed.length === 0) return;
    toggle((prev) => {
      const next = [...new Set([...needed, ...prev])];
      return next.length > prev.length && next.length <= 256 ? next : prev;
    });
  }, [focus, reveal, editDirectory, toggle]);

  const [offset, shift] = useState(0);
  const pane = useRef<HTMLDivElement>(null);
  const pasteTarget = useRef<{ row: string; folder: string } | "root" | undefined>(undefined);

  const compactFolders = listOptions?.compactFolders ?? true;
  const showHidden = listOptions?.showHidden ?? false;
  const sortOrder = listOptions?.sortOrder ?? "name";
  const isDefaultListOptions = !listOptions || (compactFolders && !showHidden && sortOrder === "name");
  const viewKey = JSON.stringify([root.id, compactFolders, showHidden, sortOrder]);
  const listKey = JSON.stringify([viewKey, revision, expanded]);

  const { data, error, isFetching, isPlaceholderData, refetch } = useQuery({
    enabled: !hidden,
    queryKey: ["docs-tree", root.id, revision, expanded, offset, focus, compactFolders, showHidden, sortOrder],
    queryFn: async () => ({
      ...(isDefaultListOptions
        ? await docs.list(root, offset, expanded, focus)
        : await docs.list(root, offset, expanded, focus, { compactFolders, showHidden, sortOrder })),
      offset,
      viewKey,
      listKey,
    }),
    placeholderData: (previous) => previous?.viewKey === viewKey ? previous : undefined,
    networkMode: "always",
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  const revealed = useRef<string | undefined>(undefined);

  useEffect(
    () => () => {
      window.clearTimeout(typeaheadTimer.current);
    },
    [],
  );

  useLayoutEffect(() => {
    revealed.current = undefined;
    if (reveal) pane.current?.focus({ preventScroll: true });
  }, [reveal]);

  useLayoutEffect(() => {
    const host = pane.current;
    if (!focus) {
      revealed.current = undefined;
      return;
    }
    if (edit || !host || hidden || isPlaceholderData || data?.position == null || revealed.current === focus) return;
    revealed.current = focus;
    const top = data.position * rowHeight;
    if (top < host.scrollTop || top + rowHeight > host.scrollTop + host.clientHeight) {
      host.scrollTop = Math.max(0, top - Math.floor(host.clientHeight / 2));
    }
  }, [focus, hidden, data?.position, isPlaceholderData, reveal, edit]);

  const total = data?.total ?? 0;
  // Unwatched folders refresh on every timer tick. The native snapshot lets
  // the anchor survive a poll that found exactly the same ordered paths.
  const selectionKey = JSON.stringify([
    viewKey, expanded, root.watching || !data?.snapshot ? revision : null,
    total, data?.revision, data?.snapshot, hidden, edit?.id,
  ]);
  const selecting = selection?.key === selectionKey && !selection.failed;
  const stale = data?.listKey !== listKey;
  if (selection && selection.key !== selectionKey) {
    setSelection(selection.owner !== root.id || hidden || edit ? undefined : {
      owner: root.id, key: selectionKey, failed: selection.failed ?? t("docs.selectionChanged"),
    });
  }
  useLayoutEffect(() => () => {
    pending.current = undefined;
  }, [selectionKey]);
  const inserting = edit && !edit.rename;
  const editRow = Math.min(edit?.row ?? 0, total);
  const editDepth = editDirectory ? editDirectory.split("/").length : 0;
  const position = Math.max(0, Math.min(cursor ?? data?.position ?? 0, total - 1));
  const current = data?.entries[position - data.offset];
  const canDrop = !!onFinderDrop && !!treeDrop && !!data && !hidden && !edit && !selecting && !stale;
  useNativeTreeDrop(treeDrop, pane, canDrop, (folder, token) => onFinderDrop?.(folder, token));

  function paste(target: EventTarget) {
    if (pending.current || selection?.failed || stale || edit || hidden) return;
    const row = target instanceof Element ? target.closest<HTMLElement>("[data-code-paste-folder]") : null;
    const picked = pasteTarget.current;
    const targetDir = row?.dataset.codePasteFolder ?? (picked === "root" || !current ? ""
      : picked?.row === current.path ? picked.folder : current.folder ? current.path : parent(current.path));
    onShortcutAction?.({ kind: "paste", targetDir });
  }

  useEffect(() => {
    onFocusEntry?.(current, position);
  }, [current, position, onFocusEntry]);

  const treeMove = useTreeMove(
    Boolean(movable && onMove && !edit && !selecting && !stale),
    (folder) => {
      toggle((prev) => (prev.includes(folder) || prev.length >= 256 ? prev : [...prev, folder]));
    },
    (source, targetDir) => {
      onMove?.([source], targetDir);
    },
    {
      resolveSources: (source) =>
        selectedPaths.has(source) && selected.length > 1 ? topLevelPaths(selected) : [source],
      moveMany: (sources, targetDir) => {
        onMove?.(topLevelPaths(sources), targetDir);
      },
      formatMultiLabel: (count) => t("docs.clipboardCount", { count }),
    },
  );

  function activate(entry: Entry, multi = false) {
    if (stale) return;
    cancelSelection();
    if (multi && onSelectChange) {
      const next = selectedPaths.has(entry.path)
        ? selected.filter((item) => item !== entry.path)
        : [...selected, entry.path];
      onSelectChange(next);
      return;
    }
    if (!entry.folder) {
      choose(entry.path, multi);
      return;
    }
    if (onSelectChange && selected.length > 1) onSelectChange([entry.path]);
    if (!expanded.includes(entry.path) && expanded.length >= 256) return;
    // Toggling changes the row order below this folder. Keep the cursor on the
    // folder and start the next range against the updated list.
    anchorRef.current = undefined;
    toggle((prev) =>
      prev.includes(entry.path) ? prev.filter((path) => !under(path, entry.path)) : [...prev, entry.path],
    );
  }

  function cancelSelection() {
    pending.current = undefined;
    setSelection(undefined);
  }

  function selectRows(start: number, end: number, apply: (paths: string[]) => void) {
    if (!data || stale || end <= start) return;
    cancelSelection();
    if (start >= data.offset && end <= data.offset + data.entries.length) {
      apply(data.entries.slice(start - data.offset, end - data.offset).map((entry) => entry.path));
      return;
    }
    const request: SelectionRequest = {};
    pending.current = request;
    setSelection({ owner: root.id, key: selectionKey });
    const currentRequest = () => pending.current === request;
    void collectTreeSelection(
      data, start, end,
      (next) => docs.list(root, next, expanded, focus, listOptions, end),
      currentRequest,
    ).then((paths) => {
      if (!paths || !currentRequest()) return;
      cancelSelection();
      apply(paths);
      if (request.clipboard) onShortcutAction?.({ kind: request.clipboard, paths });
    }, (err: unknown) => {
      if (!currentRequest()) return;
      pending.current = undefined;
      anchorRef.current = undefined;
      setSelection({ owner: root.id, key: selectionKey, failed: errorText(t, err) });
      void refetch();
    });
  }

  function selectRange(to: number) {
    if (!onSelectChange || !data || stale) return;
    const anchor = anchorRef.current ?? { index: position, key: selectionKey };
    if (anchor.key !== selectionKey) {
      cancelSelection();
      anchorRef.current = undefined;
      setSelection({ owner: root.id, key: selectionKey, failed: t("docs.selectionChanged") });
      return;
    }
    anchorRef.current = anchor;
    selectRows(Math.min(anchor.index, to), Math.max(anchor.index, to) + 1, onSelectChange);
  }

  function jump(index: number, extending = false) {
    const host = pane.current;
    if (!host) return;
    pasteTarget.current = undefined;
    if (!extending) cancelSelection();
    const next = Math.max(0, Math.min(index, total - 1));
    move(next);
    if (next * rowHeight < host.scrollTop) host.scrollTop = next * rowHeight;
    else if ((next + 1) * rowHeight > host.scrollTop + host.clientHeight)
      host.scrollTop = (next + 1) * rowHeight - host.clientHeight;
    shift(pageAt(host.scrollTop));
  }

  function triggerTypeahead(nextQuery: string) {
    setTypeahead(nextQuery);
    window.clearTimeout(typeaheadTimer.current);
    if (!nextQuery) return;
    typeaheadTimer.current = window.setTimeout(() => setTypeahead(""), 900);
    if (!data || data.entries.length === 0) return;
    const lower = nextQuery.toLowerCase();
    const startIdx = nextQuery.length === 1 && current ? position - data.offset + 1 : 0;
    const order = [
      ...data.entries.slice(Math.max(0, startIdx)),
      ...data.entries.slice(0, Math.max(0, startIdx)),
    ];
    const match =
      order.find((entry) => leaf(entry.path).toLowerCase().startsWith(lower)) ??
      order.find((entry) => leaf(entry.path).toLowerCase().includes(lower));
    if (!match) return;
    const matchIdx = data.entries.indexOf(match);
    if (matchIdx >= 0) jump(data.offset + matchIdx);
  }

  const activeDir = active ? parent(active) : "";

  return (
    <>
      {expanded.length >= 256 && <p role="status">{t("docs.treeLimit")}</p>}
      {error && <p role="alert">{errorText(t, error)}</p>}
      {selection?.failed && <p role="alert">{selection.failed}</p>}
      {error && (
        <button
          type="button"
          className="docs-link"
          onClick={() => {
            if (expanded.length) toggle([]);
            else void refetch();
            jump(0);
          }}
        >
          {t("docs.retry")}
        </button>
      )}
      {!data && !error && <p role="status">{t("docs.loading")}</p>}
      {data && !edit && total === 0 && <p role="status">{t("docs.emptyFolder")}</p>}
      {typeahead && (
        <div className="docs-tree-typeahead" role="status" aria-live="polite">
          {t("docs.typeahead", { query: typeahead })}
        </div>
      )}
      <div
        ref={pane}
        className="docs-tree docs-scroll code-review-tree"
        role="tree"
        tabIndex={0}
        aria-label={t("docs.files")}
        aria-multiselectable="true"
        aria-keyshortcuts={onFinderDrop ? "Meta+V" : undefined}
        aria-busy={isFetching || selecting}
        aria-activedescendant={!edit && current ? id + "-" + position : undefined}
        onScroll={(e) => shift(pageAt(e.currentTarget.scrollTop))}
        onClick={e => {
          if (e.target === e.currentTarget || (e.target instanceof Element && e.target.getAttribute("role") === "presentation")) {
            pasteTarget.current = "root";
            e.currentTarget.focus({ preventScroll: true });
          }
        }}
        onPaste={e => {
          if (!onFinderDrop || e.defaultPrevented || edit || hidden || !data ||
            !(e.target instanceof HTMLElement) || e.target.isContentEditable ||
            e.target.closest("input, textarea, select, [contenteditable=true], [role=dialog], [role=menu]")) return;
          e.preventDefault();
          e.stopPropagation();
          paste(e.target);
        }}
        {...treeMove}
        onKeyDown={(e) => {
          if (
            e.defaultPrevented ||
            e.target instanceof HTMLInputElement ||
            !data ||
            stale ||
            isKeyboardComposing(e.nativeEvent)
          )
            return;

          const apple = usesAppleKeyboard();
          const mod = apple ? e.metaKey : e.ctrlKey;
          const targetPaths = () =>
            !current || selectedPaths.has(current.path)
              ? selected
              : [current.path];

          if (mod && !e.altKey && !e.shiftKey) {
            const lower = e.key.toLowerCase();
            if (onShortcutAction && (lower === "c" || lower === "x")) {
              e.preventDefault();
              const kind = lower === "c" ? "copy" : "cut";
              if (pending.current) pending.current.clipboard = kind;
              else if (!selection?.failed && (current || selected.length)) onShortcutAction({ kind, paths: targetPaths() });
              return;
            }
            if (onShortcutAction && lower === "v") {
              e.preventDefault();
              e.stopPropagation();
              if (!e.repeat) paste(e.target);
              return;
            }
            if (onShortcutAction && lower === "a") {
              e.preventDefault();
              selectRows(0, total, (paths) => onShortcutAction({ kind: "selectAll", paths }));
              return;
            }
            if (onShortcutAction && apple && e.key === "Backspace" && current) {
              e.preventDefault();
              if (!pending.current && !selection?.failed) onShortcutAction({ kind: "trash", paths: targetPaths() });
              return;
            }
            return;
          }
          if (e.altKey || e.metaKey || e.ctrlKey) return;

          if (e.key === "F2" && !e.shiftKey && onShortcutAction && current) {
            e.preventDefault();
            onShortcutAction({ kind: "rename", entry: current, row: position });
            return;
          }
          if (e.key === "Delete" && !e.shiftKey && onShortcutAction && current) {
            e.preventDefault();
            if (!pending.current && !selection?.failed) onShortcutAction({ kind: "trash", paths: targetPaths() });
            return;
          }
          if (e.key === "Escape") {
            if (pending.current || selection?.failed) {
              e.preventDefault();
              cancelSelection();
              return;
            }
            if (typeahead) {
              e.preventDefault();
              triggerTypeahead("");
              return;
            }
            if (selected.length > 1 && onShortcutAction) {
              e.preventDefault();
              onShortcutAction({ kind: "clearSelection" });
              return;
            }
            return;
          }
          if (e.key === "Backspace" && typeahead) {
            e.preventDefault();
            triggerTypeahead(typeahead.slice(0, -1));
            return;
          }
          if (e.shiftKey && (e.key === "ArrowDown" || e.key === "ArrowUp") && onSelectChange) {
            e.preventDefault();
            const next = Math.max(0, Math.min(position + (e.key === "ArrowDown" ? 1 : -1), total - 1));
            jump(next, true);
            selectRange(next);
            return;
          }

          const step = Math.max(1, Math.floor(e.currentTarget.clientHeight / rowHeight) - 1);
          const action = treeNavigation(e.key, current?.folder ? expanded.includes(current.path) : undefined);
          switch (action ?? e.key) {
            case "next":
              anchorRef.current = { index: Math.min(position + 1, total - 1), key: selectionKey };
              jump(position + 1);
              break;
            case "previous":
              anchorRef.current = { index: Math.max(position - 1, 0), key: selectionKey };
              jump(position - 1);
              break;
            case "first":
              anchorRef.current = { index: 0, key: selectionKey };
              jump(0);
              break;
            case "last":
              anchorRef.current = { index: Math.max(0, total - 1), key: selectionKey };
              jump(total - 1);
              break;
            case "stay":
              break;
            case "toggle":
              if (current) activate(current);
              break;
            case "child": {
              const child = data.entries[position + 1 - data.offset];
              if (current && child && parent(child.path) === current.path) jump(position + 1);
              break;
            }
            case "parent": {
              if (!current || isPlaceholderData) break;
              const folder = parent(current.path);
              if (!folder) break;
              const local = data.entries.findIndex((entry) => entry.path === folder);
              if (local < 0) revealParent(folder);
              else jump(data.offset + local);
              break;
            }
            case "PageDown":
              jump(position + step);
              break;
            case "PageUp":
              jump(position - step);
              break;
            case "Enter":
            case " ":
              if (current) activate(current, e.key === " ");
              break;
            case "ContextMenu":
            case "F10": {
              if (e.key === "F10" && !e.shiftKey) return;
              const item = document.getElementById(id + "-" + position);
              if (item && current) menu(e, current, position);
              break;
            }
            default: {
              if (e.key.length === 1 && !e.repeat) {
                e.preventDefault();
                triggerTypeahead(typeahead + e.key);
              }
              return;
            }
          }
          e.preventDefault();
        }}
      >
        <div role="presentation" style={{ height: (total + (inserting ? 1 : 0)) * rowHeight, position: "relative", flex: "none" }}>
          {edit && (
            <div
              key={edit.id}
              role="treeitem"
              className="code-review-tree code-review-tree-inline-edit"
              style={{ top: editRow * rowHeight, "--code-tree-depth": editDepth } as React.CSSProperties}
            >
              <InlineEntryField entry={edit} expanded={!!edit.rename && expanded.includes(edit.rename.path)} />
              {root.git && (
                <small>
                  {t("docs.git")} {root.git.root}
                </small>
              )}
              {edit.rename && <small>{t("docs.linksWarning")}</small>}
            </div>
          )}
          {data?.entries.map((entry, i) => {
            const index = data.offset + i;
            if (edit?.rename?.path === entry.path) return null;
            const segments =
              entry.folder && entry.compactSegments && entry.compactSegments.length > 1
                ? entry.compactSegments
                : undefined;
            const allParts = entry.path.split("/");
            const prefixParts = segments ? allParts.slice(0, allParts.length - segments.length) : [];
            const segmentPaths = segments
              ? segments.map((_, idx) => [...prefixParts, ...segments.slice(0, idx + 1)].join("/"))
              : undefined;
            const rowDepth = entry.depth ?? allParts.length - 1;
            const level = rowDepth + 1;
            const open = expanded.includes(entry.path);
            const isDirty = !entry.folder && Boolean(dirtyPaths?.has(entry.path));
            const isCut = Boolean(cutPaths?.has(entry.path));
            const inActiveBranch = Boolean(
              activeDir &&
                (entry.path === activeDir ||
                  activeDir.startsWith(entry.path + "/") ||
                  parent(entry.path) === activeDir),
            );
            const rowLabel = segments ? segments.join("/") : leaf(entry.path);

            return (
              <FileTreeRow
                key={entry.path}
                path={entry.path}
                folder={entry.folder}
                label={rowLabel}
                open={open}
                current={active === entry.path}
                id={id + "-" + index}
                role="treeitem"
                tabIndex={-1}
                className="docs-tree-item"
                aria-description={!entry.folder && !isText(entry.path) ? t("docs.previewHint") : undefined}
                aria-level={level}
                aria-selected={
                  selected.length > 1
                    ? selectedPaths.has(entry.path)
                    : active === entry.path || (selected.length === 1 && selected[0] === entry.path)
                }
                data-cursor={index === position}
                data-depth={rowDepth}
                data-cut={isCut ? "true" : undefined}
                data-in-active-branch={inActiveBranch ? "true" : undefined}
                data-code-move-path={movable && !edit ? entry.path : undefined}
                data-code-drop-folder={entry.folder ? entry.path : undefined}
                data-code-paste-folder={entry.folder ? entry.path : parent(entry.path)}
                style={
                  {
                    top: (index + (inserting && index >= editRow ? 1 : 0)) * rowHeight,
                    "--code-tree-depth": rowDepth,
                  } as React.CSSProperties
                }
                nameContent={
                  segments && segmentPaths ? (
                    <span className="code-review-compact-name" aria-hidden="true">
                      <span className="code-review-filename code-review-compact-prefix">
                        {segments.slice(0, -1).map((seg, idx) => (
                          <Fragment key={segmentPaths[idx]}>
                            {idx ? " / " : ""}
                            <span
                              data-code-move-path={movable && !edit ? segmentPaths[idx] : undefined}
                              data-code-folder-path={segmentPaths[idx]}
                            >
                              {seg}
                            </span>
                          </Fragment>
                        ))}
                      </span>
                      <span className="code-review-compact-separator">/</span>
                      <span
                        className="code-review-filename code-review-compact-tail"
                        data-code-folder-path={entry.path}
                      >
                        {segments.at(-1)}
                      </span>
                    </span>
                  ) : undefined
                }
                onKeep={() => { if (!stale) keep?.(entry.path); }}
                onMenu={(e) => {
                  if (stale || pending.current) return;
                  move(index);
                  const segHit =
                    e.target instanceof Element
                      ? e.target.closest<HTMLElement>("[data-code-folder-path]")?.dataset.codeFolderPath
                      : undefined;
                  const menuEntry =
                    segHit && segHit !== entry.path ? { path: segHit, folder: true } : entry;
                  pasteTarget.current = { row: entry.path, folder: menuEntry.folder ? menuEntry.path : parent(entry.path) };
                  menu(e, menuEntry, index);
                }}
                focusTree={() => pane.current?.focus({ preventScroll: true })}
                onActivate={(e) => {
                  if (stale) return;
                  const segment = e.target instanceof Element
                    ? e.target.closest<HTMLElement>("[data-code-folder-path]")?.dataset.codeFolderPath : undefined;
                  pasteTarget.current = { row: entry.path, folder: segment ?? (entry.folder ? entry.path : parent(entry.path)) };
                  if (e.shiftKey && onSelectChange) {
                    move(index);
                    selectRange(index);
                    return;
                  }
                  anchorRef.current = { index, key: selectionKey };
                  move(index);
                  activate(entry, e.metaKey || e.ctrlKey);
                }}
              >
                {!entry.folder && !isText(entry.path) && (
                  <span className="docs-read-only" title={t("docs.previewHint")} aria-hidden="true">
                    <ActionIcon name="lock" />{t("docs.readOnly")}
                  </span>
                )}
                {isDirty && (
                  <span className="docs-tree-dirty-dot" title={t("docs.unsavedChanges")} aria-hidden="true" />
                )}
              </FileTreeRow>
            );
          })}
        </div>
        {(Boolean(movable && onMove) || canDrop) && (
          <div data-tree-root-drop="" aria-hidden="true">
            <ActionIcon name="folder" />
            <span className="docs-move-root">{t("docs.moveToRoot")}</span>
            <span className="docs-copy-root">{t("docs.copyToRoot")}</span>
          </div>
        )}
      </div>
    </>
  );
}

function highlight(text: string, term: string) {
  if (!term) return text;
  const start = text.toLowerCase().indexOf(term.toLowerCase());
  if (start < 0) return text;
  const end = start + term.length;
  if (text.slice(start, end).toLowerCase() !== term.toLowerCase()) return text;
  return (
    <>
      {text.slice(0, start)}
      <mark>{text.slice(start, end)}</mark>
      {text.slice(end)}
    </>
  );
}

export function Matches({
  root,
  term,
  byName,
  opened = [],
  open,
}: {
  root: Root;
  term: string;
  byName: boolean;
  opened?: { path: string }[];
  open: (path: string, line?: number) => void;
}) {
  const { t } = useI18n();
  const { results, error, cancelled, retry } = useMatches(root, term, byName);
  if (error) return <p role="alert">{error} <button type="button" className="docs-link" onClick={retry}>{t("docs.retry")}</button></p>;
  const idle = !term.trim();
  const hits: Results["hits"] = idle ? opened : (results?.hits ?? []);
  const groups = new Map<string, Results["hits"]>();
  for (const hit of hits) {
    if (!groups.has(hit.path)) groups.set(hit.path, []);
    groups.get(hit.path)!.push(hit);
  }
  const progress = results?.indexing;
  const pending = cancelled || !results || !!progress || !!results.restoring;
  return (
    <>
      {idle ? (
        <p className="docs-results-count">{t(hits.length ? "docs.opened" : "docs.findHint")}</p>
      ) : pending ? (
        <div className="docs-progress" role="status" aria-busy={!cancelled}>
          <span>
            {cancelled
              ? t("docs.stopped")
              : progress
                ? t("docs.indexing") + " " + Math.floor((100 * progress[0]) / progress[1]) + "%"
                : results?.restoring
                  ? t("docs.verifying")
                  : t("docs.looking")}
          </span>
          <button
            type="button"
            className="docs-link"
            onClick={() => {
              retry();
            }}
          >
            {t(cancelled ? "docs.retry" : "docs.cancel")}
          </button>
        </div>
      ) : (
        <div className="docs-results-count" role="status">
          {!hits.length ? t("docs.empty") : byName ? t("docs.results") + " · " + hits.length :
            t(groups.size === 1 ? hits.length === 1 ? "docs.groupedSingle" : "docs.groupedOneFile" : "docs.grouped",
              { files: groups.size, lines: hits.length })}
        </div>
      )}
      {!pending && results?.partial && <p className="docs-partial">{t("docs.partialHint")}
        {" "}<button type="button" className="docs-link" onClick={retry}>{t("docs.retry")}</button></p>}
      {!pending && !results?.partial && !hits.length && <p>{t(byName ? "docs.searchHint" : "docs.bodyHint")}</p>}
      {Array.from(groups, ([path, rows]) => (
        <div key={path} className="docs-match-group">
          {rows.map((hit, index) => (
            <button type="button" className="docs-hit" key={hit.line ?? index} title={path} data-docs-line={hit.line}
              aria-label={hit.line ? path + " L" + hit.line + " " + (hit.snippet ?? "") : path}
              onClick={() => open(path, hit.line)}>
              {!index && <>
                <strong>
                  <CodeFileIcon path={path} />
                  <bdi>{highlight(leaf(path), term)}</bdi>
                  {rows.length > 1 && <small>{rows.length}</small>}
                </strong>
                {path.includes("/") && <span dir="auto">{highlight(parent(path), term)}</span>}
              </>}
              {hit.line && <span><small>L{hit.line}</small> {highlight(hit.snippet ?? "", term)}</span>}
            </button>
          ))}
        </div>
      ))}
    </>
  );
}

function useMatches(root: Root, term: string, byName: boolean) {
  const { t } = useI18n();
  const [results, set] = useState<Results>();
  const [error, fail] = useState("");
  const [cancelled, cancel] = useState(false);
  const [attempt, refresh] = useState(0);
  const [last, remember] = useState({ root, term, byName });
  if (root !== last.root || term !== last.term || byName !== last.byName) {
    remember({ root, term, byName });
    set(undefined);
    fail("");
    cancel(false);
  }
  useLayoutEffect(() => {
    if (cancelled || !term.trim()) return;
    let live = true,
      settled = false,
      started = false;
    const request = crypto.randomUUID();
    queueMicrotask(() => {
      if (!live) return;
      started = true;
      const progress = (data: Results) => {
        if (live && !settled) set(data);
      };
      void docs.search(root, request, term, byName, false, progress).then(
        (data) => {
          settled = true;
          if (live && data) set(data);
        },
        (err) => {
          settled = true;
          if (live) fail(errorText(t, err));
        },
      );
    });
    return () => {
      live = false;
      if (started && !settled) void docs.search(root, request, null, byName).catch(() => null);
    };
  }, [root, term, byName, cancelled, attempt, t]);
  return {
    results,
    error,
    cancelled,
    retry: () => {
      set(undefined);
      fail("");
      if (error || results?.partial && !results.indexing && !results.restoring) refresh(n => n + 1);
      else cancel(!cancelled);
    },
  };
}

export function DocsQuickOpen({
  root,
  initialMode,
  destination,
  opened,
  open,
  dismiss,
}: {
  root: Root;
  initialMode: FileSearchMode;
  destination?: boolean;
  opened: { path: string }[];
  open: (path: string, line?: number, column?: number) => void;
  dismiss: () => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState(initialMode);
  const [query, setQuery] = useState("");
  const [composing, compose] = useState(false);
  const [selected, select] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const files = mode === "files";
  const target = files ? parseFileTarget(query) : undefined;
  const term = target?.name ?? query;
  const { results, error } = useMatches(root, composing ? "" : term, files);
  const choices: Results["hits"] = composing ? [] : term.trim() ? (results?.hits ?? []) : files ? opened : [];
  const hits = destination ? choices.filter((hit) => isText(hit.path)) : choices;
  const active = Math.min(hits.length - 1, selected);
  const choose = (index: number) => {
    const hit = hits[index];
    if (!hit) return;
    if (!destination) dismiss();
    open(hit.path, target?.line ?? hit.line, target?.column);
  };
  usePopupPointerFocus(true, input, list);
  useLayoutEffect(() => {
    input.current?.focus();
  }, [mode]);
  useLayoutEffect(() => {
    if (active >= 0) revealListItem(list.current, list.current?.children[active]);
  }, [active]);
  const scope = (
    <FileSearchScope
      value={mode}
      onChange={(value) => {
        setMode(value);
        select(0);
      }}
    />
  );
  return (
    <QuickOpenDialog onDismiss={dismiss}>
      {destination && (
        <strong>
          {t("docs.choose")} · {root.path}
        </strong>
      )}
      {!files && scope}
      <FileSearchField
        ref={input}
        data-modal-focus
        role="combobox"
        aria-expanded={!!hits.length}
        aria-autocomplete="list"
        aria-controls={id}
        aria-activedescendant={active < 0 ? undefined : id + "-" + active}
        aria-label={t(files ? "codeReview.quickOpen" : "codeReview.projectContent")}
        placeholder={t(files ? "codeReview.quickOpenPlaceholder" : "docs.searchText")}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          select(0);
        }}
        onCompositionStart={() => compose(true)}
        onCompositionEnd={() => compose(false)}
        onKeyDown={(event) => navigateFileResults(event, hits.length, active, select, () => choose(active))}
      />
      {files && scope}
      <ul
        ref={list}
        role="listbox"
        id={id}
        aria-label={t(files ? "codeReview.searchFilesScope" : "codeReview.projectContent")}
      >
        {hits.map((hit, index) => (
          <QuickFileOption
            key={hit.path + ":" + hit.line}
            id={id + "-" + index}
            aria-selected={index === active}
            path={hit.path}
            title={hit.path}
            name={highlight(leaf(hit.path), term)}
            detail={
              hit.snippet ? (
                <>
                  {hit.line} · {highlight(hit.snippet, term)}
                </>
              ) : (
                highlight(hit.path, term)
              )
            }
            onClick={() => choose(index)}
          />
        ))}
      </ul>
      <div className="code-quick-open-status" role={error ? "alert" : "status"}>
        {error ||
          (composing
            ? ""
            : term.trim() && (!results || results.indexing || results.restoring)
              ? t("docs.looking")
              : results?.partial
                ? t("docs.partialHint")
                : !hits.length
                  ? t(term.trim() ? "docs.empty" : "docs.findHint")
                  : t("codeReview.quickOpenHint"))}
      </div>
    </QuickOpenDialog>
  );
}
