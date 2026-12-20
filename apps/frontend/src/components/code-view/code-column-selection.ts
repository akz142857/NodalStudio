import { foldedRanges } from "@codemirror/language";
import { EditorSelection, EditorState, findClusterBreak, type ChangeSpec, type Extension, type SelectionRange } from "@codemirror/state";
import { EditorView, keymap, type Command } from "@codemirror/view";
import { maxCodeEditBytes } from "./code-edit-store";
import { fastMultiCursorEditing } from "./code-multi-cursor";

interface Corner {
  line: number;
  column: number;
}

// Keep the requested columns even when the active line is shorter. A new
// selection (typing, Escape, ordinary click, etc.) ends the gesture.
const rectangles = new WeakMap<EditorSelection, { anchor: Corner; head: Corner }>();

// Visual columns, not UTF-16 offsets. Snap to the nearer edge of a tab
// or wide grapheme. ASCII keys and spaces take the fast path.
const wide = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Emoji_Presentation}\u3000-\u303f\uff01-\uff60]/u;

function measure(text: string, tabSize: number, goal: number, limit = text.length) {
  let offset = 0;
  let column = 0;
  while (offset < limit && column < goal) {
    const code = text.charCodeAt(offset);
    const next = code < 128 && text.charCodeAt(offset + 1) < 128 ? offset + 1 : findClusterBreak(text, offset);
    const width = code === 9 ? tabSize - column % tabSize
      : code >= 128 && wide.test(text.slice(offset, next)) ? 2 : 1;
    if (goal - column <= width / 2) break;
    column += width;
    offset = next;
  }
  return { offset, column };
}

function cornerAt(state: EditorState, pos: number): Corner {
  const line = state.doc.lineAt(pos);
  return { line: line.number, column: measure(line.text, state.tabSize, Infinity, pos - line.from).column };
}

function pointerCorner(view: EditorView, event: MouseEvent): Corner {
  const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
  const corner = cornerAt(view.state, pos);
  // A drag can end in the blank space after a short line. Measure the
  // excess from its actual end, in the same screen pixels as clientX.
  if (view.state.doc.line(corner.line).to === pos) {
    const end = view.coordsAtPos(pos, -1);
    if (end && view.defaultCharacterWidth > 0) {
      corner.column += Math.max(0, Math.round((event.clientX - end.right) / view.defaultCharacterWidth));
    }
  }
  return corner;
}

// A fold joins its closing line to the header, even if it ends exactly
// at column zero. Only the prefix before the placeholder is safe to edit.
function* columnRows(view: EditorView, start: number, end: number) {
  const { doc } = view.state;
  const first = Math.min(start, end);
  const last = Math.max(start, end);
  const folds = foldedRanges(view.state).iter(doc.line(first).from);
  for (let n = first; n <= last; n++) {
    const line = doc.line(n);
    while (folds.value && folds.to < line.from) folds.next();
    if (folds.value && folds.from <= line.to) {
      n = doc.lineAt(view.lineBlockAt(line.from).to).number;
      if (folds.from >= line.from) yield { from: line.from, text: line.text.slice(0, folds.from - line.from) };
    } else {
      yield line;
    }
  }
}

function rectangle(view: EditorView, anchor: Corner, head: Corner) {
  const { state } = view;
  const { tabSize } = state;
  const left = Math.min(anchor.column, head.column);
  const right = Math.max(anchor.column, head.column);
  const ranges: SelectionRange[] = [];
  const carets: SelectionRange[] = [];
  for (const line of columnRows(view, anchor.line, head.line)) {
    const from = measure(line.text, tabSize, left);
    const to = left === right ? from : measure(line.text, tabSize, right);
    const start = line.from + from.offset;
    const end = line.from + to.offset;
    // Never mix empty carets with real ranges. Backspace and Delete at
    // an empty caret would remove an unselected character or newline.
    // Keep them for vertical drags and boxes beyond every line end.
    if (start === end) {
      carets.push(EditorSelection.cursor(start));
      continue;
    }
    ranges.push(anchor.column <= head.column
      ? EditorSelection.range(start, end) : EditorSelection.range(end, start));
  }
  const rows = ranges.length ? ranges : carets;
  if (!rows.length) return state.selection;
  const selection = EditorSelection.create(rows, head.line >= anchor.line ? rows.length - 1 : 0);
  rectangles.set(selection, { anchor, head });
  return selection;
}

function extendColumn(dx: number, dy: number): Command {
  return (view) => {
    const { state } = view;
    const { selection, doc } = state;
    const box = rectangles.get(selection);
    const anchor = box?.anchor ?? cornerAt(state, selection.main.anchor);
    const head = box?.head ?? cornerAt(state, selection.main.head);
    // Stop at the longest row, so reversing direction reacts immediately.
    if (dx > 0) {
      let atEnd = true;
      for (const line of columnRows(view, anchor.line, head.line)) {
        if (measure(line.text, state.tabSize, head.column).offset < line.text.length) {
          atEnd = false;
          break;
        }
      }
      if (atEnd) return true;
    }
    let line = head.line;
    if (dy) {
      const block = view.lineBlockAt(doc.line(line).from);
      if (dy > 0 && block.to < doc.length) line = doc.lineAt(block.to + 1).number;
      if (dy < 0 && block.from > 0) line = doc.lineAt(view.lineBlockAt(block.from - 1).from).number;
    }
    const next = rectangle(view, anchor, {
      line,
      column: Math.max(0, head.column + dx),
    });
    view.dispatch({ selection: next, scrollIntoView: true, userEvent: "select" });
    return true;
  };
}

