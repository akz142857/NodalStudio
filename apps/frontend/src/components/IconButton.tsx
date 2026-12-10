import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentPropsWithRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ActionIcon, type ActionIconName } from "./ActionIcon";
import { appUiScale, placeViewportMenu } from "./popup-layout";

interface IconButtonProps extends Omit<ComponentPropsWithRef<"button">, "children" | "title" | "aria-label"> {
  label: string;
  description?: string;
  floatingTooltip?: string;
  icon: ActionIconName;
  iconFilled?: boolean;
  busy?: boolean;
  children?: ReactNode;
}

/** A named action with a tooltip for both pointer and keyboard users, including when disabled. */
export function IconButton({ label, description, floatingTooltip, icon, iconFilled, busy = false, className = "", children, onFocus, onBlur, onKeyDown, onClick, ...props }: IconButtonProps) {
  const tooltipId = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showTooltip = (hovered || focused) && !dismissed;

  function cancelHover() {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
  }

  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  useEffect(() => {
    if (!showTooltip) return;
    const dismiss = (event: KeyboardEvent) => { if (event.key === "Escape") setDismissed(true); };
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [showTooltip]);
  useLayoutEffect(() => {
    if (!showTooltip || !floatingTooltip || !anchor.current || !tooltip.current) return;
    const scale = appUiScale();
    const bounds = anchor.current.getBoundingClientRect();
    const alignRight = getComputedStyle(anchor.current).direction !== "rtl";
    placeViewportMenu(tooltip.current, {
      x: alignRight ? bounds.right : bounds.left,
      y: bounds.bottom + 4 * scale,
      above: bounds.top - 4 * scale,
      inset: 6,
      alignRight,
    }, scale);
    const dismiss = () => setDismissed(true);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [showTooltip, floatingTooltip]);

  const hint = <span ref={tooltip} id={tooltipId} className="icon-action-tooltip" data-floating={Boolean(floatingTooltip) || undefined}
    role="tooltip" hidden={!showTooltip}>
    <strong>{floatingTooltip ?? label}</strong>{description ? <> <span>{description}</span></> : null}
  </span>;
  return <span ref={anchor} className="icon-action" onPointerEnter={() => {
    cancelHover();
    setDismissed(false);
    hoverTimer.current = setTimeout(() => setHovered(true), 400);
  }} onPointerLeave={() => { cancelHover(); setHovered(false); }}>
    <button {...props} type={props.type ?? "button"} className={`icon-button ${className}`}
      aria-label={label} aria-describedby={showTooltip ? tooltipId : undefined}
      aria-busy={busy || props["aria-busy"] || undefined}
      data-busy={busy ? "true" : undefined}
      onFocus={(event) => { cancelHover(); setFocused(true); setDismissed(false); onFocus?.(event); }}
      onBlur={(event) => { setFocused(false); onBlur?.(event); }}
      onKeyDown={(event) => { if (event.key === "Escape") setDismissed(true); onKeyDown?.(event); }}
      onClick={(event) => { cancelHover(); onClick?.(event); setDismissed(true); }}>
      {busy ? <span className="ds-icon-spinner" aria-hidden="true" /> : <ActionIcon name={icon} filled={iconFilled} />}{children}
    </button>
    {floatingTooltip ? showTooltip && createPortal(hint, document.body) : hint}
  </span>;
}
