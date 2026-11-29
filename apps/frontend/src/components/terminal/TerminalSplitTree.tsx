import { useMemo, useRef, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import { clampSplitRatio, computeSplitLayout } from "./terminal-tree";
import type { SplitNode } from "./terminal-types";

export interface TerminalSplitTreeProps {
  node: SplitNode;
  zoomedPaneId?: string;
  renderPane: (paneId: string) => ReactNode;
  onRatioChange: (splitId: string, ratio: number) => void;
}

/**
 * Renders every pane in a flat, key-stable list positioned via computed split geometry.
 * Because panes never change React tree depth when splitting or closing siblings,
 * live PTY sessions and xterm buffers are never unmounted or restarted.
 */
export function TerminalSplitTree({
  node,
  zoomedPaneId,
  renderPane,
  onRatioChange,
}: TerminalSplitTreeProps) {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    splitId: string;
    pointerId: number;
    frame: number;
    pending?: number;
  } | undefined>(undefined);

  const layout = useMemo(() => computeSplitLayout(node), [node]);
  const sortedPanes = useMemo(
    () => [...layout.panes].sort((a, b) => a.paneId.localeCompare(b.paneId)),
    [layout.panes],
  );

  return (
    <div ref={canvasRef} className="terminal-split-canvas">
      {sortedPanes.map((rect) => {
        const isZoomed = zoomedPaneId === rect.paneId;
        const hiddenByZoom = Boolean(zoomedPaneId && !isZoomed);
        return (
          <div
            key={rect.paneId}
            className="terminal-split-pane-box"
            data-pane-id={rect.paneId}
            hidden={hiddenByZoom}
            style={
              hiddenByZoom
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
            {renderPane(rect.paneId)}
          </div>
        );
      })}

      {!zoomedPaneId &&
        layout.dividers.map((divider) => {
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
              aria-valuemin={15}
              aria-valuemax={85}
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
              onDoubleClick={() => onRatioChange(divider.splitId, 0.5)}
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
                      onRatioChange(divider.splitId, active.pending);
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
                  onRatioChange(divider.splitId, active.pending);
                }
                dragRef.current = undefined;
                delete event.currentTarget.dataset.resizing;
              }}
              onKeyDown={(event) => {
                const step = 0.05;
                if (isHorizontal && event.key === "ArrowLeft") {
                  event.preventDefault();
                  onRatioChange(divider.splitId, clampSplitRatio(divider.ratio - step));
                } else if (isHorizontal && event.key === "ArrowRight") {
                  event.preventDefault();
                  onRatioChange(divider.splitId, clampSplitRatio(divider.ratio + step));
                } else if (!isHorizontal && event.key === "ArrowUp") {
                  event.preventDefault();
                  onRatioChange(divider.splitId, clampSplitRatio(divider.ratio - step));
                } else if (!isHorizontal && event.key === "ArrowDown") {
                  event.preventDefault();
                  onRatioChange(divider.splitId, clampSplitRatio(divider.ratio + step));
                } else if (event.key === "Home") {
                  event.preventDefault();
                  onRatioChange(divider.splitId, 0.5);
                }
              }}
            />
          );
        })}
    </div>
  );
}
