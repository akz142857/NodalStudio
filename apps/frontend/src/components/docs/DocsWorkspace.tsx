import {
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
  type CSSProperties,
} from "react";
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
  const searching = !!search || quick;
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
    query("");
    byName(false);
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
  const choose = (path: string, multi = false, line?: number) => {
    if (multi) {
      select((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]));
      return;
    }
    select([path]);
    run(s.open(path, line));
    if (window.matchMedia?.("(max-width: 760px)").matches) setSidebar(false);
  };
  const focus = (name: boolean) => {
    byName(name);
    setSidebar(true);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
  };
  const hotkeys = useEffectEvent((e?: KeyboardEvent, native?: string) => {
    if (
      !visible ||
      s.busy ||
      document.querySelector("dialog[open],[aria-modal=true]") ||
      document.activeElement?.closest(".global-note-panel") ||
      e?.defaultPrevented ||
      (e && isKeyboardComposing(e))
    )
      return;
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
    if (e.shiftKey && key !== "f") return;
    if (key === "s" && tab) run(s.save(tab));
    else if (key === "w" && tab) closeTab(tab);
    else if (key === "p") focus(true);
    else if (key === "f" && e.shiftKey) focus(false);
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
    editor.focus();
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
    if (!entry?.folder && isText(path)) {
      items.push(
        { label: t("docs.ask"), run: () => run(prepare("ask", paths)) },
        { label: t("docs.compose"), run: () => run(prepare("compose", paths)) },
      );
      if (tab && isText(tab.path) && paths.some((p) => p !== tab.path))
        items.push({ label: t("docs.update"), run: () => run(prepare("update", paths)) });
      if (m.agent) return items;
      if (path === tab?.path) {
        items.push(
          { label: t("docs.saveAs"), separatorBefore: true, run: () => show({ kind: "saveAs", path, text: tab.text }) },
          { label: t("docs.copy"), run: () => run(navigator.clipboard.writeText(tab.text)) },
        );
        if (!tab.preview)
          items.push(
            { label: t("docs.source"), checkbox: true, checked: source, run: () => toggleSource(!source) },
            { label: t("docs.link"), run: () => linkTo({ term: "" }) },
          );
      }
    }
    items.push(
      { label: t("docs.new"), separatorBefore: !!items.length, run: () => create(folder) },
      { label: t("docs.folder"), run: () => create(folder, true) },
    );
    if (path)
      items.push(
        { label: t("docs.move"), run: () => show({ kind: "move", path }) },
        { label: t("docs.trash"), danger: true, run: () => show({ kind: "trash", path }) },
      );
    return items;
  }
  const empty = (
    <section className="docs-empty">
      <ActionIcon name="documents" />
      <h2>{t("docs.title")}</h2>
      <p>{root ? root.path : t(reply ? "docs.replyFolder" : "docs.intro")}</p>
      <div>
        <Button variant="primary" onClick={() => (root ? create() : run(toggleFolder()))}>
          {t(root ? "docs.new" : "docs.open")}
        </Button>
        {reply && !root ? (
          <Button onClick={consumeReply}>{t("docs.cancel")}</Button>
        ) : (
          <Button onClick={() => (root ? run(toggleFolder()) : create())}>{t(root ? "docs.open" : "docs.new")}</Button>
        )}
      </div>
      {!root && s.folders.length > 0 && (
        <div className="docs-recent">
          {s.folders.slice(0, 5).map((f) => (
            <button type="button" className="docs-hit" key={f.key} onClick={() => run(toggleFolder(f.key))}>
              {f.path}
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
          <aside id={sidebarId} className="docs-sidebar">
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
                    {f.path.split(/[\\/]/).at(-1)}
                  </option>
                ))}
                <option value="">{t("docs.open")}</option>
                <option value="close">{t("docs.closeFolder")}</option>
              </select>
              <IconButton label={t("docs.new")} icon="documentAdd" onClick={() => create()} />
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
                placeholder={t(quick ? "docs.quick" : "docs.search")}
                aria-label={t(quick ? "docs.quick" : "docs.search")}
                value={search}
                onChange={(e) => query(e.target.value)}
                onCompositionStart={() => compose(true)}
                onCompositionEnd={() => compose(false)}
                onKeyDown={(e) => {
                  if (isKeyboardComposing(e.nativeEvent)) return;
                  if (e.key === "Escape") {
                    e.preventDefault();
                    query("");
                    byName(false);
                    e.currentTarget.blur();
                  }
                  if (e.key === "ArrowDown" || e.key === "Enter") {
                    const first = e.currentTarget.closest("aside")?.querySelector<HTMLButtonElement>(".docs-hit");
                    if (first) {
                      e.preventDefault();
                      if (e.key === "Enter") first.click();
                      else first.focus();
                    }
                  }
                }}
              />
              {!search && (
                <kbd>
                  {usesAppleKeyboard() ? "⌘" : "Ctrl+"}
                  {quick ? "P" : usesAppleKeyboard() ? "⇧F" : "Shift+F"}
                </kbd>
              )}
            </div>
            {searching && (
              <Segmented
                className="docs-scope"
                label={t("docs.scopeSearch")}
                value={quick ? "name" : "text"}
                options={[
                  { value: "text", label: t("docs.body") },
                  { value: "name", label: t("docs.filename") },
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
              <div
                className="docs-scroll docs-matches"
                onKeyDown={(e) => {
                  if (isKeyboardComposing(e.nativeEvent)) return;
                  if (e.key === "Escape") {
                    query("");
                    byName(false);
                    input.current?.focus();
                    return;
                  }
                  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                  const rows = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(".docs-hit"));
                  const index = rows.indexOf(e.target as HTMLButtonElement);
                  if (index < 0) return;
                  e.preventDefault();
                  if (e.key === "ArrowUp" && index === 0) input.current?.focus();
                  else rows[index + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
                }}
              >
                <Matches
                  key={JSON.stringify([root.id, s.searchRevision, search, quick])}
                  root={root}
                  byName={quick}
                  term={search}
                  open={(path, line) => {
                    choose(path, false, line);
                    if (quick) {
                      byName(false);
                      query("");
                    }
                  }}
                />
              </div>
            )}
            {selected.length > 1 && (
              <Button onClick={() => run(prepare("compose", selected))}>
                {t("docs.compose")} · {selected.length}
              </Button>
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
      <main className="docs-main">
        {s.error && (
          <div role="alert" className="docs-row docs-alert">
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
                      <span>{leaf(item.path)}</span>
                    </button>
                    <IconButton
                      icon="close"
                      label={t("docs.close") + " " + leaf(item.path)}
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
                    label={t("docs.ask")}
                    onClick={(e) => popup({ origin: e.currentTarget, agent: true })}
                  />
                </>
              )}
              <IconButton icon="more" label={t("docs.actions")} onClick={(e) => popup({ origin: e.currentTarget })} />
            </header>
            {tab.error && (
              <div role="alert" className="docs-row docs-alert">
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
                line={tab.line}
                position={tab}
              />
            )}
            {isText(tab.path) && (
              <footer className="docs-row docs-status">
                <span title={tab.path}>{tab.path.split("/").join("  ›  ")}</span>
                <span role="status">
                  {!tab.dirty && !tab.saving && <ActionIcon name="check" />}
                  {t(tab.saving ? "docs.saving" : tab.dirty ? "docs.unsaved" : "docs.saved")}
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
            <section className="docs-dialog ds-surface">
              <h3>{t("docs.choose")}</h3>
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
                    placeholder={t("docs.quick")}
                    value={link.term}
                    onChange={(e) => linkTo({ term: e.target.value })}
                  />
                  <div className="docs-scroll">
                    <Matches
                      key={JSON.stringify([root.id, s.searchRevision, link.term])}
                      root={root}
                      byName
                      term={link.term}
                      open={(path) => {
                        linkTo(undefined);
                        insert(path);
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
