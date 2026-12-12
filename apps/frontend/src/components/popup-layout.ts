import type { KeyboardEvent } from "react";

/** Body zoom converts layout CSS pixels to viewport coordinates. */
export function appUiScale() {
  return Number.parseFloat(getComputedStyle(document.body).zoom) || 1;
}

export function anchorMoved(anchor: HTMLElement, previous: DOMRectReadOnly) {
  const { left, top } = anchor.getBoundingClientRect();
  return !anchor.isConnected || left !== previous.left || top !== previous.top;
}

export function placeViewportMenu(menu: HTMLElement, { x, y, inset, alignRight = false, above }: {
  x: number; y: number; inset: number; alignRight?: boolean; above?: number;
}, scale = appUiScale()) {
  const margin = inset * scale;
  const viewportRight = window.innerWidth - margin;
  const viewportBottom = window.innerHeight - margin;
  menu.style.maxHeight = `${Math.max(0, window.innerHeight / scale - 2 * inset)}px`;
  let bounds = menu.getBoundingClientRect();
  let top = y;
  if (above !== undefined) {
    const spaceBelow = Math.max(0, viewportBottom - y);
    const spaceAbove = Math.max(0, above - margin);
    const upward = bounds.height > spaceBelow && spaceAbove > spaceBelow;
    const available = upward ? spaceAbove : spaceBelow;
    if (bounds.height > available) {
      menu.style.maxHeight = `${available / scale}px`;
      bounds = menu.getBoundingClientRect();
    }
    if (upward) top = above - bounds.height;
  }
  const { width, height } = bounds;
  const left = alignRight ? x - width : x;
  menu.style.left = `${Math.max(margin, Math.min(left, viewportRight - width)) / scale}px`;
  menu.style.top = `${Math.max(margin, Math.min(top, viewportBottom - height)) / scale}px`;
}

/** Reveal an item inside its own list without scrolling the workspace. */
export function revealListItem(list: HTMLElement | null, item: Element | null | undefined) {
  if (!list || !item) return;
  const scale = appUiScale();
  const top = list.getBoundingClientRect().top + list.clientTop * scale;
  const bottom = top + list.clientHeight * scale;
  const bounds = item.getBoundingClientRect();
  if (bounds.top < top || bounds.height > bottom - top) list.scrollTop += (bounds.top - top) / scale;
  else if (bounds.bottom > bottom) list.scrollTop += (bounds.bottom - bottom) / scale;
}

export function focusMenuItem(list: HTMLElement | null, item: HTMLElement | undefined) {
  if (!item) return;
  item.focus({ preventScroll: true });
  if (list !== item && list?.contains(item)) revealListItem(list, item);
}

export function handleMenuNavigation(event: KeyboardEvent<HTMLElement>) {
  const { currentTarget, key } = event;
  if (event.nativeEvent.isComposing || !["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
  event.preventDefault();
  const items = Array.from(currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));
  if (!items.length) return;
  const index = items.findIndex((item) => item === document.activeElement);
  const next = key === "Home" || (index < 0 && key === "ArrowDown") ? 0
    : key === "End" || index < 0 ? items.length - 1
      : (index + (key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
  focusMenuItem(currentTarget, items[next]);
}

/** Position a connected submenu in viewport coordinates even under body zoom. */
export function placeSubmenu(menu: HTMLElement, parent: HTMLElement, trigger: HTMLElement, inset: number) {
  const row = trigger.getBoundingClientRect();
  const root = parent.getBoundingClientRect();
  const bounds = menu.getBoundingClientRect();
  const first = menu.querySelector<HTMLElement>('button:not(:disabled)')?.getBoundingClientRect();
  const scale = appUiScale();
  const spaceRight = window.innerWidth - root.right;
  const needed = bounds.width + (inset - 1) * scale;
  const openLeft = getComputedStyle(trigger).direction === "rtl"
    ? root.left >= needed || root.left > spaceRight
    : spaceRight < needed && root.left > spaceRight;
  const y = first ? row.top + (row.height - first.height) / 2 - (first.top - bounds.top) : row.top;
  placeViewportMenu(menu, { x: openLeft ? root.left + scale : root.right - scale, y, alignRight: openLeft, inset }, scale);
  return row;
}

export function restoreMenuFocus(origin?: HTMLElement) {
  if (origin?.isConnected && !origin.closest("[hidden], [inert], :disabled, [aria-hidden=true]")) {
    origin.focus({ preventScroll: true });
  }
}
