import { javascript } from "@codemirror/lang-javascript";
import { foldCode, foldEffect, foldedRanges } from "@codemirror/language";
import { EditorSelection, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { CodeReviewReader, type ReadingPosition } from "./CodeReviewReader";
import { CodeEditStore } from "./code-edit-store";
import { selectedText } from "./code-column-selection";

beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
});
afterAll(() => {
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});

function editor(text: string, readOnly = false) {
  const copy = vi.fn();
  const store = new CodeEditStore();
  let position: ReadingPosition | undefined;
  const mount = () => render(<CodeReviewReader path="keys.txt" text={text} heading={null} comparison=""
    readPosition={() => position} onPosition={(value) => { position = value; }}
    edit={readOnly ? undefined : { store, version: "v1" }} onCopy={copy} />);
  const { unmount } = mount();
  const getView = () => EditorView.findFromDOM(screen.getByRole("textbox", { name: "keys.txt" }))!;
  const view = getView();
  const at = (line: number, col: number) => {
    const row = view.state.doc.line(line);
    return Math.min(row.from + col, row.to);
  };
  // Only layout is mocked. Exercise CodeMirror's real mouse and key handlers.
  vi.spyOn(view, "posAtCoords").mockImplementation(({ x, y }) => at(y, x));
  vi.spyOn(view, "posAndSideAtCoords").mockImplementation(({ x, y }) => ({ pos: at(y, x), assoc: 1 }));
  vi.spyOn(view, "coordsAtPos").mockImplementation((pos) => {
    const row = view.state.doc.lineAt(pos);
    const x = pos - row.from;
    return { left: x, right: x, top: row.number, bottom: row.number + 1 };
  });
  vi.spyOn(view, "defaultCharacterWidth", "get").mockReturnValue(1);
  function drag(x: number, y: number, toX: number, toY: number, box = true) {
    fireEvent.mouseDown(view.contentDOM, { clientX: x, clientY: y, buttons: 1, altKey: box, shiftKey: box, detail: 1 });
    fireEvent.mouseMove(document, { clientX: toX, clientY: toY, buttons: 1, altKey: box, shiftKey: box });
    fireEvent.mouseUp(document);
  }
  function extend(key: string) {
    fireEvent.keyDown(view.contentDOM, { key, ctrlKey: true, altKey: true, shiftKey: true });
  }
  return { copy, view, drag, extend, unmount, remount: () => { unmount(); mount(); return getView(); } };
}

it("selects prefixes upward and left, copies in file order and undoes all replacements at once", () => {
  const text = '  "ABC_ONE"\n  "DEF_TWO"\n  "GHI_THREE"';
  const { view, copy, drag, remount } = editor(text);
  drag(6, 3, 3, 1);
  expect(view.state.selection.main.head).toBe(3);
  expect(view.state.selection.ranges.every((range) => range.anchor > range.head)).toBe(true);
  expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("3 cursors (3 lines, 9 selected)");
  fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
  expect(copy).toHaveBeenLastCalledWith("ABC\nDEF\nGHI");
  fireEvent.contextMenu(view.contentDOM);
  fireEvent.click(screen.getByRole("menuitem", { name: "Copy Selection" }));
  expect(copy).toHaveBeenCalledTimes(2);
  expect(copy).toHaveBeenLastCalledWith("ABC\nDEF\nGHI");
  act(() => view.dispatch(view.state.replaceSelection("X")));
  expect(view.state.doc.toString()).toBe('  "X_ONE"\n  "X_TWO"\n  "X_THREE"');
  const restored = remount();
  expect(restored.state.selection.ranges).toHaveLength(3);
  fireEvent.keyDown(restored.contentDOM, { key: "z", ctrlKey: true });
  expect(restored.state.doc.toString()).toBe(text);
  expect(selectedText(restored.state)).toBe("ABC\nDEF\nGHI");
  fireEvent.keyDown(restored.contentDOM, { key: "Escape" });
  expect(restored.state.selection.ranges).toHaveLength(1);
});

