import { EditorState } from "@codemirror/state";
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { resetWorkspaceStorage } from "../../platform/workspace-records";
import { selectWorkspaceGeneration, workspaceStorage } from "../../platform/workspace-storage";
import { CodeEditStore } from "./code-edit-store";
import { changeCodeProject, codeProjectChanging, pendingCodeWork, useCodeWorkGuard } from "./code-project-change";
import { CodeRecoveryCopy, flushCodeRecovery, readRecovery, recoveryFailed, recoveryScope, scratchScope } from "./code-recovery";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  selectWorkspaceGeneration(null);
  localStorage.clear();
});

it("keeps separate drafts without randomUUID in a non-secure context", () => {
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  for (const text of ["first", "second"]) new CodeRecoveryCopy(scratchScope).schedule(() => ({ text }));
  expect(readRecovery(scratchScope).drafts.size).toBe(2);
});

it("never writes the original file while choosing a different destination", async () => {
  vi.useFakeTimers();
  const store = new CodeEditStore("project");
  const save = vi.fn();
  store.setAutoSave(save);
  const base = EditorState.create({ doc: "original" }).doc;
  store.change("a", "1", base, EditorState.create({ doc: "local" }));
  const release = store.beginSaveCopy("a");
  await vi.advanceTimersByTimeAsync(1500);
  expect(await store.save({ saveEdit: save }, "p", "a")).toBe(false);
  expect(save).not.toHaveBeenCalled();
  release?.();
  store.change("a", "1", base, EditorState.create({ doc: "newer" }));
  await vi.advanceTimersByTimeAsync(1500);
  expect(save).toHaveBeenCalledOnce();
});

it("keeps the newest document when the previous version finishes writing, even if the new edit undoes to the old base", async () => {
  const store = new CodeEditStore("tree-one");
  const scope = recoveryScope("tree-one");
  const base = EditorState.create({ doc: "original" }).doc;
  const change = (doc: string) => store.change("a.ts", "v1", base, EditorState.create({ doc }));
  const copies = () => [...readRecovery(scope).drafts.values()];
  change("first");
  let release!: (version: string) => void;
  const save = store.save({ saveEdit: () => new Promise(resolve => { release = resolve; }) }, "active", "a.ts");
  change("next");
  change("original");
  flushCodeRecovery();
  expect(copies()).toMatchObject([{ text: "original", source: { path: "a.ts", version: "v1" } }]);
  release("v2");
  expect(await save).toBe(true);
  expect(store.pending).toBe(true);
  expect(copies()).toMatchObject([{ text: "original", source: { path: "a.ts", version: "v2" } }]);
  expect(readRecovery(recoveryScope("tree-two")).drafts.size).toBe(0);
  expect(readRecovery(scratchScope).drafts.size).toBe(0);
  expect(workspaceStorage.keys().some(key => key.startsWith("nodalstudio:code-review:"))).toBe(false);
  await store.save({ saveEdit: () => Promise.resolve("v3") }, "active", "a.ts");
  expect(copies()).toHaveLength(0);
  change("");
  expect(copies()).toMatchObject([{ text: "", source: { version: "v3" } }]);
  store.close(["a.ts"]);
  expect(copies()).toHaveLength(0);
});

it("prevents reset from restoring a stale save response, queued recovery write or autosave timer", async () => {
  vi.useFakeTimers();
  const store = new CodeEditStore("tree");
  const base = EditorState.create({ doc: "original" }).doc;
  const auto = vi.fn();
  store.setAutoSave(auto);
  store.change("a", "1", base, EditorState.create({ doc: "first" }));
  store.change("b", "2", base, EditorState.create({ doc: "other" }));
  let finish!: (version: string) => void;
  const write = store.save({ saveEdit: () => new Promise(resolve => { finish = resolve; }) }, "active", "a");
  store.change("a", "1", base, EditorState.create({ doc: "latest" }));
  const copy = new CodeRecoveryCopy(scratchScope);
  copy.schedule(() => ({ text: "scratch" }));
  copy.schedule(() => ({ text: "queued" }));
  expect(localStorage.length).toBe(3);
  resetWorkspaceStorage("new");
  finish("3");
  expect(await write).toBe(false);
  await vi.advanceTimersByTimeAsync(3000);
  expect(auto).not.toHaveBeenCalled();
  expect(localStorage.length).toBe(0);
});

it("reports a recovery quota failure and allows retry", () => {
  const copy = new CodeRecoveryCopy(scratchScope);
  vi.spyOn(workspaceStorage, "setItem").mockImplementationOnce(() => { throw new Error("quota"); });
  copy.schedule(() => ({ text: "local" }));
  expect(recoveryFailed()).toBe(true);
  copy.schedule(() => ({ text: "retried" }));
  flushCodeRecovery();
  expect(recoveryFailed()).toBe(false);
  expect([...readRecovery(scratchScope).drafts.values()][0]).toMatchObject({ text: "retried", recovered: true });
});

it("guards every caller before IPC, rejects overlap and releases the editor after a failed switch", async () => {
  const blocker = renderHook(() => useCodeWorkGuard(true));
  const open = vi.fn().mockResolvedValue("opened");
  expect(pendingCodeWork()).toBe(true);
  await expect(changeCodeProject(open)).rejects.toThrow("codeEditPending");
  expect(open).not.toHaveBeenCalled();
  blocker.unmount();
  let reject!: () => void;
  const first = changeCodeProject(() => new Promise((_accept, fail) => { reject = () => fail(new Error("cancelled")); }));
  expect(codeProjectChanging()).toBe(true);
  await expect(changeCodeProject(open)).rejects.toThrow("codeEditPending");
  await act(async () => {
    reject();
    await expect(first).rejects.toThrow("cancelled");
  });
  expect(codeProjectChanging()).toBe(false);
  await expect(changeCodeProject(open)).resolves.toBe("opened");
});
