import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { docs, type Root } from "../../platform/docs";
import { Matches, Tree } from "./Tree";
import { MarkdownContent } from "../code-view/CodeMarkdownPreview";
import { Media, Preview } from "./Editor";

const root: Root = { id: "session", key: "folder", path: "/private", git: null, name: null, watching: true };
afterEach(() => vi.restoreAllMocks());

it("bounds the mounted tree and navigates to the final document by keyboard", async () => {
  const choose = vi.fn();
  vi.spyOn(docs, "list").mockImplementation((_, offset) =>
    Promise.resolve({
      total: 100000,
      entries: Array.from({ length: Math.min(128, 100000 - offset) }, (_, i) => ({
        path: offset + i + ".md",
        folder: false,
      })),
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Tree root={root} revision={1} selected={[]} choose={choose} menu={vi.fn()} />
    </QueryClientProvider>,
  );
  await screen.findByText("0.md");
  const tree = screen.getByRole("tree");
  expect(screen.getAllByRole("treeitem")).toHaveLength(128);
  fireEvent.keyDown(tree, { key: "End", isComposing: true });
  expect(docs.list).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(tree, { key: "End" });
  await screen.findByText("99999.md");
  expect(screen.queryByText("0.md")).toBeNull();
  fireEvent.keyDown(tree, { key: "Enter" });
  expect(choose).toHaveBeenCalledWith("99999.md", false);
  fireEvent.keyDown(tree, { key: "Home" });
  await screen.findByText("0.md");
});

it("reveals a quick-open result and resumes keyboard navigation from that row", async () => {
  const choose = vi.fn();
  vi.spyOn(docs, "list").mockImplementation((_, offset, expanded, active) => {
    const position = active === "notes/99999.md" && expanded.includes("notes") ? 99999 : null;
    return Promise.resolve({
      total: 100000,
      position,
      entries: Array.from({ length: Math.min(128, 100000 - offset) }, (_, i) => ({
        path: "notes/" + (offset + i) + ".md",
        folder: false,
      })),
    });
  });
  const client = new QueryClient();
  const show = (active?: string) => (
    <QueryClientProvider client={client}>
      <Tree root={root} revision={1} selected={[]} active={active} choose={choose} menu={vi.fn()} />
    </QueryClientProvider>
  );
  const { rerender } = render(show());
  await screen.findByText("0.md");
  const tree = screen.getByRole("tree");
  fireEvent.keyDown(tree, { key: "ArrowDown" });
  rerender(show("notes/99999.md"));
  await waitFor(() => expect(tree.scrollTop).toBeGreaterThan(2700000));
  fireEvent.scroll(tree);
  await screen.findByText("99999.md");
  fireEvent.keyDown(tree, { key: "Enter" });
  expect(choose).toHaveBeenCalledWith("notes/99999.md", false);
});

it("cancels the previous search without displaying late hits", async () => {
  let finish!: (value: { hits: [{ path: string }]; partial: false }) => void;
  const delayed = new Promise<{ hits: [{ path: string }]; partial: false }>((resolve) => {
    finish = resolve;
  });
  const call = vi
    .spyOn(docs, "search")
    .mockImplementation((_, _id, term) =>
      term === "first" ? delayed : Promise.resolve(term ? { hits: [{ path: "second.md" }], partial: false } : null),
    );
  const show = (term: string) => <Matches key={term} root={root} term={term} byName open={vi.fn()} />;
  const { rerender } = render(show("first"));
  await waitFor(() => expect(call).toHaveBeenCalledTimes(1));
  rerender(show("second"));
  await screen.findByText("second.md");
  expect(call).toHaveBeenCalledWith(root, call.mock.calls[0][1], null, true);
  finish({ hits: [{ path: "stale.md" }], partial: false });
  await Promise.resolve();
  expect(screen.queryByText("stale.md")).toBeNull();
});

it("uses identical Markdown markup to Code Files for ordinary documents", () => {
  const text = "# 退款说明\n\n- [x] 已审核\n\n**条件**\n\n|渠道|时间|\n|---|---|\n|钱包|即时|";
  const host = new QueryClient();
  const { container, rerender } = render(
    <QueryClientProvider client={host}>
      <MarkdownContent text={text} onCopy={vi.fn()} />
    </QueryClientProvider>,
  );
  const expected = container.querySelector(".code-review-markdown-content")?.innerHTML;
  expect(expected).toContain("退款说明");
  rerender(
    <QueryClientProvider client={host}>
      <Preview text={text} path="demo.md" root={root} navigate={vi.fn()} external={vi.fn()} />
    </QueryClientProvider>,
  );
  expect(container.querySelector(".code-review-markdown-content")?.innerHTML).toEqual(expected);
});

it("uses the shared image zoom viewer with the current Docs grant", async () => {
  vi.spyOn(docs, "media").mockResolvedValue({ kind: "image", mime: "image/png", size: 3, dataBase64: "YWJj" });
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <Media path="a.png" root={root} fail={vi.fn()} />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("img", { name: "a.png" })).toHaveClass("code-review-media-image");
  expect(container.querySelector(".code-review-media-zoom")).toBeTruthy();
  expect(docs.media).toHaveBeenCalledWith(root, "a.png");
});

it("shows verified early hits without claiming completion and ignores progress after the final result", async () => {
  let emit!: (result: { hits: { path: string }[]; partial: boolean; indexing: [number, number] }) => void;
  let finish!: (result: { hits: { path: string }[]; partial: boolean }) => void;
  vi.spyOn(docs, "search").mockImplementation((_, _id, term, _name, _exact, progress) => {
    if (!term) return Promise.resolve(null);
    emit = progress!;
    emit({ hits: [{ path: "first.md" }], partial: true, indexing: [1, 4] });
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  render(<Matches root={root} term="test" byName={false} open={vi.fn()} />);
  await screen.findByText("first.md");
  expect(screen.getByRole("status")).toHaveTextContent("25%");
  finish({ hits: [{ path: "last.md" }], partial: false });
  await screen.findByText("last.md");
  emit({ hits: [{ path: "late.md" }], partial: true, indexing: [2, 4] });
  expect(screen.queryByText("late.md")).toBeNull();
  expect(screen.queryByText("first.md")).toBeNull();
});

it("shows a verified filename during restore and replaces it on completion", async () => {
  let finish!: (result: { hits: { path: string }[]; partial: boolean }) => void;
  vi.spyOn(docs, "search").mockImplementation((_, _id, term, byName, _exact, progress) => {
    if (!term) return Promise.resolve(null);
    expect(byName).toBe(true);
    progress!({ hits: [{ path: "early.md" }], partial: true, restoring: true });
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  render(<Matches root={root} term="md" byName open={vi.fn()} />);
  await screen.findByText("early.md");
  expect(screen.getByRole("status")).toHaveTextContent("Checking for changes");
  finish({ hits: [{ path: "current.md" }], partial: false });
  await screen.findByText("current.md");
  expect(screen.queryByText("early.md")).toBeNull();
  expect(screen.queryByText("Checking for changes…")).toBeNull();
});
