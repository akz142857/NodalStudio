import { treeNavigation } from "../code-view/code-directory-tree-utils";
import { navigateFileResults, parseFileTarget } from "../code-view/file-search-shortcuts";
import {
  FileSearchField,
  FileSearchScope,
  QuickOpenDialog,
  QuickFileOption,
  type FileSearchMode,
} from "../code-view/FileSearch";
import { usePopupPointerFocus } from "../use-popup-pointer-focus";
import { revealListItem } from "../popup-layout";
import { useLayoutEffect, useId, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import { docs, type Entry, type Root, type Results } from "../../platform/docs";
import { FileTreeRow, InlineEntryField, type InlineEntryEdit } from "../code-view/FileTreeEntry";
import { CodeFileIcon } from "../code-view/CodeFileIcon";
import { isKeyboardComposing } from "../keyboard-composition";
import { leaf, parent, under, isText } from "./session";
import { errorText } from "./error";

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
}

const rowHeight = 28;
function pageAt(top: number) {
  // Native pages hold 128 rows. Recenter in 32-row steps, with overlap in both directions.
  return Math.max(0, Math.floor(top / rowHeight / 32) * 32 - 32);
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
}: TreeProps) {
  const { t } = useI18n();
  const id = useId();
  const [expanded, toggle] = useState<string[]>([]);
  const [prior, remember] = useState<string>();
  const [cursor, move] = useState<number>();
  const focus = reveal && reveal.active === active ? reveal.path : active;
  const [request, requested] = useState(reveal);
  if (focus !== prior || request !== reveal) {
    requested(reveal);
    move(undefined);
    remember(focus);
    if (focus?.includes("/")) {
      const parts = focus.split("/");
      const parents = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
      const next = [...new Set([...parents, ...expanded])];
      if (next.length > expanded.length && next.length <= 256) toggle(next);
    }
  }
  const [offset, shift] = useState(0);
  const pane = useRef<HTMLDivElement>(null);
  const { data, error, isFetching, isPlaceholderData, refetch } = useQuery({
    enabled: !hidden,
    queryKey: ["docs-tree", root.id, revision, expanded, offset, focus],
    queryFn: async () => ({ ...(await docs.list(root, offset, expanded, focus)), offset }),
    placeholderData: keepPreviousData,
    networkMode: "always",
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const revealed = useRef<string | undefined>(undefined);
  const editDirectory = edit?.directory;
  if (editDirectory && !expanded.includes(editDirectory) && expanded.length < 256) {
    toggle([...expanded, editDirectory]);
  }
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
  const inserting = edit && !edit.rename;
  const editRow = Math.min(edit?.row ?? 0, total);
  const depth = editDirectory ? editDirectory.split("/").length : 0;
  const position = Math.max(0, Math.min(cursor ?? data?.position ?? 0, total - 1));
  const current = data?.entries[position - data.offset];
  function activate(entry: Entry, multi = false) {
    if (isPlaceholderData) return;
    if (!entry.folder) {
      choose(entry.path, multi);
      return;
    }
    if (!expanded.includes(entry.path) && expanded.length >= 256) return;
    toggle((prev) =>
      prev.includes(entry.path) ? prev.filter((path) => !under(path, entry.path)) : [...prev, entry.path],
    );
  }
  function jump(index: number) {
    const host = pane.current;
    if (!host) return;
    const next = Math.max(0, Math.min(index, total - 1));
    move(next);
    if (next * rowHeight < host.scrollTop) host.scrollTop = next * rowHeight;
    else if ((next + 1) * rowHeight > host.scrollTop + host.clientHeight)
      host.scrollTop = (next + 1) * rowHeight - host.clientHeight;
    shift(pageAt(host.scrollTop));
  }
  return (
    <>
      {expanded.length >= 256 && <p role="status">{t("docs.treeLimit")}</p>}
      {error && <p role="alert">{errorText(t, error)}</p>}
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
      <div
        ref={pane}
        className="docs-tree docs-scroll code-review-tree"
        role="tree"
        tabIndex={0}
        aria-label={t("docs.files")}
        aria-multiselectable="true"
        aria-busy={isFetching}
        aria-activedescendant={!edit && current ? id + "-" + position : undefined}
        onScroll={(e) => shift(pageAt(e.currentTarget.scrollTop))}
        onKeyDown={(e) => {
          if (
            e.defaultPrevented ||
            e.target instanceof HTMLInputElement ||
            !data ||
            isKeyboardComposing(e.nativeEvent) ||
            e.altKey ||
            e.metaKey ||
            e.ctrlKey
          )
            return;
          const step = Math.max(1, Math.floor(e.currentTarget.clientHeight / rowHeight) - 1);
          const action = treeNavigation(e.key, current?.folder ? expanded.includes(current.path) : undefined);
          switch (action ?? e.key) {
            case "next":
              jump(position + 1);
              break;
            case "previous":
              jump(position - 1);
              break;
            case "first":
              jump(0);
              break;
            case "last":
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
              if (item) {
                if (current) menu(e, current, position);
              }
              break;
            }
            default:
              return;
          }
          e.preventDefault();
        }}
      >
        <div role="presentation" style={{ height: (total + (inserting ? 1 : 0)) * rowHeight, position: "relative" }}>
          {edit && (
            <div
              key={edit.id}
              role="treeitem"
              className="code-review-tree code-review-tree-inline-edit"
              style={{ top: editRow * rowHeight, "--code-tree-depth": depth } as React.CSSProperties}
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
            const index = data.offset + i,
              level = entry.path.split("/").length;
            if (edit?.rename?.path === entry.path) return null;
            const open = expanded.includes(entry.path);
            return (
              <FileTreeRow
                key={entry.path}
                path={entry.path}
                folder={entry.folder}
                label={leaf(entry.path)}
                open={open}
                current={active === entry.path}
                id={id + "-" + index}
                role="treeitem"
                tabIndex={-1}
                className="docs-tree-item"
                aria-level={level}
                aria-selected={selected.length > 1 ? selected.includes(entry.path) : active === entry.path}
                data-cursor={index === position}
                style={
                  {
                    top: (index + (inserting && index >= editRow ? 1 : 0)) * rowHeight,
                    "--code-tree-depth": level - 1,
                  } as React.CSSProperties
                }
                onKeep={() => keep?.(entry.path)}
                onMenu={(e) => {
                  move(index);
                  menu(e, entry, index);
                }}
                focusTree={() => pane.current?.focus({ preventScroll: true })}
                onActivate={(e) => {
                  move(index);
                  activate(entry, e.metaKey || e.ctrlKey);
                }}
              />
            );
          })}
        </div>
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
  if (error) return <p role="alert">{error}</p>;
  const idle = !term.trim();
  const hits: Results["hits"] = idle ? opened : (results?.hits ?? []);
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
          {results.hits.length ? t("docs.results") + " · " + results.hits.length : t("docs.empty")}
        </div>
      )}
      {!pending && results?.partial && <p className="docs-partial">{t("docs.partial")}</p>}
      {!pending && !results?.partial && !hits.length && <p>{t("docs.searchHint")}</p>}
      {hits.map((hit) => (
        <button
          className="docs-hit"
          key={hit.path + ":" + hit.line}
          title={hit.path}
          onClick={() => open(hit.path, hit.line)}
        >
          <strong>
            <CodeFileIcon path={hit.path} />
            <bdi>{highlight(leaf(hit.path), term)}</bdi>
            {hit.line && <small>{hit.line}</small>}
          </strong>
          {hit.path.includes("/") && (
            <span dir="auto">{highlight(hit.path.slice(0, hit.path.lastIndexOf("/")), term)}</span>
          )}
          {hit.snippet && <span>{highlight(hit.snippet, term)}</span>}
        </button>
      ))}
    </>
  );
}

function useMatches(root: Root, term: string, byName: boolean) {
  const { t } = useI18n();
  const [results, set] = useState<Results>();
  const [error, fail] = useState("");
  const [cancelled, cancel] = useState(false);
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
  }, [root, term, byName, cancelled, t]);
  return {
    results,
    error,
    cancelled,
    retry: () => {
      set(undefined);
      cancel(!cancelled);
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
  const hits = destination ? choices.filter(hit => isText(hit.path)) : choices;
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
      {destination && <strong>{t("docs.choose")} · {root.path}</strong>}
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
        placeholder={t(files ? "codeReview.quickOpenPlaceholder" : "docs.search")}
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
                ? t("docs.partial")
                : !hits.length
                  ? t(term.trim() ? "docs.empty" : "docs.findHint")
                  : t("codeReview.quickOpenHint"))}
      </div>
    </QuickOpenDialog>
  );
}
