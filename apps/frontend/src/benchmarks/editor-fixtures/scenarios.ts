// Engine-agnostic scenario spec for section 1 of
// docs/CODE_FILES_MONACO_MIGRATION_PLAN.md. Each scenario is plain data: an
// initial LF text, initial selections, a list of user actions and the expected
// text / selections / clipboard after a step. A CodeMirror runner lives in
// src/components/code-view/code-editor-baseline.test.tsx. A Monaco runner can
// execute the same list later without changing this file.
//
// Coordinates: zero-based line, UTF-16 column within that line, LF text.
// A selection keeps its direction (anchor -> head). `main` is the index of the
// primary selection after sorting ranges by document position. Expected values
// describe the target behavior (plan section 1, VS Code reference), not what
// CodeMirror happens to do today: baseline failures are recorded by the runner.

import {
  COLUMN_SAMPLE_KEY, COLUMN_SAMPLE_LINES, CONFIG_COLUMN_COPY, CONFIG_JSON, CONFIG_JSON_RENAMED, CONFIG_KEY_COLUMNS,
  CONFIG_KEY_ROWS, MIXED_LAYOUT, MIXED_LAYOUT_CELLS, MIXED_LAYOUT_TYPED, columnSample, columnSampleTyped, largeFile,
  longLine,
} from "./samples";

export interface TextPosition {
  line: number;
  column: number;
}

export interface SelectionSpec {
  anchor: TextPosition;
  head: TextPosition;
}

export interface SelectionsSpec {
  ranges: SelectionSpec[];
  /** Omitted when the reference behavior does not pin the primary selection. */
  main?: number;
}

/** A pointer position. `virtualColumns` are screen columns past the end of the line. */
export interface DragPoint extends TextPosition {
  virtualColumns?: number;
}

export interface FindQuery {
  search: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regexp?: boolean;
}

export type EditorAction =
  /** Replace all selections programmatically (setup, not a user gesture). */
  | { kind: "setSelections"; selections: SelectionsSpec }
  /** Shift+Option drag (macOS) / Shift+Alt drag (Windows, Linux). */
  | { kind: "columnDrag"; from: DragPoint; to: DragPoint }
  /** Plain primary-button drag without modifiers. */
  | { kind: "linearDrag"; from: DragPoint; to: DragPoint }
  /** Option click (macOS) / Alt click: add a cursor, or remove the one already there. */
  | { kind: "toggleCursorClick"; at: TextPosition }
  /** Shift+Option+Command+arrow (macOS) / Ctrl+Shift+Alt+arrow (Windows, Linux). */
  | { kind: "columnExtend"; direction: "up" | "down" | "left" | "right"; times?: number }
  /** Option+Command+Up/Down (macOS) / Ctrl+Alt+Up/Down. */
  | { kind: "addCursor"; direction: "above" | "below"; times?: number }
  /** Command+D / Ctrl+D. */
  | { kind: "selectNextOccurrence"; times?: number }
  /** Shift+Command+L / Ctrl+Shift+L, editor focused. */
  | { kind: "selectAllOccurrences" }
  | { kind: "selectAll" }
  | { kind: "escape" }
  /** Character input through the engine's normal typing path (auto-close, surround, etc. apply). */
  | { kind: "type"; text: string }
  | { kind: "deleteBackward" }
  | { kind: "newline" }
  /** Option+Up/Down / Alt+Up/Down. */
  | { kind: "moveLine"; direction: "up" | "down" }
  /** Shift+Option+Up/Down / Shift+Alt+Up/Down. */
  | { kind: "copyLine"; direction: "up" | "down" }
  | { kind: "undo" }
  | { kind: "redo" }
  /** Copy the current selections. `keyboard` is the native copy event. */
  | { kind: "copy"; via: "keyboard" | "toolbar" | "contextMenu" }
  /** Paste plain text that did not come from this editor. */
  | { kind: "paste"; text: string }
  /** Paste whatever the last `copy` step put on the clipboard, including engine metadata. */
  | { kind: "pasteClipboard" }
  /** Fold so that lines `startLine + 1 .. endLine` are hidden behind `startLine`. */
  | { kind: "fold"; startLine: number; endLine: number }
  /** Open the editor's find UI, apply the query and options, then go to the next match once. */
  | { kind: "find"; query: FindQuery }
  /** Replace all matches through the editor's find/replace UI. */
  | { kind: "replaceAll"; query: FindQuery; replace: string; inSelection?: boolean }
  /** Go to line (Ctrl+G), zero-based line here. */
  | { kind: "goToLine"; line: number }
  /** Switch to another file tab and back; the edit session survives, the view is recreated. */
  | { kind: "switchFileAndBack" };

