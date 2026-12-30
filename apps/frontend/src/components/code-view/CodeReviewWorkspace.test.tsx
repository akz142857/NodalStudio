import { resetWorkspaceStorage } from "../../platform/workspace-records";
import * as docsPlatform from "../../platform/docs";
import { assertUpdateCanRestart } from "../../platform/update-guard";
import { hasPendingCodeEdits } from "./code-edit-store";
import { changeCodeProject } from "./code-project-change";
import { readRecovery, recoveryScope, scratchScope } from "./code-recovery";
import { selectWorkspaceGeneration } from "../../platform/workspace-storage";
import { EditorView } from "@codemirror/view";
import { highlightingFor } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { webcrypto } from "node:crypto";
import { lint } from "markdownlint/sync";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { WorkspaceVisibleContext } from "../../design-system/workspace-visibility";
import { codeShortcutEvent, type CodeShortcut } from "../command-shortcuts";
import { performScopedSelectAll } from "../editor-selection";
import type { CodeDefinitionRequest, CodeDefinitionResult, CodeDocumentHighlightRange, CodeDocumentOutlineRequest, CodeReviewCompactFolders,
  CodeChangeComparison, CodeDocumentOutlineResult, CodeFileOpenRequest, CodeLanguageStatus, CodeReviewChange, CodeReviewChanges, CodeReviewDirectory, CodeReviewPlatform, CodeReviewProject,
  CodeSavedProject, CodeSavedProjectGroup, CodeWorkspaceChangeEvent } from "../../platform/code-review";
import { CodeReviewWorkspace } from "./CodeReviewWorkspace";
import { codeReviewKeys } from "./code-review-query-keys";
import { reviewHistory, saveReviewNote } from "./code-review-notes";
import { addLineComment } from "./code-review-line-comments";
import { branchScopeKey } from "./code-review-scope";

vi.mock("./code-review-checks", async (original) => {
  const module = await original<typeof import("./code-review-checks")>();
  return { ...module, checkMarkdown: vi.fn<typeof module.checkMarkdown>(({ text, config, limit }) => {
    const findings = lint({ strings: { markdown: text }, config }).markdown;
    return Promise.resolve({ version: "0.42.2", findings: findings.slice(0, limit), total: findings.length });
  }) };
});

function renderWorkspace(api: CodeReviewPlatform, client = new QueryClient(), extensionsMode?: Parameters<typeof CodeReviewWorkspace>[0]["extensionsMode"], extensionsOffline = false, allowFinderReveal = false, allowFinder = false) {
  function Workspace({ outlineOpen }: { outlineOpen: boolean }) {
    const [sidebarOpen, setSidebarOpen] = useState(true);
    return <QueryClientProvider client={client}>
      <CodeReviewWorkspace api={api} sidebarId="project-sidebar" sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen}
        outlineId="code-outline" outlineOpen={outlineOpen} extensionsMode={extensionsMode} extensionsOffline={extensionsOffline}
        allowFinderReveal={allowFinderReveal} allowFinder={allowFinder}
        eslintAvailability={api.eslint ? "enabled" : "eslintUnavailable"} />
    </QueryClientProvider>;
  }
  const result = render(<Workspace outlineOpen={false} />);
  return { ...result, openOutline: (open: boolean) => result.rerender(<Workspace outlineOpen={open} />) };
}

const projectNavigator = () => within(screen.getByRole("navigation", { name: "Project navigator" }));

beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
});

afterAll(() => {
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});

it("opens a requested project file at its source position and drops requests for a different project", async () => {
  const project = { id: "terminal-project", key: "terminal-project", name: "Terminal project", git: "folder", baseline: null } as const;
  const file = vi.fn().mockResolvedValue({ before: null, after: { state: "text", text: "const first = 1;\nconst second = 2;" }, indexOnly: false });
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file,
  };
  const client = new QueryClient();
  const consumed = vi.fn();
  const request = { projectId: project.id, path: "src/main.ts", position: { line: 1, character: 6 } };
  const view = (fileOpenRequest: CodeFileOpenRequest) =>
    <QueryClientProvider client={client}>
      <CodeReviewWorkspace api={api} sidebarId="project-sidebar" sidebarOpen setSidebarOpen={vi.fn()}
        outlineId="code-outline" outlineOpen={false} fileOpenRequest={fileOpenRequest} onConsumeFileOpenRequest={consumed} />
    </QueryClientProvider>;
  const rendered = render(view(request));
  await waitFor(() => {
    const editor = rendered.container.querySelector<HTMLElement>(".cm-editor");
    const state = editor && EditorView.findFromDOM(editor)?.state;
    expect(state?.selection.main.head).toBe((state?.doc.line(2).from ?? -1) + 6);
  });
  expect(file).toHaveBeenCalledWith(project.id, request.path, false);
  expect(consumed).toHaveBeenCalledWith(request);

  const stale = { ...request, projectId: "closed-project", path: "src/not-opened.ts" };
  rendered.rerender(view(stale));
  await waitFor(() => expect(consumed).toHaveBeenCalledWith(stale));
  expect(file).toHaveBeenCalledTimes(1);
});

it("recommends and enables only bundled syntax while offline in the App Store edition", async () => {
  const install = vi.fn().mockResolvedValue(null);
  const syntax = { id: "tamasfe.even-better-toml", name: "TOML", version: "0.21.2", extensions: [".toml"] };
  const enable = vi.fn().mockResolvedValue({
    ...syntax, description: "", publisher: "tamasfe", fileName: "toml.tmLanguage.json",
    sha256: "fixture", engine: "*", capability: "syntax", enabled: true, source: "bundledSyntax", languages: [],
  });
  const search = vi.fn();
  const debug = vi.fn();
  const choose = vi.fn().mockResolvedValue(null);
  const changes = vi.fn().mockResolvedValue({ files: [], limited: false });
  const installed = vi.fn().mockResolvedValue([]);
  const listSyntax = vi.fn().mockResolvedValue([syntax]);
  renderWorkspace({
    current: () => Promise.resolve({ id: "store-project", key: "store-project", name: "Store project", git: "folder", baseline: null }),
    choose, changes,
    directory: () => Promise.resolve({ entries: [], limited: false }),
    paths: () => Promise.resolve({ paths: ["docs.toml", "app.py", "main.js"], limited: false }),
    file: vi.fn(),
    extensions: {
      list: installed, install, change: vi.fn(), prepare: vi.fn(),
      syntaxCatalog: { list: listSyntax, enable },
      openVsx: { search, detail: vi.fn(), updates: vi.fn(), install: vi.fn() },
    },
    pythonDebug: { prepare: debug, start: vi.fn(), control: vi.fn(), stop: vi.fn() },
  }, new QueryClient(), "syntax", true);

  fireEvent.click(await screen.findByRole("button", { name: "Extensions" }));
  expect(screen.queryByRole("searchbox", { name: "Search Open VSX" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Python Debugger" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Extension actions" })).toBeNull();
  await screen.findByRole("button", { name: "Enable TOML syntax" });
  const toolbar = within(screen.getByRole("group", { name: "Extensions actions" }));
  const refresh = toolbar.getByRole("button", { name: "Refresh extensions" });
  await waitFor(() => expect(refresh).toBeEnabled());
  fireEvent.click(refresh);
  await waitFor(() => expect(installed).toHaveBeenCalledTimes(2));
  expect(listSyntax).toHaveBeenCalledTimes(2);
  expect(changes).toHaveBeenCalledOnce();
  const installSyntax = toolbar.getByRole("button", { name: "Enable bundled syntax…" });
  await waitFor(() => expect(installSyntax).toBeEnabled());
  fireEvent.click(installSyntax);
  fireEvent.click(screen.getByRole("menuitem", { name: "Enable TOML syntax" }));
  expect(await screen.findByRole("button", { name: "Manage TOML" })).toBeVisible();
  expect(installSyntax).toBeDisabled();
  expect(enable).toHaveBeenCalledExactlyOnceWith("store-project", syntax.id);
  expect(install).not.toHaveBeenCalled();
  expect(choose).not.toHaveBeenCalled();
  expect(search).not.toHaveBeenCalled();
  expect(debug).not.toHaveBeenCalled();
});

it("routes each sidebar toolbar to the active Files, Search, or Changes panel", { timeout: 15_000 }, async () => {
  const project = { id: "toolbars", key: "toolbars", name: "Toolbar project", git: "ready", baseline: "abc123" } as const;
  const choose = vi.fn().mockResolvedValue(null);
  const changes = vi.fn().mockResolvedValue({ files: [], limited: false });
  const directory = vi.fn().mockResolvedValue({ entries: [{ name: "report.py", path: "report.py", directory: false }], limited: false });
  const searchContent = vi.fn().mockResolvedValue({ files: [], limited: false });
  const createEntry = vi.fn().mockResolvedValue("new.py");
  renderWorkspace({ current: () => Promise.resolve(project), choose, changes, directory, searchContent, createEntry, file: vi.fn() });

  const changeActions = within(await screen.findByRole("group", { name: "Changes actions" }));
  const refreshChanges = changeActions.getByRole("button", { name: "Refresh changes" });
  await waitFor(() => expect(refreshChanges).toBeEnabled());
  fireEvent.click(refreshChanges);
  await waitFor(() => expect(changes).toHaveBeenCalledTimes(2));
  expect(directory).not.toHaveBeenCalled();

  fireEvent.click(projectNavigator().getByRole("button", { name: "Files" }));
  await screen.findByRole("button", { name: "report.py" });
  const fileActions = within(screen.getByRole("group", { name: "Files actions" }));
  fireEvent.click(fileActions.getByRole("button", { name: "Refresh files" }));
  await waitFor(() => expect(directory).toHaveBeenCalledTimes(2));
  expect(changes).toHaveBeenCalledTimes(3);
  const newFile = fileActions.getByRole("button", { name: "New File…" });
  newFile.focus();
  fireEvent.click(newFile);
  const inlineInput = screen.getByRole("textbox", { name: "New File…" });
  expect(inlineInput).toHaveFocus();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(inlineInput, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "New File…" })).toBeNull();
  expect(newFile).toHaveFocus();
  expect(createEntry).not.toHaveBeenCalled();

  await screen.findByRole("navigation", { name: "Project navigator" });
  fireEvent.click(projectNavigator().getByRole("button", { name: "Search" }));
  const searchActions = within(screen.getByRole("group", { name: "Search actions" }));
  const refreshSearch = searchActions.getByRole("button", { name: "Refresh search results" });
  expect(refreshSearch).toBeDisabled();
  fireEvent.change(screen.getByRole("combobox", { name: "Project Content" }), { target: { value: "total" } });
  await waitFor(() => expect(searchContent).toHaveBeenCalledOnce());
  await waitFor(() => expect(refreshSearch).toBeEnabled());
  fireEvent.click(refreshSearch);
  await waitFor(() => expect(searchContent).toHaveBeenCalledTimes(2));
  expect(searchContent).toHaveBeenLastCalledWith(project.id, "total");
  expect(changes).toHaveBeenCalledTimes(3);
  expect(directory).toHaveBeenCalledTimes(2);
  expect(choose).not.toHaveBeenCalled();
});

it.each([
  { path: "analysis.rs", before: 'fn title() -> \'static str { "before" }', after: 'fn title() -> \'static str { "after" }' },
  { path: "main.go", before: 'func title() string { return "before" }', after: 'func title() string { return "after" }' },
])("syntax-highlights deleted lines in the offline $path Diff", async ({ path, before, after }) => {
  const project = { id: path, key: path, name: "Offline project", git: "ready", baseline: "abc" } as const;
  const change: CodeReviewChange = { path, previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "evidence" };
  const { container } = renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(),
    changes: () => Promise.resolve({ files: [change], limited: false }),
    file: () => Promise.resolve({ before: { state: "text", text: before }, after: { state: "text", text: after },
      evidence: change.evidence, indexOnly: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
  }, new QueryClient(), undefined, true);
  await waitFor(() => {
    const editor = container.querySelector<HTMLElement>(".cm-editor");
    const view = editor && EditorView.findFromDOM(editor);
    const stringClass = view && highlightingFor(view.state, [tags.string])?.split(" ")[0];
    expect(stringClass).toBeTruthy();
    const deleted = editor?.querySelector(".cm-deletedChunk .cm-deletedLine");
    const strings = Array.from(deleted?.querySelectorAll(`.${stringClass}`) ?? [], (part) => part.textContent).join("");
    expect(strings).toBe('"before"');
  });
});

it("aligns the default Code sidebar and remembers a custom width after leaving the workspace", async () => {
  const storageKey = "nodalstudio:code:layout:sidebar";
  window.localStorage.removeItem(storageKey);
  try {
    const project = { id: "sidebar-width", key: "sidebar-width", name: "Sidebar width", git: "ready", baseline: "abc" } as const;
    const api = {
      current: () => Promise.resolve(project), choose: vi.fn(),
      changes: () => Promise.resolve({ files: [], limited: false }), file: vi.fn(),
      directory: () => Promise.resolve({ entries: [], limited: false }),
    };
    const first = renderWorkspace(api);
    const divider = await screen.findByRole("separator", { name: "Resize left sidebar" });
    expect(divider).toHaveAttribute("aria-valuenow", "282");
    fireEvent.keyDown(divider, { key: "ArrowLeft" });
    expect(divider).toHaveAttribute("aria-valuenow", "280");
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(divider).toHaveAttribute("aria-valuenow", "296");
    first.unmount();
    renderWorkspace(api);
    const restored = await screen.findByRole("separator", { name: "Resize left sidebar" });
    expect(restored).toHaveAttribute("aria-valuenow", "296");
    fireEvent.keyDown(restored, { key: "Home" });
    expect(restored).toHaveAttribute("aria-valuenow", "280");
  } finally {
    window.localStorage.removeItem(storageKey);
  }
});

it("creates entries inline in the Files tree through the toolbar and file or folder context menus", async () => {
  const project = { id: "create", key: "create", name: "Create project", git: "folder", baseline: null } as const;
  const createEntry = vi.fn<NonNullable<CodeReviewPlatform["createEntry"]>>()
    .mockRejectedValueOnce("codeReviewEntryExists").mockResolvedValueOnce("new.txt")
    .mockResolvedValueOnce("src/folder").mockResolvedValueOnce("src/nested.txt")
    .mockResolvedValueOnce("root-folder");
  const file = vi.fn<CodeReviewPlatform["file"]>().mockResolvedValue({
    before: null, after: { state: "text", text: "" }, evidence: null, indexOnly: false,
  });
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes: vi.fn(), createEntry, file,
    directory: (_, path) => Promise.resolve({ entries: path
      ? [
          { name: "sub", path: "src/sub", directory: true },
          { name: "main.py", path: "src/main.py", directory: false },
        ]
      : [
          { name: "src", path: "src", directory: true },
          { name: "README.md", path: "README.md", directory: false },
        ], limited: false }),
  });

  const submitInline = async (label: string, name: string) => {
    const input = await screen.findByRole("textbox", { name: label });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: name } });
    fireEvent.keyDown(input, { key: "Enter" });
    return input;
  };
  await screen.findByRole("button", { name: "src" });
  fireEvent.click(screen.getByRole("button", { name: "New File…" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  // Inline new file sits after folders (src) and before files (README.md), matching VS Code.
  const rootItemsForFile = Array.from(screen.getByRole("tree", { name: "Files" }).children);
  expect(rootItemsForFile[0]).toHaveTextContent("src");
  expect(within(rootItemsForFile[1] as HTMLElement).getByRole("textbox", { name: "New File…" })).toBeVisible();
  expect(rootItemsForFile[2]).toHaveTextContent("README.md");

  await submitInline("New File…", "taken.txt");
  expect(await screen.findByText("A file or folder with this name already exists.")).toBeVisible();
  await submitInline("New File…", "new.txt");
  await waitFor(() => expect(file).toHaveBeenCalledWith(project.id, "new.txt", false));
  expect(createEntry).toHaveBeenNthCalledWith(2, project.id, "", "new.txt", "file");

  fireEvent.contextMenu(screen.getByRole("button", { name: "src" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "New Folder…" }));
  const folderInput = await screen.findByRole("textbox", { name: "New Folder…" });
  // Inline new folder sits at the top of the folder's children (before sub and main.py), matching VS Code.
  const srcGroupItems = Array.from(folderInput.closest("ul")!.children);
  expect(within(srcGroupItems[0] as HTMLElement).getByRole("textbox", { name: "New Folder…" })).toBeVisible();
  expect(srcGroupItems[1]).toHaveTextContent("sub");
  expect(srcGroupItems[2]).toHaveTextContent("main.py");
  await submitInline("New Folder…", "folder");
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "New Folder…" })).toBeNull());
  expect(createEntry).toHaveBeenNthCalledWith(3, project.id, "src", "folder", "folder");

  fireEvent.contextMenu(await screen.findByRole("button", { name: "main.py" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "New File…" }));
  await submitInline("New File…", "nested.txt");
  await waitFor(() => expect(file).toHaveBeenCalledWith(project.id, "src/nested.txt", false));
  expect(createEntry).toHaveBeenNthCalledWith(4, project.id, "src", "nested.txt", "file");

  fireEvent.click(screen.getByRole("button", { name: "New Folder…" }));
  const rootFolderInput = await screen.findByRole("textbox", { name: "New Folder…" });
  const rootItemsForFolder = Array.from(screen.getByRole("tree", { name: "Files" }).children);
  expect(within(rootItemsForFolder[0] as HTMLElement).getByRole("textbox", { name: "New Folder…" })).toBeVisible();
  expect(rootItemsForFolder[1]).toHaveTextContent("src");
  fireEvent.blur(rootFolderInput);
  expect(screen.queryByRole("textbox", { name: "New Folder…" })).toBeNull();
  expect(createEntry).toHaveBeenCalledTimes(4);

  fireEvent.click(screen.getByRole("button", { name: "New Folder…" }));
  await submitInline("New Folder…", "root-folder");
  await waitFor(() => expect(createEntry).toHaveBeenNthCalledWith(5, project.id, "", "root-folder", "folder"));
});

it("shows Git pull results in the workspace notification and lets users dismiss errors", async () => {
  const project = { id: "git-pull", key: "git-pull", name: "Pull fixture", git: "ready", baseline: "base" } as const;
  const git = { branch: "master", baseline: "base", baselineChanged: false, indexRevision: "index", canSyncRemote: true };
  const gitPull = vi.fn<NonNullable<CodeReviewPlatform["gitPull"]>>()
    .mockResolvedValueOnce({ remote: "origin", branch: "master", headSha: "abc", output: "" })
    .mockRejectedValueOnce(new Error("git_pull_failed::Remote unavailable"));
  const { container } = renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), gitPull,
    changes: () => Promise.resolve({ files: [], limited: false, git }),
    directory: () => Promise.resolve({ entries: [], limited: false }), file: vi.fn(),
  });

  const pull = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Git sync actions" }));
    fireEvent.click(within(screen.getByRole("menu", { name: /Git sync actions/ })).getByRole("menuitem", { name: "Pull" }));
  };
  await pull();
  const feedback = () => container.querySelector(".workspace-notification[data-tone]");
  await waitFor(() => expect(feedback()).toHaveTextContent("Pulled latest changes on master"));
  expect(feedback()?.parentElement).toHaveClass("code-review");
  expect(container.querySelector(".code-review-notice")).toBeNull();
  expect(gitPull).toHaveBeenCalledWith(project.id, "ff_only");

  await pull();
  const dismiss = await screen.findByRole("button", { name: "Dismiss notification" });
  expect(feedback()).toHaveTextContent("Remote unavailable");
  expect(screen.getByText("Remote unavailable")).toHaveAttribute("aria-live", "assertive");
  fireEvent.click(dismiss);
  expect(feedback()).toBeNull();
});

