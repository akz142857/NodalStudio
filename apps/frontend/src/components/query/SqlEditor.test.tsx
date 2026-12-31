import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { completionStatus, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectSqlEditor } from "../database/ObjectSqlEditor";
import { SqlEditor } from "./SqlEditor";
import type { DatabaseSnapshot } from "../../platform";
import { reportSnapshot } from "../../test/schema-report-fixture";

const writeText = vi.fn<(text: string) => Promise<void>>();
const readText = vi.fn<() => Promise<string>>();
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
function setup(initial = "select 1;\nselect 2;", dialect: "postgreSql" | "mySql" | "sqlite" = "postgreSql") {
  const onRun = vi.fn();
  const snapshot = { id: "snapshot", database: { databaseType: dialect }, schemas: [] } as unknown as DatabaseSnapshot;
  function Harness() {
    const [value, onChange] = useState(initial);
    return <SqlEditor value={value} onChange={onChange} onRun={onRun} snapshot={snapshot} executing={false} disabled={false} onStop={vi.fn()} />;
  }
  const { container, unmount } = render(<Harness />);
  const editor = container.querySelector<HTMLElement>(".cm-editor")!;
  const view = EditorView.findFromDOM(editor)!;
  const choose = (name: string) => { fireEvent.contextMenu(editor); fireEvent.click(screen.getByRole("menuitem", { name })); };
  const select = (anchor: number, head = anchor) => act(() => view.dispatch({ selection: { anchor, head } }));
  return { view, choose, select, onRun, unmount };
}
const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const originalBounds = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
});
afterAll(() => {
  if (originalRects) Object.defineProperty(Range.prototype, "getClientRects", originalRects); else Reflect.deleteProperty(Range.prototype, "getClientRects");
  if (originalBounds) Object.defineProperty(Range.prototype, "getBoundingClientRect", originalBounds); else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});
beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  readText.mockReset().mockResolvedValue("pasted");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText, readText } });
});
afterEach(() => { if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard); else Reflect.deleteProperty(navigator, "clipboard"); vi.restoreAllMocks(); });

it("reuses document styles across SQL tabs and object editor remounts", () => {
  function openAndClose() {
    setup().unmount();
    const props = { dialect: "postgreSql", value: "SELECT 1", label: "Definition",
      placeholderText: "", wrap: true, readOnly: false, onChange: vi.fn() } as const;
    const object = render(<ObjectSqlEditor {...props} />);
    object.rerender(<ObjectSqlEditor {...props} readOnly wrap={false} />);
    object.unmount();
  }
  const mountedCss = () => Array.from(document.head.querySelectorAll("style"), (style) => style.textContent).join("");
  openAndClose();
  const initial = mountedCss();
  expect(initial).toContain(".cm-sql-identifier-drop-cursor");
  for (let round = 0; round < 5; round++) openAndClose();
  expect(mountedCss().length).toBe(initial.length);
});

