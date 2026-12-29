import { useState } from "react";
import { usesAppleKeyboard } from "../command-shortcuts";
import DocsWorkspace from "./DocsWorkspace";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { docs, type Root, type TaskSource } from "../../platform/docs";
import * as models from "../../platform/agent-models";
import * as storage from "../code-view/agents/agent-storage";
import { DocsContext, type DocTaskReturnTarget } from "./handoff";
import { Organize } from "./Organize";
import { Session } from "./session";
import { capture } from "./sources";
import { FileDialog } from "./FileDialog";
import { Preview } from "./Editor";
const root: Root = { id: "r", key: "a", git: null, path: "/private", name: null, watching: true };
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});
function base() {
  const s = new Session();
  s.root = root;
  s.folders = [root];
  vi.spyOn(docs, "backup").mockResolvedValue();
  vi.spyOn(docs, "save").mockResolvedValue({ text: "new", version: "2" });
  vi.spyOn(docs, "read").mockImplementation((_, path) => Promise.resolve({ text: "from " + path, version: "1" }));
  return s;
}
async function setup(mode: "ask" | "rewrite" | "update" = "update") {
  const s = base();
  vi.spyOn(storage, "listAgentConnections").mockResolvedValue([
    {
      provider: "openai",
      id: "1",
      name: "test model",
      defaultModel: "model",
      availableModels: [],
      endpoint: "https://example.invalid",
      confirmedHost: "example.invalid",
      credentialRef: "test",
      createdAt: "",
      updatedAt: "",
    },
  ]);
  const send = vi.spyOn(models, "sendAgentChatCompletion").mockResolvedValue({
    requestId: "1",
    provider: "openai",
    model: "model",
    content: mode === "rewrite" ? "revised" : mode === "ask" ? "会员冻结时长为30天[S1]。" : "New suggestion [S1]",
    inputTokens: null,
    outputTokens: null,
    latencyMs: 1,
    finishReason: null,
    completedAt: "",
  });
  await s.open("target.md");
  const [target] = await capture(s, ["target.md"]);
  if (mode === "rewrite") Object.assign(target, { text: "target", range: { from: 5, to: 11 }, selection: true });
  const sources = mode === "update" ? await capture(s, ["source.md", "secret.md"]) : [];
  render(
    <Organize
      session={s}
      root={root}
      intent={mode === "ask" ? "ask" : "update"}
      initial={sources}
      target={mode === "ask" ? undefined : target}
      close={vi.fn()}
      saveAs={vi.fn()}
    />,
  );
  await screen.findByText("test model");
  return send;
}
describe("Docs review", () => {
  it("reviews a rewrite and saves only the captured range after approval", async () => {
    const send = await setup("rewrite");
    fireEvent.change(screen.getByPlaceholderText("What would you like to know or write?"), {
      target: { value: "Shorten" },
    });
    expect(screen.queryByText("Find in this folder")).toBeNull();
    fireEvent.click(screen.getByText("Send"));
    const apply = await screen.findByText("Apply changes");
    const payload: unknown = JSON.parse(send.mock.calls[0][0].messages[1].content);
    expect(payload).toMatchObject({ target: { text: "target" }, sources: [] });
    expect(docs.save).not.toHaveBeenCalled();
    fireEvent.click(apply);
    await waitFor(() => expect(docs.save).toHaveBeenCalledWith(root, "target.md", "from revised.md", "1"));
  });
  it("blocks source filenames in cross-folder answer exports", async () => {
    const s = base();
    s.folders.push({ key: "other", path: "/shared", git: null });
    vi.spyOn(docs, "copy").mockResolvedValue();
    const sources = await capture(s, ["private.md"]);
    render(
      <FileDialog
        task={{ kind: "saveAs", path: "reply.md", text: "private.md [S1]", sources }}
        session={s}
        close={vi.fn()}
        review={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "other" } });
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByText("Save").closest("button")).toBeDisabled();
    expect(docs.copy).not.toHaveBeenCalled();
  });
  it("requires explicit folder lookup and limits the reviewed payload to the selected sections", async () => {
    const send = await setup("ask");
    const search = vi
      .spyOn(docs, "search")
      .mockResolvedValue({ hits: [{ path: "policy.md", line: 2 }], partial: true });
    vi.mocked(docs.read).mockResolvedValue({ text: "## Returns\n30 days\n## Private\nexcluded", version: "a" });
    fireEvent.change(screen.getByPlaceholderText("What would you like to know or write?"), {
      target: { value: "Returns" },
    });
    expect(search).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Find in this folder"));
    await screen.findByText(/S1 · policy.md/);
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Send with partial results"));
    await screen.findByText("Save as document…");
    expect(send.mock.calls[0][0].messages[1].content).not.toContain("excluded");
    expect(screen.getByText(/Based on partial results/)).toBeVisible();
    const citation = document.querySelector<HTMLElement>(".docs-citation")!;
    expect(citation).toHaveTextContent("[S1]");
    fireEvent.click(citation);
    fireEvent.click(await screen.findByText("Back to answer"));
    fireEvent.click(screen.getByText("Open source document"));
    fireEvent.click(await screen.findByText("Back to answer"));
    expect(screen.getByText("Save as document…")).toBeVisible();
  });
  it("cancels stale queries and never sends on empty evidence", async () => {
    const send = await setup("ask");
    const search = vi
      .spyOn(docs, "search")
      .mockImplementation((_root, _id, term) =>
        term === "old" ? new Promise(() => {}) : Promise.resolve({ hits: [], partial: false }),
      );
    fireEvent.change(screen.getByPlaceholderText("What would you like to know or write?"), {
      target: { value: "old" },
    });
    fireEvent.click(screen.getByText("Find in this folder"));
    const input = await screen.findByPlaceholderText("Keywords or quoted phrases");
    fireEvent.change(input, { target: { value: "none" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(search.mock.calls.some((call) => call[2] === "none")).toBe(false);
    fireEvent.click(screen.getByText("Find in this folder"));
    await screen.findByText(/No supporting material/);
    expect(screen.getByText("Send").closest("button")).toBeDisabled();
    expect(search.mock.calls.some((call) => call[2] === null)).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
  it("allows removing sources, previews one change and writes only on approval", async () => {
    const send = await setup();
    expect(send).not.toHaveBeenCalled();
    const preview = screen.getByText("Review the exact messages").closest("details")!;
    expect(preview).not.toHaveAttribute("open");
    fireEvent.click(screen.getByText("Review the exact messages"));
    expect(preview).toHaveTextContent("secret.md");
    fireEvent.click(screen.getByRole("button", { name: "Remove secret.md" }));
    expect(preview).not.toHaveTextContent("secret.md");
    fireEvent.click(screen.getByText("Send"));
    const apply = await screen.findByText("Apply changes");
    expect(send.mock.calls[0][0].messages[1].content).not.toContain("secret");
    expect(docs.save).not.toHaveBeenCalled();
    fireEvent.click(apply);
    await waitFor(() =>
      expect(docs.save).toHaveBeenCalledWith(root, "target.md", "New suggestion [source.md](source.md)", "1"),
    );
  });
  it("requires a fresh review if the disk version changes", async () => {
    const send = await setup();
    vi.mocked(docs.read).mockResolvedValue({ version: "2", text: "from outside" });
    fireEvent.click(screen.getByText("Send"));
    await screen.findByRole("alert");
    expect(send).not.toHaveBeenCalled();
    expect(docs.save).not.toHaveBeenCalled();
  });
  it("shows possible incoming links before moving a document without rewriting anything", async () => {
    const session = base();
    vi.spyOn(docs, "search").mockResolvedValue({
      partial: false,
      hits: [
        { path: "overview.md", snippet: "[[渠道说明]]" },
        { path: "notes.md", snippet: "普通文本提到渠道说明" },
      ],
    });
    const move = vi.spyOn(docs, "move");
    render(
      <FileDialog task={{ kind: "move", path: "渠道说明.md" }} session={session} close={vi.fn()} review={vi.fn()} />,
    );
    expect(await screen.findByText("overview.md")).toBeInTheDocument();
    expect(screen.queryByText("notes.md")).not.toBeInTheDocument();
    expect(move).not.toHaveBeenCalled();
    expect(docs.save).not.toHaveBeenCalled();
  });
  it("does not automatically copy source attachments to a repository", async () => {
    const s = base();
    const repo = { key: "repo", path: "/work/docs", git: { root: "/work", relative: "docs", branch: "main" } };
    s.folders.push(repo);
    vi.spyOn(docs, "copy").mockResolvedValue();
    render(
      <FileDialog
        task={{ kind: "saveAs", path: "result.md", text: "private [link](secret.md)" }}
        session={s}
        close={vi.fn()}
        review={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "repo" } });
    expect(screen.getByText(/can be committed/)).toBeInTheDocument();
    expect(docs.copy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(docs.copy).toHaveBeenCalledTimes(1));
    expect(docs.copy).toHaveBeenCalledWith(root, repo, "result.md", "private [link](secret.md)");
  });
  it("follows Wiki references but never fetches remote images", () => {
    const follow = vi.fn();
    const media = vi.spyOn(docs, "media");
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Preview
          path="a.md"
          root={root}
          text="[[file|jump]]\n\n![pixel](https://example.invalid/track.png)"
          navigate={follow}
          external={vi.fn()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByText("jump"));
    expect(follow).toHaveBeenCalledWith("wiki:file");
    expect(media).not.toHaveBeenCalled();
    expect(document.querySelector("img")).toBeNull();
  });
});

it("creates a Markdown document in the chosen subfolder without submitting an IME composition", async () => {
  const copy = vi.spyOn(docs, "copy").mockResolvedValue();
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
  onTestFinished(() => {
    Reflect.deleteProperty(Range.prototype, "getClientRects");
    Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  });
  await openWorkspace([], true);
  fireEvent.contextMenu(screen.getByRole("treeitem", { name: "合同" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "New File…" }));
  const input = screen.getByRole("textbox", { name: "New File…" });
  expect(input).toHaveFocus();
  expect(input).toHaveValue("");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.change(input, { target: { value: " 需求 " } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(copy).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(copy).toHaveBeenCalledWith(root, root, "合同/需求.md", ""));
  expect((await screen.findAllByRole("button", { name: "需求.md" }))[0]).toHaveAttribute("aria-current", "true");
});

it("preserves the folder and extension when renaming and clears stale errors", async () => {
  const session = base();
  vi.spyOn(docs, "search").mockResolvedValue(null);
  vi.spyOn(session, "manage").mockRejectedValue(new Error("exists"));
  render(
    <FileDialog task={{ kind: "move", path: "资料/项目.v1.md" }} session={session} close={vi.fn()} review={vi.fn()} />,
  );
  const input = screen.getByRole<HTMLInputElement>("textbox");
  expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe("项目.v1");
  fireEvent.change(input, { target: { value: "资料/项目.v2.md" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByRole("alert");
  fireEvent.change(input, { target: { value: "资料/项目.v3.md" } });
  expect(screen.queryByRole("alert")).toBeNull();
});

async function openWorkspace(tabs: string[] = [], withFolder = false, extraFiles: string[] = [], list?: typeof docs.list) {
  localStorage.setItem(
    "nodalstudio:docs:" + root.key,
    JSON.stringify({ tabs: tabs.map((path) => ({ path, preview: true })) }),
  );
  vi.spyOn(docs, "read").mockResolvedValue({ text: "# test", version: "1" });
  localStorage.setItem("nodalstudio:docs-last", root.key);
  vi.spyOn(docs, "folders").mockResolvedValue([root]);
  vi.spyOn(docs, "open").mockResolvedValue(root);
  vi.spyOn(docs, "drafts").mockResolvedValue([]);
  vi.spyOn(docs, "revision").mockResolvedValue(1);
  const entries = ["目录.md", ...extraFiles].map((path) => ({ path, folder: false }));
  if (withFolder) entries.unshift({ path: "合同", folder: true });
  vi.spyOn(docs, "list").mockImplementation(list ?? ((_, offset) =>
    Promise.resolve({ total: entries.length, entries: entries.slice(offset, offset + 128) })));
  vi.spyOn(docs, "search").mockResolvedValue({ hits: [], partial: false });
  function Workspace() {
    const [sidebar, setSidebar] = useState(true);
    return (
      <DocsWorkspace
        sidebarId="sidebar"
        sidebar={sidebar}
        setSidebar={setSidebar}
        quitRef={{ current: vi.fn() }}
        consumeReply={vi.fn()}
        openExternal={vi.fn()}
        onReview={vi.fn()}
        showDocs={vi.fn()}
      />
    );
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Workspace />
    </QueryClientProvider>,
  );
  await screen.findByRole("treeitem", { name: "目录.md" });
}
it("opens a document from the tree in rendered preview and allows switching to edit", async () => {
  await openWorkspace();
  fireEvent.click(screen.getByRole("treeitem", { name: "目录.md" }));
  expect(await screen.findByRole("button", { name: "Preview", pressed: true })).toBeVisible();
  expect(await screen.findByRole("heading", { name: "test" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByRole("button", { name: "Edit", pressed: true })).toBeVisible();
  expect(document.querySelector(".cm-content")).toHaveTextContent("# test");
});

it("moves focus within the shortcut event, respects composition and returns to the tree on Escape", async () => {
  await openWorkspace();
  const tree = screen.getByRole("tree");
  tree.focus();
  const keys = usesAppleKeyboard() ? { metaKey: true } : { ctrlKey: true };
  fireEvent.keyDown(tree, { ...keys, key: "p", isComposing: true });
  expect(tree).toHaveFocus();
  fireEvent.keyDown(tree, { ...keys, key: "p" });
  const popup = screen.getByRole("combobox", { name: "Open File Quickly" });
  expect(popup).toHaveFocus();
  expect(docs.search).not.toHaveBeenCalled();
  fireEvent.keyDown(popup, { key: "Escape", isComposing: true });
  expect(popup).toHaveFocus();
  fireEvent.keyDown(popup, { key: "Escape" });
  expect(tree).toHaveFocus();
  fireEvent.keyDown(tree, { ...keys, shiftKey: true, key: "F" });
  const input = screen.getByRole("searchbox");
  expect(input).toHaveFocus();
  fireEvent.change(input, { target: { value: "测试" } });
  expect(await screen.findByText("No matches")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close search" }));
  expect(input).toHaveFocus();
  expect(input).toHaveValue("");
  expect(tree).toBeVisible();
});

it("opens and renames inline with the Files controls, and keeps native writes inside the selected folder", async () => {
  const mkdir = vi.spyOn(docs, "mkdir").mockResolvedValue();
  const move = vi.spyOn(docs, "move").mockResolvedValue();
  await openWorkspace();
  fireEvent.click(screen.getByRole("button", { name: "New Folder…" }));
  const field = screen.getByRole("textbox", { name: "New Folder…" });
  expect(field).toHaveFocus();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.change(field, { target: { value: "笔记" } });
  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  expect(mkdir).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(mkdir).toHaveBeenCalledWith(root, "笔记"));
  await waitFor(() => expect(field).not.toBeInTheDocument());
  fireEvent.contextMenu(screen.getByRole("treeitem", { name: "目录.md" }));
  expect(screen.queryByRole("menuitem", { name: "Close All Tabs" })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
  const rename = screen.getByRole("textbox", { name: "Rename" });
  expect(rename).toHaveValue("目录.md");
  fireEvent.change(rename, { target: { value: "更新.md" } });
  fireEvent.keyDown(rename, { key: "Enter" });
  await waitFor(() => expect(move).toHaveBeenCalledWith(root, "目录.md", "更新.md"));
});

it("uses the clicked tab as the close boundary and disables impossible actions", async () => {
  await openWorkspace(["one.md", "two.md", "three.md"]);
  const tab = (name: string) =>
    within(document.querySelector<HTMLElement>(".code-review-editor-bar")!).getByRole("button", { name });
  const item = (name: string) => screen.getByRole("menuitem", { name });
  fireEvent.contextMenu(tab("two.md"));
  expect(screen.queryByRole("menuitem", { name: "Move to Trash" })).toBeNull();
  fireEvent.click(item("Close Tabs to the Right"));
  await waitFor(() => expect(screen.queryByTitle("three.md")).toBeNull());
  expect(tab("two.md")).toHaveAttribute("aria-current", "true");
  fireEvent.keyDown(tab("two.md"), { key: "F10", shiftKey: true });
  expect(item("Close Tabs to the Right")).toBeDisabled();
  fireEvent.click(item("Close Other Tabs"));
  expect(screen.queryByTitle("one.md")).toBeNull();
  fireEvent.contextMenu(tab("two.md"));
  expect(item("Close Other Tabs")).toBeDisabled();
  fireEvent.click(item("Close All Tabs"));
  expect(document.querySelector(".code-review-tab")).toBeNull();
  expect(screen.getByRole("tree")).toBeInTheDocument();
});

it("reuses the Files project menu and restores the active document on return", async () => {
  await openWorkspace(["one.md"]);
  const other = { ...root, key: "b", id: "second", path: "/work/private" };
  vi.mocked(docs.open).mockResolvedValueOnce(other).mockResolvedValueOnce(root);
  const switcher = () => screen.getByRole("button", { name: "Switch project · private" });
  fireEvent.click(switcher());
  fireEvent.click(screen.getByRole("menuitem", { name: "Add Project…" }));
  await waitFor(() => expect(document.querySelector(".code-review-tab")).toBeNull());
  fireEvent.click(switcher());
  fireEvent.click(screen.getByRole("menuitemradio", { name: "private" }));
  await screen.findAllByRole("button", { name: "one.md" });
  fireEvent.click(screen.getByRole("button", { name: "All Projects" }));
  expect(screen.getByRole("searchbox", { name: /filter|search/i })).toBeInTheDocument();
});

it("uses the shared full-width Markdown frame and supports resetting the document width", async () => {
  await openWorkspace(["one.md"]);
  const menu = () => {
    fireEvent.click(screen.getByRole("button", { name: "Document actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Document width" }));
  };
  const main = screen.getByRole("main");
  expect(
    main.querySelector(".code-review-markdown-frame .code-review-markdown-article .code-review-markdown-content"),
  ).toBeTruthy();
  expect(main.style.getPropertyValue("--file-content-width")).toBe("");
  menu();
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "720" } });
  fireEvent.keyDown(screen.getByRole("spinbutton"), { key: "Enter" });
  expect(main.style.getPropertyValue("--file-content-width")).toBe("720px");
  menu();
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "" } });
  fireEvent.keyDown(screen.getByRole("spinbutton"), { key: "Enter" });
  expect(main.style.getPropertyValue("--file-content-width")).toBe("");
});

it("shares Files pin protection, keyboard tab navigation, grouping and overview", async () => {
  await openWorkspace(["one.md", "two.md", "three.md"]);
  const tab = (name: string) =>
    within(document.querySelector<HTMLElement>(".code-review-editor-bar")!).getByRole("button", { name });
  const action = (name: string) => fireEvent.click(screen.getByRole("menuitem", { name }));
  tab("one.md").focus();
  fireEvent.keyDown(tab("one.md"), { key: "End", keyCode: 229 });
  expect(tab("one.md")).toHaveFocus();
  fireEvent.keyDown(tab("one.md"), { key: "End" });
  expect(tab("three.md")).toHaveFocus();
  fireEvent.contextMenu(tab("one.md"));
  action("Pin Tab");
  expect(tab("one.md").closest("[data-pinned]")).toBeTruthy();
  fireEvent.contextMenu(tab("two.md"));
  action("Close Other Tabs");
  await waitFor(() => expect(screen.queryByTitle("three.md")).toBeNull());
  expect(tab("one.md")).toBeVisible();
  fireEvent.contextMenu(tab("two.md"));
  expect(screen.getByRole("menuitem", { name: "Close Other Tabs" })).toBeDisabled();
  action("Add to New Group…");
  fireEvent.change(screen.getByRole("textbox", { name: /Group name/ }), { target: { value: "资料" } });
  fireEvent.click(screen.getByRole("button", { name: "Create group" }));
  expect(screen.getByText("资料")).toBeVisible();
  fireEvent.click(tab("Open files (2)"));
  const preview = screen.getByRole("checkbox", { name: "Preview tab on single click" });
  fireEvent.click(preview);
  expect(preview).not.toBeChecked();
  fireEvent.keyDown(preview, { key: "Escape" });
  expect(tab("Open files (2)")).toHaveFocus();
});

it("uses the shared quick opener without opening a result during Chinese composition", async () => {
  await openWorkspace(["one.md", "two.md"]);
  const keys = usesAppleKeyboard() ? { metaKey: true } : { ctrlKey: true };
  fireEvent.keyDown(screen.getByRole("tree"), { ...keys, key: "p" });
  const field = screen.getByRole("combobox", { name: "Open File Quickly" });
  expect(field).toHaveFocus();
  expect(screen.getAllByRole("option")).toHaveLength(2);
  fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
  expect(field).toHaveFocus();
  fireEvent.keyDown(field, { key: "ArrowUp" });
  expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");
  fireEvent.keyDown(field, { key: "ArrowDown" });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() =>
    expect(
      within(document.querySelector<HTMLElement>(".code-review-editor-bar")!).getByRole("button", { name: "one.md" }),
    ).toHaveAttribute("aria-current", "true"),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(docs.search).not.toHaveBeenCalled();
});

it("opens the Files context menu from the virtual tree and dismisses without typing a name", async () => {
  await openWorkspace();
  const tree = screen.getByRole("tree");
  tree.focus();
  fireEvent.keyDown(tree, { key: "F10", shiftKey: true, isComposing: true });
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.keyDown(tree, { key: "F10", shiftKey: true });
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Rename…" }), { key: "Escape" });
  expect(tree).toHaveFocus();
  fireEvent.keyDown(tree, { key: "F10", shiftKey: true });
  const item = screen.getByRole("menuitem", { name: "Rename…" });
  fireEvent.click(item);
  const field = screen.getByRole("textbox", { name: "Rename" });
  fireEvent.keyDown(field, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "Rename" })).toBeNull();
  expect(tree).toHaveFocus();
});

it("reveals a breadcrumb folder in the virtual tree and returns focus to it", async () => {
  await openWorkspace(["合同/需求.md"], true);
  fireEvent.click(await screen.findByTitle("Open 合同 in Files"));
  await waitFor(() => expect(docs.list).toHaveBeenCalledWith(root, 0, expect.any(Array), "合同"));
  expect(screen.getByRole("tree")).toHaveFocus();
});

it("cycles visible tabs and ignores modified Ctrl+Tab and repeated close", async () => {
  await openWorkspace(["one.md", "two.md"]);
  const current = () => document.querySelector(".code-review-tabs [aria-current]");
  expect(current()).toHaveAccessibleName("two.md");
  fireEvent.keyDown(window, { ctrlKey: true, altKey: true, key: "Tab" });
  fireEvent.keyDown(window, {
    key: "w",
    repeat: true,
    ...(usesAppleKeyboard() ? { metaKey: true } : { ctrlKey: true }),
  });
  expect(current()).toHaveAccessibleName("two.md");
  fireEvent.keyDown(window, { ctrlKey: true, key: "Tab" });
  await waitFor(() => expect(current()).toHaveAccessibleName("one.md"));
  await waitFor(() => expect(current()).toHaveFocus());
});

it("retains document actions when a media preview cannot load", async () => {
  vi.spyOn(docs, "media").mockRejectedValue(new Error("offline"));
  await openWorkspace(["image.png"]);
  fireEvent.click(await screen.findByRole("button", { name: "Document actions" }));
  expect(screen.getByRole("menuitem", { name: "Copy Relative Path" })).toBeVisible();
});

describe("Docs trace recovery and isolation", () => {
  const folderA: Root = { id: "ra", key: "a", git: null, path: "/docs-a", name: null, watching: true };
  const folderB: Root = { id: "rb", key: "b", git: null, path: "/docs-b", name: null, watching: true };

  function makeTraceSource(overrides?: Partial<TaskSource>): TaskSource {
    return {
      repo: "repo-1",
      folder: folderA.key,
      task: "task-1",
      revision: 2,
      path: "spec.md",
      version: "v1",
      line: 4,
      ...overrides,
    };
  }

  function renderBridgedWorkspace(opts: {
    session: Session;
    repo?: string;
    locate?: TaskSource;
    returnTask?: DocTaskReturnTarget;
    located?: () => void;
    returnToTask?: (target: DocTaskReturnTarget) => void;
  }) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const located = opts.located ?? vi.fn();
    const returnToTask = opts.returnToTask ?? vi.fn();
    const ui = (props: {
      repo?: string;
      locate?: TaskSource;
      returnTask?: DocTaskReturnTarget;
    }) => (
      <QueryClientProvider client={queryClient}>
        <DocsContext.Provider
          value={{
            repo: props.repo,
            canTask: true,
            session: opts.session,
            register: vi.fn(),
            forward: vi.fn(() => false),
            clear: vi.fn(),
            openCode: vi.fn(),
            openDocs: vi.fn(),
            locate: props.locate,
            located,
            returnTask: props.returnTask,
            returnToTask,
          }}
        >
          <DocsWorkspace
            sidebarId="sidebar"
            sidebar
            setSidebar={vi.fn()}
            quitRef={{ current: vi.fn(() => Promise.resolve(true)) }}
            consumeReply={vi.fn()}
            openExternal={vi.fn()}
            onReview={vi.fn()}
            showDocs={vi.fn()}
          />
        </DocsContext.Provider>
      </QueryClientProvider>
    );
    const result = render(ui({ repo: opts.repo ?? "repo-1", locate: opts.locate, returnTask: opts.returnTask }));
    return { ...result, ui, located, returnToTask };
  }

  it("shows explicit historical metadata, version delta, open-current option, and same-project Return to task when disk version changed (even with no open tab)", async () => {
    const source = makeTraceSource();
    const session = new Session();
    session.root = folderA;
    session.folders = [folderA];
    vi.spyOn(docs, "folders").mockResolvedValue([folderA]);
    vi.spyOn(docs, "open").mockResolvedValue(folderA);
    vi.spyOn(docs, "drafts").mockResolvedValue([]);
    vi.spyOn(docs, "revision").mockResolvedValue(1);
    vi.spyOn(docs, "list").mockResolvedValue({ total: 1, entries: [{ path: "spec.md", folder: false }] });
    vi.spyOn(docs, "links").mockResolvedValue({ projects: [], sources: [source] });
    vi.spyOn(docs, "read").mockResolvedValue({ text: "# Updated spec\nline 2", version: "v2" });

    const returnToTask = vi.fn();
    renderBridgedWorkspace({
      session,
      locate: source,
      returnTask: { repo: "repo-1", taskId: "task-1", revision: 2, title: "Checkout spec" },
      returnToTask,
    });

    // Original sourceUnavailable error still surfaces, AND historical trace bar renders with no open tab!
    expect(await screen.findByText("Historical reference")).toBeVisible();
    expect(screen.getByText(/Original task: Checkout spec · v2/)).toBeVisible();
    expect(screen.getByText("Source: spec.md · L4")).toBeVisible();
    expect(screen.getByText("Recorded v1 · Current v2")).toBeVisible();
    expect(session.active).toBeUndefined();

    // Returning to task works even without an open tab
    fireEvent.click(screen.getByRole("button", { name: "Return to task" }));
    expect(returnToTask).toHaveBeenCalledWith({
      repo: "repo-1",
      taskId: "task-1",
      revision: 2,
      title: "Checkout spec",
    });

    // Explicitly opening current document loads it without jumping to stale line 4
    fireEvent.click(screen.getByRole("button", { name: "Open current document" }));
    await waitFor(() => expect(session.active?.path).toBe("spec.md"));
    expect(session.active?.jump).toBeUndefined();
  });

  it("shows historical trace bar with Return to task on unlinked or missing documents without fabricating content", async () => {
    const source = makeTraceSource({ line: 12 });
    const session = new Session();
    session.root = folderA;
    session.folders = [folderA];
    vi.spyOn(docs, "folders").mockResolvedValue([folderA]);
    vi.spyOn(docs, "open").mockResolvedValue(folderA);
    vi.spyOn(docs, "drafts").mockResolvedValue([]);
    vi.spyOn(docs, "revision").mockResolvedValue(1);
    vi.spyOn(docs, "list").mockResolvedValue({ total: 0, entries: [] });
    vi.spyOn(docs, "links").mockResolvedValue({ projects: [], sources: [] });

    const returnToTask = vi.fn();
    const { rerender, ui } = renderBridgedWorkspace({
      session,
      locate: source,
      returnTask: { repo: "repo-1", taskId: "task-1", revision: 2, title: "Unlinked task" },
      returnToTask,
    });

    expect(await screen.findByText(/Document link was removed/i)).toBeVisible();
    expect(screen.getByText("Source: spec.md · L12")).toBeVisible();
    expect(screen.getByText("Recorded v1")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open current document" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Return to task" }));
    expect(returnToTask).toHaveBeenCalledWith({
      repo: "repo-1",
      taskId: "task-1",
      revision: 2,
      title: "Unlinked task",
    });

    // Missing disk file case: link exists, docs.read fails -> historical metadata only, no open-current button!
    returnToTask.mockClear();
    vi.mocked(docs.links).mockResolvedValue({ projects: [], sources: [source] });
    vi.spyOn(docs, "read").mockRejectedValue(new Error("missing"));
    rerender(
      ui({
        repo: "repo-1",
        locate: { ...source },
        returnTask: { repo: "repo-1", taskId: "task-1", revision: 2, title: "Missing file task" },
      }),
    );

    expect(await screen.findByText(/Original document is missing on disk/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open current document" })).toBeNull();
    expect(session.active).toBeUndefined();
  });

  it("never overwrites a dirty tab or jumps to a stale line when tracing a modified open document", async () => {
    const source = makeTraceSource({ line: 7 });
    const session = new Session();
    session.root = folderA;
    session.folders = [folderA];
    vi.spyOn(docs, "folders").mockResolvedValue([folderA]);
    vi.spyOn(docs, "open").mockResolvedValue(folderA);
    vi.spyOn(docs, "drafts").mockResolvedValue([]);
    vi.spyOn(docs, "revision").mockResolvedValue(1);
    vi.spyOn(docs, "backup").mockResolvedValue();
    vi.spyOn(docs, "list").mockResolvedValue({ total: 1, entries: [{ path: "spec.md", folder: false }] });
    vi.spyOn(docs, "links").mockResolvedValue({ projects: [], sources: [source] });
    vi.spyOn(docs, "read").mockResolvedValue({ text: "# Original spec", version: "v1" });

    await session.open("spec.md");
    session.edit(session.active!, "User unsaved local edits");
    expect(session.active?.dirty).toBe(true);

    renderBridgedWorkspace({
      session,
      locate: source,
      returnTask: { repo: "repo-1", taskId: "task-1", revision: 2, title: "Dirty trace task" },
    });

    expect(await screen.findByText(/Unsaved edits exist in this document/i)).toBeVisible();
    expect(screen.getByText("Source: spec.md · L7")).toBeVisible();
    expect(screen.getByText("Recorded v1 · Current v1")).toBeVisible();
    expect(session.active?.text).toBe("User unsaved local edits");
    expect(session.active?.jump).toBeUndefined();
  });

  it("binds valid trace strictly to folder+repo+path and returnTo.taskId, hiding it on same-named files in another folder and blocking stale async project pollution", async () => {
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(),
    });
    onTestFinished(() => {
      Reflect.deleteProperty(Range.prototype, "getClientRects");
      Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    });
    const source = makeTraceSource({ line: 2 });
    const session = new Session();
    session.root = folderA;
    session.folders = [folderA, folderB];
    vi.spyOn(docs, "folders").mockResolvedValue([folderA, folderB]);
    vi.spyOn(docs, "open").mockImplementation((key) => Promise.resolve(key === folderB.key ? folderB : folderA));
    vi.spyOn(docs, "close").mockResolvedValue();
    vi.spyOn(docs, "drafts").mockResolvedValue([]);
    vi.spyOn(docs, "revision").mockResolvedValue(1);
    vi.spyOn(docs, "list").mockResolvedValue({ total: 1, entries: [{ path: "spec.md", folder: false }] });
    vi.spyOn(docs, "links").mockResolvedValue({ projects: [], sources: [source] });
    vi.spyOn(docs, "read").mockResolvedValue({ text: "# Exact spec\nLine 2", version: "v1" });

    const returnToTask = vi.fn();
    const { rerender, ui } = renderBridgedWorkspace({
      session,
      locate: source,
      // Deliberately mismatched returnTask.taskId MUST be ignored in favor of source.task!
      returnTask: { repo: "repo-1", taskId: "unrelated-task", revision: 9, title: "Wrong task" },
      returnToTask,
    });

    const returnBtn = await screen.findByRole("button", { name: "Return to task" });
    expect(screen.getByText("Source: spec.md · L2")).toBeVisible();
    fireEvent.click(returnBtn);
    expect(returnToTask).toHaveBeenCalledWith({
      repo: "repo-1",
      taskId: "task-1",
      revision: 2,
    });

    // Mirror real App.tsx `located: () => setLocateDoc(undefined)` consumption before switching folders.
    rerender(ui({ repo: "repo-1", locate: undefined }));

    // Switch to Folder B which ALSO has a same-named "spec.md" -> Folder A's trace MUST NOT appear!
    await session.switchRoot(folderB.key);
    await session.open("spec.md");
    await waitFor(() => expect(session.root?.key).toBe(folderB.key));
    expect(screen.queryByRole("button", { name: "Return to task" })).toBeNull();
    expect(screen.queryByText(/Original task:/)).toBeNull();

    // Async in-flight locateSource for repo-1 MUST NOT pollute repo-2 if project switches mid-flight!
    let resolveLinks!: (value: { projects: [string, string][]; sources: TaskSource[] }) => void;
    vi.mocked(docs.links).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLinks = resolve;
        }),
    );
    rerender(ui({ repo: "repo-1", locate: { ...source, path: "late.md" } }));
    await waitFor(() => expect(typeof resolveLinks).toBe("function"));

    // Switch active project to repo-2 BEFORE docs.links resolves
    rerender(ui({ repo: "repo-2", locate: undefined }));
    resolveLinks({ projects: [], sources: [] });
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.queryByText(/Historical reference/)).toBeNull();
    expect(screen.queryByText(/late\.md/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Return to task" })).toBeNull();
  });
});

