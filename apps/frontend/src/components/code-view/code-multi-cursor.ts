import { EditorSelection, type EditorState, Prec, type ChangeSpec, type Extension, type SelectionRange, type TransactionSpec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

// Multi-cursor edits without CodeMirror's quadratic `changeByRange`.
//
// `changeByRange` maps every earlier result range through each new change and
// composes the growing change set, so k ranges cost O(k²). With 1000 column
// cursors that was ~65 ms per keystroke before layout. Here the change set is
// built in one sorted pass and each new cursor is placed by a running offset.
//
// Claim. Let r_0 < … < r_{k-1} be the normalized ranges, and [f_i, t_i] ⊇ r_i
// the span edit i replaces, with t_{i-1} <= f_i. Replace each span with a
// string of length L_i and put cursor_i at f_i + L_i + D_i, where
// D_i = Σ_{j<i} (L_j − (t_j − f_j)). This equals what changeByRange produces
// for f(r_i) = { changes: {from: f_i, to: t_i, insert}, range: cursor(f_i + L_i) },
// except in one case, which `replaceRanges` refuses (falls back) instead:
//   a pure insertion (empty span, L_{i-1} > 0) ending at f_i = t_{i-1},
//   followed by an edit with L_i = 0 (a deletion starting at that point).
//
// Proof sketch. (a) Same document: the specs are sorted and pairwise
// disjoint, so ChangeSet.of applies them in one pass, in range order, exactly
// as the sequential composition does. (b) Later cursors: changeByRange maps
// cursor_i (own coordinates f_i + L_i) through every earlier change with
// assoc −1. Each earlier change ends at t_j <= f_i <= f_i + L_i. A position
// strictly after the change shifts by its delta. At equality (f_i = t_j and
// L_i = 0) mapPos shifts by the delta when the change deletes text (the
// position is the end of a deleted span), and does not when it is a pure
// insertion (assoc −1 keeps the cursor before it): the excluded case. Spans
// between j and i would have to be empty spans at one point, which normalized
// ranges cannot produce, so only j = i−1 can hit it.
// (c) Earlier cursors:
// change i starts in mapped coordinates at f_i + D_i >= cursor_j (telescoping
// over the gaps t_{m-1} <= f_m). A strictly later change leaves cursor_j
// alone; one starting exactly at cursor_j is either an insertion (assoc −1
// keeps the position) or a replacement whose start maps to itself. So no
// earlier cursor moves. (d) Both build EditorSelection.create(ranges, main),
// which normalizes (merges) identically. ∎
// The property test in code-multi-cursor.test.ts checks this against
// CodeMirror on random documents and selections.

export interface RangeEdit {
  from: number;
  to: number;
  insert: string;
  assoc?: -1 | 1;
}

/**
 * Applies one edit per selection range, where each edit replaces a span that
 * contains its range, and puts a cursor after each insertion. Returns null when
 * the fast path is not provably equivalent; the caller then falls back.
 */
export function replaceRanges(state: EditorState, edit: (range: SelectionRange, index: number) => RangeEdit): TransactionSpec | null {
  const { ranges, mainIndex } = state.selection;
  const changes: ChangeSpec[] = [];
  const cursors: SelectionRange[] = [];
  let delta = 0;
  let previous: { to: number; pureInsert: boolean } | null = null;
  for (let i = 0; i < ranges.length; i++) {
    const { from, to, insert, assoc } = edit(ranges[i], i);
    // Spans must stay sorted and disjoint, and the single excluded touching
    // case (see the claim above) is refused.
    if (from > ranges[i].from || to < ranges[i].to) return null;
    if (previous && (from < previous.to || (from === previous.to && previous.pureInsert && insert.length === 0))) return null;
    if (from !== to || insert) changes.push({ from, to, insert });
    cursors.push(EditorSelection.cursor(from + insert.length + delta, assoc));
    delta += insert.length - (to - from);
    previous = { to, pureInsert: from === to && insert.length > 0 };
  }
  return { changes, selection: EditorSelection.create(cursors, mainIndex) };
}

// Ranges below this count stay on CodeMirror's own path, which handles every
// input subtlety. Above it, typing is the dominant cost.
const FAST_PATH_MIN_RANGES = 2;

const fastTyping = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  const { main, ranges } = state.selection;
  // Only the plain "type over every selection" case. IME composition, edits
  // that do not cover exactly the main selection, and read-only views keep
  // the default behaviour.
  if (ranges.length < FAST_PATH_MIN_RANGES || from !== main.from || to !== main.to
    || view.composing || view.compositionStarted || state.readOnly) return false;
  const spec = replaceRanges(state, (range) => ({ from: range.from, to: range.to, insert: text }));
  if (!spec) return false;
  view.dispatch(state.update(spec, { userEvent: "input.type", scrollIntoView: true }));
  return true;
});

// Mirrors @codemirror/commands deleteBy for the all-non-empty case: same
// atomic-range expansion, cursor association, user event and announcement.
function deleteSelections() {
  return (view: EditorView) => {
    const { state } = view;
    const { ranges } = state.selection;
    // Cursors need character, grapheme and indent-unit logic: leave them to
    // CodeMirror. Only "delete every non-empty selection" is handled here.
    if (ranges.length < FAST_PATH_MIN_RANGES || state.readOnly || ranges.some((range) => range.empty)) return false;
    const atomic = state.facet(EditorView.atomicRanges).map((ranges) => ranges(view));
    const skip = (pos: number, forward: boolean) => {
      for (const set of atomic) set.between(pos, pos, (from, to) => {
        if (from < pos && to > pos) pos = forward ? to : from;
      });
      return pos;
    };
    const spec = replaceRanges(state, (range) => {
      const from = skip(range.from, false);
      return { from, to: skip(range.to, true), insert: "", assoc: from < range.head ? -1 : 1 };
    });
    if (!spec) return false;
    view.dispatch(state.update(spec, {
      scrollIntoView: true, userEvent: "delete.selection",
      effects: EditorView.announce.of(state.phrase("Selection deleted")),
    }));
    return true;
  };
}

export const fastMultiCursorEditing: Extension = [
  Prec.low(fastTyping),
  Prec.high(keymap.of([
    { key: "Backspace", run: deleteSelections() },
    { key: "Delete", run: deleteSelections() },
  ])),
];
