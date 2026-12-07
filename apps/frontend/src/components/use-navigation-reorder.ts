import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type HTMLAttributes } from "react";
import { moveNavigationItem, normalizeNavigationOrder, readNavigationOrder, subscribeNavigationOrder, undoNavigationOrder } from "../platform/navigation-order";
import type { NavigationOrderGroup } from "../platform/workspace-records";
import { appUiScale } from "./popup-layout";
import "./navigation-reorder.css";

const holdMs = 350;
const movementSlop = 6;
const holdSlop = 12;
const dropMargin = 12;
const externalDropMargin = 20;
const itemSelector = "button[data-navigation-item]:not(:disabled)";
type Axis = "horizontal" | "vertical";
type Drop = { item: HTMLButtonElement; after: boolean };
type Point = { x: number; y: number };
type Landing = { button: HTMLButtonElement; origin: Point; scale: number };
type Geometry = ReturnType<typeof measureDrag>;

export const navigationReorderFeedbackEvent = "nodalstudio:navigation-reorder-feedback";
export type NavigationReorderFeedback =
  | { kind: "moved"; label: string; position: number; count: number; undo: () => boolean }
  | { kind: "stashed"; label: string; undo: () => boolean }
  | { kind: "restored"; label: string; undo: () => boolean }
  | { kind: "undone" };

export interface NavigationExternalDropTarget {
  getElement: () => HTMLElement | null;
  canDrop?: (sourceId: string) => boolean;
  onDragStateChange?: (state: { dragging: boolean; sourceId?: string; overTarget: boolean }) => void;
  onDrop: (sourceId: string, label: string) => void;
}

export function announceNavigationFeedback(feedback: NavigationReorderFeedback) {
  window.dispatchEvent(new CustomEvent(navigationReorderFeedbackEvent, { detail: feedback }));
}

export type NavigationReorderProps = Pick<HTMLAttributes<HTMLElement>, "onPointerDown" | "onClickCapture" | "onKeyDownCapture"> & {
  "data-navigation-reorder": Axis;
};

function buttons(group: HTMLElement) {
  return Array.from(group.querySelectorAll<HTMLButtonElement>(itemSelector));
}

function itemId(item: HTMLButtonElement) {
  return item.dataset.navigationItem ?? "";
}

function rightToLeft(group: HTMLElement, axis: Axis) {
  return axis === "horizontal" && getComputedStyle(group).direction === "rtl";
}

function measureDrag(group: HTMLElement, button: HTMLButtonElement, axis: Axis) {
  const horizontal = axis === "horizontal";
  const style = getComputedStyle(group);
  const reversed = horizontal && style.direction === "rtl";
  const scale = appUiScale();
  const items = buttons(group).map((item) => {
    const rect = item.getBoundingClientRect();
    const middle = horizontal ? rect.left + rect.width / 2 : rect.top + rect.height / 2;
    return { item, rect, middle };
  });
  const sourceIndex = items.findIndex(({ item }) => item === button);
  const source = items[sourceIndex]?.rect;
  if (!source || items.length < 2) return undefined;
  const gap = Number.parseFloat(horizontal ? style.columnGap : style.rowGap) || 0;
  return {
    items, remaining: items.filter(({ item }) => item !== button), horizontal, reversed, scale, sourceIndex, source,
    spacing: (horizontal ? source.width : source.height) / scale + gap,
    left: Math.min(...items.map(({ rect }) => rect.left)) - dropMargin,
    right: Math.max(...items.map(({ rect }) => rect.right)) + dropMargin,
    top: Math.min(...items.map(({ rect }) => rect.top)) - dropMargin,
    bottom: Math.max(...items.map(({ rect }) => rect.bottom)) + dropMargin,
  };
}

function findDrop(geometry: NonNullable<Geometry>, point: Point): Drop | undefined {
  const { left, right, top, bottom, horizontal, reversed, remaining, sourceIndex } = geometry;
  if (point.x < left || point.x > right || point.y < top || point.y > bottom) return;
  const position = horizontal ? point.x : point.y;
  const index = remaining.findIndex(({ middle }) => reversed ? position > middle : position < middle);
  const insertAt = index < 0 ? remaining.length : index;
  if (insertAt === sourceIndex) return;
  return index < 0 ? { item: remaining[remaining.length - 1].item, after: true } : { item: remaining[index].item, after: false };
}

function animateArrival(button: HTMLButtonElement, from: Point) {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches || (!from.x && !from.y)) return;
  button.animate?.([{ translate: `${from.x}px ${from.y}px` }, { translate: "0 0" }], {
    duration: 150, easing: "cubic-bezier(.2,.75,.25,1)",
  });
}

function isOverExternalTarget(target: NavigationExternalDropTarget | undefined, sourceId: string, point: Point): boolean {
  if (!target) return false;
  if (target.canDrop && !target.canDrop(sourceId)) return false;
  const element = target.getElement();
  if (!element) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  return point.x >= rect.left - externalDropMargin
    && point.x <= rect.right + externalDropMargin
    && point.y >= rect.top - externalDropMargin
    && point.y <= rect.bottom + externalDropMargin;
}