export interface Expectation {
  text?: string;
  selections?: SelectionsSpec;
  selectionCount?: number;
  /** Every selection is an empty cursor. */
  collapsed?: boolean;
  clipboard?: string;
  /** Number of matches for the active find query. */
  matches?: number;
  /** Whether the find UI offers a replace entry. */
  replaceAvailable?: boolean;
}

export interface ScenarioStep {
  action: EditorAction;
  expect?: Expectation;
}

export type ScenarioArea = "column-multicursor" | "layout" | "clipboard" | "find-replace" | "input" | "navigation" | "large";

export interface AutoScenario {
  mode: "auto";
  id: string;
  area: ScenarioArea;
  title: string;
  /** Initial LF text. */
  text: string;
  /** File name; drives language support. Default `sample.txt`. */
  path?: string;
  readOnly?: boolean;
  initial?: SelectionsSpec;
  steps: ScenarioStep[];
  /** Where the expected behavior comes from. */
  reference: string;
}

/** Needs a real WebView, OS input method, system clipboard or paint timing. */
export interface ManualScenario {
  mode: "manual";
  id: string;
  area: ScenarioArea | "resources";
  title: string;
  reason: string;
  /** Section of docs/CODE_FILES_EDITOR_BASELINE.md holding the manual script. */
  script: string;
}

export type EditorScenario = AutoScenario | ManualScenario;

export const pos = (line: number, column: number): TextPosition => ({ line, column });
export const range = (anchor: TextPosition, head: TextPosition = anchor): SelectionSpec => ({ anchor, head });
const cursors = (...at: TextPosition[]): SelectionsSpec => ({ ranges: at.map((p) => range(p)) });

function rows(first: number, last: number, anchor: number, head: number): SelectionSpec[] {
  return Array.from({ length: last - first + 1 }, (_, i) => range(pos(first + i, anchor), pos(first + i, head)));
}

const { first: keyFirst, last: keyLast, count: keyCount } = CONFIG_KEY_ROWS;
const { from: keyFrom, to: keyTo } = CONFIG_KEY_COLUMNS;
const configBoxDown: SelectionsSpec = { ranges: rows(keyFirst, keyLast, keyFrom, keyTo), main: keyCount - 1 };
const configBoxUp: SelectionsSpec = { ranges: rows(keyFirst, keyLast, keyTo, keyFrom), main: 0 };
const configTyped = (main: number): SelectionsSpec => ({ ranges: rows(keyFirst, keyLast, keyFrom + 4, keyFrom + 4), main });
// The lone `}` on line 24 is shorter than the box. Ending the drag there in
// the blank area past it (column 1 + 8 virtual = screen column 9) must skip it.
const braceCorner: DragPoint = { line: 24, column: 1, virtualColumns: keyTo - 1 };
const configDragDown: EditorAction = { kind: "columnDrag", from: pos(keyFirst, keyFrom), to: braceCorner };

function replaceLines(text: string, first: number, last: number, from: string, to: string) {
  return text.split("\n").map((line, n) => n >= first && n <= last ? line.replaceAll(from, to) : line).join("\n");
}

