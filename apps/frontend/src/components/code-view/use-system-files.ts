import { useEffect, useEffectEvent, useState } from "react";
import type { CodeReviewPlatform, SystemFile } from "../../platform/code-review";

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

export function useSystemFiles(api: CodeReviewPlatform | undefined, visible: boolean, showCode: () => void) {
  const [queue, setQueue] = useState<SystemFile[]>([]);
  const receive = useEffectEvent((files: SystemFile[], drop: boolean) => {
    if (!files.length) return;
    if (!drop) showCode();
    setQueue((current) => [...current, ...files]);
  });
  const acceptDrop = useEffectEvent(() => visible && !document.querySelector("dialog[open], [aria-modal=true]"));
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
    const stopDrop = system.listenDrop?.((token) => {
      if (!disposed && acceptDrop()) enqueue(token ? system.take(token) : Promise.resolve([{ path: "", error: "limit" }]), true);
    }).catch(() => undefined);
    const drag = (e: DragEvent) => {
      if (!acceptDrop() || !e.dataTransfer?.types.includes("Files")) return;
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
    systemFile: queue[0] as SystemFile | undefined,
    onConsumeSystemFile: (file: SystemFile) => setQueue((current) => current[0] === file ? current.slice(1) : current),
  };
}

export interface SystemFileProps {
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
