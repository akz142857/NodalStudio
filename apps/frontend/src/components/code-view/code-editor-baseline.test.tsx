import { foldEffect } from "@codemirror/language";
import { getSearchQuery } from "@codemirror/search";
import { EditorSelection, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  EDITOR_SCENARIOS, type AutoScenario, type DragPoint, type EditorAction, type Expectation, type FindQuery,
  type SelectionsSpec,
} from "../../benchmarks/editor-fixtures/scenarios";
import { COLUMN_SAMPLE_KEY, COLUMN_SAMPLE_LINES, columnSample, largeFile, longLine } from "../../benchmarks/editor-fixtures/samples";
import { CodeReviewReader, type ReadingPosition } from "./CodeReviewReader";
import { CodeEditStore } from "./code-edit-store";

// M0 baseline (docs/CODE_FILES_EDITOR_BASELINE.md): run the engine-agnostic
// scenarios against the real Files editor (CodeReviewReader with its
// CodeMirror extensions, edit store, toolbar and context menu).
//
// Only layout is mocked: x = UTF-16 offset in the line plus virtual columns,
// y = one-based line number, character width 1. Key, mouse, clipboard and
// input events go through CodeMirror's real handlers. Typing calls the
// editor's input handlers exactly like a DOM text insertion would.
//
// BASELINE records today's outcome per scenario. A "fail" is a reproducible
// gap against the scenario's expected (target) behavior, not a broken test:
// the test asserts the outcome equals the record, so CI stays green while any
// drift (a fix or a regression) is flagged and the record must be updated.
//
// "jsdom" marks a scenario this runner cannot judge without real layout; it is
// skipped here and covered by the manual WebView script instead.
const BASELINE: Record<string, "pass" | "fail" | "jsdom"> = {
  "config-rename": "pass",
  "column-drag-reverse": "pass",
  "column-keyboard-extend": "pass",
  "alt-click-toggle": "pass",
  "linear-drag": "pass",
  "add-cursor-below": "jsdom", // moveVertically hit-tests real line geometry (internal posAtCoords, not mockable)
  "select-next-occurrence": "pass",
  "select-all-occurrences": "pass",
  "escape-collapse": "pass",
  "mixed-tab-cjk-short": "pass",
  "fold-protects-hidden": "pass",
  "column-past-end": "pass",
  "copy-three-ways": "pass",
  "paste-distribute": "pass",
  "paste-unequal": "pass",
  "paste-trailing-newline": "pass",
  "paste-multiline-single-cursor": "pass",
  "block-paste-single-cursor": "pass",
  "find-options": "pass",
  "replace-all-capture": "pass",
  "replace-in-selection": "pass",
  "readonly-no-write": "pass",
  "backspace-multi": "pass",
  "auto-close-bracket": "pass",
  "quote-wrap": "pass",
  "enter-indent-json": "pass",
  "enter-indent-plain": "pass",
  "move-line": "pass",
  "copy-line-down": "pass",
  "go-to-line": "pass",
  "switch-restore-unedited": "pass",
  "switch-restore-edited": "pass",
  "large-10k-typing": "pass",
  "long-line-100k": "pass",
  "column-1000": "pass",
};

class Unsupported extends Error {}

beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
});
afterAll(() => {
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});

function mockLayout(view: EditorView) {
  const at = (line: number, column: number) => {
    const row = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, Math.round(line))));
    return Math.min(row.from + Math.max(0, Math.round(column)), row.to);
  };
  vi.spyOn(view, "posAtCoords").mockImplementation(({ x, y }) => at(y, x));
  vi.spyOn(view, "posAndSideAtCoords").mockImplementation(({ x, y }) => ({ pos: at(y, x), assoc: 1 }));
  vi.spyOn(view, "coordsAtPos").mockImplementation((pos) => {
    const row = view.state.doc.lineAt(pos);
    const x = pos - row.from;
    return { left: x, right: x, top: row.number, bottom: row.number + 1 };
  });
  vi.spyOn(view, "defaultCharacterWidth", "get").mockReturnValue(1);
  vi.spyOn(view, "defaultLineHeight", "get").mockReturnValue(1);
}