it("skips short rows outside a box, including a drag ending after the closing brace", () => {
  const { view, drag } = editor("  APP_NAME\n\n  API_PORT\n}");
  drag(2, 1, 5, 4);
  expect(selectedText(view.state)).toBe("APP\nAPI");
  fireEvent.keyDown(view.contentDOM, { key: "Backspace" });
  expect(view.state.doc.toString()).toBe("  _NAME\n\n  _PORT\n}");
});

it.each(["Backspace", "Delete"])("keeps the short row and its newline when pressing %s at the box edge", (key) => {
  const text = "abABC!\nxy\ncdDEF!";
  const { view, drag } = editor(text);
  if (key === "Backspace") drag(2, 1, 5, 3);
  else drag(5, 3, 2, 1);
  expect(view.state.selection.ranges).toHaveLength(2);
  fireEvent.keyDown(view.contentDOM, { key });
  expect(view.state.doc.toString()).toBe("ab!\nxy\ncd!");
  fireEvent.keyDown(view.contentDOM, { key: "z", ctrlKey: true });
  expect(view.state.doc.toString()).toBe(text);
  expect(selectedText(view.state)).toBe("ABC\nDEF");
});

it("does not insert into rows with no selected character at a tab or line boundary", () => {
  const { view, drag } = editor("abc\n\tX\na\ndef");
  drag(1, 1, 2, 4);
  act(() => view.dispatch(view.state.replaceSelection("!")));
  expect(view.state.doc.toString()).toBe("a!c\n\tX\na\nd!f");
});

it("skips an empty line when deleting a box starting at column zero", () => {
  const { view, drag } = editor("ABC\n\nDEF");
  drag(0, 1, 1, 3);
  fireEvent.keyDown(view.contentDOM, { key: "Backspace" });
  expect(view.state.doc.toString()).toBe("BC\n\nEF");
});

it("preserves the keyboard anchor past short lines and spreads pasted rows over cursors", () => {
  const { view, extend } = editor("abcd\nx\n1234");
  act(() => view.dispatch({ selection: { anchor: 3 } }));
  extend("ArrowDown");
  extend("ArrowDown");
  expect(view.state.selection.ranges.map((r) => r.head)).toEqual([3, 6, 10]);
  extend("ArrowLeft");
  expect(selectedText(view.state)).toBe("c\n3");
  extend("ArrowRight");
  fireEvent.paste(view.contentDOM, { clipboardData: { getData: () => "A\nB\nC" } });
  expect(view.state.doc.toString()).toBe("abcAd\nxB\n123C4");
});

it("aligns tabs, wide characters and combining marks and restores unedited selections", () => {
  const { view, drag, remount } = editor("    a!\n\tb!\n中文c!\ne\u0301   d!\n    e!", true);
  drag(4, 1, 5, 5);
  expect(selectedText(view.state)).toBe("a\nb\nc\nd\ne");
  fireEvent.paste(view.contentDOM, { clipboardData: { getData: () => "new" } });
  expect(selectedText(remount().state)).toBe("a\nb\nc\nd\ne");
});

it("keeps ordinary drags linear and reserves Alt-click for additive selection", () => {
  const { view, drag } = editor("APP APP\nAPI");
  drag(1, 1, 2, 2, false);
  expect(selectedText(view.state)).toBe("PP APP\nAP");
  act(() => view.dispatch({ selection: { anchor: 0 } }));
  fireEvent.mouseDown(view.contentDOM, { clientX: 2, clientY: 2, detail: 1, altKey: true, buttons: 1 });
  fireEvent.mouseUp(document);
  expect(view.state.selection.ranges.map((r) => r.head)).toEqual([0, 10]);
  fireEvent.keyDown(view.contentDOM, { key: "Escape" });
  act(() => view.dispatch({ selection: { anchor: 0 } }));
  for (let n = 0; n < 2; n++) fireEvent.keyDown(view.contentDOM, { key: "d", ctrlKey: true });
  expect(selectedText(view.state)).toBe("APP\nAPP");
  expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("2 cursors (6 selected)");
});

it("does not change folded lines during a column edit", () => {
  const { view, drag } = editor("abc {\nhidden\n}\ndef");
  act(() => view.dispatch({ effects: foldEffect.of({ from: 5, to: 14 }) }));
  drag(0, 1, 2, 4);
  expect(selectedText(view.state)).toBe("ab\nde");
  act(() => view.dispatch(view.state.replaceSelection("X")));
  expect(view.state.doc.toString()).toBe("Xc {\nhidden\n}\nXf");
});

