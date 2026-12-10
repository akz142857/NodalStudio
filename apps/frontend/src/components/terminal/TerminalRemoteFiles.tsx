import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { readPanelWidth, writePanelWidth } from "../../design-system/workspace-layout";
import { useI18n } from "../../i18n";
import type { CodeReviewDirectory, CodeReviewPlatform } from "../../platform/code-review";
import type { TerminalPlatform, TerminalRemotePath } from "../../platform/terminal";
import { DirectoryTree } from "../code-view/CodeDirectoryTree";
import { CodeFileContent, CodeFileViewSwitcher, type CodeFileView } from "../code-view/CodeFileContent";
import { CodeDocumentBreadcrumb } from "../code-view/CodeFileReview";
import { MarkdownImageLoadingProvider } from "../code-view/CodeMarkdownPreview";
import { CodePanelDivider } from "../code-view/CodePanelDivider";
import { navigateFiles } from "../code-view/code-directory-tree-utils";
import { readCodePreviewPreference } from "../code-view/code-preview-preferences";
import { codeTextPreview } from "../code-view/code-review-file-types";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import "../code-view/code-review.css";
import { IconButton } from "../IconButton";
import { isKeyboardComposing } from "../keyboard-composition";

interface Props {
  id: string;
  sessionId: string;
  terminalDirectory?: string;
  focusPathOnOpen: boolean;
  readPath: NonNullable<TerminalPlatform["readRemotePath"]>;
  onCopy: (text: string) => void;
}

interface PathRequest { path: string; expectedKind?: TerminalRemotePath["kind"] }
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

