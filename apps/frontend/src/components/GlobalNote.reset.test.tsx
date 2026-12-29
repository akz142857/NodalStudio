import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGlobalNote, removeGlobalNote, saveGlobalNote, setGlobalNoteAlias, undoGlobalNoteRemoval } from "../platform/global-note";
import { resetWorkspaceStorage } from "../platform/workspace-records";
import { selectWorkspaceGeneration, workspaceStorage } from "../platform/workspace-storage";
import { useGlobalNote } from "./use-global-note";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>() }));
vi.mock("../platform/desktop-invoke", () => ({ invoke }));

const firstDraft = "nodalstudio-global-note-draft:first";
let fresh: boolean;
let finishSave: (value: unknown) => void;
let pending: Promise<unknown>;

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = renderHook(() => useGlobalNote(true), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  return { ...view, client };
}

beforeEach(() => {
  fresh = false;
  pending = new Promise((resolve) => { finishSave = resolve; });
  invoke.mockReset().mockImplementation((command) => {
    if (command === "list_global_notes") return Promise.resolve([{ id: "first", alias: fresh ? null : "Old alias" }]);
    if (command === "list_removed_global_notes") return Promise.resolve(fresh ? [] : [{ id: "second", alias: "Removed" }]);
    if (command === "get_global_note") return Promise.resolve(fresh ? { markdown: "", version: 0 } : { markdown: "Old saved", version: 4 });
    if (command === "save_global_note" && !fresh) return pending;
    return Promise.resolve(null);
  });
});

afterEach(() => {
  selectWorkspaceGeneration(null);
  vi.restoreAllMocks();
  localStorage.clear();
});

it("clears the mounted note, aliases, trash and draft and rejects an old save result", async () => {
  const { result, client } = mount();
  act(() => result.current.setOpen(true));
  await waitFor(() => expect(result.current.markdown).toBe("Old saved"));
  expect(result.current.notes[0].alias).toBe("Old alias");
  expect(result.current.trash).toHaveLength(1);
  act(() => result.current.change("Old edit"));
  act(() => { void result.current.persist(); });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("save_global_note", expect.objectContaining({
    markdown: "Old edit", expectedVersion: 4, workspaceResetGeneration: null,
  })));
  fresh = true;
  act(() => {
    resetWorkspaceStorage("new");
    result.current.reset();
  });
  expect(result.current.open).toBe(false);
  expect(result.current.markdown).toBeUndefined();
  expect(result.current.notes[0].alias).toBeNull();
  expect(result.current.trash).toEqual([]);
  expect(localStorage.getItem(firstDraft)).toBeNull();
  act(() => result.current.setOpen(true));
  await waitFor(() => expect(result.current.markdown).toBe(""));
  act(() => result.current.change("Fresh edit"));
  await act(async () => {
    finishSave({ note: { markdown: "Old edit", version: 5 }, conflict: false });
    await pending;
  });
  expect(result.current.markdown).toBe("Fresh edit");
  expect(workspaceStorage.getItem(firstDraft)).toContain("Fresh edit");
  expect(client.getQueryData(["global-note"])).toBeUndefined();
});

it("does not auto-save a version-zero draft left in a WebView that denies deletion", async () => {
  fresh = true;
  localStorage.setItem(firstDraft, JSON.stringify({ draft: { markdown: "Retired", version: 0 } }));
  localStorage.setItem("nodalstudio:global-note:selected-page", "second");
  vi.spyOn(localStorage, "removeItem").mockImplementation(() => { throw new Error("Denied"); });
  expect(resetWorkspaceStorage("second")).toBe(false);
  const { result } = mount();
  expect(result.current.slot).toBe("first");
  act(() => result.current.setOpen(true));
  await waitFor(() => expect(result.current.markdown).toBe(""));
  expect(result.current.draft).toBeUndefined();
  expect(invoke.mock.calls.some(([command]) => command === "save_global_note")).toBe(false);
  expect(localStorage.getItem(firstDraft)).toContain("Retired");
});

it("sends the active reset generation on all note writes and blocks unknown generations", async () => {
  fresh = true;
  resetWorkspaceStorage("new");
  await createGlobalNote("Text");
  await setGlobalNoteAlias("first", "Alias");
  await removeGlobalNote("first");
  await undoGlobalNoteRemoval("first", "undo");
  await saveGlobalNote("Note", 1, "first");
  expect(invoke.mock.calls).toHaveLength(5);
  for (const [, args] of invoke.mock.calls) expect(args?.workspaceResetGeneration).toBe("new");
  resetWorkspaceStorage(undefined);
  await expect(saveGlobalNote("Old", 0, "first")).rejects.toThrow();
  expect(invoke.mock.calls).toHaveLength(5);
});