it("confirms each file action for mixed unstaged changes and keeps staged files separate", async () => {
  const project = { id: "restore-files", key: "restore-files", name: "Restore fixture", git: "ready", baseline: "base" } as const;
  const change = (path: string, comparison: CodeChangeComparison, kind: CodeReviewChange["kind"] = "modified"): CodeReviewChange => ({
    path, previousPath: null, kind, evidence: `${comparison}-${path}`, comparison,
    staged: comparison === "staged", indexOnly: comparison === "staged",
  });
  const first = change("first.txt", "unstaged");
  const middle = change("middle.txt", "unstaged");
  const last = change("last.txt", "unstaged");
  const staged = change(first.path, "staged");
  const untracked = change("new.txt", "unstaged", "added");
  const stagedNew = change("staged-new.txt", "staged", "added");
  const original = {
    files: [staged, stagedNew, middle, last, untracked], staged: [staged, stagedNew], unstaged: [first, middle, last, untracked], limited: false,
    git: { branch: "main", baseline: "base", baselineChanged: false, indexRevision: "index-a", worktrees: [] },
  };
  const changes = vi.fn<CodeReviewPlatform["changes"]>().mockResolvedValue(original);
  const restoreFiles = vi.fn<NonNullable<CodeReviewPlatform["restoreFiles"]>>().mockImplementation(() => {
    changes.mockResolvedValue({ ...original, files: [staged, stagedNew, middle], unstaged: [middle] });
    return Promise.resolve({ restored: 3 });
  });
  const { container } = renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes, restoreFiles,
    file: () => Promise.resolve({ before: { state: "text", text: "original" }, after: { state: "text", text: "changed" }, evidence: null, indexOnly: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
  });

  const unstagedList = within((await screen.findByText("Unstaged", { selector: "summary" })).parentElement!);
  const stagedList = within(screen.getByText("Staged", { selector: "summary" }).parentElement!);
  fireEvent.contextMenu(stagedList.getByRole("button", { name: /^first.txt/ }));
  expect(screen.queryByRole("menuitem", { name: "Restore file" })).not.toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(stagedList.queryByRole("button", { name: "Delete staged-new.txt" })).not.toBeInTheDocument();
  fireEvent.click(unstagedList.getByRole("button", { name: "Delete new.txt" }));
  const deleteNew = within(screen.getByRole("dialog", { name: "Discard unstaged changes?" }));
  expect(deleteNew.getByText(/permanently deleted from disk/)).toBeVisible();
  expect(deleteNew.getByText("new.txt")).toBeVisible();
  fireEvent.click(deleteNew.getByRole("button", { name: "Cancel" }));
  expect(restoreFiles).not.toHaveBeenCalled();

  const firstRow = unstagedList.getByRole("button", { name: /^first.txt/ });
  const middleRow = unstagedList.getByRole("button", { name: /^middle.txt/ });
  const lastRow = unstagedList.getByRole("button", { name: /^last.txt/ });
  fireEvent.click(firstRow);
  fireEvent.click(lastRow, { shiftKey: true });
  expect(middleRow).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(middleRow, { metaKey: true });
  expect(middleRow).toHaveAttribute("aria-pressed", "false");

  const filter = screen.getByRole("searchbox", { name: "Filter changed files" });
  fireEvent.change(filter, { target: { value: "last.txt" } });
  fireEvent.change(filter, { target: { value: "" } });
  const firstVisibleRow = unstagedList.getByRole("button", { name: /^first.txt/ });
  const lastVisibleRow = unstagedList.getByRole("button", { name: /^last.txt/ });
  expect(firstVisibleRow).toHaveAttribute("aria-pressed", "false");
  expect(lastVisibleRow).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(firstVisibleRow);
  fireEvent.click(lastVisibleRow, { metaKey: true });
  fireEvent.click(unstagedList.getByRole("button", { name: /^new.txt/ }), { metaKey: true });

  fireEvent.click(unstagedList.getByRole("button", { name: "Restore last.txt" }));
  const single = within(screen.getByRole("dialog", { name: "Discard unstaged changes?" }));
  expect(single.getByText("last.txt")).toBeVisible();
  expect(single.queryByText("first.txt")).not.toBeInTheDocument();
  fireEvent.click(single.getByRole("button", { name: "Cancel" }));
  expect(restoreFiles).not.toHaveBeenCalled();

  fireEvent.contextMenu(unstagedList.getByRole("button", { name: "Restore last.txt" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Discard changes in 3 selected files" }));
  const batch = within(screen.getByRole("dialog", { name: "Discard unstaged changes?" }));
  expect(batch.getByText("first.txt")).toBeVisible();
  expect(batch.getByText("last.txt")).toBeVisible();
  expect(batch.getByText("new.txt").parentElement).toHaveTextContent("Delete");
  expect(batch.getByText("first.txt").parentElement).toHaveTextContent("Restore");
  expect(restoreFiles).not.toHaveBeenCalled();
  fireEvent.click(batch.getByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(restoreFiles).toHaveBeenCalledExactlyOnceWith(project.id, {
    indexRevision: "index-a",
    files: [first, last, untracked].map(({ path, evidence }) => ({ path, evidence })),
  }));
  await waitFor(() => expect(unstagedList.queryByRole("button", { name: /^first.txt/ })).not.toBeInTheDocument());
  const currentStagedList = within(screen.getByText("Staged", { selector: "summary" }).parentElement!);
  expect(currentStagedList.getByRole("button", { name: /^first.txt/ })).toBeVisible();
  expect(unstagedList.queryByRole("button", { name: /^new.txt/ })).not.toBeInTheDocument();
  expect(container.querySelector(".workspace-notification")).toHaveTextContent("Unstaged changes discarded.");
});

it("stages and unstages the entire group even with a filename filter", async () => {
  const project = { id: "bulk-git", key: "bulk-git", name: "Bulk Git", git: "ready", baseline: "base" } as const;
  const file: CodeReviewChange = { path: "one.txt", kind: "modified", previousPath: null,
    comparison: "unstaged", evidence: "one", indexOnly: false, staged: false };
  const unstaged = [file, { ...file, path: "two.txt", evidence: "two" }];
  const staged = unstaged.map((entry) => ({ ...entry, indexOnly: true, staged: true, comparison: "staged" as const }));
  const git = { branch: "main", baseline: "base", baselineChanged: false, indexRevision: "before", worktrees: [] };
  const original = { files: unstaged, staged: [], unstaged, git, limited: false };
  const changes = vi.fn<CodeReviewPlatform["changes"]>().mockResolvedValue(original);
  const changeAllIndex = vi.fn<NonNullable<CodeReviewPlatform["changeAllIndex"]>>()
    .mockImplementationOnce(() => {
      changes.mockResolvedValue({ ...original, files: staged, staged, unstaged: [], git: { ...git, indexRevision: "after" } });
      return Promise.resolve();
    })
    .mockImplementationOnce(() => {
      changes.mockResolvedValue(original);
      return Promise.resolve();
    });
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes, changeAllIndex,
    file: vi.fn(), directory: () => Promise.resolve({ entries: [], limited: false }),
  });
  await screen.findByRole("button", { name: "Stage All Changes" });
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter changed files" }), { target: { value: "one.txt" } });
  fireEvent.click(screen.getByRole("button", { name: "Stage All Changes" }));
  expect(await screen.findByRole("button", { name: "Unstage All Changes" })).toBeEnabled();
  expect(changeAllIndex).toHaveBeenNthCalledWith(1, project.id, "unstaged", "before");
  fireEvent.click(screen.getByRole("button", { name: "Unstage All Changes" }));
  await screen.findByRole("button", { name: "Stage All Changes" });
  expect(changeAllIndex).toHaveBeenNthCalledWith(2, project.id, "staged", "after");
});

it("shows compact Git marks and applies row actions to the corresponding comparison", async () => {
  const project = { id: "compact-git", key: "compact-git", name: "Compact Git", git: "ready", baseline: "base" } as const;
  const untracked: CodeReviewChange = { path: "src/new.sql", kind: "added", previousPath: null,
    comparison: "unstaged", evidence: "new-worktree", indexOnly: false, staged: false };
  const staged: CodeReviewChange = { ...untracked, path: "src/staged.sql",
    comparison: "staged", evidence: "new-index", indexOnly: true, staged: true };
  const other = { ...untracked, path: "src/other.sql", evidence: "other-worktree" };
  const newlyStaged: CodeReviewChange = { ...untracked, comparison: "staged", evidence: "staged-index", indexOnly: true, staged: true };
  const git = { branch: "main", baseline: "base", baselineChanged: false, indexRevision: "index-a", worktrees: [] };
  const original = { files: [staged, untracked, other], staged: [staged], unstaged: [untracked, other], git, limited: false };
  const changes = vi.fn<CodeReviewPlatform["changes"]>().mockResolvedValue(original);
  const changeIndex = vi.fn<NonNullable<CodeReviewPlatform["changeIndex"]>>()
    .mockImplementationOnce(() => {
      changes.mockResolvedValue({ ...original, files: [staged, newlyStaged, other], staged: [staged, newlyStaged],
        unstaged: [other], git: { ...git, indexRevision: "index-b" } });
      return Promise.resolve();
    })
    .mockImplementationOnce(() => {
      changes.mockResolvedValue({ ...original, git: { ...git, indexRevision: "index-c" } });
      return Promise.resolve();
    });
  saveReviewNote(project.key, staged.path, { evidence: staged.evidence!, comparison: "staged", status: "reviewed",
    note: "Reviewed staged version", at: "2026-11-28" });
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes, changeIndex, restoreFiles: vi.fn(),
    file: () => Promise.resolve({ before: { state: "missing" }, after: { state: "text", text: "select 1;" }, evidence: null, indexOnly: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
  });

  const unstagedSummary = await screen.findByText("Unstaged", { selector: "summary" });
  const unstagedGroup = unstagedSummary.closest("details")!;
  const unstagedList = within(unstagedGroup);
  const stagedGroup = screen.getByText("Staged", { selector: "summary" }).closest("details")!;
  const stagedList = within(stagedGroup);
  const unstagedRow = unstagedList.getByRole("button", { name: /new\.sql.*Untracked.*Pending review/ });
  const stagedRow = stagedList.getByRole("button", { name: /staged\.sql.*Added.*Reviewed/ });
  expect(within(unstagedRow).getByText("U")).toHaveAttribute("title", "Untracked");
  expect(within(stagedRow).getByText("A")).toHaveAttribute("title", "Added");
  expect(within(unstagedRow).getByText("src")).toBeVisible();
  expect(within(unstagedRow).queryByText("Pending review")).not.toBeInTheDocument();
  expect(unstagedList.getByText("2 pending review")).toBeVisible();
  expect(within(stagedRow).getByTitle("Reviewed")).toBeVisible();

  const otherRow = unstagedList.getByRole("button", { name: /^other\.sql/ });
  stagedGroup.open = false;
  otherRow.focus();
  fireEvent.keyDown(otherRow, { key: "Home" });
  expect(unstagedRow).toHaveFocus();
  stagedGroup.open = true;

  fireEvent.click(unstagedRow);
  fireEvent.click(otherRow, { metaKey: true });
  const stage = unstagedList.getByRole("button", { name: "Stage src/new.sql" });
  stage.focus();
  const stageTooltip = await screen.findByRole("tooltip", { name: "Stage file" });
  expect(stageTooltip.parentElement).toBe(document.body);
  fireEvent.click(stage);
  await waitFor(() => expect(changeIndex).toHaveBeenNthCalledWith(1, project.id, {
    path: untracked.path, comparison: "unstaged", evidence: untracked.evidence, indexRevision: "index-a",
  }));
  const movedRow = await stagedList.findByRole("button", { name: /^new\.sql.*Added/ });
  await waitFor(() => expect(movedRow).toHaveFocus());
  expect(otherRow).toHaveAttribute("aria-pressed", "true");

  const unstage = stagedList.getByRole("button", { name: "Unstage src/new.sql" });
  await waitFor(() => expect(unstage).toBeEnabled());
  unstagedGroup.open = false;
  unstage.focus();
  fireEvent.click(unstage);
  await waitFor(() => expect(changeIndex).toHaveBeenNthCalledWith(2, project.id, {
    path: newlyStaged.path, comparison: "staged", evidence: newlyStaged.evidence, indexRevision: "index-b",
  }));
  await waitFor(() => expect(unstagedSummary).toHaveFocus());
  unstagedGroup.open = true;
  expect(unstagedList.getByRole("button", { name: /^new\.sql.*Untracked/ })).toHaveAttribute("aria-pressed", "false");
  expect(otherRow).toHaveAttribute("aria-pressed", "true");
});

it("shows one file with both Git comparisons, tracks each review, and guards staging by revision", async () => {
  const project = { id: "git-review", key: "git-review", name: "Git review project", git: "ready", baseline: "abc123" } as const;
  const git = { branch: "ai/orders", baseline: "abc123", baselineChanged: false, indexRevision: "index-a" };
  const file = (path: string, comparison: CodeChangeComparison, evidence: string): CodeReviewChange => ({
    path, previousPath: null, kind: "modified", evidence, comparison, staged: comparison === "staged", indexOnly: comparison === "staged",
  });
  const staged = file("orders.sql", "staged", "reviewed-index");
  const unstaged = file("orders.sql", "unstaged", "working-file");
  const other = file("readme.md", "unstaged", "other");
  saveReviewNote(project.key, staged.path, { evidence: staged.evidence!, comparison: "staged", status: "reviewed", note: "checked the index", at: "2026-11-28" });
  const original = { files: [staged, other], git, staged: [staged], unstaged: [unstaged, other], limited: false };
  const changes = vi.fn().mockResolvedValue(original);
  const changeIndex = vi.fn().mockRejectedValue("codeReviewStale");
  const updateBaseline = vi.fn().mockResolvedValue({ ...original, git: { ...git, baseline: "def456" } });
  const readFile = vi.fn<CodeReviewPlatform["file"]>().mockImplementation((_, path, compare, scope) => {
    const entry = path === "readme.md" ? other : scope === "staged" ? staged : unstaged;
    return Promise.resolve({ before: compare ? { state: "text", text: "base\n" } : null, after: { state: "text", text: entry.evidence! },
      evidence: compare ? entry.evidence : null, indexOnly: scope === "staged" });
  });
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes, changeIndex, updateBaseline, file: readFile,
    directory: () => Promise.resolve({ entries: [], limited: false }),
  });
  expect(await screen.findByText("ai/orders")).toBeVisible();
  const scope = within(screen.getByRole("group", { name: "Git change scope" }));
  expect(screen.getAllByLabelText("Staged and unstaged")).toHaveLength(1);
  const editorScope = within(await screen.findByRole("group", { name: "File comparison" }));
  fireEvent.click(editorScope.getByRole("button", { name: "Staged" }));
  await waitFor(() => expect(readFile).toHaveBeenLastCalledWith(project.id, "orders.sql", true, "staged"));
  fireEvent.click(scope.getByRole("button", { name: "Staged" }));
  expect(screen.getByText("1 of 1 files reviewed")).toBeVisible();
  fireEvent.click(scope.getByRole("button", { name: "Unstaged" }));
  fireEvent.click(await screen.findByRole("button", { name: "Stage file" }));
  await waitFor(() => expect(changeIndex).toHaveBeenCalledWith(project.id, {
    path: unstaged.path, comparison: "unstaged", evidence: unstaged.evidence, indexRevision: git.indexRevision,
  }));
  expect(await screen.findByText(/Git or the file changed/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Next to review" }));
  await waitFor(() => expect(readFile).toHaveBeenCalledWith(project.id, other.path, true, "unstaged"));

  changes.mockResolvedValue({ ...original, git: { ...git, baselineChanged: true } });
  fireEvent.click(screen.getByRole("button", { name: "Refresh changes" }));
  expect(await screen.findByText(/still reviewing the previous base/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Use current HEAD" }));
  await waitFor(() => expect(updateBaseline).toHaveBeenCalledExactlyOnceWith(project.id));
  await waitFor(() => expect(screen.queryByText(/still reviewing the previous base/)).toBeNull());
});

it("switches the viewed worktree, preserves local review and staging, and shows committed diffs separately", { timeout: 15_000 }, async () => {
  const task = { id: "task-view", key: "task-review", name: "order-import", git: "ready", baseline: "task-head" } as const;
  const main = { id: "main-view", key: "main-review", name: "demo", git: "ready", baseline: "main-head" } as const;
  const worktrees = [
    { name: main.name, path: "/demo", branch: "main", head: main.baseline, primary: true },
    { name: task.name, path: "/order-import", branch: "codex/order-import", head: task.baseline, primary: false },
  ];
  const staged: CodeReviewChange = { path: "staged.sql", previousPath: null, kind: "modified", staged: true, indexOnly: true,
    comparison: "staged", evidence: "staged-reviewed" };
  const unstaged: CodeReviewChange = { ...staged, path: "working.sql", staged: false, indexOnly: false,
    comparison: "unstaged", evidence: "working-edit" };
  const committed: CodeReviewChange = { ...unstaged, path: "committed.sql", comparison: undefined, evidence: "committed-version" };
  saveReviewNote(task.key, staged.path, { evidence: staged.evidence!, comparison: "staged", note: "Checked", status: "reviewed", at: "2026-11-28" });
  const changes: CodeReviewPlatform["changes"] = (id) => {
    const project = id === task.id ? task : main;
    return Promise.resolve({
      git: { branch: id === task.id ? "codex/order-import" : "main", baseline: project.baseline, head: project.baseline,
        indexRevision: project.id, baselineChanged: false, worktrees: worktrees.map((worktree) => ({ ...worktree, current: worktree.name === project.name })) },
      limited: false, files: id === task.id ? [staged, unstaged] : [], staged: id === task.id ? [staged] : [], unstaged: id === task.id ? [unstaged] : [],
      branchChanges: { target: "origin/main", base: main.baseline, head: project.baseline, files: id === task.id ? [committed] : [], limited: false },
    });
  };
  const diff = (entry: CodeReviewChange) => ({ before: { state: "text", text: "base" } as const,
    after: { state: "text", text: entry.path } as const, evidence: entry.evidence, indexOnly: entry.indexOnly });
  const file = vi.fn<CodeReviewPlatform["file"]>().mockImplementation((_, path) => Promise.resolve(diff(path === staged.path ? staged : unstaged)));
  const branchFile = vi.fn().mockResolvedValue(diff(committed));
  const switchWorktree = vi.fn().mockImplementation((_, path) => Promise.resolve(path === "/demo" ? main : task));
  const changeIndex = vi.fn().mockResolvedValue(undefined);
  renderWorkspace({ current: () => Promise.resolve(task), choose: vi.fn(), changes, file, branchFile, switchWorktree, changeIndex,
    directory: () => Promise.resolve({ entries: [], limited: false }) });

  expect(await screen.findByText("1 of 2 files reviewed")).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Changes" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^working\.sql/ }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Stage file" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Stage file" }));
  await waitFor(() => expect(changeIndex).toHaveBeenCalledWith(task.id, { path: unstaged.path,
    comparison: "unstaged", evidence: unstaged.evidence, indexRevision: task.id }));

  fireEvent.change(screen.getByRole("combobox", { name: "Review status" }), { target: { value: "reviewed" } });
  expect(screen.queryByRole("button", { name: /working\.sql.*Pending review/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Against origin\/main/ }));
  await waitFor(() => expect(branchFile).toHaveBeenCalledWith(task.id, committed.path));
  expect(screen.getByRole("button", { name: /committed\.sql.*Pending review/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Stage file" })).toBeNull();
  const pick = (label: RegExp, path: RegExp) => {
    fireEvent.click(screen.getByLabelText(label));
    fireEvent.click(within(screen.getByRole("group", { name: "Worktrees" })).getByRole("button", { name: path }));
  };
  pick(/Switch worktree · order-import/, /Main worktree.*\/demo/);
  expect(await screen.findAllByText("No committed changes against the main branch.")).not.toHaveLength(0);
  expect(screen.getByRole("button", { name: /Against origin\/main/ })).toHaveAttribute("aria-pressed", "true");
  pick(/Switch worktree · demo/, /order-import.*\/order-import/);
  await screen.findByLabelText(/Switch worktree · order-import/);
  fireEvent.click(screen.getByRole("button", { name: /Local Changes/ }));
  expect(await screen.findByText("1 of 2 files reviewed")).toBeVisible();

  // Virtual Worktrees section below Local Changes / Against origin/main displays all worktrees and switches directly.
  expect(screen.getByRole("combobox", { name: "Review status" })).toHaveValue("reviewed");
  const worktreesRegion = screen.getByRole("region", { name: "Worktrees" });
  const currentItem = within(worktreesRegion).getByRole("button", { name: /order-import.*codex\/order-import/ });
  expect(currentItem).toHaveAttribute("aria-current", "true");
  const mainItem = within(worktreesRegion).getByRole("button", { name: /demo.*Main worktree.*main/ });
  expect(mainItem).not.toHaveAttribute("aria-current");
  fireEvent.click(mainItem);
  await screen.findByLabelText(/Switch worktree · demo/);
  expect(within(screen.getByRole("region", { name: "Worktrees" })).getByRole("button", { name: /demo.*Main worktree.*main/ }))
    .toHaveAttribute("aria-current", "true");

  expect(switchWorktree.mock.calls).toEqual([[task.id, "/demo"], [main.id, "/order-import"], [task.id, "/demo"]]);
  expect(changeIndex).toHaveBeenCalledTimes(1);
});

it.each([
  ["branch", true, "review.sql"],
  ["auto", false, "review.sql"],
  ["auto", true, "local.sql"],
] as const)("opens a managed worktree with view %s and dirty=%s at %s", async (view, dirty, expected) => {
  const main = { id: "main-view", key: "main", repoKey: "repo", name: "Main", git: "ready", baseline: "base" } as const;
  const review = { ...main, id: "review-view", name: "pr-293-review" };
  const reviewedPath = "/demo/.nodalstudio-worktrees/pr-293-review";
  const switchWorktree = vi.fn().mockResolvedValue(review);
  const consume = vi.fn();
  const branchFile = vi.fn().mockResolvedValue({
    before: { state: "text", text: "before" }, after: { state: "text", text: "after" }, indexOnly: false,
  });
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(main), choose: vi.fn(), file: vi.fn(), switchWorktree, branchFile,
    directory: () => Promise.resolve({ entries: [], limited: false }),
    changes: (id) => {
      const isReview = id === review.id;
      return Promise.resolve({
        files: [], limited: false,
        unstaged: isReview && dirty ? [{ path: "local.sql", previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "local" }] : [],
        git: { branch: isReview ? null : "main", baseline: "base", baselineChanged: false, indexRevision: id,
          worktrees: [
            { path: "/demo", name: "Main", current: !isReview, primary: true, branch: "main", head: "base" },
            { path: reviewedPath, name: review.name, current: isReview, primary: false, branch: null, head: "review" },
          ] },
        branchChanges: { target: "origin/main", base: "base", head: isReview ? "review" : "base", limited: false,
          files: isReview ? [{ path: "review.sql", previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "review-sha" }] : [] },
      });
    },
  };
  render(<QueryClientProvider client={new QueryClient()}>
    <CodeReviewWorkspace api={api} outlineId="code-outline" outlineOpen={false} sidebarId="project-sidebar" sidebarOpen setSidebarOpen={vi.fn()}
      externalModalRequest={{ kind: "worktreeChanges", worktree: { repoKey: main.repoKey, path: reviewedPath, view }, nonce: 1 }}
      onConsumeExternalModalRequest={consume} />
  </QueryClientProvider>);
  expect(await screen.findByRole("button", { name: new RegExp(expected + ".*Pending review") }, { timeout: 3_500 })).toBeVisible();
  expect(screen.getByRole("button", { name: /Against origin\/main/ })).toHaveAttribute("aria-pressed", String(expected === "review.sql"));
  expect(switchWorktree).toHaveBeenCalledExactlyOnceWith(main.id, reviewedPath);
  expect(consume).toHaveBeenCalledTimes(1);
});

it("uses the active review session for impact and census across switches within one saved project", async () => {
  const main = { id: "main-session", savedProjectId: "saved-main", key: "main-review", name: "demo", git: "ready", baseline: "abc" } as const;
  const task = { ...main, id: "task-session", key: "task-review", name: "task" };
  const back = { ...main, id: "next-main-session" };
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(main), choose: vi.fn(), file: vi.fn(),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    switchWorktree: (_, path) => Promise.resolve(path === "/demo" ? back : task),
    changes: (id) => Promise.resolve({
      files: [], limited: false, staged: [], unstaged: [],
      git: {
        branch: id === task.id ? "task" : "main", baseline: "abc", head: "abc", indexRevision: id,
        baselineChanged: false, worktrees: [
          { name: "demo", path: "/demo", branch: "main", head: "abc", primary: true, current: id !== task.id },
          { name: "task", path: "/task", branch: "task", head: "abc", primary: false, current: id === task.id },
        ],
      },
    }),
  };
  const blastRadius = vi.fn().mockImplementation(({ projectId }) => Promise.resolve({
    nodes: [], edges: [], impactedTables: projectId === task.id ? ["public.orders"] : [],
  }));
  const census = vi.fn().mockResolvedValue({ scannableFiles: 1, scipCoveragePercent: 0, linkedTableCount: 0 });
  const codeGraph = { blastRadius, census, callers: vi.fn(), importScip: vi.fn(), pickScipFile: vi.fn() };
  render(<QueryClientProvider client={new QueryClient()}>
    <CodeReviewWorkspace api={api} sidebarId="project-sidebar" sidebarOpen setSidebarOpen={vi.fn()}
      outlineId="code-outline" outlineOpen={false} codeGraph={codeGraph} codeGraphSourceId="db" codeGraphSnapshotId="snap" />
  </QueryClientProvider>);

  const checkImpact = async (projectId: string) => {
    fireEvent.click(await screen.findByRole("button", { name: /Cross-layer impact/i }));
    const input = { projectId, sourceId: "db", snapshotId: "snap" };
    await waitFor(() => expect(blastRadius).toHaveBeenLastCalledWith({ ...input, targetKind: "git_diff", maxDepth: 2 }));
    expect(census).toHaveBeenLastCalledWith(input);
    expect(await screen.findByText(projectId === task.id ? "1 tables · 0 callers" : "0 tables · 0 callers")).toBeVisible();
  };
  await checkImpact(main.id);
  fireEvent.click(within(screen.getByRole("region", { name: "Worktrees" })).getByRole("button", { name: /task.*task/ }));
  await screen.findByLabelText(/Switch worktree · task/);
  await checkImpact(task.id);
  expect(screen.getByText("public.orders")).toBeVisible();
  fireEvent.click(within(screen.getByRole("region", { name: "Worktrees" })).getByRole("button", { name: /demo.*Main worktree/ }));
  await screen.findByLabelText(/Switch worktree · demo/);
  await checkImpact(back.id);
  expect(screen.queryByText("public.orders")).not.toBeInTheDocument();
});

it("refreshes impact on a branch or HEAD change in one session and ignores late results", async () => {
  const project = { id: "session", key: "same-checkout", name: "demo", git: "ready", baseline: "abc" } as const;
  let branch = "main";
  let head = "abc";
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project), choose: vi.fn(), file: vi.fn(),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    changes: () => Promise.resolve({
      files: [], limited: false, staged: [], unstaged: [],
      git: { branch, head, baseline: "abc", indexRevision: "stable", baselineChanged: false, worktrees: [] },
    }),
  };
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const impact = (table: string) => ({ nodes: [], edges: [], impactedTables: [table] });
  const counts = (files: number) => ({ scannableFiles: files, scipCoveragePercent: 0, linkedTableCount: 1 });
  const blastRadius = vi.fn().mockResolvedValueOnce(impact("public.main"))
    .mockReturnValueOnce(pending.then(() => impact("public.stale"))).mockResolvedValue(impact("public.latest"));
  const census = vi.fn().mockResolvedValueOnce(counts(10))
    .mockReturnValueOnce(pending.then(() => counts(20))).mockResolvedValue(counts(30));
  const codeGraph = { blastRadius, census, callers: vi.fn(), importScip: vi.fn(), pickScipFile: vi.fn() };
  const client = new QueryClient();
  const refetchChanges = () => act(async () => {
    await client.invalidateQueries({ queryKey: codeReviewKeys.changes(project.id) });
  });
  render(<QueryClientProvider client={client}>
    <CodeReviewWorkspace api={api} sidebarId="project-sidebar" sidebarOpen setSidebarOpen={vi.fn()}
      outlineId="code-outline" outlineOpen={false} codeGraph={codeGraph} codeGraphSourceId="db" codeGraphSnapshotId="snap" />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: /Cross-layer impact/i }));
  expect(await screen.findByText("public.main")).toBeVisible();
  branch = "task";
  await refetchChanges();
  await waitFor(() => expect(blastRadius).toHaveBeenCalledTimes(2));
  expect(census).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("public.main")).toBeNull();
  expect(screen.queryByText(/10 files · 0% SCIP/)).toBeNull();
  head = "def";
  await refetchChanges();
  expect(await screen.findByText("public.latest")).toBeVisible();
  await act(async () => { release(); await pending; });
  expect(screen.getByText("public.latest")).toBeVisible();
  expect(screen.getByText(/30 files · 0% SCIP/)).toBeVisible();
  expect(screen.queryByText("public.stale")).toBeNull();
});

it("hides the virtual Worktrees section when only the primary worktree exists", async () => {
  const main = { id: "single-wt", key: "single-wt", name: "solo", git: "ready", baseline: "head" } as const;
  renderWorkspace({
    current: () => Promise.resolve(main), choose: vi.fn(), file: vi.fn(),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    switchWorktree: vi.fn(),
    changes: () => Promise.resolve({
      git: {
        branch: "main", baseline: main.baseline, head: main.baseline, indexRevision: "rev", baselineChanged: false,
        worktrees: [{ name: "solo", path: "/solo", branch: "main", head: main.baseline, primary: true, current: true }],
      },
      limited: false, files: [], staged: [], unstaged: [],
    }),
  });
  await screen.findByLabelText(/Switch worktree · solo/);
  expect(screen.queryByRole("region", { name: "Worktrees" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Review status" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Next to review" })).toBeNull();
});

it("checks the full local diff of a partially staged file in the worktree view", async () => {
  const project = { id: "full-check", key: "full-check", name: "Partial staging", git: "ready", baseline: "old-head" } as const;
  const path = "README.md";
  const combined: CodeReviewChange = { path, previousPath: null, kind: "modified", staged: true, indexOnly: false, evidence: "full-diff" };
  const staged: CodeReviewChange = { ...combined, comparison: "staged", indexOnly: true, evidence: "index-diff" };
  const unstaged: CodeReviewChange = { ...combined, comparison: "unstaged", staged: false, evidence: "working-diff" };
  const file = vi.fn<CodeReviewPlatform["file"]>().mockImplementation((_, requested, _compare, scope) => Promise.resolve(requested !== path
    ? { before: null, after: { state: "missing" }, evidence: null, indexOnly: false }
    : { before: { state: "text", text: "# Base\n" }, after: { state: "text", text: "# Base\n\nChanges.\n" },
      evidence: scope === "unstaged" ? unstaged.evidence : combined.evidence, indexOnly: false }));
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), file, directory: () => Promise.resolve({ entries: [], limited: false }),
    changes: () => Promise.resolve({
      files: [combined], staged: [staged], unstaged: [unstaged], limited: false,
      git: { branch: "main", head: "current-head", baseline: project.baseline, indexRevision: "index", baselineChanged: true, worktrees: [] },
    }),
  });
  await screen.findByRole("button", { name: /Local Changes/ });
  fireEvent.click(screen.getByRole("button", { name: /^Show Checks/ }));
  file.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Check Changed Files" }));
  await waitFor(() => expect(file).toHaveBeenCalledWith(project.id, path, true));
  await screen.findByText(/markdownlint 0.42.2/);
});

it("rejects a changed Diff response and runs batch Checks on the selected Git scope", async () => {
  const project = { id: "scoped-checks", key: "scoped-checks", name: "Scoped checks", git: "ready", baseline: "abc" } as const;
  const git = { branch: "main", baseline: "abc", baselineChanged: false, indexRevision: "index-a" };
  const staged: CodeReviewChange = {
    path: "README.md", kind: "modified", previousPath: null, evidence: "readme-stage", comparison: "staged", indexOnly: true, staged: true,
  };
  const other: CodeReviewChange = {
    ...staged, path: "z-other.md", evidence: "other-worktree", comparison: "unstaged", indexOnly: false, staged: false,
  };
  const versions = { files: [staged, other], staged: [staged], unstaged: [other], limited: false, git };
  const document = { before: { state: "text", text: "# Base\n" }, after: { state: "text", text: "# Staged\n\nChanged.\n" },
    evidence: staged.evidence, indexOnly: true, executableChangedTo: true } as const;
  const readFile = vi.fn<CodeReviewPlatform["file"]>().mockResolvedValueOnce({ ...document, evidence: "readme-newer" })
    .mockImplementation((_, path) => Promise.resolve(path === ".markdownlint.json"
      ? { before: null, after: { state: "missing" }, evidence: null, indexOnly: false } : document));
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes: () => Promise.resolve(versions), file: readFile,
    directory: () => Promise.resolve({ entries: [], limited: false }),
  });
  expect(await screen.findByText("This file changed. Refresh to review the latest version.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Refresh changes" }));
  expect(await screen.findByText("File mode changed to executable (100755).")).toBeVisible();
  const scope = within(screen.getByRole("group", { name: "Git change scope" }));
  fireEvent.click(scope.getByRole("button", { name: "Staged" }));
  fireEvent.click(screen.getByRole("button", { name: /^Show Checks/ }));
  readFile.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Check Changed Files" }));
  await waitFor(() => expect(readFile).toHaveBeenCalledWith(project.id, "README.md", true, "staged"));
  await screen.findByText(/markdownlint 0.42.2/);
  expect(readFile.mock.calls.some(([, path]) => path === "z-other.md")).toBe(false);
});

it("remembers when an identical reviewed version moves to the index", async () => {
  const project = { id: "staging-review", key: "staging-review", name: "Staging review", git: "ready", baseline: "abc" } as const;
  const git = { branch: "main", baseline: "abc", baselineChanged: false, indexRevision: "original-index" };
  const working: CodeReviewChange = { path: "orders.sql", kind: "modified", previousPath: null, evidence: "verified-version",
    comparison: "unstaged", indexOnly: false, staged: false };
  const staged: CodeReviewChange = { ...working, comparison: "staged", indexOnly: true, staged: true };
  saveReviewNote(project.key, working.path, { evidence: working.evidence!, comparison: "unstaged", status: "reviewed", note: "Approved",
    at: "2026-11-28T00:00:00Z" });
  const changes = vi.fn().mockResolvedValue({ files: [working], staged: [], unstaged: [working], limited: false, git });
  const changeIndex = vi.fn().mockImplementation(() => {
    changes.mockResolvedValue({ files: [staged], staged: [staged], unstaged: [], limited: false, git: { ...git, indexRevision: "updated-index" } });
    return Promise.resolve();
  });
  const readFile = vi.fn<CodeReviewPlatform["file"]>().mockImplementation((_, __, ___, comparison) => Promise.resolve({
    before: { state: "text", text: "original" }, after: { state: "text", text: "approved" },
    evidence: working.evidence, indexOnly: comparison === "staged",
  }));
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes, changeIndex, file: readFile,
    directory: () => Promise.resolve({ entries: [], limited: false }),
  });

  fireEvent.click(await screen.findByRole("button", { name: "Stage file" }));
  await waitFor(() => expect(reviewHistory(project.key, working.path)[0]).toMatchObject({
    note: "Approved", comparisons: ["unstaged", "staged"],
  }));
  const externallyChanged = { ...staged, evidence: "another-index-version" };
  changes.mockResolvedValue({ files: [externallyChanged], staged: [externallyChanged], unstaged: [], limited: false, git: { ...git, indexRevision: "external" } });
  readFile.mockResolvedValue({ before: { state: "text", text: "original" }, after: { state: "text", text: "new index" },
    evidence: externallyChanged.evidence, indexOnly: true });
  fireEvent.click(screen.getByRole("button", { name: "Refresh changes" }));
  expect(await screen.findByRole("button", { name: /orders.sql.*Review again/ })).toBeVisible();
});

it("refreshes external staging and commits while keeping the current Source reader mounted", async () => {
  const project = { id: "background-refresh", key: "background-refresh", name: "Review", git: "ready", baseline: "base" } as const;
  const path = "orders.txt";
  const working: CodeReviewChange = { path, kind: "modified", previousPath: null, evidence: "same-content",
    comparison: "unstaged", indexOnly: false, staged: false };
  const staged: CodeReviewChange = { ...working, comparison: "staged", indexOnly: true, staged: true };
  const git = { branch: "main", baseline: "base", head: "base", baselineChanged: false, indexRevision: "working", worktrees: [] };
  const original: CodeReviewChanges = { files: [working], staged: [], unstaged: [working], limited: false, git };
  saveReviewNote(project.key, path, { evidence: working.evidence!, comparison: "unstaged", status: "reviewed",
    note: "Reviewed in Source", at: "2026-11-28T00:00:00Z" });
  const changes = vi.fn<CodeReviewPlatform["changes"]>().mockResolvedValue(original);
  const gitRevision = vi.fn<NonNullable<CodeReviewPlatform["gitRevision"]>>().mockResolvedValue("working");
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes, gitRevision,
    file: (_, __, compare, comparison) => Promise.resolve({ before: compare ? { state: "text", text: "before\n" } : null,
      after: { state: "text", text: "one\ntwo\nthree\n" }, evidence: compare ? working.evidence : null, indexOnly: comparison === "staged" }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
  });
  fireEvent.click(await screen.findByRole("button", { name: "Source" }));
  const editor = await screen.findByRole("textbox", { name: path });
  const view = EditorView.findFromDOM(editor)!;
  act(() => view.dispatch({ selection: { anchor: view.state.doc.line(2).from } }));
  const refresh = screen.getByRole("button", { name: "Refresh changes" });
  await waitFor(() => expect(gitRevision).toHaveBeenCalledWith(project.id), { timeout: 3_500 });
  expect(changes).toHaveBeenCalledTimes(1);

  let finishRefresh!: (snapshot: CodeReviewChanges) => void;
  changes.mockReturnValueOnce(new Promise((resolve) => { finishRefresh = resolve; }));
  gitRevision.mockResolvedValue("staged");
  await waitFor(() => expect(changes).toHaveBeenCalledTimes(2), { timeout: 3_500 });
  expect(screen.getByText("Unstaged", { selector: "summary" })).toBeVisible();
  expect(refresh).toBeEnabled();
  expect(screen.getByRole("textbox", { name: path })).toBe(editor);
  act(() => finishRefresh({ ...original, files: [staged], staged: [staged], unstaged: [], git: { ...git, indexRevision: "staged" } }));
  expect(await screen.findByText("Staged", { selector: "summary" })).toBeVisible();
  expect(screen.getByText("1 of 1 files reviewed")).toBeVisible();
  expect(screen.getByRole("textbox", { name: path })).toBe(editor);

  changes.mockResolvedValue({ ...original, files: [], staged: [], unstaged: [], previousFiles: [staged], previousStaged: [staged],
    git: { ...git, head: "commit", baselineChanged: true, indexRevision: "committed" } });
  gitRevision.mockResolvedValue("committed");
  expect(await screen.findByRole("button", { name: "Continue previous review" }, { timeout: 3_500 })).toBeVisible();
  expect(screen.getByText("No changes to review.")).toBeVisible();
  expect(screen.getByRole("textbox", { name: path })).toBe(editor);
  expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from);
  expect(refresh).toBeEnabled();
}, 12_000);

it("cycles Code file tabs with Command brackets before the editor can change indentation", async () => {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  try {
    const project = { id: "brackets", key: "brackets", name: "Brackets", git: "folder", baseline: null } as const;
    renderWorkspace({
      current: () => Promise.resolve(project),
      choose: () => Promise.resolve(null),
      changes: () => Promise.resolve({ files: [], limited: false }),
      directory: () => Promise.resolve({ entries: [{ name: "main.py", path: "main.py", directory: false }], limited: false }),
      file: () => Promise.resolve({ before: null, after: { state: "text", text: "pass" }, evidence: null, indexOnly: false }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "main.py" }));
    await screen.findByRole("textbox", { name: "main.py" });
    const newDraft = screen.getByRole("button", { name: "New code draft" });
    fireEvent.click(newDraft);
    fireEvent.click(newDraft);
    const draft = screen.getByRole("textbox", { name: "Untitled-2" });
    const editor = EditorView.findFromDOM(draft)!;
    act(() => editor.dispatch({ changes: { from: 0, insert: "  keep this" } }));
    const tabs = within(screen.getByRole("navigation", { name: "Open files" }));
    const right = { key: "]", code: "BracketRight", metaKey: true };
    const left = { key: "[", code: "BracketLeft", metaKey: true };
    expect(fireEvent.keyDown(draft, { ...right, repeat: true })).toBe(false);
    expect(tabs.getByRole("button", { name: "Untitled-2" })).toHaveAttribute("aria-current", "true");
    expect(fireEvent.keyDown(draft, right)).toBe(false);
    const first = tabs.getByRole("button", { name: "main.py" });
    expect(first).toHaveAttribute("aria-current", "true");
    fireEvent.keyDown(first, left);
    const restored = screen.getByRole("textbox", { name: "Untitled-2" });
    expect(EditorView.findFromDOM(restored)!.state.doc.toString()).toBe("  keep this");
    fireEvent.keyDown(restored, left);
    expect(tabs.getByRole("button", { name: "Untitled-1" })).toHaveAttribute("aria-current", "true");
  } finally {
    platform.mockRestore();
  }
});

it("uses Code shortcuts for navigation and keeps untitled text out of project file reads", async () => {
  const project = { id: "shortcuts", key: "shortcuts", name: "Keyboard project", git: "folder", baseline: null } as const;
  const file = vi.fn<CodeReviewPlatform["file"]>().mockResolvedValue({
    before: null, after: { state: "text", text: "line 1\nline 2\n" }, evidence: null, indexOnly: false,
  });
  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [{ name: "main.py", path: "main.py", directory: false }], limited: false }),
    searchContent: () => Promise.resolve({ files: [], limited: false }),
    file,
  });
  const shortcut = (name: CodeShortcut) => {
    const event = new Event(codeShortcutEvent(name), { cancelable: true });
    act(() => { window.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  };
  fireEvent.click(await screen.findByRole("button", { name: "main.py" }));
  const source = await screen.findByRole("textbox", { name: "main.py" });
  expect(source).toHaveAttribute("aria-readonly", "true");
  shortcut("go-to-line");
  const line = screen.getByRole("textbox", { name: /Go to line/ });
  await waitFor(() => expect(line).toHaveFocus());
  fireEvent.keyDown(line, { key: "Escape" });

  shortcut("project-search");
  const search = await screen.findByRole("combobox", { name: "Project Content" });
  await waitFor(() => expect(search).toHaveFocus());
  shortcut("files");
  const files = within(screen.getByRole("complementary", { name: "Project files" }));
  expect(await files.findByRole("button", { name: "main.py" })).toBeVisible();
  shortcut("checks");
  expect(screen.getByRole("searchbox", { name: "Filter findings" })).toHaveFocus();

  shortcut("new-draft");
  const draft = screen.getByRole("textbox", { name: "Untitled-1" });
  expect(draft).toHaveFocus();
  const editor = EditorView.findFromDOM(draft)!;
  act(() => editor.dispatch({ changes: { from: 0, insert: "import pathlib" } }));
  const tabs = within(screen.getByRole("navigation", { name: "Open files" }));
  shortcut("previous-tab");
  expect(tabs.getByRole("button", { name: "main.py" })).toHaveAttribute("aria-current", "true");
  shortcut("next-tab");
  expect(tabs.getByRole("button", { name: "Untitled-1" })).toHaveAttribute("aria-current", "true");
  act(() => { window.dispatchEvent(new CustomEvent("nodalstudio:code-select-tab", { cancelable: true, detail: { index: 0, last: false } })); });
  expect(tabs.getByRole("button", { name: "main.py" })).toHaveAttribute("aria-current", "true");
  act(() => { window.dispatchEvent(new CustomEvent("nodalstudio:code-select-tab", { cancelable: true, detail: { index: 8, last: true } })); });
  expect(tabs.getByRole("button", { name: "Untitled-1" })).toHaveAttribute("aria-current", "true");
  fireEvent.click(tabs.getByRole("button", { name: "main.py" }));
  await screen.findByRole("textbox", { name: "main.py" });
  fireEvent.click(tabs.getByRole("button", { name: "Untitled-1" }));
  expect(screen.getByRole("textbox", { name: "Untitled-1" })).toHaveTextContent("import pathlib");
  expect(file.mock.calls.every(([, path]) => path === "main.py")).toBe(true);

  shortcut("close-tab");
  const confirm = screen.getByRole("dialog", { name: "Discard unsaved drafts?" });
  fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("textbox", { name: "Untitled-1" })).toHaveTextContent("import pathlib");
  fireEvent.click(tabs.getByRole("button", { name: "Close Untitled-1" }));
  fireEvent.click(screen.getByRole("button", { name: "Discard and close" }));
  expect(tabs.queryByRole("button", { name: "Untitled-1" })).toBeNull();
  shortcut("close-tab");
  expect(tabs.queryByRole("button", { name: "main.py" })).toBeNull();
  shortcut("reopen-tab");
  expect(tabs.getByRole("button", { name: "main.py" })).toHaveAttribute("aria-current", "true");
});

