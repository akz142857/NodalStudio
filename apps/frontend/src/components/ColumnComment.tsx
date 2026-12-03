import { useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { anchorMoved, appUiScale, placeViewportMenu } from "./popup-layout";
import "./column-comment.css";

export function ColumnComment({ id, anchor, text, onDismiss }: {
  id: string; anchor: HTMLElement; text: string; onDismiss: () => void;
}) {
  const tip = useRef<HTMLDivElement>(null);
  const anchorBounds = useRef<DOMRect>(undefined);
  useLayoutEffect(() => {
    const element = tip.current;
    if (!element) return;
    const bounds = anchor.getBoundingClientRect();
    anchorBounds.current = bounds;
    const scale = appUiScale();
    const gap = 6 * scale;
    placeViewportMenu(element, { x: bounds.left, y: bounds.bottom + gap, above: bounds.top - gap, inset: 6 }, scale);
  }, [anchor, text]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") onDismiss(); };
    const scroll = () => { if (anchorBounds.current && anchorMoved(anchor, anchorBounds.current)) onDismiss(); };
    window.addEventListener("keydown", escape);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", onDismiss);
    return () => {
      window.removeEventListener("keydown", escape);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", onDismiss);
    };
  }, [anchor, onDismiss]);
  return createPortal(<div ref={tip} id={id} className="data-column-comment" role="tooltip">{text}</div>, document.body);
}