describe("Docs Explorer VS Code parity", () => {
  it("copies and cuts all 150 files with the original cursor scrolled out of view", async () => {
    await openWorkspace([], false, Array.from({ length: 149 }, (_, i) => i + ".md"));
    const tree = screen.getByRole("tree");
    const mod = usesAppleKeyboard() ? { metaKey: true } : { ctrlKey: true };
    fireEvent.scroll(tree, { target: { scrollTop: 96 * 28 } });
    await screen.findByLabelText("148.md");
    fireEvent.keyDown(tree, { ...mod, key: "a" });
    await screen.findByRole("button", { name: "Move 150 Items to Trash" });
    fireEvent.keyDown(tree, { ...mod, key: "c" });
    expect(screen.getByText("Copied 150 items")).toBeVisible();
    fireEvent.keyDown(tree, { ...mod, key: "x" });
    expect(screen.getByText("Cut 150 items")).toBeVisible();
    expect(tree.querySelectorAll('[data-cut="true"]')).toHaveLength(86);
  });

  it("opens a nested hidden file through the tree and removes hidden paths from selection when hidden again", async () => {
    await openWorkspace([], false, [], (_, _offset, expanded, _focus, options) => {
      const entries = [{ path: "目录.md", folder: false }];
      if (options?.showHidden) {
        if (expanded.includes(".notes")) entries.unshift({ path: ".notes/.draft.md", folder: false });
        entries.unshift({ path: ".notes", folder: true });
      }
      return Promise.resolve({ entries, total: entries.length });
    });
    const toggleHidden = () => {
      fireEvent.click(screen.getByRole("button", { name: "View options" }));
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show hidden files" }));
    };
    expect(screen.queryByLabelText(".notes")).toBeNull();
    toggleHidden();
    fireEvent.click(await screen.findByLabelText(".notes"));
    fireEvent.click(await screen.findByLabelText(".draft.md"));
    await screen.findByRole("heading", { name: "test" });
    expect(docs.read).toHaveBeenCalledWith(root, ".notes/.draft.md");
    const tree = screen.getByRole("tree");
    fireEvent.keyDown(tree, { ...(usesAppleKeyboard() ? { metaKey: true } : { ctrlKey: true }), key: "a" });
    expect(screen.getByRole("button", { name: "Move 2 Items to Trash" })).toBeVisible();
    toggleHidden();
    await screen.findByLabelText("目录.md");
    expect(within(tree).queryByLabelText(".draft.md")).toBeNull();
    expect(screen.queryByRole("button", { name: "Move 2 Items to Trash" })).toBeNull();
  });

  it("supports nested path creation, copy/paste/duplicate, batch trash and view options", async () => {
    const createFile = vi.spyOn(docs, "createFile").mockResolvedValue();
    const copyEntry = vi.spyOn(docs, "copyEntry").mockResolvedValue("合同/目录.md");
    const trash = vi.spyOn(docs, "trash").mockResolvedValue();
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
    onTestFinished(() => {
      Reflect.deleteProperty(Range.prototype, "getClientRects");
      Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    });
    await openWorkspace([], true);

    // 1. Smart active-folder + nested path creation via inline input ("guides/2026/spec") -> docs.createFile
    fireEvent.click(screen.getByRole("button", { name: "New File…" }));
    const field = screen.getByRole("textbox", { name: "New File…" });
    fireEvent.change(field, { target: { value: "guides/2026/spec" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(createFile).toHaveBeenCalledWith(root, "合同/guides/2026/spec.md", ""));

    // 2. Copy -> Paste into folder + Duplicate
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "目录.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
    expect(screen.getByText("Copied 目录.md")).toBeVisible();
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "合同" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }));
    await waitFor(() => expect(copyEntry).toHaveBeenCalledWith(root, "目录.md", "合同", false));

    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "目录.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    await waitFor(() => expect(copyEntry).toHaveBeenCalledWith(root, "目录.md", "", true));

    // 3. Batch trash via multi-select + Delete
    const folderItem = screen.getByRole("treeitem", { name: "合同" });
    fireEvent.click(folderItem);
    const tree = screen.getByRole("tree");
    await waitFor(() => expect(tree).toHaveAttribute("aria-busy", "false"));
    fireEvent.click(screen.getByRole("treeitem", { name: "目录.md" }), { shiftKey: true });
    fireEvent.keyDown(tree, { key: "Delete" });
    expect(await screen.findByRole("heading", { name: "Move 2 Items to Trash" })).toBeVisible();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move 2 Items to Trash" }));
    await waitFor(() => expect(trash).toHaveBeenCalledWith(root, "合同"));
    await waitFor(() => expect(trash).toHaveBeenCalledWith(root, "目录.md"));

    // 4. View options toggle and persistence
    fireEvent.click(screen.getByRole("button", { name: "View options" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show hidden files" }));
    await waitFor(() =>
      expect(docs.list).toHaveBeenCalledWith(root, 0, expect.any(Array), undefined, {
        compactFolders: true,
        showHidden: true,
        sortOrder: "name",
      }),
    );
    expect(JSON.parse(localStorage.getItem("nodalstudio:docs:tree-prefs") ?? "{}")).toMatchObject({
      showHidden: true,
      compactFolders: true,
      sortOrder: "name",
    });
  });

  it("persists folder expansion and clears it with Collapse All", async () => {
    // Creating and pasting files auto-expand their parent. Start with a fresh tree.
    await openWorkspace([], true);
    await waitFor(() => expect(screen.getByRole("tree")).toHaveAttribute("aria-busy", "false"));
    const folder = () => screen.getByRole("treeitem", { name: "合同" });
    const saved = () => JSON.parse(localStorage.getItem(`nodalstudio:docs:${root.key}:expanded`) ?? "null") as unknown;
    expect(folder()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(folder());
    expect(folder()).toHaveAttribute("aria-expanded", "true");
    expect(saved()).toEqual(["合同"]);
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(folder()).toHaveAttribute("aria-expanded", "false");
    expect(saved()).toEqual([]);
  });

  it("moves a document into a folder via pointer drag-and-drop", async () => {
    const move = vi.spyOn(docs, "move").mockResolvedValue();
    await openWorkspace([], true);
    const fileItem = screen.getByRole("treeitem", { name: "目录.md" });
    const folderItem = screen.getByRole("treeitem", { name: "合同" });
    const origElementFromPoint = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: vi.fn().mockReturnValue(folderItem),
    });
    onTestFinished(() => {
      if (origElementFromPoint) Object.defineProperty(document, "elementFromPoint", origElementFromPoint);
      else Reflect.deleteProperty(document, "elementFromPoint");
    });

    fireEvent.pointerDown(fileItem, { button: 0, pointerId: 1, clientX: 10, clientY: 40, pointerType: "mouse" });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 10, clientY: 12 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 10, clientY: 12 });

    await waitFor(() => expect(move).toHaveBeenCalledWith(root, "目录.md", "合同/目录.md"));
  });
});

