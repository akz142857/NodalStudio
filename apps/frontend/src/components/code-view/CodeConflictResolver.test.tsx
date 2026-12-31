import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CodeConflict, CodeConflictApi } from "../../platform/code-review";
import { CodeConflictResolver } from "./CodeConflictResolver";

const first = "<<<<<<< HEAD\nour first\n||||||| base\noriginal\n=======\ntheir first\n>>>>>>> topic\n";
const second = "<<<<<<< HEAD\nour second\n=======\ntheir second\n>>>>>>> topic";
const sample: CodeConflict = {
  version: "inode-hash", indexRevision: "index:branch:head",
  base: "original", ours: "ours full", theirs: "theirs full",
  working: "before\n" + first + "between\n" + second,
};

function setup(file: CodeConflict | null = sample) {
  const read = vi.fn<CodeConflictApi["read"]>();
  if (file) read.mockResolvedValue(file);
  else read.mockRejectedValue("codeReviewIndexUnsupported");
  const resolve = vi.fn<CodeConflictApi["resolve"]>().mockResolvedValue(undefined);
  const onClose = vi.fn();
  const onResolved = vi.fn();
  const onPendingChange = vi.fn();
  const client = new QueryClient();
  const view = (indexRevision = sample.indexRevision, pendingEdits = false) =>
    <QueryClientProvider client={client}>
      <CodeConflictResolver projectId="p" path="src/a.txt" api={{ read, resolve }}
        indexRevision={indexRevision} pendingEdits={pendingEdits} busy={false}
        onClose={onClose} onResolved={onResolved} onPendingChange={onPendingChange} />
    </QueryClientProvider>;
  const { rerender } = render(view());
  return { read, resolve, onClose, onResolved, onPendingChange, update: (rev?: string, pending?: boolean) => rerender(view(rev, pending)) };
}

afterEach(cleanup);

const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));

it("resolves standard and diff3 blocks in any order while preserving manual edits and waits for confirmation", async () => {
  const { read, resolve, onResolved } = setup();
  const editor = await screen.findByRole("textbox");
  expect(read).toHaveBeenCalledWith("p", "src/a.txt");
  expect(button("Preview result")).toBeDisabled();
  for (const key of ["base", "ours", "theirs", "working", "chunk"] as const) {
    fireEvent.change(screen.getByLabelText("Compare versions"), { target: { value: key } });
    if (key !== "chunk") expect(document.querySelector("pre")?.textContent).toBe(sample[key]);
  }
  fireEvent.change(editor, { target: { value: sample.working.replace("between", "edited") } });
  click("Next block");
  click("Keep theirs");
  expect(editor).toHaveValue("before\n" + first + "edited\ntheir second\n");
  click("Undo choice");
  expect(editor).toHaveValue(sample.working.replace("between", "edited"));
  click("Previous block");
  click("Keep ours");
  click("Keep both in order");
  const final = "before\nour first\nedited\nour second\ntheir second\n";
  expect(editor).toHaveValue(final);
  click("Preview result");
  expect(screen.getByRole("textbox")).toHaveAttribute("readonly");
  click("Back to editing");
  expect(resolve).not.toHaveBeenCalled();
  click("Preview result");
  click("Save and mark resolved");
  await waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
  expect(resolve).toHaveBeenCalledExactlyOnceWith("p", "src/a.txt", {
    version: sample.version, indexRevision: sample.indexRevision, text: final,
  });
});

it("prevents stale, incomplete, oversized and unsaved resolutions", async () => {
  const { update, resolve } = setup();
  const editor = await screen.findByRole("textbox");
  fireEvent.change(editor, { target: { value: "<<<<<<< left\nmanual" } });
  expect(button("Preview result")).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("Incomplete");
  fireEvent.change(editor, { target: { value: "中".repeat(90_000) } });
  expect(button("Preview result")).toBeDisabled();
  fireEvent.change(editor, { target: { value: "A heading\n===========\n<<<<<<<literal\n" } });
  expect(button("Preview result")).toBeEnabled();
  click("Preview result");
  update(undefined, true);
  expect(button("Save and mark resolved")).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("pending edits");
  update("different");
  expect(button("Save and mark resolved")).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("Git or the file changed");
  expect(resolve).not.toHaveBeenCalled();
});

it("guards dismissal of pending edits and never writes on cancel", async () => {
  const { onClose, resolve, onPendingChange } = setup();
  const editor = await screen.findByRole("textbox");
  click("Keep ours");
  expect(onPendingChange).toHaveBeenLastCalledWith(true);
  click("Undo choice");
  expect(onPendingChange).toHaveBeenLastCalledWith(false);
  click("Keep ours");
  fireEvent.keyDown(editor, { key: "Escape" });
  expect(onClose).not.toHaveBeenCalled();
  click("Cancel");
  expect(screen.getByRole("textbox")).toHaveValue("before\nour first\nbetween\n" + second);
  click("Close");
  click("Discard changes");
  expect(onClose).toHaveBeenCalledOnce();
  expect(resolve).not.toHaveBeenCalled();
});

it("keeps a stale-resolution or displaced-file error visible and prevents a second write", async () => {
  const { resolve, onResolved, onClose } = setup({ ...sample, working: "already resolved content" });
  let reject!: (error: string) => void;
  resolve.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
  await screen.findByRole("textbox");
  click("Preview result");
  click("Save and mark resolved");
  click("Save and mark resolved");
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(onClose).not.toHaveBeenCalled();
  act(() => { reject("codeConflictRecovery"); });
  expect(await screen.findByRole("alert")).toHaveTextContent(".nodal-doc-");
  expect(button("Save and mark resolved")).toBeDisabled();
  expect(resolve).toHaveBeenCalledOnce();
  expect(onResolved).not.toHaveBeenCalled();
});

it("explains unsupported conflict kinds without offering to overwrite them", async () => {
  const { resolve } = setup(null);
  expect(await screen.findByRole("alert")).toHaveTextContent("Terminal");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(resolve).not.toHaveBeenCalled();
});
