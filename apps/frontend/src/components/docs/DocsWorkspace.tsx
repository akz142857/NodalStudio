import {
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
  type CSSProperties,
} from "react";
import { flushSync } from "react-dom";
import type { EditorView } from "@codemirror/view";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { WorkspaceVisibleContext } from "../../design-system/workspace-visibility";
import { readPanelWidth, writePanelWidth, WORKSPACE_LEFT_WIDTH } from "../../design-system/workspace-layout";
import { useI18n } from "../../i18n";
import type { CodeReviewProject } from "../../platform/code-review";
import { protectClose, docs, type Entry } from "../../platform/docs";
import { useUpdateBlocker } from "../../platform/update-guard";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { Segmented } from "../Segmented";
import { SidebarRail } from "../SidebarRail";
import { tabIndexShortcutDigit, tabCycleBracketDirection, usesAppleKeyboard } from "../command-shortcuts";
import { isKeyboardComposing } from "../keyboard-composition";
import { CodeFileIcon } from "../code-view/CodeFileIcon";
import { codeReviewSidebarMaxWidth as max, codeReviewSidebarMinWidth as min } from "../code-view/code-review-store";
import { Editor, Media, Preview } from "./Editor";
import { Session, leaf, parent, isText, type Tab } from "./session";
import { FileDialog, type Task } from "./FileDialog";
import { Tree, Matches } from "./Tree";
import { Organize } from "./Organize";
import { capture, type Intent, type Source } from "./sources";
import { localPath, matchesWiki, relativeLink } from "./links";
import { errorText } from "./error";
import "./docs.css";

class EditorHost {
  view?: EditorView;
  attach(view?: EditorView) {
    this.view = view;
  }
}
interface Props {
  sidebarId: string;
  sidebar: boolean;
  setSidebar: (open: boolean) => void;
  quitRef: RefObject<() => Promise<boolean>>;
  reply?: { text: string };
  consumeReply: () => void;
  openExternal: (url: string) => void;
  showDocs: () => void;
  onReview: (project: CodeReviewProject, path?: string) => void;
}
interface Menu {
  origin: HTMLElement;
  entry?: Entry;
  x?: number;
  y?: number;
  agent?: boolean;
}
function navigateMatches(event: React.KeyboardEvent<HTMLElement>) {
  const { key, currentTarget: panel, target } = event;
  if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Enter") return;
  if (target instanceof HTMLInputElement) {
    if (key === "ArrowUp") return;
    const first = panel.querySelector<HTMLButtonElement>(".docs-hit");
    if (!first && key === "Enter") return;
    event.preventDefault();
    if (key === "Enter") first?.click();
    else (first ?? panel.querySelector<HTMLElement>(".docs-tree"))?.focus();
  } else if (target instanceof HTMLButtonElement && target.matches(".docs-hit") && key !== "Enter") {
    const rows = Array.from(panel.querySelectorAll<HTMLButtonElement>(".docs-hit"));
    const index = rows.indexOf(target);
    event.preventDefault();
    if (key === "ArrowUp" && index === 0) panel.querySelector("input")?.focus();
    else rows[index + (key === "ArrowDown" ? 1 : -1)]?.focus();
  }
}