it("previews source files from the tree and offers a deliberate fallback for binary files", async () => {
  let value = 42;
  const preview = vi.spyOn(docs, "previewText").mockImplementation((_, path) => path === "main.ts"
    ? Promise.resolve({ text: "const value = " + value + ";", version: String(value) })
    : Promise.reject(new Error("encoding")));
  const external = vi.spyOn(docs, "openExternal").mockResolvedValue();
  await openWorkspace([], false, ["main.ts", "data.bin"]);
  fireEvent.click(screen.getByRole("treeitem", { name: "main.ts" }));
  await screen.findByText("Read-only preview");
  expect(preview).toHaveBeenCalledWith(root, "main.ts");
  await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent("const value = 42;"));
  expect(screen.queryByRole("alert")).toBeNull();
  value++;
  fireEvent.focus(window);
  await waitFor(() => expect(document.querySelector(".cm-content")).toHaveTextContent("const value = 43;"));
  fireEvent.click(screen.getByRole("treeitem", { name: "data.bin" }));
  expect(await screen.findByText("This file is not UTF-8 text.")).toBeVisible();
  expect(external).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open in Default App" }));
  expect(external).toHaveBeenCalledWith(root, "data.bin");
  fireEvent.click(screen.getByRole("treeitem", { name: "目录.md" }));
  expect(await screen.findByRole("heading", { name: "test" })).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
});
