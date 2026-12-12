import { isKeyboardComposing } from "./keyboard-composition";
import { useI18n } from "../i18n";
import { Fragment, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { WorkspaceVisibleContext } from "../design-system/workspace-visibility";
import { anchorMoved, appUiScale, focusMenuItem, placeViewportMenu } from "./popup-layout";

type MenuItem = {
  id?: string;
  label: string;
  disabled?: boolean;
  danger?: boolean;
  description?: string;
  separatorBefore?: boolean;
  checked?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
  checkbox?: boolean;
  run: () => void;
};
export type SchemaObjectMenuAction = MenuItem | {
  label: string;
  disabled?: boolean;
  separatorBefore?: boolean;
  children: MenuItem[];
  className?: string;
};
type MenuPosition =
  | { x: number; y: number; anchor?: never }
  | { anchor: HTMLElement; x?: never; y?: never };

function items(menu: HTMLElement | null) {
  return Array.from(menu?.querySelectorAll<HTMLButtonElement>(
    ':is([role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]):not(:disabled)',
  ) ?? []);
}

type Props = MenuPosition & {
  name: string; actions: SchemaObjectMenuAction[]; onClose: (restoreFocus: boolean) => void;
  showName?: boolean; className?: string; align?: "start" | "end";
  portalHost?: HTMLElement;
  origin?: HTMLElement;
};

/** Object actions live outside the scrolling sidebar; all coordinates respect UI zoom. */
export function SchemaObjectMenu(props: Props) {
  const visible = useContext(WorkspaceVisibleContext);
  return visible ? <ObjectMenuSurface {...props} /> : null;
}

function ObjectMenuSurface({ x = 0, y = 0, anchor, origin, name, actions, onClose, showName = true, className, align = "end", portalHost }: Props) {
  const { t: bt } = useI18n();
  const surface = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const sub = useRef<HTMLDivElement>(null);
  const originBounds = useRef<DOMRect>(undefined);
  const submenuBounds = useRef<DOMRect>(undefined);
  const closeTimer = useRef<number>(undefined);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const [submenu, setSubmenu] = useState<{ label: string; trigger: HTMLButtonElement; focus: boolean }>();
  const current = actions.find((action) => action.label === submenu?.label);
  useLayoutEffect(() => {
    const menu = root.current;
    if (!menu) return;
    const scale = appUiScale();
    const rect = (anchor ?? origin)?.getBoundingClientRect();
    originBounds.current = rect;
    if (anchor && rect) {
      const gap = 4 * scale;
      const alignRight = (align === "end") === (getComputedStyle(anchor).direction !== "rtl");
      placeViewportMenu(menu, { x: alignRight ? rect.right : rect.left, y: rect.bottom + gap, inset: 6,
        alignRight, above: rect.top - gap }, scale);
    } else placeViewportMenu(menu, { x, y, inset: 6 }, scale);
    focusMenuItem(menu, items(menu)[0] ?? menu);
  }, [align, anchor, name, origin, x, y]);
  useLayoutEffect(() => {
    const menu = sub.current;
    if (!menu || !submenu || !root.current) return;
    const trigger = submenu.trigger.getBoundingClientRect();
    submenuBounds.current = trigger;
    const parent = root.current.getBoundingClientRect();
    const bounds = menu.getBoundingClientRect();
    const entries = items(menu);
    const first = entries[0]?.getBoundingClientRect();
    const scale = appUiScale();
    const spaceRight = window.innerWidth - parent.right;
    const spaceLeft = parent.left;
    const needed = bounds.width + 5 * scale;
    const rtl = getComputedStyle(submenu.trigger).direction === "rtl";
    const openLeft = rtl ? spaceLeft >= needed || spaceLeft > spaceRight
      : spaceRight < needed && spaceLeft > spaceRight;
    // Align the first choice with the parent row and keep the menu edges connected.
    const top = first ? trigger.top + (trigger.height - first.height) / 2 - (first.top - bounds.top) : trigger.top;
    placeViewportMenu(menu, { x: openLeft ? parent.left + scale : parent.right - scale, y: top, alignRight: openLeft, inset: 6 }, scale);
    if (submenu.focus) {
      const selected = entries.find((entry) => entry.getAttribute("aria-checked") === "true");
      focusMenuItem(menu, selected ?? entries[0] ?? menu);
    }
  }, [submenu]);
  useEffect(() => () => window.clearTimeout(closeTimer.current), []);
  useEffect(() => {
    const contains = (target: EventTarget | null) => target instanceof Node && surface.current?.contains(target);
    const outside = (event: PointerEvent) => {
      if (!contains(event.target) && !(event.target instanceof Node && anchor?.contains(event.target))) onClose(false);
    };
    const dismiss = () => onClose(false);
    const scroll = (event: Event) => {
      if (contains(event.target)) {
        if (event.target === root.current && submenu && submenuBounds.current && anchorMoved(submenu.trigger, submenuBounds.current)) {
          if (sub.current?.contains(document.activeElement)) root.current?.focus({ preventScroll: true });
          setSubmenu(undefined);
        }
        return;
      }
      const invoker = anchor ?? origin;
      if (!invoker || (originBounds.current && anchorMoved(invoker, originBounds.current))) dismiss();
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", scroll, true);
    return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("resize", dismiss); window.removeEventListener("scroll", scroll, true); };
  }, [anchor, onClose, origin, submenu]);
  function navigate(event: KeyboardEvent<HTMLDivElement>, inSubmenu = false) {
    if (event.defaultPrevented || isKeyboardComposing(event.nativeEvent)) return;
    const enabled = items(event.currentTarget);
    const index = enabled.indexOf(document.activeElement as HTMLButtonElement);
    const active = enabled[index];
    const key = event.key;
    if (key === "Tab") {
      onClose(true);
      // Resume at the invoker and let the browser advance to the next control.
      event.stopPropagation();
      return;
    }
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const openKey = rtl ? "ArrowLeft" : "ArrowRight";
    const backKey = rtl ? "ArrowRight" : "ArrowLeft";
    window.clearTimeout(closeTimer.current);
    if (inSubmenu && (key === "Escape" || key === backKey)) {
      focusMenuItem(root.current, submenu?.trigger);
      setSubmenu(undefined);
    } else if (key === "Escape") {
      onClose(true);
    } else if (key === openKey && !inSubmenu && active?.dataset.submenu) {
      setSubmenu({ label: active.dataset.submenu, trigger: active, focus: true });
    } else if ((key === "Enter" || key === " ") && active) {
      active.click();
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) {
      const next = key === "Home" ? 0 : key === "End" ? enabled.length - 1
        : (index + (key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length;
      focusMenuItem(event.currentTarget, enabled[next]);
      if (!inSubmenu) setSubmenu(undefined);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function renderActions(entries: SchemaObjectMenuAction[], inSubmenu = false) {
    return entries.map((action) => <Fragment key={("id" in action ? action.id : undefined) ?? action.label}>
      {action.separatorBefore ? <hr role="separator" /> : null}
      {"children" in action ? <button type="button" role="menuitem" disabled={action.disabled} aria-haspopup="menu"
        aria-expanded={submenu?.label === action.label} data-submenu={action.label}
        onClick={(event) => {
          window.clearTimeout(closeTimer.current);
          setSubmenu({ label: action.label, trigger: event.currentTarget, focus: true });
        }}
        onPointerEnter={(event) => {
          if (action.disabled || event.pointerType === "touch") return;
          window.clearTimeout(closeTimer.current);
          if (submenu?.label !== action.label) setSubmenu({ label: action.label, trigger: event.currentTarget, focus: false });
        }}><span className="schema-menu-label">{action.label}</span><span className="schema-menu-chevron" aria-hidden="true">›</span></button>
        : <button type="button" role={action.checked === undefined ? "menuitem" : action.checkbox ? "menuitemcheckbox" : "menuitemradio"}
          aria-checked={action.checked} disabled={action.disabled} data-danger={action.danger ? "true" : undefined}
          aria-description={action.description} title={action.description}
          onPointerEnter={() => {
            if (inSubmenu || !submenu || sub.current?.contains(document.activeElement)) return;
            // Give the pointer time to cross a sibling row on its way to the submenu.
            window.clearTimeout(closeTimer.current);
            closeTimer.current = window.setTimeout(() => setSubmenu(undefined), 220);
          }}
          onClick={() => { onClose(true); action.run(); }}>
          {action.checked !== undefined && !(action.checkbox && action.leading)
            && <span className="schema-menu-check" aria-hidden="true">{action.checked ? "✓" : ""}</span>}
          {action.leading && <span className="schema-menu-leading" aria-hidden="true">{action.leading}</span>}
          <span className="schema-menu-label">{action.label}</span>
          {action.trailing}
          {action.checked !== undefined && action.checkbox && action.leading
            && <span className="schema-menu-check" aria-hidden="true">{action.checked ? "✓" : ""}</span>}
        </button>}
    </Fragment>);
  }

  function syncPointerFocus(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === "touch") return;
    const prev = lastPointerRef.current;
    if (prev && prev.x === event.clientX && prev.y === event.clientY) return;
    lastPointerRef.current = { x: event.clientX, y: event.clientY };
    if (event.currentTarget === root.current && sub.current?.contains(document.activeElement)) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== event.currentTarget && event.currentTarget.contains(active)) {
      event.currentTarget.focus({ preventScroll: true });
    }
  }

  return createPortal(<div ref={surface} className="schema-menu-surface" onClick={(event) => event.stopPropagation()} onContextMenu={(event) => event.preventDefault()}>
    <div ref={root} className={className ? `schema-object-menu ds-menu-surface ${className}` : "schema-object-menu ds-menu-surface"} role="menu" tabIndex={-1} aria-label={bt("business.actionsForDetail", { value0: name })}
      style={{ left: x, top: y }} onPointerMove={syncPointerFocus} onKeyDown={(event) => navigate(event)}>
      {showName && <p>{name}</p>}{renderActions(actions)}
    </div>
    {current && "children" in current ? <div ref={sub} className={current.className ? `schema-object-menu ds-menu-surface ${current.className}` : "schema-object-menu ds-menu-surface"}
      role="menu" tabIndex={-1} aria-label={current.label}
      onPointerEnter={() => window.clearTimeout(closeTimer.current)}
      onPointerMove={syncPointerFocus}
      onKeyDown={(event) => navigate(event, true)}>{renderActions(current.children, true)}</div> : null}
  </div>, portalHost ?? document.body);
}