it("opens group colors on hover or by keyboard and supports search before opening a file", async () => {
  const saved = { id: "flow", name: "flow-erp", path: "/workspace/flow-erp", pinned: false, groupId: "erp" };
  let group: CodeSavedProjectGroup = { id: "erp", name: "ERP", collapsed: false, color: "orange" };
  const editGroups = vi.fn<NonNullable<CodeReviewPlatform["projects"]>["editGroups"]>((update) => {
    if (update.kind === "color") group = { ...group, color: update.color };
    return Promise.resolve();
  });
  const choose = vi.fn().mockResolvedValue(null);
  renderWorkspace({
    current: () => Promise.resolve(null),
    choose,
    projects: {
      list: () => Promise.resolve({ projects: [saved], groups: [group] }),
      editGroups,
      open: () => Promise.resolve({ id: "session", key: "flow", savedProjectId: "flow", name: saved.name, git: "folder", baseline: null }),
      pin: () => Promise.resolve(),
      remove: () => Promise.resolve(null),
      relocate: () => Promise.resolve(null),
    },
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
    searchContent: () => Promise.resolve({ files: [], limited: false }),
  });
  fireEvent.click(await screen.findByRole("button", { name: "All Projects" }));
  const more = await screen.findByRole("button", { name: "Manage group ERP" });
  act(() => { window.dispatchEvent(new Event("nodalstudio:code-quick-open")); });
  await waitFor(() => expect(screen.getByRole("searchbox", { name: "Filter projects" })).toHaveFocus());
  expect(choose).not.toHaveBeenCalled();
  fireEvent.click(more);
  const parent = screen.getByRole("menu", { name: "Actions for ERP" });
  const groupColor = within(parent).getByRole("menuitem", { name: "Group Color" });
  fireEvent.pointerEnter(groupColor);
  const colors = screen.getByRole("menu", { name: "Group Color" });
  expect(groupColor).toHaveAttribute("aria-expanded", "true");
  expect(parent).toBeVisible();
  expect(within(colors).getByRole("menuitemradio", { name: "Orange", checked: true })).toBeVisible();
  vi.useFakeTimers();
  try {
    fireEvent.pointerEnter(within(parent).getByRole("menuitem", { name: "Remove Group" }));
    fireEvent.pointerEnter(colors);
    act(() => { vi.advanceTimersByTime(250); });
    expect(colors).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
  fireEvent.click(within(colors).getByRole("menuitemradio", { name: "No Color" }));
  await waitFor(() => expect(editGroups).toHaveBeenCalledWith({ kind: "color", id: "erp", color: null }));
  await waitFor(() => expect(screen.getByRole("button", { name: "ERP" })).not.toHaveAttribute("aria-description"));
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();

  fireEvent.click(more);
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Rename Group…" }), { key: "ArrowDown" });
  const trigger = screen.getByRole("menuitem", { name: "Group Color" });
  expect(trigger).toHaveFocus();
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
  const palette = within(screen.getByRole("menu", { name: "Group Color" }));
  const selected = palette.getByRole("menuitemradio", { name: "No Color", checked: true });
  expect(selected).toHaveFocus();
  fireEvent.keyDown(selected, { key: "ArrowDown" });
  const next = palette.getByRole("menuitemradio", { name: "Red" });
  expect(next).toHaveFocus();
  fireEvent.keyDown(next, { key: "Enter" });
  await waitFor(() => expect(editGroups).toHaveBeenCalledWith({ kind: "color", id: "erp", color: "red" }));
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  expect(more).toHaveFocus();
  fireEvent.click(await screen.findByRole("button", { name: "flow-erp" }));
  await screen.findByRole("button", { name: "Search" });
  act(() => { window.dispatchEvent(new Event("nodalstudio:code-find")); });
  const input = await screen.findByRole("combobox", { name: "Project Content" });
  await waitFor(() => expect(input).toHaveFocus());
});

it("switches saved projects with independent tabs, positions, modes and content searches", { timeout: 15_000 }, async () => {
  const first = { id: "alpha", name: "Alpha repo", path: "/workspace/Alpha", pinned: false };
  const second = { id: "beta", name: "Beta repo", path: "/workspace/Beta", pinned: false };
  let saved: CodeSavedProject[] = [];
  let session = 0;
  const open = ({ id, name }: CodeSavedProject): CodeReviewProject => ({
    id: `${id}-${++session}`, savedProjectId: id, key: id, name, git: "ready", baseline: "abc123",
  });
  const path = "README.md";
  const evidence = "review-file-change";
  const source = (id: string) => id.startsWith("alpha") ? "# Alpha\nkept anchor\n" : "# Beta\nseparate context\n";
  const searchContent = vi.fn<NonNullable<CodeReviewPlatform["searchContent"]>>((id, query) => {
    const text = source(id).split("\n")[0];
    return Promise.resolve({ files: [{ path, matches: [
      { line: 0, character: 2, before: "# ", matched: query, after: text.slice(2 + query.length) },
    ] }], limited: false });
  });
  const pin = vi.fn((id: string, pinned: boolean) => {
    saved = saved.map((project) => project.id === id ? { ...project, pinned } : project);
    return Promise.resolve();
  });
  renderWorkspace({
    current: () => Promise.resolve(null),
    choose: () => {
      const project = saved.length ? second : first;
      saved = [project, ...saved];
      return Promise.resolve(open(project));
    },
    projects: {
      list: () => Promise.resolve({ projects: saved, groups: [] }),
      editGroups: () => Promise.resolve(),
      open: (id) => Promise.resolve(open(saved.find((project) => project.id === id)!)),
      pin,
      relocate: () => Promise.resolve(null),
      remove: () => Promise.resolve(null),
    },
    changes: () => Promise.resolve({ files: [{ path, previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence }], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: (id, _, compare) => Promise.resolve({ before: compare ? { state: "text", text: "# Previous\n" } : null,
      after: { state: "text", text: source(id) }, evidence: compare ? evidence : null, indexOnly: false }),
    searchContent,
  });
  const selectProjectPanel = () => {
    const back = screen.queryByRole("button", { name: "All Projects" });
    if (back) {
      fireEvent.click(back);
      return;
    }
    fireEvent.click(projectNavigator().getByRole("button", { name: "Files" }));
    fireEvent.click(screen.getByRole("button", { name: "All Projects" }));
  };
  fireEvent.click(await screen.findByRole("button", { name: "Add Project…" }));
  await screen.findByRole("button", { name: /Switch project .* Alpha repo/ });
  expect(projectNavigator().queryByRole("button", { name: "Projects" })).not.toBeInTheDocument();
  selectProjectPanel();
  expect(await screen.findByRole("button", { name: first.name })).toHaveAttribute("aria-current", "true");
  fireEvent.click(screen.getByRole("button", { name: "Manage project Alpha repo" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Pin Project" }));
  expect(await screen.findByRole("region", { name: "Pinned" })).toContainElement(screen.getByRole("button", { name: first.name }));
  expect(pin).toHaveBeenCalledWith(first.id, true);
  fireEvent.click(await screen.findByRole("button", { name: "Source" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true"));
  const editor = EditorView.findFromDOM(await screen.findByRole("textbox", { name: path }))!;
  const anchor = editor.state.doc.line(2).from + 2;
  act(() => editor.dispatch({ selection: { anchor } }));
  await screen.findByRole("navigation", { name: "Project navigator" });
  fireEvent.click(projectNavigator().getByRole("button", { name: "Search" }));
  fireEvent.change(await screen.findByRole("combobox", { name: "Project Content" }), { target: { value: "Alpha" } });
  expect(await screen.findByText("1 matching line · 1 file")).toBeVisible();
  expect(searchContent).toHaveBeenCalledWith("alpha-1", "Alpha");
  selectProjectPanel();
  fireEvent.click(screen.getByRole("button", { name: "Add Project…" }));
  await screen.findByRole("button", { name: /Switch project .* Beta repo/ });
  await screen.findByRole("navigation", { name: "Project navigator" });
  fireEvent.click(projectNavigator().getByRole("button", { name: "Search" }));
  const betaSearch = await screen.findByRole("combobox", { name: "Project Content" });
  expect(betaSearch).toHaveValue("");
  fireEvent.change(betaSearch, { target: { value: "Beta" } });
  await waitFor(() => expect(searchContent).toHaveBeenCalledWith("beta-2", "Beta"));
  selectProjectPanel();
  fireEvent.click(screen.getByRole("button", { name: first.name }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: path })).toHaveTextContent("kept anchor"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true"));
  expect(EditorView.findFromDOM(screen.getByRole("textbox", { name: path }))?.state.selection.main.anchor).toBe(anchor);
  await screen.findByRole("navigation", { name: "Project navigator" });
  fireEvent.click(projectNavigator().getByRole("button", { name: "Search" }));
  expect(await screen.findByRole("combobox", { name: "Project Content" })).toHaveValue("Alpha");
  await waitFor(() => expect(searchContent).toHaveBeenCalledWith("alpha-3", "Alpha"));

  fireEvent.click(projectNavigator().getByRole("button", { name: "Files" }));
  const switcher = screen.getByRole("button", { name: /Switch project .* Alpha repo/ });
  fireEvent.keyDown(switcher, { key: "ArrowDown" });
  const menu = within(screen.getByRole("menu"));
  expect(menu.getAllByRole("menuitemradio")[0]).toHaveTextContent(first.name);
  expect(menu.getByRole("menuitemradio", { name: first.name, checked: true })).toBeVisible();
  fireEvent.click(menu.getByRole("menuitemradio", { name: second.name }));
  await waitFor(() => expect(screen.getByRole("button", { name: /Switch project .* Beta repo/ })).toHaveFocus());
  expect(projectNavigator().getByRole("button", { name: "Files" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("complementary", { name: "Projects" })).not.toBeInTheDocument();
});

it("keeps the project list in name order after an MRU reorder and restores its filter and scroll", async () => {
  const first = { id: "first", name: "Alpha", path: "/workspace/Alpha", pinned: true };
  const second = { id: "second", name: "Beta", path: "/workspace/Beta", pinned: true };
  let saved = [first, second];
  renderWorkspace({
    current: () => Promise.resolve(null),
    choose: () => Promise.resolve(null),
    projects: {
      list: () => Promise.resolve({ projects: saved, groups: [] }),
      editGroups: () => Promise.resolve(),
      open: (id) => {
        const selected = saved.find((entry) => entry.id === id)!;
        saved = [selected, ...saved.filter((entry) => entry.id !== id)];
        return Promise.resolve({ id, savedProjectId: id, key: id, name: selected.name, git: "folder", baseline: null });
      },
      pin: () => Promise.resolve(),
      relocate: () => Promise.resolve(null),
      remove: () => Promise.resolve(null),
    },
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
  });
  fireEvent.click(await screen.findByRole("button", { name: "All Projects" }));
  fireEvent.change(await screen.findByRole("searchbox", { name: "Filter projects" }), { target: { value: "a" } });
  fireEvent.scroll(screen.getByRole("region", { name: "Pinned" }).parentElement!, { target: { scrollTop: 96 } });
  fireEvent.click(screen.getByRole("button", { name: "Beta" }));
  await screen.findByRole("button", { name: /Switch project .* Beta/ });
  fireEvent.click(screen.getByRole("button", { name: "All Projects" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Beta" })).toHaveAttribute("aria-current", "true"));
  expect(saved[0]).toBe(second);
  expect(screen.getByRole("searchbox", { name: "Filter projects" })).toHaveValue("a");
  const pinned = screen.getByRole("region", { name: "Pinned" });
  expect(pinned.parentElement?.scrollTop).toBe(96);
  expect(within(pinned).getAllByRole("button", { name: /^(Alpha|Beta)$/ }).map((button) => button.textContent)).toEqual(["Alpha", "Beta"]);
});

it("merges projects into the Files rail with drill-down, Escape return, and grouped switcher", async () => {
  const alpha: CodeSavedProject = { id: "alpha", name: "Alpha", path: "/workspace/Alpha", pinned: true };
  const beta: CodeSavedProject = { id: "beta", name: "Beta", path: "/workspace/Beta", pinned: false, groupId: "core" };
  const gamma: CodeSavedProject = { id: "gamma", name: "Gamma", path: "/workspace/Gamma", pinned: false };
  const groups: CodeSavedProjectGroup[] = [{ id: "core", name: "Core", collapsed: false, color: "blue" }];
  const saved = [alpha, beta, gamma];
  const open = vi.fn((id: string) => {
    const entry = saved.find((item) => item.id === id)!;
    return Promise.resolve({ id: `session-${id}`, savedProjectId: id, key: id, name: entry.name, git: "folder" as const, baseline: null });
  });
  renderWorkspace({
    current: () => Promise.resolve(null),
    choose: () => Promise.resolve(null),
    projects: {
      list: () => Promise.resolve({ projects: saved, groups }),
      editGroups: () => Promise.resolve(),
      open,
      pin: () => Promise.resolve(),
      relocate: () => Promise.resolve(null),
      remove: () => Promise.resolve(null),
    },
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
  });

  const switcher = await screen.findByRole("button", { name: /Switch project .* Alpha/ });
  expect(projectNavigator().queryByRole("button", { name: "Projects" })).not.toBeInTheDocument();
  expect(projectNavigator().getByRole("button", { name: "Files" })).toHaveAttribute("aria-pressed", "true");
  expect(open).toHaveBeenCalledTimes(1);

  // Switcher menu lists pinned, grouped (with color dot), and ungrouped projects plus Manage Projects…
  fireEvent.click(switcher);
  const menu = within(screen.getByRole("menu"));
  expect(menu.getAllByRole("menuitemradio").map((item) => item.querySelector(".schema-menu-label")?.textContent)).toEqual(["Alpha", "Beta", "Gamma"]);
  expect(menu.getByRole("menuitemradio", { name: "Beta" }).querySelector('[data-color="blue"]')).toBeInTheDocument();
  fireEvent.click(menu.getByRole("menuitem", { name: "Manage Projects…" }));

  // Drill-down keeps the single Files rail icon active and returns on Escape or clicking active project.
  expect(await screen.findByRole("complementary", { name: "Projects" })).toBeVisible();
  expect(projectNavigator().getByRole("button", { name: "Files" })).toHaveAttribute("aria-pressed", "true");
  // Projects header shows the clean Projects title without duplicating the active project name.
  expect(screen.getByRole("heading", { name: "Projects" })).toBeVisible();
  const filter = screen.getByRole("searchbox", { name: "Filter projects" });
  fireEvent.change(filter, { target: { value: "be" } });
  fireEvent.keyDown(filter, { key: "Escape" });
  expect(screen.getByRole("complementary", { name: "Projects" })).toBeVisible();
  fireEvent.change(filter, { target: { value: "" } });
  fireEvent.keyDown(filter, { key: "Escape" });
  expect(await screen.findByRole("complementary", { name: "Project files" })).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "All Projects" }));
  fireEvent.click(screen.getByRole("button", { name: "Back to Files" }));
  expect(await screen.findByRole("complementary", { name: "Project files" })).toBeVisible();

  // Clicking the already-active project returns straight to Files without re-opening.
  fireEvent.click(screen.getByRole("button", { name: "All Projects" }));
  fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
  expect(await screen.findByRole("complementary", { name: "Project files" })).toBeVisible();
  expect(open).toHaveBeenCalledTimes(1);
});

it("keeps Source intact while marking and navigating the same changes as Diff", async () => {
  const project = { id: "source-changes", key: "source-changes", name: "Review", git: "ready", baseline: "abc" } as const;
  const path = "source.txt";
  const before = "head\nold\nkeep\nstable\ntail\n";
  const after = "head\nnew\nkeep\nstable\ntail\nadded\n";
  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [{ path, previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "first" }], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: (_id, _path, compare) => Promise.resolve({ before: compare ? { state: "text", text: before } : null,
      after: { state: "text", text: after }, evidence: compare ? "first" : null, indexOnly: false }),
  });
  fireEvent.click(await screen.findByRole("button", { name: "Source" }));
  const overview = within(await screen.findByRole("group", { name: "Source changes" }));
  const view = EditorView.findFromDOM(screen.getByRole("textbox", { name: path }))!;
  expect(view.state.doc.toString()).toBe(after);
  expect(view.dom.querySelector(".cm-source-modified")).toBeInTheDocument();
  expect(view.dom.querySelector(".cm-source-modified-line")).toHaveTextContent(/^new$/);
  expect(view.dom.querySelector(".cm-source-added-line")).toHaveTextContent(/^added$/);
  fireEvent.click(overview.getByRole("button", { name: "Go to added lines 6" }));
  expect(view.state.selection.main.head).toBe(view.state.doc.line(6).from);
  fireEvent.click(screen.getByRole("button", { name: "Previous change" }));
  expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from);
  fireEvent.click(screen.getByRole("button", { name: "Diff" }));
  expect(screen.queryByRole("group", { name: "Source changes" })).not.toBeInTheDocument();
});

it("shows native language progress in the bottom dock and keeps Checks accessible", async () => {
  const id = "language-progress";
  let status: CodeLanguageStatus = { state: "disabled" };
  const enable = vi.fn(() => {
    status = { state: "workspaces", workspaces: [{
      language: "Java", root: "services/os-server", command: "jdtls", state: "connected", lastTask: null,
      progress: { title: "Importing Gradle project", message: "Resolving dependencies", percentage: 0 },
    }] };
    return Promise.resolve();
  });
  renderWorkspace({
    current: () => Promise.resolve({ id, key: id, name: "Review", git: "folder", baseline: null }),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
    languageServices: { status: () => Promise.resolve(status), enable },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Language services" }));
  const dock = screen.getByRole("complementary", { name: "Language services" });
  expect(dock.previousElementSibling).toHaveAttribute("aria-orientation", "horizontal");
  expect(enable).not.toHaveBeenCalled();
  fireEvent.click(await within(dock).findByRole("button", { name: "Enable for this project" }));
  expect(await within(dock).findByRole("progressbar", { name: "Java · Importing Gradle project" })).toHaveAttribute("value", "0");
  expect(dock.nextElementSibling).toContainElement(screen.getByRole("button", { name: /^Language services\s*0%$/ }));
  fireEvent.click(screen.getByRole("button", { name: /^Show Checks/ }));
  expect(screen.getByRole("complementary", { name: "Checks" })).toBeInTheDocument();
  expect(screen.queryByRole("complementary", { name: "Language services" })).not.toBeInTheDocument();
});

it("checks the displayed index diff, expands a folded result and rejects a stale jump", { timeout: 15_000 }, async () => {
  vi.stubGlobal("crypto", webcrypto);
  const digest = webcrypto.subtle.digest.bind(webcrypto.subtle);
  const config = '{"default":false,"MD009":"warning"}';
  let trackVerification = false;
  let verificationDigest: Promise<ArrayBuffer> | undefined;
  const trackDigest = vi.spyOn(webcrypto.subtle, "digest").mockImplementation((...args) => {
    const result = digest(...args);
    if (trackVerification && new TextDecoder().decode(args[1]) === config) verificationDigest = result;
    return result;
  });
  try {
    const project = { id: "markdown", key: "markdown", name: "Markdown review", git: "ready", baseline: "test" } as const;
    const path = "docs/guide.md";
    const before = ["# Guide", "", "Legacy line   ", "", ...Array.from({ length: 24 }, (_, i) => `Step ${i}\n`), "End", ""].join("\n");
    const after = before.replace("End", "Changed line   ");
    const change: CodeReviewChange = { path, previousPath: null, kind: "modified", staged: true, indexOnly: true, evidence: "index-1" };
    let evidence = "index-1";
    let deferCompare = false;
    let finishVerification: (() => void) | undefined;
    const file: CodeReviewPlatform["file"] = async (_, name, compare) => {
      if (compare && deferCompare) {
        deferCompare = false;
        await new Promise<void>((resolve) => { finishVerification = resolve; });
      }
      return name === ".markdownlint.json"
        ? { before: null, after: { state: "text", text: config }, evidence: null, indexOnly: false }
        : compare ? { before: { state: "text", text: before }, after: { state: "text", text: after }, evidence, indexOnly: true }
          : { before: null, after: { state: "text", text: "# Working tree\n" }, evidence: null, indexOnly: false };
    };
    const api: CodeReviewPlatform = {
      current: () => Promise.resolve(project),
      choose: () => Promise.resolve(null),
      changes: () => Promise.resolve({ files: [change], limited: false }),
      directory: () => Promise.resolve({ entries: [], limited: false }),
      file,
    };
    const workspace = renderWorkspace(api);
    await screen.findByRole("textbox", { name: path });
    const checksToggle = screen.getByRole("button", { name: /^Show Checks/ });
    fireEvent.click(checksToggle);
    const dock = screen.getByRole("complementary", { name: "Checks" });
    expect(dock.previousElementSibling).toHaveAttribute("aria-orientation", "horizontal");
    expect(dock.nextElementSibling).toContainElement(checksToggle);
    const panel = within(dock);
    fireEvent.click(panel.getByRole("button", { name: "Check Current File" }));
    await panel.findByText("2 findings");
    expect(panel.getAllByRole("button", { name: /MD009/ })).toHaveLength(1);
    fireEvent.click(panel.getByRole("button", { name: "All Findings" }));
    expect(panel.getAllByRole("button", { name: /MD009/ })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(await screen.findByText("# Working tree")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /MD009.*Line 3/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Diff" })).toHaveAttribute("aria-pressed", "true"));
    const editor = EditorView.findFromDOM(screen.getByRole("textbox", { name: path }));
    expect(editor?.state.doc.lineAt(editor.state.selection.main.from).number).toBe(3);
    expect(workspace.container).toHaveTextContent("Legacy line");
    await waitFor(() => expect(workspace.container.querySelector(".cm-lintRange-warning")).toBeTruthy());

    deferCompare = true;
    fireEvent.click(screen.getByRole("button", { name: /MD009.*Line 3/ }));
    await waitFor(() => expect(finishVerification).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    trackVerification = true;
    act(() => { finishVerification?.(); });
    await waitFor(() => expect(verificationDigest).toBeDefined());
    await act(async () => { await verificationDigest; });
    expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");

    evidence = "index-2";
    fireEvent.click(screen.getByRole("button", { name: /MD009.*Line 3/ }));
    await screen.findByText("The file or rules changed. Refresh and run the check again.");
    expect(screen.getByRole("button", { name: /MD009.*Line 3/ })).toBeDisabled();
    expect(workspace.container.querySelector(".cm-lintRange-warning")).toBeNull();
  } finally {
    trackDigest.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("checks frozen Markdown changes and reports unsupported and newly stale files separately", async () => {
  vi.stubGlobal("crypto", webcrypto);
  try {
    const project = { id: "batch", key: "batch", name: "Batch review", git: "ready", baseline: "test" } as const;
    const paths = ["docs/guide.md", "docs/replaced.markdown", "src/run.ts", "db/report.sql"];
    const changes = paths.map((path): CodeReviewChange => ({
      path, previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: `listed-${path}`,
    }));
    const readFile = vi.fn<CodeReviewPlatform["file"]>((_, path) => Promise.resolve(path === ".markdownlint.json"
      ? { before: null, after: { state: "missing" }, evidence: null, indexOnly: false }
      : { before: { state: "text", text: "# Guide\n" }, after: { state: "text", text: "#Guide\n" },
        evidence: path === paths[1] ? "newer-than-frozen-list" : `listed-${path}`, indexOnly: false }));
    const api: CodeReviewPlatform = {
      current: () => Promise.resolve(project),
      choose: () => Promise.resolve(null),
      changes: () => Promise.resolve({ files: changes, limited: true }),
      directory: () => Promise.resolve({ entries: [], limited: false }),
      file: readFile,
    };
    renderWorkspace(api);
    await screen.findByRole("textbox", { name: paths[0] });
    fireEvent.click(screen.getByRole("button", { name: /^Show Checks/ }));
    fireEvent.click(screen.getByRole("button", { name: "Check Changed Files" }));
    await screen.findByText("1 checked · 2 skipped · 1 failed or stale · 0 unprocessed");
    const finding = await screen.findByRole("button", { name: /MD018.*Line 1/ });
    await waitFor(() => expect(finding).toBeEnabled());
    const file = within(screen.getByRole("complementary", { name: "Checks" })).getByRole("button", { name: /guide\.md.*docs/ });
    fireEvent.click(file);
    expect(file).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /MD018.*Line 1/ })).not.toBeInTheDocument();
    fireEvent.click(file);
    const filter = screen.getByRole("searchbox", { name: "Filter findings" });
    fireEvent.change(filter, { target: { value: "no matching rule" } });
    expect(screen.getByText("No findings match these filters.")).toBeVisible();
    fireEvent.change(filter, { target: { value: "MD018" } });
    expect(screen.getByRole("button", { name: /MD018.*Line 1/ })).toBeVisible();
    expect(screen.getByText("The Changes list is incomplete.")).toBeVisible();
    fireEvent.click(screen.getByText("Skipped and failed files"));
    expect(screen.getByText("The file or rules changed. Refresh and run the check again.")).toBeVisible();
    expect(screen.getAllByText("Checks currently support Markdown (.md and .markdown).")).toHaveLength(2);
    expect(readFile).not.toHaveBeenCalledWith(project.id, paths[2], true);
    expect(readFile).not.toHaveBeenCalledWith(project.id, paths[3], true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([false, true])("reviews Go and SQL diffs and preserves earlier notes after the target changes (reset = %s)", async reset => {
  localStorage.clear();
  sessionStorage.clear();
  const project = { id: "current", key: "orders", name: "orders", git: "ready", baseline: "1234567890abcdef" } as const;
  const modelPath = "models/orders.sql";
  const sourcePath = "src/orders.go";
  let evidence = "sql-v1";
  let field = "paid_at";
  const sqlChange: CodeReviewChange = { path: modelPath, previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence };
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [{ ...sqlChange, evidence }, { ...sqlChange, path: sourcePath, evidence: "go-v1" }], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: vi.fn((_, path: string) => Promise.resolve(path === modelPath
      ? { before: { state: "text" as const, text: "SELECT ordered_at FROM orders;" }, after: { state: "text" as const, text: `SELECT ${field} FROM orders;` }, evidence, indexOnly: false }
      : { before: { state: "text" as const, text: "package old" }, after: { state: "text" as const, text: "package orders" }, evidence: "go-v1", indexOnly: false })),
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderWorkspace(api, queryClient);

  const sidebar = within(await screen.findByRole("complementary", { name: "Changes" }));
  expect(await screen.findByRole("textbox", { name: modelPath })).toHaveAttribute("aria-readonly", "true");
  expect(screen.getByRole("textbox", { name: modelPath })).toHaveTextContent("SELECT ordered_at FROM orders");
  fireEvent.click(sidebar.getByRole("button", { name: /orders\.go/ }));
  expect(await screen.findByRole("textbox", { name: sourcePath })).toHaveTextContent("package orders");
  fireEvent.click(within(screen.getByRole("navigation", { name: "Open files" })).getByRole("button", { name: "orders.sql" }));

  await screen.findByRole("textbox", { name: modelPath });
  const noteToggle = screen.getByRole("button", { name: /Review note.*Pending review/ });
  fireEvent.click(noteToggle);
  const notePanel = within(screen.getByRole("complementary", { name: "Review note" }));
  const note = await notePanel.findByRole("textbox", { name: "Note" });
  expect(note).toHaveFocus();
  expect(notePanel.getByRole("status")).toHaveTextContent("Pending review");
  expect(note).toHaveAccessibleDescription(`${project.baseline?.slice(0, 10)} → Working tree`);
  fireEvent.change(note, { target: { value: "Check how missing payments are handled." } });
  fireEvent.click(notePanel.getByRole("button", { name: "Close panel" }));
  expect(noteToggle).toHaveFocus();
  const tabs = within(screen.getByRole("navigation", { name: "Open files" }));
  fireEvent.click(tabs.getByRole("button", { name: "orders.go" }));
  fireEvent.click(tabs.getByRole("button", { name: "orders.sql" }));
  await screen.findByRole("textbox", { name: modelPath });
  fireEvent.click(screen.getByRole("button", { name: /Review note.*Pending review/ }));
  expect(screen.getByRole("textbox", { name: "Note" })).toHaveValue("Check how missing payments are handled.");
  fireEvent.click(screen.getByRole("button", { name: "Needs changes" }));
  await waitFor(() => expect(sidebar.getByRole("button", { name: /orders\.sql.*Needs changes/i })).toBeInTheDocument());
  expect(screen.getByRole("button", { name: /Review note.*Needs changes/ })).toBeVisible();

  if (reset) {
    const latest = await api.file(project.id, modelPath, true);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.fn(() => wait.then(() => latest));
    vi.spyOn(api, "file").mockImplementationOnce(read);
    fireEvent.click(screen.getByRole("button", { name: "Mark reviewed" }));
    await waitFor(() => expect(read).toHaveBeenCalled());
    try {
      act(() => { resetWorkspaceStorage("after-note"); });
      await act(async () => { release(); await wait; });
      expect(await screen.findByRole("alert")).toHaveTextContent("This file changed");
      expect(reviewHistory(project.key, modelPath)).toEqual([]);
    } finally {
      selectWorkspaceGeneration(null);
    }
    return;
  }

  evidence = "sql-v2";
  field = "settled_at";
  fireEvent.click(screen.getByRole("button", { name: "Mark reviewed" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("This file changed");
  fireEvent.click(screen.getByRole("button", { name: "Refresh changes" }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: modelPath })).toHaveTextContent("SELECT settled_at FROM orders;"));
  expect(sidebar.getByRole("button", { name: /orders\.sql.*Review again/i })).toBeVisible();
  fireEvent.click(screen.getByText("Notes on earlier versions"));
  expect(screen.getByText("Check how missing payments are handled.")).toBeVisible();
});

it("provides a clear clean-tree action and accessible folder navigation", async () => {
  const project = { id: "clean", key: "clean", name: "clean project", git: "ready", baseline: "abc123" } as const;
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: vi.fn((_, path: string) => Promise.resolve({ limited: false, entries: path ? [
      { name: "example.go", path: "src/example.go", directory: false },
    ] : [
      { name: ".gitignore", path: ".gitignore", directory: false },
      { name: "src", path: "src", directory: true },
      { name: "README.md", path: "README.md", directory: false },
    ] })),
    file: vi.fn(() => Promise.resolve({ before: null, after: { state: "text" as const, text: "package main" }, evidence: null, indexOnly: false })),
  };
  renderWorkspace(api);
  expect(await screen.findByText("No changes to review.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Browse Files" }));
  const folder = await screen.findByRole("button", { name: "src" });
  expect(screen.queryByRole("button", { name: ".gitignore" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "View options" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show hidden files", checked: false }));
  expect(screen.getByRole("button", { name: ".gitignore" })).toBeVisible();
  folder.focus();
  fireEvent.keyDown(folder, { key: "ArrowRight" });
  const source = await screen.findByRole("button", { name: "example.go" });
  fireEvent.keyDown(folder, { key: "ArrowRight" });
  expect(source).toHaveFocus();
  fireEvent.click(source);
  expect(await screen.findByRole("textbox", { name: "src/example.go" })).toHaveTextContent("package main");
});

it("marks ignored files and folders without hiding them and refreshes expanded rows on ignore edits", async () => {
  const project = { id: "ignore", key: "ignore", name: "Web", git: "ready", baseline: "abc123" } as const;
  let listener: ((event: CodeWorkspaceChangeEvent) => void) | undefined;
  let ignored = true;
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(),
    changes: () => Promise.resolve({ files: [], limited: false }),
    subscribeWorkspaceChanges: (callback) => {
      listener = callback;
      return Promise.resolve(() => { listener = undefined; });
    },
    directory: (_, path) => Promise.resolve({ limited: false, entries: path
      ? [{ name: "bundle.js", path: "dist/bundle.js", directory: false, ignored }]
      : [{ name: "dist", path: "dist", directory: true, ignored }, { name: "src", path: "src", directory: true }] }),
    file: vi.fn(),
  });
  fireEvent.click(await screen.findByRole("button", { name: "Browse Files" }));
  const dist = await screen.findByRole("button", { name: "dist" });
  expect(dist).toHaveAttribute("data-ignored", "true");
  expect(dist).toHaveAccessibleDescription("Ignored by Git");
  expect(dist).not.toHaveAttribute("data-has-status");
  expect(screen.getByRole("button", { name: "src" })).not.toHaveAttribute("data-ignored");
  fireEvent.click(dist);
  const file = await screen.findByRole("button", { name: "bundle.js" });
  expect(file).toHaveAttribute("data-ignored", "true");
  expect(file).toHaveAttribute("title", "dist/bundle.js · Ignored by Git");
  ignored = false;
  act(() => listener?.({
    projectId: project.id, overflow: false, dirtyDirs: [], dirtyFiles: [".gitignore"],
    gitChanged: false, worktreesChanged: false,
  }));
  await waitFor(() => {
    expect(dist).not.toHaveAttribute("data-ignored");
    expect(file).toHaveAttribute("title", "dist/bundle.js");
  });
});

it("remembers the opt-in Git ignore filter across workspaces without closing files or hiding other dotfiles", async () => {
  const key = "nodalstudio:code-review:hide-git-ignored";
  localStorage.removeItem(key);
  const launch = (id: string) => renderWorkspace({
    current: () => Promise.resolve({ id, key: id, name: id, git: "folder", baseline: null }),
    choose: vi.fn(), changes: vi.fn(),
    directory: (_, path) => Promise.resolve({ limited: false, entries: path ? [
      { name: "local.txt", path: "src/local.txt", directory: false, ignored: true },
      { name: "main.ts", path: "src/main.ts", directory: false },
    ] : [
      { name: "dist", path: "dist", directory: true, ignored: true, compactSegments: ["assets"] },
      { name: "src", path: "src", directory: true },
      { name: ".gitignore", path: ".gitignore", directory: false },
      { name: ".env", path: ".env", directory: false, ignored: true },
    ] }),
    file: () => Promise.resolve({ before: null, after: { state: "text", text: "local" }, evidence: null, indexOnly: false }),
  });
  const toggle = (checked: boolean, name = "Hide Git-ignored files and folders") => {
    fireEvent.click(screen.getByRole("button", { name: "View options" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name, checked }));
  };
  try {
    const first = launch("first");
    const tree = within(await screen.findByRole("tree", { name: "Files" }));
    expect(tree.getByRole("button", { name: "dist / assets" })).toBeVisible();
    fireEvent.click(tree.getByRole("button", { name: "src" }));
    fireEvent.click(await tree.findByRole("button", { name: "local.txt" }));
    const editor = await screen.findByRole("textbox", { name: "src/local.txt" });
    toggle(false);
    expect(tree.queryByRole("button", { name: "dist / assets" })).toBeNull();
    expect(tree.queryByRole("button", { name: "local.txt" })).toBeNull();
    expect(tree.getByRole("button", { name: "main.ts" })).toBeVisible();
    expect(editor).toBeVisible();
    toggle(false, "Show hidden files");
    expect(await screen.findByRole("button", { name: ".gitignore" })).toBeVisible();
    expect(tree.queryByRole("button", { name: ".env" })).toBeNull();
    first.unmount();

    launch("second");
    await screen.findByRole("button", { name: "src" });
    expect(screen.queryByRole("button", { name: "dist / assets" })).toBeNull();
    toggle(true);
    expect(screen.getByRole("button", { name: "dist / assets" })).toHaveAttribute("data-ignored", "true");
    expect(localStorage.getItem(key)).toBe("false");
  } finally {
    localStorage.removeItem(key);
  }
});

it("reveals Code files and folders in Finder, including compact folders, search results and Quick Open", async () => {
  const project = { id: "finder-review", key: "finder-review", name: "Finder project", git: "folder", baseline: null } as const;
  const path = "src/reports/total.go";
  const reveal = vi.fn().mockResolvedValue({ added: 0, skipped: 0 });
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes: vi.fn(),
    directory: (_, folder) => Promise.resolve({ limited: false, entries: folder
      ? [{ name: "total.go", path, directory: false }]
      : [{ name: "src", path: "src", directory: true, compactSegments: ["reports"] }] }),
    file: () => Promise.resolve({ before: null, after: { state: "text", text: "package total\n" }, evidence: null, indexOnly: false }),
    finder: { act: reveal, addProjects: vi.fn(), previewPaste: vi.fn() },
    paths: () => Promise.resolve({ limited: false, paths: [path] }),
    searchContent: () => Promise.resolve({ limited: false, files: [{ path, matches: [{ line: 0, character: 8, matched: "total", before: "package ", after: "" }] }] }),
  }, new QueryClient(), undefined, false, true);
  const pick = (element: HTMLElement, target: string) => {
    fireEvent.contextMenu(element);
    fireEvent.click(screen.getByRole("menuitem", { name: "Reveal in Finder" }));
    expect(reveal).toHaveBeenLastCalledWith({ kind: "entry", projectId: project.id, path: target }, "reveal");
  };
  const compacted = await screen.findByRole("button", { name: "src / reports" });
  pick(within(compacted).getByText("src"), "src");
  pick(within(compacted).getByText("reports"), "src/reports");
  fireEvent.click(compacted);
  const file = await screen.findByRole("button", { name: "total.go" });
  pick(file, path);
  fireEvent.click(file);
  pick(await screen.findByRole("textbox", { name: path }), path);

  await screen.findByRole("navigation", { name: "Project navigator" });
  fireEvent.click(projectNavigator().getByRole("button", { name: "Search" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Project Content" }), { target: { value: "total" } });
  pick(await screen.findByRole("option", { name: /package total/ }), path);

  act(() => { window.dispatchEvent(new Event("nodalstudio:code-quick-open")); });
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.contextMenu(await dialog.findByRole("option", { name: /total\.go/ }));
  fireEvent.click(dialog.getByRole("menuitem", { name: "Reveal in Finder" }));
  expect(reveal).toHaveBeenLastCalledWith({ kind: "entry", projectId: project.id, path }, "reveal");
});

it("pastes Finder items into the focused folder or Files root without intercepting inline text paste", async () => {
  const project = { id: "finder-paste", key: "finder-paste", name: "Finder paste project", git: "folder", baseline: null } as const;
  const native = vi.fn().mockResolvedValue({ added: 1, skipped: 0 });
  const preview = vi.fn().mockResolvedValue({ changeCount: 42, names: ["Finder Sample.txt", "Finder Bundle"] });
  const preference = "nodalstudio:code-review:confirm-finder-paste";
  localStorage.removeItem(preference);
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes: vi.fn(),
    directory: (_, path) => Promise.resolve({ limited: false, entries: path ? [] : [
      { name: "src", path: "src", directory: true, compactSegments: ["reports"] },
      { name: "README.md", path: "README.md", directory: false },
    ] }),
    file: () => Promise.resolve({ before: null, after: { state: "text", text: "notes" }, evidence: null, indexOnly: false }),
    createEntry: vi.fn(),
    finder: { act: native, addProjects: vi.fn(), previewPaste: preview },
  }, new QueryClient(), undefined, false, false, true);
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  try {
    const sidebar = await screen.findByRole("complementary", { name: "Project files" });
    const compact = await within(sidebar).findByRole("button", { name: "src / reports" });
    const paste = async (element: HTMLElement, path: string) => {
      const calls = native.mock.calls.length;
      expect(fireEvent.keyDown(element, { key: "v", metaKey: true })).toBe(false);
      await waitFor(() => expect(native).toHaveBeenCalledTimes(calls + 1));
      expect(native).toHaveBeenLastCalledWith({ kind: "entry", projectId: project.id, path }, "paste");
      expect(await screen.findByText("Items pasted: 1 · skipped: 0")).toBeVisible();
    };

    fireEvent.click(within(compact).getByText("src"));
    expect(compact).toHaveFocus();
    expect(fireEvent.keyDown(compact, { key: "v", metaKey: true })).toBe(false);
    let dialog = await screen.findByRole("dialog", { name: "Paste these 2 items?" });
    expect(within(dialog).getByText("Finder Sample.txt")).toBeVisible();
    expect(within(dialog).getByText("Finder Bundle")).toBeVisible();
    expect(within(dialog).getByText("Destination: Finder paste project/src")).toBeVisible();
    expect(native).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Do not ask again" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(localStorage.getItem(preference)).toBeNull();
    expect(native).not.toHaveBeenCalled();
    await act(() => Promise.resolve());

    fireEvent.keyDown(compact, { key: "v", metaKey: true });
    dialog = await screen.findByRole("dialog", { name: "Paste these 2 items?" });
    const skip = within(dialog).getByRole("checkbox", { name: "Do not ask again" });
    expect(skip).not.toBeChecked();
    fireEvent.click(skip);
    fireEvent.click(within(dialog).getByRole("button", { name: "Paste" }));
    await waitFor(() => expect(localStorage.getItem(preference)).toBe("false"));
    expect(native).toHaveBeenCalledExactlyOnceWith({ kind: "entry", projectId: project.id, path: "src" }, "paste", 42);

    fireEvent.click(within(compact).getByText("reports"));
    await paste(compact, "src/reports");

    const list = compact.closest<HTMLElement>(".code-review-file-list")!;
    fireEvent.click(list);
    expect(list).toHaveFocus();
    await paste(list, "");
    const file = within(sidebar).getByRole("button", { name: "README.md" });
    file.focus();
    await paste(file, "");
    expect(fireEvent.keyDown(file, { key: "v", metaKey: true, repeat: true })).toBe(false);
    expect(native).toHaveBeenCalledTimes(4);
    expect(fireEvent.paste(list)).toBe(false);
    await waitFor(() => expect(native).toHaveBeenCalledTimes(5));
    expect(native).toHaveBeenLastCalledWith({ kind: "entry", projectId: project.id, path: "" }, "paste");

    fireEvent.click(within(sidebar).getByRole("button", { name: "New File…" }));
    const input = await within(sidebar).findByRole("textbox", { name: "New File…" });
    expect(fireEvent.keyDown(input, { key: "v", metaKey: true })).toBe(true);
    expect(fireEvent.paste(input)).toBe(true);
    expect(native).toHaveBeenCalledTimes(5);
    expect(preview).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.click(within(sidebar).getByRole("button", { name: "View options" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Confirm Finder paste", checked: false }));
    expect(localStorage.getItem(preference)).toBe("true");
    preview.mockResolvedValueOnce({ changeCount: 43, names: ["New clipboard.txt"] });
    native.mockRejectedValueOnce("codeReviewClipboardChanged");
    fireEvent.keyDown(list, { key: "v", metaKey: true });
    dialog = await screen.findByRole("dialog", { name: "Paste “New clipboard.txt”?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Paste" }));
    expect(await screen.findByText("The clipboard changed. Paste again to review the new items.")).toBeVisible();
    expect(native).toHaveBeenLastCalledWith({ kind: "entry", projectId: project.id, path: "" }, "paste", 43);
  } finally {
    localStorage.removeItem(preference);
    vi.restoreAllMocks();
  }
});

it("opens source from Files and Quick Open while Changes opens a diff", async () => {
  const project = { id: "ide", key: "ide", name: "IDE project", git: "ready", baseline: "abc123" } as const;
  const path = "src/services/OrderReport.go";
  const other = "models/paid_orders.sql";
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ limited: false, files: [
      { path, previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "go-1" },
    ] }),
    paths: () => Promise.resolve({ limited: false, paths: [path, other] }),
    directory: () => Promise.resolve({ limited: false, entries: [{ name: "OrderReport.go", path, directory: false }] }),
    file: (_, filePath, compare) => Promise.resolve({
      before: compare ? { state: "text", text: 'package reports\n\nconst timestamp = "ordered_at"' } : null,
      after: { state: "text", text: filePath === path ? 'package reports\n\nconst timestamp = "paid_at"' : "select paid_at from orders" },
      evidence: compare ? "go-1" : null, indexOnly: false,
    }),
  };
  renderWorkspace(api);
  const sidebar = within(await screen.findByRole("complementary", { name: "Changes" }));
  expect(await screen.findByRole("textbox", { name: path })).toHaveTextContent("ordered_at");
  const viewSwitcher = screen.getByRole("group", { name: "File view" });
  const breadcrumbs = screen.getByRole("navigation", { name: "File path" });
  const actions = screen.getByRole("group", { name: "Source actions" });
  expect(viewSwitcher.compareDocumentPosition(breadcrumbs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(breadcrumbs.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(viewSwitcher).getByRole("button", { name: "Diff", pressed: true })).toBeVisible();
  const crumbs = within(breadcrumbs).getAllByRole("listitem");
  expect(crumbs.map((item) => item.textContent)).toEqual(["src", "services", "OrderReport.go"]);
  expect(crumbs[2]).toHaveAttribute("aria-current", "page");
  fireEvent.click(projectNavigator().getByRole("button", { name: "Files" }));
  fireEvent.click(await sidebar.findByRole("button", { name: "OrderReport.go" }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: path })).not.toHaveTextContent("ordered_at"));
  fireEvent.click(screen.getByRole("button", { name: "Find" }));
  const find = within(screen.getByRole("search", { name: "Find in file" }));
  const findField = find.getByRole("searchbox", { name: "Find in file" });
  const nextMatch = find.getByRole("button", { name: "Next match" });
  expect(findField).toHaveFocus();
  expect(nextMatch).toBeDisabled();
  fireEvent.input(findField, { target: { value: "paid_at" } });
  expect(find.getByRole("status")).toHaveTextContent("1 match");
  fireEvent.keyDown(findField, { key: "Enter" });
  expect(find.getByRole("status")).toHaveTextContent("Match 1 of 1");
  fireEvent.click(find.getByRole("button", { name: "Use regular expression" }));
  fireEvent.input(findField, { target: { value: "[" } });
  expect(findField).toHaveAttribute("aria-invalid", "true");
  expect(find.getByRole("status")).toHaveTextContent("Invalid regular expression");
  fireEvent.keyDown(findField, { key: "Escape" });
  expect(screen.queryByRole("search", { name: "Find in file" })).not.toBeInTheDocument();
  const goToLine = screen.getByRole("button", { name: "Go to line" });
  const source = EditorView.findFromDOM(screen.getByRole("textbox", { name: path }));
  expect(source).not.toBeNull();
  act(() => {
    if (source) source.dispatch({ selection: { anchor: source.state.doc.line(3).from + 4 } });
  });
  expect(goToLine).toHaveTextContent("Ln 3, Col 5");

  act(() => { window.dispatchEvent(new Event("nodalstudio:code-quick-open")); });
  fireEvent.click(await screen.findByRole("button", { name: "Find in File" }));
  const quickFind = await screen.findByRole("searchbox", { name: "Find in file" });
  expect(quickFind).toHaveFocus();
  fireEvent.keyDown(quickFind, { key: "Escape" });
  act(() => { window.dispatchEvent(new Event("nodalstudio:code-quick-open")); });
  const input = await screen.findByRole("combobox", { name: "Open File Quickly" });
  fireEvent.change(input, { target: { value: "paid_sql:1:8" } });
  expect(await screen.findByRole("option", { name: /paid_orders\.sql/ })).toBeVisible();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(await screen.findByRole("textbox", { name: other })).toHaveTextContent("select paid_at");
  expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 1, Col 8");
  expect(fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, keyCode: 229 })).toBe(true);
  expect(screen.getByRole("textbox", { name: other })).toBeVisible();
  fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, shiftKey: true });
  expect(await screen.findByRole("textbox", { name: path })).not.toHaveTextContent("ordered_at");
  expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 3, Col 5");
  fireEvent.click(projectNavigator().getByRole("button", { name: "Changes (1)" }));
  fireEvent.click(await sidebar.findByRole("button", { name: /OrderReport\.go.*Modified/ }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: path })).toHaveTextContent("ordered_at"));
});

it("targets individual files in the tree, tabs and reader without changing the repository", async () => {
  const project = { id: "menu", key: "menu", name: "Context menus", git: "ready", baseline: "abc123" } as const;
  const path = "src/reports/summary.ts";
  const other = "README.md";
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ limited: false, files: [
      { path, previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "edit-1" },
    ] }),
    directory: (_, folder) => Promise.resolve({ limited: false, entries: folder === "" ? [
      { name: "src", path: "src", directory: true, compactSegments: ["reports"] },
      { name: other, path: other, directory: false },
    ] : [{ name: "summary.ts", path, directory: false }] }),
    file: (_, name, compare) => Promise.resolve({
      before: compare ? { state: "text", text: "export const oldName = 1;" } : null,
      after: { state: "text", text: name === path ? "export const report = 1;" : "# Reports" },
      evidence: compare ? "edit-1" : null, indexOnly: false,
    }),
  };
  const writeText = vi.fn().mockResolvedValue(undefined);
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  try {
    renderWorkspace(api);
    const sidebar = within(await screen.findByRole("complementary", { name: "Changes" }));
    const tabs = within(screen.getByRole("navigation", { name: "Open files" }));
    await screen.findByRole("textbox", { name: path });

    fireEvent.contextMenu(tabs.getByRole("button", { name: "summary.ts" }), { clientX: 100, clientY: 100 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Reveal in Files" }));
    const row = await sidebar.findByRole("button", { name: "summary.ts" });
    expect(sidebar.getByRole("button", { name: "src / reports" })).toHaveAttribute("aria-expanded", "true");
    expect(row).toHaveFocus();

    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open Review Note" }));
    expect(screen.getByRole("complementary", { name: "Review note" })).toBeVisible();
    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open Source" }));
    const reader = await screen.findByRole("textbox", { name: path });
    expect(reader).not.toHaveTextContent("oldName");

    fireEvent.contextMenu(reader);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Path and Line" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(`${path}:1`));

    const sibling = sidebar.getByRole("button", { name: other });
    fireEvent.contextMenu(sibling);
    expect(screen.queryByRole("menuitem", { name: "Open Diff" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Relative Path" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(other));
    expect(reader).toBeVisible();
    fireEvent.click(sibling);
    await screen.findByRole("article", { name: "Preview" });
    fireEvent.contextMenu(tabs.getByRole("button", { name: "summary.ts" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Close Other Tabs" }));
    expect(tabs.queryByRole("button", { name: other })).not.toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: path })).toBeVisible();
  } finally {
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("groups project content hits and opens the exact working-tree match even when the diff is stale", async () => {
  const project = { id: "content", key: "content", name: "Project search", git: "ready", baseline: "abc123" } as const;
  const first = "lib/alpha.ts";
  const second = "jobs/beta.py";
  let secondText = "# total\r\n# 😀 total\r\n";
  const searchContent = vi.fn<NonNullable<CodeReviewPlatform["searchContent"]>>().mockResolvedValue({ limited: false, files: [
    { path: first, matches: [{ line: 0, character: 6, before: "const ", matched: "total", after: " = 1" }] },
    { path: second, matches: [
      { line: 0, character: 2, before: "# ", matched: "total", after: "" },
      { line: 1, character: 5, before: "# 😀 ", matched: "total", after: "" },
    ] },
  ] });
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ limited: false, files: [
      { path: second, previousPath: null, kind: "modified", staged: true, indexOnly: true, evidence: "old-diff" },
    ] }),
    directory: () => Promise.resolve({ limited: false, entries: [] }),
    paths: () => Promise.resolve({ limited: false, paths: [first, second] }),
    searchContent,
    file: (_, path, compare) => compare ? Promise.reject(new Error("codeReviewStale"))
      : Promise.resolve({ after: { state: "text", text: path === first ? "const total = 1" : secondText }, before: null, evidence: null, indexOnly: false }),
  };
  renderWorkspace(api);
  await screen.findByRole("button", { name: "Changes (1)" });

  act(() => { window.dispatchEvent(new Event("nodalstudio:code-quick-open")); });
  const dialog = screen.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Project Content" }));
  const input = within(dialog).getByRole("combobox", { name: "Project Content" });
  expect(input).toHaveFocus();
  fireEvent.change(input, { target: { value: "total" } });
  fireEvent.keyDown(input, { key: "Enter" });
  const group = await within(dialog).findByRole("group", { name: second });
  fireEvent.click(within(group).getAllByRole("option")[1]);
  const reader = await screen.findByRole("textbox", { name: second });
  const editor = EditorView.findFromDOM(reader);
  expect(editor?.state.selection.main.from).toBe((editor?.state.doc.line(2).from ?? 0) + 5);
  expect(editor?.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to)).toBe("total");
  expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  const sidebar = within(screen.getByRole("complementary", { name: "Search" }));
  expect(sidebar.getByRole("combobox", { name: "Project Content" })).toHaveValue("total");
  expect(sidebar.getByText("3 matching lines · 2 files")).toBeVisible();
  fireEvent.click(within(sidebar.getByRole("group", { name: first })).getByRole("option"));
  expect(await screen.findByRole("textbox", { name: first })).toBeVisible();
  const activityBar = projectNavigator();
  const files = activityBar.getByRole("button", { name: "Files" });
  fireEvent.click(files);
  files.focus();
  const search = activityBar.getByRole("button", { name: "Search", pressed: false });
  fireEvent.keyDown(files, { key: "ArrowDown" });
  expect(search).toHaveFocus();
  expect(files).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(search);
  expect(search).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(search);
  expect(screen.queryByRole("complementary", { name: "Search" })).toBeNull();
  expect(search).toBeVisible();
  fireEvent.click(search);
  expect(sidebar.getByRole("combobox", { name: "Project Content" })).toHaveValue("total");
  secondText = "# shifted\n# no longer matches";
  fireEvent.click(within(sidebar.getByRole("group", { name: second })).getAllByRole("option")[1]);
  expect(await screen.findByText("The file changed. Search again to find the current line.")).toBeVisible();
  expect(searchContent).toHaveBeenCalledExactlyOnceWith(project.id, "total");
});

it("marks collapsed ancestors from Changes and keeps deleted files reachable after their directory disappears", async () => {
  const project = { id: "marked", key: "marked", name: "Marked project", git: "ready", baseline: "abc123" } as const;
  const source = "services/reporting/summary.go";
  const moved = "services/reporting/report.py";
  const removed = "legacy/archive/old.sql";
  const added = "tools/check.ts";
  let changes: CodeReviewChange[] = [
    { path: source, previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "go" },
    { path: moved, previousPath: "legacy/report.py", kind: "renamed", staged: true, indexOnly: false, evidence: "py" },
    { path: removed, previousPath: null, kind: "deleted", staged: false, indexOnly: false, evidence: "sql" },
    { path: added, previousPath: null, kind: "added", staged: false, indexOnly: false, evidence: "ts" },
  ];
  const folders: Record<string, Array<{ path: string; name: string; directory: boolean }>> = {
    "": [
      { path: "services", name: "services", directory: true },
      { path: "services-backup", name: "services-backup", directory: true },
    ],
    services: [{ path: "services/reporting", name: "reporting", directory: true }],
    "services/reporting": [
      { path: source, name: "summary.go", directory: false },
      { path: moved, name: "report.py", directory: false },
    ],
  };
  const directory = vi.fn((_: string, path: string) => Promise.resolve({ entries: folders[path] ?? [], limited: false }));
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: changes, limited: false }),
    directory,
    file: (_, path, compare) => Promise.resolve({
      before: compare ? { state: "text", text: path === removed ? "select 1;" : "original" } : null,
      after: path === removed ? { state: "missing" } : { state: "text", text: "revised" },
      evidence: changes.find((entry) => entry.path === path)?.evidence ?? null,
      indexOnly: false,
    }),
  };
  renderWorkspace(api);
  const sidebar = within(await screen.findByRole("complementary", { name: "Changes" }));
  expect(await sidebar.findByRole("button", { name: /summary\.go.*Modified/ })).toBeVisible();
  expect(sidebar.getByRole("button", { name: /report\.py.*Renamed/ })).toBeVisible();
  expect(sidebar.getByRole("button", { name: /old\.sql.*Deleted/ })).toBeVisible();
  fireEvent.click(projectNavigator().getByRole("button", { name: "Files" }));
  const services = await sidebar.findByRole("button", { name: "services", expanded: false });
  expect(services).toHaveAccessibleDescription("Contains changed files");
  expect(services).toHaveAttribute("data-folder-change", "modified");
  expect(sidebar.getByRole("button", { name: "services-backup" })).not.toHaveAttribute("aria-description");
  const tools = sidebar.getByRole("button", { name: "tools" });
  expect(tools).toHaveAccessibleDescription("Contains added files");
  expect(tools).toHaveAttribute("data-folder-change", "added");
  expect(directory.mock.calls.map(([, path]) => path)).not.toContain("services");
  fireEvent.click(services);
  const reporting = await sidebar.findByRole("button", { name: "reporting", expanded: false });
  expect(reporting).toHaveAccessibleDescription("Contains changed files");
  fireEvent.click(reporting);
  expect(await sidebar.findByRole("button", { name: "summary.go" })).toHaveAccessibleDescription("Modified");
  expect(sidebar.getByRole("button", { name: "report.py" })).toHaveAccessibleDescription("Renamed");
  fireEvent.click(services);
  expect(services).toHaveAccessibleDescription("Contains changed files");

  const legacy = sidebar.getByRole("button", { name: "legacy", expanded: false });
  expect(legacy).toHaveAccessibleDescription("Contains deleted files");
  expect(legacy).toHaveAttribute("data-folder-change", "deleted");
  fireEvent.click(legacy);
  const archive = await sidebar.findByRole("button", { name: "archive", expanded: false });
  expect(archive).toHaveAccessibleDescription("Contains deleted files");
  fireEvent.click(archive);
  const deleted = await sidebar.findByRole("button", { name: "old.sql" });
  expect(deleted).toHaveAccessibleDescription("Deleted");
  expect(directory.mock.calls.map(([, path]) => path)).not.toContain("legacy");
  fireEvent.click(deleted);
  expect(await screen.findByRole("textbox", { name: removed })).toHaveTextContent("select 1;");
  expect(screen.getByRole("button", { name: "Diff" })).toHaveAttribute("aria-pressed", "true");

  changes = [...changes,
    { path: "tools/old.ts", kind: "deleted", previousPath: null, staged: false, indexOnly: false, evidence: null },
    { path: "services/reporting/conflict.go", kind: "conflict", previousPath: null, staged: false, indexOnly: false, evidence: null },
  ];
  fireEvent.click(sidebar.getByRole("button", { name: "Refresh files" }));
  await waitFor(() => expect(services).toHaveAccessibleDescription("Contains files with conflicts"));
  expect(services).toHaveAttribute("data-folder-change", "conflict");
  expect(tools).toHaveAccessibleDescription("Contains changed files");
  expect(tools).toHaveAttribute("data-folder-change", "modified");

  changes = [];
  fireEvent.click(sidebar.getByRole("button", { name: "Refresh files" }));
  expect(await projectNavigator().findByRole("button", { name: "Changes (0)" })).toBeVisible();
  expect(services).not.toHaveAttribute("aria-description");
  expect(sidebar.queryByRole("button", { name: "legacy" })).not.toBeInTheDocument();
});

it("compacts single-folder paths while keeping real file paths, visible siblings and change badges", { timeout: 15_000 }, async () => {
  const project = { id: "compact", key: "compact", name: "Java project", git: "ready", baseline: "abc123" } as const;
  const java = "src/test/java";
  const chain = ["com", "wahool", "erp", "web"];
  const leaf = `${java}/${chain.join("/")}`;
  const source = `${leaf}/ReviewTest.java`;
  const deleted = `${java}/com/Removed.java`;
  const folder = (path: string, name: string, compactSegments?: string[]) => ({ path: path ? `${path}/${name}` : name, name, directory: true, compactSegments });
  const file = (path: string, name: string) => ({ path: `${path}/${name}`, name, directory: false });
  const folders: Record<string, CodeReviewDirectory["entries"]> = {
    "": [folder("", "src")],
    src: [folder("src", "main"), folder("src", "test")],
    "src/test": [folder("src/test", "java", chain), folder("src/test", "resources")],
    [java]: [folder(java, "com", chain.slice(1)), file(java, ".keep")],
    [leaf]: [file(leaf, "ReviewTest.java")],
  };
  let parent = java;
  for (const [i, segment] of chain.entries()) {
    const path = `${parent}/${segment}`;
    if (i < chain.length - 1) folders[path] = [folder(path, chain[i + 1], chain.slice(i + 2))];
    parent = path;
  }
  const document = vi.fn((_: string, path: string) => Promise.resolve({
    before: { state: "text" as const, text: "class Previous {}" },
    after: path === deleted ? { state: "missing" as const } : { state: "text" as const, text: "class ReviewTest {}" },
    evidence: null, indexOnly: false,
  }));
  const directory = vi.fn((_: string, path: string, compact?: CodeReviewCompactFolders) => Promise.resolve({ limited: false,
    entries: path === "src/test" && compact === "all" ? [folder(path, "java"), folder(path, "resources")] : folders[path] ?? [],
  }));
  let changes: CodeReviewChange[] = [{ path: source, previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: null }];
  renderWorkspace({
    current: () => Promise.resolve(project), choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: changes, limited: false }), directory, file: document,
  });
  fireEvent.click(await screen.findByRole("button", { name: "Files" }));
  const sidebar = within(await screen.findByRole("complementary", { name: "Project files" }));
  fireEvent.click(await sidebar.findByRole("button", { name: "src" }));
  fireEvent.click(await sidebar.findByRole("button", { name: "test" }));
  const row = await sidebar.findByRole("button", { name: "java / com / wahool / erp / web", expanded: false });
  expect(row).toHaveAccessibleDescription("Contains changed files");
  expect(row).toHaveAttribute("data-folder-change", "modified");
  expect(row).toHaveAttribute("title", `${leaf} · Contains changed files`);
  const resources = sidebar.getByRole("button", { name: "resources" });
  fireEvent.click(resources);
  await waitFor(() => expect(directory).toHaveBeenCalledWith(project.id, "src/test/resources", "visible"));
  await waitFor(() => expect(resources.parentElement).toHaveTextContent(/^resources$/));
  expect(sidebar.queryByText("No files to show.")).not.toBeInTheDocument();
  row.focus();
  fireEvent.keyDown(row, { key: "ArrowRight" });
  const target = await sidebar.findByRole("button", { name: "ReviewTest.java" });
  expect(target).toHaveAccessibleDescription("Modified");
  fireEvent.keyDown(row, { key: "ArrowRight" });
  expect(target).toHaveFocus();
  fireEvent.keyDown(target, { key: "ArrowLeft" });
  expect(row).toHaveFocus();
  const accessed = directory.mock.calls.map(([, path]) => path);
  expect(accessed).toContain(leaf);
  expect(accessed).not.toContain(java);
  fireEvent.click(target);
  expect(await screen.findByRole("textbox", { name: source })).toHaveTextContent("class ReviewTest");
  expect(document).toHaveBeenCalledWith(project.id, source, true);

  const options = sidebar.getByRole("button", { name: "View options" });
  fireEvent.keyDown(options, { key: "ArrowDown" });
  expect(options).toHaveAttribute("aria-expanded", "true");
  const menu = () => within(screen.getByRole("menu", { name: /View options/ }));
  const compact = menu().getByRole("menuitemcheckbox", { name: "Compact folders", checked: true });
  expect(compact).toHaveFocus();
  fireEvent.keyDown(compact, { key: "Enter" });
  expect(options).toHaveFocus();
  expect(options).toHaveAttribute("aria-expanded", "false");
  expect(await sidebar.findByRole("button", { name: "web", expanded: true })).toBeVisible();
  expect(await sidebar.findByRole("button", { name: "ReviewTest.java" })).toHaveAttribute("aria-current", "true");
  expect(sidebar.queryByRole("button", { name: /java \/ com/ })).not.toBeInTheDocument();
  fireEvent.click(options);
  fireEvent.click(menu().getByRole("menuitemcheckbox", { name: "Compact folders", checked: false }));
  await sidebar.findByRole("button", { name: "java / com / wahool / erp / web" });

  fireEvent.click(options);
  fireEvent.keyDown(menu().getByRole("menuitemcheckbox", { name: "Compact folders", checked: true }), { key: "ArrowDown" });
  const hidden = menu().getByRole("menuitemcheckbox", { name: "Show hidden files", checked: false });
  expect(hidden).toHaveFocus();
  fireEvent.keyDown(hidden, { key: " " });
  expect(await sidebar.findByRole("button", { name: ".keep" })).toBeVisible();
  expect(sidebar.getByRole("button", { name: "java", expanded: true })).toBeVisible();
  fireEvent.click(options);
  fireEvent.click(menu().getByRole("menuitemcheckbox", { name: "Show hidden files", checked: true }));
  await sidebar.findByRole("button", { name: "java / com / wahool / erp / web" });

  changes = [...changes, { path: deleted, previousPath: null, kind: "deleted", staged: false, indexOnly: false, evidence: null }];
  fireEvent.click(sidebar.getByRole("button", { name: "Refresh files" }));
  expect(await sidebar.findByRole("button", { name: "java / com", expanded: true })).toHaveAccessibleDescription("Contains changed files");
  expect(await sidebar.findByRole("button", { name: "Removed.java" })).toHaveAccessibleDescription("Deleted");
});

it("opens definitions from a modifier-click, displays dependency source and restores each caller on Back", async () => {
  const project = { id: "definitions", key: "definitions", name: "Definitions", git: "folder", baseline: null } as const;
  const main = "\n\nconst value = helper();\n";
  const helper = "function helper() {\n  return remote();\n}";
  const dependency = "export function remote() { return 1; }";
  const definition = vi.fn((_: string, input: CodeDefinitionRequest): Promise<CodeDefinitionResult> => {
    return Promise.resolve({ state: "resolved", targets: [input.origin.kind === "workspace" && input.origin.path === "main.ts"
      ? { path: "helper.ts", position: { line: 1, character: 9 } }
      : { path: "/dependencies/remote.ts", sourceId: "remote-id", position: { line: 0, character: 16 } },
    ] });
  });
  const definitionSource = vi.fn(() => Promise.resolve(dependency));
  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [{ name: "main.ts", path: "main.ts", directory: false }], limited: false }),
    file: (_, path) => Promise.resolve({ before: null, after: { state: "text", text: path === "main.ts" ? main : helper }, evidence: null, indexOnly: false }),
    definition,
    definitionSource,
  });
  fireEvent.click(await screen.findByRole("button", { name: "main.ts" }));
  const caller = await screen.findByRole("textbox", { name: "main.ts" });
  const position = vi.spyOn(EditorView.prototype, "posAndSideAtCoords").mockReturnValue({ pos: main.indexOf("helper"), assoc: 1 });
  const isMac = vi.spyOn(Navigator.prototype, "platform", "get").mockReturnValue("MacIntel");
  const line = caller.querySelectorAll(".cm-line")[2];
  try {
    fireEvent.mouseMove(line, { clientX: 1, clientY: 1 });
    expect(caller.querySelector(".cm-definition-link")).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(caller.querySelector(".cm-definition-link")).toHaveTextContent("helper");
    expect(definition).not.toHaveBeenCalled();
    fireEvent.keyUp(window, { key: "Meta" });
    expect(caller.querySelector(".cm-definition-link")).not.toBeInTheDocument();
    fireEvent.mouseMove(line, { metaKey: true, clientX: 1, clientY: 1 });
    expect(caller.querySelector(".cm-definition-link")).toHaveTextContent("helper");
    fireEvent.mouseLeave(caller);
    expect(caller.querySelector(".cm-definition-link")).not.toBeInTheDocument();
    fireEvent.mouseDown(line, { metaKey: true, button: 0, clientX: 1, clientY: 1 });
  } finally {
    position.mockRestore();
    isMac.mockRestore();
  }
  const helperSource = await screen.findByRole("textbox", { name: "helper.ts" });
  expect(screen.queryByRole("dialog", { name: "Choose a definition" })).not.toBeInTheDocument();
  expect(definition).toHaveBeenLastCalledWith(project.id, expect.objectContaining({
    origin: { kind: "workspace", path: "main.ts" }, position: { line: 2, character: 14 }, enable: false,
  }));
  expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 2, Col 10");
  fireEvent.keyDown(helperSource, { key: "F12" });
  expect(await screen.findByRole("textbox", { name: "/dependencies/remote.ts" })).toHaveTextContent(dependency);
  expect(definitionSource).toHaveBeenCalledWith(project.id, "remote-id");
  expect(screen.getByText("Dependency source · Read only")).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "Back to previous location" }));
  await screen.findByRole("textbox", { name: "helper.ts" });
  expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 2, Col 10");
  fireEvent.click(screen.getByRole("button", { name: "Back to previous location" }));
  await screen.findByRole("textbox", { name: "main.ts" });
  expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 3, Col 15");
  expect(screen.queryByRole("button", { name: "Back to previous location" })).not.toBeInTheDocument();
});

