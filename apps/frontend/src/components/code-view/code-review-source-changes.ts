import { Chunk, getChunks } from "@codemirror/merge";
import { RangeSetBuilder, StateField, Text, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, gutter, GutterMarker, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { reviewDiffConfig } from "./code-review-checks";

export type SourceChangeKind = "added" | "modified" | "deleted";
export type SourceChange = { from: number; to: number; kind: SourceChangeKind };

export function sourceChanges(doc: Text, baseline: string | undefined, wholeFile: "added" | "deleted" | undefined): SourceChange[] {
  if (wholeFile) return doc.length ? [{ from: 1, to: doc.lineAt(doc.length - 1).number, kind: wholeFile }] : [];
  if (baseline === undefined) return [];
  const before = Text.of(baseline.split("\n"));
  const chunks = Chunk.build(before, doc, reviewDiffConfig);
  const [first] = chunks;
  // Give the overview a short retry when the default scan merges nearly the whole file into one marker.
  const coversMostOfFile = chunks.length === 1 && first.toA - first.fromA >= before.length * 0.9
    && first.toB - first.fromB >= doc.length * 0.9;
  const ranges = coversMostOfFile ? Chunk.build(before, doc, { scanLimit: 1500, timeout: 35 }) : chunks;
  return ranges.map((chunk) => {
    const change = chunk.changes.length === 1 ? chunk.changes[0] : undefined;
    const start = chunk.fromB + (change?.fromB ?? 0);
    const oldStart = chunk.fromA + (change?.fromA ?? 0);
    // A last-line insertion or deletion can include the preceding newline.
    const addedAtEnd = change && change.fromA === change.toA && oldStart === before.length
      && doc.sliceString(start, start + 1) === "\n";
    const deletedAtEnd = change && change.fromB === change.toB && start === doc.length
      && before.sliceString(oldStart, oldStart + 1) === "\n";
    const kind = chunk.fromB === chunk.toB || deletedAtEnd ? "deleted"
      : chunk.fromA === chunk.toA || addedAtEnd ? "added" : "modified";
    const from = doc.lineAt(Math.min(doc.length, addedAtEnd ? start + 1 : chunk.fromB)).number;
    const to = kind === "deleted" ? from : Math.max(from, doc.lineAt(Math.min(doc.length, chunk.toB - 1)).number);
    return { from, to, kind };
  });
}

class ChangeMarker extends GutterMarker {
  constructor(readonly elementClass: string) { super(); }
}

const markers = {
  added: new ChangeMarker("cm-source-added"),
  modified: new ChangeMarker("cm-source-modified"),
  deleted: new ChangeMarker("cm-source-deleted"),
};

const backgrounds = {
  added: Decoration.line({ class: "cm-source-added-line" }),
  modified: Decoration.line({ class: "cm-source-modified-line" }),
};

function changeAtLine(changes: readonly SourceChange[], line: number): SourceChange | undefined {
  let low = 0;
  let high = changes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (changes[middle].to < line) low = middle + 1;
    else high = middle;
  }
  const change = changes[low];
  return change && change.from <= line ? change : undefined;
}

export interface HunkNavigationOptions {
  previousLabel: string;
  nextLabel: string;
  onNavigate: (targetLine: number) => void;
}

class HunkNavigationWidget extends WidgetType {
  constructor(
    readonly index: number,
    readonly total: number,
    readonly prevLine: number,
    readonly nextLine: number,
    readonly kind: SourceChangeKind,
    readonly options: HunkNavigationOptions,
  ) {
    super();
  }

  eq(other: HunkNavigationWidget): boolean {
    return this.index === other.index
      && this.total === other.total
      && this.prevLine === other.prevLine
      && this.nextLine === other.nextLine
      && this.kind === other.kind
      && this.options.previousLabel === other.options.previousLabel
      && this.options.nextLabel === other.options.nextLabel;
  }