async function mountEditor(scenario: AutoScenario) {
  const path = scenario.path ?? "sample.txt";
  const copy = vi.fn<(text: string) => void>();
  const store = new CodeEditStore();
  let position: ReadingPosition | undefined;
  const ui = () => <CodeReviewReader path={path} text={scenario.text} heading={null} comparison=""
    readPosition={() => position} onPosition={(value) => { position = value; }}
    edit={scenario.readOnly ? undefined : { store, version: "v1" }} onCopy={copy} />;
  let rendered = render(ui());
  const find = async () => {
    // JSON loads its language asynchronously; the view appears after that.
    const view = EditorView.findFromDOM(await screen.findByRole("textbox", { name: path }))!;
    mockLayout(view);
    return view;
  };
  let view = await find();
  return {
    copy,
    get view() { return view; },
    unmount: () => rendered.unmount(),
    async remount() {
      rendered.unmount();
      rendered = render(ui());
      view = await find();
    },
  };
}

const toOffset = (state: EditorState, line: number, column: number) => {
  const row = state.doc.line(line + 1);
  if (column > row.length) throw new Error(`column ${column} past end of line ${line}`);
  return row.from + column;
};

function toSelection(state: EditorState, spec: SelectionsSpec) {
  return EditorSelection.create(spec.ranges.map(({ anchor, head }) =>
    EditorSelection.range(toOffset(state, anchor.line, anchor.column), toOffset(state, head.line, head.column))), spec.main ?? 0);
}

function fromSelection(state: EditorState): Required<SelectionsSpec> {
  const point = (offset: number) => {
    const line = state.doc.lineAt(offset);
    return { line: line.number - 1, column: offset - line.from };
  };
  return {
    ranges: state.selection.ranges.map((r) => ({ anchor: point(r.anchor), head: point(r.head) })),
    main: state.selection.mainIndex,
  };
}

const describeSelections = (s: SelectionsSpec) => s.ranges.length > 6
  ? `${s.ranges.length} ranges, first ${JSON.stringify(s.ranges[0])}, main ${s.main}`
  : JSON.stringify(s);

const describeText = (text: string) => text.length > 120 ? `${text.length} chars, ${JSON.stringify(text.slice(0, 60))}…` : JSON.stringify(text);

function matchCount(state: EditorState) {
  const query = getSearchQuery(state);
  if (!query.search || !query.valid) return 0;
  const cursor = query.getCursor(state);
  let count = 0;
  while (!cursor.next().done) count++;
  return count;
}

function findPanel(view: EditorView) {
  return view.dom.querySelector<HTMLElement>(".code-review-find");
}

function checkExpectation(view: EditorView, expected: Expectation, clipboard: string | null): string | undefined {
  const { state } = view;
  const problems: string[] = [];
  if (expected.text !== undefined && state.doc.toString() !== expected.text) {
    problems.push(`text ${describeText(state.doc.toString())} != ${describeText(expected.text)}`);
  }
  const actual = fromSelection(state);
  if (expected.selections) {
    const sameRanges = JSON.stringify(actual.ranges) === JSON.stringify(expected.selections.ranges);
    const sameMain = expected.selections.main === undefined || expected.selections.main === actual.main;
    if (!sameRanges || !sameMain) problems.push(`selections ${describeSelections(actual)} != ${describeSelections(expected.selections)}`);
  }
  if (expected.selectionCount !== undefined && actual.ranges.length !== expected.selectionCount) {
    problems.push(`selection count ${actual.ranges.length} != ${expected.selectionCount}`);
  }
  if (expected.collapsed !== undefined && state.selection.ranges.every((r) => r.empty) !== expected.collapsed) {
    problems.push(`collapsed ${!expected.collapsed} != ${expected.collapsed}`);
  }
  if (expected.clipboard !== undefined && clipboard !== expected.clipboard) {
    problems.push(`clipboard ${clipboard === null ? "(nothing copied)" : describeText(clipboard)} != ${describeText(expected.clipboard)}`);
  }
  if (expected.matches !== undefined && matchCount(state) !== expected.matches) {
    problems.push(`matches ${matchCount(state)} != ${expected.matches}`);
  }
  if (expected.replaceAvailable !== undefined && Boolean(findPanel(view)?.querySelector("[aria-expanded]")) !== expected.replaceAvailable) {
    problems.push(`replace entry ${!expected.replaceAvailable} != ${expected.replaceAvailable}`);
  }
  return problems.length ? problems.join("; ") : undefined;
}

