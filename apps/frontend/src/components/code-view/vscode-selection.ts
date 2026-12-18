import { EditorSelection, type EditorState, type Extension } from "@codemirror/state";
import { drawSelection, EditorView, layer, type LayerMarker, ViewPlugin, type ViewUpdate } from "@codemirror/view";

export interface SelectionStats {
  chars: number;
  lines: number;
}

export function getSelectionStats(state: EditorState): SelectionStats | null {
  let chars = 0;
  let lines = 0;
  let lastLine = 0;
  for (const range of state.selection.ranges) {
    if (range.empty) continue;
    chars += range.to - range.from;
    const startLine = state.doc.lineAt(range.from).number;
    const endPos = range.to > range.from && state.doc.lineAt(range.to).from === range.to
      ? range.to - 1
      : range.to;
    const endLine = state.doc.lineAt(endPos).number;
    lines += endLine - Math.max(startLine - 1, lastLine);
    lastLine = endLine;
  }
  return chars > 0 ? { chars, lines } : null;
}

export interface VisualRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface CornerRadii {
  tl: number;
  tr: number;
  br: number;
  bl: number;
}

export function computeCornerRadii(rects: readonly VisualRect[], radius = 3): CornerRadii[] {
  return rects.map((rect, index) => {
    const above = index > 0 && Math.abs(rects[index - 1].bottom - rect.top) < 2 ? rects[index - 1] : null;
    const below = index + 1 < rects.length && Math.abs(rects[index + 1].top - rect.bottom) < 2 ? rects[index + 1] : null;
    return {
      tl: !above || above.left > rect.left + 1 || above.right <= rect.left + 1 ? radius : 0,
      tr: !above || above.right < rect.right - 1 || above.left >= rect.right - 1 ? radius : 0,
      bl: !below || below.left > rect.left + 1 || below.right <= rect.left + 1 ? radius : 0,
      br: !below || below.right < rect.right - 1 || below.left >= rect.right - 1 ? radius : 0,
    };
  });
}

class RoundedSelectionMarker implements LayerMarker {
  constructor(
    readonly left: number,
    readonly top: number,
    readonly width: number,
    readonly height: number,
    readonly radius: string,
  ) {}

  draw(): HTMLElement {
    const elt = document.createElement("div");
    elt.className = "cm-selectionBackground cm-vscode-selection-rect";
    this.adjust(elt);
    return elt;
  }

  update(elt: HTMLElement): boolean {
    this.adjust(elt);
    return true;
  }

  private adjust(elt: HTMLElement) {
    elt.style.left = `${this.left}px`;
    elt.style.top = `${this.top}px`;
    elt.style.width = `${this.width}px`;
    elt.style.height = `${this.height}px`;
    elt.style.borderRadius = this.radius;
  }

  eq(other: LayerMarker): boolean {
    return other instanceof RoundedSelectionMarker
      && this.left === other.left
      && this.top === other.top
      && this.width === other.width
      && this.height === other.height
      && this.radius === other.radius;
  }
}

function getBaseOrigin(view: EditorView) {
  const scrollRect = view.scrollDOM.getBoundingClientRect();
  return {
    left: scrollRect.left - view.scrollDOM.scrollLeft * view.scaleX,
    top: scrollRect.top - view.scrollDOM.scrollTop * view.scaleY,
  };
}

interface Frame {
  contentLeft: number;
  contentRight: number;
  newlineWidth: number;
  docTop: number;
}

// Layout reads shared by every range in one measure pass. Reading them per
// range forced a style and layout query for each of up to thousands of
// column selections.
function measureFrame(view: EditorView): Frame | null {
  const contentRect = view.contentDOM.getBoundingClientRect();
  if (contentRect.width === 0 && contentRect.height === 0) return null;
  const lineElt = view.contentDOM.querySelector(".cm-line");
  const lineStyle = lineElt ? window.getComputedStyle(lineElt) : null;
  const padLeft = lineStyle ? parseFloat(lineStyle.paddingLeft) || 0 : 0;
  const padRight = lineStyle ? parseFloat(lineStyle.paddingRight) || 0 : 0;
  const contentLeft = contentRect.left + padLeft * view.scaleX;
  // CodeMirror already measures character widths and line blocks in screen
  // pixels. Only CSS padding and DOM scroll offsets need scaling.
  return {
    contentLeft,
    contentRight: Math.max(contentLeft, contentRect.right - padRight * view.scaleX),
    newlineWidth: Math.max(6, view.defaultCharacterWidth || 7.5),
    docTop: view.documentTop,
  };
}

