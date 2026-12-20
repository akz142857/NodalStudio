import { useEffect, useState, type RefObject } from "react";
import type { TerminalRemoteTransferPlatform } from "../../platform/terminal";

export function useTerminalRemoteDrop({ platform, root, tree, preview, previewDirectory, enabled, onDrop }: {
  platform?: TerminalRemoteTransferPlatform;
  root?: string;
  tree: RefObject<HTMLDivElement | null>;
  preview: RefObject<HTMLElement | null>;
  previewDirectory?: string;
  enabled: boolean;
  onDrop: (directory: string, token: string | null) => void;
}) {
  const [hint, setHint] = useState<string>();
  useEffect(() => {
    if (!platform || !root || !enabled) return;
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    let highlighted: HTMLElement | undefined;
    let frame: number | undefined;
    let pointer: { x: number; y: number } | undefined;

    function target(x: number, y: number) {
      const container = tree.current;
      const hit = document.elementFromPoint(x, y);
      if (!root || !hit) return undefined;
      const panel = preview.current;
      if (previewDirectory && panel?.contains(hit)) return { element: panel, directory: previewDirectory };
      if (!container?.contains(hit)) return undefined;
      const row = hit.closest<HTMLElement>("[data-code-row]");
      if (!row) return { element: container, directory: root };
      const folder = row.dataset.codeDropFolder;
      return folder ? { element: row, directory: `${root.replace(/\/$/, "")}/${folder}` } : undefined;
    }

    function highlight(next?: ReturnType<typeof target>) {
      if (highlighted === next?.element) return;
      highlighted?.removeAttribute("data-remote-drop-active");
      highlighted = next?.element;
      highlighted?.setAttribute("data-remote-drop-active", "");
      setHint(next?.directory);
    }

    function scroll() {
      frame = undefined;
      const container = tree.current;
      if (!pointer || !container) return;
      const bounds = container.getBoundingClientRect();
      const { x, y } = pointer;
      if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return;
      const distance = 24;
      const step = y < bounds.top + distance ? -8 : y > bounds.bottom - distance ? 8 : 0;
      if (step) {
        const previous = container.scrollTop;
        container.scrollTop += step;
        highlight(target(x, y));
        if (container.scrollTop !== previous) frame = window.requestAnimationFrame(scroll);
      }
    }

    function clear() {
      pointer = undefined;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = undefined;
      highlight();
    }

    void platform.listenForDrop((event) => {
      if (disposed) return;
      if (event.type === "leave") {
        clear();
        return;
      }
      const hit = target(event.x, event.y);
      if (event.type === "drop") {
        clear();
        if (hit) onDrop(hit.directory, event.token);
        return;
      }
      pointer = event;
      highlight(hit);
      if (frame === undefined) frame = window.requestAnimationFrame(scroll);
    }).then((remove) => {
      if (disposed) remove();
      else unsubscribe = remove;
    }, () => {});

    return () => {
      disposed = true;
      unsubscribe?.();
      clear();
    };
  }, [platform, root, tree, preview, previewDirectory, enabled, onDrop]);
  return enabled ? hint : undefined;
}