/** Character input as the DOM observer delivers it: input handlers first, then the default insert. */
function typeText(view: EditorView, text: string) {
  // contenteditable=false in a read-only view: the browser produces no input.
  if (view.state.readOnly || !view.state.facet(EditorView.editable)) return;
  for (const char of text) {
    act(() => {
      const { from, to } = view.state.selection.main;
      const insert = () => view.state.update(view.state.replaceSelection(char), { userEvent: "input.type", scrollIntoView: true });
      const handled = view.state.facet(EditorView.inputHandler).some((handler) => handler(view, from, to, char, insert));
      if (!handled) view.dispatch(insert());
    });
  }
}

const arrow = { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", above: "ArrowUp", below: "ArrowDown" } as const;
const clientPoint = (point: DragPoint) => ({ clientX: point.column + (point.virtualColumns ?? 0), clientY: point.line + 1 });

function drag(view: EditorView, from: DragPoint, to: DragPoint, column: boolean) {
  const modifiers = { altKey: column, shiftKey: column };
  fireEvent.mouseDown(view.contentDOM, { ...clientPoint(from), buttons: 1, detail: 1, ...modifiers });
  fireEvent.mouseMove(document, { ...clientPoint(to), buttons: 1, ...modifiers });
  fireEvent.mouseUp(document, { ...clientPoint(to), ...modifiers });
}

function key(view: EditorView, init: KeyboardEventInit & { keyCode?: number }, times = 1) {
  for (let n = 0; n < times; n++) fireEvent.keyDown(view.contentDOM, init);
}

function openFind(view: EditorView, query: FindQuery) {
  if (!findPanel(view)) key(view, { key: "f", ctrlKey: true });
  const panel = findPanel(view);
  if (!panel) throw new Unsupported("Ctrl+F did not open the find panel");
  const [matchCase, wholeWord, regexp] = panel.querySelectorAll<HTMLButtonElement>(".code-review-find-options button");
  for (const [button, wanted] of [[matchCase, query.caseSensitive], [wholeWord, query.wholeWord], [regexp, query.regexp]] as const) {
    if ((button.getAttribute("aria-pressed") === "true") !== Boolean(wanted)) fireEvent.click(button);
  }
  const field = panel.querySelector<HTMLInputElement>(".code-review-find-field")!;
  fireEvent.input(field, { target: { value: query.search } });
  return field;
}

interface Session {
  view: EditorView;
  copy: ReturnType<typeof vi.fn<(text: string) => void>>;
  remount: () => Promise<void>;
  clipboard: Map<string, string>;
}

async function perform(session: Session, action: EditorAction) {
  const { view } = session;
  switch (action.kind) {
    case "setSelections":
      act(() => view.dispatch({ selection: toSelection(view.state, action.selections) }));
      return;
    case "columnDrag":
    case "linearDrag":
      return drag(view, action.from, action.to, action.kind === "columnDrag");
    case "toggleCursorClick": {
      const point = clientPoint(action.at);
      fireEvent.mouseDown(view.contentDOM, { ...point, buttons: 1, detail: 1, altKey: true });
      fireEvent.mouseUp(document, { ...point, altKey: true });
      return;
    }
    case "columnExtend":
      return key(view, { key: arrow[action.direction], ctrlKey: true, altKey: true, shiftKey: true }, action.times);
    case "addCursor":
      return key(view, { key: arrow[action.direction], ctrlKey: true, altKey: true }, action.times);
    case "selectNextOccurrence":
      return key(view, { key: "d", ctrlKey: true }, action.times);
    case "selectAllOccurrences":
      return key(view, { key: "L", keyCode: 76, ctrlKey: true, shiftKey: true });
    case "selectAll":
      return key(view, { key: "a", ctrlKey: true });
    case "escape":
      return key(view, { key: "Escape" });
    case "type":
      return typeText(view, action.text);
    case "deleteBackward":
      return key(view, { key: "Backspace" });
    case "newline":
      return key(view, { key: "Enter" });
    case "moveLine":
      return key(view, { key: arrow[action.direction], altKey: true });
    case "copyLine":
      return key(view, { key: arrow[action.direction], altKey: true, shiftKey: true });
    case "undo":
      return key(view, { key: "z", ctrlKey: true });
    case "redo":
      return key(view, { key: "y", ctrlKey: true });
    case "copy": {
      session.clipboard.clear();
      if (action.via === "keyboard") {
        // A keyboard copy happens with the editor focused; CodeMirror ignores
        // copy events while the DOM selection is outside its content.
        act(() => view.focus());
        fireEvent.copy(view.contentDOM, { clipboardData: {
          clearData: () => session.clipboard.clear(),
          setData: (type: string, value: string) => session.clipboard.set(type, value),
          getData: (type: string) => session.clipboard.get(type) ?? "",
        } });
        return;
      }
      session.copy.mockClear();
      if (action.via === "toolbar") {
        fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
      } else {
        fireEvent.contextMenu(view.contentDOM);
        fireEvent.click(screen.getByRole("menuitem", { name: "Copy Selection" }));
      }
      const text = session.copy.mock.lastCall?.[0];
      if (text !== undefined) session.clipboard.set("text/plain", text);
      return;
    }
    case "paste":
    case "pasteClipboard": {
      const data = action.kind === "paste" ? new Map([["text/plain", action.text]]) : session.clipboard;
      fireEvent.paste(view.contentDOM, { clipboardData: { getData: (type: string) => data.get(type) ?? "" } });
      return;
    }
    case "fold":
      act(() => view.dispatch({ effects: foldEffect.of({
        from: view.state.doc.line(action.startLine + 1).to, to: view.state.doc.line(action.endLine + 1).to,
      }) }));
      return;
    case "find": {
      const field = openFind(view, action.query);
      fireEvent.keyDown(field, { key: "Enter" });
      return;
    }
    case "replaceAll": {
      openFind(view, action.query);
      const panel = within(findPanel(view)!);
      const toggle = panel.getByRole("button", { name: "Toggle replace" });
      if (toggle.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
      fireEvent.input(panel.getByRole("textbox", { name: "Replace with" }), { target: { value: action.replace } });
      fireEvent.click(panel.getByRole("button", { name: action.inSelection ? "Replace in selection" : "Replace all" }));
      return;
    }
    case "goToLine": {
      key(view, { key: "g", ctrlKey: true });
      const field = view.dom.querySelector<HTMLInputElement>(".cm-goto-line input[name=line]");
      if (!field) throw new Unsupported("Ctrl+G did not open the go-to-line dialog");
      field.value = String(action.line + 1);
      const target = view.state.doc.line(action.line + 1).from;
      fireEvent.submit(field.form!);
      await waitFor(() => expect(view.state.selection.main.head).toBe(target));
      return;
    }
    case "switchFileAndBack":
      await session.remount();
      return;
  }
}

type Outcome = { status: "pass" } | { status: "fail"; detail: string };

async function runScenario(scenario: AutoScenario): Promise<Outcome> {
  const mounted = await mountEditor(scenario);
  const session: Session = {
    get view() { return mounted.view; }, copy: mounted.copy, remount: () => mounted.remount(), clipboard: new Map(),
  };
  if (scenario.initial) {
    const initial = scenario.initial;
    act(() => session.view.dispatch({ selection: toSelection(session.view.state, initial) }));
  }
  for (const [index, step] of scenario.steps.entries()) {
    try {
      await perform(session, step.action);
    } catch (error) {
      if (error instanceof Unsupported) return { status: "fail", detail: `step ${index} ${step.action.kind}: ${error.message}` };
      throw error;
    }
    const problem = step.expect && checkExpectation(session.view, step.expect, session.clipboard.get("text/plain") ?? null);
    if (problem) return { status: "fail", detail: `step ${index} ${step.action.kind}: ${problem}` };
  }
  return { status: "pass" };
}

const autoScenarios = EDITOR_SCENARIOS.filter((s): s is AutoScenario => s.mode === "auto");

describe("CodeMirror Files editor baseline", () => {
  it("records every automatic scenario exactly once", () => {
    expect(Object.keys(BASELINE).sort()).toEqual(autoScenarios.map((s) => s.id).sort());
  });

  for (const scenario of autoScenarios) {
    const title = `${scenario.id}: ${scenario.title}`;
    if (BASELINE[scenario.id] === "jsdom") {
      it.skip(`${title} (needs real layout, see manual script)`, () => undefined);
      continue;
    }
    it(title, async () => {
      const outcome = await runScenario(scenario);
      const line = outcome.status === "pass" ? "pass" : `fail — ${outcome.detail}`;
      if (import.meta.env.VITE_EDITOR_BASELINE_REPORT === "1") process.stdout.write(`[baseline] ${scenario.id}: ${line}\n`);
      expect(outcome.status, line).toBe(BASELINE[scenario.id]);
    }, 30_000);
  }
});

it("replaces only complete matches in disjoint selections and restores whole-file search", async () => {
  const { view } = await mountEditor({
    mode: "auto", id: "replace-scope", area: "find-replace", title: "", reference: "", text: "foo foo foo foo", steps: [],
  });
  openFind(view, { search: "foo" });
  const panel = within(findPanel(view)!);
  fireEvent.click(panel.getByRole("button", { name: "Toggle replace" }));
  const scoped = panel.getByRole("button", { name: "Replace in selection" });
  const all = panel.getByRole("button", { name: "Replace all" });
  expect(scoped).toBeDisabled();
  act(() => view.dispatch({ selection: EditorSelection.create([
    EditorSelection.range(0, 3), EditorSelection.range(5, 7), EditorSelection.range(15, 12),
  ]) }));
  openFind(view, { search: "(", regexp: true });
  expect(scoped).toBeDisabled();
  expect(all).toBeDisabled();
  openFind(view, { search: "(foo)", regexp: true });
  fireEvent.input(panel.getByRole("textbox", { name: "Replace with" }), { target: { value: "bar" } });
  fireEvent.click(scoped);
  expect(view.state.doc.toString()).toBe("bar foo foo bar");
  expect(matchCount(view.state)).toBe(2);
  fireEvent.click(all);
  expect(view.state.doc.toString()).toBe("bar bar bar bar");
});

async function replaceEditor(text: string, readOnly = false) {
  const { view } = await mountEditor({
    mode: "auto", id: "replace-one", area: "find-replace", title: "", reference: "", text, readOnly, steps: [],
  });
  return view;
}

it("replaces one regex match at a time, advances after a length change and undoes one step", async () => {
  const view = await replaceEditor("foo1 foo2 foo3");
  openFind(view, { search: "foo(\\d)", regexp: true });
  const panel = within(findPanel(view)!);
  fireEvent.click(panel.getByRole("button", { name: "Toggle replace" }));
  const input = panel.getByRole("textbox", { name: "Replace with" });
  const one = panel.getByRole("button", { name: "Replace" });
  fireEvent.input(input, { target: { value: "x$1" } });
  expect(panel.getByRole("status")).toHaveTextContent("Match 1 of 3");
  fireEvent.click(one);
  expect(view.state.doc.toString()).toBe("x1 foo2 foo3");
  expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe("foo2");
  expect(input).toHaveFocus();
  expect(panel.getByRole("status")).toHaveTextContent("Match 1 of 2");
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(view.state.doc.toString()).toBe("x1 foo2 foo3");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.state.doc.toString()).toBe("x1 x2 foo3");
  key(view, { key: "z", ctrlKey: true });
  expect(view.state.doc.toString()).toBe("x1 foo2 foo3");
});

it("opens replace with Ctrl+H, previews the first match, wraps and deletes only one occurrence", async () => {
  const view = await replaceEditor("foo a foo");
  key(view, { key: "h", ctrlKey: true });
  const panel = within(findPanel(view)!);
  const field = panel.getByRole("searchbox");
  const input = panel.getByRole("textbox", { name: "Replace with" });
  const one = panel.getByRole("button", { name: "Replace" });
  expect(field).toHaveFocus();
  expect(one).toBeDisabled();
  for (const value of ["f", "fo", "foo"]) fireEvent.input(field, { target: { value } });
  expect(panel.getByRole("status")).toHaveTextContent("Match 1 of 2");
  fireEvent.keyDown(field, { key: "Enter" });
  expect(view.state.doc.toString()).toBe("foo a foo");
  expect(panel.getByRole("status")).toHaveTextContent("Match 2 of 2");
  fireEvent.keyDown(field, { key: "h", ctrlKey: true });
  expect(input).toHaveFocus();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.state.doc.toString()).toBe("foo a ");
  expect(view.state.selection.main.from).toBe(0);
  expect(view.state.selection.main.to).toBe(3);
  fireEvent.keyDown(input, { key: "!", keyCode: 49, ctrlKey: true, shiftKey: true });
  expect(view.state.doc.toString()).toBe(" a ");
  expect(one).toBeDisabled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.state.doc.toString()).toBe(" a ");
});

