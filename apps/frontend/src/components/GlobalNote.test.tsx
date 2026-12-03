import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadGlobalNote, saveGlobalNote, type GlobalNoteDocument } from "../platform/global-note";
import { GlobalNote } from "./GlobalNote";
import { usesAppleKeyboard } from "./command-shortcuts";
import { useGlobalNote } from "./use-global-note";

vi.mock("../platform/global-note", () => ({ loadGlobalNote: vi.fn(), saveGlobalNote: vi.fn() }));

function Harness() {
  const note = useGlobalNote(true);
  return <main onContextMenu={note.contextMenu}>
    <GlobalNote note={note} offline={false} onOpenSync={() => {}} />
    <button type="button">Workspace control</button>
    <p data-note-source><span>Check the timezone</span> before importing.</p>
    <p>Other workspace text</p>
  </main>;
}

function renderNote(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>);
}

describe("global Markdown note", () => {
  let saved: GlobalNoteDocument;

  beforeEach(() => {
    vi.resetAllMocks();
    saved = { markdown: "# Draft\n\n- [ ] Review the result", version: 1 };
    vi.mocked(loadGlobalNote).mockImplementation(() => Promise.resolve(saved));
    vi.mocked(saveGlobalNote).mockImplementation((markdown, version) => {
      if (version !== saved.version) return Promise.resolve({ note: saved, conflict: true });
      saved = { markdown, version: version + 1 };
      return Promise.resolve({ note: saved, conflict: false });
    });
  });

  it("shows the entire Markdown document and saves it when collapsed", async () => {
    const view = renderNote();
    expect(screen.queryByRole("textbox", { name: "Markdown note" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    expect(editor).toHaveValue(saved.markdown);
    const markdown = `${saved.markdown}\n\n## Later\nKeep both sections.`;
    fireEvent.change(editor, { target: { value: markdown } });
    fireEvent.click(screen.getByRole("button", { name: "Collapse note" }));
    await waitFor(() => expect(saveGlobalNote).toHaveBeenCalledExactlyOnceWith(markdown, 1));
    expect(screen.queryByRole("textbox", { name: "Markdown note" })).not.toBeInTheDocument();

    view.unmount();
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveValue(markdown);
  });

  it("previews Markdown in place and returns to the same source and selection", async () => {
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Markdown note" });
    const markdown = "# Updated\n\n- [x] Done\n\n![Remote image](https://example.com/note.png)  \nNext line\n\n[Back to heading](#updated)";
    fireEvent.change(editor, { target: { value: markdown } });
    editor.setSelectionRange(2, 9);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const preview = screen.getByRole("region", { name: "Markdown preview" });
    expect(preview).toHaveFocus();
    const heading = screen.getByRole("heading", { name: "Updated", level: 1 });
    expect(heading.id).not.toBe("updated");
    expect(within(preview).getByRole("link", { name: "Back to heading" })).toHaveAttribute("href", `#${heading.id}`);
    expect(screen.getByText("Done").closest("li")?.querySelector("input")).toBeChecked();
    expect(within(preview).getByText(/Remote image/).querySelector("br")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Markdown note" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(editor).toHaveFocus();
    expect(editor).toHaveValue(markdown);
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 9]);
  });

  it("opens and closes from the note shortcut while returning focus to the workspace", async () => {
    renderNote();
    const origin = screen.getByRole("button", { name: "Workspace control" });
    const apple = usesAppleKeyboard();
    const chord = { key: "n", altKey: true, metaKey: apple, ctrlKey: !apple };
    origin.focus();
    fireEvent.keyDown(origin, { ...chord, isComposing: true });
    expect(origin).toHaveFocus();
    expect(fireEvent.keyDown(origin, chord)).toBe(false);
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    expect(editor).toHaveFocus();
    fireEvent.keyDown(editor, { ...chord, repeat: true });
    expect(editor).toHaveFocus();
    fireEvent.keyDown(editor, chord);
    expect(origin).toHaveFocus();
    expect(editor).not.toBeVisible();
  });

  it("resizes the note and restores its floating size when exiting full screen", async () => {
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    const panel = screen.getByRole("region", { name: "Note" });
    const handle = screen.getByRole("button", { name: "Resize note" });
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(500, 60, 460, 480));
    Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => true });
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 506, clientY: 532 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 466, clientY: 592 });
    expect(panel.style.getPropertyValue("--note-width")).toBe("500px");
    expect(panel.style.getPropertyValue("--note-height")).toBe("540px");

    fireEvent.click(screen.getByRole("button", { name: "Full-screen note" }));
    expect(screen.getByRole("dialog", { name: "Note" })).toBe(panel);
    expect(screen.queryByRole("button", { name: "Resize note" })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: "Exit full-screen note" }), { key: "Escape" });
    expect(screen.getByRole("region", { name: "Note" })).toBe(panel);
    expect(panel.style.getPropertyValue("--note-width")).toBe("500px");
    expect(screen.getByRole("textbox", { name: "Markdown note" })).toBe(editor);
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Note" })).toHaveFocus();
  });

  it("appends only the selected text from an AI response", async () => {
    renderNote();
    const selection = window.getSelection()!;
    const range = document.createRange();
    const selected = screen.getByText("Check the timezone");
    range.selectNodeContents(selected);
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.contextMenu(screen.getByText("Other workspace text"));
    expect(screen.queryByRole("menuitem", { name: "Append to Note" })).not.toBeInTheDocument();

    fireEvent.contextMenu(selected);
    fireEvent.click(screen.getByRole("menuitem", { name: "Append to Note" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    const expected = `${saved.markdown}\n\nCheck the timezone`;
    await waitFor(() => expect(editor).toHaveValue(expected));
    await waitFor(() => expect(saveGlobalNote).toHaveBeenCalledExactlyOnceWith(expected, 1));
    selection.removeAllRanges();
  });

  it("refreshes open notes after a merge and preserves edits during a concurrent change", async () => {
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    saved = { markdown: "From another device", version: 2 };
    fireEvent(window, new Event("nodalstudio:ops-sync-updated"));
    await waitFor(() => expect(editor).toHaveValue(saved.markdown));

    fireEvent.change(editor, { target: { value: "Local edit" } });
    saved = { markdown: "Concurrent edit", version: 3 };
    const keepBoth = await screen.findByRole("button", { name: "Keep both in the note" });
    expect(editor).toHaveValue("Local edit");
    fireEvent.click(keepBoth);
    await waitFor(() => expect(saved.markdown).toBe("Local edit\n\n---\n\nConcurrent edit"));
    expect(screen.getAllByRole("textbox", { name: "Markdown note" })).toHaveLength(1);
  });

  it("keeps a committed edit when an older read finishes later", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderNote(client);
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    const older = saved;
    let finishRead!: (note: GlobalNoteDocument) => void;
    vi.mocked(loadGlobalNote).mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    fireEvent(window, new Event("nodalstudio:ops-sync-updated"));
    await waitFor(() => expect(client.isFetching({ queryKey: ["global-note"] })).toBe(1));
    fireEvent.change(editor, { target: { value: "Newer committed note" } });
    fireEvent.blur(editor);
    await waitFor(() => expect(client.getQueryData(["global-note"])).toEqual({ markdown: "Newer committed note", version: 2 }));
    finishRead(older);
    await waitFor(() => expect(client.isFetching({ queryKey: ["global-note"] })).toBe(0));
    expect(editor).toHaveValue("Newer committed note");
  });
});
