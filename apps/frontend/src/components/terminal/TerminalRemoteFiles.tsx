import { memo, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import { useIsFetching, useQueryClient, type QueryFilters } from "@tanstack/react-query";
import { useStore } from "zustand";
import { Button } from "../../design-system/Button";
import { readPanelWidth, writePanelWidth } from "../../design-system/workspace-layout";
import { useI18n } from "../../i18n";
import type { CodeReviewDirectory, CodeReviewPlatform } from "../../platform/code-review";
import type { TerminalPlatform, TerminalRemotePath, TerminalRemoteTransferPlatform, TerminalRemoteTransferRequest } from "../../platform/terminal";
import { DirectoryTree } from "../code-view/CodeDirectoryTree";
import { CodeFileContent, CodeFileViewSwitcher, type CodeFileView } from "../code-view/CodeFileContent";
import { CodeDocumentBreadcrumb } from "../code-view/FileReaderToolbar";
import { MarkdownImageLoadingProvider } from "../code-view/CodeMarkdownPreview";
import { CodePanelDivider } from "../code-view/CodePanelDivider";
import { navigateFiles } from "../code-view/code-directory-tree-utils";
import { readCodePreviewPreference } from "../code-view/code-preview-preferences";
import { codeTextPreview } from "../code-view/code-review-file-types";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import { useCodeContextMenu } from "../code-view/use-code-context-menu";
import "../code-view/code-review.css";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { isKeyboardComposing } from "../keyboard-composition";
import { quotePosixShellWord } from "./terminal-drop";
import { createRemoteTransferStore, reportDropLimit, startRemoteTransfer, type RemoteTransferStore } from "./terminal-remote-transfer-store";
import { TerminalRemoteTransferStatus } from "./TerminalRemoteTransferStatus";
import { useTerminalRemoteDrop } from "./use-terminal-remote-drop";

interface Props {
  id: string;
  sessionId: string;
  terminalDirectory?: string;
  focusPathOnOpen: boolean;
  uploadFilesOnOpen?: boolean;
  readPath: NonNullable<TerminalPlatform["readRemotePath"]>;
  onCopy: (text: string, success?: string) => void;
  onCdInTerminal?: (command: string) => void;
  visible?: boolean;
  transferPlatform?: TerminalRemoteTransferPlatform;
  transferStore?: RemoteTransferStore;
}

const FOLLOW_CWD_KEY = "nodalstudio:terminal:remote-files-follow-cwd";
function readFollowCwdPreference(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(FOLLOW_CWD_KEY) === "1";
  } catch {
    return false;
  }
}

const noTransfers = createRemoteTransferStore();
type TreeMenuEvent = MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>;
interface PathRequest {
  path: string | null;
  expectedKind?: TerminalRemotePath["kind"];
  reveal?: { path: string };
  treeFolder?: boolean;
}
type PathResult = { request: PathRequest; failure?: unknown };
type RemoteDirectory = Extract<TerminalRemotePath, { kind: "directory" }>;
type RemoteFile = Extract<TerminalRemotePath, { kind: "file" }>;
type FilePreview = RemoteFile & { path: string; wrap: boolean };

const TREE = { key: "nodalstudio:terminal:remote-files-tree-width", initial: 176, min: 116, max: 360, ratio: 0.48 };
const STACKED_TREE = { key: "nodalstudio:terminal:remote-files-tree-height", initial: 144, min: 72, max: 320, ratio: 0.48 };
const STACKED_WIDTH = 420;
const LOADING_NOTICE_DELAY_MS = 180;

const remoteErrors = {
  connection: "terminal.remoteFiles.connection",
  offline: "terminal.remoteFiles.offline",
  invalidPath: "terminal.remoteFiles.invalidPath",
  workingDirectoryUnavailable: "terminal.remoteFiles.workingDirectoryUnavailable",
  notText: "terminal.remoteFiles.notText",
  timeout: "terminal.remoteFiles.timeout",
  busy: "terminal.remoteFiles.busy",
} as const;

function errorMessage(failure: unknown) {
  if (typeof failure === "string" && Object.hasOwn(remoteErrors, failure)) {
    return remoteErrors[failure as keyof typeof remoteErrors];
  }
  return "terminal.remoteFiles.unavailable";
}

