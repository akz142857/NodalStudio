import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DirectoryTree, type InlineEntryEdit } from "./CodeDirectoryTree";
import { codeReviewKeys } from "./code-review-query-keys";

it("preserves the rename draft when a directory refresh inserts a sibling at the group boundary", async () => {
  const client = new QueryClient();
  const projectId = "fixture";
  const entry = (name: string) => ({ name, path: name, directory: false });
  const files = Array.from({ length: 102 }, (_, i) => entry(`file-${i.toString().padStart(3, "0")}`));
  const api = { directory: () => Promise.resolve({ entries: files, limited: false }) };
  const rename = files[95];
  const edit: InlineEntryEdit = {
    id: 7, kind: "file", directory: "", rename, onDismiss: vi.fn(), onSaved: vi.fn(), save: vi.fn(),
  };
  const app = (inlineEdit?: InlineEntryEdit) => <QueryClientProvider client={client}>
    <DirectoryTree api={api} projectId={projectId} path="" onOpen={vi.fn()} expanded={new Set()}
      onToggle={vi.fn()} showHidden={false} inlineEdit={inlineEdit} />
  </QueryClientProvider>;
  const view = render(app());
  await screen.findByRole("tree");
  view.rerender(app(edit));
  const field = await screen.findByRole("textbox");
  fireEvent.change(field, { target: { value: "edited filename" } });
  act(() => {
    client.setQueryData(codeReviewKeys.directory(projectId, ""), { entries: [entry("a"), ...files], limited: false });
  });
  await waitFor(() => expect(document.querySelectorAll('[role="treeitem"]')).toHaveLength(files.length + 1));
  expect(screen.getByRole("textbox")).toBe(field);
  expect(field).toHaveValue("edited filename");
  expect(edit.save).not.toHaveBeenCalled();
});