const columnFormat = "application/x-nodal-column-selection";

function isColumnBlock(state: EditorState) {
  const { selection } = state;
  return rectangles.has(selection) && selection.ranges.length > 1 && !selection.main.empty;
}

// Toolbar and context-menu copies need the same DataTransfer as Cmd/Ctrl+C.
// A text-only clipboard API loses the block marker. Let the caller fall back
// to its regular writeText path when the browser denies native copy.
export function copyColumnBlock(view: EditorView) {
  if (!isColumnBlock(view.state)) return false;
  const document = view.dom.ownerDocument;
  if (!document.execCommand) return false;
  try {
    view.focus();
    return view.hasFocus && document.execCommand("copy");
  } catch {
    return false;
  }
}

function copyBlock(event: ClipboardEvent, view: EditorView) {
  const { state } = view;
  const data = event.clipboardData;
  if (!data || !view.hasFocus || !isColumnBlock(state)) return false;
  data.clearData();
  data.setData("text/plain", selectedText(state));
  try {
    data.setData(columnFormat, "1");
  } catch {
    // Some WebViews only accept standard formats. Keep the plain text.
  }
  if (event.type === "cut" && !state.readOnly) {
    view.dispatch({ changes: state.selection.ranges, userEvent: "delete.cut", scrollIntoView: true });
  }
  return true;
}

function pasteBlock(event: ClipboardEvent, view: EditorView) {
  const { state } = view;
  const { selection, doc } = state;
  const data = event.clipboardData;
  if (state.readOnly || selection.ranges.length !== 1 || !selection.main.empty ||
      data?.getData(columnFormat) !== "1") return false;
  const rows = data.getData("text/plain").split(/\r\n?|\n/);
  if (rows.length < 2) return false;

  const { line, column } = cornerAt(state, selection.main.head);
  // Use the exact cursor for the first insertion, including a cursor just
  // after a fold placeholder. Only subsequent lines need column mapping.
  const changes: ChangeSpec[] = [{ from: selection.main.head, insert: rows[0] }];
  let index = 1;
  let padding = 0;
  for (const target of columnRows(view, line, doc.lines)) {
    if (target.from <= selection.main.head) continue;
    const at = measure(target.text, state.tabSize, column);
    const spaces = at.offset === target.text.length ? Math.max(0, column - at.column) : 0;
    // A tall block pasted far to the right can multiply into gigabytes of
    // synthetic whitespace. Fall back to plain paste before allocating it.
    padding += spaces;
    if (padding > maxCodeEditBytes) return false;
    changes.push({ from: target.from + at.offset, insert: " ".repeat(spaces) + rows[index++] });
    if (index === rows.length) break;
  }
  if (index < rows.length) {
    if (padding + column * (rows.length - index) > maxCodeEditBytes) return false;
    const indent = " ".repeat(column);
    changes.push({ from: doc.length, insert: rows.slice(index).map((row) => "\n" + indent + row).join("") });
  }
  view.dispatch({
    changes, selection: EditorSelection.single(selection.main.head + rows[0].length),
    userEvent: "input.paste", scrollIntoView: true,
  });
  return true;
}

// Only source editors opt in. Keep Cmd/Ctrl-click free for definition links.
export const codeColumnSelection: Extension = [
  EditorState.allowMultipleSelections.of(true),
  fastMultiCursorEditing,
  EditorView.domEventHandlers({ copy: copyBlock, cut: copyBlock, paste: pasteBlock }),
  EditorView.clipboardInputFilter.of((text, state) => {
    // Strip exactly one line terminator only when it enables 1:1 distribution.
    const count = state.selection.ranges.length;
    if (count < 2 || !/[\r\n]$/.test(text)) return text;
    const trimmed = text.replace(/(?:\r\n?|\n)$/, "");
    return state.toText(trimmed).lines === count ? trimmed : text;
  }),
  EditorView.clickAddsSelectionRange.of((event) => event.altKey && !event.shiftKey && !event.metaKey && !event.ctrlKey),
  EditorView.mouseSelectionStyle.of((view, event) => {
    if (event.button !== 0 || !event.altKey || !event.shiftKey || event.metaKey || event.ctrlKey) return null;
    const anchor = pointerCorner(view, event);
    return {
      get: (move) => rectangle(view, anchor, pointerCorner(view, move)),
      update(update) {
        if (update.docChanged) {
          const pos = update.startState.doc.line(anchor.line).from;
          anchor.line = update.state.doc.lineAt(update.changes.mapPos(pos)).number;
        }
      },
    };
  }),
  keymap.of([
    { key: "Mod-Shift-Alt-ArrowUp", run: extendColumn(0, -1) },
    { key: "Mod-Shift-Alt-ArrowDown", run: extendColumn(0, 1) },
    { key: "Mod-Shift-Alt-ArrowLeft", run: extendColumn(-1, 0) },
    { key: "Mod-Shift-Alt-ArrowRight", run: extendColumn(1, 0) },
  ]),
];

export function selectedText(state: EditorState): string {
  return state.selection.ranges.filter((range) => !range.empty)
    .map((range) => state.sliceDoc(range.from, range.to)).join(state.lineBreak);
}
