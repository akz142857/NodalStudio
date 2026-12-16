import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { performScopedSelectAll, SCOPED_SELECT_ALL_EVENT } from "./editor-selection";

const views: EditorView[] = [];

function createEditor(parent: HTMLElement, doc: string, readOnly = false) {
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ],
    }),
  });
  views.push(view);
  return view;
}

afterEach(() => {
  while (views.length) views.pop()!.destroy();
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
});

describe("performScopedSelectAll", () => {
  it("selects the entire document in focused read-only and editable CodeMirror editors", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const longDoc = Array.from({ length: 200 }, (_, i) => `line ${i + 1}: value`).join("\n");
    const view = createEditor(host, longDoc, true);
    view.contentDOM.tabIndex = 0;
    view.contentDOM.focus();

    expect(performScopedSelectAll()).toBe(true);
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(longDoc.length);
  });

  it("scopes selection strictly to preview articles without leaking to surrounding workspace chrome", () => {
    document.body.innerHTML = `
      <div class="docs-workspace">
        <aside class="docs-sidebar">Sidebar Chrome</aside>
        <main class="docs-main">
          <div class="docs-preview" tabindex="-1">
            <article class="code-review-markdown-article" data-select-all-scope="true">
              <h1>Heading</h1>
              <p>Document body</p>
            </article>
          </div>
        </main>
      </div>
    `;
    const preview = document.querySelector<HTMLElement>(".docs-preview")!;
    preview.focus();

    expect(performScopedSelectAll()).toBe(true);
    const selectedText = window.getSelection()?.toString() ?? "";
    expect(selectedText).toContain("Heading");
    expect(selectedText).toContain("Document body");
    expect(selectedText).not.toContain("Sidebar Chrome");
  });

  it("selects the active open file when focus is on the file tree or tab bar in Code -> Files", () => {
    document.body.innerHTML = `
      <div class="code-review">
        <aside class="code-review-sidebar">
          <button type="button" class="tree-file">app.ts</button>
        </aside>
        <div class="code-review-detail">
          <div class="editor-host"></div>
        </div>
      </div>
    `;
    const view = createEditor(document.querySelector(".editor-host")!, "export const ok = true;\n");
    const treeButton = document.querySelector<HTMLButtonElement>(".tree-file")!;
    treeButton.focus();

    expect(performScopedSelectAll()).toBe(true);
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(view.state.doc.length);
  });

  it("lets custom terminal select-all handlers intercept before generic textarea handling", () => {
    const pane = document.createElement("div");
    const helperTextarea = document.createElement("textarea");
    pane.append(helperTextarea);
    document.body.append(pane);

    const onSelectAll = vi.fn((event: Event) => event.preventDefault());
    pane.addEventListener(SCOPED_SELECT_ALL_EVENT, onSelectAll);
    helperTextarea.focus();

    expect(performScopedSelectAll({ allowNativeInput: true })).toBe(true);
    expect(onSelectAll).toHaveBeenCalledTimes(1);
  });

  it("handles native inputs explicitly for macOS menu events while deferring on browser keydown", () => {
    const input = document.createElement("input");
    input.value = "search term";
    document.body.append(input);
    input.focus();

    expect(performScopedSelectAll({ allowNativeInput: true })).toBe(false);
    expect(performScopedSelectAll({ allowNativeInput: false })).toBe(true);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("search term".length);
  });

  it("never leaks selection behind an open modal dialog", () => {
    document.body.innerHTML = `
      <div class="code-review">
        <div class="code-review-detail"><div class="bg-editor"></div></div>
      </div>
      <div role="dialog" aria-modal="true">
        <button type="button" class="modal-btn">Cancel</button>
      </div>
    `;
    const bgView = createEditor(document.querySelector(".bg-editor")!, "background code");
    document.querySelector<HTMLButtonElement>(".modal-btn")!.focus();

    expect(performScopedSelectAll()).toBe(false);
    expect(bgView.state.selection.main.empty).toBe(true);
  });
});
