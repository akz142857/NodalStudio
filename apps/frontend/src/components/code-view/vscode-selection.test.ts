import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { computeCornerRadii, getSelectionStats, vscodeSelection } from "./vscode-selection";

const views: EditorView[] = [];

function mountView(doc: string, options: { readOnly?: boolean; gutterLineSelect?: boolean } = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc,
      extensions: [
        EditorState.readOnly.of(Boolean(options.readOnly)),
        EditorView.editable.of(!options.readOnly),
        lineNumbers(),
        vscodeSelection({ gutterLineSelect: options.gutterLineSelect ?? true }),
      ],
    }),
  });
  views.push(view);
  return view;
}

afterEach(() => {
  while (views.length) {
    const view = views.pop()!;
    const parent = view.dom.parentElement;
    view.destroy();
    parent?.remove();
  }
});

describe("getSelectionStats", () => {
  it("returns null for an empty cursor and accurate char/line counts for selections", () => {
    const doc = "first line\nsecond line\nthird line";
    const emptyState = EditorState.create({ doc, selection: EditorSelection.cursor(3) });
    expect(getSelectionStats(emptyState)).toBeNull();

    const singleLine = EditorState.create({ doc, selection: EditorSelection.range(0, 5) });
    expect(getSelectionStats(singleLine)).toEqual({ chars: 5, lines: 1 });

    // Full line 1 including trailing newline ends at line 2 col 0: counts as 1 line, not 2.
    const wholeFirstLine = EditorState.create({ doc, selection: EditorSelection.range(0, 11) });
    expect(getSelectionStats(wholeFirstLine)).toEqual({ chars: 11, lines: 1 });

    const multiLine = EditorState.create({ doc, selection: EditorSelection.range(0, doc.length) });
    expect(getSelectionStats(multiLine)).toEqual({ chars: doc.length, lines: 3 });
  });
});

describe("computeCornerRadii", () => {
  it("rounds all four corners for a single-line rectangle", () => {
    expect(computeCornerRadii([{ left: 10, top: 0, right: 120, bottom: 20 }], 3)).toEqual([
      { tl: 3, tr: 3, br: 3, bl: 3 },
    ]);
  });

  it("connects flush left edges seamlessly while rounding protruding right corners like VS Code", () => {
    const rects = [
      { left: 10, top: 0, right: 40, bottom: 20 },   // short line 1 (e.g. "{")
      { left: 10, top: 20, right: 160, bottom: 40 }, // longer line 2
      { left: 10, top: 40, right: 90, bottom: 60 },  // medium line 3
    ];
    expect(computeCornerRadii(rects, 3)).toEqual([
      { tl: 3, tr: 3, br: 0, bl: 0 },
      { tl: 0, tr: 3, br: 3, bl: 0 },
      { tl: 0, tr: 0, br: 3, bl: 3 },
    ]);
  });
});

describe("vscodeSelection extension", () => {
  it.each([0.9, 1.1, 1.25])("keeps the upward selection aligned with measured lines at scale %s", (scale) => {
    // jsdom has no text measurements.
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [new DOMRect(0, 0, 24, 16)] });
    onTestFinished(() => { Reflect.deleteProperty(Range.prototype, "getClientRects"); });
    const view = mountView("one\ntwo\nthree\nfour\nfive");
    vi.spyOn(view, "scaleY", "get").mockReturnValue(scale);
    vi.spyOn(view.contentDOM, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 100));
    view.contentDOM.querySelectorAll(".cm-line").forEach((line, index) => {
      vi.spyOn(line, "getBoundingClientRect").mockReturnValue(new DOMRect(0, index * 20, 500, 20));
    });
    vi.spyOn(view, "coordsAtPos").mockImplementation((pos) => {
      const block = view.lineBlockAt(pos);
      const x = (pos - block.from) * 8;
      return { left: x, right: x, top: block.top, bottom: block.bottom };
    });
    const { doc } = view.state;
    view.dispatch({ selection: { anchor: doc.line(5).to, head: doc.line(3).from } });
    // Reading layout flushes CodeMirror’s pending selection measurement.
    view.lineBlockAtHeight(0);
    const markers = view.dom.querySelectorAll<HTMLElement>(".cm-vscode-selection-rect");
    expect(markers).toHaveLength(3);
    markers.forEach((marker, index) => {
      const block = view.lineBlockAt(doc.line(3 + index).from);
      expect(parseFloat(marker.style.top)).toBeCloseTo(view.documentTop + block.top);
      expect(parseFloat(marker.style.height)).toBeCloseTo(block.height);
    });
  });

  it("uses the same screen coordinates for gutter dragging after scrolling and zooming", () => {
    const view = mountView("server {\n  listen 80;\n  root /www;\n}\n");
    vi.spyOn(view, "scaleY", "get").mockReturnValue(1.25);
    vi.spyOn(view, "documentTop", "get").mockReturnValue(-12);
    const { doc } = view.state;
    const y = (line: number) => view.documentTop + view.lineBlockAt(doc.line(line).from).top + 1;
    const gutter = view.dom.querySelector(".cm-lineNumbers")!;
    gutter.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientY: y(4) }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientY: y(2) }));
    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(view.state.selection.main.head).toBe(doc.line(2).from);
    expect(view.state.selection.main.anchor).toBe(doc.line(5).from);
  });

  it("tracks data-has-selection on the editor root for both editable and read-only views", () => {
    const view = mountView("alpha\nbeta\ngamma", { readOnly: true });
    expect(view.dom.dataset.hasSelection).toBeUndefined();

    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    expect(view.dom.dataset.hasSelection).toBe("true");

    view.dispatch({ selection: { anchor: 2, head: 2 } });
    expect(view.dom.dataset.hasSelection).toBeUndefined();
  });

  it("mounts the custom VS Code selection layer alongside drawSelection", () => {
    const view = mountView("one\ntwo\nthree");
    expect(view.dom.querySelector(".cm-vscode-selectionLayer")).not.toBeNull();
  });
});
