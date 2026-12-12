import { Component, createRef, type ReactNode } from "react";
import type { PipelineStage } from "./pipeline-progress";

interface Props {
  repoKey: string;
  stages: ReadonlyMap<string, PipelineStage>;
  children: ReactNode;
}

type Snapshot = Map<string, { rect: DOMRect; focused: boolean }> | null;

/** Measure the card before React moves it into a different column. */
export class PipelineLanes extends Component<Props, Record<string, never>, Snapshot> {
  private lanes = createRef<HTMLOListElement>();

  getSnapshotBeforeUpdate(previous: Props): Snapshot {
    const lanes = this.lanes.current;
    if (!lanes || previous.repoKey !== this.props.repoKey) return null;
    const moved = new Set<string>();
    for (const [id, stage] of this.props.stages) {
      const before = previous.stages.get(id);
      if (before !== undefined && before !== stage) moved.add(id);
    }
    if (!moved.size || !lanes.getClientRects().length) return null;

    const snapshot: NonNullable<Snapshot> = new Map();
    for (const card of lanes.querySelectorAll<HTMLButtonElement>("button[data-pipeline-task]")) {
      const id = card.dataset.pipelineTask;
      if (id && moved.has(id)) {
        snapshot.set(id, { rect: card.getBoundingClientRect(), focused: card === card.ownerDocument.activeElement });
      }
    }
    return snapshot;
  }

  componentDidUpdate(_previous: Props, _state: Record<string, never>, snapshot: Snapshot) {
    const lanes = this.lanes.current;
    if (!lanes || !snapshot?.size) return;
    const view = lanes.ownerDocument.defaultView;
    const reduceMotion = lanes.ownerDocument.documentElement.dataset.reduceMotion === "true"
      || view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const easing = view?.getComputedStyle(lanes).getPropertyValue("--ds-ease-apple").trim() || "ease-out";
    // Read every destination before applying transforms so parallel card moves share the same layout.
    const arrivals = Array.from(lanes.querySelectorAll<HTMLButtonElement>("button[data-pipeline-task]")).flatMap(card => {
      const old = snapshot.get(card.dataset.pipelineTask ?? "");
      if (!old) return [];
      return [{ card, old, rect: card.getBoundingClientRect() }];
    });

    for (const { card, old, rect } of arrivals) {
      if (old.focused) card.focus({ preventScroll: true });
      if (reduceMotion || typeof card.animate !== "function" || !old.rect.width || !rect.width) continue;
      const x = old.rect.left - rect.left;
      const y = old.rect.top - rect.top;
      if (Math.hypot(x, y) < 1) continue;
      const animation = card.animate([
        { transform: `translate3d(${x}px, ${y}px, 0)` },
        { transform: "translate3d(0, 0, 0)" },
      ], { duration: 320, easing });
      card.dataset.moving = "true";
      const clearLift = () => { delete card.dataset.moving; };
      animation.onfinish = clearLift;
      animation.oncancel = clearLift;
    }
  }

  render() {
    return <ol className="agents-pipeline-lanes" ref={this.lanes}>{this.props.children}</ol>;
  }
}
