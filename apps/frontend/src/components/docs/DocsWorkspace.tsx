import { DialogGrip } from "../../design-system/DialogGrip";
import { UpdateDocument } from "./UpdateDocument";
import { type DocTaskReturnTarget, type DocUpdate, DocsContext, matchesTaskSource, snapshotDoc, useDocLinks, type DocSource } from "./handoff";
import { validateTraceReference } from "../agents/lead-trace-links";
import { DocTransfer } from "./DocTransfer";
import { CodeDocumentBreadcrumb, FileReaderToolbar } from "../code-view/FileReaderToolbar";
import { useContentSearchShortcut } from "../code-view/file-search-shortcuts";
import { createFileActions, fileEditActions, filePathActions } from "../code-view/file-menu-actions";
import { FileToolbarActions } from "../code-view/FileActions";
import { useFinderPaste } from "../code-view/use-finder-paste";
import { changeCodeProject } from "../code-view/code-project-change";
import type { SystemFileProps } from "../code-view/use-system-files";
import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
  type CSSProperties,
} from "react";
import { flushSync } from "react-dom";
import { isTauri } from "@tauri-apps/api/core";
import type { EditorView } from "@codemirror/view";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { WorkspaceVisibleContext } from "../../design-system/workspace-visibility";
import { readPanelWidth, writePanelWidth, WORKSPACE_LEFT_WIDTH } from "../../design-system/workspace-layout";
import { useI18n } from "../../i18n";
import type { CodePasteResult, CodeReviewProject } from "../../platform/code-review";
import { protectClose, docs, type Entry, type Root, type TaskSource } from "../../platform/docs";
import { useUpdateBlocker } from "../../platform/update-guard";
import { ActionIcon } from "../ActionIcon";
import { selectAllInCodeMirror, selectAllInElement } from "../editor-selection";
import { IconButton } from "../IconButton";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { CodeFileViewSwitcher } from "../code-view/CodeFileContent";
import { Outline, Templates } from "./DocumentNavigation";
import { Segmented } from "../Segmented";
import { FileSearchField, type FileSearchMode } from "../code-view/FileSearch";
import { SidebarRail } from "../SidebarRail";
import { tabIndexShortcutDigit, tabCycleBracketDirection, usesAppleKeyboard } from "../command-shortcuts";
import { isKeyboardComposing } from "../keyboard-composition";
import { CodeProjectSwitcher, CodeProjectsPanel, type ProjectAction } from "../code-view/CodeProjectsPanel";
import { controlTabDirection, visualTabOrder } from "../code-view/code-review-tabs";
import { CodeTabBar } from "../code-view/CodeTabBar";
import { isCodeContextMenuKey, useCodeContextMenu } from "../code-view/use-code-context-menu";
import { useFileTabs } from "../code-view/use-file-tabs";
import type { InlineEntryEdit } from "../code-view/FileTreeEntry";
import { folderName } from "./projects";
import "../code-view/code-review.css";
import { codeReviewSidebarMaxWidth as max, codeReviewSidebarMinWidth as min } from "../code-view/code-review-store";
import { Editor, Media, Preview } from "./Editor";
import { pasteSnapshot, readClipboardSnapshot, type ClipboardSnapshot } from "../clipboard-snapshot";
import { imagePaste } from "./image-paste";
import type { SelectionStats } from "../code-view/vscode-selection";
import { canMoveInto } from "../code-view/use-tree-move";
import {
  BatchFailure,
  Session,
  leaf,
  parent,
  isText,
  topLevelPaths,
  loadDocsTreePrefs,
  saveDocsTreePrefs,
  loadDocsExpanded,
  saveDocsExpanded,
  type DocsTreePrefs,
  type Tab,
} from "./session";
import { FileDialog, type Task } from "./FileDialog";
import { Tree, Matches, DocsQuickOpen, type TreeShortcutAction } from "./Tree";
import { useMoveReview } from "./use-move-review";
import { locateSelection } from "./comparison";
import { SelectionReview, SelectionTask } from "./SelectionReview";
import { RelatedTasks } from "./RelatedTasks";
import { SelectionAgent, type DocumentSelection } from "./SelectionAgent";
import { InlineAgent, type InlineRequest } from "./InlineAgent";
import { Organize } from "./Organize";
import { capture, type Intent, type Source } from "./sources";
import { localPath, matchesWiki, relativeLink } from "./links";
import { errorText } from "./error";
import "./docs.css";