it("uses Java definition lookup with external language tools disabled", async () => {
  const project = { id: "local-java", key: "local-java", name: "Java", git: "folder", baseline: null } as const;
  const definition = vi.fn((): Promise<CodeDefinitionResult> => Promise.resolve({
    state: "resolved", targets: [{ path: "Service.java", position: { line: 0, character: 6 } }],
  }));
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [{ name: "Main.java", path: "Main.java", directory: false }], limited: false }),
    file: (_, path) => Promise.resolve({ before: null, after: { state: "text", text: path === "Main.java" ? "Service service;" : "class Service {}" }, evidence: null, indexOnly: false }),
    definition,
  };
  render(<QueryClientProvider client={new QueryClient()}>
    <CodeReviewWorkspace api={api} sidebarId="project-sidebar" sidebarOpen setSidebarOpen={vi.fn()}
      outlineId="code-outline" outlineOpen={false} allowDefinitions={false} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Main.java" }));
  const source = await screen.findByRole("textbox", { name: "Main.java" });
  fireEvent.keyDown(source, { key: "F12" });
  expect(await screen.findByRole("textbox", { name: "Service.java" })).toBeInTheDocument();
  expect(definition).toHaveBeenCalledExactlyOnceWith(project.id, expect.objectContaining({ enable: false }));
  expect(screen.queryByRole("dialog", { name: "Choose a definition" })).not.toBeInTheDocument();
});

