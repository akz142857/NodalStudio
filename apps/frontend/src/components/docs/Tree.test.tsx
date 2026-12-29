import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { docs, type DocsPage, type Root } from "../../platform/docs";
import { usesAppleKeyboard } from "../command-shortcuts";
import { DocsQuickOpen, Matches, Tree } from "./Tree";
import { MarkdownContent } from "../code-view/CodeMarkdownPreview";
import { Media, Preview } from "./Editor";

const root: Root = { id: "session", key: "folder", path: "/private", git: null, name: null, watching: true };
afterEach(() => vi.restoreAllMocks());

const mod = usesAppleKeyboard() ? { metaKey: true } : { ctrlKey: true };
const paths = Array.from({ length: 150 }, (_, i) => `.notes/${i}.md`);
const options = { compactFolders: false, showHidden: true, sortOrder: "type" } as const;
function viewport(offset: number): DocsPage {
  return {
    total: paths.length,
    revision: 7,
    entries: paths.slice(offset, offset + 128).map((path) => ({ path, folder: false })),
  };
}

async function renderPagedTree(initialRoot = root) {
  const onShortcutAction = vi.fn();
  const onSelectChange = vi.fn();
  const client = new QueryClient();
  const show = (revision = 1, owner = initialRoot, showHidden = true) => (
    <QueryClientProvider client={client}>
      <Tree
        root={owner}
        revision={revision}
        selected={[]}
        expanded={[".notes"]}
        listOptions={{ ...options, showHidden }}
        onShortcutAction={onShortcutAction}
        onSelectChange={onSelectChange}
        revealParent={vi.fn()}
        choose={vi.fn()}
        menu={vi.fn()}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(show());
  const tree = screen.getByRole("tree");
  await waitFor(() => expect(tree).toHaveAttribute("aria-busy", "false"));
  return { tree, onSelectChange, onShortcutAction, show, rerender };
}

it("selects all 150 paths on the first or middle page and queues copy/cut until the set is complete", async () => {
  const list = vi.spyOn(docs, "list").mockImplementation((_, offset) => Promise.resolve(viewport(offset)));
  const { tree, onShortcutAction } = await renderPagedTree();
  expect(tree.querySelectorAll('[role="treeitem"]')).toHaveLength(128);
  for (const key of ["c", "x"]) {
    fireEvent.keyDown(tree, { ...mod, key: "a" });
    fireEvent.keyDown(tree, { ...mod, key });
    expect(onShortcutAction).not.toHaveBeenCalled();
    await waitFor(() => expect(onShortcutAction).toHaveBeenCalledTimes(2));
    expect(onShortcutAction).toHaveBeenNthCalledWith(1, { kind: "selectAll", paths });
    expect(onShortcutAction).toHaveBeenNthCalledWith(2, { kind: key === "c" ? "copy" : "cut", paths });
    expect(list).toHaveBeenCalledWith(root, 128, [".notes"], undefined, options, 150);
    onShortcutAction.mockClear();
    fireEvent.scroll(tree, { target: { scrollTop: 96 * 28 } });
    await waitFor(() => expect(tree.querySelectorAll('[role="treeitem"]')).toHaveLength(86));
  }
});

it("keeps the Shift anchor off screen across pointer, keyboard and reverse selections", async () => {
  const list = vi.spyOn(docs, "list").mockImplementation((_, offset, _expanded, _focus, _opts, end) =>
    Promise.resolve(end === undefined ? viewport(offset) : {
      total: 150, revision: 7, entries: [], paths: paths.slice(offset, end),
    }),
  );
  const { tree, onSelectChange } = await renderPagedTree();
  fireEvent.click(screen.getByLabelText("3.md"));
  fireEvent.scroll(tree, { target: { scrollTop: 96 * 28 } });
  fireEvent.click(await screen.findByLabelText("149.md"), { shiftKey: true });
  await waitFor(() => expect(onSelectChange).toHaveBeenLastCalledWith(paths.slice(3)));
  expect(list).toHaveBeenCalledWith(root, 3, [".notes"], undefined, options, 150);
  fireEvent.keyDown(tree, { key: "ArrowUp", shiftKey: true });
  await waitFor(() => expect(onSelectChange).toHaveBeenLastCalledWith(paths.slice(3, 149)));
  fireEvent.click(screen.getByLabelText("148.md"));
  fireEvent.scroll(tree, { target: { scrollTop: 0 } });
  fireEvent.click(await screen.findByLabelText("1.md"), { shiftKey: true });
  await waitFor(() => expect(onSelectChange).toHaveBeenLastCalledWith(paths.slice(1, 149)));
});

it("keeps an unwatched anchor through an unchanged poll but invalidates it on a same-size rename", async () => {
  let snapshot = "first";
  vi.spyOn(docs, "list").mockImplementation((_, offset) => Promise.resolve({ ...viewport(offset), snapshot }));
  const { tree, onSelectChange, show, rerender } = await renderPagedTree({ ...root, watching: false });
  fireEvent.click(screen.getByLabelText("3.md"));
  rerender(show(2));
  await waitFor(() => expect(tree).toHaveAttribute("aria-busy", "false"));
  fireEvent.click(screen.getByLabelText("5.md"), { shiftKey: true });
  expect(onSelectChange).toHaveBeenCalledWith(paths.slice(3, 6));
  snapshot = "renamed";
  rerender(show(3));
  await waitFor(() => expect(tree).toHaveAttribute("aria-busy", "false"));
  fireEvent.click(screen.getByLabelText("6.md"), { shiftKey: true });
  expect(onSelectChange).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert")).toHaveTextContent("Check the list and select again");
});

it.each([
  { revision: 8 },
  { total: 151 },
  { snapshot: "renamed" },
  { paths: [paths[0]] },
  { paths: [] },
])("rejects mismatched or incomplete pages and drops queued cuts (%o)", async (changes) => {
  vi.spyOn(docs, "list").mockImplementation((_, offset) =>
    Promise.resolve(offset === 128 ? { ...viewport(offset), ...changes } : viewport(offset)),
  );
  const { tree, onShortcutAction } = await renderPagedTree();
  fireEvent.keyDown(tree, { ...mod, key: "a" });
  fireEvent.keyDown(tree, { ...mod, key: "x" });
  expect(await screen.findByRole("alert")).toHaveTextContent("Check the list and select again");
  expect(onShortcutAction).not.toHaveBeenCalled();
});

it.each(["revision", "root", "options", "click", "escape"])("drops late selections after a new %s", async (change) => {
  let finish!: (page: DocsPage) => void;
  const delayed = new Promise<DocsPage>((resolve) => { finish = resolve; });
  vi.spyOn(docs, "list").mockImplementation((_, offset, _expanded, _focus, _opts, end) =>
    end === undefined ? Promise.resolve(viewport(offset)) : delayed,
  );
  const { tree, onShortcutAction, show, rerender } = await renderPagedTree();
  fireEvent.keyDown(tree, { ...mod, key: "a" });
  expect(tree).toHaveAttribute("aria-busy", "true");
  if (change === "revision") rerender(show(2));
  if (change === "root") rerender(show(1, { ...root, id: "another" }));
  if (change === "options") rerender(show(1, root, false));
  if (change === "click") fireEvent.click(screen.getByLabelText("7.md"));
  if (change === "escape") fireEvent.keyDown(tree, { key: "Escape" });
  await act(async () => {
    finish({ entries: [], paths, total: 150, revision: 7 });
    await delayed;
  });
  await waitFor(() => expect(tree).toHaveAttribute("aria-busy", "false"));
  expect(onShortcutAction).not.toHaveBeenCalled();
});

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
      <Tree root={root} revision={1} selected={[]} revealParent={vi.fn()} choose={choose} menu={vi.fn()} />
    </QueryClientProvider>,
  );
  await screen.findByRole("treeitem", { name: "0.md" });
  const tree = screen.getByRole("tree");
  expect(screen.getAllByRole("treeitem")).toHaveLength(128);
  fireEvent.keyDown(tree, { key: "End", isComposing: true });
  expect(docs.list).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(tree, { key: "End" });
  await screen.findByRole("treeitem", { name: "99999.md" });
  expect(screen.queryByRole("treeitem", { name: "0.md" })).toBeNull();
  fireEvent.keyDown(tree, { key: "Enter" });
  expect(choose).toHaveBeenCalledWith("99999.md", false);
  fireEvent.keyDown(tree, { key: "Home" });
  await screen.findByRole("treeitem", { name: "0.md" });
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
  const revealParent = vi.fn();
  const show = (active?: string) => (
    <QueryClientProvider client={client}>
      <Tree
        root={root}
        revision={1}
        selected={[]}
        active={active}
        revealParent={revealParent}
        choose={choose}
        menu={vi.fn()}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(show());
  await screen.findByRole("treeitem", { name: "0.md" });
  const tree = screen.getByRole("tree");
  fireEvent.keyDown(tree, { key: "ArrowDown" });
  rerender(show("notes/99999.md"));
  await waitFor(() => expect(tree.scrollTop).toBeGreaterThan(2700000));
  fireEvent.scroll(tree);
  await screen.findByRole("treeitem", { name: "99999.md" });
  fireEvent.keyDown(tree, { key: "Enter" });
  expect(choose).toHaveBeenCalledWith("notes/99999.md", false);
  fireEvent.keyDown(tree, { key: "ArrowLeft" });
  expect(revealParent).toHaveBeenCalledWith("notes");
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
  await screen.findByTitle("second.md");
  expect(call).toHaveBeenCalledWith(root, call.mock.calls[0][1], null, true);
  finish({ hits: [{ path: "stale.md" }], partial: false });
  await Promise.resolve();
  expect(screen.queryByTitle("stale.md")).toBeNull();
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

it("plays local video inline using the Files player without autoplay", async () => {
  vi.spyOn(docs, "media").mockResolvedValue({ kind: "video", mime: "video/mp4", size: 3, dataBase64: "YWJj" });
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <Media path="demo.mp4" root={root} fail={vi.fn()} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(container.querySelector("video")).toHaveAttribute("playsinline"));
  const player = container.querySelector("video")!;
  expect(player).toHaveClass("code-review-media-video");
  expect(player.controls).toBe(true);
  expect(player.autoplay).toBe(false);
  expect(docs.media).toHaveBeenCalledWith(root, "demo.mp4");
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
  await screen.findByTitle("early.md");
  expect(screen.getByRole("status")).toHaveTextContent("Checking for changes");
  finish({ hits: [{ path: "current.md" }], partial: false });
  await screen.findByTitle("current.md");
  expect(screen.queryByTitle("early.md")).toBeNull();
  expect(screen.queryByText("Checking for changes…")).toBeNull();
});

