import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import "./code-panel-divider.css";

export function CodePanelDivider({ orientation, panelId, label, size, min, max, ratio, growToward = "start", showTooltip = true, onResize, onResizeCommit }: {
  orientation: "horizontal" | "vertical";
  panelId: string;
  label: string;
  size: number;
  min: number;
  max: number;
  ratio?: number;
  growToward?: "start" | "end";
  showTooltip?: boolean;
  onResize: (size: number) => void;
  onResizeCommit?: (size: number) => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; start: number; size: number; scale: number; frame: number; pending?: number } | undefined>(undefined);
  const vertical = orientation === "vertical";
  const direction = growToward === "end" ? 1 : -1;
  const [available, setAvailable] = useState<number>();
  const upper = Math.min(max, available ?? max);
  const lower = Math.min(min, upper);
  const panelSize = Math.min(size, upper);
  const clamp = (value: number) => Math.min(upper, Math.max(lower, Math.round(value)));
  const resize = (value: number) => {
    const next = clamp(value);
    onResize(next);
    onResizeCommit?.(next);
  };
  const accessibleLabel = t("navigation.resize", { value0: label });

  useLayoutEffect(() => {
    const parent = ref.current?.parentElement;
    if (!parent || ratio === undefined) return;
    const measure = () => {
      const extent = vertical ? parent.clientWidth : parent.clientHeight;
      setAvailable(extent > 0 ? Math.floor(extent * ratio) : undefined);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [vertical, ratio]);

  useLayoutEffect(() => () => {
    if (drag.current?.frame) cancelAnimationFrame(drag.current.frame);
  }, []);

  return <div ref={ref} className={vertical ? "code-panel-divider vertical-panel-resizer" : "code-panel-divider"} role="separator" tabIndex={0}
    aria-label={accessibleLabel} aria-controls={panelId} aria-orientation={orientation}
    aria-valuemin={lower} aria-valuemax={upper} aria-valuenow={panelSize} title={showTooltip ? accessibleLabel : undefined}
    onPointerDown={(event) => {
      if (event.button !== 0 || event.isPrimary === false) return;
      const handle = event.currentTarget;
      const rect = handle.getBoundingClientRect();
      const scale = (vertical ? rect.width / handle.offsetWidth : rect.height / handle.offsetHeight) || 1;
      handle.setPointerCapture(event.pointerId);
      handle.dataset.resizing = "true";
      drag.current = { id: event.pointerId, start: vertical ? event.clientX : event.clientY, size: panelSize, scale, frame: 0 };
    }}
    onPointerMove={(event) => {
      const active = drag.current;
      if (active?.id !== event.pointerId) return;
      const coordinate = vertical ? event.clientX : event.clientY;
      active.pending = clamp(active.size + direction * (coordinate - active.start) / active.scale);
      if (!active.frame) {
        active.frame = requestAnimationFrame(() => {
          active.frame = 0;
          if (active.pending !== undefined) onResize(active.pending);
        });
      }
    }}
    onLostPointerCapture={(event) => {
      const active = drag.current;
      if (active?.id !== event.pointerId) return;
      if (active.frame) cancelAnimationFrame(active.frame);
      if (active.pending !== undefined) resize(active.pending);
      drag.current = undefined;
      delete event.currentTarget.dataset.resizing;
    }}
    onKeyDown={(event) => {
      const { key } = event;
      const backward = vertical ? "ArrowLeft" : "ArrowUp";
      const forward = vertical ? "ArrowRight" : "ArrowDown";
      const increase = direction > 0 ? forward : backward;
      const decrease = direction > 0 ? backward : forward;
      if (key !== "Home" && key !== "End" && key !== increase && key !== decrease) return;
      event.preventDefault();
      resize(key === "Home" ? lower : key === "End" ? upper : panelSize + (key === increase ? 16 : -16));
    }} />;
}
