import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadGlobalNote, saveGlobalNote, type GlobalNoteDocument } from "../platform/global-note";
import { GlobalNote } from "./GlobalNote";
import { usesAppleKeyboard } from "./command-shortcuts";
import { useGlobalNote } from "./use-global-note";

vi.mock("../platform/global-note", () => ({ loadGlobalNote: vi.fn(), saveGlobalNote: vi.fn() }));

function Harness() {
  const note = useGlobalNote(true);
  return <main onContextMenu={note.contextMenu}>
    <GlobalNote note={note} />
    <button type="button">Workspace control</button>
    <button type="button" onClick={note.dismiss}>Dismiss from workspace</button>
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

  it("saves and collapses on outside interaction without consuming the pointer event", async () => {
    renderNote();
    const trigger = screen.getByRole("button", { name: "Note" });
    trigger.focus();
    fireEvent.click(trigger);
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    fireEvent.pointerDown(editor);
    expect(editor).toBeVisible();
    fireEvent.change(editor, { target: { value: "Save on outside click" } });

    const workspace = screen.getByRole("button", { name: "Workspace control" });
    expect(fireEvent.pointerDown(workspace)).toBe(true);
    expect(editor).not.toBeVisible();
    expect(trigger).not.toHaveFocus();
    await waitFor(() => expect(saveGlobalNote).toHaveBeenCalledExactlyOnceWith("Save on outside click", 1));
  });

  it("keeps a pinned note open on outside clicks and still allows explicit collapse", async () => {
    renderNote();
    const trigger = screen.getByRole("button", { name: "Note" });
    fireEvent.click(trigger);
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    const pin = screen.getByRole("button", { name: "Float on Top" });
    const workspace = screen.getByRole("button", { name: "Workspace control" });
    expect(pin).toHaveAttribute("aria-pressed", "false");
    fireEvent.pointerDown(pin);
    fireEvent.click(pin);
    expect(pin).toHaveAttribute("aria-pressed", "true");
    fireEvent.pointerDown(workspace);
    expect(editor).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Collapse note" }));
    expect(editor).not.toBeVisible();
    fireEvent.click(trigger);
    expect(pin).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(pin);
    fireEvent.pointerDown(workspace);
    expect(editor).not.toBeVisible();

    fireEvent.click(trigger);
    fireEvent.pointerDown(trigger);
    expect(editor).toBeVisible();
    fireEvent.click(trigger);
    expect(editor).not.toBeVisible();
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

  it("moves preview into the title bar when the note is narrow or short", async () => {
    let resizeSurface = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly update: () => void) {}
      observe(target: Element) {
        if (target.matches(".global-note-panel")) resizeSurface = this.update;
      }
      disconnect() {}
    });
    try {
      renderNote();
      fireEvent.click(screen.getByRole("button", { name: "Note" }));
      await screen.findByRole("textbox", { name: "Markdown note" });
      const panel = screen.getByRole("region", { name: "Note" });
      const width = vi.spyOn(panel, "clientWidth", "get");
      const height = vi.spyOn(panel, "clientHeight", "get");
      const resizeTo = (nextWidth: number, nextHeight: number) => {
        width.mockReturnValue(nextWidth);
        height.mockReturnValue(nextHeight);
        act(resizeSurface);
      };

      const footer = panel.querySelector("footer")!;
      expect(within(footer).getAllByRole("button")).toEqual([within(footer).getByRole("button", { name: "Preview" })]);
      resizeTo(320, 400);
      expect(panel.querySelector("footer")).not.toBeInTheDocument();
      const preview = screen.getByRole("button", { name: "Preview" });
      expect(preview.closest("header")).toBeInTheDocument();
      fireEvent.click(preview);

      resizeTo(420, 240);
      expect(screen.getByRole("region", { name: "Markdown preview" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Edit" }).closest("header")).toBeInTheDocument();
      resizeTo(420, 400);
      const edit = screen.getByRole("button", { name: "Edit" });
      expect(edit.closest("footer")).toBeInTheDocument();
      fireEvent.click(edit);
      expect(screen.getByRole("textbox", { name: "Markdown note" })).toHaveFocus();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reopens in the editor after the workspace dismisses a preview", async () => {
    renderNote();
    const trigger = screen.getByRole("button", { name: "Note" });
    fireEvent.click(trigger);
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByRole("region", { name: "Markdown preview" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss from workspace" }));
    fireEvent.click(trigger);
    expect(editor).toBeVisible();
    expect(editor).toHaveFocus();
  });

  it("flushes unsaved text before quitting and refuses to exit if a newer edit is pending", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useGlobalNote(true), {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    });
    act(() => result.current.setOpen(true));
    await waitFor(() => expect(result.current.markdown).toBe(saved.markdown));
    let finishWrite!: (result: { note: GlobalNoteDocument; conflict: boolean }) => void;
    vi.mocked(saveGlobalNote).mockReturnValueOnce(new Promise((resolve) => { finishWrite = resolve; }));
    act(() => result.current.change("First draft"));
    let quitting: Promise<boolean>;
    act(() => { quitting = result.current.prepareToQuit(); });
    await waitFor(() => expect(saveGlobalNote).toHaveBeenCalledExactlyOnceWith("First draft", 1));
    act(() => result.current.change("Newer draft"));
    await act(async () => {
      saved = { markdown: "First draft", version: 2 };
      finishWrite({ note: saved, conflict: false });
      expect(await quitting!).toBe(false);
    });
    await act(async () => { expect(await result.current.prepareToQuit()).toBe(true); });
    expect(saveGlobalNote).toHaveBeenLastCalledWith("Newer draft", 2);
  });

  it("flushes the current draft after an earlier autosave before allowing quit", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useGlobalNote(true), {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    });
    act(() => result.current.setOpen(true));
    await waitFor(() => expect(result.current.markdown).toBe(saved.markdown));
    let finishWrite!: (result: { note: GlobalNoteDocument; conflict: boolean }) => void;
    vi.mocked(saveGlobalNote).mockReturnValueOnce(new Promise((resolve) => { finishWrite = resolve; }));
    act(() => result.current.change("Autosaving"));
    act(() => { void result.current.persist(); });
    act(() => result.current.change("Latest at quit"));
    await act(async () => {
      const quitting = result.current.prepareToQuit();
      saved = { markdown: "Autosaving", version: 2 };
      finishWrite({ note: saved, conflict: false });
      expect(await quitting).toBe(true);
    });
    expect(saveGlobalNote).toHaveBeenNthCalledWith(1, "Autosaving", 1);
    expect(saveGlobalNote).toHaveBeenNthCalledWith(2, "Latest at quit", 2);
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

  it("opens the note from two quick right Command taps without consuming other gestures", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      renderNote();
      const command = (type: "keydown" | "keyup", at: number, code = "MetaRight") => {
        const event = new KeyboardEvent(type, { key: "Meta", code, metaKey: type === "keydown", bubbles: true, cancelable: true });
        Object.defineProperty(event, "timeStamp", { value: at });
        expect(fireEvent(window, event)).toBe(true);
      };
      const tap = (at: number, code?: string) => {
        command("keydown", at, code);
        command("keyup", at + 35, code);
      };
      const trigger = screen.getByRole("button", { name: "Note" });

      tap(10, "MetaLeft");
      tap(120, "MetaLeft");
      command("keydown", 600);
      command("keyup", 970);
      tap(1050);
      expect(trigger).toHaveAttribute("aria-expanded", "false");

      command("keydown", 1150);
      fireEvent.keyDown(window, { key: "c", code: "KeyC", metaKey: true });
      command("keyup", 1200);
      tap(1250);
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      fireEvent.pointerDown(document.body);
      tap(1350);
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      tap(1790);
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      tap(1920);
      expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveFocus();

      tap(2300);
      tap(2420);
      expect(trigger).toHaveAttribute("aria-expanded", "true");
    } finally {
      platform.mockRestore();
    }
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
    fireEvent.pointerDown(screen.getByRole("button", { name: "Workspace control" }));
    expect(screen.getByRole("dialog", { name: "Note" })).toBe(panel);
    expect(screen.queryByRole("button", { name: "Resize note" })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: "Exit full-screen note" }), { key: "Escape" });
    expect(screen.getByRole("region", { name: "Note" })).toBe(panel);
    expect(panel.style.getPropertyValue("--note-width")).toBe("500px");
    expect(screen.getByRole("textbox", { name: "Markdown note" })).toBe(editor);
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Note" })).toHaveFocus();
  });

  it("resists leaving the toolbar, snaps back, and preserves floating position at UI zoom", async () => {
    renderNote();
    const previousZoom = document.body.style.zoom;
    document.body.style.zoom = "1.25";
    try {
      const trigger = screen.getByRole("button", { name: "Note" });
      fireEvent.click(trigger);
      await screen.findByRole("textbox", { name: "Markdown note" });
      const panel = screen.getByRole("region", { name: "Note" });
      const header = within(panel).getByLabelText("Move note with arrow keys");
      const capture = vi.fn();
      Object.assign(header, { setPointerCapture: capture });
      const bounds = vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(500, 10, 440, 500));
      const strap = () => header.querySelector(".pass-card-strap");
      expect(panel).toHaveAttribute("data-docked");
      expect(strap()).toBeInTheDocument();

      fireEvent.pointerDown(screen.getByRole("button", { name: "Float on Top" }), { pointerId: 1, button: 0, isPrimary: true });
      expect(capture).not.toHaveBeenCalled();
      fireEvent.pointerDown(header, { pointerId: 1, button: 0, isPrimary: true, clientX: 525, clientY: 32 });
      expect(capture).toHaveBeenCalledWith(1);
      fireEvent.pointerMove(header, { pointerId: 2, clientX: 425, clientY: 222 });
      expect(panel).not.toHaveAttribute("data-positioned");
      fireEvent.pointerMove(header, { pointerId: 1, clientX: 425, clientY: 52 });
      expect(panel).toHaveAttribute("data-docked");
      expect(panel.style.getPropertyValue("--note-top")).toBe("8px");
      expect(strap()).toBeInTheDocument();
      fireEvent.pointerMove(header, { pointerId: 1, clientX: 425, clientY: 222 });
      expect(panel).toHaveAttribute("data-positioned");
      expect(panel).not.toHaveAttribute("data-docked");
      expect(strap()).not.toBeInTheDocument();
      expect(Number.parseFloat(panel.style.getPropertyValue("--note-top"))).toBeCloseTo(144);
      expect(Number.parseFloat(panel.style.getPropertyValue("--note-right"))).toBeCloseTo((window.innerWidth - 840) / 1.25);

      fireEvent.pointerMove(header, { pointerId: 1, clientX: -1000, clientY: 1500 });
      fireEvent.pointerUp(header, { pointerId: 1 });
      expect(header).not.toHaveAttribute("data-moving");
      const top = panel.style.getPropertyValue("--note-top");
      const right = panel.style.getPropertyValue("--note-right");
      expect(Number.parseFloat(top)).toBeCloseTo((window.innerHeight - 500) / 1.25 - 8);
      expect(Number.parseFloat(right)).toBeCloseTo((window.innerWidth - 440) / 1.25 - 8);

      fireEvent.click(screen.getByRole("button", { name: "Full-screen note" }));
      fireEvent.pointerDown(header, { pointerId: 3, button: 0, isPrimary: true });
      expect(capture).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Exit full-screen note" }));
      fireEvent.click(trigger);
      fireEvent.click(trigger);
      expect(panel.style.getPropertyValue("--note-top")).toBe(top);
      expect(panel.style.getPropertyValue("--note-right")).toBe(right);
      expect(strap()).not.toBeInTheDocument();

      bounds.mockReturnValue(new DOMRect(10, 140, 440, 500));
      fireEvent.pointerDown(header, { pointerId: 4, button: 0, isPrimary: true, clientX: 35, clientY: 160 });
      fireEvent.pointerMove(header, { pointerId: 4, clientX: 100, clientY: 38 });
      expect(panel).toHaveAttribute("data-docked");
      expect(strap()).toBeInTheDocument();
      fireEvent.pointerUp(header, { pointerId: 4 });
    } finally {
      document.body.style.zoom = previousZoom;
    }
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