it("uses open tabs without an empty native search and keeps their full paths", async () => {
  const search = vi.spyOn(docs, "search").mockResolvedValue(null);
  const open = vi.fn();
  render(
    <Matches root={root} byName term="" opened={[{ path: "产品/计划.md" }, { path: "运营/计划.md" }]} open={open} />,
  );
  await Promise.resolve();
  expect(search).not.toHaveBeenCalled();
  expect(screen.queryByText(/skipped/)).toBeNull();
  fireEvent.click(screen.getByTitle("运营/计划.md"));
  expect(open).toHaveBeenCalledWith("运营/计划.md", undefined);
});

it("highlights literal text without interpreting markup or regex syntax", async () => {
  vi.spyOn(docs, "search").mockResolvedValue({
    hits: [{ path: "a[b].md", line: 2, snippet: "<img> A[B]" }],
    partial: false,
  });
  render(<Matches root={root} byName={false} term="a[b]" open={vi.fn()} />);
  const row = await screen.findByTitle("a[b].md");
  expect(row.querySelectorAll("mark")).toHaveLength(2);
  expect(row.querySelector("img")).toBeNull();
  expect(row).toHaveTextContent("<img> A[B]");
});

it("returns to the reading position of a long preview after switching tabs", () => {
  const position = { previewScroll: 160 };
  const client = new QueryClient();
  const preview = (path: string, hint: typeof position) => (
    <QueryClientProvider client={client}>
      <Preview
        key={path}
        text="# Example"
        path={path}
        position={hint}
        root={root}
        navigate={vi.fn()}
        external={vi.fn()}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(preview("a.md", position));
  expect(screen.getByRole("article").parentElement!.scrollTop).toBe(160);
  screen.getByRole("article").parentElement!.scrollTop = 480;
  rerender(preview("b.md", { previewScroll: 0 }));
  expect(screen.getByRole("article").parentElement!.scrollTop).toBe(0);
  rerender(preview("a.md", position));
  expect(screen.getByRole("article").parentElement!.scrollTop).toBe(480);
});

it("does not navigate into a sibling when expanding an empty directory", async () => {
  vi.spyOn(docs, "list").mockResolvedValue({
    total: 2,
    entries: [
      { path: "empty", folder: true },
      { path: "other.md", folder: false },
    ],
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Tree root={root} revision={1} selected={[]} revealParent={vi.fn()} choose={vi.fn()} menu={vi.fn()} />
    </QueryClientProvider>,
  );
  const directory = await screen.findByRole("treeitem", { name: "empty" });
  const tree = screen.getByRole("tree");
  fireEvent.keyDown(tree, { key: "ArrowRight" });
  await waitFor(() => expect(tree).toHaveAttribute("aria-busy", "false"));
  expect(directory).toHaveAttribute("aria-expanded", "true");
  fireEvent.keyDown(tree, { key: "ArrowRight" });
  expect(tree).toHaveAttribute("aria-activedescendant", directory.id);
});

it("uses Files line and column notation without sending coordinates to the index", async () => {
  const open = vi.fn();
  vi.spyOn(docs, "search").mockResolvedValue({ hits: [{ path: "合同.md" }], partial: false });
  render(<DocsQuickOpen root={root} initialMode="files" opened={[]} open={open} dismiss={vi.fn()} />);
  const field = screen.getByRole("combobox");
  fireEvent.change(field, { target: { value: " 合同.md:12:3 " } });
  await screen.findByRole("option");
  expect(docs.search).toHaveBeenCalledWith(root, expect.any(String), "合同.md", true, false, expect.any(Function));
  fireEvent.keyDown(field, { key: "Enter" });
  expect(open).toHaveBeenCalledWith("合同.md", 12, 3);
});

it("renders compact folder segments with visual depths and targets clicked segments for context menus", async () => {
  const menu = vi.fn();
  vi.spyOn(docs, "list").mockResolvedValue({
    total: 2,
    entries: [
      { path: "guides/2026/q4", folder: true, compactSegments: ["guides", "2026", "q4"], depth: 0 },
      { path: "guides/2026/q4/spec.md", folder: false, depth: 1 },
    ],
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Tree
        root={root}
        revision={1}
        selected={[]}
        dirtyPaths={new Set(["guides/2026/q4/spec.md"])}
        cutPaths={new Set(["guides/2026/q4"])}
        revealParent={vi.fn()}
        choose={vi.fn()}
        menu={menu}
      />
    </QueryClientProvider>,
  );
  const compactRow = await screen.findByRole("treeitem", { name: "guides/2026/q4" });
  const fileRow = screen.getByRole("treeitem", { name: "spec.md" });
  expect(compactRow).toHaveAttribute("aria-level", "1");
  expect(compactRow).toHaveAttribute("data-cut", "true");
  expect(fileRow).toHaveAttribute("aria-level", "2");
  expect(fileRow.querySelector(".docs-tree-dirty-dot")).toBeTruthy();

  const prefixSegment = compactRow.querySelector<HTMLElement>('[data-code-folder-path="guides"]')!;
  expect(prefixSegment).toBeTruthy();
  fireEvent.contextMenu(prefixSegment);
  expect(menu).toHaveBeenCalledWith(expect.anything(), { path: "guides", folder: true }, 0);
});

it("supports Shift range selection, Explorer shortcuts, Type-to-Select, and IME guards", async () => {
  const onSelectChange = vi.fn();
  const onShortcutAction = vi.fn();
  vi.spyOn(docs, "list").mockResolvedValue({
    total: 3,
    entries: [
      { path: "alpha.md", folder: false },
      { path: "beta", folder: true },
      { path: "spec.md", folder: false },
    ],
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Tree
        root={root}
        revision={1}
        selected={["alpha.md", "beta"]}
        onSelectChange={onSelectChange}
        onShortcutAction={onShortcutAction}
        revealParent={vi.fn()}
        choose={vi.fn()}
        menu={vi.fn()}
      />
    </QueryClientProvider>,
  );
  const alpha = await screen.findByRole("treeitem", { name: "alpha.md" });
  const spec = screen.getByRole("treeitem", { name: "spec.md" });
  const tree = screen.getByRole("tree");
  const mod = usesAppleKeyboard() ? { metaKey: true } : { ctrlKey: true };

  // Shift+Click range selection covers files and folders alike
  fireEvent.click(alpha);
  fireEvent.click(spec, { shiftKey: true });
  expect(onSelectChange).toHaveBeenCalledWith(["alpha.md", "beta", "spec.md"]);

  // Explorer shortcuts: F2 rename, Cmd/Ctrl+C/X/V, Delete, Cmd/Ctrl+A
  fireEvent.keyDown(tree, { key: "F2", isComposing: true });
  expect(onShortcutAction).not.toHaveBeenCalled();

  fireEvent.keyDown(tree, { key: "F2" });
  expect(onShortcutAction).toHaveBeenCalledWith({
    kind: "rename",
    entry: { path: "spec.md", folder: false },
    row: 2,
  });

  fireEvent.keyDown(tree, { ...mod, key: "c" });
  expect(onShortcutAction).toHaveBeenCalledWith({ kind: "copy", paths: ["spec.md"] });

  fireEvent.keyDown(tree, { ...mod, key: "x" });
  expect(onShortcutAction).toHaveBeenCalledWith({ kind: "cut", paths: ["spec.md"] });

  fireEvent.keyDown(tree, { ...mod, key: "v" });
  expect(onShortcutAction).toHaveBeenCalledWith({ kind: "paste", targetDir: "" });

  fireEvent.keyDown(tree, { key: "Delete" });
  expect(onShortcutAction).toHaveBeenCalledWith({ kind: "trash", paths: ["spec.md"] });

  fireEvent.keyDown(tree, { ...mod, key: "a" });
  expect(onShortcutAction).toHaveBeenCalledWith({
    kind: "selectAll",
    paths: ["alpha.md", "beta", "spec.md"],
  });

  // Type-to-Select quick locate respects IME composition and clears on Escape
  fireEvent.keyDown(tree, { key: "a", isComposing: true });
  expect(document.querySelector(".docs-tree-typeahead")).toBeNull();
  fireEvent.keyDown(tree, { key: "a" });
  expect(document.querySelector(".docs-tree-typeahead")).toHaveTextContent("a");
  expect(tree).toHaveAttribute("aria-activedescendant", alpha.id);
  fireEvent.keyDown(tree, { key: "Escape" });
  expect(document.querySelector(".docs-tree-typeahead")).toBeNull();
});