function foldedJavaScript() {
  const text = "alpha();\nfunction b() {\n  x();\n  y();\n}\nomega();";
  const instance = editor(text);
  const { view } = instance;
  act(() => {
    view.dispatch({
      effects: StateEffect.appendConfig.of(javascript()),
      selection: { anchor: view.state.doc.line(2).from },
    });
    expect(foldCode(view)).toBe(true);
  });
  // The parser leaves the closing brace on the same display row as the header.
  expect(foldedRanges(view.state).iter().to).toBe(view.state.doc.line(5).from);
  return { ...instance, text };
}

it.each(["forward", "backward"])("uses one selection per displayed row across a JavaScript fold (%s)", (direction) => {
  const { view, drag, text } = foldedJavaScript();
  if (direction === "forward") drag(0, 1, 1, 6);
  else drag(1, 6, 0, 1);
  expect(selectedText(view.state)).toBe("a\nf\no");
  fireEvent.keyDown(view.contentDOM, { key: "Backspace" });
  expect(view.state.doc.toString()).toBe("lpha();\nunction b() {\n  x();\n  y();\n}\nmega();");
  fireEvent.keyDown(view.contentDOM, { key: "z", ctrlKey: true });
  expect(view.state.doc.toString()).toBe(text);
});

it("extends and shrinks by a visible row in either direction across a fold", () => {
  const { view, extend } = foldedJavaScript();
  extend("ArrowRight");
  extend("ArrowDown");
  expect(selectedText(view.state)).toBe("f\no");
  extend("ArrowUp");
  expect(selectedText(view.state)).toBe("f");
  act(() => view.dispatch({ selection: { anchor: view.state.doc.line(6).from } }));
  extend("ArrowRight");
  extend("ArrowUp");
  expect(selectedText(view.state)).toBe("f\no");
  expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(2);
});

it("continues at the requested column after a short row and handles long lines without selecting newlines", () => {
  const prefix = " ".repeat(2100);
  const { view, extend } = editor(prefix + "A\n}\n" + prefix + "B");
  act(() => view.dispatch({ selection: { anchor: prefix.length } }));
  extend("ArrowRight");
  extend("ArrowDown");
  extend("ArrowDown");
  expect(selectedText(view.state)).toBe("A\nB");
  extend("ArrowUp");
  expect(selectedText(view.state)).toBe("A");
  extend("ArrowLeft");
  expect(view.state.selection.ranges.map((range) => range.head)).toEqual([2100, 2103]);
});

it("places carets on every line when dragging entirely past the text", () => {
  const { view, drag } = editor("a\nbb\nccc");
  drag(5, 1, 7, 3);
  act(() => view.dispatch(view.state.replaceSelection("!")));
  expect(view.state.doc.toString()).toBe("a!\nbb!\nccc!");
});

it("restores a multi-range selection only onto the same text, not onto equal-length text", () => {
  let position: ReadingPosition | undefined;
  const mount = (text: string) => render(<CodeReviewReader path="keys.txt" text={text} heading={null} comparison=""
    readPosition={() => position} onPosition={(value) => { position = value; }} onCopy={vi.fn()} />);
  const view = () => EditorView.findFromDOM(screen.getByRole("textbox", { name: "keys.txt" }))!;
  const first = mount("ab\ncd\nef");
  act(() => view().dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 1), EditorSelection.range(3, 4)]) }));
  first.unmount();
  // Same length, different content: an external edit. Only the main range survives.
  const second = mount("xy\nzw\nef");
  expect(view().state.selection.ranges).toHaveLength(1);
  act(() => view().dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 1), EditorSelection.range(3, 4)]) }));
  second.unmount();
  mount("xy\nzw\nef");
  expect(view().state.selection.ranges.map(({ from, to }) => [from, to])).toEqual([[0, 1], [3, 4]]);
});

function testClipboard() {
  const data = new Map<string, string>();
  return {
    clearData: () => data.clear(),
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? "",
  };
}

function blockClipboard(view: EditorView, cut = false) {
  const clipboardData = testClipboard();
  act(() => view.focus());
  if (cut) fireEvent.cut(view.contentDOM, { clipboardData });
  else fireEvent.copy(view.contentDOM, { clipboardData });
  return clipboardData;
}