class EditorHost {
  view?: EditorView;
  get current() {
    return this.view;
  }
  attach(view?: EditorView) {
    this.view = view;
  }
}
interface Props {
  treeDrop?: SystemFileProps["treeDrop"];
  allowFinder?: boolean;
  allowFinderReveal?: boolean;
  onOpenInTerminal?: (target: { cwd: string }) => void;
  sidebarId: string;
  sidebar: boolean;
  setSidebar: (open: boolean) => void;
  quitRef: RefObject<() => Promise<boolean>>;
  reply?: { text: string; update?: DocUpdate };
  consumeReply: () => void;
  openExternal: (url: string) => void;
  showDocs: () => void;
  onReview: (project: CodeReviewProject, path?: string) => void;
}
type Review = { kind: "task" | "compare" | "ask"; source: DocSource } | { kind: "related"; root: Root; path: string; repo: string };
interface Menu {
  origin: HTMLElement;
  entry?: Entry;
  row?: number;
  selection?: DocumentSelection;
}
type TraceInvalidReason = "unlinked" | "access" | "missing" | "dirty" | "version_changed";
interface TracedSourceState {
  status: "valid" | "historical_invalid";
  source: TaskSource;
  returnTo: DocTaskReturnTarget;
  reason?: TraceInvalidReason;
  currentVersion?: string | null;
  canOpenCurrentDoc?: boolean;
}
function resolveTraceReturnTarget(
  source: TaskSource,
  returnTask?: DocTaskReturnTarget,
): DocTaskReturnTarget {
  if (returnTask && returnTask.repo === source.repo && returnTask.taskId === source.task) {
    return returnTask;
  }
  return {
    repo: source.repo,
    taskId: source.task,
    revision: source.revision,
  };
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

const widthKey = "nodalstudio:docs-width";

function DocsTreeViewOptions({
  prefs,
  confirmPaste,
  onChange,
  canRevealActive,
  onRevealActive,
}: {
  prefs: DocsTreePrefs;
  confirmPaste?: { checked: boolean; toggle: () => void };
  onChange: (patch: Partial<DocsTreePrefs>) => void;
  canRevealActive: boolean;
  onRevealActive: () => void;
}) {
  const { t } = useI18n();
  const [anchor, setAnchor] = useState<HTMLButtonElement>();
  const label = t("codeReview.fileViewOptions");
  return (
    <>
      <IconButton
        icon="sliders"
        label={label}
        className="code-review-tool"
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        onClick={(event) => setAnchor(anchor ? undefined : event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          setAnchor(event.currentTarget);
        }}
      />
      {anchor && (
        <SchemaObjectMenu
          anchor={anchor}
          name={label}
          showName={false}
          className="code-review-view-options"
          actions={[
            {
              label: t("codeReview.compactFolders"),
              checked: prefs.compactFolders,
              checkbox: true,
              run: () => onChange({ compactFolders: !prefs.compactFolders }),
            },
            {
              label: t("codeReview.showHidden"),
              checked: prefs.showHidden,
              checkbox: true,
              run: () => onChange({ showHidden: !prefs.showHidden }),
            },
            {
              label: t("docs.autoReveal"),
              checked: prefs.autoReveal,
              checkbox: true,
              run: () => onChange({ autoReveal: !prefs.autoReveal }),
            },
            ...(confirmPaste ? [{
              label: t("codeReview.files.confirmFinderPaste"), checked: confirmPaste.checked, checkbox: true, run: confirmPaste.toggle,
            }] : []),
            {
              label: t("docs.sortBy"),
              separatorBefore: true,
              children: [
                {
                  label: t("docs.sort.name"),
                  checked: prefs.sortOrder === "name",
                  run: () => onChange({ sortOrder: "name" }),
                },
                {
                  label: t("docs.sort.modified"),
                  checked: prefs.sortOrder === "modified",
                  run: () => onChange({ sortOrder: "modified" }),
                },
                {
                  label: t("docs.sort.type"),
                  checked: prefs.sortOrder === "type",
                  run: () => onChange({ sortOrder: "type" }),
                },
              ],
            },
            ...(canRevealActive
              ? [
                  {
                    label: t("docs.revealActiveFile"),
                    separatorBefore: true,
                    run: onRevealActive,
                  },
                ]
              : []),
          ]}
          onClose={(restoreFocus) => {
            setAnchor(undefined);
            if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}

export default function DocsWorkspace({
  treeDrop,
  allowFinder = false,
  allowFinderReveal = false,
  onOpenInTerminal,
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
  const bridge = useContext(DocsContext);
  const [s] = useState(() => bridge?.session ?? new Session());
  useSyncExternalStore(s.subscribe, s.snapshot);
  const register = bridge?.register;
  useEffect(() => {
    register?.(s);
    return () => register?.(undefined);
  }, [s, register]);
  const moveReview = useMoveReview(s);
  const [review, setReview] = useState<Review>();
  const [taskPending, setTaskPending] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const [transfer, setTransfer] = useState<DocSource>();
  const [tracedSource, setTracedSource] = useState<TracedSourceState>();
  const [trackedBridgeRepo, setTrackedBridgeRepo] = useState(bridge?.repo);
  const bridgeRepoRef = useRef(bridge?.repo);
  const locateSeqRef = useRef(0);
  if (trackedBridgeRepo !== bridge?.repo) {
    setTrackedBridgeRepo(bridge?.repo);
    setTracedSource(undefined);
  }
  useLayoutEffect(() => {
    bridgeRepoRef.current = bridge?.repo;
    locateSeqRef.current += 1;
  }, [bridge?.repo]);
  const links = useDocLinks(!!s.root);
  const [width, resize] = useState(() => readPanelWidth(widthKey, WORKSPACE_LEFT_WIDTH, min, max));
  const [selected, select] = useState<string[]>([]);
  const [search, query] = useState("");
  const [quickOpen, setQuickOpen] = useState<FileSearchMode>();
  const [outline, setOutline] = useState(false);
  const [quick, byName] = useState(false);
  const [source, toggleSource] = useState(false);
  const [managing, manage] = useState(false);
  const [filter, setFilter] = useState("");
  const projectScroll = useRef(0);
  const [reveal, setReveal] = useState<{ path: string; active?: string }>();
  const [treePrefs, setTreePrefs] = useState<DocsTreePrefs>(() => loadDocsTreePrefs());
  const updateTreePrefs = useCallback((patch: Partial<DocsTreePrefs>) => {
    if (patch.showHidden === false) {
      select((paths) => paths.filter((path) => !path.split("/").some((part) => part.startsWith("."))));
    }
    setTreePrefs((prev) => {
      const next = { ...prev, ...patch };
      saveDocsTreePrefs(next);
      return next;
    });
  }, []);
  const [expandedState, setExpandedState] = useState<{ key?: string; paths: string[] }>(() => ({
    key: s.root?.key,
    paths: s.root ? loadDocsExpanded(s.root.key) : [],
  }));
  const [pasteResult, setPasteResult] = useState<{ root: Root } & (
    { result: CodePasteResult; dropped: boolean } | { error: unknown }
  )>();
  useEffect(() => {
    if (!pasteResult || !("result" in pasteResult) || pasteResult.result.skipped) return;
    const timer = window.setTimeout(() => setPasteResult(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [pasteResult]);
  const [partialBatch, reportBatch] = useState<BatchFailure>();
  const [clipboard, setClipboard] = useState<{ mode: "cut" | "copy"; paths: string[] }>();
  const focusedEntryRef = useRef<{ entry?: Entry; row: number }>({ row: 0 });
  const onFocusEntry = useCallback((entry: Entry | undefined, row: number) => {
    focusedEntryRef.current = { entry, row };
  }, []);
  const [inline, editInline] = useState<InlineEntryEdit & { row: number }>();
  const [menu, popup] = useState<Menu>();
  const [task, show] = useState<Task>();
  const [assistant, setAssistant] = useState<InlineRequest>();
  const [agent, organize] = useState<{ initialQuestion?: string; candidates?: string[]; intent: Intent; sources: Source[]; target?: Source }>();
  const [link, linkTo] = useState<{ term: string; choices?: string[]; heading?: string }>();
  const [composing, compose] = useState(false);
  const [selectionStats, setSelectionStats] = useState<SelectionStats | null>(null);

  const input = useRef<HTMLInputElement>(null);
  const [editorHost] = useState(() => new EditorHost());
  const root = s.root,
    tab = s.active;
  const related = bridge?.canTask && bridge.repo && tab && root
    ? links.data?.sources.filter(item => item.repo === bridge.repo && item.folder === root.key && item.path === tab.path) ?? []
    : [];
  if (review && (review.kind === "related"
    ? review.root !== root || review.path !== tab?.path || review.repo !== bridge?.repo || !related.length
    : review.source.rootId !== root?.id)) setReview(undefined);
  useLayoutEffect(() => {
    if (review && visible) panel.current?.focus({ preventScroll: true });
  }, [review, visible]);
  if (expandedState.key !== root?.key) {
    setExpandedState({ key: root?.key, paths: root ? loadDocsExpanded(root.key) : [] });
  }
  const expanded = expandedState.paths;
  const setExpanded = useCallback((update: string[] | ((prev: string[]) => string[])) => {
    setExpandedState((prev) => {
      const next = typeof update === "function" ? update(prev.paths) : update;
      if (next === prev.paths) return prev;
      if (prev.key) saveDocsExpanded(prev.key, next);
      return { key: prev.key, paths: next };
    });
  }, []);
  const cutPaths = useMemo(
    () => new Set(clipboard?.mode === "cut" ? clipboard.paths : []),
    [clipboard],
  );
  const treeListOptions = useMemo(
    () => ({
      compactFolders: treePrefs.compactFolders,
      showHidden: treePrefs.showHidden,
      sortOrder: treePrefs.sortOrder,
    }),
    [treePrefs.compactFolders, treePrefs.showHidden, treePrefs.sortOrder],
  );
  useEffect(() => {
    if (!tab?.preview) return;
    const syncPreviewSelection = () => {
      const sel = window.getSelection();
      const article = main.current?.querySelector(".docs-preview .code-review-markdown-article");
      if (!sel || sel.isCollapsed || !article?.contains(sel.anchorNode) || !article.contains(sel.focusNode)) {
        setSelectionStats((prev) => (prev === null ? prev : null));
        return;
      }
      const text = sel.toString();
      if (!text.length) {
        setSelectionStats((prev) => (prev === null ? prev : null));
        return;
      }
      const lines = text.split("\n").length;
      const chars = text.length;
      setSelectionStats((prev) => (prev && prev.chars === chars && prev.lines === lines ? prev : { chars, lines }));
    };
    syncPreviewSelection();
    document.addEventListener("selectionchange", syncPreviewSelection);
    return () => {
      document.removeEventListener("selectionchange", syncPreviewSelection);
      setSelectionStats(null);
    };
  }, [tab?.path, tab?.preview]);
  const currentAssistant = assistant && root?.id === assistant.source.rootId && tab?.path === assistant.source.path
    ? assistant : undefined;
  const opened = currentAssistant?.collapsed ? undefined : currentAssistant;
  const searching = !!search.trim();
  const markdown = tab && isText(tab.path) && !/\.txt$/i.test(tab.path);
  const outlining = !!markdown && outline && !searching && !inline;
  const finderEnabled = allowFinder && visible && sidebar && !managing && !searching && !outlining && !inline && !s.busy;
  const finderPaste = useFinderPaste(finderEnabled ? root?.id : undefined);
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
        main.current.querySelector<HTMLElement>('.code-review-tab[data-active="true"] > button') ??
        document.getElementById(sidebarId)?.querySelector<HTMLElement>(".docs-tree");
      target?.focus({ preventScroll: true });
    }
  });
  useLayoutEffect(() => {
    if (focusRequest) focusDocument();
  }, [focusRequest]);
  const resetSearch = () => {
    setOutline(false);
    query("");
    byName(false);
    compose(false);
  };
  const closeReview = () => {
    if (taskPending) return;
    setReview(undefined);
    returnToDocument();
  };
  const blocked = taskPending || !!transfer || s.pending || !!task || !!agent || !!inline;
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
    quitRef.current = async () => !taskPending && !task && !agent && !inline && (await s.flush());
    const guard = (e: BeforeUnloadEvent) => {
      s.persist();
      if (taskPending || s.pending || task || agent || inline) {
        e.preventDefault();
        e.returnValue = true;
      }
    };
    window.addEventListener("beforeunload", guard);
    return () => {
      window.removeEventListener("beforeunload", guard);
      quitRef.current = () => Promise.resolve(true);
    };
  }, [s, quitRef, task, agent, inline, taskPending]);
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
    if (reply && !reply.update && s.root && !s.busy && !task && !agent) {
      show({ kind: "saveAs", path: "", text: reply.text });
      consumeReply();
    }
  });
  useEffect(() => {
    queueMicrotask(receive);
  }, [reply, root, s.busy, task, agent]);
  const onPartial = (failure: BatchFailure) => {
    if (failure.root !== s.root) return;
    reportBatch(failure);
    select([failure.failed, ...failure.pending]);
    setClipboard(undefined);
  };
  const run = (work: Promise<unknown>) => {
    void work.catch((error: unknown) => error instanceof BatchFailure ? onPartial(error) : s.fail(error));
  };
  const toggleFolder = async (key?: string, create = false) => {
    if (taskPending) return;
    if (key && key === root?.key) {
      manage(false);
      return;
    }
    const opened = await s.switchRoot(key, create);
    if (!opened) return;
    setAssistant(undefined);
    s.nextEntry();
    setReveal(undefined);
    editInline(undefined);
    setClipboard(undefined);
    manage(false);
    select([]);
    resetSearch();
    setSidebar(true);
    if (opened.name && !reply) startEntry("", false, 0, undefined, opened.name);
    return opened;
  };
  async function projectAction(action: ProjectAction) {
    if (s.busy) return;
    switch (action.kind) {
      case "open":
        return toggleFolder(action.id);
      case "add":
        return toggleFolder();
      case "remove":
        return s.removeProject(action.id);
      case "relocate": {
        const next = await toggleFolder();
        if (next && next.key !== action.id) {
          s.relocateProject(action.id, next.key);
        }
        return;
      }
      case "group":
        s.projects.edit(action.input);
        break;
      case "pin":
        s.projects.update(action.id, { pinned: action.pinned });
        break;
    }
    s.emit();
  }
  const startEntry = (directory = "", folder = false, row = 0, rename?: string, initialName?: string) => {
    const root = s.root;
    if (!root) {
      run(toggleFolder(undefined, true));
      return;
    }
    if (s.busy) return;
    const id = s.nextEntry();
    setSidebar(true);
    manage(false);
    resetSearch();
    const origin = document.activeElement;
    const finish = (restore = false) => {
      if (!s.currentEntry(id)) return;
      editInline(undefined);
      if (!restore) return;
      if (origin instanceof HTMLElement && origin.isConnected && origin.tabIndex >= 0)
        origin.focus({ preventScroll: true });
      else document.getElementById(sidebarId)?.querySelector<HTMLElement>(".docs-tree")?.focus();
    };
    editInline({
      id,
      directory,
      initialName,
      row,
      kind: folder ? "folder" : "file",
      rename: rename ? { path: rename, name: leaf(rename) } : undefined,
      failure: (err) => errorText(t, err),
      save: async (name) => {
        if (root !== s.root || name.includes("\\")) throw new Error("invalid");
        if (rename) {
          if (name === "." || name === ".." || name.includes("/")) throw new Error("invalid");
        } else {
          const parts = name.split("/");
          if (parts.some((seg) => !seg || seg === "." || seg === "..")) throw new Error("invalid");
        }
        let path = directory ? directory + "/" + name : name;
        if (!folder && !isText(path) && (!rename || isText(rename))) path += ".md";
        if (rename) {
          if (path !== rename) {
            if (!(await moveReview.approve([{ path: rename, target: path }])) || !s.currentEntry(id)) {
              finish(true);
              return rename;
            }
            reportBatch(undefined);
            await s.manage(rename, path);
          }
        } else if (folder) {
          await docs.mkdir(root, path);
        } else if (name.includes("/")) {
          await docs.createFile(root, path, "");
        } else {
          await docs.copy(root, root, path, "");
        }
        if (s.root === root) {
          if (!rename && path.includes("/")) {
            const parts = path.split("/");
            const dirs = parts.slice(0, -1).map((_, idx) => parts.slice(0, idx + 1).join("/"));
            setExpanded((prev) => {
              const next = [...new Set([...prev, ...dirs])];
              return next.length > prev.length && next.length <= 256 ? next : prev;
            });
          }
          s.reload();
        }
        return path;
      },
      onSaved: (path) => {
        if (!s.currentEntry(id) || s.root !== root) return;
        finish();
        select([]);
        if (!folder && !rename) choose(path, { focusAfter: true });
        else document.getElementById(sidebarId)?.querySelector<HTMLElement>(".docs-tree")?.focus();
      },
      onDismiss: finish,
    });
  };
  const locateSource = useEffectEvent(async () => {
    const requested = bridge?.locate;
    if (!requested || s.busy || !visible) return;
    const requestRepo = bridge.repo;
    const requestReturnTask = bridge.returnTask;
    bridge.located();
    const reqSeq = locateSeqRef.current + 1;
    locateSeqRef.current = reqSeq;
    setTracedSource(undefined);

    const isStale = () =>
      locateSeqRef.current !== reqSeq || bridgeRepoRef.current !== requestRepo;

    if (requested.repo !== requestRepo) throw new Error("changed");

    const recordHistorical = (
      source: TaskSource,
      reason: TraceInvalidReason,
      options?: { currentVersion?: string | null; canOpenCurrentDoc?: boolean },
    ) => {
      if (isStale()) return;
      setTracedSource({
        status: "historical_invalid",
        source,
        returnTo: resolveTraceReturnTarget(source, requestReturnTask),
        reason,
        currentVersion: options?.currentVersion ?? null,
        canOpenCurrentDoc: options?.canOpenCurrentDoc ?? false,
      });
    };

    // A rename or unlink may have happened since the task was displayed.
    const linksData = await docs.links();
    if (isStale()) return;
    const source = linksData.sources.find(
      (item) =>
        item.task === requested.task &&
        item.repo === requested.repo &&
        item.folder === requested.folder &&
        item.revision === requested.revision &&
        item.version === requested.version &&
        item.excerptDigest === requested.excerptDigest &&
        item.range?.from === requested.range?.from &&
        item.range?.to === requested.range?.to,
    );
    if (!source) {
      recordHistorical(requested, "unlinked");
      throw new Error("sourceUnavailable");
    }
    if (source.folder !== s.root?.key) {
      await toggleFolder(source.folder);
      if (isStale()) return;
    }
    const folder = s.root;
    if (!folder || folder.key !== source.folder) {
      recordHistorical(source, "access");
      throw new Error("access");
    }
    const disk = await docs.read(folder, source.path).catch(() => null);
    if (isStale()) return;
    const existingTab = s.tabs.find((item) => item.path === source.path);
    const diskMatches = disk ? await matchesTaskSource(source, disk) : false;
    if (isStale()) return;
    if (!disk) {
      recordHistorical(source, "missing", {
        currentVersion: existingTab?.version ?? null,
        canOpenCurrentDoc: false,
      });
      throw new Error("sourceUnavailable");
    }
    if (folder !== s.root) {
      recordHistorical(source, "access");
      throw new Error("access");
    }
    const tabDirty = Boolean(existingTab?.dirty);
    const tabVersionMismatch = Boolean(existingTab && existingTab.version !== source.version);
    if (!diskMatches || tabDirty || tabVersionMismatch) {
      recordHistorical(source, tabDirty ? "dirty" : "version_changed", {
        currentVersion: disk.version || existingTab?.version || null,
        canOpenCurrentDoc: !tabDirty && isText(source.path),
      });
      throw new Error("sourceUnavailable");
    }
    try {
      await s.open(source.path, source.line, false, undefined, source);
    } catch (err) {
      if (isStale()) return;
      const liveTab = s.tabs.find((item) => item.path === source.path);
      recordHistorical(source, liveTab?.dirty ? "dirty" : "version_changed", {
        currentVersion: disk.version || liveTab?.version || null,
        canOpenCurrentDoc: !liveTab?.dirty && isText(source.path),
      });
      throw err;
    }
    if (isStale() || s.root?.key !== source.folder) return;
    setTracedSource({
      status: "valid",
      source,
      returnTo: resolveTraceReturnTarget(source, requestReturnTask),
    });
  });
  useEffect(() => {
    if (!bridge?.locate || !visible || s.busy) return;
    let cancelled = false;
    void s
      .init()
      .then(() => {
        if (!cancelled) return locateSource();
      })
      .catch(s.fail);
    return () => {
      cancelled = true;
    };
  }, [bridge?.locate, visible, s, s.busy]);
  const closeTab = (current: Tab) => {
    if (current.dirty && current.error) show({ kind: "discard", tab: current, path: current.path });
    else run(s.close(current));
  };
  const choose = (
    path: string,
    {
      multi,
      line,
      column,
      focusAfter,
      temporary,
    }: {
      multi?: boolean;
      line?: number;
      column?: number;
      focusAfter?: boolean;
      temporary?: boolean;
    } = {},
  ) => {
    if (multi) {
      if (!isText(path)) return;
      select((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev.filter(isText), path]));
      return;
    }
    setReveal(undefined);
    select([path]);
    run(
      s.open(path, line, temporary, column).then((opened) => {
        if (opened && focusAfter) returnToDocument();
      }),
    );
    if (window.matchMedia?.("(max-width: 760px)").matches) setSidebar(false);
  };
  const focus = (name: boolean) => {
    if (!root) return;
    setOutline(false);
    byName(name);
    // A paste can arrive before the next frame. Transfer focus within the shortcut event.
    if (!input.current || managing)
      flushSync(() => {
        manage(false);
        setSidebar(true);
      });
    input.current?.focus();
    input.current?.select();
  };
  useContentSearchShortcut(visible && !!root, () => {
    if (!document.querySelector("dialog[open],[aria-modal=true]")) setQuickOpen("content");
  });
  const hotkeys = useEffectEvent((e?: KeyboardEvent, native?: string) => {
    if (
      !visible ||
      document.querySelector("dialog[open],[aria-modal=true],.code-tab-group-editor,.code-tab-overview-popover") ||
      document.activeElement?.closest(".global-note-panel") ||
      e?.defaultPrevented ||
      (e && isKeyboardComposing(e))
    )
      return;
    if (document.activeElement?.closest(".code-review-tree-inline-edit")) return;
    if (root && e && (usesAppleKeyboard() ? e.metaKey : e.ctrlKey) && !e.altKey) {
      const key = e.key.toLowerCase();
      if ((!e.shiftKey && key === "p") || (e.shiftKey && key === "f")) {
        e.preventDefault();
        if (e.repeat) return;
        if (key === "p") flushSync(() => setQuickOpen("files"));
        else if (panel.current && input.current && input.current.getClientRects().length === 0)
          flushSync(() => setQuickOpen("content"));
        else focus(false);
        return;
      }
    }
    if (s.busy || managing) return;
    if (native === "new") return startEntry();
    if (native === "close" && tab) return closeTab(tab);
    if (!e) return;
    if (review && !menu && e.key === "Escape" && !document.querySelector('[role="menu"]') &&
        !document.activeElement?.closest(".docs-search, .docs-inline-agent, .cm-panels, select")) {
      e.preventDefault();
      closeReview();
      return;
    }
    if (tab && (e.key === "ContextMenu" || e.key === "F10" && e.shiftKey) &&
        document.activeElement?.closest(".docs-preview, .cm-content")) {
      const selection = selectionSnapshot();
      if (selection?.text.trim()) {
        e.preventDefault();
        popup({ origin: document.activeElement as HTMLElement, selection });
        return;
      }
    }
    if (clipboard && !menu && e.key === "Escape") {
      setClipboard(undefined);
      return;
    }
    const digit = tabIndexShortcutDigit(e);
    const cycle = controlTabDirection(e, s.tabs.length);
    const step = tabCycleBracketDirection(e) ?? cycle;
    if ((digit || step) && s.tabs.length) {
      if (e.repeat && !cycle) return;
      const order = visualTabOrder(s.tabState);
      e.preventDefault();
      const index = digit
        ? (digit === 9 ? order.length : digit) - 1
        : (order.indexOf(tab?.path ?? "") + step + order.length) % order.length;
      if (order[index]) {
        choose(order[index]);
        requestAnimationFrame(() =>
          main.current?.querySelector<HTMLElement>(".code-review-tabs [aria-current]")?.focus({ preventScroll: true }),
        );
      }
      return;
    }
    if (!(usesAppleKeyboard() ? e.metaKey : e.ctrlKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (e.shiftKey) return;
    if (key === "s" && tab) run(s.save(tab));
    else if (key === "w" && tab) {
      if (!e.repeat) closeTab(tab);
    } else if (key === "n" || key === "t") startEntry();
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
    const line = heading && /^L([1-9]\d*)(?:-L\d+)?$/.exec(heading);
    if (line) {
      await s.open(path, Number(line[1]));
      select([path]);
      return;
    }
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
  async function prepare(intent: Intent, paths: string[], selectedText?: Menu["selection"]) {
    const selection = paths.length === 1 && tab?.path === paths[0] ? selectedText : undefined;
    if (selection && !selection.text.trim()) throw new Error("invalid");
    if (intent === "update" && (!tab || !(await s.flush()))) throw new Error("pending");
    if (s.root !== root) return;
    const target = intent === "update" ? (await capture(s, [tab!.path]))[0] : undefined;
    const available = paths.filter((p) => p !== target?.path);
    if (available.length + Number(!!target) > 8) {
      if (root === s.root) organize({ intent, sources: [], candidates: available, target });
      return;
    }
    const sources = await capture(
      s,
      available,
      selection?.text,
    );
    if (selection) {
      const file = target ?? sources[0];
      if (selection.range && file && tab?.text.slice(selection.range.from, selection.range.to) !== selection.text)
        throw new Error("changed");
      if (target && !selection.range) throw new Error("invalid");
      Object.assign(file, selection, { selection: true });
    }
    if (root === s.root) organize({ intent, sources, target });
  }
  function pathActions(path: string): SchemaObjectMenuAction[] {
    const base = root!.path;
    const separator = base.includes("\\") ? "\\" : "/";
    const full = path ? base.replace(/[\\/]$/, "") + separator + path.replaceAll("/", separator) : base;
    const copy = (value: string) => run(navigator.clipboard.writeText(value));
    return filePathActions(t, path, copy, () => copy(full));
  }
  function openSourceAction(path: string): SchemaObjectMenuAction {
    return {
      label: t("codeReview.menu.openSource"),
      run: () => {
        select([path]);
        run(
          s.open(path).then((opened) => {
            if (!opened) return;
            s.keep(opened);
            if (opened.preview) s.togglePreview(opened);
            returnToDocument();
          }),
        );
      },
    };
  }
  function pasteAttachment(view: EditorView, snapshot: ClipboardSnapshot) {
    if (!markdown || !tab || !visible || tab.preview || view !== editorHost.view || tab !== s.active ||
      snapshot.text || (!snapshot.image && !snapshot.imageUnavailable)) return false;
    const paste = view.plugin(imagePaste);
    if (paste && snapshot.image) run(paste.insert(s, tab, snapshot.image, t("docs.screenshot")));
    else s.fail("imageInvalid");
    return true;
  }
  function selectionSnapshot() {
    const view = editorHost.view;
    const range = view?.state.selection.main;
    if (view && range && !range.empty)
      return {
        text: view.state.sliceDoc(range.from, range.to),
        line: view.state.doc.lineAt(range.from).number,
        endLine: view.state.doc.lineAt(range.to - 1).number,
        range: { from: range.from, to: range.to },
      };
    const selected = window.getSelection();
    if (selected && !selected.isCollapsed) {
      const preview = main.current?.querySelector(".docs-preview");
      if (!preview?.contains(selected.focusNode) || !preview.contains(selected.anchorNode)) return { text: "" };
      if (opened && selected.getRangeAt(0).intersectsNode(opened.host)) return { text: "" };
      return { text: selected.toString() };
    }
  }
  function previewAnchor() {
    const selection = window.getSelection();
    if (selection?.rangeCount && !selection.isCollapsed && main.current?.querySelector(".docs-preview")?.contains(selection.anchorNode))
      return selection.getRangeAt(0).cloneRange();
  }
  function collapseAssistant() {
    setAssistant(current => current && { ...current, collapsed: true });
    returnToDocument();
  }
  async function reviewSelection(kind: "task" | "compare", selection: DocumentSelection) {
    if (!root || !tab || tab !== s.active || !selection.text.trim() || taskPending) return;
    const located = locateSelection(tab.text, selection);
    if (!located && selection.range) throw new Error("changed");
    const file = await snapshotDoc(s, bridge?.repo ?? "", tab.path, selection.text, located?.line, located?.range);
    if (s.active !== tab || s.root !== root || file.revision !== tab.revision) return;
    s.keep(tab);
    if (opened) setAssistant({ ...opened, collapsed: true });
    setReview({ kind, source: file });
  }
  function selectionActions(selection?: DocumentSelection): SchemaObjectMenuAction[] {
    if (!selection?.text.trim()) return [];
    return [
      { label: t("docs.compareSelection"), leading: <ActionIcon name="search" />, separatorBefore: true,
        run: () => run(reviewSelection("compare", selection)) },
      { label: t("docs.taskSelection"), leading: <ActionIcon name="check" />,
        run: () => run(reviewSelection("task", selection)) },
    ];
  }
  async function askHere(selection?: Menu["selection"], anchor?: Range, path = tab?.path, fresh = false) {
    if (!path || !root || !isText(path)) return;
    const target = path === tab?.path ? tab : await s.open(path);
    if (!target || target !== s.active || root !== s.root) return;
    if (!fresh && path === tab?.path && currentAssistant && currentAssistant.source.revision === target.revision &&
        currentAssistant.source.version === target.version &&
        (!selection || (selection.text === currentAssistant.source.text && (anchor
          ? anchor.startContainer === currentAssistant.anchor?.startContainer && anchor.startOffset === currentAssistant.anchor.startOffset
          : selection.range?.from === currentAssistant.source.range?.from)))) {
      if (currentAssistant.collapsed) setAssistant({ ...currentAssistant, collapsed: false });
      else currentAssistant.host.querySelector<HTMLTextAreaElement>(".docs-inline-input textarea")?.focus();
      return;
    }
    if (selection?.text) {
      const located = locateSelection(target.text, selection);
      if (!located && selection.range) throw new Error("changed");
      if (located) selection = located;
    }
    const file = await snapshotDoc(s, bridge?.repo ?? "", path, selection?.text, selection?.line, selection?.range);
    if (s.active !== target || s.root !== root) return;
    if (file.selection && !file.range) {
      setReview({ kind: "ask", source: file });
      return;
    }
    const host = document.createElement("div");
    host.className = "docs-inline-host";
    setAssistant({ host, anchor, source: file, collapsed: false });
  }
  async function moveEntries(sources: readonly string[], targetDir: string) {
    if (!root) return;
    const movableSources = topLevelPaths(sources).filter((src) => canMoveInto(src, targetDir));
    if (movableSources.length === 0) return false;
    const moves = movableSources.map(path => ({ path, target: targetDir ? targetDir + "/" + leaf(path) : leaf(path) }));
    if (!await moveReview.approve(moves)) return false;
    reportBatch(undefined);
    await s.manageBatch(moves);
    select([]);
    if (targetDir) {
      setExpanded((prev) => (prev.includes(targetDir) || prev.length >= 256 ? prev : [...prev, targetDir]));
    }
    return true;
  }
  async function pasteInto(targetDir: string, fromFinder = false) {
    if (!root) return;
    if (!fromFinder && clipboard && clipboard.paths.length > 0) {
      const top = topLevelPaths(clipboard.paths);
      if (clipboard.mode === "cut") {
        if (await moveEntries(top, targetDir)) setClipboard(undefined);
      } else {
        reportBatch(undefined);
        await s.copyEntries(top, targetDir, false);
        if (targetDir) {
          setExpanded((prev) => (prev.includes(targetDir) || prev.length >= 256 ? prev : [...prev, targetDir]));
        }
      }
      return;
    }
    await importFinder(targetDir);
  }
  async function importFinder(targetDir: string, token?: string | null) {
    if (!root || s.root !== root || s.busy || !finderEnabled) return;
    setPasteResult(undefined);
    const dropped = token !== undefined;
    try {
      if (token === null) throw new Error("codeReviewClipboardLimit");
      const result = token !== undefined
        ? await docs.dropFinder(root, targetDir, token)
        : await finderPaste.paste([folderName(root.path), targetDir].filter(Boolean).join("/"),
          docs.previewFinderPaste, count => docs.pasteFinder(root, targetDir, count));
      if (!result || s.root !== root) return;
      if (!result.added) throw new Error(dropped ? "dropFailed" : "pasteFailed");
      s.reload();
      if (targetDir) {
        const parts = targetDir.split("/");
        const parents = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
        setExpanded(prev => [...new Set([...parents, ...prev])].slice(0, 256));
      }
      setPasteResult({ root, dropped, result });
    } catch (error) {
      if (s.root === root) setPasteResult({ root, error: dropped && token !== null ? "dropFailed" : error });
    }
  }
  async function duplicateEntries(paths: readonly string[]) {
    if (!root) return;
    const top = topLevelPaths(paths);
    if (top.length === 0) return;
    reportBatch(undefined);
    await s.copyEntries(top, "", true);
    select([]);
  }
  function activeTargetFolder() {
    const focused = focusedEntryRef.current.entry;
    if (focused) return focused.folder ? focused.path : parent(focused.path);
    if (tab?.path) return parent(tab.path);
    return "";
  }
  function handleTreeShortcut(action: TreeShortcutAction) {
    if (!root || s.busy) return;
    switch (action.kind) {
      case "rename":
        startEntry(parent(action.entry.path), action.entry.folder, action.row, action.entry.path);
        break;
      case "trash": {
        const top = topLevelPaths(action.paths);
        if (top.length > 0) show({ kind: "trash", path: top[0], paths: top });
        break;
      }
      case "cut": {
        const top = topLevelPaths(action.paths);
        if (top.length > 0) setClipboard({ mode: "cut", paths: top });
        break;
      }
      case "copy": {
        const top = topLevelPaths(action.paths);
        if (top.length > 0) setClipboard({ mode: "copy", paths: top });
        break;
      }
      case "paste":
        run(pasteInto(action.targetDir));
        break;
      case "selectAll":
        select(action.paths);
        break;
      case "clearSelection":
        select([]);
        break;
    }
  }
  function actions(m: Menu): SchemaObjectMenuAction[] {
    const entry = m.entry;
    const path = entry?.path ?? tab?.path ?? "";
    const folder = entry?.folder ? path : parent(path);
    const paths = !m.selection && selected.includes(path) && selected.length > 1 ? selected : path ? [path] : [];
    const textPaths = paths.filter(isText);
    const items: SchemaObjectMenuAction[] = [];
    const assistant: SchemaObjectMenuAction[] = selectionActions(m.selection);
    if (m.selection?.text.trim()) assistant.push({
      label: t("docs.inline.askSelection"), leading: <ActionIcon name="agent" />,
      run: () => run(askHere(m.selection)),
    });
    const apple = usesAppleKeyboard();
    const shortcutHint = (keys: string) => (
      <kbd className="schema-menu-shortcut" aria-hidden="true">
        {keys}
      </kbd>
    );
    if (!entry?.folder && isText(path)) {
      if (entry || path === tab?.path) {
        assistant.push(
          {
            label: t(entry ? "docs.ask" : "docs.lookup"),
            leading: <ActionIcon name="comment" />,
            run: () =>
              run(
                entry && textPaths.length === 1
                  ? askHere(undefined, undefined, path, true)
                  : prepare("ask", textPaths.length ? textPaths : [path], m.selection),
              ),
          },
          {
            label: t("docs.compose"),
            leading: <ActionIcon name="documents" />,
            run: () => run(prepare("compose", textPaths.length ? textPaths : [path], m.selection)),
          },
        );
        if (tab && isText(tab.path) && (m.selection?.range || textPaths.some((p) => p !== tab.path)))
          assistant.push({
            label: t(m.selection?.range ? "docs.rewrite" : "docs.update"),
            leading: <ActionIcon name="edit" />,
            run: () => run(prepare("update", textPaths.length ? textPaths : [path], m.selection)),
          });
      }
      if (!entry && path === tab?.path) {
        items.push(
          {
            label: t("docs.saveAs"),
            leading: <ActionIcon name="save" />,
            run: () => show({ kind: "saveAs", path, text: tab.text }),
          },
          {
            label: t("docs.contentWidth"),
            leading: <ActionIcon name="sliders" />,
            run: () => show({ kind: "width", path, tab }),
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
    if (entry && root) {
      const row = (m.row ?? 0) + (entry.folder && path ? 1 : 0);
      items.push(...createFileActions(t, (kind) => startEntry(folder, kind === "folder", row)));
      if (!entry.folder && isText(path)) items.push(openSourceAction(path));
      if (!entry.folder && path && isTauri()) {
        items.push({ label: t("docs.openInDefaultApp"), run: () => run(docs.openExternal(root, path)) });
      }
      if (allowFinderReveal || allowFinder || (isTauri() && !apple)) {
        items.push({
          label: t(allowFinderReveal || allowFinder ? "codeReview.files.revealFinder" : "docs.revealSystem"),
          separatorBefore: true,
          run: () => run(docs.reveal(root, path)),
        });
      }
      if (onOpenInTerminal) {
        items.push({
          label: t("codeReview.files.openInTerminal"),
          run: () => run(docs.terminalDirectory(root, folder).then((cwd) => {
            if (s.root === root && cwd) onOpenInTerminal({ cwd });
          })),
        });
      }
      if (allowFinder && paths.length <= 1) {
        items.push({
          label: t(path ? "docs.copyFinder" : "codeReview.files.copyItem"),
          run: () => run(docs.copyFinder(root, path).then(() => {
            if (s.root === root) setClipboard(undefined);
          })),
        });
      }
    }
    const trashTargets = topLevelPaths(paths);
    const trash: SchemaObjectMenuAction = {
      label: trashTargets.length > 1 ? t("docs.trashMany", { count: trashTargets.length }) : t("docs.trash"),
      leading: <ActionIcon name="trash" />,
      trailing: entry ? shortcutHint(apple ? "⌘⌫" : "Del") : undefined,
      separatorBefore: true,
      danger: true,
      run: () => show({ kind: "trash", path: trashTargets[0] ?? path, paths: trashTargets }),
    };
    if (entry) {
      const clipboardSource = clipboard?.paths[0];
      const editItems = fileEditActions(t, path, entry.folder, {
        source: clipboardSource,
        pasteMode: clipboard?.mode ?? "cut",
        cut: () => setClipboard({ mode: "cut", paths: topLevelPaths(paths) }),
        copy: () => setClipboard({ mode: "copy", paths: topLevelPaths(paths) }),
        duplicate: () => run(duplicateEntries(paths)),
        paste: clipboard ? () => run(pasteInto(folder)) : undefined,
        rename: () => startEntry(parent(path), entry.folder, m.row, path),
        remove: trash,
        trailing: {
          cut: shortcutHint(modifier + "X"),
          copy: shortcutHint(modifier + "C"),
          paste: shortcutHint(modifier + "V"),
          rename: shortcutHint("F2"),
        },
      });
      items.push(...editItems);
      if (finderEnabled) {
        items.push({
          label: t(clipboard ? "docs.pasteFromFinder" : entry.folder ? "codeReview.files.pasteItem" : "codeReview.files.pasteIntoFolder"),
          run: () => run(pasteInto(folder, true)),
        });
      }
      items.push(...pathActions(path));
      if (!path && expanded.length > 0) {
        items.push({
          label: t("docs.collapseAll"),
          separatorBefore: true,
          run: () => setExpanded([]),
        });
      }
    } else if (path) {
      items.push(...pathActions(path));
      items.push({
        label: t("docs.move"),
        leading: <ActionIcon name="edit" />,
        run: () => show({ kind: "move", path }),
      });
    }
    if (assistant.length) {
      assistant[0].separatorBefore = true;
      items.push(...assistant);
    }
    if (path && !entry) items.push(trash);
    return items;
  }
  const revealInTree = (path: string, active = tab?.path) => {
    if (!active) return;
    manage(false);
    resetSearch();
    setSidebar(true);
    setReveal({ path, active });
  };
  const documentActions = (
    <IconButton
      icon="more"
      className="code-review-tool"
      aria-haspopup="menu"
      aria-expanded={!!menu && !menu.entry}
      label={t("docs.actions")}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => popup({ origin: e.currentTarget, selection: selectionSnapshot() })}
    />
  );
  const heading = tab && (
    <div className="code-review-document-heading">
      <CodeDocumentBreadcrumb
        displayPath={tab.path}
        onRevealFolderInTree={revealInTree}
        onRevealFileInTree={revealInTree}
      />
    </div>
  );
  const reviewTitle = review && t(({
    related: "docs.relatedTasks", task: "docs.taskSelection", compare: "docs.compareSelection", ask: "docs.inline.askSelection",
  } as const)[review.kind]);
  const projects = s.projects.list(s.folders);
  const byPath = new Map(s.tabs.map((item) => [item.path, item]));
  const tabMenu = useCodeContextMenu();
  function rootMenu(event: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>) {
    // main.tsx suppresses the WebView's native context menu in capture phase.
    // A handled tree row stops propagation, so only defer to other key handlers.
    if (!root || s.busy || (event.type === "keydown" && event.defaultPrevented)) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, .code-review-header-actions, [role=menu], [role=treeitem]")) return;
    const trigger = target.closest<HTMLElement>("[data-code-project-switcher], [role=tree]") ?? event.currentTarget;
    tabMenu.show(event, folderName(root.path),
      actions({ origin: trigger, entry: { path: "", folder: true } }), trigger);
  }
  const fileTabs = useFileTabs(
    s.tabState,
    (update) => {
      if (s.root === root) s.updateTabs(update);
    },
    (keys, options) => {
      if (s.root !== root) return;
      const targets = keys.flatMap((key) => {
        const item = byPath.get(key);
        return item && (options?.includePinned || !s.tabState.pinned.includes(key)) ? [item] : [];
      });
      if (targets.length === 1 && options?.includePinned && keys.length === 1) closeTab(targets[0]);
      else run(s.closeTabs(targets).then(returnToDocument));
    },
    tabMenu,
  );
  const empty = (
    <section className="docs-empty">
      <ActionIcon name={root ? "folderOpen" : "documents"} />
      <h2 title={root?.path}>{root ? folderName(root.path) : t("docs.title")}</h2>
      <p>{t(root ? "docs.start" : reply?.update ? "docs.updateFolder" : reply ? "docs.replyFolder" : "docs.intro")}</p>
      <div className="ds-surface">
        <Button variant="primary" onClick={() => (root ? startEntry() : run(toggleFolder()))}>
          <ActionIcon name={root ? "documentAdd" : "folderOpen"} />
          {t(root ? "docs.new" : "docs.open")}
        </Button>
        {reply && !root ? (
          <Button onClick={consumeReply}>{t("docs.cancel")}</Button>
        ) : (
          <Button onClick={() => (root ? setQuickOpen("files") : startEntry())}>
            <ActionIcon name={root ? "search" : "documentAdd"} />
            {t(root ? "docs.quick" : "docs.new")}
            {root && <kbd>{modifier}P</kbd>}
          </Button>
        )}
      </div>
      {root && !reply && s.recent && (
        <button type="button" className="docs-link" title={s.recent.path}
          onClick={() => { if (s.recent) choose(s.recent.path, { focusAfter: true }); }}>
          {t("docs.resumeReading", { path: s.recent.path })}
        </button>
      )}
      {root && !reply && <details className="docs-sample">
        <summary>{t("docs.sample")}</summary>
        <p>{t("docs.sampleHint")}</p>
        <blockquote>{t("docs.sampleRequirement")}</blockquote>
        <blockquote>{t("docs.sampleGuide")}</blockquote>
        <p>{t("docs.sampleNext")}</p>
      </details>}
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
            data-docs-root={root.key}
            onKeyDown={(e) => {
              if (managing || e.defaultPrevented || isKeyboardComposing(e.nativeEvent)) return;
              if (e.key !== "Escape") return navigateMatches(e);
              if (searching || outlining || quick || e.target === input.current) {
                e.preventDefault();
                resetSearch();
                returnToDocument();
              } else if (selected.length > 1) {
                e.preventDefault();
                select([]);
              }
            }}
          >
            {managing && (
              <div className="code-review ds-surface docs-projects">
                <CodeProjectsPanel
                  projects={projects}
                  groups={s.projects.groups}
                  currentId={root.key}
                  failedId={undefined}
                  busy={s.busy}
                  loading={false}
                  loadFailed={false}
                  onRetry={() => run(s.init())}
                  onAction={(action) => run(projectAction(action))}
                  onActionAsync={projectAction}
                  filter={filter}
                  onFilterChange={setFilter}
                  scrollTopRef={projectScroll}
                  onBack={() => manage(false)}
                  backLabel={folderName(root.path)}
                  animateIn
                />
              </div>
            )}
            <div className="docs-files" hidden={managing}>
              <div className="code-review ds-surface docs-project-header">
                <header className="code-review-header" onContextMenu={rootMenu}
                  onKeyDown={event => { if (isCodeContextMenuKey(event)) rootMenu(event); }}>
                  <CodeProjectSwitcher
                    projects={projects}
                    groups={s.projects.groups}
                    name={folderName(root.path)}
                    busy={s.busy}
                    currentId={root.key}
                    showBack
                    onManage={() => manage(true)}
                    onAction={(action) => run(projectAction(action))}
                    projectActions={
                      bridge?.repo &&
                      (links.data?.projects.some(([folder, repo]) => folder === root.key && repo === bridge.repo) ||
                        links.data?.sources.some((item) => item.folder === root.key && item.repo === bridge.repo))
                        ? [
                            {
                              label: t("docs.unlink", { project: bridge.project ?? "" }),
                              separatorBefore: true,
                              run: () => run(links.update({ kind: "unlink", folder: root.key, repo: bridge.repo! })),
                            },
                          ]
                        : undefined
                    }
                    closeAction={{
                      label: t("docs.closeFolder"),
                      leading: <ActionIcon name="close" />,
                      separatorBefore: true,
                      run: () => run(s.closeRoot()),
                    }}
                  />
                  <div className="code-review-header-actions" role="group" aria-label={t("docs.files")}>
                    <FileToolbarActions
                      disabled={s.busy}
                      onRefresh={() => run(s.poll(true))}
                      shortcut={modifier + "N"}
                      onCreate={(kind) => {
                        const dir = activeTargetFolder();
                        const focused = focusedEntryRef.current;
                        const row =
                          focused.entry &&
                          (focused.entry.folder ? focused.entry.path === dir : parent(focused.entry.path) === dir)
                            ? focused.row + (focused.entry.folder ? 1 : 0)
                            : 0;
                        startEntry(dir, kind === "folder", row);
                      }}
                      onCollapseAll={() => setExpanded([])}
                      collapseDisabled={expanded.length === 0}
                    >
                      <DocsTreeViewOptions
                        prefs={treePrefs}
                        confirmPaste={allowFinder ? finderPaste.preference : undefined}
                        onChange={updateTreePrefs}
                        canRevealActive={Boolean(tab?.path)}
                        onRevealActive={() => {
                          if (tab?.path) revealInTree(tab.path, tab.path);
                        }}
                      />
                    </FileToolbarActions>
                  </div>
                </header>
              </div>
              <FileSearchField
                className="docs-search"
                ref={input}
                type="search"
                placeholder={t(quick ? "docs.findFile" : "docs.searchText")}
                title={t(quick ? "docs.findFile" : "docs.searchText") + " · " + findKeys}
                spellCheck={false}
                autoComplete="off"
                aria-label={t(quick ? "docs.quick" : "docs.search")}
                value={search}
                onChange={(e) => { setOutline(false); query(e.target.value); }}
                onCompositionStart={() => compose(true)}
                onCompositionEnd={() => compose(false)}
              >
                {search && (
                  <IconButton
                    label={t("docs.closeSearch")}
                    icon="close"
                    description="Esc"
                    onClick={() => {
                      resetSearch();
                      input.current?.focus();
                    }}
                  />
                )}
                <select className="ds-select docs-search-mode" aria-label={t("docs.scopeSearch")}
                  value={quick ? "files" : "content"} onChange={event => focus(event.target.value === "files")}>
                  <option value="content">{t("docs.body")}</option>
                  <option value="files">{t("docs.filename")}</option>
                </select>
              </FileSearchField>
              {/* Changing the tree's top edge between clicks can open a neighboring file. */}
              {!searching && (
                <Segmented className="docs-scope" label={t("docs.title")} value={outlining ? "outline" : "files"}
                  options={[
                    { value: "files", label: t("docs.files") },
                    { value: "outline", label: t("docs.outline"), disabled: !markdown || !!inline },
                  ]}
                  onChange={value => setOutline(value === "outline")} />
              )}
              {outlining && tab && (
                <Outline text={tab.text} jump={(line, index) => {
                  const article = main.current?.querySelector(".docs-preview .code-review-markdown-content");
                  const node = article?.querySelectorAll("h1,h2,h3,h4,h5,h6")[index];
                  if (node && tab.preview) {
                    node.scrollIntoView({ block: "start" });
                    returnToDocument();
                  } else choose(tab.path, { line, focusAfter: true });
                }} />
              )}
              <div
                className="docs-tree-container code-review-file-list"
                hidden={searching || outlining}
                onContextMenu={rootMenu}
                onKeyDown={event => { if (isCodeContextMenuKey(event)) rootMenu(event); }}
                title={t("docs.select")}
              >
                <Tree
                  key={root.id}
                  treeDrop={finderEnabled ? treeDrop : undefined}
                  onFinderDrop={finderEnabled ? (path, token) => void importFinder(path, token) : undefined}
                  root={root}
                  revision={s.refresh}
                  hidden={managing || searching || outlining || !visible}
                  edit={inline}
                  reveal={reveal}
                  revealParent={(path) => setReveal({ path, active: tab?.path })}
                  expanded={expanded}
                  onExpandedChange={setExpanded}
                  listOptions={treeListOptions}
                  autoReveal={treePrefs.autoReveal}
                  dirtyPaths={s.dirtyPaths}
                  cutPaths={cutPaths}
                  onSelectChange={select}
                  onFocusEntry={onFocusEntry}
                  movable={!s.busy}
                  onMove={(sources, targetDir) => run(moveEntries(sources, targetDir))}
                  onShortcutAction={handleTreeShortcut}
                  keep={(path) => {
                    const item = s.tabs.find((t) => t.path === path);
                    if (item) s.keep(item);
                    else choose(path);
                  }}
                  active={tab?.path}
                  selected={selected}
                  choose={(path, multi) => choose(path, { multi, temporary: true })}
                  menu={(e, entry, row) => {
                    const origin = e.currentTarget;
                    const trigger = origin.querySelector<HTMLElement>('[data-cursor="true"]') ?? origin;
                    tabMenu.show(
                      e,
                      entry.path,
                      actions({ origin, entry, row }),
                      trigger,
                      origin.closest<HTMLElement>(".docs-tree") ?? origin,
                    );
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
                      choose(path, { line, focusAfter: true });
                      if (quick) resetSearch();
                    }}
                  />
                </div>
              )}
              {clipboard && clipboard.paths.length > 0 && (
                <div className="docs-row docs-selection ds-surface">
                  <span role="status" title={clipboard.paths.join(", ")}>
                    {clipboard.mode === "cut"
                      ? clipboard.paths.length === 1
                        ? t("codeReview.files.cutNotice", { name: leaf(clipboard.paths[0]) })
                        : t("docs.cutNoticeMany", { count: clipboard.paths.length })
                      : clipboard.paths.length === 1
                        ? t("docs.copyNotice", { name: leaf(clipboard.paths[0]) })
                        : t("docs.copyNoticeMany", { count: clipboard.paths.length })}
                  </span>
                  <IconButton icon="close" label={t("docs.cancel")} onClick={() => setClipboard(undefined)} />
                </div>
              )}
              {selected.length > 1 && (() => {
                const textSelected = selected.filter(isText);
                const trashSelected = topLevelPaths(selected);
                return (
                  <div className="docs-row docs-selection ds-surface">
                    {textSelected.length > 0 ? (
                      <Button onClick={() => run(prepare("compose", textSelected))}>
                        <ActionIcon name="agent" />
                        {t("docs.compose")} · {textSelected.length}
                      </Button>
                    ) : (
                      <span role="status">{t("docs.clipboardCount", { count: selected.length })}</span>
                    )}
                    <IconButton
                      icon="trash"
                      label={t("docs.trashMany", { count: trashSelected.length })}
                      onClick={() => show({ kind: "trash", path: trashSelected[0], paths: trashSelected })}
                    />
                    <IconButton icon="close" label={t("docs.clearSelection")} onClick={() => select([])} />
                  </div>
                );
              })()}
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
            </div>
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
      <main
        ref={main}
        className="docs-main code-review ds-surface"
        onPasteCapture={(event) => {
          const view = editorHost.view;
          if (!markdown || !view || !event.clipboardData || event.defaultPrevented || view.composing || view.state.readOnly ||
            !(event.target instanceof Element) || event.target.closest(".cm-content") !== view.contentDOM ||
            event.target.closest("input, textarea, .docs-inline-host")) return;
          if (pasteAttachment(view, pasteSnapshot(event.clipboardData, true))) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onContextMenu={(event) => {
          if (!tab || !isText(tab.path) || (event.target as Element).closest(".docs-inline-host") || !(event.target as Element).closest(".docs-preview,.cm-scroller,.cm-content"))
            return;
          const selection = selectionSnapshot();
          const hasSelection = Boolean(selection?.text);
          const anchor = hasSelection ? previewAnchor() : undefined;
          const view = editorHost.view;
          const replace = (text: string) => {
            if (view && view === editorHost.view && tab === s.active && (!hasSelection || selectionSnapshot()?.text === selection?.text)) {
              view.dispatch(view.state.replaceSelection(text));
              view.focus();
            }
          };
          const previewArticle = main.current?.querySelector(".docs-preview .code-review-markdown-article");
          const selectAllAction: SchemaObjectMenuAction = {
            label: t("codeReview.menu.selectAll"),
            disabled: !tab.text.length,
            run: () => {
              if (view) selectAllInCodeMirror(view);
              else if (previewArticle) selectAllInElement(previewArticle);
            },
          };
          tabMenu.show(event, leaf(tab.path), [
            ...(view
              ? [
                  {
                    label: t("codeReview.files.cutItem"),
                    disabled: !hasSelection || s.busy,
                    run: () => {
                      if (selection?.text) run(navigator.clipboard.writeText(selection.text).then(() => replace("")));
                    },
                  },
                ]
              : []),
            {
              label: t("codeReview.copy"),
              disabled: !hasSelection,
              run: () => {
                if (selection?.text) run(navigator.clipboard.writeText(selection.text));
              },
            },
            ...(view
              ? [
                  {
                    label: t("codeReview.files.pasteItem"),
                    disabled: s.busy,
                    run: () => {
                      const start = view.state;
                      view.focus();
                      run(readClipboardSnapshot(!!markdown).then((snapshot) => {
                        if (view !== editorHost.view || tab !== s.active || s.busy || start.doc !== view.state.doc ||
                          !start.selection.eq(view.state.selection)) return;
                        if (pasteAttachment(view, snapshot)) return;
                        if (snapshot.text) replace(snapshot.text);
                      }));
                    },
                  },
                ]
              : []),
            selectAllAction,
            ...selectionActions(selection),
            {
              label: t("docs.ask"),
              separatorBefore: true,
              run: () => run(askHere(hasSelection ? selection : undefined, anchor)),
            },
            ...(selection?.range
              ? [{ label: t("docs.rewrite"), run: () => run(prepare("update", [tab.path], selection)) }]
              : []),
          ], view?.contentDOM ?? main.current?.querySelector<HTMLElement>(".docs-preview") ?? event.currentTarget);
        }}
        style={tab?.contentWidth ? ({ "--file-content-width": tab.contentWidth + "px" } as CSSProperties) : undefined}
      >
        {partialBatch && partialBatch.root === root && (
          <div className="docs-alert docs-batch-feedback" role="alert">
            <div className="docs-row">
              <strong>{t("docs.batchSummary", { done: partialBatch.completed.length, pending: partialBatch.pending.length })}</strong>
              <IconButton icon="close" label={t("docs.close")} onClick={() => reportBatch(undefined)} />
            </div>
            <p>{partialBatch.failed} · {errorText(t, partialBatch)}</p>
            <details>
              <summary>{t("docs.batchReview")}</summary>
              <p>{t("docs.batchDone")} · {partialBatch.completed.slice(0, 100).join(", ") || "—"}</p>
              <p>{t("docs.batchPending")} · {partialBatch.pending.slice(0, 100).join(", ") || "—"}</p>
              <Button size="small" onClick={() => run(navigator.clipboard.writeText(
                [partialBatch.failed, ...partialBatch.pending].join("\n"),
              ))}>{t("docs.copyRemaining")}</Button>
            </details>
          </div>
        )}
        {pasteResult && pasteResult.root === root && (
          <div className="docs-row docs-alert" role={"error" in pasteResult ? "alert" : "status"}>
            {"error" in pasteResult ? errorText(t, pasteResult.error)
              : t(pasteResult.dropped ? "codeReview.files.droppedItems" : "codeReview.files.pastedItems", pasteResult.result)}
            <IconButton icon="close" label={t("docs.close")} onClick={() => setPasteResult(undefined)} />
          </div>
        )}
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
        {tracedSource &&
          tracedSource.status === "historical_invalid" &&
          tracedSource.source.repo === bridge?.repo && (() => {
            const { source: src, returnTo, reason, currentVersion, canOpenCurrentDoc } = tracedSource;
            const sameProject =
              Boolean(bridge?.repo) &&
              bridge?.repo === src.repo &&
              returnTo.repo === src.repo &&
              returnTo.taskId === src.task;
            const reasonKey =
              reason === "unlinked"
                ? "leadUx.trace.sourceUnlinked"
                : reason === "missing"
                  ? "leadUx.trace.sourceMissing"
                  : reason === "dirty"
                    ? "leadUx.trace.sourceDirty"
                    : reason === "version_changed"
                      ? "leadUx.trace.documentChanged"
                      : "leadUx.trace.missingTarget";
            const conflictTab =
              root?.key === src.folder
                ? s.tabs.find((item) => item.path === src.path && Boolean(item.conflict))
                : undefined;
            const showOpenCurrent =
              Boolean(canOpenCurrentDoc) &&
              root?.key === src.folder &&
              !(tab && tab.path === src.path);
            return (
              <div
                className="docs-trace-bar"
                data-historical="true"
                role="status"
                aria-live="polite"
              >
                <div className="docs-trace-meta">
                  <ActionIcon name="warning" />
                  <strong>
                    {t("leadUx.trace.linkedTask", {
                      title: returnTo.title || src.task,
                      revision: src.revision,
                    })}
                  </strong>
                  <span className="milestone-badge" data-status="historical">
                    {t("leadUx.trace.historicalRef")}
                  </span>
                  <span>
                    {src.line != null
                      ? t("leadUx.trace.sourceLocationLine", { path: src.path, line: src.line })
                      : t("leadUx.trace.sourceLocation", { path: src.path })}
                  </span>
                  <span>
                    {currentVersion
                      ? t("leadUx.trace.versionDelta", {
                          sourceVersion: src.version,
                          currentVersion,
                        })
                      : t("leadUx.trace.versionRecordedOnly", { sourceVersion: src.version })}
                  </span>
                  <span>{t(reasonKey)}</span>
                </div>
                <div className="docs-row">
                  {conflictTab && (
                    <Button
                      size="small"
                      variant="ghost"
                      onClick={() => show({ kind: "compare", tab: conflictTab, path: conflictTab.path })}
                    >
                      {t("docs.compare")}
                    </Button>
                  )}
                  {showOpenCurrent && (
                    <Button
                      size="small"
                      variant="ghost"
                      onClick={() => choose(src.path)}
                    >
                      {t("leadUx.trace.openCurrentDoc")}
                    </Button>
                  )}
                  {sameProject && bridge?.returnToTask && (
                    <Button
                      size="small"
                      variant="ghost"
                      onClick={() => bridge.returnToTask?.(returnTo)}
                    >
                      <ActionIcon name="chevronLeft" />
                      {t("leadUx.trace.returnToTask")}
                    </Button>
                  )}
                </div>
              </div>
            );
          })()}
        {root && tab ? (
          <>
            <header className="code-review-editor-bar docs-tabs">
              <CodeTabBar
                key={root.id}
                tabState={s.tabState}
                active={tab.path}
                displayPathFor={(path) => path}
                statusFor={(path) => {
                  const item = byPath.get(path);
                  return { hasErrors: !!item?.error, hasNote: item?.dirty };
                }}
                statusLabelFor={(path) => {
                  const item = byPath.get(path);
                  return item?.error ? errorText(t, item.error) : item?.dirty ? t("docs.unsaved") : undefined;
                }}
                onSelectTab={(path) => choose(path)}
                {...fileTabs.bar}
                onTabContextMenu={(event, path) => {
                  const item = byPath.get(path);
                  if (!item) return;
                  tabMenu.show(
                    event,
                    path,
                    [
                      ...(isText(path) ? [openSourceAction(path)] : []),
                      {
                        label: t("codeReview.menu.reveal"),
                        run: () => {
                          run(
                            s.open(path).then((opened) => {
                              if (opened) revealInTree(path, path);
                            }),
                          );
                        },
                      },
                      ...pathActions(path),
                      ...fileTabs.actions(path, true),
                    ],
                    event.currentTarget.querySelector("button") ?? event.currentTarget,
                  );
                }}
              />
              <IconButton
                className="code-review-tool"
                icon="add"
                label={t("docs.new")}
                description={modifier + "N"}
                disabled={s.busy}
                onClick={() => startEntry()}
              />
            </header>
            {isText(tab.path) && (
              <FileReaderToolbar
                heading={heading}
                viewSwitcher={
                  <CodeFileViewSwitcher
                    editable
                    canPreview
                    value={tab.preview ? "preview" : "source"}
                    onChange={(value) => {
                      if ((value === "preview") !== tab.preview) s.togglePreview(tab);
                    }}
                  />
                }
                editor={tab.preview ? undefined : editorHost}
                text={tab.text}
                copy={(text) => run(navigator.clipboard.writeText(text))}
              >
                {related.length > 0 && bridge?.repo && (
                  <IconButton icon="relationships" className="code-review-tool docs-inline-trigger"
                    label={t("docs.relatedTasks")} aria-expanded={review?.kind === "related"} disabled={taskPending}
                    onClick={() => review?.kind === "related" ? closeReview() :
                      setReview({ kind: "related", root, path: tab.path, repo: bridge.repo! })}>
                    {t("docs.relatedTasks")}
                  </IconButton>
                )}
                <IconButton
                  icon="agent"
                  className="code-review-tool docs-inline-trigger"
                  aria-expanded={!!opened}
                  label={t("docs.ask")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    const selection = selectionSnapshot();
                    if (opened && !selection) collapseAssistant();
                    else run(askHere(selection, previewAnchor()));
                  }}
                >Agent</IconButton>
                {documentActions}
              </FileReaderToolbar>
            )}
            {tab.error && (
              <div role="alert" className="docs-row docs-alert ds-surface">
                <ActionIcon name="warning" />
                {errorText(t, tab.error)}
                {tab.conflict && !tab.readError ? (
                  <>
                    <Button onClick={() => show({ kind: "compare", tab, path: tab.path })}>{t("docs.compare")}</Button>
                    <Button onClick={() => run(s.resolve(tab, false))}>{t("docs.useDisk")}</Button>
                  </>
                ) : (
                  <Button onClick={() => run(tab.dirty && tab.version && !tab.readError && tab.error !== "displaced" ? s.save(tab) : s.poll(true))}>
                    {t("docs.retry")}
                  </Button>
                )}
                <Button onClick={() => show({ kind: "saveAs", path: tab.path, text: tab.text })}>
                  {t("docs.saveAs")}
                </Button>
              </div>
            )}
            {tracedSource &&
              tracedSource.status === "valid" &&
              root.key === tracedSource.source.folder &&
              bridge?.repo === tracedSource.source.repo &&
              tab.path === tracedSource.source.path &&
              tracedSource.returnTo.repo === tracedSource.source.repo &&
              tracedSource.returnTo.taskId === tracedSource.source.task && (() => {
              const validation = validateTraceReference({
                currentRepoKey: bridge?.repo,
                targetRepoKey: tracedSource.source.repo,
                sourceTaskId: tracedSource.source.task,
                currentTaskId: tracedSource.returnTo.taskId,
                sourceRevision: tracedSource.source.revision,
                currentTaskRevision: tracedSource.returnTo.revision,
                sourceVersion: tracedSource.source.version,
                currentDocVersion: tab.version,
                dirty: tab.dirty,
              });
              const returnTarget = tracedSource.returnTo;
              return (
                <div
                  className="docs-trace-bar"
                  data-historical={validation.isHistorical || !validation.canNavigate || undefined}
                  role="status"
                  aria-live="polite"
                >
                  <div className="docs-trace-meta">
                    <ActionIcon name={validation.canNavigate ? "report" : "warning"} />
                    <strong>
                      {t("leadUx.trace.linkedTask", {
                        title: returnTarget.title || tracedSource.source.task,
                        revision: tracedSource.source.revision,
                      })}
                    </strong>
                    {validation.isHistorical && (
                      <span className="milestone-badge" data-status="historical">
                        {t("leadUx.trace.historicalRef")}
                      </span>
                    )}
                    <span>
                      {tracedSource.source.line != null
                        ? t("leadUx.trace.sourceLocationLine", {
                            path: tracedSource.source.path,
                            line: tracedSource.source.line,
                          })
                        : t("leadUx.trace.sourceLocation", { path: tracedSource.source.path })}
                    </span>
                    {validation.isHistorical && (
                      <span>
                        {t("leadUx.trace.versionDelta", {
                          sourceVersion: tracedSource.source.version,
                          currentVersion: tab.version,
                        })}
                      </span>
                    )}
                    {validation.reasonKey && <span>{t(validation.reasonKey)}</span>}
                  </div>
                  {validation.canNavigate && bridge?.returnToTask && (
                    <Button
                      size="small"
                      variant="ghost"
                      onClick={() => bridge.returnToTask?.(returnTarget)}
                    >
                      <ActionIcon name="chevronLeft" />
                      {t("leadUx.trace.returnToTask")}
                    </Button>
                  )}
                </div>
              );
            })()}
            {markdown && !tab.text && !s.busy && !tab.error && !tab.conflict && (
              <Templates key={"template-" + root.id + tab.path} insert={text => {
                if (s.active !== tab || tab.text) return;
                if (tab.preview) s.togglePreview(tab);
                if (editorHost.view) editorHost.view.dispatch({ changes: { from: 0, insert: text } });
                else s.edit(tab, text);
                returnToDocument();
              }} />
            )}
            {!isText(tab.path) ? (
              <Media
                revision={s.refresh}
                heading={heading}
                actions={documentActions}
                key={root.id + tab.path}
                root={root}
                path={tab.path}
                fail={s.fail}
              />
            ) : tab.preview ? (
              <Preview
                assistant={opened}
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
                assistant={opened}
                key={root.id + tab.path}
                value={tab.text}
                label={tab.path}
                source={source}
                disabled={s.busy}
                onChange={(value) => s.edit(tab, value)}
                onReady={(editor) => {
                  editorHost.attach(editor);
                }}
                onSelectionStats={(stats) => {
                  setSelectionStats((prev) => (
                    prev?.chars === stats?.chars && prev?.lines === stats?.lines ? prev : stats
                  ));
                }}
                jump={tab.jump}
                position={tab}
              />
            )}
            {isText(tab.path) && (
              <footer className="code-review-reading-status docs-status">
                <span className="code-review-status-context">
                  {/\.txt$/i.test(tab.path) ? "TXT" : "Markdown"}
                  {selectionStats && (
                    <span className="docs-status-selection">
                      {" · "}
                      {selectionStats.lines > 1
                        ? t("codeReview.selectionLines", selectionStats)
                        : t("codeReview.selectionChars", { chars: selectionStats.chars })}
                    </span>
                  )}
                </span>
                <span role="status">
                  {!tab.dirty && !tab.saving && !tab.savingImage && !tab.error && <ActionIcon name="check" />}
                  {tab.savingImage ? t("docs.savingImage") : tab.error && (!tab.dirty || tab.readError)
                    ? tab.readError && tab.dirty ? t("docs.paused") : errorText(t, tab.error)
                    : t(tab.saving ? "docs.saving" : tab.dirty ? "docs.unsaved" : "docs.saved")}
                </span>
              </footer>
            )}
          </>
        ) : (
          !s.busy && empty
        )}
        {visible && tab && isText(tab.path) && !blocked && !s.busy && !quickOpen && (
          <SelectionAgent key={JSON.stringify([root?.id, tab.path, tab.preview])}
            main={main} editor={editorHost} read={selectionSnapshot}
            review={(kind, picked) => run(reviewSelection(kind, picked))}
            ask={(selection, anchor) => run(askHere(selection, anchor))} />
        )}
      </main>
      {root && review && (
        <aside className="docs-review ds-surface" ref={panel} tabIndex={-1}
          aria-label={reviewTitle}>
          <header>
            <ActionIcon name={review.kind === "related" ? "relationships" : review.kind === "task" ? "check" : review.kind === "ask" ? "agent" : "search"} />
            <strong>{reviewTitle}</strong>
            <IconButton label={t("docs.close")} icon="close" description="Esc" disabled={taskPending} onClick={closeReview} />
          </header>
          {review.kind === "related" ? (
            <RelatedTasks session={s} sources={related} />
          ) : !review.source.range ? (
            <div className="docs-review-body">
              <div role="status">{t("docs.ambiguous")}</div>
              <div className="docs-quote"><p>{review.source.text}</p></div>
              <Button onClick={() => {
                setReview(undefined);
                choose(review.source.path, { line: 1, focusAfter: true });
              }}>{t("docs.confirmSource")}</Button>
            </div>
          ) : review.kind === "task" ? (
            <SelectionTask key={review.source.id} source={review.source} session={s}
              pending={taskPending} setPending={setTaskPending} />
          ) : (
            <SelectionReview key={review.source.id} source={review.source} session={s}
              open={(path, line) => choose(path, { line, focusAfter: true })}
              ask={sources => organize({ intent: "ask", sources })}
              task={() => setReview({ kind: "task", source: review.source })} />
          )}
        </aside>
      )}
      {root && assistant && assistant.source.rootId === root.id && (
        <InlineAgent key={assistant.source.id} request={assistant} session={s} root={root}
          active={visible && !!opened} collapse={collapseAssistant}
          manual={bridge ? () => setTransfer(assistant.source) : undefined}
          useFull={() => run(askHere(undefined, undefined, tab?.path, true))}
          advanced={initialQuestion => organize({ intent: "ask", sources: [assistant.source], initialQuestion })}
          saveAs={text => show({ kind: "saveAs", path: "", text, sources: [assistant.source] })} />
      )}
      {root && transfer && visible && bridge && <DocTransfer source={transfer} close={() => setTransfer(undefined)} />}
      {root && quickOpen && (
        <DocsQuickOpen
          key={root.id}
          root={root}
          initialMode={quickOpen}
          opened={s.tabs}
          open={(path, line, column) => choose(path, { line, column, focusAfter: true })}
          dismiss={() => setQuickOpen(undefined)}
        />
      )}
      {visible && moveReview.dialog}
      {finderPaste.dialog}
      {visible && tabMenu.surface}
      {visible && menu && (
        <SchemaObjectMenu
          anchor={menu.origin}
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
          onPartial={onPartial}
          close={() => {
            if (task.kind === "trash") reportBatch(undefined);
            show(undefined);
            select([]);
            if (window.matchMedia?.("(max-width: 760px)").matches && s.active) setSidebar(false);
          }}
          review={async () => {
            if (!(await s.flush())) throw new Error("pending");
            const prefix = root.git?.relative.replaceAll("\\", "/");
            const path = tab && [prefix, tab.path].filter(Boolean).join("/");
            onReview(await changeCodeProject(() => docs.review(root)), path);
          }}
        />
      )}
      {root && visible && reply?.update && !s.busy && !agent && !task && (
        <UpdateDocument key={root.id} session={s} root={root} input={reply.update} close={consumeReply}
          saveAs={text => { consumeReply(); show({kind:"saveAs",path:"",text}); }} />
      )}
      {root && agent && (
        <Organize
          key={root.id}
          root={root}
          intent={agent.intent}
          initial={agent.sources}
          candidates={agent.candidates}
          initialQuestion={agent.initialQuestion}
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
              <DialogGrip windowKey="docs-choose" />
            </section>
          </div>
        </ModalSurface>
      )}
    </div>
  );
}