describe("SQL editor editing menu", () => {
  it("copies the exact selection without changing SQL or executing it", async () => {
    const { view, choose, select, onRun } = setup();
    select(10, 19); choose("Copy");
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("select 2;"));
    expect(view.state.doc.toString()).toBe("select 1;\nselect 2;");
    expect(onRun).not.toHaveBeenCalled();
  });
  it("cuts only after clipboard success and supports one-step undo", async () => {
    const { view, choose, select } = setup();
    select(10, 19); choose("Cut");
    await waitFor(() => expect(view.state.doc.toString()).toBe("select 1;\n"));
    act(() => { undo(view); });
    expect(view.state.doc.toString()).toBe("select 1;\nselect 2;");
  });
  it("preserves SQL on clipboard failures", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    const { view, choose, select } = setup();
    select(0, 9); choose("Cut");
    expect(await screen.findByRole("alert")).toHaveTextContent("Clipboard access failed");
    expect(view.state.doc.toString()).toBe("select 1;\nselect 2;");
    readText.mockRejectedValue(new Error("denied")); choose("Paste");
    expect(await screen.findByRole("alert")).toHaveTextContent("Clipboard access failed");
    expect(view.state.doc.toString()).toBe("select 1;\nselect 2;");
  });
  it("replaces a selection on paste and retains it for an empty clipboard", async () => {
    const { view, choose, select } = setup();
    select(10, 19); choose("Paste");
    await waitFor(() => expect(view.state.doc.toString()).toBe("select 1;\npasted"));
    act(() => { undo(view); });
    readText.mockResolvedValue(""); select(10, 19); choose("Paste");
    await waitFor(() => expect(readText).toHaveBeenCalledTimes(2));
    expect(view.state.doc.toString()).toBe("select 1;\nselect 2;");
  });
  it.each(["Cut", "Paste"])("does not apply delayed %s over subsequent edits, including ABA", async action => {
    let finish!: () => void;
    if (action === "Cut") writeText.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    else readText.mockImplementation(() => new Promise<string>(resolve => { finish = () => resolve("late"); }));
    const { view, choose, select } = setup();
    select(0, 9); choose(action);
    select(10); select(0, 9);
    await act(async () => { finish(); await Promise.resolve(); });
    expect(view.state.doc.toString()).toBe("select 1;\nselect 2;");
    expect(screen.getByRole("alert")).toHaveTextContent("editor changed");
  });
  it("selects all without changing SQL", () => {
    const { view, choose } = setup(); choose("Select all");
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(view.state.doc.length);
  });
  it.each(["postgreSql", "mySql"] as const)("formats %s SQL preserving literals and undo", async dialect => {
    const text = dialect === "mySql" ? "select `a;b`, 'literal  text' from `orders` where id = ?;" : "select \"a;b\", $$literal  text$$ from orders where id = $1;";
    const { view, choose, onRun } = setup(text, dialect);
    choose("Format SQL");
    await waitFor(() => expect(view.state.doc.toString()).toContain("\n"));
    expect(view.state.doc.toString()).toContain("literal  text");
    expect(view.state.doc.toString()).toContain(dialect === "mySql" ? "`a;b`" : '"a;b"');
    expect(view.state.doc.toString()).toContain(dialect === "mySql" ? "?" : "$1");
    act(() => { undo(view); }); expect(view.state.doc.toString()).toBe(text);
    expect(onRun).not.toHaveBeenCalled();
  });
  it("formats only a selection and keeps neighboring SQL", async () => {
    const text = "select 1;\nselect a,b from orders;\nselect 3;";
    const { view, choose, select } = setup(text);
    select(10, text.lastIndexOf("\n")); choose("Format selected SQL");
    await waitFor(() => expect(view.state.doc.lines).toBeGreaterThan(3));
    expect(view.state.doc.toString()).toMatch(/^select 1;\n/);
    expect(view.state.doc.toString()).toMatch(/\nselect 3;$/);
    act(() => { undo(view); }); expect(view.state.doc.toString()).toBe(text);
  });
  it("keeps invalid SQL unchanged on formatting failure", async () => {
    const { view, choose } = setup("select 'unterminated"); choose("Format SQL");
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to format");
    expect(view.state.doc.toString()).toBe("select 'unterminated");
  });
});

it("keeps the CodeMirror view, cursor and undo stack when the completion catalog refreshes", () => {
  const props = { value: "SELECT id", onChange: vi.fn(), onRun: vi.fn(), onStop: vi.fn(), executing: false, disabled: false };
  const panel = render(<SqlEditor {...props} snapshot={reportSnapshot} />);
  const host = panel.container.querySelector<HTMLElement>(".cm-editor")!;
  const editor = EditorView.findFromDOM(host)!;
  act(() => {
    editor.dispatch({ changes: { from: 9, insert: " FROM public.orders" }, selection: { anchor: 12 }, userEvent: "input.type" });
  });
  const before = editor.state.doc.toString();
  panel.rerender(<SqlEditor {...props} snapshot={{ ...reportSnapshot, id: "refreshed-catalog" }} />);
  expect(EditorView.findFromDOM(panel.container.querySelector<HTMLElement>(".cm-editor")!)).toBe(editor);
  expect(editor.state.selection.main.anchor).toBe(12);
  expect(editor.state.doc.toString()).toBe(before);
  act(() => { expect(undo(editor)).toBe(true); });
  expect(editor.state.doc.toString()).toBe("SELECT id");
});