it("pastes a block across editors at the visual column and extends past EOF in one edit", () => {
  const source = editor("A\nB\nC\nD", true);
  source.drag(1, 4, 0, 1);
  const clipboardData = blockClipboard(source.view);
  expect(clipboardData.getData("text/plain")).toBe("A\nB\nC\nD");
  source.unmount();
  const text = "中文!\n\tx\ny";
  const { view } = editor(text);
  act(() => view.dispatch({ selection: { anchor: 2 } }));
  fireEvent.paste(view.contentDOM, { clipboardData });
  expect(view.state.doc.toString()).toBe("中文A!\n\tBx\ny   C\n    D");
  fireEvent.keyDown(view.contentDOM, { key: "z", ctrlKey: true });
  expect(view.state.doc.toString()).toBe(text);
  expect(view.state.selection.main.head).toBe(2);
});

it("skips hidden lines when pasting a column block across a fold", () => {
  const { view, drag } = foldedJavaScript();
  drag(0, 1, 1, 6);
  const clipboardData = blockClipboard(view);
  act(() => view.dispatch({ selection: { anchor: 1 } }));
  fireEvent.paste(view.contentDOM, { clipboardData });
  expect(view.state.doc.toString()).toBe("aalpha();\nffunction b() {\n  x();\n  y();\n}\noomega();");
});

it("cuts a column block, preserves its marker and cannot paste into a read-only file", () => {
  const source = editor("AX\nBY");
  source.drag(0, 1, 1, 2);
  const clipboardData = blockClipboard(source.view, true);
  expect(source.view.state.doc.toString()).toBe("X\nY");
  fireEvent.paste(source.view.contentDOM, { clipboardData });
  expect(source.view.state.doc.toString()).toBe("AX\nBY");
  source.unmount();
  const { view } = editor("read\nonly", true);
  fireEvent.paste(view.contentDOM, { clipboardData });
  expect(view.state.doc.toString()).toBe("read\nonly");
});

it("does not mark a plain multi-selection as a column block", () => {
  const { view } = editor("ab\ncd");
  act(() => view.dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 1), EditorSelection.range(3, 4)]) }));
  const clipboardData = blockClipboard(view);
  act(() => view.dispatch({ selection: { anchor: 1 } }));
  fireEvent.paste(view.contentDOM, { clipboardData });
  expect(view.state.doc.toString()).toBe("aa\ncb\ncd");
});

it("keeps trailing newlines for single-cursor and mismatched multi-cursor pastes", () => {
  const { view } = editor("a\nb");
  const clipboardData = { getData: (type: string) => type === "text/plain" ? "1\n2\n3\n" : "" };
  fireEvent.paste(view.contentDOM, { clipboardData });
  expect(view.state.doc.toString()).toBe("1\n2\n3\na\nb");
  fireEvent.keyDown(view.contentDOM, { key: "z", ctrlKey: true });
  act(() => view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(2)]) }));
  fireEvent.paste(view.contentDOM, { clipboardData });
  expect(view.state.doc.toString()).toBe("1\n2\n3\na\n1\n2\n3\nb");
});

it.each(["toolbar", "menu"])("retains column data when the %s can invoke native copy", (via) => {
  const { view, drag, copy } = editor("ab\ncd\nxy\nz");
  drag(0, 1, 2, 2);
  const clipboardData = testClipboard();
  // jsdom has no native clipboard. Dispatch the copy event synchronously.
  Object.defineProperty(document, "execCommand", { configurable: true, value: (command: string) =>
    command === "copy" && !fireEvent.copy(view.contentDOM, { clipboardData }) });
  try {
    if (via === "toolbar") fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
    else {
      fireEvent.contextMenu(view.contentDOM);
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy Selection" }));
    }
  } finally {
    Reflect.deleteProperty(document, "execCommand");
  }
  expect(copy).not.toHaveBeenCalled();
  act(() => view.dispatch({ selection: { anchor: 8 } }));
  fireEvent.paste(view.contentDOM, { clipboardData });
  expect(view.state.doc.toString()).toBe("ab\ncd\nxyab\nz cd");
});