it("distinguishes same-name definition targets and lets keyboard users navigate and dismiss the picker", async () => {
  const project = { id: "choose-definition", key: "choose-definition", name: "Definitions", git: "folder", baseline: null } as const;
  const source = "src/main/java/com/example/notifications/Service.java";
  const test = "src/test/java/com/example/notifications/Service.java";
  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [{ name: "Main.java", path: "Main.java", directory: false }], limited: false }),
    file: (_, path) => Promise.resolve({ before: null, after: { state: "text", text: path === "Main.java" ? "Service service;" : "class Service {}" }, evidence: null, indexOnly: false }),
    definition: () => Promise.resolve({ state: "resolved", targets: [
      { path: source, position: { line: 0, character: 6 } },
      { path: test, position: { line: 0, character: 8 } },
    ] }),
  });
  fireEvent.click(await screen.findByRole("button", { name: "Main.java" }));
  const editor = await screen.findByRole("textbox", { name: "Main.java" });
  editor.focus();
  fireEvent.keyDown(editor, { key: "F12" });
  const picker = await screen.findByRole("dialog", { name: "Choose a definition" });
  const first = within(picker).getByRole("button", { name: "Service.java", description: /src\/main.*Ln 1, Col 7/ });
  const second = within(picker).getByRole("button", { name: "Service.java", description: /src\/test.*Ln 1, Col 9/ });
  expect(first).toHaveFocus();
  expect(second).toHaveAttribute("title", test);
  fireEvent.keyDown(first, { key: "ArrowDown", isComposing: true });
  expect(first).toHaveFocus();
  fireEvent.keyDown(first, { key: "ArrowDown" });
  expect(second).toHaveFocus();
  expect(first.tabIndex).toBe(-1);
  expect(second.tabIndex).toBe(0);
  fireEvent.keyDown(second, { key: "Home" });
  expect(first).toHaveFocus();
  fireEvent.keyDown(first, { key: "End" });
  expect(second).toHaveFocus();
  fireEvent.keyDown(second, { key: "Escape" });
  expect(picker).not.toBeInTheDocument();
  expect(editor).toHaveFocus();

  fireEvent.keyDown(editor, { key: "F12" });
  fireEvent.click(await screen.findByRole("button", { name: "Service.java", description: /src\/test/ }));
  expect(await screen.findByRole("textbox", { name: test })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 1, Col 9");
});

it("highlights only the current file's resolved symbol and clears marks while finding text", async () => {
  const project = { id: "references", key: "references", name: "References", git: "folder", baseline: null } as const;
  const path = "main.go";
  const text = "package main\nfunc sum(value int) int { return value + value }\nfunc other(value int) int { return value }";
  const ranges = [9, 33, 41].map((character) => ({
    start: { line: 1, character }, end: { line: 1, character: character + 5 },
  }));
  let finish: ((ranges: CodeDocumentHighlightRange[]) => void) | undefined;
  const documentHighlights = vi.fn()
    .mockResolvedValueOnce(ranges)
    .mockImplementationOnce(() => new Promise<CodeDocumentHighlightRange[]>((resolve) => { finish = resolve; }));
  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [{ name: path, path, directory: false }], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "text", text }, evidence: null, indexOnly: false }),
    documentHighlights,
  });
  fireEvent.click(await screen.findByRole("button", { name: path }));
  const source = await screen.findByRole("textbox", { name: path });
  const editor = EditorView.findFromDOM(source)!;
  const select = (line: number, value: string) => {
    const row = editor.state.doc.line(line);
    const anchor = row.from + row.text.indexOf(value);
    act(() => editor.dispatch({ selection: { anchor, head: anchor + value.length } }));
  };
  const marks = () => Array.from(source.querySelectorAll(".cm-code-reference"));
  select(2, "value");
  await waitFor(() => expect(marks().map((mark) => mark.textContent)).toEqual(["value", "value", "value"]));
  expect(source.querySelectorAll(".cm-line")[2].querySelector(".cm-code-reference")).toBeNull();
  expect(documentHighlights).toHaveBeenCalledWith(project.id, {
    origin: { kind: "workspace", path }, position: { line: 1, character: 9 }, text,
  });

  select(3, "value");
  expect(marks()).toHaveLength(0);
  await waitFor(() => expect(documentHighlights).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole("button", { name: "Find" }));
  await act(() => {
    finish?.(ranges);
    return Promise.resolve();
  });
  expect(marks()).toHaveLength(0);
});

it("uses the controlled outline panel to locate a nested symbol in Source", async () => {
  const project = { id: "outline", key: "outline", name: "Review project", git: "ready", baseline: "abc123" } as const;
  const path = "report.go";
  const text = "package main\ntype Report struct{}\nfunc (Report) summarize() {}";
  let enabled = false;
  const documentOutline = vi.fn((_: string, input: CodeDocumentOutlineRequest): Promise<CodeDocumentOutlineResult> => {
    if (input.enable) {
      enabled = true;
      return Promise.resolve({ state: "serverFailed", command: "gopls" });
    }
    if (!enabled) return Promise.resolve({ state: "disabled" });
    return Promise.resolve({ state: "ready", symbols: [{ name: "Report", kind: 23, position: { line: 1, character: 5 },
      children: [{ name: "summarize", kind: 6, position: { line: 2, character: 14 }, children: [] }] }] });
  });
  const layout = renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [{ path, previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "first" }], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: () => Promise.resolve({ before: { state: "text", text: "package main" }, after: { state: "text", text }, evidence: "first", indexOnly: false }),
    documentOutline,
  });

  const source = await screen.findByRole("textbox", { name: path });
  expect(getComputedStyle(source.closest(".cm-scroller")!).cursor).toBe("text");
  expect(screen.queryByRole("complementary", { name: "Outline" })).not.toBeInTheDocument();
  expect(documentOutline).not.toHaveBeenCalled();
  layout.openOutline(true);
  const panel = within(await screen.findByRole("complementary", { name: "Outline" }));
  fireEvent.click(await panel.findByRole("button", { name: "Enable language services" }));
  await waitFor(() => expect(documentOutline).toHaveBeenCalledWith(project.id, { origin: { kind: "workspace", path }, text, enable: true }));
  expect(await panel.findByText(/Check that gopls can run/)).toBeVisible();
  fireEvent.click(panel.getByRole("button", { name: "Retry outline" }));
  fireEvent.click(await panel.findByRole("button", { name: "Collapse Report" }));
  expect(panel.queryByRole("button", { name: "summarize" })).not.toBeInTheDocument();
  fireEvent.click(panel.getByRole("button", { name: "Expand Report" }));
  fireEvent.click(panel.getByRole("button", { name: "summarize" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 3, Col 15"));
  expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
  layout.openOutline(false);
  expect(screen.queryByRole("complementary", { name: "Outline" })).not.toBeInTheDocument();
});

it("exposes copy path, copy relative path, cut, rename, and delete in Files and Changes context menus", async () => {
  const project = { id: "menu-ops", key: "menu-ops", name: "Ops project", git: "ready", baseline: "abc123" } as const;
  const entryAbsolutePath = vi.fn((_: string, path: string) => Promise.resolve(`/workspace/ops/${path}`));
  const renameEntry = vi.fn((_: string, _path: string, newName: string) => Promise.resolve(`src/${newName}`));
  const deleteEntry = vi.fn(() => Promise.resolve());
  const moveEntry = vi.fn((_: string, source: string, target: string) => Promise.resolve(`${target}/${source.split("/").pop()}`));
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({
      files: [{ path: "src/app.ts", previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "v1" }],
      limited: false,
    }),
    directory: (_, path) => Promise.resolve({
      entries: path === ""
        ? [
            { name: "src", path: "src", directory: true },
            { name: "archive", path: "archive", directory: true },
          ]
        : path === "src"
          ? [{ name: "app.ts", path: "src/app.ts", directory: false }]
          : [],
      limited: false,
    }),
    file: () => Promise.resolve({ before: { state: "text", text: "a" }, after: { state: "text", text: "b" }, evidence: "v1", indexOnly: false }),
    entryAbsolutePath,
    renameEntry,
    deleteEntry,
    moveEntry,
  });

  // Changes context menu: Copy Path + Copy Relative Path + Cut + Rename + Delete
  const changeRow = await screen.findByRole("button", { name: /app\.ts.*Modified/ });
  fireEvent.contextMenu(changeRow);
  const changesMenu = within(await screen.findByRole("menu"));
  expect(changesMenu.getByRole("menuitem", { name: "Copy Path" })).toBeVisible();
  expect(changesMenu.getByRole("menuitem", { name: "Copy Relative Path" })).toBeVisible();
  expect(changesMenu.getByRole("menuitem", { name: "Cut" })).toBeVisible();
  expect(changesMenu.getByRole("menuitem", { name: "Rename…" })).toBeVisible();
  expect(changesMenu.getByRole("menuitem", { name: "Delete" })).toBeVisible();
  fireEvent.click(changesMenu.getByRole("menuitem", { name: "Copy Path" }));
  await waitFor(() => expect(entryAbsolutePath).toHaveBeenCalledWith(project.id, "src/app.ts"));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("/workspace/ops/src/app.ts"));

  // Switch to Files and test Cut -> Paste into folder, Rename, and Delete
  fireEvent.click(projectNavigator().getByRole("button", { name: "Files" }));
  const filesSidebar = within(await screen.findByRole("complementary", { name: "Project files" }));
  fireEvent.click(await filesSidebar.findByRole("button", { name: "src" }));
  const fileBtn = await filesSidebar.findByRole("button", { name: "app.ts" });

  fireEvent.contextMenu(fileBtn);
  fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Cut" }));
  fireEvent.contextMenu(filesSidebar.getByRole("button", { name: "archive" }));
  fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Paste" }));
  await waitFor(() => expect(moveEntry).toHaveBeenCalledWith(project.id, "src/app.ts", "archive"));

  fireEvent.contextMenu(fileBtn);
  fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Rename…" }));
  const renameInput = await filesSidebar.findByRole<HTMLInputElement>("textbox", { name: "Rename" });
  expect(screen.queryByRole("dialog", { name: "Rename" })).not.toBeInTheDocument();
  expect(renameInput).toHaveFocus();
  expect(renameInput).toHaveValue("app.ts");
  expect(renameInput.selectionStart).toBe(0);
  expect(renameInput.selectionEnd).toBe("app.ts".length);
  renameEntry.mockRejectedValueOnce("codeReviewEntryExists");
  fireEvent.change(renameInput, { target: { value: "existing.ts" } });
  fireEvent.keyDown(renameInput, { key: "Enter" });
  expect(await filesSidebar.findByRole("alert")).toHaveTextContent("A file or folder with this name already exists.");
  expect(renameInput).toHaveFocus();
  fireEvent.change(renameInput, { target: { value: "main.ts" } });
  fireEvent.keyDown(renameInput, { key: "Enter" });
  await waitFor(() => expect(renameEntry).toHaveBeenCalledWith(project.id, "src/app.ts", "main.ts"));
  await waitFor(() => expect(filesSidebar.queryByRole("textbox", { name: "Rename" })).not.toBeInTheDocument());

  fireEvent.contextMenu(await filesSidebar.findByRole("button", { name: "app.ts" }));
  fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Delete" }));
  const deleteDialog = within(await screen.findByRole("dialog", { name: "Delete Item" }));
  fireEvent.click(deleteDialog.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(deleteEntry).toHaveBeenCalledWith(project.id, "src/app.ts"));
});

function treeDrag(source: Element) {
  const point = { pointerId: 1, clientX: 40, clientY: 60 };
  const hit = (target: Element) => Object.defineProperty(document, "elementFromPoint", {
    configurable: true, value: () => target,
  });
  fireEvent.pointerDown(source, { pointerId: 1, button: 0, clientX: 10, clientY: 10 });
  return {
    over(target: Element) {
      hit(target);
      fireEvent.pointerMove(target, point);
    },
    drop(target: Element) {
      hit(target);
      fireEvent.pointerUp(target, point);
    },
    end: () => fireEvent.keyDown(window, { key: "Escape" }),
  };
}

it("moves the tree tab stop across nested rows and keeps one keyboard entry point after collapse", async () => {
  const project = { id: "keys", key: "keys", name: "Keys", git: "folder", baseline: null } as const;
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes: vi.fn(), file: vi.fn(),
    directory: (_, path) => Promise.resolve({ limited: false, entries: path ? [
      { name: "nested", path: "src/nested", directory: false },
    ] : [
      { name: "src", path: "src", directory: true },
      { name: "end", path: "end", directory: false },
    ] }),
  });
  const tree = await screen.findByRole("tree", { name: "Files" });
  const src = within(tree).getByTitle("src");
  const end = within(tree).getByTitle("end");
  fireEvent.click(src);
  const child = await within(tree).findByTitle("src/nested");
  const step = (from: HTMLElement, key: string, to: HTMLElement) => {
    fireEvent.keyDown(from, { key });
    expect(to).toHaveFocus();
    expect([...tree.querySelectorAll('button[tabindex="0"]')]).toEqual([to]);
  };
  step(src, "ArrowDown", child);
  step(child, "End", end);
  step(end, "ArrowUp", child);
  step(child, "Home", src);
  step(src, "ArrowRight", child);
  step(child, "ArrowLeft", src);
  fireEvent.keyDown(src, { key: "ArrowLeft" });
  expect(child).not.toBeInTheDocument();
  step(src, "ArrowDown", end);
});

it("coalesces pointer samples per frame and resolves a fast drop at the release point", async ({ onTestFinished }) => {
  const project = { id: "frames", key: "frames", name: "Frames", git: "folder", baseline: null } as const;
  const moveEntry = vi.fn<NonNullable<CodeReviewPlatform["moveEntry"]>>().mockRejectedValue("codeReviewEntryExists");
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes: vi.fn(), file: vi.fn(), moveEntry,
    directory: () => Promise.resolve({ limited: false, entries: [
      { name: "one", path: "one", directory: true },
      { name: "two", path: "two", directory: true },
      { name: "a", path: "a", directory: false },
    ] }),
  });
  const tree = within(await screen.findByRole("tree", { name: "Files" }));
  const source = tree.getByTitle("a");
  const one = tree.getByTitle("one");
  const two = tree.getByTitle("two");
  const hit = vi.fn((x: number) => x < 150 ? one : two);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  onTestFinished(() => { Reflect.deleteProperty(document, "elementFromPoint"); });
  treeDrag(source);
  for (let i = 0; i < 120; i++) fireEvent.pointerMove(source, { pointerId: 1, clientX: 20 + i, clientY: 40 });
  await waitFor(() => expect(one).toHaveAttribute("data-tree-drop-active"));
  expect(hit).toHaveBeenCalledExactlyOnceWith(139, 40);
  fireEvent.pointerMove(source, { pointerId: 1, clientX: 145, clientY: 40 });
  fireEvent.pointerUp(source, { pointerId: 1, clientX: 155, clientY: 40 });
  expect(moveEntry).toHaveBeenCalledExactlyOnceWith(project.id, "a", "two");
  expect(await screen.findByText("A file or folder with this name already exists.")).toBeVisible();
  expect(one).not.toHaveAttribute("data-tree-drop-active");
  expect(document.querySelector(".code-tree-move-ghost")).toBeNull();
});

it("shares one disk read between active editor refresh and conflict detection", async () => {
  const project = { id: "read-once", key: "read-once", name: "Read once", git: "folder", baseline: null } as const;
  let notify: ((event: CodeWorkspaceChangeEvent) => void) | undefined;
  const file = vi.fn<CodeReviewPlatform["file"]>().mockResolvedValue({
    before: null, after: { state: "text", text: "first" }, evidence: null, indexOnly: false, editVersion: "v1",
  });
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes: () => Promise.resolve({ files: [], limited: false }), file, saveEdit: vi.fn(),
    subscribeWorkspaceChanges: (listener) => { notify = listener; return Promise.resolve(() => { notify = undefined; }); },
    directory: () => Promise.resolve({ limited: false, entries: [{ name: "a.txt", path: "a.txt", directory: false }] }),
  });
  fireEvent.click(await screen.findByTitle("a.txt"));
  const editor = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "a.txt" }))!;
  act(() => editor.dispatch({ changes: { from: 5, insert: "!" } }));
  file.mockClear().mockResolvedValue({
    before: null, after: { state: "text", text: "external" }, evidence: null, indexOnly: false, editVersion: "v2",
  });
  act(() => notify?.({ projectId: project.id, dirtyFiles: ["a.txt"], dirtyDirs: [], overflow: false, gitChanged: false, worktreesChanged: false }));
  expect(await screen.findByRole("alert")).toHaveTextContent("changed on disk");
  expect(editor.state.doc.toString()).toBe("first!");
  expect(file).toHaveBeenCalledExactlyOnceWith(project.id, "a.txt", false);
});

it("tree drag moves an open file to a compact parent, follows its tab and moves it back to root", async ({ onTestFinished }) => {
  onTestFinished(() => { Reflect.deleteProperty(document, "elementFromPoint"); });
  const project = { id: "drag-file", key: "drag-file", name: "Drag", git: "folder", baseline: null } as const;
  let parent = "";
  const file = vi.fn<CodeReviewPlatform["file"]>().mockResolvedValue({
    before: null, after: { state: "text", text: "hello" }, evidence: null, indexOnly: false,
  });
  const moveEntry = vi.fn((_: string, _source: string, folder: string) => {
    parent = folder;
    return Promise.resolve(folder ? folder + "/a.js" : "a.js");
  });
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes: vi.fn(), file, moveEntry,
    directory: (_, path) => Promise.resolve({ limited: false, entries: [
      ...(path === "" ? [{ name: "docs", path: "docs", directory: true, compactSegments: parent ? [] : ["plans", "current"] }] : []),
      ...(parent === path ? [{ name: "a.js", path: parent ? parent + "/a.js" : "a.js", directory: false }] : []),
    ] }),
  });
  const tree = await screen.findByRole("tree", { name: "Files" });
  const source = within(tree).getByRole("button", { name: "a.js" });
  expect(source).toHaveAttribute("data-code-move-path", "a.js");
  fireEvent.click(source);
  await waitFor(() => expect(file).toHaveBeenCalledWith(project.id, "a.js", false));
  const docs = tree.querySelector('[data-code-folder-path="docs"]')!;
  const drag = treeDrag(source);
  drag.over(docs);
  await waitFor(() => expect(docs).toHaveAttribute("data-tree-drop-active"));
  drag.drop(docs);
  expect(moveEntry).toHaveBeenCalledWith(project.id, "a.js", "docs");
  await waitFor(() => expect(file).toHaveBeenCalledWith(project.id, "docs/a.js", false));
  const nested = await within(tree).findByTitle("docs/a.js");
  const list = tree.closest(".code-review-file-list")!;
  const back = treeDrag(nested);
  back.over(list);
  expect(list).toHaveAttribute("data-tree-can-root");
  back.drop(list);
  expect(moveEntry).toHaveBeenLastCalledWith(project.id, "docs/a.js", "");
  await within(tree).findByTitle("a.js");
  expect(list).not.toHaveAttribute("data-tree-can-root");
});

it("tree drag expands hovered folders and rejects self, descendants, files, no-ops and canceled drags", async ({ onTestFinished }) => {
  onTestFinished(() => { Reflect.deleteProperty(document, "elementFromPoint"); });
  const project = { id: "drag-folder", key: "drag-folder", name: "Drag", git: "folder", baseline: null } as const;
  const moveEntry = vi.fn<NonNullable<CodeReviewPlatform["moveEntry"]>>().mockRejectedValue("codeReviewEntryExists");
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes: vi.fn(), file: vi.fn(), moveEntry,
    directory: (_, path) => Promise.resolve({ limited: false, entries: path === "" ? [
      { name: "src", path: "src", directory: true, compactSegments: ["domain", "client"] },
      { name: "archive", path: "archive", directory: true },
      { name: "a.js", path: "a.js", directory: false },
    ] : path === "archive" ? [{ name: "nested", path: "archive/nested", directory: true }] : [] }),
  });
  const tree = await screen.findByRole("tree", { name: "Files" });
  const archive = within(tree).getByRole("button", { name: "archive" });
  const domain = tree.querySelector('[data-code-folder-path="src/domain"]')!;
  const row = within(tree).getByRole("button", { name: "src / domain / client" });
  for (const target of [row, domain, tree.querySelector('[data-code-folder-path="src"]')!, within(tree).getByTitle("a.js")]) {
    const invalid = treeDrag(domain);
    invalid.over(target);
    expect(target).not.toHaveAttribute("data-tree-drop-active");
    invalid.drop(target);
  }
  const canceled = treeDrag(domain);
  canceled.over(archive);
  canceled.end();
  expect(archive).not.toHaveAttribute("data-tree-drop-active");
  canceled.drop(archive);
  expect(moveEntry).not.toHaveBeenCalled();
  const drag = treeDrag(domain);
  drag.over(archive);
  const nested = await within(tree).findByTitle("archive/nested", {}, { timeout: 2000 });
  drag.over(nested);
  drag.drop(nested);
  expect(moveEntry).toHaveBeenCalledWith(project.id, "src/domain", "archive/nested");
  expect(await screen.findByText("A file or folder with this name already exists.")).toBeVisible();
  expect(domain).toBeVisible();
});

it("renames the chosen folder in a compact path inline and restores the row on Escape", async () => {
  const project = { id: "rename-folder", key: "rename-folder", name: "Rename folders", git: "folder", baseline: null } as const;
  let segment = "domain";
  const renameEntry = vi.fn<NonNullable<CodeReviewPlatform["renameEntry"]>>().mockImplementation((_, _path, name) => {
    segment = name;
    return Promise.resolve(`src/${name}`);
  });
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes: vi.fn(), file: vi.fn(), renameEntry,
    directory: (_, path) => Promise.resolve({
      entries: path === "" ? [{ name: "src", path: "src", directory: true, compactSegments: [segment, "client"] }]
        : path === "src" ? [{ name: segment, path: `src/${segment}`, directory: true, compactSegments: ["client"] }] : [],
      limited: false,
    }),
  });
  const tree = await screen.findByRole("tree", { name: "Files" });
  const findRenameInput = async () => {
    const row = within(tree).getByRole("button", { name: "src / domain / client" });
    fireEvent.contextMenu(row.querySelector('[data-code-folder-path="src/domain"]')!);
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
    return within(tree).findByRole("textbox", { name: "Rename" });
  };
  const input = await findRenameInput();
  expect(input).toHaveFocus();
  expect(input).toHaveValue("domain");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(renameEntry).not.toHaveBeenCalled();

  const cancelling = await findRenameInput();
  fireEvent.change(cancelling, { target: { value: "ignored" } });
  fireEvent.keyDown(cancelling, { key: "Escape" });
  expect(within(tree).getByRole("button", { name: "src / domain / client" })).toHaveFocus();
  expect(renameEntry).not.toHaveBeenCalled();

  const saving = await findRenameInput();
  fireEvent.change(saving, { target: { value: "services" } });
  fireEvent.keyDown(saving, { key: "Enter", isComposing: true });
  expect(renameEntry).not.toHaveBeenCalled();
  fireEvent.blur(saving);
  await waitFor(() => expect(renameEntry).toHaveBeenCalledExactlyOnceWith(project.id, "src/domain", "services"));
  expect(await within(tree).findByRole("button", { name: "src / services / client" })).toHaveFocus();
});

