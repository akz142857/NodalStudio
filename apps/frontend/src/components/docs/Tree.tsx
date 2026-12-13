import { useLayoutEffect, useId, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import { docs, type Entry, type Root, type Results } from "../../platform/docs";
import { FileTreeIcon, FileTreeName, InlineEntryField, type InlineEntryEdit } from "../code-view/FileTreeEntry";
import { CodeFileIcon } from "../code-view/CodeFileIcon";
import { isKeyboardComposing } from "../keyboard-composition";
import { leaf, under } from "./session";
import { errorText } from "./error";

interface TreeProps {
  root: Root;
  revision: number;
  hidden?: boolean;
  selected: string[];
  active?: string;
  choose: (path: string, multi: boolean) => void;
  menu: (event: React.MouseEvent<HTMLElement>, entry: Entry, index: number) => void;
  edit?: InlineEntryEdit & { row: number };
  keep?: (path: string) => void;
  reveal?: number;
}

const rowHeight = 28;
function pageAt(top: number) {
  // Native pages hold 128 rows. Recenter in 32-row steps, with overlap in both directions.
  return Math.max(0, Math.floor(top / rowHeight / 32) * 32 - 32);
}
export function Tree({ root, revision, active, selected, choose, menu, hidden, edit, keep, reveal }: TreeProps) {
  const { t } = useI18n();
  const id = useId();
  const [expanded, toggle] = useState<string[]>([]);
  const [prior, remember] = useState<string>();
  const [cursor, move] = useState<number>();
  if (active !== prior) {
    move(undefined);
    remember(active);
    if (active?.includes("/")) {
      const parts = active.split("/");
      const parents = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
      const next = [...new Set([...parents, ...expanded])];
      if (next.length > expanded.length && next.length <= 256) toggle(next);
    }
  }
  const [offset, shift] = useState(0);
  const pane = useRef<HTMLDivElement>(null);
  const { data, error, isFetching, isPlaceholderData, refetch } = useQuery({
    enabled: !hidden,
    queryKey: ["docs-tree", root.id, revision, expanded, offset, active],
    queryFn: async () => ({ ...(await docs.list(root, offset, expanded, active)), offset }),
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
  }, [reveal]);
  useLayoutEffect(() => {
    const host = pane.current;
    if (!active) {
      revealed.current = undefined;
      return;
    }
    if (edit || !host || hidden || isPlaceholderData || data?.position == null || revealed.current === active) return;
    revealed.current = active;
    const top = data.position * rowHeight;
    if (top < host.scrollTop || top + rowHeight > host.scrollTop + host.clientHeight) {
      host.scrollTop = Math.max(0, top - Math.floor(host.clientHeight / 2));
    }
  }, [active, hidden, data?.position, isPlaceholderData, reveal, edit]);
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
            e.target instanceof HTMLInputElement ||
            !data ||
            isKeyboardComposing(e.nativeEvent) ||
            e.altKey ||
            e.metaKey ||
            e.ctrlKey
          )
            return;
          const step = Math.max(1, Math.floor(e.currentTarget.clientHeight / rowHeight) - 1);
          switch (e.key) {
            case "ArrowDown":
              jump(position + 1);
              break;
            case "ArrowUp":
              jump(position - 1);
              break;
            case "Home":
              jump(0);
              break;
            case "End":
              jump(total - 1);
              break;
            case "PageDown":
              jump(position + step);
              break;
            case "PageUp":
              jump(position - step);
              break;
            case "ArrowRight":
              if (current?.folder) {
                if (expanded.includes(current.path)) jump(position + 1);
                else activate(current);
              }
              break;
            case "ArrowLeft":
              if (current?.folder && expanded.includes(current.path)) activate(current);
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
                const rect = item.getBoundingClientRect();
                item.dispatchEvent(
                  new MouseEvent("contextmenu", {
                    bubbles: true,
                    cancelable: true,
                    clientX: rect.left + 18,
                    clientY: rect.bottom,
                  }),
                );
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
              <button
                type="button"
                key={entry.path}
                id={id + "-" + index}
                role="treeitem"
                tabIndex={-1}
                className="docs-tree-item"
                data-code-row=""
                aria-label={leaf(entry.path)}
                aria-haspopup="menu"
                aria-keyshortcuts="Shift+F10"
                aria-level={level}
                aria-expanded={entry.folder ? open : undefined}
                aria-selected={selected.length > 1 ? selected.includes(entry.path) : active === entry.path}
                aria-current={active === entry.path || undefined}
                data-cursor={index === position}
                title={entry.path}
                style={
                  {
                    top: (index + (inserting && index >= editRow ? 1 : 0)) * rowHeight,
                    "--code-tree-depth": level - 1,
                  } as React.CSSProperties
                }
                onDoubleClick={entry.folder ? undefined : () => keep?.(entry.path)}
                onContextMenu={(e) => {
                  move(index);
                  menu(e, entry, index);
                }}
                onClick={(e) => {
                  move(index);
                  pane.current?.focus({ preventScroll: true });
                  activate(entry, e.metaKey || e.ctrlKey);
                }}
              >
                <FileTreeIcon folder={entry.folder} open={open} path={entry.path} />
                <FileTreeName filename={leaf(entry.path)} folder={entry.folder} />
              </button>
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
  const [results, set] = useState<Results>();
  const [error, fail] = useState("");
  const [cancelled, cancel] = useState(false);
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
              set(undefined);
              cancel(!cancelled);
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
      {!pending && results?.partial && <p>{t("docs.partial")}</p>}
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