it("locates a match before replacing an unrelated selection and respects invalid queries", async () => {
  const view = await replaceEditor("abc foo foo");
  act(() => view.dispatch({ selection: { anchor: 0, head: 3 } }));
  openFind(view, { search: "foo" });
  const panel = within(findPanel(view)!);
  fireEvent.click(panel.getByRole("button", { name: "Toggle replace" }));
  const one = panel.getByRole("button", { name: "Replace" });
  fireEvent.click(one);
  expect(view.state.doc.toString()).toBe("abc foo foo");
  expect(view.state.selection.main.from).toBe(4);
  openFind(view, { search: "(", regexp: true });
  expect(one).toBeDisabled();
});

it("does not expose replace shortcuts in read-only views", async () => {
  const view = await replaceEditor("foo", true);
  key(view, { key: "h", ctrlKey: true });
  expect(findPanel(view)).toBeNull();
  openFind(view, { search: "foo" });
  expect(within(findPanel(view)!).queryByRole("button", { name: "Replace" })).toBeNull();
  key(view, { key: "!", keyCode: 49, ctrlKey: true, shiftKey: true });
  expect(view.state.doc.toString()).toBe("foo");
});

it("pairs and removes brackets across cursors and leaves pasted brackets alone", async () => {
  const { view } = await mountEditor({
    mode: "auto", id: "pair", area: "input", title: "", reference: "", text: "\n", path: "pair.json", steps: [],
  });
  act(() => view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(1)]) }));
  typeText(view, "[");
  expect(view.state.doc.toString()).toBe("[]\n[]");
  key(view, { key: "Backspace" });
  expect(view.state.doc.toString()).toBe("\n");
  fireEvent.paste(view.contentDOM, { clipboardData: { getData: () => "[" } });
  expect(view.state.doc.toString()).toBe("[\n[");
});

