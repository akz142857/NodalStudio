import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGlobalNote, legacyGlobalNoteIds, listGlobalNotes, listRemovedGlobalNotes, loadGlobalNote, removeGlobalNote, saveGlobalNote,
  setGlobalNoteAlias, undoGlobalNoteRemoval, type GlobalNoteDocument, type GlobalNoteEntry, type GlobalNoteId, type RemovedGlobalNote,
} from "../platform/global-note";
import { readDialogSize } from "../design-system/dialog-geometry";
import { GlobalNote } from "./GlobalNote";
import { usesAppleKeyboard } from "./command-shortcuts";
import { useGlobalNote } from "./use-global-note";

vi.mock("../platform/global-note", async (importOriginal) => ({
  ...await importOriginal<typeof import("../platform/global-note")>(),
  listGlobalNotes: vi.fn(),
  listRemovedGlobalNotes: vi.fn(),
  createGlobalNote: vi.fn(),
  loadGlobalNote: vi.fn(),
  saveGlobalNote: vi.fn(),
  setGlobalNoteAlias: vi.fn(),
  removeGlobalNote: vi.fn(),
  undoGlobalNoteRemoval: vi.fn(),
}));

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

function openNoteActions() {
  fireEvent.click(screen.getByRole("button", { name: "Note actions" }));
  return within(screen.getByRole("menu"));
}

function collapseNote() {
  fireEvent.click(openNoteActions().getByRole("menuitem", { name: "Collapse Note" }));
}