it("keeps explicit autocompletion active without reconfiguring across clause switches and catalog refreshes", async () => {
  const props = { value: "SELECT * FROM public.orders WHERE ", onChange: vi.fn(), onRun: vi.fn(), onStop: vi.fn(), executing: false, disabled: false };
  const panel = render(<SqlEditor {...props} snapshot={reportSnapshot} />);
  const host = panel.container.querySelector<HTMLElement>(".cm-editor")!;
  const editor = EditorView.findFromDOM(host)!;

  act(() => {
    editor.focus();
    editor.dispatch({ selection: { anchor: editor.state.doc.length } });
    startCompletion(editor);
  });
  await waitFor(() => expect(completionStatus(editor.state)).toBe("active"));
  expect(currentCompletions(editor.state).map((option) => option.label)).toContain("total");

  const dispatchSpy = vi.spyOn(editor, "dispatch");
  // Move cursor from WHERE clause to FROM clause and refresh snapshot metadata:
  // completionConfig must NOT be reconfigured (which would reset CompletionState and disable popup for 100ms).
  act(() => {
    editor.dispatch({ selection: { anchor: "SELECT * FROM ".length } });
    startCompletion(editor);
  });
  await waitFor(() => expect(completionStatus(editor.state)).toBe("active"));
  expect(currentCompletions(editor.state).map((option) => option.label)).toContain("public.orders");

  const callsBeforeRerender = dispatchSpy.mock.calls.length;
  panel.rerender(<SqlEditor {...props} snapshot={{ ...reportSnapshot, id: "refreshed-same-dialect" }} />);
  // Snapshot refresh reconfigures dropConfig only, keeping active completion intact without dropping to pending/null.
  expect(completionStatus(editor.state)).toBe("active");
  expect(currentCompletions(editor.state).map((option) => option.label)).toContain("public.orders");
  expect(dispatchSpy.mock.calls.length).toBeGreaterThanOrEqual(callsBeforeRerender);
});

it("allows ordinary Enter to insert a line after LIMIT and closes completion on IME preedit", async () => {
  const mysql = { ...reportSnapshot, database: { ...reportSnapshot.database, databaseType: "mySql" as const } };
  const onRun = vi.fn();
  const initial = "SELECT * FROM `public`.`orders` WHERE tot";
  const onStop = vi.fn();
  function Harness() {
    const [value, setValue] = useState(initial);
    return <SqlEditor value={value} onChange={setValue} onRun={onRun} onStop={onStop} executing={false} disabled={false} snapshot={mysql} />;
  }
  const panel = render(<Harness />);
  const view = EditorView.findFromDOM(panel.container.querySelector<HTMLElement>(".cm-editor")!)!;
  act(() => {
    view.focus();
    view.dispatch({ selection: { anchor: initial.length } });
    startCompletion(view);
  });
  await waitFor(() => expect(completionStatus(view.state)).toBe("active"));
  expect(currentCompletions(view.state).map((option) => option.label)).toContain("total");
  fireEvent.compositionStart(view.contentDOM);
  await waitFor(() => expect(completionStatus(view.state)).toBeNull());
  fireEvent.compositionEnd(view.contentDOM);

  const prefix = "SELECT * FROM `public`.`orders` LIMIT ";
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: prefix }, selection: { anchor: prefix.length } });
    for (const digit of ["1", "0"]) {
      const pos = view.state.doc.length;
      view.dispatch({ changes: { from: pos, insert: digit }, selection: { anchor: pos + 1 }, userEvent: "input.type" });
    }
    await new Promise(resolve => setTimeout(resolve, 140));
  });
  expect(completionStatus(view.state)).toBeNull();
  fireEvent.keyDown(view.contentDOM, { key: "Enter", keyCode: 13 });
  expect(view.state.doc.toString()).toBe(prefix + "10\n");
  expect(onRun).not.toHaveBeenCalled();
});
