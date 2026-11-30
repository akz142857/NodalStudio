import { useI18n } from "../i18n";
import { ActionIcon, type ActionIconName } from "./ActionIcon";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { appUiScale, focusMenuItem } from "./popup-layout";

/** A small, keyboard-accessible disclosure, constrained to its diagram toolbar. */
export function DiagramToolbarMenu({ label, title, disabled, children, icon, closeOnAction = false, inline = false }: { label: string; title?: string; disabled?: boolean; children: ReactNode; icon?: ActionIconName; closeOnAction?: boolean; inline?: boolean }) {
  const { t: bt } = useI18n();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null); const popup = useRef<HTMLDivElement>(null); const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const anchor = root.current;
    const menu = popup.current;
    const toolbar = anchor?.closest(".model-workspace-header, .diagram-toolbar");
    if (inline || !open || !anchor || !menu || !toolbar) return;
    const workspace = anchor.closest(".schema-canvas-workspace");
    const update = () => {
      const scale = appUiScale();
      const gutter = 6 * scale;
      const rect = anchor.getBoundingClientRect();
      const bounds = toolbar.getBoundingClientRect();
      const leftEdge = Math.max(0, bounds.left) + gutter;
      const rightEdge = Math.min(window.innerWidth, bounds.right) - gutter;
      menu.style.maxWidth = `${Math.max(0, rightEdge - leftEdge) / scale}px`;
      const left = Math.max(leftEdge, Math.min(rect.left, rightEdge - menu.getBoundingClientRect().width));
      menu.style.left = `${(left - rect.left) / scale}px`;
      const below = Math.min(workspace?.getBoundingClientRect().bottom ?? window.innerHeight, window.innerHeight) - rect.bottom - 2 * gutter;
      const above = rect.top - Math.max(0, workspace?.getBoundingClientRect().top ?? 0) - 2 * gutter;
      const upward = below < 100 * scale && above > below;
      menu.style.top = upward ? "auto" : "";
      menu.style.bottom = upward ? "calc(100% + 6px)" : "";
      menu.style.maxHeight = `${Math.max(0, upward ? above : below) / scale}px`;
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(anchor);
    observer?.observe(toolbar);
    if (workspace) observer?.observe(workspace);
    return () => observer?.disconnect();
  }, [disabled, inline, open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); setOpen(false); trigger.current?.focus({ preventScroll: true }); } };
    const close = () => setOpen(false);
    document.addEventListener("pointerdown", outside); if (!inline) document.addEventListener("keydown", escape); window.addEventListener("resize", close);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); window.removeEventListener("resize", close); };
  }, [open, inline]);
  return <div className={`diagram-toolbar-menu${inline ? " diagram-toolbar-inline" : ""}`} ref={root} onKeyDown={(event) => { if (inline && open && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus({ preventScroll: true }); } }} onBlur={(event) => { if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button ref={trigger} type="button" title={title} disabled={disabled} aria-expanded={open && !disabled} aria-label={label} aria-controls={id} onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); requestAnimationFrame(() => {
      const menu = popup.current;
      const first = menu?.querySelector<HTMLElement>("button:not(:disabled), select:not(:disabled)");
      if (inline) first?.focus();
      else focusMenuItem(menu, first ?? undefined);
    }); } }} onClick={() => setOpen((value) => !value)}>{icon ? <ActionIcon name={icon} /> : <>{label} <span aria-hidden="true">▾</span></>}</button>
    {open && !disabled ? <div className="diagram-toolbar-popover" id={id} ref={popup} role="group" aria-label={bt("business.actions", { value0: label })} onClick={(event) => { if (closeOnAction && event.target instanceof Element && event.target.closest("button:not(:disabled)")) { setOpen(false); trigger.current?.focus({ preventScroll: true }); } }} onKeyDown={(event) => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.target instanceof HTMLSelectElement || event.target instanceof HTMLInputElement) return;
      const items = [...(popup.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
      if (!items.length) return;
      event.preventDefault();
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
      if (inline) next?.focus();
      else focusMenuItem(event.currentTarget, next);
    }}>{children}</div> : null}
  </div>;
}