export function useNavigationReorder<T extends string>(
  group: NavigationOrderGroup,
  axis: Axis,
  available: readonly T[],
  enabled = true,
  externalDropTarget?: NavigationExternalDropTarget,
) {
  const raw = useSyncExternalStore(subscribeNavigationOrder, () => readNavigationOrder(group), () => null);
  const order = normalizeNavigationOrder(group, raw).filter((id): id is T => available.some((item) => item === id));
  const visibleOrder = order.join(",");
  const cancelPress = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  const restoreFocus = useRef<HTMLButtonElement | null>(null);
  const landing = useRef<Landing | null>(null);
  const undoLatest = useRef<(() => boolean) | null>(null);
  const externalTargetRef = useRef(externalDropTarget);
  useLayoutEffect(() => {
    externalTargetRef.current = externalDropTarget;
  });

  useEffect(() => () => cancelPress.current?.(), [enabled]);
  useLayoutEffect(() => {
    cancelPress.current?.();
    restoreFocus.current?.focus({ preventScroll: true });
    restoreFocus.current = null;
    const arrival = landing.current;
    landing.current = null;
    if (arrival?.button.isConnected) {
      const bounds = arrival.button.getBoundingClientRect();
      animateArrival(arrival.button, {
        x: (arrival.origin.x - bounds.left) / arrival.scale,
        y: (arrival.origin.y - bounds.top) / arrival.scale,
      });
    }
  }, [raw, visibleOrder]);

  function move(container: HTMLElement, button: HTMLButtonElement, drop: Drop, arrival?: Landing) {
    if (!container.contains(button) || !container.contains(drop.item)) return false;
    const previous = readNavigationOrder(group);
    const visible = buttons(container).map(itemId);
    if (document.activeElement === button) restoreFocus.current = button;
    landing.current = arrival ?? null;
    if (!moveNavigationItem(group, visible, itemId(button), itemId(drop.item), drop.after)) {
      restoreFocus.current = null;
      landing.current = null;
      return false;
    }
    const applied = readNavigationOrder(group);
    const undo = () => {
      if (undoLatest.current !== undo || readNavigationOrder(group) !== applied) return false;
      if (button.isConnected && !button.closest("[hidden]")) restoreFocus.current = button;
      if (!undoNavigationOrder(group, previous, applied)) return false;
      undoLatest.current = null;
      announceNavigationFeedback({ kind: "undone" });
      return true;
    };
    undoLatest.current = undo;
    const position = normalizeNavigationOrder(group, applied).filter((item) => visible.includes(item)).indexOf(itemId(button)) + 1;
    announceNavigationFeedback({ kind: "moved", label: button.getAttribute("aria-label") ?? button.textContent ?? "", position, count: visible.length, undo });
    return true;
  }

  const reorderProps: NavigationReorderProps | undefined = enabled ? {
    "data-navigation-reorder": axis,
    onPointerDown(event) {
      if (event.button !== 0 || event.isPrimary === false || event.ctrlKey) return;
      cancelPress.current?.();
      suppressClick.current = false;
      const container = event.currentTarget;
      const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(itemSelector) : null;
      if (!button || !container.contains(button) || buttons(container).length < 2) return;
      const { pointerId, clientX, clientY } = event;
      let geometry: Geometry;
      let point = { x: clientX, y: clientY };
      let offset = 0;
      let frame: number | undefined;
      let drop: Drop | undefined;
      let overExternal = false;
      const sourceId = itemId(button);
      const notifyExternal = (dragging: boolean, overTarget: boolean) => {
        externalTargetRef.current?.onDragStateChange?.(dragging ? { dragging: true, sourceId, overTarget } : { dragging: false, overTarget: false });
      };
      const setDrop = (next: Drop | undefined) => {
        if (!geometry || (drop?.item === next?.item && drop?.after === next?.after)) return;
        drop?.item.removeAttribute("data-navigation-drop");
        drop = next;
        drop?.item.setAttribute("data-navigation-drop", drop.after ? "after" : "before");
        const { items, remaining, sourceIndex, spacing, reversed, horizontal } = geometry;
        const insertAt = drop ? remaining.findIndex(({ item }) => item === drop?.item) + Number(drop.after) : sourceIndex;
        const shift = spacing * (reversed ? -1 : 1);
        items.forEach(({ item }, index) => {
          const delta = sourceIndex < index && index <= insertAt ? -shift : insertAt <= index && index < sourceIndex ? shift : 0;
          if (delta) item.style.setProperty("--navigation-preview-translate", horizontal ? `${delta}px 0` : `0 ${delta}px`);
          else item.style.removeProperty("--navigation-preview-translate");
        });
      };
      const finish = () => {
        window.clearTimeout(timer);
        if (frame !== undefined) window.cancelAnimationFrame(frame);
        window.removeEventListener("pointermove", pointerMove, true);
        window.removeEventListener("pointerup", pointerUp, true);
        window.removeEventListener("pointercancel", pointerCancel, true);
        window.removeEventListener("blur", cancel);
        window.removeEventListener("resize", cancel);
        window.removeEventListener("scroll", cancel, true);
        window.removeEventListener("keydown", onEscape, true);
        container.removeEventListener("lostpointercapture", onCaptureLost);
        cancelPress.current = null;
        if (!geometry) return;
        setDrop(undefined);
        if (overExternal) overExternal = false;
        notifyExternal(false, false);
        button.removeAttribute("data-navigation-drag-source");
        container.removeAttribute("data-navigation-dragging");
        container.style.removeProperty("--navigation-drag-offset");
        if (container.hasPointerCapture?.(pointerId)) container.releasePointerCapture(pointerId);
      };
      const returnToSource = () => {
        if (!geometry) return;
        animateArrival(button, geometry.horizontal ? { x: offset, y: 0 } : { x: 0, y: offset });
      };
      const cancel = () => { finish(); returnToSource(); };
      const renderDrag = () => {
        frame = undefined;
        if (!geometry) return;
        const pixels = geometry.horizontal ? point.x - clientX : point.y - clientY;
        const next = pixels / geometry.scale;
        if (next !== offset) container.style.setProperty("--navigation-drag-offset", `${next}px`);
        offset = next;
        const nextOverExternal = isOverExternalTarget(externalTargetRef.current, sourceId, point);
        if (nextOverExternal !== overExternal) {
          overExternal = nextOverExternal;
          notifyExternal(true, overExternal);
        }
        setDrop(overExternal ? undefined : findDrop(geometry, point));
      };
      const pointerMove = (next: PointerEvent) => {
        if (next.pointerId !== pointerId) return;
        point = { x: next.clientX, y: next.clientY };
        const distance = Math.hypot(point.x - clientX, point.y - clientY);
        if (!geometry) {
          if (distance >= movementSlop) suppressClick.current = true;
          if (distance >= holdSlop) finish();
          return;
        }
        if (container.getAttribute("data-navigation-dragging") === "ready") {
          if (distance < movementSlop) return;
          container.setAttribute("data-navigation-dragging", "moving");
        }
        next.preventDefault();
        frame ??= window.requestAnimationFrame(renderDrag);
      };
      const pointerUp = (next: PointerEvent) => {
        if (next.pointerId !== pointerId) return;
        const moving = Boolean(geometry && container.getAttribute("data-navigation-dragging") === "moving");
        const releasePoint = { x: next.clientX, y: next.clientY };
        const droppedOnExternal = moving && isOverExternalTarget(externalTargetRef.current, sourceId, releasePoint);
        const destination = moving && !droppedOnExternal && geometry ? findDrop(geometry, releasePoint) : undefined;
        const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
        finish();
        if (droppedOnExternal) {
          externalTargetRef.current?.onDrop(sourceId, label);
          return;
        }
        if (destination && geometry && move(container, button, destination, {
          button, scale: geometry.scale,
          origin: { x: geometry.source.left + (geometry.horizontal ? offset * geometry.scale : 0), y: geometry.source.top + (geometry.horizontal ? 0 : offset * geometry.scale) },
        })) return;
        returnToSource();
      };
      const pointerCancel = (next: PointerEvent) => { if (next.pointerId === pointerId) cancel(); };
      const onCaptureLost = (next: PointerEvent) => { if (next.target === container) pointerCancel(next); };
      const onEscape = (next: KeyboardEvent) => {
        if (next.key !== "Escape") return;
        if (geometry) {
          next.preventDefault();
          next.stopPropagation();
        }
        cancel();
      };
      const timer = window.setTimeout(() => {
        if (!container.contains(button)) { finish(); return; }
        geometry = measureDrag(container, button, axis);
        if (!geometry) { finish(); return; }
        suppressClick.current = true;
        try { container.setPointerCapture?.(pointerId); } catch { finish(); return; }
        container.setAttribute("data-navigation-dragging", "ready");
        button.setAttribute("data-navigation-drag-source", "");
        notifyExternal(true, false);
      }, holdMs);
      cancelPress.current = finish;
      window.addEventListener("pointermove", pointerMove, true);
      window.addEventListener("pointerup", pointerUp, true);
      window.addEventListener("pointercancel", pointerCancel, true);
      window.addEventListener("blur", cancel);
      window.addEventListener("resize", cancel);
      window.addEventListener("scroll", cancel, true);
      window.addEventListener("keydown", onEscape, true);
      container.addEventListener("lostpointercapture", onCaptureLost);
    },
    onClickCapture(event) {
      if (!suppressClick.current || event.detail === 0) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
    onKeyDownCapture(event) {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "z" && undoLatest.current?.()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!event.altKey || !event.shiftKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
      const horizontal = axis === "horizontal";
      const forward = event.key === (horizontal ? "ArrowRight" : "ArrowDown");
      if (!forward && event.key !== (horizontal ? "ArrowLeft" : "ArrowUp")) return;
      const container = event.currentTarget;
      const items = buttons(container);
      const current = items.findIndex((item) => item === event.target);
      if (current < 0) return;
      event.preventDefault();
      event.stopPropagation();
      const after = forward !== rightToLeft(container, axis);
      const target = items[current + (after ? 1 : -1)];
      if (target) move(container, items[current], { item: target, after });
    },
  } : undefined;

  return { order, reorderProps };
}
