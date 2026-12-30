import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { CodeReviewPlatform, SystemFile } from "../../platform/code-review";
import type { TerminalRemoteDrop } from "../../platform/terminal";
import { treeDestination } from "./use-tree-move";

type TreeDrop = RefObject<((event: TerminalRemoteDrop) => boolean) | undefined>;

export function useNativeTreeDrop(handlerRef: TreeDrop | undefined, list: RefObject<HTMLDivElement | null>,
  enabled: boolean, onDrop: (path: string, token: string | null) => void) {
  const drop = useEffectEvent(onDrop);
  useLayoutEffect(() => {
    if (!enabled || !handlerRef) return;
    let highlighted: HTMLElement | undefined;
    let root: HTMLElement | undefined;
    const clear = () => {
      highlighted?.removeAttribute("data-tree-drop-active");
      root?.removeAttribute("data-tree-can-root");
      root?.removeAttribute("data-tree-external");
      highlighted = root = undefined;
    };
    handlerRef.current = (event) => {
      const container = list.current;
      const hit = container && event.type !== "leave" ? document.elementFromPoint(event.x, event.y) : null;
      const target = container && treeDestination(container, hit);
      if (!container || event.type !== "over" || !container.contains(hit)) {
        clear();
      } else {
        root = container;
        root.dataset.treeCanRoot = "";
        root.dataset.treeExternal = "";
        if (highlighted !== target?.highlight) {
          highlighted?.removeAttribute("data-tree-drop-active");
          highlighted = target?.highlight;
          if (highlighted) highlighted.dataset.treeDropActive = "";
        }
      }
      if (event.type !== "drop" || !target) return false;
      drop(target.folder, event.token);
      return true;
    };
    return () => { handlerRef.current = undefined; clear(); };
  }, [handlerRef, list, enabled]);
}

// WebView2 keeps native drops disabled for HTML drag and drop. A File grants
// read access to the dropped bytes, without revealing a filesystem path.
async function readDrop(file: File): Promise<SystemFile> {
  if (file.size > 2 * 1024 * 1024) return { path: file.name, error: "large" };
  try {
    const bytes = await file.arrayBuffer();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) return { path: file.name, error: "encoding" };
    return { path: file.name, text: text.replaceAll("\r\n", "\n") };
  } catch (error) {
    return { path: file.name, error: error instanceof TypeError ? "encoding" : "access" };
  }
}

export function useSystemFiles(api: CodeReviewPlatform | undefined, visible: boolean, showCode: () => void, docsVisible = false) {
  const treeDrop: TreeDrop = useRef(undefined);
  const [queue, setQueue] = useState<SystemFile[]>([]);
  const receive = useEffectEvent((files: SystemFile[], drop: boolean) => {
    if (!files.length) return;
    if (!drop) showCode();
    setQueue((current) => [...current, ...files]);
  });
  const dropWorkspace = useEffectEvent(() => {
    if (document.querySelector("dialog[open], [aria-modal=true]")) return;
    return visible ? "code" : docsVisible ? "docs" : undefined;
  });
  const system = api?.systemFiles;
  useEffect(() => {
    if (!system) return;
    let disposed = false;
    let chain = Promise.resolve();
    const enqueue = (result: Promise<SystemFile[]>, drop: boolean) => {
      const safe = result.catch((error: unknown) => [{ path: "", error: String(error) }]);
      chain = chain.then(async () => {
        const files = await safe;
        if (!disposed) receive(files, drop);
      });
    };
    const nativeOpen = () => {
      if (!disposed) enqueue(system.take(), false);
    };
    // Subscribe before draining startup events. An empty drain is a no-op.
    const stopOpen = system.listen(nativeOpen).finally(() => {
      if (!disposed) enqueue(system.take().catch((error: unknown) => {
        // A blocked startup probe (e.g. pending purchase verification) is not an Open command.
        return String(error) === "limit" ? [{ path: "", error: "limit" }] : [];
      }), false);
    }).catch(() => undefined);
    const stopDrop = system.listenDrop?.((event) => {
      if (disposed || (event.type !== "drop" && !treeDrop.current)) return;
      const workspace = dropWorkspace();
      if (!workspace) {
        treeDrop.current?.({ type: "leave" });
        return;
      }
      // Only one consumer may take the native drop token.
      if (treeDrop.current?.(event) || event.type !== "drop" || workspace !== "code") return;
      enqueue(event.token ? system.take(event.token) : Promise.resolve([{ path: "", error: "limit" }]), true);
    }).catch(() => undefined);
    const drag = (e: DragEvent) => {
      if (dropWorkspace() !== "code" || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type === "drop") {
        const files = Array.from(e.dataTransfer.files);
        enqueue(files.length > 8 ? Promise.resolve([{ path: "", error: "limit" }]) : Promise.all(files.map(readDrop)), true);
      }
    };
    if (!system.listenDrop) {
      window.addEventListener("dragover", drag, true);
      window.addEventListener("drop", drag, true);
    }
    return () => {
      disposed = true;
      window.removeEventListener("dragover", drag, true);
      window.removeEventListener("drop", drag, true);
      void stopOpen.then((stop) => stop?.()).catch(() => {});
      void stopDrop?.then((stop) => stop?.()).catch(() => {});
    };
  }, [system]);
  return {
    treeDrop: system?.listenDrop ? treeDrop : undefined,
    systemFile: queue[0] as SystemFile | undefined,
    onConsumeSystemFile: (file: SystemFile) => setQueue((current) => current[0] === file ? current.slice(1) : current),
  };
}

export interface SystemFileProps {
  treeDrop?: TreeDrop;
  systemFile?: SystemFile;
  onConsumeSystemFile?: (file: SystemFile) => void;
}

export function useSystemFileTab(
  { systemFile, onConsumeSystemFile }: SystemFileProps,
  open: (file: SystemFile, relative?: string | null) => void,
  projectId?: string,
  resolve?: CodeReviewPlatform["resolveFilePath"],
) {
  const deliver = useEffectEvent((file: SystemFile, relative?: string | null) => {
    open(file, relative);
    onConsumeSystemFile?.(file);
  });
  useEffect(() => {
    if (!systemFile) return;
    let disposed = false;
    const resolved = projectId && resolve && systemFile.error !== "access" && /[\\/]/.test(systemFile.path)
      ? resolve(projectId, systemFile.path).catch(() => null) : Promise.resolve(null);
    void resolved.then((path) => {
      if (!disposed) deliver(systemFile, path);
    });
    return () => { disposed = true; };
  }, [systemFile, projectId, resolve]);
}
