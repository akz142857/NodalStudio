import { EditorSelection, EditorState, type SelectionRange, type TransactionSpec } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { replaceRanges, type RangeEdit } from "./code-multi-cursor";

// Deterministic PRNG so failures reproduce.
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
}

function randomState(random: () => number) {
  const alphabet = ["a", "b", " ", "\n", "\t", "中"];
  const length = Math.floor(random() * 40);
  let doc = "";
  for (let i = 0; i < length; i++) doc += alphabet[Math.floor(random() * alphabet.length)];
  const count = 1 + Math.floor(random() * 8);
  const ranges: SelectionRange[] = [];
  for (let i = 0; i < count; i++) {
    const a = Math.floor(random() * (doc.length + 1));
    const b = random() < 0.4 ? a : Math.floor(random() * (doc.length + 1));
    ranges.push(EditorSelection.range(a, b));
  }
  const selection = EditorSelection.create(ranges, Math.floor(random() * count));
  return EditorState.create({ doc, selection, extensions: EditorState.allowMultipleSelections.of(true) });
}

function reference(state: EditorState, edit: (range: SelectionRange, index: number) => RangeEdit): TransactionSpec {
  let index = 0;
  return state.changeByRange((range) => {
    const { from, to, insert, assoc } = edit(range, index++);
    return { changes: { from, to, insert }, range: EditorSelection.cursor(from + insert.length, assoc) };
  });
}

function outcome(state: EditorState, spec: TransactionSpec) {
  const next = state.update(spec).state;
  return {
    doc: next.doc.toString(),
    main: next.selection.mainIndex,
    ranges: next.selection.ranges.map((range) => [range.anchor, range.head]),
  };
}

describe("replaceRanges", () => {
  it("matches changeByRange for type-over, delete and per-range edits on random selections", () => {
    const random = rng(42);
    let fast = 0;
    let refused = 0;
    const words = ["", "x", "yz", "\n", "中文"];
    for (let round = 0; round < 6000; round++) {
      const state = randomState(random);
      const mode = round % 4;
      const typed = words[Math.floor(random() * words.length)];
      const perRange = Array.from({ length: state.selection.ranges.length }, () => words[Math.floor(random() * words.length)]);
      const edit = (range: SelectionRange, index: number): RangeEdit => {
        if (mode === 0) return { from: range.from, to: range.to, insert: typed };
        if (mode === 1) return { from: range.from, to: range.to, insert: "", assoc: range.from < range.head ? -1 : 1 };
        if (mode === 2) return { from: range.from, to: range.to, insert: perRange[index] };
        // Spans that widen past the range, as atomic ranges do.
        return { from: Math.max(0, range.from - 1), to: Math.min(state.doc.length, range.to + 1), insert: perRange[index] };
      };
      const spec = replaceRanges(state, edit);
      if (!spec) {
        refused++;
        continue;
      }
      fast++;
      expect(outcome(state, spec), JSON.stringify({ round, doc: state.doc.toString(), sel: state.selection.ranges.map((range) => [range.anchor, range.head]), mode, typed, perRange }))
        .toEqual(outcome(state, reference(state, edit)));
    }
    // The fast path must cover the common cases, not only refuse.
    expect(fast).toBeGreaterThan(refused);
  });

  it("refuses the one touching case where mapping keeps a cursor before an insertion", () => {
    // Cursor at 1 types "a" (pure insertion ending at 1); the next range starts at 1 and is deleted.
    const state = EditorState.create({
      doc: "0123",
      selection: EditorSelection.create([EditorSelection.cursor(1), EditorSelection.range(1, 3)], 0),
      extensions: EditorState.allowMultipleSelections.of(true),
    });
    const inserts = ["a", ""];
    expect(replaceRanges(state, (range, index) => ({ from: range.from, to: range.to, insert: inserts[index] }))).toBeNull();
  });

  it("types into 1000 cursors in linear time", () => {
    const lines = Array.from({ length: 1000 }, (_, n) => `  "CONFIG_${n}": ${n},`);
    const doc = lines.join("\n");
    let from = 0;
    const ranges = lines.map((line) => {
      const range = EditorSelection.range(from + 3, from + 9);
      from += line.length + 1;
      return range;
    });
    const state = EditorState.create({ doc, selection: EditorSelection.create(ranges), extensions: EditorState.allowMultipleSelections.of(true) });
    const edit = (range: SelectionRange): RangeEdit => ({ from: range.from, to: range.to, insert: "HOST" });
    const start = performance.now();
    const spec = replaceRanges(state, edit)!;
    const fastMs = performance.now() - start;
    const slowStart = performance.now();
    const slow = reference(state, edit);
    const slowMs = performance.now() - slowStart;
    expect(outcome(state, spec)).toEqual(outcome(state, slow));
    // Generous bound so loaded CI machines pass; the real ratio is far larger.
    expect(fastMs * 5).toBeLessThan(slowMs);
  });
});
