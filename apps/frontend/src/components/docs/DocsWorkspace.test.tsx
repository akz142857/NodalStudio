import { useState } from "react";
import { usesAppleKeyboard } from "../command-shortcuts";
import DocsWorkspace from "./DocsWorkspace";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { docs, type Root } from "../../platform/docs";
import * as models from "../../platform/agent-models";
import * as storage from "../code-view/agents/agent-storage";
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
async function setup() {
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
    content: "New suggestion [S1]",
    inputTokens: null,
    outputTokens: null,
    latencyMs: 1,
    finishReason: null,
    completedAt: "",
  });
  await s.open("target.md");
  const [target] = await capture(s, ["target.md"]);
  const sources = await capture(s, ["source.md", "secret.md"]);
  render(
    <Organize
      session={s}
      root={root}
      intent="update"
      initial={sources}
      target={target}
      close={vi.fn()}
      saveAs={vi.fn()}
    />,
  );
  await screen.findByText("test model");
  return send;
}
describe("Docs review", () => {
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
  expect(await screen.findByRole("button", { name: "需求.md" })).toHaveAttribute("aria-current", "true");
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

async function openWorkspace(tabs: string[] = [], withFolder = false) {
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
  const entries = [{ path: "目录.md", folder: false }];
  if (withFolder) entries.unshift({ path: "合同", folder: true });
  vi.spyOn(docs, "list").mockResolvedValue({ total: entries.length, entries });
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
it("moves focus within the shortcut event, respects composition and returns to the tree on Escape", async () => {
  await openWorkspace();
  const tree = screen.getByRole("tree");
  tree.focus();
  const keys = usesAppleKeyboard() ? { metaKey: true } : { ctrlKey: true };
  fireEvent.keyDown(tree, { ...keys, key: "p", isComposing: true });
  expect(tree).toHaveFocus();
  fireEvent.keyDown(tree, { ...keys, key: "p" });
  const input = screen.getByRole("searchbox");
  expect(input).toHaveFocus();
  expect(docs.search).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  expect(input).toHaveFocus();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(tree).toHaveFocus();
  fireEvent.keyDown(tree, { ...keys, shiftKey: true, key: "F" });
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
  const tab = (name: string) => screen.getByRole("button", { name });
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
  expect(document.querySelector(".docs-tab")).toBeNull();
  expect(screen.getByRole("tree")).toBeInTheDocument();
});

it("reuses the Files project menu and restores the active document on return", async () => {
  await openWorkspace(["one.md"]);
  const other = { ...root, key: "b", id: "second", path: "/work/private" };
  vi.mocked(docs.open).mockResolvedValueOnce(other).mockResolvedValueOnce(root);
  const switcher = () => screen.getByRole("button", { name: "Switch project · private" });
  fireEvent.click(switcher());
  fireEvent.click(screen.getByRole("menuitem", { name: "Add Project…" }));
  await waitFor(() => expect(document.querySelector(".docs-tab")).toBeNull());
  fireEvent.click(switcher());
  fireEvent.click(screen.getByRole("menuitemradio", { name: "private" }));
  await screen.findByRole("button", { name: "one.md" });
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
