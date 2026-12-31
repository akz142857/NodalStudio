import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useI18n } from "../../i18n";
import { clampSplitRatio, getSplitLayout, type SplitDividerRect, type SplitViewport } from "./terminal-tree";
import type { TerminalSessionTab, TerminalTabModel } from "./terminal-types";

export interface TerminalSplitTreeProps {
  tabs: TerminalTabModel[];
  activeTabId?: string;
  renderPane: (paneId: string, tab: TerminalSessionTab) => ReactNode;
  onRatioChange: (tabId: string, splitId: string, ratio: number) => void;
}

/**
 * Renders every pane in a flat, key-stable list positioned via computed split geometry.
 * Because panes never change React tree depth when splitting or closing siblings,
 * live PTY sessions and xterm buffers are never unmounted or restarted.
 */
export function TerminalSplitTree({
  tabs,
  activeTabId,
  renderPane,
  onRatioChange,
}: TerminalSplitTreeProps) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<SplitViewport>();
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = canvas;
      if (!width || !height) return;
      setViewport(old => old?.width === width && old.height === height ? old : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);
  // The canvas owns the panes across *all* tabs. Moving a pane into a grid
  // changes its geometry and callbacks only. Unmount still means close the PTY.
  const layouts = useMemo(() => tabs.flatMap((tab) =>
    tab.kind === "terminal" ? [{ tab, ...getSplitLayout(tab.root,
      tab.id === activeTabId && !tab.zoomedPaneId ? viewport : undefined, tab.activePaneId) }] : [],
  ), [activeTabId, tabs, viewport]);
  const sortedPanes = useMemo(() => layouts.flatMap(({ tab, panes }) =>
    panes.map(rect => ({ tab, rect })),
  ).sort((a, b) => a.rect.paneId.localeCompare(b.rect.paneId)), [layouts]);
  const activeLayout = layouts.find(({ tab }) => tab.id === activeTabId);

  return (
    <div ref={canvasRef} className="terminal-split-canvas">
      {sortedPanes.map(({ tab, rect }) => {
        const { zoomedPaneId } = tab;
        const isZoomed = zoomedPaneId === rect.paneId;
        const hidden = tab.id !== activeTabId || Boolean(zoomedPaneId && !isZoomed);
        return (
          <div
            key={rect.paneId}
            className="terminal-split-pane-box"
            data-pane-id={rect.paneId}
            hidden={hidden}
            style={
              hidden
                ? undefined
                : isZoomed
                  ? { left: "0%", top: "0%", width: "100%", height: "100%" }
                  : {
                      left: `${rect.x * 100}%`,
                      top: `${rect.y * 100}%`,
                      width: `${rect.width * 100}%`,
                      height: `${rect.height * 100}%`,
                    }
            }
          >
            {renderPane(rect.paneId, tab)}
          </div>
        );
      })}

      {activeLayout && !activeLayout.tab.zoomedPaneId && (
        <SplitDividers key={activeLayout.tab.id} tabId={activeLayout.tab.id}
          dividers={activeLayout.dividers} canvasRef={canvasRef} onRatioChange={onRatioChange} />
      )}
    </div>
  );
}

// Focus and OSC progress change much more often than the geometry. Keep
// pointer capture and the divider handlers stable until their inputs change.
const SplitDividers = memo(function SplitDividers({ tabId, dividers, canvasRef, onRatioChange }: {
  tabId: string;
  dividers: SplitDividerRect[];
  canvasRef: RefObject<HTMLDivElement | null>;
  onRatioChange: TerminalSplitTreeProps["onRatioChange"];
}) {
  const { t } = useI18n();
  const dragRef = useRef<{
    splitId: string;
    pointerId: number;
    frame: number;
    pending?: number;
  } | undefined>(undefined);

  useLayoutEffect(() => () => {
    if (dragRef.current?.frame) cancelAnimationFrame(dragRef.current.frame);
  }, []);

  return dividers.map((divider) => {
    const isHorizontal = divider.direction === "horizontal";
    return (
      <div
        key={divider.splitId}
        role="separator"
        tabIndex={0}
        className="terminal-split-divider"
        data-direction={divider.direction}
        aria-orientation={isHorizontal ? "vertical" : "horizontal"}
        aria-label={t("terminal.resizeSplit")}
        aria-valuemin={Math.min(15, Math.round(divider.ratio * 100))}
        aria-valuemax={Math.max(85, Math.round(divider.ratio * 100))}
        aria-valuenow={Math.round(divider.ratio * 100)}
        style={
          isHorizontal
            ? {
                left: `calc(${divider.x * 100}% - 3px)`,
                top: `${divider.y * 100}%`,
                height: `${divider.height * 100}%`,
              }
            : {
                left: `${divider.x * 100}%`,
                top: `calc(${divider.y * 100}% - 3px)`,
                width: `${divider.width * 100}%`,
              }
        }
        onDoubleClick={() => onRatioChange(tabId, divider.splitId, 0.5)}
        onPointerDown={(event) => {
          if (event.button !== 0 || event.isPrimary === false) return;
          event.preventDefault();
          const handle = event.currentTarget;
          handle.setPointerCapture(event.pointerId);
          handle.dataset.resizing = "true";
          dragRef.current = {
            splitId: divider.splitId,
            pointerId: event.pointerId,
            frame: 0,
          };
        }}
        onPointerMove={(event) => {
          const active = dragRef.current;
          const canvas = canvasRef.current;
          if (
            !active ||
            active.splitId !== divider.splitId ||
            active.pointerId !== event.pointerId ||
            !canvas
          ) {
            return;
          }
          const rect = canvas.getBoundingClientRect();
          const branchLeft = rect.left + divider.branchX * rect.width;
          const branchTop = rect.top + divider.branchY * rect.height;
          const branchW = Math.max(1, divider.branchWidth * rect.width);
          const branchH = Math.max(1, divider.branchHeight * rect.height);
          const rawRatio = isHorizontal
            ? (event.clientX - branchLeft) / branchW
            : (event.clientY - branchTop) / branchH;
          active.pending = clampSplitRatio(rawRatio);
          if (!active.frame) {
            active.frame = requestAnimationFrame(() => {
              active.frame = 0;
              if (active.pending !== undefined) {
                onRatioChange(tabId, divider.splitId, active.pending);
              }
            });
          }
        }}
        onLostPointerCapture={(event) => {
          const active = dragRef.current;
          if (!active || active.splitId !== divider.splitId || active.pointerId !== event.pointerId) {
            return;
          }
          if (active.frame) cancelAnimationFrame(active.frame);
          if (active.pending !== undefined) {
            onRatioChange(tabId, divider.splitId, active.pending);
          }
          dragRef.current = undefined;
          delete event.currentTarget.dataset.resizing;
        }}
        onKeyDown={(event) => {
          const previous = isHorizontal ? "ArrowLeft" : "ArrowUp";
          const next = isHorizontal ? "ArrowRight" : "ArrowDown";
          if (event.key !== "Home" && event.key !== previous && event.key !== next) return;
          event.preventDefault();
          const ratio = event.key === "Home" ? 0.5 : divider.ratio + (event.key === next ? 0.05 : -0.05);
          onRatioChange(tabId, divider.splitId, clampSplitRatio(ratio));
        }}
      />
    );
  });
});
