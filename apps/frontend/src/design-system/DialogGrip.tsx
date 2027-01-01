import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { isKeyboardComposing } from "../components/keyboard-composition";
import { appUiScale } from "../components/popup-layout";
import { useI18n } from "../i18n";
import { ResizeCorners } from "./ResizeCorners";
import { type DialogCorner, dragDialog, fitDialog, preferredDialogSize, readDialogSize, saveDialogSize, type DialogRect, type DialogSize } from "./dialog-geometry";

const interactive = 'button, input, textarea, select, a, label, summary, [contenteditable], [role="button"], [role="tab"], [role="switch"]';
const arrows: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};
const gap = 8;
const fields = ["left", "top", "width", "height"] as const;

export type DialogPlacement = RefObject<DialogRect | undefined>;

type Props = {
  /** Keep position across steps in one open dialog, without persisting it. */
  placement?: DialogPlacement;
  windowKey: string;
  minWidth?: number;
  minHeight?: number;
  /** Constrain to the enclosing overlay, e.g. a split terminal pane. */
  contained?: boolean;
  titleSelector?: string;
};

/** Place last inside the visible panel, never on the full-screen modal backdrop. */
export function DialogGrip({ windowKey, placement, minWidth = 340, minHeight = 240, contained,
  titleSelector = ":scope > :is(header, h1, h2, h3), :scope > form > header" }: Props) {
  const { t } = useI18n();
  const ref = useRef<HTMLButtonElement>(null);
  const [storageError, setStorageError] = useState(false);

  useLayoutEffect(() => {
    const grip = ref.current!;
    const panel = grip.parentElement!;
    const corners = panel.querySelectorAll<HTMLElement>(":scope > [data-resize-corner]");
    const host = contained ? panel.parentElement : null;
    const title = panel.querySelector<HTMLElement>(titleSelector);
    const min = { width: minWidth, height: minHeight };
    let preferred: DialogSize | DialogRect | undefined = placement?.current ?? readDialogSize(windowKey);
    let drag: { id: number; handle: HTMLElement; action: DialogCorner | "move"; x: number; y: number; scale: number;
      start: DialogRect; bounds: DialogSize; result?: DialogRect } | undefined;

    panel.dataset.dialogWindow = windowKey;
    if (getComputedStyle(panel).position === "static") panel.dataset.dialogRelative = "";
    if (host) panel.dataset.dialogContained = "";
    if (title) title.dataset.dialogTitlebar = "";

    function limits(scale: number) {
      return {
        width: Math.max(1, Math.floor(host ? host.clientWidth : window.innerWidth / scale) - gap * 2),
        height: Math.max(1, Math.floor(host ? host.clientHeight : window.innerHeight / scale) - gap * 2),
      };
    }

    function measure(scale: number, bounds: DialogSize) {
      const rect = panel.getBoundingClientRect();
      const origin = host?.getBoundingClientRect();
      const width = Math.round(rect.width / scale);
      const height = Math.round(rect.height / scale);
      return fitDialog({
        width, height, left: (rect.left - (origin?.left ?? 0)) / scale - gap,
        top: (rect.top - (origin?.top ?? 0)) / scale - gap,
      }, bounds, { width, height });
    }

    let placed: DialogRect | undefined;
    function place(rect?: DialogRect) {
      if (!!placed !== !!rect) panel.toggleAttribute("data-dialog-placed", !!rect);
      for (const field of fields) {
        if (rect?.[field] === placed?.[field]) continue;
        const variable = "--dialog-" + field;
        if (rect) panel.style.setProperty(variable, (rect[field] + (field === "left" || field === "top" ? gap : 0)) + "px");
        else panel.style.removeProperty(variable);
      }
      placed = rect;
    }

    function restore() {
      if (preferred) place(fitDialog(preferred, limits(appUiScale()), "left" in preferred ? preferred : min));
      else place();
    }

    function commit(start: DialogRect, next: DialogRect, bounds: DialogSize) {
      const resized = start.width !== next.width || start.height !== next.height;
      if (!resized && start.left === next.left && start.top === next.top) {
        restore();
        return;
      }
      const rect = { ...next, ...preferredDialogSize(start, next, bounds, preferred) };
      preferred = rect;
      if (placement) placement.current = rect;
      if (resized) setStorageError(!saveDialogSize(windowKey, rect));
    }

    function down(event: PointerEvent) {
      if (drag || event.button !== 0 || event.isPrimary === false || !(event.currentTarget instanceof HTMLElement)) return;
      const handle = event.currentTarget;
      const action = handle === title ? "move" : handle.dataset.resizeCorner as DialogCorner;
      if (action === "move" && event.target instanceof Element && event.target.closest(interactive)) return;
      const scale = appUiScale();
      const bounds = limits(scale);
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, scale, handle, action, bounds, start: measure(scale, bounds) };
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
    }

    function move(event: PointerEvent) {
      if (!drag || drag.id !== event.pointerId) return;
      const dx = (event.clientX - drag.x) / drag.scale;
      const dy = (event.clientY - drag.y) / drag.scale;
      if (!drag.result && Math.abs(dx) + Math.abs(dy) < 2) return;
      drag.result = dragDialog(drag.start, dx, dy, drag.action, drag.bounds, min);
      place(drag.result);
    }

    function finish(event?: PointerEvent) {
      if (!drag || (event && drag.id !== event.pointerId)) return;
      const { handle, id, result, start, bounds } = drag;
      drag = undefined;
      if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
      if (event?.type === "pointerup" && result) commit(start, result, bounds);
      else if (result) restore();
    }

    function key(event: KeyboardEvent) {
      if ((!drag && event.target !== grip) || isKeyboardComposing(event)) return;
      if (drag && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish();
      } else if (event.target === grip && !drag && !event.altKey && !event.ctrlKey && !event.metaKey) {
        const step = arrows[event.key];
        if (!step && event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopPropagation();
        if (!step) return reset();
        const scale = appUiScale();
        const bounds = limits(scale);
        const start = measure(scale, bounds);
        const next = dragDialog(start, step[0] * 16, step[1] * 16, event.shiftKey ? "move" : "sw", bounds, min);
        place(next);
        commit(start, next, bounds);
      }
    }

    function reset() {
      finish();
      preferred = undefined;
      if (placement) placement.current = undefined;
      setStorageError(!saveDialogSize(windowKey));
      restore();
    }
    function reflow() {
      finish();
      restore();
    }
    let scrollObserver: ResizeObserver | undefined;
    function scroll() {
      // Some legacy panels scroll the entire surface, including its padding.
      const { scrollLeft, scrollTop } = panel;
      const offset = scrollLeft + "px " + scrollTop + "px";
      for (const corner of corners) corner.style.translate = offset;
      if (!scrollLeft && !scrollTop) {
        scrollObserver?.disconnect();
        scrollObserver = undefined;
      } else if (!scrollObserver && typeof ResizeObserver !== "undefined") {
        // Translated grips extend the scroll range. Remove their offsets before
        // reading the browser's new scroll limit after content or panel reflow.
        scrollObserver = new ResizeObserver(() => {
          for (const corner of corners) corner.style.translate = "";
          scroll();
        });
        scrollObserver.observe(panel);
        for (const child of panel.children) {
          if (!child.hasAttribute("data-resize-corner")) scrollObserver.observe(child);
        }
      }
    }

    restore();
    scroll();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reflow);
    observer?.observe(host ?? document.body);
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    for (const handle of [...corners, title]) {
      if (!handle) continue;
      if (handle !== title) handle.addEventListener("dblclick", reset, options);
      handle.addEventListener("pointerdown", down, options);
      handle.addEventListener("pointermove", move, options);
      handle.addEventListener("pointerup", finish, options);
      handle.addEventListener("pointercancel", finish, options);
      handle.addEventListener("lostpointercapture", finish, options);
    }
    panel.addEventListener("scroll", scroll, options);
    window.addEventListener("keydown", key, { ...options, capture: true });
    window.addEventListener("blur", () => finish(), options);
    window.addEventListener("resize", reflow, options);
    return () => {
      listeners.abort();
      observer?.disconnect();
      scrollObserver?.disconnect();
      finish();
      place();
      delete panel.dataset.dialogWindow;
      delete panel.dataset.dialogRelative;
      delete panel.dataset.dialogContained;
      if (title) delete title.dataset.dialogTitlebar;
    };
  }, [windowKey, placement, minWidth, minHeight, contained, titleSelector]);

  const hint = t(storageError ? "dialogWindow.storageError" : "dialogWindow.hint");
  return <ResizeCorners ref={ref} label={t("dialogWindow.resize")} hint={hint} />;
}