const LARGE = largeFile();
const LONG = longLine();
const COLUMNS = columnSample();
const largeTyped = (() => {
  const lines = LARGE.split("\n");
  lines[5000] = "abc" + lines[5000];
  return lines.join("\n");
})();
const configLine5End = CONFIG_JSON.split("\n")[5].length;
const FIND_TEXT = "config Config CONFIG configX\nfoo_config = 1";
const VS_CODE = "VS Code 1.10x default behavior (docs/CODE_FILES_EDITOR_REVIEW.md source links)";
const PLAN = "docs/CODE_FILES_MONACO_MIGRATION_PLAN.md section 1";

export const EDITOR_SCENARIOS: readonly EditorScenario[] = [
  // Column selection and multiple cursors
  {
    mode: "auto", id: "config-rename", area: "column-multicursor", reference: PLAN,
    title: "23-row CONFIG -> HOST column rename, one undo restores text and selections",
    text: CONFIG_JSON, initial: cursors(pos(0, 0)),
    steps: [
      { action: configDragDown, expect: { selections: configBoxDown } },
      { action: { kind: "type", text: "HOST" }, expect: { text: CONFIG_JSON_RENAMED, selections: configTyped(keyCount - 1) } },
      { action: { kind: "undo" }, expect: { text: CONFIG_JSON, selections: configBoxDown } },
      { action: { kind: "redo" }, expect: { text: CONFIG_JSON_RENAMED, selectionCount: keyCount } },
    ],
  },
  {
    mode: "auto", id: "column-drag-reverse", area: "column-multicursor", reference: PLAN,
    title: "Column drag from bottom-right to top-left keeps direction; primary follows the drag",
    text: CONFIG_JSON,
    steps: [
      { action: { kind: "columnDrag", from: braceCorner, to: pos(keyFirst, keyFrom) }, expect: { selections: configBoxUp } },
      { action: { kind: "type", text: "HOST" }, expect: { text: CONFIG_JSON_RENAMED, selections: configTyped(0) } },
    ],
  },
  {
    mode: "auto", id: "column-keyboard-extend", area: "column-multicursor", reference: PLAN,
    title: "Keyboard column extend grows and shrinks the box from a fixed anchor",
    text: CONFIG_JSON, initial: cursors(pos(keyFirst, keyFrom)),
    steps: [
      { action: { kind: "columnExtend", direction: "right", times: 6 }, expect: { selections: { ranges: rows(1, 1, 3, 9) } } },
      { action: { kind: "columnExtend", direction: "down", times: 22 }, expect: { selections: { ranges: rows(1, 23, 3, 9), main: 22 } } },
      { action: { kind: "columnExtend", direction: "up", times: 11 }, expect: { selections: { ranges: rows(1, 12, 3, 9), main: 11 } } },
      { action: { kind: "columnExtend", direction: "left", times: 2 }, expect: { selections: { ranges: rows(1, 12, 3, 7), main: 11 } } },
    ],
  },
  {
    mode: "auto", id: "alt-click-toggle", area: "column-multicursor", reference: VS_CODE,
    title: "Alt/Option click adds a cursor and clicking it again removes it",
    text: "APP APP\nAPI", initial: cursors(pos(0, 0)),
    steps: [
      { action: { kind: "toggleCursorClick", at: pos(1, 2) }, expect: { selections: cursors(pos(0, 0), pos(1, 2)) } },
      { action: { kind: "toggleCursorClick", at: pos(1, 2) }, expect: { selections: cursors(pos(0, 0)) } },
    ],
  },
  {
    mode: "auto", id: "linear-drag", area: "column-multicursor", reference: PLAN,
    title: "Plain drag stays a single linear selection",
    text: "APP APP\nAPI",
    steps: [{ action: { kind: "linearDrag", from: pos(0, 1), to: pos(1, 2) }, expect: { selections: { ranges: [range(pos(0, 1), pos(1, 2))] } } }],
  },
  {
    mode: "auto", id: "add-cursor-below", area: "column-multicursor", reference: VS_CODE,
    title: "Add cursor below keeps the goal column across a short line",
    text: "abcd\nx\n1234", initial: cursors(pos(0, 3)),
    steps: [{ action: { kind: "addCursor", direction: "below", times: 2 }, expect: { selections: cursors(pos(0, 3), pos(1, 1), pos(2, 3)) } }],
  },
  {
    mode: "auto", id: "select-next-occurrence", area: "column-multicursor", reference: VS_CODE,
    title: "Cmd/Ctrl+D selects the word, then each next whole-word match",
    text: "APP APP\nAPI APP", initial: cursors(pos(0, 0)),
    steps: [
      { action: { kind: "selectNextOccurrence", times: 3 }, expect: { selections: { ranges: [range(pos(0, 0), pos(0, 3)), range(pos(0, 4), pos(0, 7)), range(pos(1, 4), pos(1, 7))] } } },
      { action: { kind: "type", text: "X" }, expect: { text: "X X\nAPI X" } },
    ],
  },
  {
    mode: "auto", id: "select-all-occurrences", area: "column-multicursor", reference: VS_CODE,
    title: "Shift+Cmd/Ctrl+L selects every match of the selection",
    text: "APP APP\nAPI APP", initial: { ranges: [range(pos(0, 0), pos(0, 3))] },
    steps: [{ action: { kind: "selectAllOccurrences" }, expect: { selections: { ranges: [range(pos(0, 0), pos(0, 3)), range(pos(0, 4), pos(0, 7)), range(pos(1, 4), pos(1, 7))] } } }],
  },
  {
    mode: "auto", id: "escape-collapse", area: "column-multicursor", reference: "docs/CODE_FILES_EDITOR_REVIEW.md",
    title: "Escape keeps one selection, a second Escape collapses it",
    text: "APP APP\nAPI APP", initial: { ranges: [range(pos(0, 0), pos(0, 3)), range(pos(0, 4), pos(0, 7)), range(pos(1, 4), pos(1, 7))] },
    steps: [
      { action: { kind: "escape" }, expect: { selectionCount: 1, collapsed: false } },
      { action: { kind: "escape" }, expect: { selectionCount: 1, collapsed: true } },
    ],
  },
  // Complex layout (logical part; visual geometry is manual)
  {
    mode: "auto", id: "mixed-tab-cjk-short", area: "layout", reference: PLAN,
    title: "Column box over tab, CJK, combining mark and a short row",
    text: MIXED_LAYOUT,
    steps: [
      {
        action: { kind: "columnDrag", from: pos(0, 4), to: pos(5, 5) },
        expect: { selections: { ranges: MIXED_LAYOUT_CELLS.flatMap((cell, line) => cell ? [range(pos(line, cell[0]), pos(line, cell[1]))] : []), main: 4 } },
      },
      { action: { kind: "type", text: "Z" }, expect: { text: MIXED_LAYOUT_TYPED } },
      { action: { kind: "undo" }, expect: { text: MIXED_LAYOUT } },
    ],
  },
  {
    mode: "auto", id: "fold-protects-hidden", area: "layout", reference: PLAN,
    title: "Column edit across a fold leaves hidden lines untouched",
    text: "abc {\nhidden\n}\ndef",
    steps: [
      { action: { kind: "fold", startLine: 0, endLine: 2 } },
      { action: { kind: "columnDrag", from: pos(0, 0), to: pos(3, 2) }, expect: { selections: { ranges: [range(pos(0, 0), pos(0, 2)), range(pos(3, 0), pos(3, 2))] } } },
      { action: { kind: "type", text: "X" }, expect: { text: "Xc {\nhidden\n}\nXf" } },
    ],
  },
  {
    mode: "auto", id: "column-past-end", area: "layout", reference: VS_CODE,
    title: "Column box entirely past the text puts a cursor at every line end",
    text: "a\nbb\nccc",
    steps: [
      { action: { kind: "columnDrag", from: { line: 0, column: 1, virtualColumns: 4 }, to: { line: 2, column: 3, virtualColumns: 4 } }, expect: { selectionCount: 3, collapsed: true } },
      { action: { kind: "type", text: "!" }, expect: { text: "a!\nbb!\nccc!" } },
    ],
  },
  // Copy and paste
  {
    mode: "auto", id: "copy-three-ways", area: "clipboard", reference: PLAN,
    title: "Keyboard, toolbar and context-menu copy give the same multi-selection text",
    text: CONFIG_JSON,
    steps: [
      { action: configDragDown },
      { action: { kind: "copy", via: "keyboard" }, expect: { clipboard: CONFIG_COLUMN_COPY } },
      { action: { kind: "copy", via: "toolbar" }, expect: { clipboard: CONFIG_COLUMN_COPY } },
      { action: { kind: "copy", via: "contextMenu" }, expect: { clipboard: CONFIG_COLUMN_COPY } },
    ],
  },
  {
    mode: "auto", id: "paste-distribute", area: "clipboard", reference: VS_CODE,
    title: "Pasting N lines into N cursors puts one line at each cursor",
    text: "abcd\nx\n1234", initial: cursors(pos(0, 3), pos(1, 1), pos(2, 3)),
    steps: [{ action: { kind: "paste", text: "A\nB\nC" }, expect: { text: "abcAd\nxB\n123C4" } }],
  },
  {
    mode: "auto", id: "paste-unequal", area: "clipboard", reference: VS_CODE,
    title: "Pasting a line count different from the cursor count inserts the full text at each cursor",
    text: "ab\ncd", initial: cursors(pos(0, 1), pos(1, 1)),
    steps: [{ action: { kind: "paste", text: "X\nY\nZ" }, expect: { text: "aX\nY\nZb\ncX\nY\nZd" } }],
  },
  {
    mode: "auto", id: "paste-trailing-newline", area: "clipboard", reference: VS_CODE,
    title: "A trailing newline does not stop N lines being distributed to N cursors",
    text: "abcd\nx\n1234", initial: cursors(pos(0, 3), pos(1, 1), pos(2, 3)),
    steps: [
      { action: { kind: "paste", text: "A\nB\nC\n" }, expect: { text: "abcAd\nxB\n123C4" } },
      { action: { kind: "undo" }, expect: { text: "abcd\nx\n1234", selections: cursors(pos(0, 3), pos(1, 1), pos(2, 3)) } },
      { action: { kind: "paste", text: "A\r\nB\r\nC\r\n" }, expect: { text: "abcAd\nxB\n123C4" } },
    ],
  },
  {
    mode: "auto", id: "paste-multiline-single-cursor", area: "clipboard", reference: PLAN,
    title: "Ordinary multi-line text pasted at one cursor stays a normal paste",
    text: "foo", initial: cursors(pos(0, 3)),
    steps: [{ action: { kind: "paste", text: "x\ny" }, expect: { text: "foox\ny", selections: cursors(pos(1, 1)) } }],
  },
  {
    mode: "auto", id: "block-paste-single-cursor", area: "clipboard", reference: "docs/CODE_FILES_EDITOR_REVIEW.md (columnSelectionPasteCommand); record Monaco differences separately",
    title: "A copied column block pasted at one cursor spreads over the following lines, padding short ones",
    text: "ab\ncd\n\nwxyz\nq",
    steps: [
      { action: { kind: "columnDrag", from: pos(0, 0), to: pos(1, 2) } },
      { action: { kind: "copy", via: "keyboard" }, expect: { clipboard: "ab\ncd" } },
      { action: { kind: "setSelections", selections: cursors(pos(3, 2)) } },
      { action: { kind: "pasteClipboard" }, expect: { text: "ab\ncd\n\nwxabyz\nq cd" } },
      { action: { kind: "undo" }, expect: { text: "ab\ncd\n\nwxyz\nq", selections: cursors(pos(3, 2)) } },
      { action: { kind: "paste", text: "ab\ncd" }, expect: { text: "ab\ncd\n\nwxab\ncdyz\nq" } },
    ],
  },
  // Find and replace
  {
    mode: "auto", id: "find-options", area: "find-replace", reference: VS_CODE,
    title: "Find honours match case, whole word and regular expressions",
    text: FIND_TEXT, initial: cursors(pos(0, 0)),
    steps: [
      { action: { kind: "find", query: { search: "config" } }, expect: { matches: 5 } },
      { action: { kind: "find", query: { search: "config", caseSensitive: true } }, expect: { matches: 3 } },
      { action: { kind: "setSelections", selections: cursors(pos(0, 0)) } },
      { action: { kind: "find", query: { search: "config", caseSensitive: true, wholeWord: true } }, expect: { matches: 1, selections: { ranges: [range(pos(0, 0), pos(0, 6))] } } },
      { action: { kind: "find", query: { search: "^foo_(\\w+)", regexp: true } }, expect: { matches: 1, selections: { ranges: [range(pos(1, 0), pos(1, 10))] } } },
    ],
  },
  {
    mode: "auto", id: "replace-all-capture", area: "find-replace", reference: PLAN,
    title: "Regex replace-all with a capture group renames keys only; one undo restores",
    text: CONFIG_JSON,
    steps: [
      { action: { kind: "replaceAll", query: { search: '"CONFIG_(\\w+)":', regexp: true, caseSensitive: true }, replace: '"HOST_$1":' }, expect: { text: CONFIG_JSON_RENAMED } },
      { action: { kind: "undo" }, expect: { text: CONFIG_JSON } },
    ],
  },
  {
    mode: "auto", id: "replace-in-selection", area: "find-replace", reference: PLAN,
    title: "Replace all limited to the selection leaves text outside it unchanged",
    text: CONFIG_JSON, initial: { ranges: [range(pos(1, 0), pos(5, configLine5End))] },
    steps: [
      { action: { kind: "replaceAll", query: { search: "CONFIG_", caseSensitive: true }, replace: "HOST_", inSelection: true }, expect: { text: replaceLines(CONFIG_JSON, 1, 5, "CONFIG_", "HOST_") } },
      { action: { kind: "undo" }, expect: { text: CONFIG_JSON } },
    ],
  },
  {
    mode: "auto", id: "readonly-no-write", area: "find-replace", reference: PLAN,
    title: "A read-only view rejects typing, paste and delete and offers no replace entry",
    text: CONFIG_JSON, readOnly: true, initial: cursors(pos(1, 3)),
    steps: [
      { action: { kind: "type", text: "X" } },
      { action: { kind: "paste", text: "Y" } },
      { action: { kind: "deleteBackward" }, expect: { text: CONFIG_JSON } },
      { action: { kind: "find", query: { search: "CONFIG" } }, expect: { replaceAvailable: false } },
    ],
  },
  // Continuous input
  {
    mode: "auto", id: "backspace-multi", area: "input", reference: VS_CODE,
    title: "Backspace at several cursors deletes one character at each",
    text: "ab\ncd\nef", initial: cursors(pos(0, 2), pos(1, 2), pos(2, 2)),
    steps: [{ action: { kind: "deleteBackward" }, expect: { text: "a\nc\ne", selections: cursors(pos(0, 1), pos(1, 1), pos(2, 1)) } }],
  },
  {
    mode: "auto", id: "auto-close-bracket", area: "input", path: "sample.json", reference: VS_CODE,
    title: "Typing [ in JSON inserts the pair; typing ] steps over it",
    text: "",
    steps: [
      { action: { kind: "type", text: "[" }, expect: { text: "[]", selections: cursors(pos(0, 1)) } },
      { action: { kind: "type", text: "]" }, expect: { text: "[]", selections: cursors(pos(0, 2)) } },
    ],
  },
  {
    mode: "auto", id: "quote-wrap", area: "input", path: "sample.json", reference: VS_CODE,
    title: "Typing a quote over a JSON selection surrounds it",
    text: "abc", initial: { ranges: [range(pos(0, 0), pos(0, 3))] },
    steps: [{ action: { kind: "type", text: '"' }, expect: { text: '"abc"', selections: { ranges: [range(pos(0, 1), pos(0, 4))] } } }],
  },
  {
    mode: "auto", id: "enter-indent-json", area: "input", path: "sample.json", reference: VS_CODE,
    title: "Enter between JSON braces opens an indented line",
    text: '{\n  "a": {}\n}', initial: cursors(pos(1, 8)),
    steps: [{ action: { kind: "newline" }, expect: { text: '{\n  "a": {\n    \n  }\n}', selections: cursors(pos(2, 4)) } }],
  },
  {
    mode: "auto", id: "enter-indent-plain", area: "input", reference: VS_CODE,
    title: "Enter in plain text keeps the previous line's indentation",
    text: "  foo", initial: cursors(pos(0, 5)),
    steps: [{ action: { kind: "newline" }, expect: { text: "  foo\n  ", selections: cursors(pos(1, 2)) } }],
  },
  {
    mode: "auto", id: "move-line", area: "input", reference: VS_CODE,
    title: "Move line down and up",
    text: "a\nb\nc", initial: cursors(pos(1, 0)),
    steps: [
      { action: { kind: "moveLine", direction: "down" }, expect: { text: "a\nc\nb", selections: cursors(pos(2, 0)) } },
      { action: { kind: "moveLine", direction: "up" }, expect: { text: "a\nb\nc", selections: cursors(pos(1, 0)) } },
      { action: { kind: "moveLine", direction: "up" }, expect: { text: "b\na\nc", selections: cursors(pos(0, 0)) } },
    ],
  },
  {
    mode: "auto", id: "copy-line-down", area: "input", reference: VS_CODE,
    title: "Copy line down puts the cursor on the new copy",
    text: "a\nb\nc", initial: cursors(pos(1, 0)),
    steps: [{ action: { kind: "copyLine", direction: "down" }, expect: { text: "a\nb\nb\nc", selections: cursors(pos(2, 0)) } }],
  },
  // Navigation and restore
  {
    mode: "auto", id: "go-to-line", area: "navigation", reference: PLAN,
    title: "Go to line 5000 in the 10k-line sample",
    text: LARGE, initial: cursors(pos(0, 0)),
    steps: [{ action: { kind: "goToLine", line: 4999 }, expect: { selections: cursors(pos(4999, 0)) } }],
  },
  {
    mode: "auto", id: "switch-restore-unedited", area: "navigation", reference: PLAN,
    title: "Switching tabs keeps the multi-selection of an unedited file",
    text: CONFIG_JSON,
    steps: [
      { action: configDragDown },
      { action: { kind: "switchFileAndBack" }, expect: { selections: configBoxDown } },
    ],
  },
  {
    mode: "auto", id: "switch-restore-edited", area: "navigation", reference: PLAN,
    title: "Switching tabs keeps unsaved text, cursors and undo history",
    text: CONFIG_JSON,
    steps: [
      { action: configDragDown },
      { action: { kind: "type", text: "HOST" } },
      { action: { kind: "switchFileAndBack" }, expect: { text: CONFIG_JSON_RENAMED, selections: configTyped(keyCount - 1) } },
      { action: { kind: "undo" }, expect: { text: CONFIG_JSON, selections: configBoxDown } },
    ],
  },
  // Large samples (functional; timing is informational in jsdom)
  {
    mode: "auto", id: "large-10k-typing", area: "large", reference: PLAN,
    title: "Typing and undo in the middle of the 10k-line sample",
    text: LARGE, initial: cursors(pos(5000, 0)),
    steps: [
      { action: { kind: "type", text: "abc" }, expect: { text: largeTyped, selections: cursors(pos(5000, 3)) } },
      { action: { kind: "undo" }, expect: { text: LARGE } },
    ],
  },
  {
    mode: "auto", id: "long-line-100k", area: "large", reference: PLAN,
    title: "Typing at the end of a 100k-character line and copying it all",
    text: LONG, initial: cursors(pos(0, LONG.length)),
    steps: [
      { action: { kind: "type", text: "x" }, expect: { text: LONG + "x" } },
      { action: { kind: "selectAll" } },
      { action: { kind: "copy", via: "keyboard" }, expect: { clipboard: LONG + "x" } },
    ],
  },
  {
    mode: "auto", id: "column-1000", area: "large", reference: PLAN,
    title: "1000-row column selection, typing and one undo",
    text: COLUMNS,
    steps: [
      { action: { kind: "columnDrag", from: pos(0, COLUMN_SAMPLE_KEY.from), to: pos(COLUMN_SAMPLE_LINES - 1, COLUMN_SAMPLE_KEY.to) }, expect: { selectionCount: COLUMN_SAMPLE_LINES } },
      { action: { kind: "type", text: "K" }, expect: { text: columnSampleTyped(), selectionCount: COLUMN_SAMPLE_LINES } },
      { action: { kind: "undo" }, expect: { text: COLUMNS, selectionCount: COLUMN_SAMPLE_LINES } },
    ],
  },
  // Manual: real WebView, OS input or paint required
  { mode: "manual", id: "mac-gestures", area: "column-multicursor", title: "macOS modifier gestures (Shift+Option drag, Option click, Shift+Option+Command arrows)", reason: "jsdom is not macOS: CodeMirror resolves Mod to Ctrl, and pointer hit-testing needs real layout", script: "M1" },
  { mode: "manual", id: "windows-gestures", area: "column-multicursor", title: "Windows Shift+Alt drag, Alt click, Ctrl+Shift+Alt arrows in WebView2", reason: "Alt key menu activation and pointer events depend on WebView2", script: "M1" },
  { mode: "manual", id: "selection-geometry", area: "layout", title: "Painted selection rectangles match text cells (CJK, tab, zoom)", reason: "jsdom has no layout or paint", script: "M2" },
  { mode: "manual", id: "soft-wrap-column", area: "layout", title: "Column selection with soft wrap on", reason: "Wrapped visual rows only exist with real layout", script: "M2" },
  { mode: "manual", id: "scroll-zoom-viewport-drag", area: "layout", title: "Horizontal scroll, zoom and drag beyond the viewport (auto-scroll)", reason: "Needs real scrolling and viewport virtualization", script: "M2" },
  { mode: "manual", id: "system-clipboard", area: "clipboard", title: "Cross-application copy and paste, CRLF clipboard, column block round-trip", reason: "System clipboard is not available in jsdom", script: "M3" },
  { mode: "manual", id: "ime-composition", area: "input", title: "Chinese IME: candidate selection, backspace in composition, no shortcut or autosave during composition", reason: "Requires the OS input method", script: "M4" },
  { mode: "manual", id: "shortcut-conflicts", area: "input", title: "Cmd+Shift+L vs sidebar, Cmd+[ / Cmd+] vs tab switch, Cmd+F vs global search", reason: "Needs the full App with workspace shortcuts and native menu", script: "M5" },
  { mode: "manual", id: "definition-search-navigation", area: "navigation", title: "Definition jump and back, project search result landing position", reason: "Needs language services and project search from the desktop backend", script: "M6" },
  { mode: "manual", id: "scroll-restore", area: "navigation", title: "Scroll position restore after tab switch", reason: "jsdom has no scroll geometry", script: "M6" },
  { mode: "manual", id: "resource-baseline", area: "resources", title: "Cold first open, input-to-paint P95, tab switch P95, memory, installer size", reason: "Needs packaged app, real paint timing and OS process metrics", script: "R" },
];