function measureRangeRects(view: EditorView, rangeFrom: number, rangeTo: number, frame: () => Frame | null): VisualRect[] {
  if (rangeTo <= view.viewport.from || rangeFrom >= view.viewport.to) return [];
  const visFrom = Math.max(rangeFrom, view.viewport.from);
  const visTo = Math.min(rangeTo, view.viewport.to);
  const measured = frame();
  if (!measured) return [];
  const { contentLeft, contentRight, newlineWidth, docTop } = measured;

  const rects: VisualRect[] = [];
  let pos = visFrom;
  while (pos <= visTo) {
    const block = view.lineBlockAt(pos);
    const blockTop = docTop + block.top;
    const blockBottom = docTop + block.bottom;
    const segFrom = Math.max(rangeFrom, block.from);
    const segTo = Math.min(rangeTo, block.to);
    const hasNewline = rangeTo > block.to;
    // A selection (even just the newline) may cover only one visual row.
    const wrapped = view.lineWrapping && block.height > view.defaultLineHeight * 1.5;

    if (segFrom === segTo) {
      if (hasNewline) {
        const coords = view.coordsAtPos(segFrom, segFrom === block.to && block.from < block.to ? -1 : 1);
        const left = coords ? coords.left : contentLeft;
        rects.push({
          left,
          top: wrapped && coords ? coords.top : blockTop,
          right: left + newlineWidth,
          bottom: blockBottom,
        });
      }
    } else {
      const startCoords = view.coordsAtPos(segFrom, 1);
      const endCoords = view.coordsAtPos(segTo, -1);
      if (startCoords && endCoords) {
        if (Math.abs(startCoords.top - endCoords.top) < 2) {
          const left = Math.min(startCoords.left, endCoords.left);
          const right = Math.max(startCoords.right, endCoords.right) + (hasNewline ? newlineWidth : 0);
          rects.push({
            left,
            top: wrapped && rangeFrom >= block.from ? Math.min(startCoords.top, endCoords.top) : blockTop,
            right: Math.max(left + newlineWidth, right),
            bottom: wrapped && !hasNewline ? Math.max(startCoords.bottom, endCoords.bottom) : blockBottom,
          });
        } else {
          // Wrapped logical line: draw seamless top, optional middle, and tight bottom segments.
          const topY = segFrom === block.from ? blockTop : startCoords.top;
          const bottomY = segTo === block.to ? blockBottom : endCoords.bottom;
          const topRight = Math.max(contentRight, startCoords.right);
          const bottomRight = Math.max(contentLeft + newlineWidth, endCoords.right + (hasNewline ? newlineWidth : 0));

          if (startCoords.bottom < endCoords.top - 1) {
            rects.push({ left: startCoords.left, top: topY, right: topRight, bottom: startCoords.bottom });
            rects.push({ left: contentLeft, top: startCoords.bottom, right: contentRight, bottom: endCoords.top });
            rects.push({ left: contentLeft, top: endCoords.top, right: bottomRight, bottom: bottomY });
          } else {
            const splitY = (startCoords.bottom + endCoords.top) / 2;
            rects.push({ left: startCoords.left, top: topY, right: topRight, bottom: splitY });
            rects.push({ left: contentLeft, top: splitY, right: bottomRight, bottom: bottomY });
          }
        }
      }
    }

    if (block.to >= visTo) break;
    pos = block.to + 1;
  }

  return rects;
}

const vscodeSelectionLayer = layer({
  above: false,
  class: "cm-vscode-selectionLayer",
  markers(view) {
    const markers: LayerMarker[] = [];
    const base = getBaseOrigin(view);
    let frame: Frame | null | undefined;
    const sharedFrame = () => frame === undefined ? (frame = measureFrame(view)) : frame;
    for (const range of view.state.selection.ranges) {
      if (range.empty) continue;
      const rects = measureRangeRects(view, range.from, range.to, sharedFrame);
      if (!rects.length) continue;
      const radii = computeCornerRadii(rects, 3);
      for (let i = 0; i < rects.length; i += 1) {
        const r = rects[i];
        const c = radii[i];
        markers.push(new RoundedSelectionMarker(
          r.left - base.left,
          r.top - base.top,
          Math.max(0, r.right - r.left),
          Math.max(0, r.bottom - r.top),
          `${c.tl}px ${c.tr}px ${c.br}px ${c.bl}px`,
        ));
      }
    }
    return markers;
  },
  update(update) {
    return update.docChanged || update.selectionSet || update.viewportChanged || update.geometryChanged;
  },
});