it("refreshes Files after a pending rename completes with the sidebar closed", async () => {
  const project = { id: "rename-pending", key: "rename-pending", name: "Rename pending", git: "folder", baseline: null } as const;
  let finishRename!: (path: string) => void;
  const operation = new Promise<string>((resolve) => { finishRename = resolve; });
  let name = "old.ts ";
  const renameEntry = vi.fn<NonNullable<CodeReviewPlatform["renameEntry"]>>(() => operation);
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), changes: vi.fn(), renameEntry,
    file: () => Promise.resolve({ before: null, after: { state: "text", text: "const value = 1;" }, evidence: null, indexOnly: false }),
    directory: () => Promise.resolve({
      entries: [name, "other.ts"].map((path) => ({ name: path, path, directory: false })), limited: false,
    }),
  });
  const tree = within(await screen.findByRole("tree", { name: "Files" }));
  const oldFile = tree.getByRole("button", { name: "old.ts" });
  fireEvent.doubleClick(oldFile);
  fireEvent.contextMenu(oldFile);
  fireEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
  const unchanged = tree.getByRole("textbox", { name: "Rename" });
  expect(unchanged).toHaveValue("old.ts ");
  fireEvent.blur(unchanged);
  expect(renameEntry).not.toHaveBeenCalled();
  fireEvent.contextMenu(tree.getByRole("button", { name: "old.ts" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
  const input = tree.getByRole("textbox", { name: "Rename" });
  fireEvent.change(input, { target: { value: "new.ts" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(renameEntry).toHaveBeenCalledExactlyOnceWith(project.id, "old.ts ", "new.ts"));

  fireEvent.doubleClick(tree.getByRole("button", { name: "other.ts" }));
  const filesToggle = projectNavigator().getByRole("button", { name: "Files" });
  fireEvent.click(filesToggle);
  expect(filesToggle).toHaveAttribute("aria-pressed", "false");
  name = "new.ts";
  await act(async () => {
    finishRename(name);
    await operation;
  });

  const tabs = within(screen.getByRole("navigation", { name: "Open files" }));
  await waitFor(() => expect(tabs.queryByRole("button", { name: "old.ts" })).not.toBeInTheDocument());
  expect(tabs.getByRole("button", { name: "other.ts" })).toHaveAttribute("aria-current", "true");
  expect(filesToggle).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(filesToggle);
  const reopened = within(await screen.findByRole("tree", { name: "Files" }));
  expect(await reopened.findByRole("button", { name: "new.ts" })).toBeVisible();
  expect(reopened.queryByRole("button", { name: "old.ts" })).not.toBeInTheDocument();
});

it("defaults Markdown preview on in Extensions and renders Preview | Source toggle when opening Markdown files", async () => {
  window.localStorage.removeItem("nodalstudio.code.markdownPreview");
  const project = { id: "md-proj", key: "md-proj", name: "Docs", git: "folder", baseline: null } as const;
  const mdText = "# CLAUDE.md\n\nThis file provides **guidance**.\n\n- [x] Ready";
  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({
      entries: [{ name: "CLAUDE.md", path: "CLAUDE.md", directory: false }],
      limited: false,
    }),
    file: () => Promise.resolve({
      before: null,
      after: { state: "text", text: mdText },
      evidence: null,
      indexOnly: false,
    }),
    extensions: {
      list: () => Promise.resolve([]),
      install: () => Promise.resolve(null),
      change: () => Promise.resolve(null),
      prepare: vi.fn(),
    },
  }, new QueryClient(), "full");

  fireEvent.click(await screen.findByRole("button", { name: "CLAUDE.md" }));
  const preview = await screen.findByRole("article", { name: "Preview" });
  expect(within(preview).getByRole("heading", { level: 1, name: "CLAUDE.md" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Preview" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "false");

  // Switch to Source
  fireEvent.click(screen.getByRole("button", { name: "Source" }));
  expect(await screen.findByRole("textbox", { name: "CLAUDE.md" })).toHaveTextContent("# CLAUDE.md");
  expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");

  // Switch back to Preview
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  expect(await screen.findByRole("article", { name: "Preview" })).toBeVisible();

  // Check Extensions panel shows Markdown Preview enabled by default and allows disabling it
  fireEvent.click(projectNavigator().getByRole("button", { name: "Extensions" }));
  const extSidebar = within(await screen.findByRole("complementary", { name: "Extensions" }));
  const markdownRow = extSidebar.getByText("Markdown Preview").closest("li")!;
  expect(markdownRow).toBeVisible();
  const toggleBtn = within(markdownRow).getByRole("button", { name: "Disable" });
  expect(toggleBtn).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(toggleBtn);
  expect(await screen.findByRole("textbox", { name: "CLAUDE.md" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Preview" })).not.toBeInTheDocument();
  window.localStorage.removeItem("nodalstudio.code.markdownPreview");
});

it("defaults YAML preview on in Extensions and renders OpenAPI Docs / YAML Tree / Source toggles", async () => {
  window.localStorage.removeItem("nodalstudio.code.yamlPreview");
  const project = { id: "yaml-proj", key: "yaml-proj", name: "Specs", git: "folder", baseline: null } as const;
  const yamlText = "openapi: 3.0.3\ninfo:\n  title: Agent API\n  version: 0.1.0\npaths:\n  /ping:\n    get:\n      operationId: system.ping\n      responses:\n        '200':\n          description: OK\n";
  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({
      entries: [{ name: "api.yaml", path: "api.yaml", directory: false }],
      limited: false,
    }),
    file: () => Promise.resolve({
      before: null,
      after: { state: "text", text: yamlText },
      evidence: null,
      indexOnly: false,
    }),
    extensions: {
      list: () => Promise.resolve([]),
      install: () => Promise.resolve(null),
      change: () => Promise.resolve(null),
      prepare: vi.fn(),
    },
  }, new QueryClient(), "full");

  fireEvent.click(await screen.findByRole("button", { name: "api.yaml" }));
  const preview = await screen.findByRole("article", { name: "Preview" });
  expect(within(preview).getByRole("heading", { level: 1, name: "Agent API" })).toBeVisible();
  expect(screen.getByRole("button", { name: "API Docs" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Preview" })).toHaveAttribute("aria-pressed", "true");

  // Switch between API Docs and YAML Tree inside Preview
  fireEvent.click(screen.getByRole("button", { name: "YAML Tree" }));
  expect(within(preview).getByText("3.0.3")).toBeVisible();

  // Switch to Source
  fireEvent.click(screen.getByRole("button", { name: "Source" }));
  expect(await screen.findByRole("textbox", { name: "api.yaml" })).toHaveTextContent("openapi: 3.0.3");

  // Switch back to Preview and disable YAML Preview in Extensions
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  expect(await screen.findByRole("article", { name: "Preview" })).toBeVisible();
  fireEvent.click(projectNavigator().getByRole("button", { name: "Extensions" }));
  const extSidebar = within(await screen.findByRole("complementary", { name: "Extensions" }));
  const yamlRow = extSidebar.getByText("YAML Preview").closest("li")!;
  expect(yamlRow).toBeVisible();
  fireEvent.click(within(yamlRow).getByRole("button", { name: "Disable" }));
  expect(await screen.findByRole("textbox", { name: "api.yaml" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Preview" })).not.toBeInTheDocument();
  window.localStorage.removeItem("nodalstudio.code.yamlPreview");
});

it("previews files in the Code canvas even when the source reader cannot decode them", async () => {
  const project = { id: "media-proj", key: "media-proj", name: "Assets", git: "folder", baseline: null } as const;
  const readMedia = vi.fn((_: string, path: string) => {
    if (path.endsWith(".png")) {
      return Promise.resolve({
        kind: "image" as const,
        mime: "image/png",
        size: 1024,
        dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      });
    }
    if (path.endsWith(".mp4")) return Promise.resolve({
      kind: "video" as const, mime: "video/mp4", size: 4, dataBase64: "AAAAAA==",
    });
    return Promise.resolve({
      kind: "pdf" as const,
      mime: "application/pdf",
      size: 2048,
      dataBase64: "JVBERi0xLjQK",
    });
  });

  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({
      entries: [
        { name: "amber.png", path: "amber.png", directory: false },
        { name: "spec.pdf", path: "spec.pdf", directory: false },
        { name: "text.pdf", path: "text.pdf", directory: false },
        { name: "wide.mp4", path: "wide.mp4", directory: false },
      ],
      limited: false,
    }),
    file: (_, path) => Promise.resolve({
      before: null,
      after: path === "text.pdf" ? { state: "text", text: "%PDF-1.4\n" }
        : { state: path.endsWith(".png") ? "tooLarge" : path.endsWith(".mp4") ? "encoding" : "binary" },
      evidence: null,
      indexOnly: false,
    }),
    readMedia,
  });

  fireEvent.click(await screen.findByRole("button", { name: "amber.png" }));
  const img = await screen.findByRole("img", { name: "amber.png" });
  expect(img).toBeVisible();
  expect(readMedia).toHaveBeenCalledWith(project.id, "amber.png");
  expect(screen.getByRole("button", { name: "Zoom in" })).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "spec.pdf" }));
  await waitFor(() => expect(readMedia).toHaveBeenCalledWith(project.id, "spec.pdf"));
  await waitFor(() => expect(document.querySelector('iframe[title="spec.pdf"]')).toBeInTheDocument());

  fireEvent.click(await screen.findByRole("button", { name: "text.pdf" }));
  await waitFor(() => expect(readMedia).toHaveBeenCalledWith(project.id, "text.pdf"));
  await waitFor(() => expect(document.querySelector('iframe[title="text.pdf"]')).toBeInTheDocument());

  fireEvent.click(await screen.findByRole("button", { name: "wide.mp4" }));
  await waitFor(() => expect(readMedia).toHaveBeenCalledWith(project.id, "wide.mp4"));
  await waitFor(() => expect(document.querySelector("video[controls]")).toBeInTheDocument());
});

it("auto-jumps to the first change in Source, shows inline hunk prev/next controls, and supports inline line comments", async () => {
  window.localStorage.removeItem("nodalstudio:code-review:line-comments:v1");
  const project = { id: "hunk-comment", key: "hunk-comment", name: "Review", git: "ready", baseline: "abc123" } as const;
  const before = [
    "line 1", "line 2", "line 3", "line 4", "line 5",
    "line 6", "line 7", "line 8", "line 9", "line 10",
  ].join("\n");
  const after = [
    "line 1", "line 2", "line 3", "line 4 changed", "line 5",
    "line 6", "line 7", "line 8", "line 9 changed", "line 10",
  ].join("\n");

  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({
      files: [{ path: "src/lib.rs", previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "rev1" }],
      limited: false,
    }),
    directory: () => Promise.resolve({
      entries: [{ name: "src/lib.rs", path: "src/lib.rs", directory: false }],
      limited: false,
    }),
    file: (_, _path, compare) => Promise.resolve({
      before: compare ? { state: "text", text: before } : null,
      after: { state: "text", text: after },
      evidence: compare ? "rev1" : null,
      indexOnly: false,
    }),
  });

  const diffReader = await screen.findByRole("textbox", { name: "src/lib.rs" });
  const diffView = EditorView.findFromDOM(diffReader)!;
  act(() => diffView.dispatch({ selection: { anchor: diffView.state.doc.line(4).from } }));
  expect(diffReader.querySelector(".cm-activeLine")).toHaveTextContent("line 4 changed");
  expect(diffView.dom.querySelector(".cm-lineNumbers .cm-activeLineGutter")).toHaveTextContent("4");
  fireEvent.keyDown(diffReader, { key: "ArrowLeft" });
  expect(diffReader.querySelector(".cm-activeLine")).toHaveTextContent("line 3");
  expect(diffView.dom.querySelector(".cm-lineNumbers .cm-activeLineGutter")).toHaveTextContent("3");

  // Source starts at the first change.
  fireEvent.click(screen.getByRole("button", { name: "Source" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 4, Col 1"));

  // Inline hunk navigation bars appear for both change blocks (1 / 2 and 2 / 2)
  await waitFor(() => expect(document.querySelectorAll(".cm-hunk-nav-bar")).toHaveLength(2));
  const hunkBars = document.querySelectorAll(".cm-hunk-nav-bar");
  expect(hunkBars[0]).toHaveTextContent("1 / 2");
  expect(hunkBars[1]).toHaveTextContent("2 / 2");
  fireEvent.click(within(hunkBars[0] as HTMLElement).getByRole("button", { name: "Next change (1/2)" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 9, Col 1"));

  // Colored file icon is rendered for .rs
  expect(document.querySelector(".code-file-icon")).toBeInTheDocument();

  // Click blue + gutter button on line 4, submit an inline comment, then delete it
  const trigger = await waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Add comment on line 4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  fireEvent.click(trigger);
  const input = await screen.findByPlaceholderText("Leave a comment");
  fireEvent.change(input, { target: { value: "Please verify error handling" } });
  fireEvent.click(screen.getByRole("button", { name: "Add Comment" }));
  expect(await screen.findByText("Please verify error handling")).toBeVisible();
  expect(screen.getByText("Line 4")).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(screen.queryByText("Please verify error handling")).not.toBeInTheDocument());
  window.localStorage.removeItem("nodalstudio:code-review:line-comments:v1");
});

it("aggregates inline comments and file review notes in the Comments & Reviews panel with jump-to-line and Markdown export", async () => {
  window.localStorage.removeItem("nodalstudio:code-review:line-comments:v1");
  const project = { id: "comments-agg", key: "comments-agg", name: "Agg", git: "ready", baseline: "abc123" } as const;
  window.localStorage.removeItem(`nodalstudio:code-review:${project.key}:src/app.ts`);
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const text = ["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;", "const e = 5;"].join("\n");

  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({
      files: [{ path: "src/app.ts", previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "rev1" }],
      limited: false,
    }),
    directory: () => Promise.resolve({
      entries: [{ name: "src/app.ts", path: "src/app.ts", directory: false }],
      limited: false,
    }),
    file: (_, _path, compare) => Promise.resolve({
      before: compare ? { state: "text", text: "const a = 0;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;" } : null,
      after: { state: "text", text },
      evidence: compare ? "rev1" : null,
      indexOnly: false,
    }),
  });

  // Add a file review note marked Needs Changes
  await screen.findByRole("textbox", { name: "src/app.ts" });
  fireEvent.click(screen.getByRole("button", { name: /Review note/ }));
  const noteDock = within(await screen.findByRole("complementary", { name: "Review note" }));
  fireEvent.change(noteDock.getByRole("textbox"), { target: { value: "Check initialization order" } });
  fireEvent.click(noteDock.getByRole("button", { name: /Needs Changes/i }));

  // Switch to Source and add an inline comment on line 4
  fireEvent.click(screen.getByRole("button", { name: "Source" }));
  const trigger = await waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Add comment on line 4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  fireEvent.click(trigger);
  fireEvent.change(await screen.findByPlaceholderText("Leave a comment"), { target: { value: "Rename d to total" } });
  fireEvent.click(screen.getByRole("button", { name: "Add Comment" }));
  expect(await screen.findByText("Rename d to total")).toBeVisible();

  // Activity bar shows Comments & Reviews (2)
  const commentsTab = await waitFor(() => projectNavigator().getByRole("button", { name: "Comments & Reviews (2)" }));
  fireEvent.click(commentsTab);

  const panel = within(await screen.findByRole("complementary", { name: "Comments & Reviews" }));
  expect(panel.getByText("Check initialization order")).toBeVisible();
  expect(panel.getByText("Rename d to total")).toBeVisible();
  expect(panel.getByText("L4")).toBeVisible();

  // Copy all as Markdown includes both review note and inline comment
  fireEvent.click(panel.getByRole("button", { name: "Copy all as Markdown" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("src/app.ts:4")));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("Check initialization order"));

  // Clicking the line comment jumps to line 4
  fireEvent.click(panel.getByText("Rename d to total"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 4, Col 1"));

  window.localStorage.removeItem("nodalstudio:code-review:line-comments:v1");
  window.localStorage.removeItem(`nodalstudio:code-review:${project.key}:src/app.ts`);
});

it("keeps branch review when opening Comments and only exports verified lines on that branch", async () => {
  const project = { id: "comments-context", key: "comments-context", name: "test", git: "ready", baseline: "head" } as const;
  const path = "app.ts";
  const file = { path, previousPath: null, kind: "modified" as const, staged: false, indexOnly: false, evidence: "ef" };
  const key = branchScopeKey(project.key, "main", "feature", "head");
  addLineComment(project.key, path, 1, "Local only", "worktree", { lineText: "local" });
  addLineComment(key, path, 1, "Branch only", "branch", { lineText: "moved" });
  addLineComment(JSON.stringify([project.key, "branch", "main"]), path, 1, "Legacy");
  const onSendAttachmentToAgent = vi.fn<NonNullable<Parameters<typeof CodeReviewWorkspace>[0]["onSendAttachmentToAgent"]>>();
  let text = "intro\nmoved";
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project), choose: vi.fn(), directory: vi.fn(),
    changes: () => Promise.resolve({ files: [file], limited: false, unstaged: [file], staged: [],
      git: { branch: "feature", baseline: "head", head: "head", baselineChanged: false, indexRevision: "rev", worktrees: [] },
      branchChanges: { base: "base", head: "head", target: "main", files: [file], limited: false } }),
    file: () => Promise.resolve({ before: { state: "text", text: "" }, after: { state: "text", text: "local" }, indexOnly: false, evidence: "ef" }),
    branchFile: () => Promise.resolve({ before: { state: "text", text: "" }, after: { state: "text", text }, indexOnly: false, evidence: "ef" }),
  };
  render(<QueryClientProvider client={new QueryClient()}>
    <CodeReviewWorkspace api={api} sidebarId="sidebar" sidebarOpen setSidebarOpen={vi.fn()}
      outlineId="outline" outlineOpen={false} onSendAttachmentToAgent={onSendAttachmentToAgent} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: /Against main/ }));
  await screen.findByText("Branch only");
  fireEvent.click(projectNavigator().getByRole("button", { name: /Comments & Reviews/ }));
  const panel = within(await screen.findByRole("complementary", { name: "Comments & Reviews" }));
  expect(panel.getByText("Branch only")).toBeVisible();
  expect(panel.queryByText("Local only")).toBeNull();
  expect(panel.getByText(/Legacy/)).toBeInTheDocument();
  fireEvent.click(panel.getByText("Branch only"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 2, Col 1"));
  fireEvent.click(panel.getByRole("button", { name: "Send to Agent to Fix" }));
  await waitFor(() => expect(onSendAttachmentToAgent).toHaveBeenCalledTimes(1));
  expect(onSendAttachmentToAgent.mock.calls[0][0].attachment.excerpt).toContain("app.ts:2");
  expect(onSendAttachmentToAgent.mock.calls[0][0].attachment.excerpt).not.toContain("Legacy");
  text = "moved\nother\nmoved";
  fireEvent.click(panel.getByRole("button", { name: "Send to Agent to Fix" }));
  await panel.findByRole("alert");
  expect(onSendAttachmentToAgent).toHaveBeenCalledTimes(1);
  fireEvent.click(projectNavigator().getByRole("button", { name: /Changes/ }));
  expect(screen.getByRole("button", { name: /Against main/ })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Go to line" })).toHaveTextContent("Ln 2, Col 1");
});

it("auto-archives worktree review notes and line comments after commit and allows viewing or reopening them under Archived", async () => {
  window.localStorage.removeItem("nodalstudio:code-review:line-comments:v1");
  const project = { id: "commit-archive", key: "commit-archive", name: "Archive", git: "ready", baseline: "def456" } as const;
  window.localStorage.setItem(
    `nodalstudio:code-review:${project.key}:src/committed.ts`,
    JSON.stringify([{
      evidence: "rev-old",
      status: "needsChanges",
      note: "Fix edge case before commit",
      at: "2026-12-01T00:00:00.000Z",
    }]),
  );
  window.localStorage.setItem(
    "nodalstudio:code-review:line-comments:v1",
    JSON.stringify({
      [project.key]: {
        "src/committed.ts": [{
          id: "c-1",
          line: 2,
          text: "Remove debug log",
          createdAt: "2026-12-01T00:00:00.000Z",
          scope: "worktree",
          status: "open",
        }],
      },
    }),
  );

  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({
      files: [],
      limited: false,
      git: {
        head: "def456",
        baseline: "abc123",
        branch: "main",
        baselineChanged: false,
        indexRevision: "idx-1",
        staged: [],
        unstaged: [],
        previous: [],
      },
    }),
    directory: () => Promise.resolve({
      entries: [{ name: "src/committed.ts", path: "src/committed.ts", directory: false }],
      limited: false,
    }),
    file: () => Promise.resolve({
      before: null,
      after: { state: "text", text: "export const ok = true;\n" },
      evidence: null,
      indexOnly: false,
    }),
  });

  // Activity bar badge drops to 0 (no "(2)" count label) after clean worktree auto-archives both items.
  const commentsTab = await waitFor(() => projectNavigator().getByRole("button", { name: "Comments & Reviews" }));
  expect(projectNavigator().queryByRole("button", { name: /Comments & Reviews \(/ })).not.toBeInTheDocument();

  // Opening the panel shows Archived (2), and clicking it reveals both committed items.
  fireEvent.click(commentsTab);
  const panel = within(await screen.findByRole("complementary", { name: "Comments & Reviews" }));
  const archivedChip = await panel.findByRole("button", { name: "Archived (2)" });
  fireEvent.click(archivedChip);
  expect(await panel.findByText("Fix edge case before commit")).toBeVisible();
  expect(panel.getByText("Remove debug log")).toBeVisible();
  expect(panel.getAllByText("Committed")).toHaveLength(2);

  // Reopening an archived comment restores the active count badge to (1).
  const reopenButtons = panel.getAllByRole("button", { name: "Reopen" });
  fireEvent.click(reopenButtons[0]);
  await waitFor(() => expect(projectNavigator().getByRole("button", { name: "Comments & Reviews (1)" })).toBeInTheDocument());

  window.localStorage.removeItem("nodalstudio:code-review:line-comments:v1");
  window.localStorage.removeItem(`nodalstudio:code-review:${project.key}:src/committed.ts`);
});

it("routes native workspace change events to targeted directories, open files, and Changes without polling", async () => {
  const project = { id: "watcher-proj", key: "watcher-proj", name: "Watcher demo", git: "ready", baseline: "abc1234567" } as const;
  let listener: ((event: CodeWorkspaceChangeEvent) => void) | undefined;
  const subscribeWorkspaceChanges = vi.fn<NonNullable<CodeReviewPlatform["subscribeWorkspaceChanges"]>>((cb) => {
    listener = cb;
    return Promise.resolve(() => { listener = undefined; });
  });
  let docsEntries = [{ name: "readme.md", path: "docs/readme.md", directory: false }];
  let otherEntries = [{ name: "keep.ts", path: "other/keep.ts", directory: false }];
  let fileVersion = "# Stable heading\n\nv1";
  let worktreeCount = 1;
  const directory = vi.fn<CodeReviewPlatform["directory"]>((_, path) => {
    if (path === "") {
      return Promise.resolve({
        entries: [
          { name: "docs", path: "docs", directory: true },
          { name: "other", path: "other", directory: true },
        ],
        limited: false,
      });
    }
    if (path === "docs") return Promise.resolve({ entries: docsEntries, limited: false });
    if (path === "other") return Promise.resolve({ entries: otherEntries, limited: false });
    return Promise.resolve({ entries: [], limited: false });
  });
  const file = vi.fn<CodeReviewPlatform["file"]>(() => Promise.resolve({
    before: null,
    after: { state: "text", text: fileVersion },
    evidence: null,
    indexOnly: false,
  }));
  const changes = vi.fn<CodeReviewPlatform["changes"]>(() => Promise.resolve({
    files: [],
    staged: [],
    unstaged: [],
    limited: false,
    git: {
      branch: "main",
      head: "abc1234567",
      baseline: "abc1234567",
      indexRevision: `rev-${worktreeCount}`,
      baselineChanged: false,
      worktrees: worktreeCount === 1
        ? [{ name: "Watcher demo", path: "/repo", branch: "main", head: "abc1234567", primary: true, current: true }]
        : [
            { name: "Watcher demo", path: "/repo", branch: "main", head: "abc1234567", primary: true, current: true },
            { name: "feat-wt", path: "/repo/.worktrees/feat-wt", branch: "feat/live", head: "abc1234567", primary: false, current: false },
          ],
    },
  }));
  const gitRevision = vi.fn().mockResolvedValue("rev-1");

  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: vi.fn(),
    changes,
    directory,
    file,
    gitRevision,
    switchWorktree: vi.fn(),
    subscribeWorkspaceChanges,
  });

  // Comparison disclosure was removed; commit base lives in the Local Changes tooltip instead.
  const localBtn = await screen.findByRole("button", { name: /Local Changes/ });
  expect(localBtn).toHaveAttribute("title", expect.stringContaining("abc1234567"));
  expect(screen.queryByText("Uncommitted changes")).toBeNull();
  expect(subscribeWorkspaceChanges).toHaveBeenCalledTimes(1);

  // Switch to Files, expand both docs and other, and open docs/readme.md.
  fireEvent.click(projectNavigator().getByRole("button", { name: "Files" }));
  fireEvent.click(await screen.findByRole("button", { name: "docs" }));
  fireEvent.click(await screen.findByRole("button", { name: "readme.md" }));
  expect(await screen.findByText("v1")).not.toHaveAttribute("data-disk-update");
  fireEvent.click(screen.getByRole("button", { name: "other" }));
  await screen.findByRole("button", { name: "keep.ts" });

  directory.mockClear();
  file.mockClear();
  changes.mockClear();

  // 1) Content-only edit refreshes the edited file and Changes without touching directory queries.
  const timers = vi.spyOn(window, "setTimeout");
  try {
    fileVersion = "# Stable heading\n\nv2";
    act(() => {
      listener?.({
        projectId: project.id,
        overflow: false,
        dirtyDirs: [],
        dirtyFiles: ["docs/readme.md"],
        gitChanged: false,
        worktreesChanged: false,
      });
    });
    await waitFor(() => expect(file).toHaveBeenCalledWith(project.id, "docs/readme.md", false));
    expect(await screen.findByText("v2")).toHaveAttribute("data-disk-update");
    expect(screen.getByRole("heading", { name: "Stable heading" })).not.toHaveAttribute("data-disk-update");
    expect(screen.queryByText("readme.md was updated on disk.")).not.toBeInTheDocument();
    const expire = timers.mock.calls.find(([, delay]) => delay === 8_000)?.[0];
    expect(expire).toBeTypeOf("function");
    if (typeof expire === "function") act(() => { expire(); });
    expect(screen.getByText("v2")).not.toHaveAttribute("data-disk-update");
  } finally {
    timers.mockRestore();
  }
  await waitFor(() => expect(changes).toHaveBeenCalledTimes(1));
  expect(directory).not.toHaveBeenCalled();

  // 2) External copy into docs/ invalidates docs (and root), leaving sibling other/ untouched.
  docsEntries = [
    ...docsEntries,
    { name: "copied.md", path: "docs/copied.md", directory: false },
  ];
  otherEntries = [{ name: "should-not-reload.ts", path: "other/should-not-reload.ts", directory: false }];
  act(() => {
    listener?.({
      projectId: project.id,
      overflow: false,
      dirtyDirs: ["docs"],
      dirtyFiles: ["docs/copied.md"],
      gitChanged: false,
      worktreesChanged: false,
    });
  });
  expect(await screen.findByRole("button", { name: "copied.md" })).toBeVisible();
  expect(directory).toHaveBeenCalledWith(project.id, "docs", expect.anything());
  expect(directory).not.toHaveBeenCalledWith(project.id, "other", expect.anything());

  // 3) External `git worktree add` refreshes Changes so the virtual Worktrees section appears.
  fireEvent.click(projectNavigator().getByRole("button", { name: /^Changes/ }));
  expect(screen.queryByRole("region", { name: "Worktrees" })).toBeNull();
  worktreeCount = 2;
  act(() => {
    listener?.({
      projectId: project.id,
      overflow: false,
      dirtyDirs: [],
      dirtyFiles: [],
      gitChanged: true,
      worktreesChanged: true,
    });
  });
  const worktreesRegion = await screen.findByRole("region", { name: "Worktrees" });
  expect(within(worktreesRegion).getByRole("button", { name: /feat-wt.*feat\/live/ })).toBeVisible();
  expect(gitRevision).not.toHaveBeenCalled();
});

it("streams content search with options, collapsible file groups, multi-match highlights, and fuzzy Quick Open", async () => {
  const project = { id: "search-v2", key: "search-v2", name: "Search v2", git: "folder", baseline: null } as const;
  const streamSearchContent = vi.fn<NonNullable<CodeReviewPlatform["streamSearchContent"]>>(
    (_projectId, _query, options, onEvent) => {
      if (options.regex && _query === "[bad") {
        return Promise.reject(new Error("codeReviewInvalidRegex"));
      }
      if (_query === "cancelled-query") {
        return Promise.reject(new Error("codeReviewSearchCancelled"));
      }
      onEvent({
        kind: "batch",
        totalMatches: 2,
        files: [
          {
            path: "docs/plans/ios-task.md",
            matches: [
              {
                line: 13,
                character: 0,
                before: "read ",
                matched: "READ",
                after: " and READ",
                preview: "read READ and READ",
                ranges: [[5, 9], [14, 18]],
              },
              {
                line: 20,
                character: 0,
                before: "",
                matched: "READ",
                after: "ME.md",
                preview: "README.md",
                ranges: [[0, 4]],
              },
            ],
          },
        ],
      });
      onEvent({ kind: "done", limited: true, skipped: { tooLarge: 3, unreadable: 1 }, totalMatches: 2, totalFiles: 1 });
      return Promise.resolve();
    },
  );
  const paths = vi.fn<NonNullable<CodeReviewPlatform["paths"]>>().mockResolvedValue({
    paths: [
      "src/components/code-view/CodeReviewWorkspace.tsx",
      "src/utils/crawl.ts",
      "docs/plans/ios-task.md",
    ],
    limited: false,
  });

  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: vi.fn(),
    changes: vi.fn(),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "text", text: "hello" }, evidence: null, indexOnly: false }),
    paths,
    streamSearchContent,
  });

  await screen.findByRole("navigation", { name: "Project navigator" });
  fireEvent.click(projectNavigator().getByRole("button", { name: "Search" }));
  const field = await screen.findByRole("combobox", { name: "Project Content" });
  fireEvent.change(field, { target: { value: "READ" } });
  fireEvent.keyDown(field, { key: "Enter" });

  // File header displays filename, relative directory, match count badge, and supports collapsing.
  const fileGroupBtn = await screen.findByRole("button", { name: /ios-task\.md.*docs\/plans.*2/ });
  expect(fileGroupBtn).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText(/Skipped 3 files over 2 MiB/)).toBeVisible();
  const options = screen.getAllByRole("option");
  expect(options).toHaveLength(2);
  // First line renders multiple <mark> highlights from `ranges`.
  expect(options[0].querySelectorAll("mark")).toHaveLength(2);

  fireEvent.click(fileGroupBtn);
  expect(fileGroupBtn).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryAllByRole("option")).toHaveLength(0);
  fireEvent.click(fileGroupBtn);
  expect(screen.getAllByRole("option")).toHaveLength(2);

  // Toggle Match Case, Whole Word, Regex, and include/exclude filters.
  fireEvent.click(screen.getByRole("button", { name: "Match Case" }));
  fireEvent.click(screen.getByRole("button", { name: "Match Whole Word" }));
  const filterToggle = screen.getByRole("button", { name: "Toggle file filters" });
  fireEvent.click(filterToggle);
  fireEvent.change(screen.getByPlaceholderText("Files to include (e.g. *.ts, src/)"), { target: { value: "*.md" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(streamSearchContent).toHaveBeenLastCalledWith(
    project.id,
    "READ",
    expect.objectContaining({ caseSensitive: true, wholeWord: true, regex: false, include: "*.md" }),
    expect.any(Function),
  ));

  // Filter drawer can be collapsed even when a filter is active, keeping active styling on the toggle.
  fireEvent.click(filterToggle);
  expect(filterToggle).toHaveAttribute("aria-expanded", "false");
  expect(filterToggle).toHaveAttribute("data-active", "true");
  expect(screen.queryByPlaceholderText("Files to include (e.g. *.ts, src/)")).toBeNull();

  // Cancelled streaming searches are silently ignored without surfacing an error alert.
  fireEvent.change(field, { target: { value: "cancelled-query" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(streamSearchContent).toHaveBeenCalledWith(
    project.id,
    "cancelled-query",
    expect.anything(),
    expect.any(Function),
  ));
  const searchPane = field.closest<HTMLElement>(".code-content-pane");
  expect(searchPane).not.toBeNull();
  expect(within(searchPane!).queryByRole("alert")).toBeNull();

  // Invalid regex displays dedicated regex validation error.
  fireEvent.click(screen.getByRole("button", { name: "Use Regular Expression" }));
  fireEvent.change(field, { target: { value: "[bad" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(await screen.findByText("Invalid regular expression.")).toBeVisible();

  // Fuzzy Quick Open ranks camelCase initials ("crw" -> CodeReviewWorkspace.tsx) first with <mark> highlights.
  window.dispatchEvent(new Event("nodalstudio:code-quick-open"));
  const quickField = await screen.findByRole("combobox", { name: "Open File Quickly" });
  fireEvent.change(quickField, { target: { value: "crw" } });
  const fileOptions = await screen.findAllByRole("option");
  expect(fileOptions[0]).toHaveTextContent(/CodeReviewWorkspace\.tsx/);
  expect(fileOptions[0].querySelectorAll("mark").length).toBeGreaterThanOrEqual(3);
});

it("defers external file and Changes reloads while composing a review note", async () => {
  const project = { id: "note-guard", key: "note-guard", name: "Note guard", git: "ready", baseline: "abc1234567" } as const;
  let listener: ((event: CodeWorkspaceChangeEvent) => void) | undefined;
  const subscribeWorkspaceChanges = vi.fn<NonNullable<CodeReviewPlatform["subscribeWorkspaceChanges"]>>(
    (cb) => {
      listener = cb;
      return Promise.resolve(() => { listener = undefined; });
    },
  );
  const file = vi.fn<CodeReviewPlatform["file"]>(() => Promise.resolve({
    before: { state: "text", text: "const x = 1;" },
    after: { state: "text", text: "const x = 2;" },
    evidence: "rev-1",
    indexOnly: false,
  }));
  const changeEntry = {
    path: "src/app.ts",
    previousPath: null,
    kind: "modified" as const,
    staged: false,
    indexOnly: false,
    evidence: "rev-1",
  };
  const changes = vi.fn<CodeReviewPlatform["changes"]>(() => Promise.resolve({
    files: [changeEntry],
    staged: [],
    unstaged: [changeEntry],
    limited: false,
    git: {
      branch: "main",
      head: "abc1234567",
      baseline: "abc1234567",
      indexRevision: "rev-1",
      baselineChanged: false,
      worktrees: [{ name: "Note guard", path: "/repo", branch: "main", head: "abc1234567", primary: true, current: true }],
    },
  }));

  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: vi.fn(),
    changes,
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file,
    subscribeWorkspaceChanges,
  });

  await screen.findByRole("textbox", { name: "src/app.ts" });
  fireEvent.click(screen.getByRole("button", { name: /Review note/ }));
  const noteDock = within(await screen.findByRole("complementary", { name: "Review note" }));
  const noteBox = noteDock.getByRole("textbox");
  noteBox.focus();
  fireEvent.change(noteBox, { target: { value: "Unsaved draft comment" } });

  file.mockClear();
  changes.mockClear();

  act(() => {
    listener?.({
      projectId: project.id,
      overflow: false,
      dirtyDirs: [],
      dirtyFiles: ["src/app.ts"],
      gitChanged: true,
      worktreesChanged: false,
    });
  });

  expect(await screen.findByText("app.ts changed on disk while you are editing a note. Refresh when ready.")).toBeVisible();
  expect(file).not.toHaveBeenCalled();
  expect(changes).not.toHaveBeenCalled();
});

it("defaults to the first project on startup when none was opened before, remembers the last opened project, and falls back if unavailable", async () => {
  localStorage.removeItem("nodalstudio:code-review:last-project-id");
  const nodal: CodeSavedProject = { id: "nodal", name: "NodalStudio", path: "/workspace/NodalStudio", pinned: false };
  const harness: CodeSavedProject = { id: "harness", name: "opsique-mono-harness", path: "/workspace/opsique-mono-harness", pinned: false };
  const temp: CodeSavedProject = { id: "temp", name: "Temp", path: "/workspace/Temp", pinned: false };
  const saved = [temp, harness, nodal];
  const makeProject = (entry: CodeSavedProject): CodeReviewProject => ({
    id: `session-${entry.id}`,
    savedProjectId: entry.id,
    key: entry.id,
    name: entry.name,
    git: "folder",
    baseline: null,
  });

  const openFirstLaunch = vi.fn((id: string) => Promise.resolve(makeProject(saved.find((entry) => entry.id === id)!)));
  const firstLaunch = renderWorkspace({
    current: () => Promise.resolve(null),
    choose: () => Promise.resolve(null),
    projects: {
      list: () => Promise.resolve({ projects: saved, groups: [] }),
      editGroups: () => Promise.resolve(),
      open: openFirstLaunch,
      pin: () => Promise.resolve(),
      relocate: () => Promise.resolve(null),
      remove: () => Promise.resolve(null),
    },
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
  });

  await screen.findByRole("button", { name: /Switch project .* NodalStudio/ });
  expect(openFirstLaunch).toHaveBeenCalledWith("nodal");

  // Select Temp so it becomes the remembered last project.
  fireEvent.click(screen.getByRole("button", { name: "All Projects" }));
  fireEvent.click(await screen.findByRole("button", { name: "Temp" }));
  await screen.findByRole("button", { name: /Switch project .* Temp/ });
  expect(localStorage.getItem("nodalstudio:code-review:last-project-id")).toBe("temp");
  firstLaunch.unmount();

  // Reopen in a fresh app launch: should remember Temp.
  const openSecondLaunch = vi.fn((id: string) => Promise.resolve(makeProject(saved.find((entry) => entry.id === id)!)));
  const secondLaunch = renderWorkspace({
    current: () => Promise.resolve(null),
    choose: () => Promise.resolve(null),
    projects: {
      list: () => Promise.resolve({ projects: saved, groups: [] }),
      editGroups: () => Promise.resolve(),
      open: openSecondLaunch,
      pin: () => Promise.resolve(),
      relocate: () => Promise.resolve(null),
      remove: () => Promise.resolve(null),
    },
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
  });

  await screen.findByRole("button", { name: /Switch project .* Temp/ });
  expect(openSecondLaunch).toHaveBeenCalledWith("temp");
  secondLaunch.unmount();

  // If the remembered project becomes unavailable on disk, fall back to the first project.
  const openThirdLaunch = vi.fn((id: string) => (
    id === "temp"
      ? Promise.reject(new Error("codeReviewSavedProjectUnavailable"))
      : Promise.resolve(makeProject(saved.find((entry) => entry.id === id)!))
  ));
  renderWorkspace({
    current: () => Promise.resolve(null),
    choose: () => Promise.resolve(null),
    projects: {
      list: () => Promise.resolve({ projects: saved, groups: [] }),
      editGroups: () => Promise.resolve(),
      open: openThirdLaunch,
      pin: () => Promise.resolve(),
      relocate: () => Promise.resolve(null),
      remove: () => Promise.resolve(null),
    },
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
  });

  await screen.findByRole("button", { name: /Switch project .* NodalStudio/ });
  expect(openThirdLaunch).toHaveBeenNthCalledWith(1, "temp");
  expect(openThirdLaunch).toHaveBeenNthCalledWith(2, "nodal");
});

it("allows creating, editing, switching, searching, and closing temporary Cmd+N drafts when no projects exist", async () => {
  localStorage.removeItem("nodalstudio:code-review:last-project-id");
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(null),
    choose: () => Promise.resolve(null),
    projects: {
      list: () => Promise.resolve({ projects: [], groups: [] }),
      editGroups: () => Promise.resolve(),
      open: () => Promise.reject(new Error("unexpected open")),
      pin: () => Promise.resolve(),
      relocate: () => Promise.resolve(null),
      remove: () => Promise.resolve(null),
    },
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
  };
  const shortcut = (name: CodeShortcut) => {
    const event = new Event(codeShortcutEvent(name), { cancelable: true });
    act(() => { window.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  };

  const view = renderWorkspace(api);
  await screen.findByText("Add a local project folder.");

  // Cmd+N creates Untitled-1 and focuses the editor.
  shortcut("new-draft");
  const firstDraft = screen.getByRole("textbox", { name: "Untitled-1" });
  expect(firstDraft).toHaveFocus();
  const firstEditor = EditorView.findFromDOM(firstDraft)!;
  act(() => firstEditor.dispatch({ changes: { from: 0, insert: "const hello = 'scratch';" } }));

  // Cmd+F opens Find inside the active draft editor.
  act(() => { window.dispatchEvent(new Event("nodalstudio:code-find")); });
  expect(await screen.findByRole("searchbox", { name: "Find in file" })).toHaveFocus();
  fireEvent.keyDown(screen.getByRole("searchbox", { name: "Find in file" }), { key: "Escape" });

  // Clicking the + toolbar button creates Untitled-2.
  fireEvent.click(screen.getByRole("button", { name: "New code draft" }));
  const secondDraft = screen.getByRole("textbox", { name: "Untitled-2" });
  expect(secondDraft).toHaveFocus();
  const tabs = within(screen.getByRole("navigation", { name: "Open files" }));
  expect(tabs.getByRole("button", { name: "Untitled-2" })).toHaveAttribute("aria-current", "true");

  // Switching back to Untitled-1 preserves its text.
  shortcut("previous-tab");
  expect(tabs.getByRole("button", { name: "Untitled-1" })).toHaveAttribute("aria-current", "true");
  expect(screen.getByRole("textbox", { name: "Untitled-1" })).toHaveTextContent("const hello = 'scratch';");

  // Unmounting and remounting (e.g. switching workspace modes) preserves scratch drafts.
  view.unmount();
  renderWorkspace(api);
  expect(await screen.findByRole("textbox", { name: "Untitled-1" })).toHaveTextContent("const hello = 'scratch';");

  // Closing empty Untitled-2 closes immediately without confirmation; closing non-empty Untitled-1 prompts confirmation.
  const restoredTabs = within(screen.getByRole("navigation", { name: "Open files" }));
  fireEvent.click(restoredTabs.getByRole("button", { name: "Close Untitled-2" }));
  expect(restoredTabs.queryByRole("button", { name: "Untitled-2" })).toBeNull();

  shortcut("close-tab");
  const confirm = screen.getByRole("dialog", { name: "Discard unsaved drafts?" });
  fireEvent.click(within(confirm).getByRole("button", { name: "Discard and close" }));
  expect(restoredTabs.queryByRole("button", { name: "Untitled-1" })).toBeNull();
  expect(screen.getByText("Select a saved project or add a local folder.")).toBeVisible();
});

it("opens project content search popup on two quick Right Shift taps without false triggers", async () => {
  const project: CodeReviewProject = { id: "shift-search", key: "/repo/shift-search", name: "shift-search", git: "folder", baseline: null };
  renderWorkspace({
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    paths: () => Promise.resolve({ paths: ["src/app.ts"], limited: false }),
    changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ entries: [{ name: "src", path: "src", directory: true }], limited: false }),
    searchContent: () => Promise.resolve({ files: [], limited: false }),
    file: () => Promise.resolve({ before: null, after: { state: "text", text: "export const ok = true;\n" }, evidence: null, indexOnly: false }),
  });

  await screen.findByRole("treeitem", { name: "src" });

  const shiftKey = (type: "keydown" | "keyup", at: number, code = "ShiftRight") => {
    const event = new KeyboardEvent(type, { key: "Shift", code, shiftKey: type === "keydown", bubbles: true, cancelable: true });
    Object.defineProperty(event, "timeStamp", { value: at });
    fireEvent(window, event);
  };
  const tap = (at: number, code = "ShiftRight") => {
    shiftKey("keydown", at, code);
    shiftKey("keyup", at + 35, code);
  };

  // Left Shift twice does not trigger
  tap(10, "ShiftLeft");
  tap(120, "ShiftLeft");
  expect(screen.queryByRole("combobox", { name: "Project Content" })).toBeNull();

  // Long hold (> 240ms) + tap does not trigger
  shiftKey("keydown", 400);
  shiftKey("keyup", 720);
  tap(800);
  expect(screen.queryByRole("combobox", { name: "Project Content" })).toBeNull();

  // Typing an uppercase letter with Right Shift resets the sequence
  shiftKey("keydown", 950);
  fireEvent.keyDown(window, { key: "A", code: "KeyA", shiftKey: true });
  shiftKey("keyup", 1000);
  tap(1060);
  expect(screen.queryByRole("combobox", { name: "Project Content" })).toBeNull();

  // Pointer click between taps resets the sequence
  fireEvent.pointerDown(document.body);
  tap(1150);
  expect(screen.queryByRole("combobox", { name: "Project Content" })).toBeNull();

  // Slow interval (> 350ms) does not trigger, followed by a fast second tap DOES trigger
  tap(1600);
  expect(screen.queryByRole("combobox", { name: "Project Content" })).toBeNull();
  tap(1750);
  const contentInput = await screen.findByRole("combobox", { name: "Project Content" });
  expect(contentInput).toHaveFocus();

  // Dismiss and open in Files mode (Cmd+P), then Right Shift twice switches directly to Project Content
  fireEvent.keyDown(contentInput, { key: "Escape" });
  expect(screen.queryByRole("combobox", { name: "Project Content" })).toBeNull();

  act(() => { window.dispatchEvent(new Event("nodalstudio:code-quick-open")); });
  expect(await screen.findByRole("combobox", { name: "Open File Quickly" })).toHaveFocus();

  tap(2200);
  tap(2320);
  expect(await screen.findByRole("combobox", { name: "Project Content" })).toHaveFocus();
});

it("clicks a breadcrumb folder segment from Changes to open and expand that folder in Files", async () => {
  const project = { id: "crumb-nav", key: "crumb-nav", name: "Breadcrumb project", git: "ready", baseline: "abc123" } as const;
  const path = "apps/desktop/src/main.rs";
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    changes: () => Promise.resolve({
      limited: false,
      files: [{ path, previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "rs-1" }],
    }),
    paths: () => Promise.resolve({ limited: false, paths: [path] }),
    directory: (_, dirPath) => {
      if (dirPath === "") return Promise.resolve({ limited: false, entries: [{ name: "apps", path: "apps", directory: true }, { name: "README.md", path: "README.md", directory: false }] });
      if (dirPath === "apps") return Promise.resolve({ limited: false, entries: [{ name: "desktop", path: "apps/desktop", directory: true }, { name: "frontend", path: "apps/frontend", directory: true }] });
      if (dirPath === "apps/desktop") return Promise.resolve({ limited: false, entries: [{ name: "src", path: "apps/desktop/src", directory: true }, { name: "Cargo.toml", path: "apps/desktop/Cargo.toml", directory: false }] });
      if (dirPath === "apps/desktop/src") return Promise.resolve({ limited: false, entries: [{ name: "main.rs", path, directory: false }] });
      return Promise.resolve({ limited: false, entries: [] });
    },
    file: () => Promise.resolve({
      before: { state: "text", text: "fn main() {}" },
      after: { state: "text", text: "fn main() { println!(\"hi\"); }" },
      evidence: "rs-1",
      indexOnly: false,
    }),
  };
  renderWorkspace(api);
  expect(await screen.findByRole("textbox", { name: path })).toBeVisible();
  const breadcrumbs = screen.getByRole("navigation", { name: "File path" });
  const desktopCrumb = within(breadcrumbs).getByRole("button", { name: "desktop" });
  fireEvent.click(desktopCrumb);

  const filesSidebar = within(await screen.findByRole("complementary", { name: "Project files" }));
  const desktopRow = await filesSidebar.findByRole("button", { name: "desktop" });
  expect(desktopRow).toHaveAttribute("aria-expanded", "true");
  expect(await filesSidebar.findByRole("button", { name: "src" })).toBeVisible();

  const fileHeading = within(breadcrumbs).getByRole("heading", { level: 2, name: "main.rs" });
  const fileCrumb = within(fileHeading).getByRole("button", { name: "main.rs" });
  fireEvent.click(fileCrumb);
  expect(await filesSidebar.findByRole("button", { name: "main.rs" })).toHaveFocus();
});

it("shows branch switching and sync controls in the Files footer and consolidates Git sync controls in Changes", async () => {
  const project = { id: "git-ux", key: "git-ux", name: "Git UX", git: "ready", baseline: "abc1234" } as const;
  let activeBranch = "main";
  let branches = ["main", "feat/ui-polish"];
  const gitFetch = vi.fn().mockResolvedValue({ remote: "origin", branch: activeBranch, headSha: "abc1234", output: "" });
  const gitPull = vi.fn().mockResolvedValue({ remote: "origin", branch: activeBranch, headSha: "def5678", output: "" });
  const gitPush = vi.fn().mockResolvedValue({ remote: "origin", branch: activeBranch, headSha: "abc1234", output: "" });
  const gitSwitchBranch = vi.fn((_id: string, branch: string, create?: boolean) => {
    activeBranch = branch;
    if (create && !branches.includes(branch)) branches = [...branches, branch];
    return Promise.resolve({ branch, headSha: "abc1234" });
  });
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    directory: () => Promise.resolve({ limited: false, entries: [{ name: "README.md", path: "README.md", directory: false }] }),
    file: () => Promise.resolve({ before: { state: "text", text: "# old\n" }, after: { state: "text", text: "# new\n" }, evidence: "e1", indexOnly: false }),
    gitFetch,
    gitPull,
    gitPush,
    gitSwitchBranch,
    switchWorktree: vi.fn(),
    changes: () => Promise.resolve({
      limited: false,
      files: [{ path: "README.md", previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "e1" }],
      unstaged: [{ path: "README.md", previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "e1", comparison: "unstaged" }],
      staged: [],
      git: {
        branch: activeBranch,
        head: "abc1234",
        baseline: "abc1234",
        baselineChanged: false,
        indexRevision: "rev-1",
        upstream: `origin/${activeBranch}`,
        ahead: 1,
        behind: 2,
        canSyncRemote: true,
        localBranches: branches,
        worktrees: [{ path: "/repo", name: "Git UX", branch: activeBranch, head: "abc1234", primary: true, current: true }],
      },
      branchChanges: { target: "origin/main", base: "abc1234", head: "abc1234", files: [], limited: false },
    }),
  };
  renderWorkspace(api);

  // Changes view shows inline pull/push pills in the bottom Git bar without a duplicate sync bar above.
  const pullBtn = await screen.findByRole("button", { name: "Pull 2↓" });
  expect(pullBtn).toBeVisible();
  expect(screen.getByRole("button", { name: "Push 1↑" })).toBeVisible();
  expect(screen.queryByRole("region", { name: "Fetch remote" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Git sync actions" }));
  const moreMenu = within(screen.getByRole("menu", { name: /Git sync actions/ }));
  expect(moreMenu.getByRole("menuitem", { name: "Pull" })).toBeVisible();
  expect(moreMenu.getByRole("menuitem", { name: "Pull with rebase" })).toBeVisible();
  expect(moreMenu.getByRole("menuitem", { name: "Push" })).toBeVisible();
  fireEvent.keyDown(moreMenu.getByRole("menuitem", { name: "Fetch remote" }), { key: "Escape" });

  gitPull.mockRejectedValueOnce("git_pull_autostash_conflict::fixture");
  fireEvent.click(screen.getByRole("button", { name: "Git sync actions" }));
  fireEvent.click(within(screen.getByRole("menu", { name: /Git sync actions/ })).getByRole("menuitem", { name: "Pull with rebase" }));
  expect(await screen.findByText("Pull completed, but restoring your local changes left conflicts. Resolve them before continuing.")).toBeVisible();
  expect(gitPull).toHaveBeenCalledWith(project.id, "rebase");

  // Switch to Files view and verify bottom Git status bar supports branch filter/create and sync actions.
  fireEvent.click(projectNavigator().getByRole("button", { name: "Files" }));
  const footer = within(await screen.findByRole("region", { name: "Git branch and sync" }));
  fireEvent.click(footer.getByRole("button", { name: "Push 1↑" }));
  await waitFor(() => expect(gitPush).toHaveBeenCalledWith(project.id, "main", "abc1234"));

  fireEvent.click(footer.getByRole("button", { name: "Pull 2↓" }));
  await waitFor(() => expect(gitPull).toHaveBeenCalledWith(project.id, "ff_only"));

  // Open upward branch popover, filter, and create a new branch.
  const branchTrigger = footer.getByLabelText("Switch branch · main");
  fireEvent.click(branchTrigger);
  const branchInput = footer.getByRole("searchbox", { name: "Filter or create branch…" });
  fireEvent.change(branchInput, { target: { value: "polish" } });
  expect(footer.getByRole("button", { name: "feat/ui-polish" })).toBeVisible();
  fireEvent.change(branchInput, { target: { value: "feat/new-branch" } });
  fireEvent.click(footer.getByRole("button", { name: "Create branch “feat/new-branch”" }));
  await waitFor(() => expect(gitSwitchBranch).toHaveBeenCalledWith(project.id, "feat/new-branch", true));
});

it("stages only checked backend hunks, never the whole file", async () => {
  const project = { id: "hunks", key: "hunks", name: "Hunks", git: "ready", baseline: "abc" } as const;
  const change = { path: "a.txt", previousPath: null, kind: "modified", comparison: "unstaged",
    staged: false, indexOnly: false, evidence: "e1" } as const;
  const stageHunks = vi.fn().mockResolvedValue(undefined);
  const changeIndex = vi.fn();
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), directory: () => Promise.resolve({ entries: [], limited: false }),
    stageHunks, changeIndex,
    changes: () => Promise.resolve({ files: [change], unstaged: [change], staged: [], limited: false,
      git: { branch: "main", baseline: "abc", baselineChanged: false, head: "abc", indexRevision: "idx" } }),
    file: () => Promise.resolve({
      before: { state: "text", text: "keep\ncontext\nend\n" }, after: { state: "text", text: "new\nkeep\ncontext\nupdated" },
      evidence: "e1", indexOnly: false, stageHunks: [
        { id: "one", oldStart: 0, newStart: 1, removed: "", added: "new\n" },
        { id: "two", oldStart: 3, newStart: 4, removed: "end\n", added: "updated" },
      ],
    }),
  });
  fireEvent.click(await screen.findByRole("button", { name: "Stage hunks…" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Stage selected hunks" }));
  expect(dialog.getByRole("button", { name: "Stage selected (0)" })).toBeDisabled();
  expect(dialog.getByText("No newline at end of file")).toBeVisible();
  expect(dialog.getByRole("checkbox", { name: "Insert starting at new line 1" })).not.toBeChecked();
  fireEvent.click(dialog.getByRole("checkbox", { name: "Old line 3 → new line 4" }));
  fireEvent.click(dialog.getByRole("button", { name: "Stage selected (1)" }));
  await waitFor(() => expect(stageHunks).toHaveBeenCalledWith(project.id,
    { path: "a.txt", comparison: "unstaged", evidence: "e1", indexRevision: "idx" }, ["two"]));
  expect(changeIndex).not.toHaveBeenCalled();
});

it("binds the commit popover to its snapshot and stops unknown commits before push", async () => {
  const project = { id: "review-commit", key: "review-commit", name: "Reviewed commit", git: "ready", baseline: "abc" } as const;
  const staged = { path: "a.txt", previousPath: null, kind: "modified", comparison: "staged",
    staged: true, indexOnly: true, evidence: "e1" } as const;
  const snapshot = (indexRevision: string, stagedLimited = false): CodeReviewChanges => ({
    files: [staged], staged: [staged], unstaged: [], limited: stagedLimited,
    git: { branch: "main", head: "abc", baseline: "abc", baselineChanged: false,
      indexRevision, canSyncRemote: true, stagedCount: stagedLimited ? 1001 : 1, stagedLimited },
  });
  const client = new QueryClient();
  const gitPush = vi.fn();
  const gitCommit = vi.fn().mockRejectedValue("git_commit_result_unavailable::fixture");
  let current = snapshot("before");
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), directory: () => Promise.resolve({ entries: [], limited: false }),
    gitCommit, gitPush, changes: () => Promise.resolve(current),
    file: () => Promise.resolve({
      before: { state: "text", text: "a\n" }, after: { state: "text", text: "b\n" }, evidence: "e1", indexOnly: true,
    }),
  }, client);
  const trigger = await screen.findByRole("button", { name: /Commit\s*1/ });
  fireEvent.click(trigger);
  const input = await screen.findByRole("textbox", { name: "Commit message" });
  fireEvent.change(input, { target: { value: "ready" } });
  current = snapshot("after");
  act(() => { client.setQueryData(codeReviewKeys.changes(project.id), current); });
  expect(await screen.findByText(/The branch or staged files changed/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Commit (1)" })).toBeDisabled();
  fireEvent.keyDown(input, { key: "Enter", metaKey: true, shiftKey: true });
  expect(gitCommit).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Escape" });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("button", { name: /Commit & Push/ }));
  expect(await screen.findByText(/The local commit could not be verified/)).toBeVisible();
  expect(gitCommit).toHaveBeenCalledWith(project.id, "ready", "after");
  expect(gitPush).not.toHaveBeenCalled();
  current = snapshot("overflow", true);
  act(() => { client.setQueryData(codeReviewKeys.changes(project.id), current); });
  expect(await screen.findByText(/Some staged files are hidden/)).toHaveTextContent("Hidden files: 1,000");
  expect(trigger).toBeDisabled();
  fireEvent.click(projectNavigator().getByRole("button", { name: "Files" }));
  expect(await screen.findByText(/The local commit could not be verified/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /Push/ })).toBeNull();
});

it("shows busy state through slow automatic fetch and does not replay blocked Git actions", async () => {
  const project = { id: "slow-fetch", key: "slow-fetch", name: "Slow", git: "ready", baseline: "abc" } as const;
  let fail!: () => void;
  const gitFetch = vi.fn().mockImplementation(() => new Promise((_resolve, reject) => { fail = () => reject(new Error("slow")); }));
  const gitPush = vi.fn().mockResolvedValue({ branch: "main", remote: "origin" });
  renderWorkspace({
    current: () => Promise.resolve(project), choose: vi.fn(), directory: () => Promise.resolve({ entries: [], limited: false }),
    gitFetch, gitPush, file: vi.fn(),
    changes: () => Promise.resolve({ files: [], unstaged: [], staged: [], limited: false,
      git: { branch: "main", baseline: "abc", baselineChanged: false, head: "abc", indexRevision: "idx",
        canSyncRemote: true, ahead: 1, upstream: "origin/main" } }),
  });
  await waitFor(() => expect(gitFetch).toHaveBeenCalledTimes(1));
  expect(await screen.findByText("Fetching…")).toBeVisible();
  const push = await screen.findByRole("button", { name: "Push 1↑" });
  expect(push).toBeDisabled();
  fireEvent.click(push);
  fireEvent.click(push);
  await act(() => { fail(); return Promise.resolve(); });
  expect(await screen.findByText(/Could not refresh remote status/)).toBeVisible();
  expect(screen.queryByText("Fetching…")).not.toBeInTheDocument();
  expect(push).toBeEnabled();
  expect(gitPush).not.toHaveBeenCalled();
  fireEvent.click(push);
  await waitFor(() => expect(gitPush).toHaveBeenCalledOnce());
});

it("commits strictly staged changes from the Changes bottom bar popover and supports commit and push", async () => {
  const project = { id: "git-commit", key: "git-commit", name: "Git Commit", git: "ready", baseline: "abc1234" } as const;
  let head = "abc1234";
  let staged: CodeReviewChange[] = [];
  let unstaged: CodeReviewChange[] = [
    { path: "README.md", previousPath: null, kind: "modified", staged: false, indexOnly: false, evidence: "e1", comparison: "unstaged" },
  ];
  const changeIndex = vi.fn().mockImplementation(() => {
    staged = [{ ...unstaged[0], staged: true, comparison: "staged" }];
    unstaged = [];
    return Promise.resolve();
  });
  let finishCommit!: () => void;
  const gitCommit = vi.fn<NonNullable<CodeReviewPlatform["gitCommit"]>>().mockImplementation((_id, message) => new Promise((resolve) => {
    finishCommit = () => {
      staged = [];
      head = "deadbeef123456";
      resolve({ commitSha: "deadbeef123456", shortSha: "deadbee", branch: "main", summary: message.split("\n")[0] });
    };
  }));
  const gitUndoCommit = vi.fn().mockImplementation(() => {
    head = "abc1234";
    staged = [{ path: "README.md", previousPath: null, kind: "modified", staged: true, indexOnly: false, evidence: "e1", comparison: "staged" }];
    return Promise.resolve({ undoneSha: "deadbeef123456", shortSha: "deadbee", headSha: "abc1234", message: "feat: commit staged only", summary: "feat: commit staged only" });
  });
  const gitPush = vi.fn().mockResolvedValue({ remote: "origin", branch: "main", headSha: "deadbeef123456", output: "" });
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project),
    choose: () => Promise.resolve(null),
    directory: () => Promise.resolve({ limited: false, entries: [{ name: "README.md", path: "README.md", directory: false }] }),
    file: () => Promise.resolve({ before: { state: "text", text: "a\n" }, after: { state: "text", text: "b\n" }, evidence: "e1", indexOnly: false }),
    changeIndex,
    gitCommit,
    gitUndoCommit,
    gitPush,
    changes: () => Promise.resolve({
      limited: false,
      files: [...staged, ...unstaged],
      staged,
      unstaged,
      git: {
        branch: "main",
        head,
        baseline: "abc1234",
        baselineChanged: false,
        indexRevision: "rev-1",
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        canSyncRemote: true,
        localBranches: ["main"],
        worktrees: [{ path: "/repo", name: "Git Commit", branch: "main", head: "abc1234", primary: true, current: true }],
      },
      branchChanges: { target: "origin/main", base: "abc1234", head: "abc1234", files: [], limited: false },
    }),
  };

  const client = new QueryClient();
  const setSidebarOpen = vi.fn();
  const workspace = (visible: boolean) => <QueryClientProvider client={client}>
    <WorkspaceVisibleContext.Provider value={visible}>
      <div hidden={!visible}>
        <CodeReviewWorkspace api={api} sidebarId="project-sidebar" sidebarOpen setSidebarOpen={setSidebarOpen}
          outlineId="code-outline" outlineOpen={false} />
      </div>
    </WorkspaceVisibleContext.Provider>
  </QueryClientProvider>;
  const view = render(workspace(true));
  const actionsBar = within(await screen.findByRole("region", { name: "Git actions" }));
  // Strictly Git-compliant: unstaged-only changes cannot be committed before staging.
  expect(actionsBar.getByRole("button", { name: "Commit" })).toBeDisabled();

  // Stage README.md, then open the upward Commit popover and commit + push.
  fireEvent.click(await screen.findByRole("button", { name: "Stage README.md" }));
  const commitTrigger = await actionsBar.findByRole("button", { name: /Commit\s*1/ });
  expect(commitTrigger).toBeEnabled();
  fireEvent.click(commitTrigger);

  const commitPopover = within(await screen.findByRole("region", { name: "Commit changes" }));
  const input = commitPopover.getByRole("textbox", { name: "Commit message" });
  const commitBtn = commitPopover.getByRole("button", { name: "Commit (1)" });
  expect(commitBtn).toBeDisabled();

  fireEvent.change(input, { target: { value: "feat: commit staged only" } });
  expect(commitBtn).toBeEnabled();
  view.rerender(workspace(false));
  expect(input).not.toBeVisible();
  view.rerender(workspace(true));
  expect(commitPopover.getByRole("textbox", { name: "Commit message" })).toBe(input);
  expect(input).toHaveValue("feat: commit staged only");
  fireEvent.click(commitPopover.getByRole("button", { name: "Commit & Push (⌘⇧↵)" }));

  await waitFor(() => expect(gitCommit).toHaveBeenCalledWith(project.id, "feat: commit staged only", "rev-1"));
  view.rerender(workspace(false));
  await act(() => {
    finishCommit();
    return Promise.resolve();
  });
  await waitFor(() => expect(gitPush).toHaveBeenCalledWith(project.id, "main", "deadbeef123456"));
  view.rerender(workspace(true));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Commit changes" })).toBeNull());
  expect(actionsBar.getByRole("button", { name: "Commit" })).toBeDisabled();

  // Undo last commit from the bottom-right overflow menu restores staged files and commit message draft.
  fireEvent.click(actionsBar.getByRole("button", { name: "Git sync actions" }));
  const menu = within(screen.getByRole("menu", { name: /Git sync actions/ }));
  fireEvent.click(menu.getByRole("menuitem", { name: "Undo last commit" }));
  await waitFor(() => expect(gitUndoCommit).toHaveBeenCalledWith(project.id, "main", "deadbeef123456"));
  const reopenedTrigger = await actionsBar.findByRole("button", { name: /Commit\s*1/ });
  fireEvent.click(reopenedTrigger);
  const restoredPopover = within(await screen.findByRole("region", { name: "Commit changes" }));
  expect(restoredPopover.getByRole("textbox", { name: "Commit message" })).toHaveValue("feat: commit staged only");
});