const folderName = (path: string) => path.split(/[\\/]/).at(-1) || path;
function duplicates(paths: string[]) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) repeated.add(path);
    seen.add(path);
  }
  return repeated;
}
const widthKey = "nodalstudio:docs-width";
export default function DocsWorkspace({
  sidebarId,
  sidebar,
  setSidebar,
  quitRef,
  reply,
  consumeReply,
  openExternal,
  onReview,
  showDocs,
}: Props) {
  const { t } = useI18n();
  const visible = useContext(WorkspaceVisibleContext);
  const [s] = useState(() => new Session());
  useSyncExternalStore(s.subscribe, s.snapshot);
  const [width, resize] = useState(() => readPanelWidth(widthKey, WORKSPACE_LEFT_WIDTH, min, max));
  const [selected, select] = useState<string[]>([]);
  const [search, query] = useState("");
  const [quick, byName] = useState(false);
  const [source, toggleSource] = useState(false);
  const [menu, popup] = useState<Menu>();
  const [task, show] = useState<Task>();
  const [agent, organize] = useState<{ intent: Intent; sources: Source[]; target?: Source }>();
  const [link, linkTo] = useState<{ term: string; choices?: string[]; heading?: string }>();
  const [composing, compose] = useState(false);

  const input = useRef<HTMLInputElement>(null);
  const [editorHost] = useState(() => new EditorHost());
  const root = s.root,
    tab = s.active;
  const searching = !!search.trim() || quick;
  const modifier = usesAppleKeyboard() ? "⌘" : "Ctrl+";
  const findKeys = usesAppleKeyboard() ? "⇧⌘F" : "Ctrl+Shift+F";
  const main = useRef<HTMLElement>(null);
  const [focusRequest, requestFocus] = useState(0);
  const returnToDocument = () => requestFocus((request) => request + 1);
  const focusDocument = useEffectEvent(() => {
    if (!visible || !main.current || document.querySelector("dialog[open]")) return;
    if (editorHost.view) editorHost.view.focus();
    else {
      const target =
        main.current.querySelector<HTMLElement>(".docs-preview") ??
        main.current.querySelector<HTMLElement>('.docs-tab[data-active="true"] > button') ??
        document.getElementById(sidebarId)?.querySelector<HTMLElement>(".docs-tree");
      target?.focus({ preventScroll: true });
    }
  });
  useLayoutEffect(() => {
    if (focusRequest) focusDocument();
  }, [focusRequest]);
  const resetSearch = () => {
    query("");
    byName(false);
    compose(false);
  };
  const tabStrip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (visible)
      tabStrip.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [visible, tab?.path]);
  const blocked = s.pending || !!task || !!agent;
  useUpdateBlocker(t("docs.pending"), blocked);
  const closing = useEffectEvent(() => {
    showDocs();
    s.fail("pending");
    void s.flush();
  });
  useEffect(() => {
    if (blocked) return protectClose(() => closing());
  }, [blocked]);
  useEffect(() => {
    void s.init().catch(s.fail);
  }, [s]);
  useEffect(() => {
    quitRef.current = async () => !task && !agent && (await s.flush());
    const guard = (e: BeforeUnloadEvent) => {
      s.persist();
      if (s.pending || task || agent) {
        e.preventDefault();
        e.returnValue = true;
      }
    };
    window.addEventListener("beforeunload", guard);
    return () => {
      window.removeEventListener("beforeunload", guard);
      quitRef.current = () => Promise.resolve(true);
    };
  }, [s, quitRef, task, agent]);
  useEffect(() => {
    if (!visible || !root) return;
    const refresh = () => {
      void s.poll(true).catch(s.fail);
    };
    refresh();
    const timer = window.setInterval(
      () => {
        void s.poll().catch(s.fail);
      },
      root.watching ? 1200 : 4500,
    );
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [visible, root, s]);
  const receive = useEffectEvent(() => {
    if (reply && s.root && !s.busy && !task && !agent) {
      show({ kind: "saveAs", path: "", text: reply.text });
      consumeReply();
    }
  });
  useEffect(() => {
    queueMicrotask(receive);
  }, [reply, root, s.busy, task, agent]);
  const run = (work: Promise<unknown>) => {
    void work.catch(s.fail);
  };
  const toggleFolder = async (key?: string, create = false) => {
    const opened = await s.switchRoot(key, create);
    if (!opened) return;
    select([]);
    resetSearch();
    setSidebar(true);
    if (opened.name && !reply) show({ kind: "new", path: opened.name });
  };
  const create = (folder = "", directory = false) => {
    if (!root) {
      run(toggleFolder(undefined, true));
      return;
    }
    show({ kind: directory ? "folder" : "new", path: folder ? folder + "/" : "" });
  };
  const closeTab = (current: Tab) => {
    if (current.dirty && current.error) show({ kind: "discard", tab: current, path: current.path });
    else run(s.close(current));
  };
  const choose = (path: string, multi = false, line?: number, focusAfter = false) => {
    if (multi) {
      if (!isText(path)) return;
      select((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev.filter(isText), path]));
      return;
    }
    select([path]);
    run(
      s.open(path, line).then((opened) => {
        if (opened && focusAfter) returnToDocument();
      }),
    );
    if (window.matchMedia?.("(max-width: 760px)").matches) setSidebar(false);
  };
  const focus = (name: boolean) => {
    if (!root) return;
    byName(name);
    // A paste can arrive before the next frame. Transfer focus within the shortcut event.
    if (!input.current) flushSync(() => setSidebar(true));
    input.current?.focus();
    input.current?.select();
  };
  const hotkeys = useEffectEvent((e?: KeyboardEvent, native?: string) => {
    if (
      !visible ||
      document.querySelector("dialog[open],[aria-modal=true]") ||
      document.activeElement?.closest(".global-note-panel") ||
      e?.defaultPrevented ||
      (e && isKeyboardComposing(e))
    )
      return;
    if (root && e && (usesAppleKeyboard() ? e.metaKey : e.ctrlKey) && !e.altKey) {
      const key = e.key.toLowerCase();
      if ((!e.shiftKey && key === "p") || (e.shiftKey && key === "f")) {
        e.preventDefault();
        focus(key === "p");
        return;
      }
    }
    if (s.busy) return;
    if (native === "new") return create();
    if (native === "close" && tab) return closeTab(tab);
    if (!e) return;
    const digit = tabIndexShortcutDigit(e);
    const step = tabCycleBracketDirection(e) ?? (e.ctrlKey && e.key === "Tab" ? (e.shiftKey ? -1 : 1) : 0);
    if ((digit || step) && s.tabs.length) {
      e.preventDefault();
      const index = digit
        ? (digit === 9 ? s.tabs.length : digit) - 1
        : (s.tabs.indexOf(tab!) + step + s.tabs.length) % s.tabs.length;
      if (s.tabs[index]) choose(s.tabs[index].path);
      return;
    }
    if (!(usesAppleKeyboard() ? e.metaKey : e.ctrlKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (e.shiftKey) return;
    if (key === "s" && tab) run(s.save(tab));
    else if (key === "w" && tab) closeTab(tab);
    else if (key === "n" || key === "t") create();
    else return;
    e.preventDefault();
  });
  useEffect(() => {
    const key = (e: KeyboardEvent) => hotkeys(e);
    const add = () => hotkeys(undefined, "new");
    const close = () => hotkeys(undefined, "close");
    window.addEventListener("keydown", key, true);
    window.addEventListener("nodalstudio:docs-new", add);
    window.addEventListener("nodalstudio:docs-close", close);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("nodalstudio:docs-new", add);
      window.removeEventListener("nodalstudio:docs-close", close);
    };
  }, []);
  async function follow(path: string, heading?: string) {
    const opened = await s.open(path);
    if (heading && opened) {
      const normalize = (str: string) => str.toLowerCase().trim().replace(/\s+/g, "-");
      const index = opened.text
        .split("\n")
        .findIndex((l) => /^#+\s/.test(l) && normalize(l.replace(/^#+\s+/, "")) === normalize(heading));
      if (index < 0) throw new Error("linkMissing");
      await s.open(path, index + 1);
    }
    select([path]);
  }
  async function navigate(href: string) {
    if (!root || !tab) return;
    if (href.startsWith("wiki:")) {
      const [ref, heading] = decodeURIComponent(href.slice(5)).split("#");
      if (!ref) return follow(tab.path, heading);
      const results = await docs.search(root, crypto.randomUUID(), ref, true, true);
      const choices = results?.hits.map((h) => h.path).filter((p) => matchesWiki(p, ref)) ?? [];
      if (!choices.length) throw new Error("linkMissing");
      if (choices.length === 1 && !results?.partial) return follow(choices[0], heading);
      linkTo({ term: "", choices, heading });
      return;
    }
    const [raw, heading] = href.split("#");
    const to = raw ? localPath(tab.path, raw) : tab.path;
    if (!to) throw new Error("linkMissing");
    await follow(to, decodeURIComponent(heading ?? ""));
  }
  function insert(path: string) {
    const editor = editorHost.view;
    if (!editor || !tab) return;
    editor.dispatch(
      editor.state.replaceSelection("[" + leaf(path).replace(/[[\]]/g, "") + "](" + relativeLink(tab.path, path) + ")"),
    );
  }
  async function prepare(intent: Intent, paths: string[]) {
    const selection = editorHost.view?.state.selection.main;
    const excerpt =
      paths.length === 1 && tab?.path === paths[0] && selection && !selection.empty
        ? editorHost.view?.state.sliceDoc(selection.from, selection.to)
        : undefined;
    if (intent === "update" && (!tab || !(await s.flush()))) throw new Error("pending");
    const target = intent === "update" ? (await capture(s, [tab!.path]))[0] : undefined;
    const sources = await capture(
      s,
      paths.filter((p) => p !== target?.path),
      excerpt,
    );
    if (root === s.root) organize({ intent, sources, target });
  }
  function actions(m: Menu): SchemaObjectMenuAction[] {
    const entry = m.entry;
    const path = entry?.path ?? tab?.path ?? "";
    const folder = entry?.folder ? path : parent(path);
    const paths = selected.includes(path) && selected.length > 1 ? selected : [path];
    const items: SchemaObjectMenuAction[] = [];
    const assistant: SchemaObjectMenuAction[] = [];
    if (!entry?.folder && isText(path)) {
      if (entry || m.agent) {
        assistant.push(
          { label: t("docs.ask"), leading: <ActionIcon name="comment" />, run: () => run(prepare("ask", paths)) },
          {
            label: t("docs.compose"),
            leading: <ActionIcon name="documents" />,
            run: () => run(prepare("compose", paths)),
          },
        );
        if (tab && isText(tab.path) && paths.some((p) => p !== tab.path))
          assistant.push({
            label: t("docs.update"),
            leading: <ActionIcon name="edit" />,
            run: () => run(prepare("update", paths)),
          });
        if (m.agent) return assistant;
      }
      if (path === tab?.path) {
        items.push(
          {
            label: t("docs.saveAs"),
            leading: <ActionIcon name="save" />,
            run: () => show({ kind: "saveAs", path, text: tab.text }),
          },
          {
            label: t("docs.copy"),
            leading: <ActionIcon name="copy" />,
            run: () => run(navigator.clipboard.writeText(tab.text)),
          },
        );
        if (!tab.preview)
          items.push(
            {
              label: t("docs.source"),
              leading: <ActionIcon name="code" />,
              checkbox: true,
              checked: source,
              run: () => toggleSource(!source),
            },
            { label: t("docs.link"), leading: <ActionIcon name="relationships" />, run: () => linkTo({ term: "" }) },
          );
      }
    }
    items.push(
      {
        label: t("docs.new"),
        leading: <ActionIcon name="documentAdd" />,
        separatorBefore: !!items.length,
        run: () => create(folder),
      },
      { label: t("docs.folder"), leading: <ActionIcon name="folderAdd" />, run: () => create(folder, true) },
    );
    if (path)
      items.push({
        label: t("docs.move"),
        leading: <ActionIcon name="edit" />,
        run: () => show({ kind: "move", path }),
      });
    if (assistant.length) {
      assistant[0].separatorBefore = true;
      items.push(...assistant);
    }
    if (path)
      items.push({
        label: t("docs.trash"),
        leading: <ActionIcon name="trash" />,
        separatorBefore: true,
        danger: true,
        run: () => show({ kind: "trash", path }),
      });
    return items;
  }
  const repeatedFolders = duplicates(s.folders.map((item) => folderName(item.path)));
  const repeatedFiles = duplicates(s.tabs.map((item) => leaf(item.path)));
  const empty = (
    <section className="docs-empty">
      <ActionIcon name={root ? "folderOpen" : "documents"} />
      <h2 title={root?.path}>{root ? folderName(root.path) : t("docs.title")}</h2>
      <p>{t(root ? "docs.start" : reply ? "docs.replyFolder" : "docs.intro")}</p>
      <div className="ds-surface">
        <Button variant="primary" onClick={() => (root ? create() : run(toggleFolder()))}>
          <ActionIcon name={root ? "documentAdd" : "folderOpen"} />
          {t(root ? "docs.new" : "docs.open")}
        </Button>
        {reply && !root ? (
          <Button onClick={consumeReply}>{t("docs.cancel")}</Button>
        ) : (
          <Button onClick={() => (root ? focus(true) : create())}>
            <ActionIcon name={root ? "search" : "documentAdd"} />
            {t(root ? "docs.quick" : "docs.new")}
            {root && <kbd>{modifier}P</kbd>}
          </Button>
        )}
      </div>
      {!root && s.folders.length > 0 && (
        <div className="docs-recent">
          <small>{t("docs.recent")}</small>
          {s.folders.slice(0, 5).map((f) => (
            <button type="button" className="docs-hit" key={f.key} onClick={() => run(toggleFolder(f.key))}>
              <strong>
                <ActionIcon name="folder" />
                {folderName(f.path)}
              </strong>
              <span title={f.path}>{f.path}</span>
            </button>
          ))}
        </div>
      )}
      {!root && !reply && <small>{t("docs.chooseParent")}</small>}
    </section>
  );
  return (
    <div className="docs-workspace" style={{ "--docs-width": width + "px" } as CSSProperties}>
      {root && sidebar && (
        <>
          <aside
            id={sidebarId}
            className="docs-sidebar"
            onKeyDown={(e) => {
              if (e.defaultPrevented || isKeyboardComposing(e.nativeEvent)) return;
              if (e.key !== "Escape") return navigateMatches(e);
              if (searching || e.target === input.current) {
                e.preventDefault();
                resetSearch();
                returnToDocument();
              } else if (selected.length > 1) {
                e.preventDefault();
                select([]);
              }
            }}
          >
            <header className="docs-row">
              <ActionIcon name="folderOpen" />
              <select
                aria-label={t("docs.open")}
                value={root.key}
                title={root.path}
                onChange={(e) =>
                  run(e.target.value === "close" ? s.closeRoot() : toggleFolder(e.target.value || undefined))
                }
              >
                {s.folders.map((f) => (
                  <option key={f.key} value={f.key}>
                    {repeatedFolders.has(folderName(f.path)) ? f.path : folderName(f.path)}
                  </option>
                ))}
                <option value="">{t("docs.open")}</option>
                <option value="close">{t("docs.closeFolder")}</option>
              </select>
              <IconButton
                label={t("docs.new")}
                description={modifier + "N"}
                icon="documentAdd"
                onClick={() => create()}
              />
              <IconButton label={t("docs.folder")} icon="folderAdd" onClick={() => create("", true)} />
              {!root.watching && (
                <IconButton label={t("docs.refresh")} icon="refresh" onClick={() => run(s.poll(true))} />
              )}
            </header>
            <div className="docs-row docs-search">
              <ActionIcon name="search" />
              <input
                ref={input}
                type="search"
                placeholder={t(quick ? "docs.findFile" : "docs.search")}
                spellCheck={false}
                autoComplete="off"
                aria-label={t(quick ? "docs.quick" : "docs.search")}
                value={search}
                onChange={(e) => query(e.target.value)}
                onCompositionStart={() => compose(true)}
                onCompositionEnd={() => compose(false)}
              />
              {quick || search ? (
                <IconButton
                  label={t("docs.closeSearch")}
                  icon="close"
                  description="Esc"
                  onClick={() => {
                    resetSearch();
                    input.current?.focus();
                  }}
                />
              ) : (
                <kbd aria-hidden="true">{findKeys}</kbd>
              )}
            </div>
            {searching && (
              <Segmented
                className="docs-scope"
                label={t("docs.scopeSearch")}
                value={quick ? "name" : "text"}
                options={[
                  { value: "text", label: t("docs.body"), title: findKeys },
                  { value: "name", label: t("docs.filename"), title: modifier + "P" },
                ]}
                onChange={(v) => focus(v === "name")}
              />
            )}
            <div className="docs-tree-container" hidden={searching} title={t("docs.select")}>
              <Tree
                key={root.id}
                root={root}
                revision={s.refresh}
                hidden={searching || !visible}
                active={tab?.path}
                selected={selected}
                choose={choose}
                menu={(e, entry) => {
                  e.preventDefault();
                  popup({ origin: e.currentTarget, entry, x: e.clientX, y: e.clientY });
                }}
              />
            </div>
            {searching && !composing && (
              <div className="docs-scroll docs-matches">
                <Matches
                  key={JSON.stringify([root.id, s.searchRevision, search, quick])}
                  root={root}
                  byName={quick}
                  term={search}
                  opened={s.tabs}
                  open={(path, line) => {
                    choose(path, false, line, true);
                    if (quick) resetSearch();
                  }}
                />
              </div>
            )}
            {selected.length > 1 && (
              <div className="docs-row docs-selection ds-surface">
                <Button onClick={() => run(prepare("compose", selected))}>
                  <ActionIcon name="agent" />
                  {t("docs.compose")} · {selected.length}
                </Button>
                <IconButton icon="close" label={t("docs.clearSelection")} onClick={() => select([])} />
              </div>
            )}
            {root.git && (
              <button
                className="docs-git docs-row"
                title={root.git.root}
                onClick={() => show({ kind: "review", path: root.git!.root })}
              >
                <ActionIcon name="git" />
                {root.git.branch ?? "Git"} · {t("docs.review")}
              </button>
            )}
          </aside>
          <SidebarRail
            side="left"
            expanded
            width={width}
            minWidth={min}
            maxWidth={max}
            onResize={(w) => {
              resize(Math.round(w));
              writePanelWidth(widthKey, w);
            }}
            onToggle={() => setSidebar(false)}
          />
        </>
      )}
      {root && sidebar && (
        <button className="docs-scrim" aria-label={t("docs.close")} onClick={() => setSidebar(false)} />
      )}
      <main ref={main} className="docs-main">
        {s.error && (
          <div role="alert" className="docs-row docs-alert ds-surface">
            {errorText(t, s.error)}
            <IconButton
              icon="close"
              label={t("docs.close")}
              onClick={() => {
                s.clearError();
              }}
            />
          </div>
        )}
        {s.busy && <div role="status">{t("docs.loading")}</div>}
        {root && tab ? (
          <>
            <header className="docs-row docs-tabs">
              <div className="docs-tablist" ref={tabStrip}>
                {s.tabs.map((item) => (
                  <div
                    key={item.path}
                    data-active={tab === item}
                    className="docs-row docs-tab"
                    onContextMenu={(e) => {
                      e.preventDefault();
                      popup({
                        origin: e.currentTarget,
                        entry: { path: item.path, folder: false },
                        x: e.clientX,
                        y: e.clientY,
                      });
                    }}
                  >
                    <button title={item.path} aria-pressed={tab === item} onClick={() => choose(item.path)}>
                      <CodeFileIcon path={item.path} />
                      {item.dirty && (
                        <span className="docs-dirty" aria-label={t("docs.unsaved")}>
                          ●
                        </span>
                      )}
                      <span>
                        {leaf(item.path)}
                        {repeatedFiles.has(leaf(item.path)) && (
                          <small> · {parent(item.path) || folderName(root.path)}</small>
                        )}
                      </span>
                    </button>
                    <IconButton
                      icon="close"
                      label={t("docs.close") + " " + item.path}
                      description={tab === item ? modifier + "W" : undefined}
                      onClick={() => closeTab(item)}
                    />
                  </div>
                ))}
              </div>
              {isText(tab.path) && (
                <>
                  <Segmented
                    label={t("docs.view")}
                    className="docs-view"
                    value={tab.preview ? "preview" : "edit"}
                    options={[
                      { value: "edit", label: t("docs.edit"), icon: "edit" },
                      { value: "preview", label: t("docs.preview"), icon: "eye" },
                    ]}
                    onChange={(v) => {
                      if ((v === "preview") !== tab.preview) s.togglePreview(tab);
                    }}
                  />
                  <IconButton
                    icon="agent"
                    aria-haspopup="menu"
                    aria-expanded={!!menu?.agent}
                    label={t("docs.ask")}
                    onClick={(e) => popup({ origin: e.currentTarget, agent: true })}
                  />
                </>
              )}
              <IconButton
                icon="more"
                aria-haspopup="menu"
                aria-expanded={!!menu && !menu.agent && !menu.entry}
                label={t("docs.actions")}
                onClick={(e) => popup({ origin: e.currentTarget })}
              />
            </header>
            {tab.error && (
              <div role="alert" className="docs-row docs-alert ds-surface">
                <ActionIcon name="warning" />
                {errorText(t, tab.error)}
                {tab.conflict ? (
                  <>
                    <Button onClick={() => show({ kind: "compare", tab, path: tab.path })}>{t("docs.compare")}</Button>
                    <Button onClick={() => run(s.resolve(tab, false))}>{t("docs.useDisk")}</Button>
                  </>
                ) : (
                  <Button onClick={() => run(tab.dirty ? s.save(tab) : s.poll(true))}>{t("docs.retry")}</Button>
                )}
                <Button onClick={() => show({ kind: "saveAs", path: tab.path, text: tab.text })}>
                  {t("docs.saveAs")}
                </Button>
              </div>
            )}
            {!isText(tab.path) ? (
              <Media key={root.id + tab.path} root={root} path={tab.path} fail={s.fail} />
            ) : tab.preview ? (
              <Preview
                key={root.id + tab.path}
                root={root}
                text={tab.text}
                position={tab}
                path={tab.path}
                navigate={(href) => run(navigate(href))}
                external={openExternal}
              />
            ) : (
              <Editor
                key={root.id + tab.path}
                value={tab.text}
                label={tab.path}
                source={source}
                disabled={s.busy}
                onChange={(value) => s.edit(tab, value)}
                onReady={(editor) => {
                  editorHost.attach(editor);
                }}
                jump={tab.jump}
                position={tab}
              />
            )}
            {isText(tab.path) && (
              <footer className="docs-row docs-status">
                <span title={tab.path}>{tab.path.split("/").join("  ›  ")}</span>
                <span role="status">
                  {!tab.dirty && !tab.saving && !tab.error && <ActionIcon name="check" />}
                  {tab.error && !tab.dirty
                    ? errorText(t, tab.error)
                    : t(tab.saving ? "docs.saving" : tab.dirty ? "docs.unsaved" : "docs.saved")}
                </span>
              </footer>
            )}
          </>
        ) : (
          !s.busy && empty
        )}
      </main>
      {visible && menu && (
        <SchemaObjectMenu
          {...(menu.x === undefined ? { anchor: menu.origin } : { x: menu.x, y: menu.y!, origin: menu.origin })}
          showName={false}
          name={t("docs.actions")}
          actions={actions(menu)}
          onClose={(restore) => {
            if (restore) menu.origin.focus();
            popup(undefined);
          }}
        />
      )}
      {root && task && (
        <FileDialog
          task={task}
          session={s}
          onCreated={() => {
            resetSearch();
            returnToDocument();
          }}
          close={() => {
            show(undefined);
            select([]);
            if (window.matchMedia?.("(max-width: 760px)").matches && s.active) setSidebar(false);
          }}
          review={async () => {
            if (!(await s.flush())) throw new Error("pending");
            const prefix = root.git?.relative.replaceAll("\\", "/");
            const path = tab && [prefix, tab.path].filter(Boolean).join("/");
            onReview(await docs.review(root), path);
          }}
        />
      )}
      {root && agent && (
        <Organize
          root={root}
          intent={agent.intent}
          initial={agent.sources}
          target={agent.target}
          session={s}
          close={() => organize(undefined)}
          saveAs={(text, sources) => {
            organize(undefined);
            show({ kind: "saveAs", path: "", text, sources });
          }}
        />
      )}
      {root && link && (
        <ModalSurface label={t("docs.choose")} onDismiss={() => linkTo(undefined)}>
          <div className="docs-shade">
            <section
              className="docs-dialog ds-surface"
              onKeyDown={(e) => {
                if (!e.defaultPrevented && !isKeyboardComposing(e.nativeEvent)) navigateMatches(e);
              }}
            >
              <h3 className="docs-row">
                <ActionIcon name="relationships" />
                {t("docs.choose")}
              </h3>
              {link.choices ? (
                link.choices.map((path) => (
                  <Button
                    key={path}
                    onClick={() => {
                      linkTo(undefined);
                      run(follow(path, link.heading));
                    }}
                  >
                    {path}
                  </Button>
                ))
              ) : (
                <>
                  <input
                    data-modal-focus
                    aria-label={t("docs.quick")}
                    placeholder={t("docs.findFile")}
                    autoComplete="off"
                    spellCheck={false}
                    defaultValue={link.term}
                    onCompositionEnd={(e) => linkTo({ term: e.currentTarget.value })}
                    onChange={(e) => {
                      if (!(e.nativeEvent as InputEvent).isComposing) linkTo({ term: e.target.value });
                    }}
                  />
                  <div className="docs-scroll">
                    <Matches
                      key={JSON.stringify([root.id, s.searchRevision, link.term])}
                      root={root}
                      byName
                      term={link.term}
                      opened={s.tabs.filter((item) => item !== tab)}
                      open={(path) => {
                        linkTo(undefined);
                        insert(path);
                        returnToDocument();
                      }}
                    />
                  </div>
                </>
              )}
              <Button onClick={() => linkTo(undefined)}>{t("docs.cancel")}</Button>
            </section>
          </div>
        </ModalSurface>
      )}
    </div>
  );
}