const selectionStatePlugin = ViewPlugin.fromClass(class {
  constructor(readonly view: EditorView) {
    this.sync(view);
  }
  update(update: ViewUpdate) {
    if (update.selectionSet || update.docChanged) this.sync(update.view);
  }
  private sync(view: EditorView) {
    const hasSelection = view.state.selection.ranges.some((range) => !range.empty);
    if (hasSelection) view.dom.dataset.hasSelection = "true";
    else delete view.dom.dataset.hasSelection;
  }
  destroy() {
    delete this.view.dom.dataset.hasSelection;
  }
});

function lineSelectionRange(state: EditorState, anchorLineNumber: number, headLineNumber: number) {
  const doc = state.doc;
  const clampedAnchor = Math.max(1, Math.min(anchorLineNumber, doc.lines));
  const clampedHead = Math.max(1, Math.min(headLineNumber, doc.lines));
  const first = doc.line(Math.min(clampedAnchor, clampedHead));
  const last = doc.line(Math.max(clampedAnchor, clampedHead));
  const from = first.from;
  const to = last.number < doc.lines ? last.to + 1 : last.to;
  return clampedHead >= clampedAnchor
    ? EditorSelection.range(from, to)
    : EditorSelection.range(to, from);
}

function lineNumberAtClientY(view: EditorView, clientY: number): number {
  const height = Math.max(0, Math.min(view.contentHeight, clientY - view.documentTop));
  const block = view.lineBlockAtHeight(height);
  return view.state.doc.lineAt(block.from).number;
}

const gutterLineSelectionPlugin = ViewPlugin.fromClass(class {
  private cleanupDrag: (() => void) | null = null;
  private readonly onMouseDown: (event: MouseEvent) => void;

  constructor(readonly view: EditorView) {
    this.onMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || !(event.target instanceof Element)) return;
      if (!event.target.closest(".cm-lineNumbers")) return;
      event.preventDefault();
      const clickedLine = lineNumberAtClientY(this.view, event.clientY);
      const anchorLine = event.shiftKey
        ? this.view.state.doc.lineAt(this.view.state.selection.main.anchor).number
        : clickedLine;

      const selectLines = (targetLine: number) => {
        const range = lineSelectionRange(this.view.state, anchorLine, targetLine);
        this.view.dispatch({
          selection: EditorSelection.create([range]),
          effects: EditorView.scrollIntoView(range.head),
          userEvent: "select.pointer",
        });
      };

      selectLines(clickedLine);
      this.view.contentDOM.focus({ preventScroll: true });

      this.cleanupDrag?.();
      const onMouseMove = (moveEvent: MouseEvent) => {
        selectLines(lineNumberAtClientY(this.view, moveEvent.clientY));
      };
      const stop = () => {
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", stop);
        window.removeEventListener("blur", stop);
        this.cleanupDrag = null;
      };
      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", stop);
      window.addEventListener("blur", stop);
      this.cleanupDrag = stop;
    };
    view.dom.addEventListener("mousedown", this.onMouseDown);
  }

  destroy() {
    this.cleanupDrag?.();
    this.view.dom.removeEventListener("mousedown", this.onMouseDown);
  }
});

const vscodeSelectionTheme = EditorView.theme({
  "&": {
    "--cm-selection-bg": "var(--ds-editor-selection-inactive)",
  },
  "&.cm-focused": {
    "--cm-selection-bg": "var(--ds-editor-selection)",
  },
  ".cm-selectionLayer": {
    display: "none !important",
  },
  ".cm-vscode-selectionLayer": {
    pointerEvents: "none",
  },
  ".cm-vscode-selection-rect": {
    backgroundColor: "var(--cm-selection-bg)",
  },
  ".cm-gutters": {
    userSelect: "none",
    WebkitUserSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    cursor: "pointer",
  },
  ".cm-cursor": {
    borderLeftColor: "var(--ds-text)",
  },
});

export function vscodeSelection(options: { gutterLineSelect?: boolean } = {}): Extension {
  const { gutterLineSelect = true } = options;
  return [
    drawSelection({ drawRangeCursor: true }),
    vscodeSelectionLayer,
    selectionStatePlugin,
    vscodeSelectionTheme,
    ...(gutterLineSelect ? [gutterLineSelectionPlugin] : []),
  ];
}