const autoSavePreference = "nodalstudio:code-review:auto-save";

it("recovers a worktree edit as a separate draft and blocks native close, updates, quit and project changes", async ({ onTestFinished }) => {
  const project = { id: "first-session", key: "recover-a", name: "Local", git: "folder", baseline: null } as const;
  const scope = recoveryScope(project.key);
  let nativeClose: (() => void) | undefined;
  const protect = vi.spyOn(docsPlatform, "protectClose").mockImplementation((callback) => {
    nativeClose = callback;
    return () => { nativeClose = undefined; };
  });
  onTestFinished(() => { protect.mockRestore(); localStorage.removeItem(autoSavePreference); });
  localStorage.setItem(autoSavePreference, "false");
  const choose = vi.fn();
  const saveEdit = vi.fn();
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project), choose, changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ limited: false, entries: [{ name: "a.ts", path: "a.ts", directory: false }] }),
    file: () => Promise.resolve({ editVersion: "v1", before: null, after: { state: "text", text: "a" }, evidence: null, indexOnly: false }),
    saveEdit, saveAs: vi.fn(),
  };
  const first = renderWorkspace(api);
  fireEvent.click(within(await screen.findByRole("tree", { name: "Files" })).getByRole("button", { name: "a.ts" }));
  const editor = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "a.ts" }))!;
  act(() => editor.dispatch({ changes: { from: 1, insert: "b" } }));
  act(() => editor.dispatch({ changes: { from: 2, insert: "c" } }));
  first.unmount();
  localStorage.removeItem(autoSavePreference);
  const restored = { ...api, current: () => Promise.resolve({ ...project, id: "new-session" }) };
  renderWorkspace(restored);
  expect(await screen.findByRole("textbox", { name: "Recovered · a.ts" })).toHaveTextContent("abc");
  expect(hasPendingCodeEdits(restored)).toBe(true);
  expect(() => assertUpdateCanRestart()).toThrow(/drafts in Code/);
  await expect(changeCodeProject(choose)).rejects.toThrow("codeEditPending");
  expect(choose).not.toHaveBeenCalled();
  expect(nativeClose).toBeDefined();
  act(() => nativeClose?.());
  expect(await screen.findByText(/discard your changes and drafts in Code/)).toBeVisible();
  expect(saveEdit).not.toHaveBeenCalled();
  fireEvent(window, new Event(codeShortcutEvent("close-tab"), { cancelable: true }));
  fireEvent.click(screen.getByRole("button", { name: "Discard and close" }));
  expect(readRecovery(scope).drafts.size).toBe(0);
  expect(nativeClose).toBeUndefined();
  expect(hasPendingCodeEdits(restored)).toBe(false);
  expect(() => assertUpdateCanRestart()).not.toThrow();
});