it("wraps reversed column selections in quotes and restores them in one undo", async () => {
  const { view } = await mountEditor({
    mode: "auto", id: "quotes", area: "input", title: "", reference: "", text: "abc\ndef", path: "keys.json", steps: [],
  });
  drag(view, { line: 1, column: 3 }, { line: 0, column: 0 }, true);
  const before = fromSelection(view.state);
  typeText(view, '"');
  expect(view.state.doc.toString()).toBe('"abc"\n"def"');
  expect(view.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([[4, 1], [10, 7]]);
  key(view, { key: "z", ctrlKey: true });
  expect(view.state.doc.toString()).toBe("abc\ndef");
  expect(fromSelection(view.state)).toEqual(before);
});

// Opt-in. Synchronous jsdom dispatch through the React commit only: no paint,
// no real layout. Use as a same-machine trend line, not as input latency.
describe.runIf(import.meta.env.VITE_EDITOR_BASELINE_REPORT === "1")("CodeMirror large-sample timings (jsdom)", () => {
  function report(label: string, samples: number[]) {
    const sorted = [...samples].sort((a, b) => a - b);
    const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
    process.stdout.write(`[timing] ${label}: n=${sorted.length} median ${pick(0.5).toFixed(3)} ms, p95 ${pick(0.95).toFixed(3)} ms\n`);
  }
  function typing(view: EditorView, count: number) {
    const ms: number[] = [];
    for (let n = 0; n < count + 5; n++) {
      const start = performance.now();
      typeText(view, "x");
      if (n >= 5) ms.push(performance.now() - start);
    }
    return ms;
  }
  const base = (text: string): AutoScenario => ({ mode: "auto", id: "timing", area: "large", title: "", reference: "", text, steps: [] });

  it("types into the 10k-line sample, the 100k-char line and 1000 column cursors", async () => {
    const large = await mountEditor(base(largeFile()));
    act(() => large.view.dispatch({ selection: { anchor: large.view.state.doc.line(5001).from } }));
    report("10k lines, 1 cursor, keystroke", typing(large.view, 100));
    large.unmount();
    const long = await mountEditor(base(longLine()));
    act(() => long.view.dispatch({ selection: { anchor: long.view.state.doc.length } }));
    report("100k-char line, 1 cursor, keystroke", typing(long.view, 100));
    long.unmount();
    const columns = await mountEditor(base(columnSample()));
    const start = performance.now();
    drag(columns.view, { line: 0, column: COLUMN_SAMPLE_KEY.from }, { line: COLUMN_SAMPLE_LINES - 1, column: COLUMN_SAMPLE_KEY.to }, true);
    process.stdout.write(`[timing] 1000-row column drag (down+move+up): ${(performance.now() - start).toFixed(3)} ms\n`);
    expect(columns.view.state.selection.ranges).toHaveLength(COLUMN_SAMPLE_LINES);
    report("1000 cursors, keystroke", typing(columns.view, 100));
  }, 120_000);
});
