import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";

export function canMoveInto(source: string, folder: string) {
  const parent = source.slice(0, Math.max(0, source.lastIndexOf("/")));
  return folder !== parent && folder !== source && !folder.startsWith(source + "/");
}

export function treeDestination(list: HTMLElement, hit: Element | null, sources?: readonly string[]) {
  if (!hit || !list.contains(hit)) return;
  // A native drop on a Code file imports beside it. Internal moves still
  // require an explicit folder, so crossing a file cannot move anything.
  const file = !sources && hit.closest<HTMLElement>("[data-code-entry][data-code-paste-folder]:not([aria-expanded])");
  if (file) return { folder: file.dataset.codePasteFolder!, row: null, highlight: file };
  if (!sources && !hit.closest("button")) {
    const group = hit.closest<HTMLElement>("[data-code-tree-folder]");
    if (group) return { folder: group.dataset.codeTreeFolder!, row: null, highlight: group };
  }
  const row = hit.closest<HTMLElement>("[data-code-drop-folder]");
  const segment = row && hit.closest<HTMLElement>("[data-code-folder-path]");
  const root = hit === list || hit.closest("[data-tree-root-drop]");
  const folder = root ? "" : segment?.dataset.codeFolderPath ?? row?.dataset.codeDropFolder;
  if (folder === undefined) return;
  if (sources && !sources.some((source) => canMoveInto(source, folder))) return;
  if (sources?.some((source) => folder === source || folder.startsWith(source + "/"))) return;
  return { folder, row, highlight: segment ?? row ?? list };
}

export interface UseTreeMoveOptions {
  resolveSources?: (source: string) => string[];
  moveMany?: (sources: string[], folder: string) => void;
  formatMultiLabel?: (count: number) => string;
}

// Use pointer events like the tab bar. Only a press inside this tree can
// initiate a move; there is no external drag payload to trust.
export function useTreeMove(
  enabled: boolean,
  expand: (folder: string) => void,
  move: (source: string, folder: string) => void,
  options?: UseTreeMoveOptions,
) {
  const cancel = useRef<(() => void) | undefined>(undefined);
  const dragged = useRef(false);
  useEffect(() => () => cancel.current?.(), [enabled]);

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || event.ctrlKey || event.pointerType === "touch") return;
    cancel.current?.();
    dragged.current = false;
    const hit = event.target instanceof Element && event.target.closest<HTMLElement>("[data-code-move-path]");
    if (!hit || !hit.dataset.codeMovePath) return;
    const item = hit;
    const source = hit.dataset.codeMovePath;
    const resolved = options?.resolveSources?.(source);
    const sources = resolved && resolved.length > 0 ? resolved : [source];
    const list = event.currentTarget;
    const { pointerId, clientX, clientY } = event;
    let highlight: HTMLElement | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined;
    let lastScroll = 0;
    let ghost: HTMLElement | undefined;
    let x = clientX;
    let y = clientY;

    function clearTarget() {
      clearTimeout(timer);
      highlight?.removeAttribute("data-tree-drop-active");
      highlight = undefined;
    }
    function updateTarget() {
      const hit = document.elementFromPoint(x, y);
      const target = treeDestination(list, hit, sources);
      if (highlight === target?.highlight) return;
      clearTarget();
      if (!target) return;
      highlight = target.highlight;
      highlight.dataset.treeDropActive = "";
      if (target.row?.getAttribute("aria-expanded") === "false") {
        timer = setTimeout(() => {
          if (target.row?.isConnected) expand(target.row.dataset.codeDropFolder!);
        }, 550);
      }
    }
    // High-rate mice can send several events per display frame. Hit-test
    // just the latest point before painting. A drop always checks its own point.
    function paint(now: number) {
      frame = undefined;
      if (!ghost) return;
      const rect = list.getBoundingClientRect();
      const inside = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      const edge = inside ? Math.max(0, y - rect.bottom + 24) - Math.max(0, rect.top + 24 - y) : 0;
      const before = list.scrollTop;
      if (edge) {
        const elapsed = lastScroll ? Math.min(now - lastScroll, 32) : 16;
        list.scrollTop += Math.sign(edge) * Math.max(1, Math.round(Math.abs(edge) * elapsed / 32));
      }
      const scrolling = list.scrollTop !== before;
      lastScroll = scrolling ? now : 0;
      updateTarget();
      ghost.style.transform = `translate3d(${x + 12}px, ${y + 12}px, 0)`;
      if (scrolling) frame = requestAnimationFrame(paint);
    }
    function onMove(e: PointerEvent) {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      if (!ghost) {
        if (Math.hypot(x - clientX, y - clientY) < 5) return;
        dragged.current = true;
        list.setPointerCapture?.(pointerId);
        item.dataset.treeDragging = "";
        if (sources.some((entry) => canMoveInto(entry, ""))) list.dataset.treeCanRoot = "";
        ghost = document.createElement("div");
        ghost.className = "code-tree-move-ghost";
        ghost.style.transform = "translateX(-100%)";
        ghost.textContent = sources.length > 1
          ? (options?.formatMultiLabel?.(sources.length) ?? `${sources.length} items`)
          : sources[0].slice(sources[0].lastIndexOf("/") + 1);
        ghost.setAttribute("aria-hidden", "true");
        document.body.append(ghost);
      }
      if (frame === undefined) frame = requestAnimationFrame(paint);
    }
    function reset() {
      clearTarget();
      if (frame !== undefined) cancelAnimationFrame(frame);
      ghost?.remove();
      item.removeAttribute("data-tree-dragging");
      list.removeAttribute("data-tree-can-root");
      if (list.hasPointerCapture?.(pointerId)) list.releasePointerCapture(pointerId);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", reset);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", reset);
      cancel.current = undefined;
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (ghost) e.stopPropagation();
        reset();
      }
    }
    function onUp(e: PointerEvent) {
      if (e.pointerId !== pointerId) return;
      const target = ghost && treeDestination(list, document.elementFromPoint(e.clientX, e.clientY), sources);
      reset();
      if (!target) return;
      if (sources.length > 1 && options?.moveMany) {
        options.moveMany(sources, target.folder);
      } else {
        move(sources[0], target.folder);
      }
    }
    cancel.current = reset;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", reset);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", reset);
  }

  return enabled ? {
    onPointerDown,
    onClickCapture(event: React.MouseEvent) {
      if (dragged.current && event.detail > 0) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  } : {};
}