it("preserves a newer scratch draft if Save As completes after further typing", async () => {
  let finish!: (path: string) => void;
  const saveAs = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(null), choose: vi.fn(), changes: vi.fn(), directory: vi.fn(), file: vi.fn(), saveAs,
  };
  const first = renderWorkspace(api);
  fireEvent.click(await screen.findByRole("button", { name: "New code draft" }));
  const editor = EditorView.findFromDOM(screen.getByRole("textbox", { name: "Untitled-1" }))!;
  act(() => editor.dispatch({ changes: { from: 0, insert: "first" } }));
  fireEvent.keyDown(editor.contentDOM, { key: "s", ctrlKey: true });
  fireEvent.keyDown(editor.contentDOM, { key: "s", ctrlKey: true });
  expect(saveAs).toHaveBeenCalledTimes(1);
  act(() => editor.dispatch({ changes: { from: 5, insert: " plus" } }));
  await act(async () => { finish("/outside/first.txt"); await Promise.resolve(); });
  first.unmount();
  renderWorkspace({ ...api });
  expect(await screen.findByRole("textbox", { name: "Untitled-1" })).toHaveTextContent("first plus");
  expect(screen.getByText(/Recovered draft/)).toBeVisible();
  fireEvent(window, new Event(codeShortcutEvent("close-tab"), { cancelable: true }));
  fireEvent.click(screen.getByRole("button", { name: "Discard and close" }));
  expect(readRecovery(scratchScope).drafts.size).toBe(0);
});

it("blocks editing during project selection then protects the local draft after cancellation", async () => {
  let finish!: () => void;
  const choose = vi.fn(() => new Promise<null>(resolve => { finish = () => resolve(null); }));
  renderWorkspace({ current: () => Promise.resolve(null), choose, changes: vi.fn(), directory: vi.fn(), file: vi.fn() });
  fireEvent.click(await screen.findByRole("button", { name: "New code draft" }));
  const editor = EditorView.findFromDOM(screen.getByRole("textbox", { name: "Untitled-1" }))!;
  let open!: Promise<null>;
  act(() => { open = changeCodeProject(choose); });
  act(() => editor.dispatch({ changes: { from: 0, insert: "too early" } }));
  expect(editor.state.doc.toString()).toBe("");
  await act(async () => { finish(); await open; });
  act(() => editor.dispatch({ changes: { from: 0, insert: "draft" } }));
  await expect(changeCodeProject(choose)).rejects.toThrow("codeEditPending");
  expect(choose).toHaveBeenCalledOnce();
  expect(editor.state.doc.toString()).toBe("draft");
  fireEvent(window, new Event(codeShortcutEvent("close-tab"), { cancelable: true }));
  fireEvent.click(screen.getByRole("button", { name: "Discard and close" }));
});

it("defers a passive current-project update until both the edit and draft are handled", async ({ onTestFinished }) => {
  localStorage.setItem(autoSavePreference, "false");
  onTestFinished(() => localStorage.removeItem(autoSavePreference));
  const client = new QueryClient();
  const project = { id: "a", key: "a", name: "First", git: "folder", baseline: null } as const;
  const next = { ...project, id: "b", key: "b", name: "Second" };
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project), choose: vi.fn(), changes: () => Promise.resolve({ files: [], limited: false }),
    directory: (id) => Promise.resolve({ limited: false, entries: [{ name: id + ".ts", path: id + ".ts", directory: false }] }),
    file: () => Promise.resolve({ editVersion: "v1", before: null, after: { state: "text", text: "a" }, evidence: null, indexOnly: false }),
    saveEdit: vi.fn().mockResolvedValue("v2"),
  };
  renderWorkspace(api, client);
  fireEvent.click(await screen.findByRole("button", { name: "a.ts" }));
  const editor = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "a.ts" }))!;
  act(() => editor.dispatch({ changes: { from: 1, insert: "b" } }));
  fireEvent.click(screen.getByRole("button", { name: "New code draft" }));
  const draft = EditorView.findFromDOM(screen.getByRole("textbox", { name: "Untitled-1" }))!;
  act(() => draft.dispatch({ changes: { from: 0, insert: "notes" } }));
  const switchTo = (value: typeof project | typeof next) => act(() => { client.setQueryData(codeReviewKeys.current, value); });
  switchTo(next);
  expect(await screen.findByText(/Code will switch projects/)).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Untitled-1" })).toHaveTextContent("notes");
  expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(false);
  expect(() => assertUpdateCanRestart()).toThrow(/drafts in Code/);
  switchTo(project);
  await waitFor(() => expect(screen.queryByText(/Code will switch projects/)).toBeNull());
  switchTo(next);
  await screen.findByText(/Code will switch projects/);
  fireEvent(window, new Event(codeShortcutEvent("close-all-tabs"), { cancelable: true }));
  fireEvent.click(screen.getByRole("button", { name: "Save files and keep drafts" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Close a.ts" })).toBeNull());
  expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(false);
  fireEvent(window, new Event(codeShortcutEvent("close-tab"), { cancelable: true }));
  fireEvent.click(screen.getByRole("button", { name: "Discard and close" }));
  expect(await screen.findByRole("button", { name: "b.ts" })).toBeVisible();
  expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(true);
  expect(() => assertUpdateCanRestart()).not.toThrow();
});

function editableWorkspace(saveEdit: NonNullable<CodeReviewPlatform["saveEdit"]>) {
  const project = { id: "local", key: "editable", name: "Local", git: "folder", baseline: null } as const;
  const api: CodeReviewPlatform = {
    current: () => Promise.resolve(project), choose: vi.fn(), changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ limited: false, entries: ["code.ts", "other.txt", "binary.dat"].map((name) => ({ name, path: name, directory: false })) }),
    file: (_, path) => Promise.resolve({
      editVersion: path !== "binary.dat" ? "v1" : undefined,
      before: null, after: path === "binary.dat" ? { state: "binary" } : { state: "text", text: "original" }, evidence: null, indexOnly: false,
    }),
    saveEdit,
  };
  renderWorkspace(api);
  return api;
}

it("prevents checks of an older Markdown version until save finishes", async ({ onTestFinished }) => {
  localStorage.setItem(autoSavePreference, "false");
  onTestFinished(() => localStorage.removeItem(autoSavePreference));
  const path = "notes.md";
  let text = "# notes";
  const saveEdit = vi.fn<NonNullable<CodeReviewPlatform["saveEdit"]>>().mockImplementation((_id, _path, value) => {
    text = value;
    return Promise.resolve("v2");
  });
  renderWorkspace({
    current: () => Promise.resolve({ id: "md", key: "checks-edit", name: "Local", git: "folder", baseline: null }),
    choose: vi.fn(), changes: () => Promise.resolve({ files: [], limited: false }),
    directory: () => Promise.resolve({ limited: false, entries: [{ name: path, path, directory: false }] }),
    file: () => Promise.resolve({ editVersion: text === "# notes" ? "v1" : "v2", before: null,
      after: { state: "text", text }, evidence: null, indexOnly: false }),
    saveEdit,
  });
  fireEvent.click(await screen.findByRole("button", { name: path }));
  const editor = EditorView.findFromDOM(await screen.findByRole("textbox", { name: path }))!;
  fireEvent.click(screen.getByRole("button", { name: /^Show Checks/ }));
  const current = () => screen.getByRole("button", { name: "Check Current File" });
  expect(current()).toBeEnabled();
  act(() => editor.dispatch({ changes: { from: 7, insert: "!" } }));
  expect(current()).toBeDisabled();
  expect(screen.getByRole("button", { name: "Check Changed Files" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(current()).toBeEnabled());
  expect(saveEdit).toHaveBeenCalledOnce();
  expect(text).toBe("# notes!");
});

it("keeps edits and undo history across tabs, protects close, and saves only the submitted version", async ({ onTestFinished }) => {
  localStorage.setItem(autoSavePreference, "false");
  onTestFinished(() => localStorage.removeItem(autoSavePreference));
  let finish!: (version: string) => void;
  const save = vi.fn<NonNullable<CodeReviewPlatform["saveEdit"]>>()
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce("v3");
  editableWorkspace(save);
  const tree = within(await screen.findByRole("tree", { name: "Files" }));
  fireEvent.click(tree.getByRole("button", { name: "code.ts" }));
  await screen.findByRole("textbox", { name: "code.ts" });
  expect(screen.queryByRole("button", { name: /^(Save|Edit file|Discard changes)$/ })).toBeNull();
  const dirtyTab = () => document.querySelector(".code-review-tab[data-dirty]");
  const editor = () => EditorView.findFromDOM(screen.getByRole("textbox", { name: "code.ts" }))!;
  expect(editor().state.readOnly).toBe(false);
  act(() => editor().dispatch({ changes: { from: 8, insert: "!" } }));
  expect(save).not.toHaveBeenCalled();
  expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(false);
  fireEvent.click(tree.getByRole("button", { name: "other.txt" }));
  await screen.findByRole("textbox", { name: "other.txt" });
  const tabs = within(screen.getByRole("navigation", { name: "Open files" }));
  fireEvent.click(tabs.getByRole("button", { name: /^code\.ts/, current: false }));
  await screen.findByRole("textbox", { name: "code.ts" });
  expect(editor().state.doc.toString()).toBe("original!");
  expect(dirtyTab()).toHaveTextContent("code.ts");
  fireEvent.keyDown(editor().contentDOM, { key: "z", ctrlKey: true });
  expect(editor().state.doc.toString()).toBe("original");
  expect(dirtyTab()).toBeNull();
  act(() => editor().dispatch({ changes: { from: 8, insert: "1" } }));
  fireEvent.click(tabs.getByRole("button", { name: "Close code.ts" }));
  const confirm = screen.getByRole("dialog", { name: "Save changes before closing?" });
  fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
  fireEvent.keyDown(editor().contentDOM, { key: "s", metaKey: true });
  fireEvent.keyDown(editor().contentDOM, { key: "s", metaKey: true });
  expect(save).toHaveBeenCalledExactlyOnceWith("local", "code.ts", "original1", "v1");
  act(() => editor().dispatch({ changes: { from: 9, insert: "2" } }));
  await act(async () => { finish("v2"); await Promise.resolve(); });
  expect(dirtyTab()).toHaveTextContent("code.ts");
  fireEvent.keyDown(editor().contentDOM, { key: "s", ctrlKey: true });
  await waitFor(() => expect(dirtyTab()).toBeNull());
  expect(save).toHaveBeenLastCalledWith("local", "code.ts", "original12", "v2");
  expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(true);
  expect(editor().state.doc.toString()).toBe("original12");
});

it("retains the working buffer on a disk conflict and requires explicit discard", async () => {
  editableWorkspace(vi.fn().mockRejectedValue("conflict"));
  const tree = within(await screen.findByRole("tree", { name: "Files" }));
  fireEvent.click(tree.getByRole("button", { name: "binary.dat" }));
  await screen.findByText(/binary file/i);
  expect(screen.queryByRole("button", { name: "Edit file" })).toBeNull();
  fireEvent.click(tree.getByRole("button", { name: "code.ts" }));
  await screen.findByRole("textbox", { name: "code.ts" });
  const editor = EditorView.findFromDOM(screen.getByRole("textbox", { name: "code.ts" }))!;
  act(() => editor.dispatch({ changes: { from: 0, to: 8, insert: "mine" } }));
  fireEvent.keyDown(editor.contentDOM, { key: "s", ctrlKey: true });
  expect(await screen.findByRole("alert")).toHaveTextContent("changed on disk");
  expect(editor.state.doc.toString()).toBe("mine");
  fireEvent.click(screen.getByRole("button", { name: "Compare with disk" }));
  const compare = within(await screen.findByRole("dialog", { name: "Compare with disk" }));
  await waitFor(() => expect(compare.getByRole("textbox")).toHaveTextContent("mine"));
  fireEvent.click(compare.getByRole("button", { name: "Close" }));
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  const dialog = screen.getByRole("dialog", { name: "Discard unsaved changes?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes" }));
  expect(await screen.findByRole("textbox", { name: "code.ts" })).toHaveTextContent("original");
});

it("saves existing files on mixed close and leaves the draft protected until Save As succeeds", async ({ onTestFinished }) => {
  localStorage.setItem(autoSavePreference, "false");
  onTestFinished(() => localStorage.removeItem(autoSavePreference));
  const save = vi.fn().mockResolvedValue("v2");
  const api = editableWorkspace(save);
  const saveAs = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce("exists").mockResolvedValueOnce("/outside/example.txt");
  api.saveAs = saveAs;
  const tree = within(await screen.findByRole("tree", { name: "Files" }));
  fireEvent.click(tree.getByRole("button", { name: "code.ts" }));
  const editor = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "code.ts" }))!;
  act(() => editor.dispatch({ changes: { from: 8, insert: "!" } }));
  fireEvent.click(screen.getByRole("button", { name: "New code draft" }));
  const draft = EditorView.findFromDOM(screen.getByRole("textbox", { name: "Untitled-1" }))!;
  act(() => draft.dispatch({ changes: { from: 0, insert: "draft" } }));
  fireEvent(window, new Event(codeShortcutEvent("close-all-tabs"), { cancelable: true }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Save files and keep drafts" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Close code.ts" })).toBeNull());
  expect(save).toHaveBeenCalledExactlyOnceWith("local", "code.ts", "original!", "v1");
  expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(false);
  fireEvent.keyDown(draft.contentDOM, { key: "s", metaKey: true });
  await waitFor(() => expect(saveAs).toHaveBeenCalledTimes(1));
  expect(screen.getByRole("textbox", { name: "Untitled-1" })).toHaveTextContent("draft");
  fireEvent.click(screen.getByRole("button", { name: "Save As…" }));
  expect(await screen.findByText(/already exists. Choose a different name/)).toBeVisible();
  expect(readRecovery(recoveryScope("editable")).drafts.size).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Save As…" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Close Untitled-1" })).toBeNull());
  expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(true);
});

it("retains a previously empty draft edited while Save and Close awaits a file", async () => {
  let finish!: (version: string) => void;
  const save = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
  editableWorkspace(save);
  fireEvent.click(within(await screen.findByRole("tree", { name: "Files" })).getByRole("button", { name: "code.ts" }));
  const editor = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "code.ts" }))!;
  act(() => editor.dispatch({ changes: { from: 8, insert: "!" } }));
  fireEvent.click(screen.getByRole("button", { name: "New code draft" }));
  const draft = EditorView.findFromDOM(screen.getByRole("textbox", { name: "Untitled-1" }))!;
  fireEvent(window, new Event(codeShortcutEvent("close-all-tabs"), { cancelable: true }));
  expect(save).toHaveBeenCalledOnce();
  act(() => draft.dispatch({ changes: { from: 0, insert: "newer" } }));
  await act(async () => { finish("v2"); await Promise.resolve(); });
  expect(screen.getByRole("textbox", { name: "Untitled-1" })).toHaveTextContent("newer");
  expect(screen.queryByRole("button", { name: "Close code.ts" })).toBeNull();
  fireEvent(window, new Event(codeShortcutEvent("close-tab"), { cancelable: true }));
  fireEvent.click(screen.getByRole("button", { name: "Discard and close" }));
});

it("auto-saves by default after a pause and remembers opting out", async () => {
  const save = vi.fn().mockResolvedValue("v2");
  const key = autoSavePreference;
  localStorage.removeItem(key);
  try {
    editableWorkspace(save);
    const tree = within(await screen.findByRole("tree", { name: "Files" }));
    fireEvent.click(tree.getByRole("button", { name: "code.ts" }));
    const editor = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "code.ts" }))!;
    act(() => editor.dispatch({ changes: { from: 8, insert: "1" } }));
    act(() => editor.dispatch({ changes: { from: 9, insert: "2" } }));
    expect(save).not.toHaveBeenCalled();
    await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith("local", "code.ts", "original12", "v1"), { timeout: 2400 });
    expect(editor.state.doc.toString()).toBe("original12");
    fireEvent.click(screen.getByRole("button", { name: "View options" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Auto Save", checked: true }));
    expect(localStorage.getItem(key)).toBe("false");
  } finally {
    localStorage.removeItem(key);
  }
});

it("flushes default auto-save on close without dropping another tab opened during the write", async () => {
  let finish!: (version: string) => void;
  const save = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
  editableWorkspace(save);
  const tree = within(await screen.findByRole("tree", { name: "Files" }));
  fireEvent.click(tree.getByRole("button", { name: "code.ts" }));
  const editor = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "code.ts" }))!;
  act(() => editor.dispatch({ changes: { from: 8, insert: "!" } }));
  fireEvent.click(screen.getByRole("button", { name: "Close code.ts" }));
  expect(screen.queryByRole("dialog", { name: "Save changes before closing?" })).toBeNull();
  expect(save).toHaveBeenCalledExactlyOnceWith("local", "code.ts", "original!", "v1");
  fireEvent.click(tree.getByRole("button", { name: "other.txt" }));
  await screen.findByRole("textbox", { name: "other.txt" });
  await act(async () => { finish("v2"); await Promise.resolve(); });
  expect(screen.queryByRole("button", { name: "Close code.ts" })).toBeNull();
  expect(screen.getByRole("textbox", { name: "other.txt" })).toBeVisible();
});

it("wraps long lines in place, remembers the setting, and preserves edits and undo", async () => {
  const key = "nodalstudio:code-review:word-wrap";
  localStorage.removeItem(key);
  const save = vi.fn();
  try {
    const api = editableWorkspace(save);
    const tree = within(await screen.findByRole("tree", { name: "Files" }));
    fireEvent.click(tree.getByRole("button", { name: "code.ts" }));
    const editor = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "code.ts" }))!;
    act(() => editor.dispatch({ changes: { from: 8, insert: "x".repeat(200) }, selection: { anchor: 190 } }));
    fireEvent.click(screen.getByRole("button", { name: "View options" }));
    const wrap = screen.getByRole("menuitemcheckbox", { name: "Word Wrap", checked: false });
    expect(wrap).toHaveTextContent(/Alt\+Z|⌥Z/);
    fireEvent.click(wrap);
    expect(editor.contentDOM).toHaveClass("cm-lineWrapping");
    expect(editor.state.doc.lines).toBe(1);
    expect(editor.state.selection.main.head).toBe(190);
    fireEvent.keyDown(editor.contentDOM, { key: "z", ctrlKey: true });
    expect(editor.state.doc.toString()).toBe("original");
    expect(save).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe("true");
    fireEvent(window, new Event(codeShortcutEvent("new-draft"), { cancelable: true }));
    expect(screen.getByRole("textbox", { name: "Untitled-1" })).toHaveClass("cm-lineWrapping");
    const fresh = renderWorkspace({ ...api, current: () => Promise.resolve({ id: "another", key: "another", name: "Other", git: "folder", baseline: null }) });
    const options = await within(fresh.container).findByRole("button", { name: "View options" });
    fireEvent.click(options);
    expect(screen.getByRole("menuitemcheckbox", { name: "Word Wrap", checked: true })).toBeVisible();
  } finally {
    localStorage.removeItem(key);
  }
});

function selectionWorkspace(compactSegments?: string[]) {
  const native = vi.fn().mockResolvedValue({ added: 1, skipped: 0 });
  const file = vi.fn().mockResolvedValue({ before: null, after: { state: "text", text: "example" }, indexOnly: false });
  const moveEntry = vi.fn((_: string, source: string, folder: string) => Promise.resolve(folder + "/" + source.split("/").at(-1)));
  renderWorkspace({
    current: () => Promise.resolve({ id: "mixed", key: "mixed", name: "Mixed", git: "folder" as const, baseline: null }),
    choose: vi.fn(), changes: vi.fn(), file, moveEntry,
    finder: { act: native, addProjects: vi.fn(), previewPaste: () => Promise.resolve({ names: ["Photo.png", "Folder"], changeCount: 3 }) },
    directory: (_, path) => Promise.resolve({ limited: false, entries: path === "assets" ? [
      { name: "one.png", path: "assets/one.png", directory: false },
      { name: "two.png", path: "assets/two.png", directory: false },
    ] : path ? [] : [
      { name: "assets", path: "assets", directory: true, compactSegments },
      { name: "dest", path: "dest", directory: true },
      { name: ".hidden", path: ".hidden", directory: false },
      { name: "a.ts", path: "a.ts", directory: false },
      { name: "z.ts", path: "z.ts", directory: false },
    ] }),
  }, new QueryClient(), undefined, false, true, true);
  return { native, file, moveEntry };
}

it("selects visible ranges across folders without activating endpoints and copies only top-level entries", async ({ onTestFinished }) => {
  const { native, file } = selectionWorkspace();
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  onTestFinished(() => platform.mockRestore());
  const tree = await screen.findByRole("tree", { name: "Files" });
  expect(tree).toHaveAttribute("aria-multiselectable", "true");
  const row = (path: string) => within(tree).getByTitle(path);
  const selected = () => Array.from(tree.querySelectorAll<HTMLButtonElement>('[aria-selected=true] > button'), node => node.title);
  fireEvent.click(row("assets"));
  await within(tree).findByTitle("assets/one.png");
  fireEvent.click(row("dest"), { shiftKey: true });
  expect(selected()).toEqual(["assets", "assets/one.png", "assets/two.png", "dest"]);
  expect(row("dest")).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(row("assets/one.png"), { shiftKey: true });
  expect(selected()).toEqual(["assets", "assets/one.png"]);
  fireEvent.click(row("a.ts"), { metaKey: true });
  expect(selected()).toEqual(["assets", "assets/one.png", "a.ts"]);
  expect(file).not.toHaveBeenCalled();
  fireEvent.keyDown(row("a.ts"), { key: "c", metaKey: true });
  expect(native).toHaveBeenCalledExactlyOnceWith({ kind: "entries", projectId: "mixed", paths: ["assets", "a.ts"] }, "copy");
  fireEvent.contextMenu(row("assets"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Copy" }));
  expect(native).toHaveBeenCalledTimes(2);
  fireEvent.click(row("assets"), { ctrlKey: true });
  expect(selected()).toEqual(["assets/one.png", "a.ts"]);
  fireEvent.copy(row("assets"));
  expect(native).toHaveBeenLastCalledWith({ kind: "entries", projectId: "mixed", paths: ["assets/one.png", "a.ts"] }, "copy");
  const list = tree.closest<HTMLElement>(".code-review-file-list")!;
  fireEvent.click(list);
  expect(selected()).toEqual([]);
  fireEvent.keyDown(list, { key: "a", metaKey: true });
  fireEvent.keyDown(list, { key: "c", metaKey: true });
  expect(native).toHaveBeenLastCalledWith({ kind: "entries", projectId: "mixed", paths: ["assets", "dest", "a.ts", "z.ts"] }, "copy");
  expect(selected()).toEqual(["assets", "assets/one.png", "assets/two.png", "dest", "a.ts", "z.ts"]);
  fireEvent.keyDown(row("a.ts"), { key: "Escape" });
  expect(selected()).toEqual(["a.ts"]);
  fireEvent.keyDown(row("a.ts"), { key: "ArrowUp", shiftKey: true });
  expect(row("dest")).toHaveFocus();
  expect(selected()).toEqual(["dest", "a.ts"]);
  fireEvent.click(row("z.ts"));
  expect(selected()).toEqual(["z.ts"]);
  await waitFor(() => expect(file).toHaveBeenCalledOnce());
});

it("keeps the native Select All command in the focused file tree with an editor open", async () => {
  const { file } = selectionWorkspace();
  const tree = await screen.findByRole("tree", { name: "Files" });
  const row = await within(tree).findByTitle("a.ts");
  fireEvent.click(row);
  await waitFor(() => expect(file).toHaveBeenCalledOnce());
  row.focus();
  act(() => { expect(performScopedSelectAll()).toBe(true); });
  expect(tree.querySelectorAll("[aria-selected=true]")).toHaveLength(4);
  expect(row).toHaveFocus();
});

it("pastes beside a nested file and explains skipped copies", async () => {
  const { native } = selectionWorkspace();
  const tree = within(await screen.findByRole("tree", { name: "Files" }));
  fireEvent.click(tree.getByTitle("assets"));
  const child = await tree.findByTitle("assets/one.png");
  native.mockResolvedValueOnce({ added: 0, skipped: 2, reason: "missing" });
  fireEvent.paste(child);
  const dialog = await screen.findByRole("dialog", { name: "Paste these 2 items?" });
  expect(within(dialog).getByText("Destination: Mixed/assets")).toBeVisible();
  fireEvent.click(within(dialog).getByRole("button", { name: "Paste" }));
  expect(await screen.findByText(/source is no longer available/)).toBeVisible();
  expect(native).toHaveBeenCalledExactlyOnceWith({ kind: "entry", projectId: "mixed", path: "assets" }, "paste", 3);
});

it("drags the selected rows even when grabbing a compact folder by its prefix", async ({ onTestFinished }) => {
  const { moveEntry } = selectionWorkspace(["icons"]);
  const tree = await screen.findByRole("tree", { name: "Files" });
  const folder = await within(tree).findByTitle("assets/icons");
  fireEvent.click(folder, { metaKey: true });
  fireEvent.click(within(tree).getByTitle("a.ts"), { metaKey: true });
  const dest = within(tree).getByTitle("dest");
  onTestFinished(() => { Reflect.deleteProperty(document, "elementFromPoint"); });
  const drag = treeDrag(folder.querySelector('[data-code-folder-path="assets"]')!);
  drag.over(dest);
  drag.drop(dest);
  await waitFor(() => expect(moveEntry.mock.calls).toEqual([["mixed", "assets/icons", "dest"], ["mixed", "a.ts", "dest"]]));
});

it("moves a mixed selection once per top-level entry and reports partial failures", async ({ onTestFinished }) => {
  const { moveEntry } = selectionWorkspace();
  const tree = within(await screen.findByRole("tree", { name: "Files" }));
  fireEvent.click(tree.getByTitle("assets"));
  const child = await tree.findByTitle("assets/one.png");
  fireEvent.click(child, { shiftKey: true });
  fireEvent.click(tree.getByTitle("a.ts"), { metaKey: true });
  moveEntry.mockResolvedValueOnce("dest/assets").mockRejectedValueOnce("codeReviewEntryExists");
  onTestFinished(() => { Reflect.deleteProperty(document, "elementFromPoint"); });
  const drag = treeDrag(child);
  drag.over(tree.getByTitle("dest"));
  drag.drop(tree.getByTitle("dest"));
  expect(await screen.findByText(/Moved 1 of 2 items/)).toBeVisible();
  expect(moveEntry.mock.calls).toEqual([["mixed", "assets", "dest"], ["mixed", "a.ts", "dest"]]);
});
