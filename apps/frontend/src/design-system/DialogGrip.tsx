import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { isKeyboardComposing } from "../components/keyboard-composition";
import { appUiScale } from "../components/popup-layout";
import { useI18n } from "../i18n";
import { dragDialog, fitDialog, readDialogSize, saveDialogSize, type DialogRect, type DialogSize } from "./dialog-geometry";

const interactive = 'button, input, textarea, select, a, label, summary, [contenteditable], [role="button"], [role="tab"], [role="switch"]';
const arrows: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};
const gap = 8;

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
    const host = contained ? panel.parentElement : null;
    const title = panel.querySelector<HTMLElement>(titleSelector);
    const min = { width: minWidth, height: minHeight };
    let preferred: DialogSize | DialogRect | undefined = placement?.current ?? readDialogSize(windowKey);
    let drag: { id: number; handle: HTMLElement; x: number; y: number; scale: number;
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

    function place(rect?: DialogRect) {
      panel.toggleAttribute("data-dialog-placed", !!rect);
      for (const field of ["left", "top", "width", "height"] as const) {
        const variable = "--dialog-" + field;
        if (rect) panel.style.setProperty(variable, (rect[field] + (field === "left" || field === "top" ? gap : 0)) + "px");
        else panel.style.removeProperty(variable);
      }
    }

    function restore() {
      if (preferred) place(fitDialog(preferred, limits(appUiScale()), "left" in preferred ? preferred : min));
      else place();
    }

    function commit(rect?: DialogRect, resize = true) {
      preferred = rect;
      if (placement) placement.current = rect;
      if (resize) setStorageError(!saveDialogSize(windowKey, rect));
    }

    function down(event: PointerEvent) {
      if (drag || event.button !== 0 || event.isPrimary === false || !(event.currentTarget instanceof HTMLElement)) return;
      const handle = event.currentTarget;
      if (handle !== grip && event.target instanceof Element && event.target.closest(interactive)) return;
      const scale = appUiScale();
      const bounds = limits(scale);
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, scale, handle, bounds, start: measure(scale, bounds) };
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
    }

    function move(event: PointerEvent) {
      if (!drag || drag.id !== event.pointerId) return;
      const dx = (event.clientX - drag.x) / drag.scale;
      const dy = (event.clientY - drag.y) / drag.scale;
      if (!drag.result && Math.abs(dx) + Math.abs(dy) < 2) return;
      drag.result = dragDialog(drag.start, dx, dy, drag.handle === grip, drag.bounds, min);
      place(drag.result);
    }

    function finish(event?: PointerEvent) {
      if (!drag || (event && drag.id !== event.pointerId)) return;
      const { handle, id, result } = drag;
      drag = undefined;
      if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
      if (event?.type === "pointerup" && result) commit(result, handle === grip);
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
        const next = dragDialog(measure(scale, bounds), step[0] * 16, step[1] * 16, !event.shiftKey, bounds, min);
        place(next);
        commit(next, !event.shiftKey);
      }
    }

    function reset() {
      finish();
      commit();
      restore();
    }
    function reflow() {
      finish();
      restore();
    }
    function scroll() {
      // Some legacy panels scroll the entire surface, including its padding.
      grip.style.translate = panel.scrollLeft + "px " + panel.scrollTop + "px";
    }

    restore();
    scroll();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reflow);
    observer?.observe(host ?? document.body);
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    for (const handle of [grip, title]) {
      if (!handle) continue;
      handle.addEventListener("pointerdown", down, options);
      handle.addEventListener("pointermove", move, options);
      handle.addEventListener("pointerup", finish, options);
      handle.addEventListener("pointercancel", finish, options);
      handle.addEventListener("lostpointercapture", finish, options);
    }
    grip.addEventListener("dblclick", reset, options);
    panel.addEventListener("scroll", scroll, options);
    window.addEventListener("keydown", key, { ...options, capture: true });
    window.addEventListener("blur", () => finish(), options);
    window.addEventListener("resize", reflow, options);
    return () => {
      listeners.abort();
      observer?.disconnect();
      finish();
      place();
      delete panel.dataset.dialogWindow;
      delete panel.dataset.dialogRelative;
      delete panel.dataset.dialogContained;
      if (title) delete title.dataset.dialogTitlebar;
    };
  }, [windowKey, placement, minWidth, minHeight, contained, titleSelector]);

  const hint = t(storageError ? "dialogWindow.storageError" : "dialogWindow.hint");
  return <button ref={ref} className="ds-resize-grip" type="button" aria-label={t("dialogWindow.resize")}
    title={hint} aria-description={hint} />;
}
