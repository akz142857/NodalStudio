import { EditorState } from "@codemirror/state";
import { afterEach, expect, it, vi } from "vitest";
import { CodeEditStore } from "./code-edit-store";

afterEach(() => { vi.useRealTimers(); });

function setup() {
  vi.useFakeTimers();
  const store = new CodeEditStore();
  const base = EditorState.create({ doc: "original" }).doc;
  const saveEdit = vi.fn().mockResolvedValue("v2");
  const edit = (doc: string) => store.change("src/file", "v1", base, EditorState.create({ doc }));
  store.setAutoSave((path) => { void store.save({ saveEdit }, "project", path); });
  edit("first");
  return { store, saveEdit, edit };
}

it("retries transient failures on the next edit but never loops on its own", async () => {
  const { store, saveEdit, edit } = setup();
  saveEdit.mockRejectedValueOnce("write");
  await vi.advanceTimersByTimeAsync(4000);
  expect(saveEdit).toHaveBeenCalledTimes(1);
  expect(store.pending).toBe(true);
  edit("second");
  await vi.advanceTimersByTimeAsync(1000);
  expect(saveEdit).toHaveBeenLastCalledWith("project", "src/file", "second", "v1");
  expect(store.pending).toBe(false);
});

it("keeps an edit made during a failed save scheduled against the same disk version", async () => {
  const { store, saveEdit, edit } = setup();
  let rejectWrite!: (error: Error) => void;
  saveEdit.mockReturnValueOnce(new Promise<string>((_, reject) => { rejectWrite = reject; }));
  await vi.advanceTimersByTimeAsync(1000);
  edit("second");
  rejectWrite(new Error("write"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(saveEdit).toHaveBeenLastCalledWith("project", "src/file", "second", "v1");
  expect(store.pending).toBe(false);
});

it.each(["conflict", "displaced"])("preserves %s and never auto-retries after external changes", async (reason) => {
  const { store, saveEdit, edit } = setup();
  saveEdit.mockRejectedValueOnce(reason);
  await vi.advanceTimersByTimeAsync(1000);
  edit("second");
  await store.checkDisk("src/file", () => Promise.reject(new Error("read")));
  await vi.advanceTimersByTimeAsync(4000);
  expect(saveEdit).toHaveBeenCalledTimes(1);
  expect(store.snapshot().get("src/file")?.error).toBe(reason);
  expect(store.pending).toBe(true);
});

it("distinguishes failed watcher reads from a verified version change", async () => {
  const { store, saveEdit } = setup();
  await store.checkDisk("src/file", () => Promise.reject(new Error("read")));
  expect(store.snapshot().get("src/file")?.error).toBeUndefined();
  await store.checkDisk("src/file", () => Promise.resolve({
    editVersion: "external", before: null, after: { state: "text", text: "new" }, evidence: null, indexOnly: false,
  }));
  expect(store.snapshot().get("src/file")?.error).toBe("conflict");
  await vi.advanceTimersByTimeAsync(2000);
  expect(saveEdit).not.toHaveBeenCalled();
});

it("keeps recovery instructions through a stale watcher response and a manual save", async () => {
  const { store, saveEdit } = setup();
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  const pending = store.checkDisk("src/file", async () => {
    await delayed;
    return { editVersion: "other", before: null, after: { state: "text", text: "new" }, evidence: null, indexOnly: false };
  });
  saveEdit.mockRejectedValueOnce("displaced");
  await vi.advanceTimersByTimeAsync(1000);
  release();
  await pending;
  expect(store.snapshot().get("src/file")?.error).toBe("displaced");
  expect(await store.save({ saveEdit }, "project", "src/file")).toBe(false);
  expect(store.snapshot().get("src/file")?.error).toBe("displaced");
  expect(saveEdit).toHaveBeenCalledTimes(1);
});
