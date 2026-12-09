import { useI18n } from "../i18n";
import { useCallback, useEffect, useRef, type KeyboardEvent, type Ref } from "react";
import { ActionIcon } from "./ActionIcon";
import { appUiScale } from "./popup-layout";

export type SidebarSide = "left" | "right";

type SidebarRailProps = {
  side: SidebarSide;
  expanded: boolean;
  width: number;
  minWidth: number;
  maxWidth: number;
  label?: string;
  controls?: string;
  onResize: (width: number) => void;
  onToggle?: () => void;
};

type HeaderSidebarToggleProps = Pick<SidebarRailProps, "side" | "expanded"> & {
  onToggle: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  controls?: string;
  label?: string;
};

const KEYBOARD_STEP = 16;
const COLLAPSE_THRESHOLD = 72;
const REVEAL_THRESHOLD = 32;

type SidebarDrag = {
  handle: HTMLDivElement;
  startX: number;
  startWidth: number;
  pointerId: number;
  scale: number;
  startedExpanded: boolean;
  toggled: boolean;
};

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function HeaderSidebarToggle({
  side,
  expanded,
  onToggle,
  buttonRef,
  controls,
  label,
}: HeaderSidebarToggleProps) {
  const { t } = useI18n();

  const panelName = side === "left" ? t("navigation.leftSidebar") : t("navigation.rightInspector");

  return (
    <button
      ref={buttonRef}
      type="button"
      className={`header-sidebar-toggle header-sidebar-toggle-${side}`}
      aria-label={label ?? t(expanded ? "navigation.sidebar.collapse" : "navigation.sidebar.expand", { panel: panelName })}
      aria-expanded={expanded}
      aria-controls={controls}
      title={label ?? t(expanded ? "navigation.sidebar.hide" : "navigation.sidebar.show", { panel: panelName })}
      onClick={onToggle}
    >
      <ActionIcon name={side === "left" ? "sidebarLeft" : "sidebarRight"} />
    </button>
  );
}

export function SidebarRail({
  side,
  expanded,
  width,
  minWidth,
  maxWidth,
  label,
  controls,
  onResize,
  onToggle,
}: SidebarRailProps) {
  const { t } = useI18n();

  const drag = useRef<SidebarDrag | undefined>(undefined);
  const onResizeRef = useRef(onResize);
  const onToggleRef = useRef(onToggle);
  const finishDrag = useCallback(() => {
    const active = drag.current;
    if (!active) return;
    drag.current = undefined;
    delete active.handle.dataset.resizing;
    if (active.handle.hasPointerCapture?.(active.pointerId)) {
      active.handle.releasePointerCapture(active.pointerId);
    }
    document.body.classList.remove("is-resizing-sidebar");
  }, []);

  useEffect(() => {
    onResizeRef.current = onResize;
    onToggleRef.current = onToggle;
  }, [onResize, onToggle]);

  useEffect(() => {
    function move(event: PointerEvent) {
      if (!drag.current || event.pointerId !== drag.current.pointerId) return;
      const currentDrag = drag.current;
      const rawDelta = (event.clientX - currentDrag.startX) / currentDrag.scale;
      const delta = side === "left" ? rawDelta : -rawDelta;
      const nextWidth = currentDrag.startWidth + delta;

      if (currentDrag.startedExpanded) {
        if (onToggleRef.current && nextWidth <= COLLAPSE_THRESHOLD && !currentDrag.toggled) {
          currentDrag.toggled = true;
          onToggleRef.current();
          return;
        }
        if (!currentDrag.toggled) {
          onResizeRef.current(Math.round(clamp(nextWidth, minWidth, maxWidth)));
        }
        return;
      }

      if (nextWidth >= REVEAL_THRESHOLD) {
        onResizeRef.current(Math.round(clamp(nextWidth, minWidth, maxWidth)));
        if (!currentDrag.toggled) {
          currentDrag.toggled = true;
          onToggleRef.current?.();
        }
      }
    }

    function stop(event: PointerEvent) {
      if (event.pointerId === drag.current?.pointerId) finishDrag();
    }

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop, true);
    window.addEventListener("pointercancel", stop, true);
    window.addEventListener("blur", finishDrag);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop, true);
      window.removeEventListener("pointercancel", stop, true);
      window.removeEventListener("blur", finishDrag);
      finishDrag();
    };
  }, [finishDrag, maxWidth, minWidth, side]);

  function resizeFromKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (!expanded) {
      const opensPanel =
        (side === "left" && event.key === "ArrowRight") ||
        (side === "right" && event.key === "ArrowLeft") ||
        event.key === "End";
      if (!opensPanel) return;
      event.preventDefault();
      onResize(minWidth);
      onToggle?.();
      return;
    }
    let nextWidth: number | undefined;
    if (event.key === "Home") nextWidth = minWidth;
    if (event.key === "End") nextWidth = maxWidth;
    if (event.key === "ArrowLeft") {
      nextWidth = width + (side === "left" ? -KEYBOARD_STEP : KEYBOARD_STEP);
    }
    if (event.key === "ArrowRight") {
      nextWidth = width + (side === "left" ? KEYBOARD_STEP : -KEYBOARD_STEP);
    }
    if (nextWidth === undefined) return;
    event.preventDefault();
    onResize(clamp(nextWidth, minWidth, maxWidth));
  }

  const panelName = side === "left" ? t("navigation.leftSidebar") : t("navigation.rightInspector");

  return (
    <div className={`sidebar-rail sidebar-rail-${side}`}>
      <div
        className="sidebar-resize-handle vertical-panel-resizer"
        role="separator"
        aria-label={label ?? t("navigation.resize", { value0: panelName })}
        aria-controls={controls}
        aria-orientation="vertical"
        aria-valuemin={expanded ? minWidth : 0}
        aria-valuemax={maxWidth}
        aria-valuenow={expanded ? width : 0}
        tabIndex={0}
        onDoubleClick={onToggle}
        onKeyDown={resizeFromKeyboard}
        onLostPointerCapture={(event) => {
          if (event.pointerId === drag.current?.pointerId) finishDrag();
        }}
        onPointerDown={(event) => {
          if (drag.current || event.button !== 0 || event.isPrimary === false) return;
          const handle = event.currentTarget;
          drag.current = {
            handle,
            startX: event.clientX,
            startWidth: expanded ? width : 0,
            pointerId: event.pointerId,
            scale: appUiScale(),
            startedExpanded: expanded,
            toggled: false,
          };
          handle.dataset.resizing = "true";
          document.body.classList.add("is-resizing-sidebar");
          handle.setPointerCapture?.(event.pointerId);
        }}
      />
    </div>
  );
}