describe("global Markdown note", () => {
  let saved: GlobalNoteDocument;

  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    saved = { markdown: "# Draft\n\n- [ ] Review the result", version: 1 };
    const otherNotes = new Map<GlobalNoteId, GlobalNoteDocument>();
    const notes: GlobalNoteEntry[] = [{ id: "first", alias: null, number: 1 }];
    const removed = new Map<string, RemovedGlobalNote>();
    let nextNumber = 2;
    vi.mocked(listGlobalNotes).mockImplementation(() => Promise.resolve([...notes]));
    vi.mocked(listRemovedGlobalNotes).mockImplementation(() => Promise.resolve([...removed.values()]));
    vi.mocked(createGlobalNote).mockImplementation((markdown = "") => {
      const number = nextNumber++;
      const createdId = `note-123456789000${number - 1}-${"a".repeat(32)}` as const;
      otherNotes.set(createdId, { markdown, version: 1 });
      notes.push({ id: createdId, alias: null, number });
      return Promise.resolve({ notes: [...notes], createdId });
    });
    vi.mocked(setGlobalNoteAlias).mockImplementation((id, alias) => {
      const note = notes.find((entry) => entry.id === id)!;
      note.alias = alias.trim() || null;
      return Promise.resolve(note.alias);
    });
    vi.mocked(removeGlobalNote).mockImplementation((id) => {
      const index = notes.findIndex((note) => note.id === id);
      const undoToken = `undo-${id}`;
      removed.set(undoToken, { ...notes.splice(index, 1)[0], undoToken, removedAt: "2026-12-05T00:00:00Z" });
      return Promise.resolve({ notes: [...notes], undoToken });
    });
    vi.mocked(undoGlobalNoteRemoval).mockImplementation((_id, token) => {
      notes.unshift(removed.get(token)!);
      removed.delete(token);
      return Promise.resolve([...notes]);
    });
    const readNote = (slot: GlobalNoteId) => slot === "first" ? saved : otherNotes.get(slot) ?? { markdown: "", version: 0 };
    vi.mocked(loadGlobalNote).mockImplementation((slot) => Promise.resolve(readNote(slot)));
    vi.mocked(saveGlobalNote).mockImplementation((markdown, version, slot) => {
      const current = readNote(slot);
      if (version !== current.version) return Promise.resolve({ note: current, conflict: true });
      const note = { markdown, version: version + 1 };
      if (slot === "first") saved = note;
      else otherNotes.set(slot, note);
      return Promise.resolve({ note, conflict: false });
    });
  });

  it("deletes the last tab from its menu and can undo after reopening the panel", async () => {
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Add note" })).toBeEnabled());
    const tab = screen.getByRole("tab", { name: "Note 1" });
    fireEvent.contextMenu(tab);
    const remove = screen.getByRole("menuitem", { name: "Delete Note" });
    fireEvent.pointerDown(remove);
    expect(remove).toBeVisible();
    fireEvent.click(remove);
    expect(await screen.findByText("Deleted “Note 1”")).toHaveAttribute("role", "status");
    const more = screen.getByRole("button", { name: "Note actions" });
    expect(more).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    expect(more.closest(".global-note-panel")?.querySelector("footer")).not.toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.getByText("No notes yet. Click + to add one.")).toBeVisible();

    collapseNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    more.focus();
    const apple = usesAppleKeyboard();
    fireEvent.keyDown(more, { key: "z", metaKey: apple, ctrlKey: !apple });
    expect(await screen.findByRole("tab", { name: "Note 1", selected: true })).toBeVisible();
    expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveValue(saved.markdown);
    expect(undoGlobalNoteRemoval).toHaveBeenCalledExactlyOnceWith("first", "undo-first");
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("creates a blank note in edit mode and stops offering creation at three notes", async () => {
    const view = renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const add = screen.getByRole("button", { name: "Add note" });
    await waitFor(() => expect(add).toBeEnabled());
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    fireEvent.click(add);
    expect(await screen.findByRole("tab", { name: "Note 2", selected: true })).toBeVisible();
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    expect(editor).toHaveFocus();
    expect(editor).toHaveValue("");
    collapseNote();
    view.unmount();

    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    expect(await screen.findByRole("tab", { name: "Note 2", selected: true })).toBeVisible();
    expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveValue("");
    const button = screen.getByRole("button", { name: "Add note" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByRole("tab", { name: "Note 3", selected: true })).toBeVisible();
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Add note" })).not.toBeInTheDocument();
    expect(createGlobalNote).toHaveBeenCalledTimes(2);
    expect(saveGlobalNote).not.toHaveBeenCalled();
  });

  it("keeps existing extra notes directly accessible when creation is capped", async () => {
    const fourth = "note-1234567890004-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const fifth = "note-1234567890005-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    vi.mocked(listGlobalNotes).mockResolvedValue(([...legacyGlobalNoteIds, fourth, fifth] as const).map((id) => ({ id, alias: null })));
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const last = await screen.findByRole("tab", { name: "Note 5" });
    expect(screen.getAllByRole("tab")).toHaveLength(5);
    expect(screen.queryByRole("button", { name: "Add note" })).not.toBeInTheDocument();
    fireEvent.click(last);
    await waitFor(() => expect(loadGlobalNote).toHaveBeenCalledWith(fifth));
    fireEvent.contextMenu(last);
    expect(screen.getByRole("menuitem", { name: "Delete Note" })).toBeVisible();
  });

  it("renames a tab independently of its Markdown and restores the default name when cleared", async () => {
    const view = renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Add note" })).toBeEnabled());
    const tab = screen.getByRole("tab", { name: "Note 1" });
    fireEvent.doubleClick(tab);
    const input = screen.getByRole("textbox", { name: "Note name" });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "Planning" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("tab", { name: "Planning" })).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Markdown note" })).toHaveValue(saved.markdown);
    expect(saveGlobalNote).not.toHaveBeenCalled();
    view.unmount();

    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const renamed = await screen.findByRole("tab", { name: "Planning" });
    renamed.focus();
    fireEvent.keyDown(renamed, { key: "F2" });
    const currentName = screen.getByRole("textbox", { name: "Note name" });
    expect(currentName).toHaveValue("Planning");
    fireEvent.keyDown(currentName, { key: "Escape" });
    expect(renamed).toHaveFocus();
    fireEvent.doubleClick(renamed);
    const clear = screen.getByRole("textbox", { name: "Note name" });
    fireEvent.change(clear, { target: { value: "" } });
    fireEvent.keyDown(clear, { key: "Enter" });
    expect(await screen.findByRole("tab", { name: "Note 1" })).toBeVisible();
  });

  it("commits a renamed tab on blur and preserves a failed name for retry", async () => {
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Add note" })).toBeEnabled());
    fireEvent.doubleClick(screen.getByRole("tab", { name: "Note 1" }));
    const input = screen.getByRole("textbox", { name: "Note name" });
    fireEvent.change(input, { target: { value: "Checklist" } });
    vi.mocked(setGlobalNoteAlias).mockRejectedValueOnce(new Error("Write failed"));
    act(() => editor.focus());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not rename");
    expect(input).toHaveValue("Checklist");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("tab", { name: "Checklist" })).toHaveFocus();
  });

  it("keeps numbers and accents after deletion and restores from Recently Deleted after a restart", async () => {
    const firstSession = renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const add = screen.getByRole("button", { name: "Add note" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    await screen.findByRole("tab", { name: "Note 2" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    const third = await screen.findByRole("tab", { name: "Note 3" });
    expect(third.parentElement).toHaveAttribute("data-accent", "2");
    fireEvent.contextMenu(screen.getByRole("tab", { name: "Note 2" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete Note" }));
    expect(await screen.findByText("Deleted “Note 2”")).toHaveAttribute("role", "status");
    expect(screen.queryByRole("tab", { name: "Note 2" })).not.toBeInTheDocument();
    expect(third.parentElement).toHaveAttribute("data-accent", "2");
    firstSession.unmount();

    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    fireEvent.click(screen.getByRole("button", { name: "Note actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Recently Deleted" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore Note 2" }));
    expect(await screen.findByRole("tab", { name: "Note 2", selected: true })).toBeVisible();
  });

  it("shows the entire Markdown document and saves it when collapsed", async () => {
    const view = renderNote();
    expect(screen.queryByRole("textbox", { name: "Markdown note" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    expect(editor).toHaveValue(saved.markdown);
    const markdown = `${saved.markdown}\n\n## Later\nKeep both sections.`;
    fireEvent.change(editor, { target: { value: markdown } });
    collapseNote();
    await waitFor(() => expect(saveGlobalNote).toHaveBeenCalledExactlyOnceWith(markdown, 1, "first"));
    expect(screen.queryByRole("textbox", { name: "Markdown note" })).not.toBeInTheDocument();

    view.unmount();
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveValue(markdown);
  });

  it("keeps drafts separate across tab changes and restores the last tab when reopened", async () => {
    vi.mocked(listGlobalNotes).mockResolvedValue(legacyGlobalNoteIds.map((id) => ({ id, alias: null })));
    let finishFirstSave!: (result: Awaited<ReturnType<typeof saveGlobalNote>>) => void;
    const firstSave = new Promise<Awaited<ReturnType<typeof saveGlobalNote>>>((resolve) => { finishFirstSave = resolve; });
    vi.mocked(saveGlobalNote).mockReturnValueOnce(firstSave);
    const view = renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const firstEditor = await screen.findByRole("textbox", { name: "Markdown note" });
    expect(firstEditor).toHaveValue(saved.markdown);
    fireEvent.change(firstEditor, { target: { value: "First draft" } });
    const firstTab = screen.getByRole("tab", { name: "Note 1" });
    const secondTab = await screen.findByRole("tab", { name: "Note 2" });
    const thirdTab = screen.getByRole("tab", { name: "Note 3" });
    firstTab.focus();
    fireEvent.keyDown(firstTab, { key: "ArrowRight" });
    expect(secondTab).toHaveFocus();
    expect(secondTab).toHaveAttribute("aria-selected", "true");
    const secondEditor = await screen.findByRole("textbox", { name: "Markdown note" });
    expect(secondEditor).toHaveValue("");
    fireEvent.change(secondEditor, { target: { value: "Second draft" } });
    fireEvent.click(thirdTab);
    expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveValue("");
    await waitFor(() => expect(saveGlobalNote).toHaveBeenCalledWith("Second draft", 0, "second"));
    expect(saveGlobalNote).toHaveBeenCalledWith("First draft", 1, "first");
    await act(async () => {
      saved = { markdown: "First draft", version: 2 };
      finishFirstSave({ note: saved, conflict: false });
      await firstSave;
    });
    expect(thirdTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("textbox", { name: "Markdown note" })).toHaveValue("");
    fireEvent.click(firstTab);
    expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveValue("First draft");
    fireEvent.click(secondTab);
    collapseNote();
    view.unmount();
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    expect(await screen.findByRole("tab", { name: "Note 2" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveValue("Second draft");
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
    await waitFor(() => expect(saveGlobalNote).toHaveBeenCalledExactlyOnceWith("Save on outside click", 1, "first"));
  });

  it("keeps a pinned note open on outside clicks and still allows explicit collapse", async () => {
    renderNote();
    const trigger = screen.getByRole("button", { name: "Note" });
    fireEvent.click(trigger);
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    const pin = screen.getByRole("button", { name: "Keep Note Open" });
    const workspace = screen.getByRole("button", { name: "Workspace control" });
    expect(pin).toHaveAttribute("aria-pressed", "false");
    fireEvent.pointerDown(pin);
    fireEvent.click(pin);
    expect(pin).toHaveAttribute("aria-pressed", "true");
    fireEvent.pointerDown(workspace);
    expect(editor).toBeVisible();

    collapseNote();
    expect(editor).not.toBeVisible();
    fireEvent.click(trigger);
    const pinned = openNoteActions().getByRole("menuitemcheckbox", { name: "Keep Note Open" });
    expect(pinned).toBeChecked();
    fireEvent.click(pinned);
    expect(pin).toHaveAttribute("aria-pressed", "false");
    fireEvent.pointerDown(workspace);
    expect(editor).not.toBeVisible();

    fireEvent.click(trigger);
    fireEvent.pointerDown(trigger);
    expect(editor).toBeVisible();
    fireEvent.click(trigger);
    expect(editor).not.toBeVisible();
  });

  it("groups note actions and returns keyboard focus to More after dismissing the menu", async () => {
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    await screen.findByRole("textbox", { name: "Markdown note" });
    const more = screen.getByRole("button", { name: "Note actions" });
    more.focus();
    fireEvent.keyDown(more, { key: "ArrowDown" });

    const menu = screen.getByRole("menu");
    const keepOpen = within(menu).getByRole("menuitemcheckbox", { name: "Keep Note Open" });
    expect(keepOpen).toHaveFocus();
    expect(keepOpen).not.toBeChecked();
    for (const action of [keepOpen, ...within(menu).getAllByRole("menuitem")]) {
      expect(action.querySelector(".schema-menu-leading > svg")).toBeInTheDocument();
    }
    expect(within(menu).getAllByRole("separator")).toHaveLength(2);
    expect(within(menu).getByRole("menuitem", { name: "Rename Note…" })).toBeVisible();

    fireEvent.keyDown(keepOpen, { key: "ArrowDown" });
    const enterFullscreen = within(menu).getByRole("menuitem", { name: "Enter Full Screen" });
    expect(enterFullscreen).toHaveFocus();
    fireEvent.keyDown(enterFullscreen, { key: "End" });
    const remove = within(menu).getByRole("menuitem", { name: "Delete Note" });
    expect(remove).toHaveFocus();
    expect(remove).toHaveAttribute("data-danger", "true");
    fireEvent.keyDown(remove, { key: "Escape" });
    expect(menu).not.toBeInTheDocument();
    expect(more).toHaveFocus();
  });

  it("keeps the pin preference independent of docking and exposes it in the actions menu", async () => {
    renderNote();
    const trigger = screen.getByRole("button", { name: "Note" });
    fireEvent.click(trigger);
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    const panel = screen.getByRole("region", { name: "Note" });
    const handle = within(panel).getByLabelText("Move note with arrow keys");
    const pin = () => openNoteActions().getByRole("menuitemcheckbox", { name: "Keep Note Open" });
    const workspace = screen.getByRole("button", { name: "Workspace control" });
    const bounds = vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(500, 8, 440, 500));

    fireEvent.click(pin());
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(panel).not.toHaveAttribute("data-docked");
    fireEvent.pointerDown(workspace);
    expect(editor).toBeVisible();
    const keepOpen = pin();
    expect(keepOpen).toBeChecked();
    fireEvent.click(keepOpen);
    fireEvent.pointerDown(workspace);
    expect(editor).not.toBeVisible();

    fireEvent.click(trigger);
    bounds.mockReturnValue(new DOMRect(500, 20, 440, 500));
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(panel).toHaveAttribute("data-docked");
    const unpinned = pin();
    expect(unpinned).not.toBeChecked();
    fireEvent.click(unpinned);
    fireEvent.pointerDown(workspace);
    expect(editor).toBeVisible();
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

  it("shows the preview control beside the tab list and omits the idle footer", async () => {
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    const panel = screen.getByRole("region", { name: "Note" });
    expect(panel.querySelector("footer")).not.toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: "Preview" });
    expect(toggle.closest(".global-note-page-bar")).toContainElement(screen.getByRole("tablist"));
    const actions = toggle.closest<HTMLElement>(".global-note-actions");
    expect(actions).not.toBeNull();
    expect(within(actions!).getAllByRole("button").map((button) => button.getAttribute("aria-label")))
      .toEqual(["Preview", "Keep Note Open", "Note actions"]);
    expect(within(panel).queryByRole("heading", { name: "Note" })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByRole("region", { name: "Markdown preview" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Edit" })).toBe(toggle);
    fireEvent.click(toggle);
    expect(editor).toHaveFocus();
  });

  it("remembers preview and caret state across notes and panel dismissal", async () => {
    renderNote();
    const trigger = screen.getByRole("button", { name: "Note" });
    fireEvent.click(trigger);
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Markdown note" });
    editor.setSelectionRange(1, 4);
    editor.scrollTop = 38;
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByRole("region", { name: "Markdown preview" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss from workspace" }));
    fireEvent.click(trigger);
    expect(screen.getByRole("region", { name: "Markdown preview" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    expect(await screen.findByRole("tab", { name: "Note 2", selected: true })).toBeVisible();
    expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveValue("");
    fireEvent.click(screen.getByRole("tab", { name: "Note 1" }));
    expect(screen.getByRole("region", { name: "Markdown preview" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const returned = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Markdown note" });
    expect([returned.selectionStart, returned.selectionEnd, returned.scrollTop]).toEqual([1, 4, 38]);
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
    await waitFor(() => expect(saveGlobalNote).toHaveBeenCalledExactlyOnceWith("First draft", 1, "first"));
    act(() => result.current.change("Newer draft"));
    await act(async () => {
      saved = { markdown: "First draft", version: 2 };
      finishWrite({ note: saved, conflict: false });
      expect(await quitting!).toBe(false);
    });
    await act(async () => { expect(await result.current.prepareToQuit()).toBe(true); });
    expect(saveGlobalNote).toHaveBeenLastCalledWith("Newer draft", 2, "first");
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
    expect(saveGlobalNote).toHaveBeenNthCalledWith(1, "Autosaving", 1, "first");
    expect(saveGlobalNote).toHaveBeenNthCalledWith(2, "Latest at quit", 2, "first");
  });

  it("surfaces a save conflict from a background note and can recover the local draft as a separate note", async () => {
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    await screen.findByRole("textbox", { name: "Markdown note" });
    const first = screen.getByRole("tab", { name: "Note 1" });
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    const second = await screen.findByRole("tab", { name: "Note 2" });
    fireEvent.click(first);
    fireEvent.change(await screen.findByRole("textbox", { name: "Markdown note" }), { target: { value: "Local text" } });
    saved = { markdown: "Synced text", version: 2 };
    fireEvent.click(second);
    const review = await screen.findByRole("button", { name: "Review Note 1" });
    expect(first).toHaveAttribute("aria-description", "Unsaved changes need attention");
    fireEvent.click(review);
    expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveValue("Local text");
    fireEvent.click(screen.getByRole("button", { name: "Save Draft as New Note" }));
    expect(await screen.findByRole("tab", { name: "Note 3", selected: true })).toBeVisible();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Markdown note" })).toHaveValue("Local text"));
    fireEvent.click(first);
    expect(await screen.findByRole("textbox", { name: "Markdown note" })).toHaveValue("Synced text");
  });

  it("keeps a remotely deleted draft across a restart and clears the backup after recovery", async () => {
    const firstSession = renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown note" });
    fireEvent.change(editor, { target: { value: "Draft before removal" } });
    const key = "nodalstudio-global-note-draft:first";
    expect(localStorage.getItem(key)).toContain("Draft before removal");
    firstSession.unmount();
    await removeGlobalNote("first");
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("was removed. Your draft is available");
    fireEvent.click(screen.getByRole("button", { name: "Save Draft as New Note" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Markdown note" })).toHaveValue("Draft before removal"));
    expect(localStorage.getItem(key)).toBeNull();
    expect(saveGlobalNote).not.toHaveBeenCalled();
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
    Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, isPrimary: true, clientX: 506, clientY: 532 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 466, clientY: 592 });
    expect(panel.style.getPropertyValue("--note-width")).toBe("500px");
    expect(panel.style.getPropertyValue("--note-height")).toBe("540px");

    fireEvent.doubleClick(handle);
    expect(screen.getByRole("dialog", { name: "Note" })).toBe(panel);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Workspace control" }));
    expect(screen.getByRole("dialog", { name: "Note" })).toBe(panel);
    expect(screen.queryByRole("button", { name: "Resize note" })).not.toBeInTheDocument();
    fireEvent.doubleClick(within(panel).getByLabelText("Exit Full Screen"));
    expect(screen.getByRole("region", { name: "Note" })).toBe(panel);
    expect(panel.style.getPropertyValue("--note-width")).toBe("500px");
    expect(screen.getByRole("textbox", { name: "Markdown note" })).toBe(editor);
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Note" })).toHaveFocus();
  });

  it("detaches the note from the top right, preserves its bottom left and cancels a second resize", async () => {
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    await screen.findByRole("textbox", { name: "Markdown note" });
    const panel = screen.getByRole("region", { name: "Note" });
    const corner = panel.querySelector<HTMLElement>('[data-resize-corner="ne"]')!;
    const rect = vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(200, 8, 460, 480));
    Object.assign(corner, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
    const start = { pointerId: 1, button: 0, isPrimary: true, clientX: 652, clientY: 16 };
    fireEvent.pointerDown(corner, start);
    fireEvent.pointerMove(corner, { ...start, clientX: 692, clientY: 76 });
    expect(panel).not.toHaveAttribute("data-docked");
    expect(panel.style.getPropertyValue("--note-top")).toBe("68px");
    expect(panel.style.getPropertyValue("--note-right")).toBe(window.innerWidth - 700 + "px");
    expect(panel.style.getPropertyValue("--note-height")).toBe("420px");
    expect(panel.style.getPropertyValue("--note-width")).toBe("500px");
    fireEvent.pointerUp(corner, start);
    expect(readDialogSize("global-note")).toEqual({ width: 500, height: 420 });
    rect.mockReturnValue(new DOMRect(200, 68, 500, 420));
    fireEvent.pointerDown(corner, start);
    fireEvent.pointerMove(corner, { ...start, clientY: -100 });
    expect(panel).toHaveAttribute("data-docked");
    fireEvent.pointerCancel(corner, start);
    expect(panel.style.getPropertyValue("--note-top")).toBe("68px");
    expect(panel.style.getPropertyValue("--note-height")).toBe("420px");
  });

  it("cancels an interrupted resize even when focus is outside a pinned note", async () => {
    renderNote();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    await screen.findByRole("textbox", { name: "Markdown note" });
    const panel = screen.getByRole("region", { name: "Note" });
    fireEvent.click(panel.querySelector(".global-note-pin")!);
    const outside = screen.getByRole("button", { name: "Workspace control" });
    outside.focus();
    const handle = panel.querySelector<HTMLElement>('[data-resize-corner="nw"]')!;
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(200, 8, 460, 480));
    Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
    const start = { pointerId: 1, button: 0, isPrimary: true, clientX: 208, clientY: 16 };
    for (const cancel of [() => fireEvent.keyDown(outside, { key: "Escape" }), () => fireEvent.blur(window), () => fireEvent.resize(window)]) {
      fireEvent.pointerDown(handle, start);
      fireEvent.pointerMove(handle, { ...start, clientX: 248, clientY: 76 });
      expect(panel.style.getPropertyValue("--note-width")).toBe("420px");
      cancel();
      fireEvent.pointerUp(handle, start);
      expect(panel).toHaveAttribute("data-docked");
      expect(panel.style.getPropertyValue("--note-width")).toBe("");
      expect(readDialogSize("global-note")).toBeUndefined();
      expect(outside).toHaveFocus();
    }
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

      fireEvent.pointerDown(screen.getByRole("button", { name: "Note actions" }), { pointerId: 1, button: 0, isPrimary: true });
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
      expect(bounds).toHaveBeenCalledTimes(1);
      fireEvent.pointerUp(header, { pointerId: 1 });
      expect(header).not.toHaveAttribute("data-moving");
      const top = panel.style.getPropertyValue("--note-top");
      const right = panel.style.getPropertyValue("--note-right");
      expect(Number.parseFloat(top)).toBeCloseTo((window.innerHeight - 500) / 1.25 - 8);
      expect(Number.parseFloat(right)).toBeCloseTo((window.innerWidth - 440) / 1.25 - 8);

      fireEvent.doubleClick(header);
      expect(screen.getByRole("dialog", { name: "Note" })).toBe(panel);
      fireEvent.pointerDown(header, { pointerId: 3, button: 0, isPrimary: true });
      expect(capture).toHaveBeenCalledTimes(1);
      fireEvent.click(openNoteActions().getByRole("menuitem", { name: "Exit Full Screen" }));
      fireEvent.click(trigger);
      fireEvent.click(trigger);
      expect(panel.style.getPropertyValue("--note-top")).toBe(top);
      expect(panel.style.getPropertyValue("--note-right")).toBe(right);
      expect(strap()).not.toBeInTheDocument();

      bounds.mockReturnValue(new DOMRect(10, 140, 440, 500));
      const release = vi.fn();
      Object.assign(header, { hasPointerCapture: () => true, releasePointerCapture: release });
      fireEvent.pointerDown(header, { pointerId: 3, button: 0, isPrimary: true, clientX: 35, clientY: 160 });
      fireEvent.pointerMove(header, { pointerId: 3, clientX: 100, clientY: 38 });
      expect(panel).toHaveAttribute("data-docked");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(release).toHaveBeenCalledWith(3);
      expect(panel).not.toHaveAttribute("data-docked");
      expect(panel.style.getPropertyValue("--note-top")).toBe(top);
      expect(panel.style.getPropertyValue("--note-right")).toBe(right);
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
    await waitFor(() => expect(saveGlobalNote).toHaveBeenCalledExactlyOnceWith(expected, 1, "first"));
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
