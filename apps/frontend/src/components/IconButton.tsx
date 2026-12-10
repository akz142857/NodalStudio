import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentPropsWithRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ActionIcon, type ActionIconName } from "./ActionIcon";
import { anchorMoved, appUiScale, placeViewportMenu } from "./popup-layout";

interface IconButtonProps extends Omit<ComponentPropsWithRef<"button">, "children" | "title" | "aria-label"> {
  label: string;
  description?: string;
  floatingTooltip?: string;
  icon: ActionIconName;
  iconFilled?: boolean;
  busy?: boolean;
  children?: ReactNode;
}

let dismissActiveTooltip: (() => void) | undefined;

function tooltipHost(anchor: HTMLElement) {
  if (anchor.closest("[data-navigation-dragging]") || getComputedStyle(anchor).getPropertyValue("--icon-tooltip-placement").trim() === "none") return;
  return anchor.closest("dialog[open]") ?? document.body;
}

function placeTooltip(tip: HTMLElement, anchor: HTMLElement, bounds: DOMRect) {
  const scale = appUiScale();
  const gap = 5 * scale;
  const inset = 6;
  const style = getComputedStyle(anchor);
  const placement = style.getPropertyValue("--icon-tooltip-placement").trim();
  const rtl = style.direction === "rtl";

  if (placement === "side") {
    const width = tip.getBoundingClientRect().width;
    const leftSpace = bounds.left - gap - inset * scale;
    const rightSpace = window.innerWidth - bounds.right - gap - inset * scale;
    const openLeft = rtl ? leftSpace >= width || leftSpace > rightSpace : rightSpace < width && leftSpace > rightSpace;
    placeViewportMenu(tip, { x: openLeft ? bounds.left - gap : bounds.right + gap, y: bounds.top, alignRight: openLeft, inset }, scale);
    tip.dataset.side = openLeft ? "left" : "right";
    return;
  }

  const alignRight = !rtl;
  const height = placement === "above" ? tip.getBoundingClientRect().height : 0;
  const above = bounds.top - gap;
  const preferAbove = placement === "above" && above - inset * scale >= height;
  placeViewportMenu(tip, {
    x: alignRight ? bounds.right : bounds.left,
    y: preferAbove ? above - height : bounds.bottom + gap,
    above: preferAbove ? undefined : above,
    inset,
    alignRight,
  }, scale);
  tip.dataset.side = Number.parseFloat(tip.style.top) * scale < bounds.top ? "top" : "bottom";
}

/** A named action with a tooltip for both pointer and keyboard users, including when disabled. */
export function IconButton({ label, description, floatingTooltip, icon, iconFilled, busy = false, className = "", children, onFocus, onBlur, onKeyDown, onClick, ...props }: IconButtonProps) {
  const tooltipId = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [host, setHost] = useState<Element>();
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showTooltip = Boolean(host) && (hovered || focused) && !dismissed;

  function cancelHover() {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
  }

  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  useLayoutEffect(() => {
    const trigger = anchor.current;
    const tip = tooltip.current;
    if (!showTooltip || !trigger || !tip) return;
    const bounds = trigger.getBoundingClientRect();
    placeTooltip(tip, trigger, bounds);

    const dismiss = () => setDismissed(true);
    dismissActiveTooltip?.();
    dismissActiveTooltip = dismiss;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) dismiss();
    };
    const scroll = () => { if (anchorMoved(trigger, bounds)) dismiss(); };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      if (dismissActiveTooltip === dismiss) dismissActiveTooltip = undefined;
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [showTooltip, host, label, description, floatingTooltip]);

  const describedBy = [props["aria-describedby"], showTooltip ? tooltipId : undefined].filter(Boolean).join(" ") || undefined;
  return <span ref={anchor} className="icon-action" onPointerDownCapture={cancelHover} onPointerEnter={(event) => {
    const trigger = event.currentTarget;
    if (event.pointerType === "touch" || !(event.target instanceof Node) || !trigger.contains(event.target)) return;
    cancelHover();
    hoverTimer.current = setTimeout(() => {
      const target = tooltipHost(trigger);
      if (!target) return;
      setHost(target);
      setHovered(true);
      setDismissed(false);
    }, 400);
  }} onPointerLeave={(event) => {
    cancelHover();
    if (event.relatedTarget instanceof Node && tooltip.current?.contains(event.relatedTarget)) return;
    setHovered(false);
  }}>
    <button {...props} type={props.type ?? "button"} className={`icon-button ${className}`}
      aria-label={label} aria-describedby={describedBy}
      aria-busy={busy || props["aria-busy"] || undefined}
      data-busy={busy ? "true" : undefined}
      onFocus={(event) => {
        cancelHover();
        const target = tooltipHost(event.currentTarget);
        setHost(target);
        setFocused(Boolean(target));
        setDismissed(false);
        onFocus?.(event);
      }}
      onBlur={(event) => { setFocused(false); onBlur?.(event); }}
      onKeyDown={(event) => { if (event.key === "Escape") setDismissed(true); onKeyDown?.(event); }}
      onClick={(event) => { cancelHover(); onClick?.(event); setDismissed(true); }}>
      {busy ? <span className="ds-icon-spinner" aria-hidden="true" /> : <ActionIcon name={icon} filled={iconFilled} />}{children}
    </button>
    {showTooltip && host && createPortal(<span ref={tooltip} id={tooltipId} className="icon-action-tooltip" role="tooltip"
      onPointerLeave={(event) => {
        if (event.relatedTarget instanceof Node && anchor.current?.contains(event.relatedTarget)) return;
        setHovered(false);
      }}>
      <strong>{floatingTooltip ?? label}</strong>{description ? <> <span>{description}</span></> : null}
    </span>, host)}
  </span>;
}