  toDOM(): HTMLElement {
    const bar = document.createElement("div");
    bar.className = "cm-hunk-nav-bar";
    bar.dataset.kind = this.kind;

    const counter = document.createElement("span");
    counter.className = "cm-hunk-nav-counter";
    counter.textContent = `${this.index + 1} / ${this.total}`;
    bar.append(counter);

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "cm-hunk-nav-btn";
    prevBtn.textContent = "↑";
    prevBtn.title = this.options.previousLabel;
    prevBtn.setAttribute("aria-label", `${this.options.previousLabel} (${this.index + 1}/${this.total})`);
    prevBtn.disabled = this.total < 2;
    prevBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.options.onNavigate(this.prevLine);
    });

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "cm-hunk-nav-btn";
    nextBtn.textContent = "↓";
    nextBtn.title = this.options.nextLabel;
    nextBtn.setAttribute("aria-label", `${this.options.nextLabel} (${this.index + 1}/${this.total})`);
    nextBtn.disabled = this.total < 2;
    nextBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.options.onNavigate(this.nextLine);
    });

    bar.append(prevBtn, nextBtn);
    return bar;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function buildHunkNavDecorations(
  state: EditorState,
  hunks: readonly { from: number; kind: SourceChangeKind }[],
  options: HunkNavigationOptions,
): DecorationSet {
  if (!hunks.length) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();
  const total = hunks.length;
  for (let i = 0; i < total; i += 1) {
    const hunk = hunks[i];
    if (hunk.from < 1 || hunk.from > state.doc.lines) continue;
    const prevLine = hunks[(i - 1 + total) % total].from;
    const nextLine = hunks[(i + 1) % total].from;
    const lineFrom = state.doc.line(hunk.from).from;
    builder.add(
      lineFrom,
      lineFrom,
      Decoration.widget({
        widget: new HunkNavigationWidget(i, total, prevLine, nextLine, hunk.kind, options),
        block: true,
        side: -1,
      }),
    );
  }
  return builder.finish();
}

export function diffHunkNavigationExtension(options: HunkNavigationOptions): Extension {
  const compute = (state: EditorState): DecorationSet => {
    const chunks = getChunks(state)?.chunks ?? [];
    if (!chunks.length) return Decoration.none;
    const hunks = chunks.map((chunk) => ({
      from: state.doc.lineAt(Math.min(state.doc.length, chunk.fromB)).number,
      kind: chunk.fromB === chunk.toB ? "deleted" as const : chunk.fromA === chunk.toA ? "added" as const : "modified" as const,
    }));
    return buildHunkNavDecorations(state, hunks, options);
  };
  return StateField.define<DecorationSet>({
    create: compute,
    update(value, tr) {
      return tr.docChanged ? compute(tr.state) : value;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
}

function changedLineHighlights(
  changes: readonly SourceChange[],
  decorationFor: (change: SourceChange) => Decoration | undefined,
): Extension {
  const lineBackgrounds = (view: EditorView) => {
    const ranges = [];
    const doc = view.state.doc;
    let last = 0;
    for (const visible of view.visibleRanges) {
      const end = doc.lineAt(visible.to).number;
      for (let line = Math.max(last + 1, doc.lineAt(visible.from).number); line <= end; line += 1) {
        const change = changeAtLine(changes, line);
        const decoration = change && decorationFor(change);
        if (decoration) ranges.push(decoration.range(doc.line(line).from));
      }
      last = end;
    }
    return Decoration.set(ranges);
  };
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    constructor(view: EditorView) { this.decorations = lineBackgrounds(view); }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) this.decorations = lineBackgrounds(update.view);
    }
  }, { decorations: (value) => value.decorations });
}

const diskUpdateHighlight = Decoration.line({ class: "cm-disk-updated-line" });

export function diskUpdateDecorations(changes: readonly SourceChange[]): Extension {
  return changedLineHighlights(changes, () => diskUpdateHighlight);
}

export function sourceChangeDecorations(
  changes: readonly SourceChange[],
  hunkNav?: HunkNavigationOptions,
): Extension {
  const highlight = changedLineHighlights(changes, change =>
    change.kind !== "deleted" ? backgrounds[change.kind] : undefined);
  const navField = hunkNav ? [StateField.define<DecorationSet>({
    create: (state) => buildHunkNavDecorations(state, changes, hunkNav),
    update(value, tr) {
      return tr.docChanged ? buildHunkNavDecorations(tr.state, changes, hunkNav) : value;
    },
    provide: (field) => EditorView.decorations.from(field),
  })] : [];
  return [highlight, ...navField, gutter({
    class: "cm-source-changes",
    lineMarker: (view, block) => {
      const change = changeAtLine(changes, view.state.doc.lineAt(block.from).number);
      return change ? markers[change.kind] : null;
    },
  })];
}
