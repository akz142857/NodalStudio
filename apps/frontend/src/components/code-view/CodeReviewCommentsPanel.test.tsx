import { EditorState } from "@codemirror/state";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CodeEditStore } from "./code-edit-store";
import { CodeReviewCommentsPanel } from "./CodeReviewCommentsPanel";
import type { LineComment } from "./code-review-line-comments";

function panel(comments: Record<string, LineComment[]>, read: (path: string) => Promise<string[]>) {
  const editStore = new CodeEditStore();
  const send = vi.fn();
  const copy = vi.fn();
  render(<CodeReviewCommentsPanel reviewKey="project" reviewNotes={[]} legacyComments={[]}
    lineCommentsByPath={comments} readLines={read} editStore={editStore} onSendAttachmentToAgent={send}
    onOpenFile={vi.fn()} onOpenLineComment={vi.fn()} onOpenReviewNote={vi.fn()} onCopy={copy} />);
  return { send, copy, editStore };
}

const first: LineComment = { id: "a", line: 1, text: "First", lineText: "one", scope: "worktree", createdAt: "yesterday" };

it("labels ambiguous legacy records and blocks their export even if the line matches", async () => {
  const { send, copy } = panel({ "a.ts": [first] }, () => Promise.resolve(["one"]));
  expect(screen.getByText("Origin unknown")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Send to Agent to Fix" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("a.ts:1");
  fireEvent.click(screen.getByRole("button", { name: "Copy all as Markdown" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("a.ts:1");
  expect(copy).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("rejects a batch if an earlier file is edited while waiting for the next file", async () => {
  let finish: ((lines: string[]) => void) | undefined;
  const { send, editStore } = panel({
    "a.ts": [{ ...first, scopeVersion: 2 }],
    "b.ts": [{ ...first, id: "b", scopeVersion: 2 }],
  }, path => path === "a.ts" ? Promise.resolve(["one"]) : new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "Send to Agent to Fix" }));
  await waitFor(() => expect(finish).toBeDefined());
  editStore.change("a.ts", "v1", EditorState.create({ doc: "one" }).doc, EditorState.create({ doc: "changed" }));
  finish?.(["one"]);
  expect(await screen.findByRole("alert")).toHaveTextContent("a.ts");
  expect(send).not.toHaveBeenCalled();
});