function parentPath(path: string) {
  const withoutTrailingSlashes = path.replace(/\/+$/, "");
  const slash = withoutTrailingSlashes.lastIndexOf("/");
  return slash < 0 ? undefined : withoutTrailingSlashes.slice(0, slash) || "/";
}

function joinPath(directory: string, name: string) {
  return `${directory.replace(/\/+$/, "")}/${name}`;
}

function treeId(sessionId: string, root: string) {
  return `ssh:${sessionId}:${root}`;
}

function treeDirectory(directory: RemoteDirectory, relativePath: string): CodeReviewDirectory {
  return {
    limited: directory.truncated,
    entries: directory.entries.map(({ name, kind }) => ({
      name,
      directory: kind === "directory",
      path: relativePath ? `${relativePath}/${name}` : name,
    })),
  };
}

const RemoteFileTree = memo(function RemoteFileTree({ api, projectId, active, reveal, onOpen, onSelectFolder, onRefreshError, onFileMenu, onFolderMenu }: {
  api: Pick<CodeReviewPlatform, "directory">;
  projectId: string;
  active?: string;
  reveal?: PathRequest["reveal"];
  onOpen: (path: string) => void;
  onSelectFolder: (path: string) => void;
  onRefreshError: () => void;
  onFileMenu?: (event: TreeMenuEvent, path: string) => void;
  onFolderMenu?: (event: TreeMenuEvent, path: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  return <DirectoryTree api={api} projectId={projectId} path="" active={active}
    onOpen={onOpen} reveal={reveal} showHidden expanded={expanded}
    emptyMessage={t("terminal.remoteFiles.emptyDirectory")} showLoading={false} onRefreshError={onRefreshError}
    onFileMenu={onFileMenu} onFolderMenu={onFolderMenu} dropFolders={Boolean(onFolderMenu)}
    onToggle={([path]) => {
      onSelectFolder(path);
      setExpanded((current) => {
        const next = new Set(current);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
    }} />;
});

const RemoteFileReader = memo(function RemoteFileReader({ file, selectedPath, onCopy }: {
  file: FilePreview;
  selectedPath?: string;
  onCopy: (text: string) => void;
}) {
  const { t } = useI18n();
  const [preferences] = useState(() => ({ markdown: readCodePreviewPreference("markdown"), yaml: readCodePreviewPreference("yaml") }));
  const [sourcePaths, setSourcePaths] = useState<ReadonlySet<string>>(() => new Set());
  if (!file.text) return <p className="terminal-remote-files-status">{t("terminal.remoteFiles.emptyFile")}</p>;
  const previewKind = file.truncated ? undefined : codeTextPreview(file.path, preferences);
  const preview = sourcePaths.has(file.path) ? undefined : previewKind;
  function changeView(next: CodeFileView) {
    setSourcePaths((current) => {
      const paths = new Set(current);
      if (next === "source") paths.add(file.path);
      else paths.delete(file.path);
      return paths;
    });
  }
  return <MarkdownImageLoadingProvider allowLinkedImages={false}>
    <CodeFileContent key={file.path} path={file.path} text={file.text} onCopy={onCopy} wrap={file.wrap} lineCommentsEnabled={false}
      preview={preview} onSwitchToSource={() => changeView("source")}
      viewSwitcher={previewKind && <CodeFileViewSwitcher value={preview ? "preview" : "source"} canPreview onChange={changeView} />}
      comparison={t("terminal.remoteFiles.readOnly")}
      heading={<div className="code-review-document-heading"><CodeDocumentBreadcrumb displayPath={selectedPath ?? file.path} /></div>}
      footer={file.truncated && <span role="status">{t("terminal.remoteFiles.partialFile")}</span>} />
  </MarkdownImageLoadingProvider>;
});

function RemotePathLoading({ floating }: { floating: boolean }) {
  const { t } = useI18n();
  const [delayElapsed, setDelayElapsed] = useState(false);
  useEffect(() => {
    if (!floating) return;
    const timer = window.setTimeout(() => setDelayElapsed(true), LOADING_NOTICE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [floating]);

  if (floating && !delayElapsed) return null;
  return <div className={floating ? "terminal-toast" : "terminal-remote-files-status"} role="status">
    {t("terminal.remoteFiles.loading")}
  </div>;
}

export function TerminalRemoteFiles({ id, sessionId, terminalDirectory, focusPathOnOpen, uploadFilesOnOpen, readPath, onCopy, onCdInTerminal,
  visible = true, transferPlatform, transferStore = noTransfers }: Props) {
  const { t } = useI18n();
  const client = useQueryClient();
  const body = useRef<HTMLDivElement>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLElement>(null);
  const treePanelId = useId();
  const [treeWidth, setTreeWidth] = useState(() => readPanelWidth(TREE.key, TREE.initial, TREE.min, TREE.max));
  const [treeHeight, setTreeHeight] = useState(() => readPanelWidth(STACKED_TREE.key, STACKED_TREE.initial, STACKED_TREE.min, STACKED_TREE.max));
  const [stacked, setStacked] = useState(false);
  const [request, setRequest] = useState<PathRequest>(() => ({ path: terminalDirectory ?? null, expectedKind: "directory" }));
  const uploadRequest = useRef(uploadFilesOnOpen ? request : undefined);
  const [draft, setDraft] = useState(request.path ?? "");
  const [result, setResult] = useState<PathResult>();
  const [root, setRoot] = useState<string>();
  const [preview, setPreview] = useState<FilePreview>();
  const [directoryRefreshError, setDirectoryRefreshError] = useState<string>();
  const projectId = root ? treeId(sessionId, root) : undefined;
  const directoryReading = useIsFetching({ queryKey: codeReviewKeys.directories(projectId ?? treeId(sessionId, "")) }) > 0;
  const transferring = useStore(transferStore, (jobs) => Boolean(jobs[sessionId] && !jobs[sessionId]?.outcome));
  const menu = useCodeContextMenu();
  const showMenu = menu.show;

  const startTransfer = useCallback((request: TerminalRemoteTransferRequest) => {
    if (!transferPlatform) return;
    void startRemoteTransfer(transferStore, transferPlatform, sessionId, request).then(async (outcome) => {
      if (!outcome || request.kind === "download") return;
      if (!outcome.completed && outcome.issue !== "exists" && outcome.issue !== "timeout" && !outcome.residue) return;
      const prefix = `ssh:${sessionId}:`;
      const filters: QueryFilters = { predicate: ({ queryKey: [source, project, kind, path] }) => {
        if (source !== "code-review" || kind !== "directory" || typeof project !== "string" || !project.startsWith(prefix) || typeof path !== "string") return false;
        const base = project.slice(prefix.length);
        return (path ? joinPath(base, path) : base) === request.directory;
      } };
      // An in-flight initial listing could have read the folder before the upload committed.
      await client.cancelQueries(filters);
      await client.invalidateQueries(filters);
    });
  }, [client, sessionId, transferPlatform, transferStore]);

  const settleUploadRequest = useEffectEvent((loadedRequest: PathRequest, directory?: string) => {
    if (uploadRequest.current !== loadedRequest) return;
    uploadRequest.current = undefined;
    if (visible && loadedRequest === request && directory) startTransfer({ kind: "uploadFiles", directory });
  });

  const dropFiles = useCallback((directory: string, token: string | null) => {
    if (token) startTransfer({ kind: "uploadDrop", directory, token });
    else if (!transferStore.getState()[sessionId] || transferStore.getState()[sessionId]?.outcome) {
      reportDropLimit(transferStore, sessionId, directory);
    }
  }, [sessionId, startTransfer, transferStore]);

  const uploadActions = useCallback((directory: string) => [
    { label: t("terminal.transfer.chooseFiles"), disabled: transferring, run: () => startTransfer({ kind: "uploadFiles", directory }) },
    { label: t("terminal.transfer.chooseFolders"), disabled: transferring, run: () => startTransfer({ kind: "uploadFolders", directory }) },
  ], [startTransfer, t, transferring]);

  const downloadAction = useCallback((path: string, expected: TerminalRemotePath["kind"], separatorBefore = false) => ({
    label: t(expected === "directory" ? "terminal.transfer.downloadFolder" : "terminal.transfer.downloadFile"),
    disabled: transferring || path === "/", separatorBefore,
    run: () => startTransfer({ kind: "download", path, expected }),
  }), [startTransfer, t, transferring]);

  const showFileMenu = useCallback((event: TreeMenuEvent, path: string) => {
    if (root) showMenu(event, path.split("/").at(-1) ?? path, [downloadAction(joinPath(root, path), "file")]);
  }, [downloadAction, root, showMenu]);
  const showFolderMenu = useCallback((event: TreeMenuEvent, path: string) => {
    if (!root) return;
    const directory = path ? joinPath(root, path) : root;
    showMenu(event, directory.split("/").at(-1) || "/", [...uploadActions(directory), downloadAction(directory, "directory", true)]);
  }, [downloadAction, root, showMenu, uploadActions]);

  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      if (width > 0) setStacked(width < STACKED_WIDTH);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (focusPathOnOpen && document.activeElement?.getAttribute("aria-controls") === id) {
      pathInput.current?.focus({ preventScroll: true });
    }
  }, [focusPathOnOpen, id]);

  useEffect(() => {
    if (!projectId) return;
    return () => client.removeQueries({ queryKey: codeReviewKeys.directories(projectId) });
  }, [client, projectId]);

  useEffect(() => {
    // Expanded folders already load their listing through the tree's query.
    if (request.treeFolder) return;
    let active = true;
    void client.fetchQuery({
      queryKey: ["terminal-remote-path", sessionId, request.path, request.expectedKind ?? null],
      queryFn: () => readPath(sessionId, request.path, request.expectedKind),
      gcTime: 0, staleTime: 0, retry: false, networkMode: "always",
    }).then((node) => {
      if (!active) return;
      if (request.expectedKind && node.kind !== request.expectedKind) {
        settleUploadRequest(request);
        setResult({ request, failure: "unavailable" });
        return;
      }
      if (node.kind === "directory") {
        client.setQueryData(codeReviewKeys.directory(treeId(sessionId, node.path), ""), treeDirectory(node, ""));
        setRoot(node.path);
        setPreview(undefined);
        setDirectoryRefreshError(undefined);
        setDraft((value) => value === (request.path ?? "") ? node.path : value);
        settleUploadRequest(request, node.path);
      } else {
        // Wrapping a single generated line can make the reader measure it repeatedly.
        setPreview({ ...node, path: request.path ?? "", wrap: !/^[^\r\n]{4096}/m.test(node.text) });
      }
      setResult({ request });
    }, (failure: unknown) => {
      if (active) {
        settleUploadRequest(request);
        setResult({ request, failure });
      }
    });
    return () => { active = false; };
  }, [client, readPath, request, sessionId]);

  const directoryApi = useMemo<Pick<CodeReviewPlatform, "directory">>(() => ({
    directory: async (_projectId, relativePath) => {
      const base = root ?? "~";
      const directory = await readPath(sessionId, relativePath ? joinPath(base, relativePath) : base, "directory");
      if (directory.kind !== "directory") throw new Error("Remote path is no longer a directory.");
      return treeDirectory(directory, relativePath);
    },
  }), [readPath, root, sessionId]);

  const pending = !request.treeFolder && result?.request !== request;
  const reading = pending || directoryReading;
  const failed = result?.request === request && "failure" in result ? result : undefined;
  const failureMessage = failed ? errorMessage(failed.failure)
    : projectId && directoryRefreshError === projectId ? "terminal.remoteFiles.directoryRefreshFailed" : undefined;
  const selectedFolder = request.treeFolder ? request.path : undefined;
  const directory = selectedFolder ?? root;
  const emptyPreviewDropDirectory = root && !preview && !pending && !failureMessage ? directory : undefined;
  const dropDirectory = useTerminalRemoteDrop({ platform: transferPlatform, root, tree: treeRef,
    preview: previewRef, previewDirectory: emptyPreviewDropDirectory,
    enabled: visible && !transferring, onDrop: dropFiles });
  const rootPrefix = root && joinPath(root, "");
  const relativePreviewPath = rootPrefix && preview?.path.startsWith(rootPrefix) ? preview.path.slice(rootPrefix.length) : undefined;
  const selectedPath = rootPrefix && selectedFolder?.startsWith(rootPrefix) ? selectedFolder.slice(rootPrefix.length) : relativePreviewPath;
  const requestedFile = request.expectedKind === "file" && request.path?.startsWith("/") ? request.path : undefined;
  const transferFile = requestedFile ?? (!pending && preview?.path.startsWith("/") ? preview.path : undefined);
  const uploadDirectory = (transferFile && parentPath(transferFile)) || directory;
  const downloadPath = transferFile ?? directory;
  const download = downloadPath && downloadAction(downloadPath, transferFile ? "file" : "directory");
  const parent = parentPath(transferFile ?? preview?.path ?? directory ?? request.path ?? "");
  const transferNavigationPending = pending && !requestedFile;
  const tree = stacked ? STACKED_TREE : TREE;
  const treeSize = stacked ? treeHeight : treeWidth;

  const open = useCallback((path: string | null, expectedKind?: TerminalRemotePath["kind"], reveal?: PathRequest["reveal"]) => {
    setDraft(path ?? "");
    setRequest({ path, expectedKind, reveal });
  }, []);

  const [followTerminal, setFollowTerminal] = useState(readFollowCwdPreference);
  const lastFollowedDirRef = useRef<string | undefined>(terminalDirectory);
  useEffect(() => {
    if (!followTerminal || !visible || !terminalDirectory) {
      lastFollowedDirRef.current = terminalDirectory;
      return;
    }
    if (terminalDirectory === lastFollowedDirRef.current) return;
    lastFollowedDirRef.current = terminalDirectory;
    const frame = requestAnimationFrame(() => {
      open(terminalDirectory, "directory");
    });
    return () => cancelAnimationFrame(frame);
  }, [followTerminal, open, terminalDirectory, visible]);

  const toggleFollowTerminal = () => {
    const next = !followTerminal;
    setFollowTerminal(next);
    try {
      window.localStorage.setItem(FOLLOW_CWD_KEY, next ? "1" : "0");
    } catch {
      // ignore storage errors
    }
    if (next && terminalDirectory) {
      lastFollowedDirRef.current = terminalDirectory;
      open(terminalDirectory, "directory");
    }
  };

  const cdCurrentDirectoryInTerminal = () => {
    if (!onCdInTerminal || !directory) return;
    const quoted = quotePosixShellWord(directory);
    if (!quoted) return;
    onCdInTerminal(`cd ${quoted}\r`);
  };

  const openTreeFile = useCallback((path: string) => {
    if (root) open(joinPath(root, path), "file");
  }, [open, root]);

  const selectTreeFolder = useCallback((path: string) => {
    if (!root) return;
    const folder = joinPath(root, path);
    setDraft(folder);
    setRequest({ path: folder, treeFolder: true });
    setPreview(undefined);
  }, [root]);

  const showDirectoryRefreshError = useCallback(() => setDirectoryRefreshError(projectId), [projectId]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const base = (preview && parentPath(preview.path)) || directory || terminalDirectory;
    const absolute = draft.startsWith("/") || draft === "~" || draft.startsWith("~/");
    open(absolute || !base ? draft : joinPath(base, draft));
  }

  function refresh() {
    if (reading) return;
    setDirectoryRefreshError(undefined);
    if (projectId) void client.invalidateQueries({ queryKey: codeReviewKeys.directories(projectId) }, { cancelRefetch: false });
    if (!projectId || preview || failed) setRequest({ ...request });
  }

  return <>
    <form className="terminal-remote-files-path" onSubmit={submit}>
      <div className="terminal-remote-files-navigation">
        <IconButton className="terminal-header-tool" icon="chevronUp" label={t("terminal.remoteFiles.parent")} disabled={!parent}
          onClick={() => { if (parent) open(parent, "directory"); }} />
        <IconButton className="terminal-header-tool" icon="terminal" label={t("terminal.remoteFiles.terminalDirectory")}
          onClick={() => open(terminalDirectory ?? null, "directory")} />
        <Button
          type="button"
          size="small"
          variant={followTerminal ? "secondary" : "ghost"}
          aria-pressed={followTerminal}
          title={t("terminal.remoteFiles.followTerminalHint")}
          onClick={toggleFollowTerminal}
        >
          {t("terminal.remoteFiles.followTerminal")}
        </Button>
        {onCdInTerminal && directory && (
          <Button
            type="button"
            size="small"
            variant="ghost"
            disabled={!quotePosixShellWord(directory)}
            title={quotePosixShellWord(directory) ? t("terminal.remoteFiles.cdInTerminalHint", { value0: directory }) : t("terminal.remoteFiles.invalidPath")}
            onClick={cdCurrentDirectoryInTerminal}
          >
            {t("terminal.remoteFiles.cdInTerminal")}
          </Button>
        )}
        <IconButton className="terminal-header-tool" icon="refresh" label={t("terminal.remoteFiles.refresh")}
          onClick={refresh} aria-disabled={reading || undefined} />
        {transferPlatform && uploadDirectory && download && <div className="terminal-remote-files-transfers">
          <Button size="small" variant="ghost" disabled={transferring || transferNavigationPending} data-transfer-upload="" aria-haspopup="menu"
            aria-expanded={menu.trigger?.hasAttribute("data-transfer-upload") ?? false}
            title={`${t("terminal.transfer.dropTo")} ${uploadDirectory}`} onClick={(event) => {
              if (menu.trigger === event.currentTarget) menu.close();
              else showMenu(event, uploadDirectory, uploadActions(uploadDirectory));
            }}>
            <ActionIcon name="export" />{t("terminal.transfer.upload")}<ActionIcon name="chevronDown" />
          </Button>
          <Button size="small" variant="ghost" disabled={download.disabled || transferNavigationPending} aria-label={download.label}
            title={downloadPath} onClick={download.run}>
            <ActionIcon name="import" />{t("terminal.transfer.download")}
          </Button>
        </div>}
      </div>
      <div className="terminal-remote-files-location">
        <input
          ref={pathInput}
          aria-label={t("terminal.remoteFiles.path")}
          placeholder={t("terminal.remoteFiles.path")}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && isKeyboardComposing(event.nativeEvent)) event.preventDefault();
          }}
          autoComplete="off"
          spellCheck={false}
          maxLength={4096}
        />
        <Button type="submit" size="small" disabled={!draft}>{t("terminal.remoteFiles.open")}</Button>
      </div>
    </form>
    <div ref={body} className="terminal-remote-files-body" data-stacked={stacked || undefined}>
      {root && projectId && <>
        <div ref={treeRef} id={treePanelId} className="terminal-remote-files-tree code-review-file-list"
          style={stacked ? { height: treeSize, maxHeight: `${tree.ratio * 100}%` } : { width: treeSize, maxWidth: `${tree.ratio * 100}%` }}
          onContextMenu={transferPlatform ? (event) => showFolderMenu(event, "") : undefined}
          onKeyDown={navigateFiles}>
          <RemoteFileTree key={projectId} api={directoryApi} projectId={projectId} active={selectedPath}
            reveal={!pending && !failed ? request.reveal : undefined}
            onOpen={openTreeFile} onSelectFolder={selectTreeFolder} onRefreshError={showDirectoryRefreshError}
            onFileMenu={transferPlatform ? showFileMenu : undefined} onFolderMenu={transferPlatform ? showFolderMenu : undefined} />
        </div>
        <CodePanelDivider orientation={stacked ? "horizontal" : "vertical"} panelId={treePanelId} label={t("codeReview.files")}
          size={treeSize} min={tree.min} max={tree.max} ratio={tree.ratio} growToward="end"
          onResize={stacked ? setTreeHeight : setTreeWidth}
          onResizeCommit={(size) => { if (size >= tree.min) writePanelWidth(tree.key, size); }} />
      </>}
      <section ref={previewRef} className="terminal-remote-files-document" aria-label={t("terminal.remoteFiles.preview")}>
        {reading && <RemotePathLoading floating={Boolean(root)} />}
        {failureMessage && <div className="terminal-remote-files-error">
          <p className="terminal-remote-files-status" role="alert">{t(failureMessage)}</p>
          {failed && !root && request.path !== "~" && <Button size="small" onClick={() => open("~", "directory")}>{t("terminal.remoteFiles.home")}</Button>}
        </div>}
        {preview ? <RemoteFileReader file={preview} selectedPath={relativePreviewPath} onCopy={onCopy} />
          : !pending && !failed && root && <p className="terminal-remote-files-status">{t("terminal.remoteFiles.chooseFile")}</p>}
      </section>
      {dropDirectory && <div className="terminal-remote-drop-hint" role="status">
        {t("terminal.transfer.dropTo")} <bdi>{dropDirectory}</bdi>
      </div>}
    </div>
    {transferPlatform && <TerminalRemoteTransferStatus store={transferStore} platform={transferPlatform} sessionId={sessionId}
      onBrowse={(directory, item) => open(directory, "directory", item ? { path: item } : undefined)}
      onRetryDownload={startTransfer} onCopy={onCopy} />}
    {visible && menu.surface}
  </>;
}