const RemoteFileTree = memo(function RemoteFileTree({ api, projectId, active, onOpen, onRefreshError }: {
  api: Pick<CodeReviewPlatform, "directory">;
  projectId: string;
  active?: string;
  onOpen: (path: string) => void;
  onRefreshError: () => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [focusedKey, setFocusedKey] = useState<string>();
  return <DirectoryTree api={api} projectId={projectId} path="" active={active}
    focusedKey={focusedKey} onFocusRow={setFocusedKey} onOpen={onOpen} showHidden expanded={expanded}
    emptyMessage={t("terminal.remoteFiles.emptyDirectory")} showLoading={false} onRefreshError={onRefreshError}
    onToggle={([path]) => setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    })} />;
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

export function TerminalRemoteFiles({ id, sessionId, terminalDirectory, focusPathOnOpen, readPath, onCopy }: Props) {
  const { t } = useI18n();
  const client = useQueryClient();
  const body = useRef<HTMLDivElement>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const treePanelId = useId();
  const [treeWidth, setTreeWidth] = useState(() => readPanelWidth(TREE.key, TREE.initial, TREE.min, TREE.max));
  const [treeHeight, setTreeHeight] = useState(() => readPanelWidth(STACKED_TREE.key, STACKED_TREE.initial, STACKED_TREE.min, STACKED_TREE.max));
  const [stacked, setStacked] = useState(false);
  const [request, setRequest] = useState<PathRequest>(() => ({ path: terminalDirectory ?? "~", expectedKind: "directory" }));
  const [draft, setDraft] = useState(request.path);
  const [result, setResult] = useState<PathResult>();
  const [root, setRoot] = useState<string>();
  const [preview, setPreview] = useState<FilePreview>();
  const [directoryRefreshError, setDirectoryRefreshError] = useState<string>();
  const projectId = root ? treeId(sessionId, root) : undefined;
  const directoryReading = useIsFetching({ queryKey: codeReviewKeys.directories(projectId ?? treeId(sessionId, "")) }) > 0;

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
    let active = true;
    void client.fetchQuery({
      queryKey: ["terminal-remote-path", sessionId, request.path, request.expectedKind ?? null],
      queryFn: () => readPath(sessionId, request.path, request.expectedKind),
      gcTime: 0, staleTime: 0, retry: false, networkMode: "always",
    }).then((node) => {
      if (!active) return;
      if (request.expectedKind && node.kind !== request.expectedKind) {
        setResult({ request, failure: "unavailable" });
        return;
      }
      if (node.kind === "directory") {
        client.setQueryData(codeReviewKeys.directory(treeId(sessionId, node.path), ""), treeDirectory(node, ""));
        setRoot(node.path);
        setPreview(undefined);
        setDirectoryRefreshError(undefined);
        setDraft((value) => value === request.path ? node.path : value);
      } else {
        // Wrapping a single generated line can make the reader measure it repeatedly.
        setPreview({ ...node, path: request.path, wrap: !/^[^\r\n]{4096}/m.test(node.text) });
      }
      setResult({ request });
    }, (failure: unknown) => {
      if (active) setResult({ request, failure });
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

  const pending = result?.request !== request;
  const reading = pending || directoryReading;
  const failed = !pending && result && "failure" in result ? result : undefined;
  const failureMessage = failed ? errorMessage(failed.failure)
    : projectId && directoryRefreshError === projectId ? "terminal.remoteFiles.directoryRefreshFailed" : undefined;
  const parent = parentPath(preview?.path ?? root ?? request.path);
  const rootPrefix = root && joinPath(root, "");
  const selectedPath = preview && rootPrefix && preview.path.startsWith(rootPrefix) ? preview.path.slice(rootPrefix.length) : undefined;
  const tree = stacked ? STACKED_TREE : TREE;
  const treeSize = stacked ? treeHeight : treeWidth;

  const open = useCallback((path: string, expectedKind?: TerminalRemotePath["kind"]) => {
    setDraft(path);
    setRequest({ path, expectedKind });
  }, []);

  const openTreeFile = useCallback((path: string) => {
    if (root) open(joinPath(root, path), "file");
  }, [open, root]);

  const showDirectoryRefreshError = useCallback(() => setDirectoryRefreshError(projectId), [projectId]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const directory = (preview && parentPath(preview.path)) || root || terminalDirectory || "~";
    const absolute = draft.startsWith("/") || draft === "~" || draft.startsWith("~/");
    open(absolute ? draft : joinPath(directory, draft));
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
          disabled={!terminalDirectory} onClick={() => { if (terminalDirectory) open(terminalDirectory, "directory"); }} />
        <IconButton className="terminal-header-tool" icon="refresh" label={t("terminal.remoteFiles.refresh")}
          onClick={refresh} aria-disabled={reading || undefined} />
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
        <div id={treePanelId} className="terminal-remote-files-tree code-review-file-list"
          style={stacked ? { height: treeSize, maxHeight: `${tree.ratio * 100}%` } : { width: treeSize, maxWidth: `${tree.ratio * 100}%` }}
          onKeyDown={navigateFiles}>
          <RemoteFileTree key={projectId} api={directoryApi} projectId={projectId} active={selectedPath}
            onOpen={openTreeFile} onRefreshError={showDirectoryRefreshError} />
        </div>
        <CodePanelDivider orientation={stacked ? "horizontal" : "vertical"} panelId={treePanelId} label={t("codeReview.files")}
          size={treeSize} min={tree.min} max={tree.max} ratio={tree.ratio} growToward="end"
          onResize={stacked ? setTreeHeight : setTreeWidth}
          onResizeCommit={(size) => { if (size >= tree.min) writePanelWidth(tree.key, size); }} />
      </>}
      <section className="terminal-remote-files-document" aria-label={t("terminal.remoteFiles.preview")}>
        {reading && <RemotePathLoading floating={Boolean(root)} />}
        {failureMessage && <div className="terminal-remote-files-error">
          <p className="terminal-remote-files-status" role="alert">{t(failureMessage)}</p>
          {failed && !root && request.path !== "~" && <Button size="small" onClick={() => open("~", "directory")}>{t("terminal.remoteFiles.home")}</Button>}
        </div>}
        {preview ? <RemoteFileReader file={preview} selectedPath={selectedPath} onCopy={onCopy} />
          : !pending && !failed && root && <p className="terminal-remote-files-status">{t("terminal.remoteFiles.chooseFile")}</p>}
      </section>
    </div>
  </>;
}
