import { selectWorkspaceGeneration, workspaceGeneration, workspaceStorage } from "./platform/workspace-storage";
import { EditorState } from "@codemirror/state";
import { projectEdits } from "./components/code-view/code-edit-store";
import { docs } from "./platform/docs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { defaultEffectiveSettings, getPlatform } from "./platform";
import type { CaptureSnapshotResult } from "./platform";
import * as localAgentSessions from "./platform/local-agent-sessions";
import { clearQuerySessions, loadQuerySession, saveQuerySession } from "./components/query/query-state";
import type { CodeViewAction, ConnectionFolderStatus, RuntimeInfo } from "./platform/types";
import { reportSnapshot } from "./test/schema-report-fixture";
import type { SchemaCanvasProps } from "./components/SchemaCanvas";
import type { TerminalWorkspaceProps } from "./components/terminal/TerminalWorkspace";
vi.mock("./components/ConnectionPanel", () => ({ ConnectionPanel: ({ onSnapshot }: { onSnapshot: (result: CaptureSnapshotResult) => void }) => <>
  <button type="button" onClick={() => onSnapshot({ snapshot: reportSnapshot, stored: true, changeSet: null })}>Load PostgreSQL fixture</button>
  <button type="button" onClick={() => onSnapshot({ snapshot: { ...reportSnapshot, id: "mysql", sourceId: "mysql", database: { ...reportSnapshot.database, databaseType: "mySql", version: "8.4" } }, stored: true, changeSet: null })}>Load MySQL fixture</button>
</> }));
vi.mock("./components/SchemaCanvas", () => ({ SchemaCanvas: ({ snapshot, onOpenQuery }: SchemaCanvasProps) => <button type="button" disabled={!onOpenQuery} onClick={() => onOpenQuery?.(snapshot.schemas[0].tables[0])}>Canvas query shortcut</button> }));
vi.mock("./components/terminal/TerminalWorkspace", () => ({
  TerminalWorkspace: ({ opsApi, opsMode, visible, detailsId, detailsOpen }: TerminalWorkspaceProps) => (
    <div className="terminal-workspace" hidden={!visible}>
      <output aria-label="Terminal capability">{opsApi ? opsMode : "local shell"}</output>
      <div className="terminal-xterm-host"><div className="xterm"><textarea aria-label="Terminal input" /></div></div>
      {detailsOpen && <aside id={detailsId} aria-label="Session details" />}
    </div>
  ),
}));
async function mount(kind: "desktop" | "web", distribution?: RuntimeInfo["distribution"], capabilities?: Partial<RuntimeInfo>) {
  const platform = getPlatform();
  vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind, distribution, label: `${kind} capability test`, version: "test", ...capabilities });
  vi.spyOn(platform, "loadSharedBundle").mockResolvedValue(null);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><App /></QueryClientProvider>);
  await screen.findByText(`${kind} capability test`);
  return client;
}

const folderStatus: ConnectionFolderStatus = {
  folder: "/sync/fixture", library: "test-library", provider: "iCloud", paused: false,
  queued: 0, pending: 0, pendingId: null, lastCheck: null, lastWrite: null, problem: null,
};

describe("App capability integration", () => {
  beforeEach(() => { localStorage.clear(); window.history.replaceState(null, "", "/"); });
  afterEach(() => { vi.restoreAllMocks(); selectWorkspaceGeneration(null); });
  it("keeps the workspace on a failed reset and clears it with a persistent warning after commit", async () => {
    const reset = vi.spyOn(getPlatform(), "factoryReset")
      .mockRejectedValueOnce(new Error("Reset rolled back"))
      .mockResolvedValueOnce({ affected: 3, workspaceResetGeneration: "new-workspace", pendingCredentialCleanup: true, pendingGithubCleanup: true, pendingMcpCleanup: true, cacheCleanupFailed: false });
    vi.spyOn(window, "prompt").mockReturnValue("DELETE LOCAL DATA");
    const client = await mount("desktop");
    const lockKey = ["global-database-read-only"];
    const transcriptKey = ["local-agent-transcript", "/project", "session"];
    act(() => {
      client.setQueryData(transcriptKey, "private transcript");
      client.setQueryData(lockKey, { enabled: false, enforcedByPolicy: false });
      localStorage.setItem(localAgentSessions.PROVIDER_SESSIONS_STORAGE_KEY, "old");
    });
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Advanced" }, { timeout: 5_000 }));
    const button = screen.getByRole("button", { name: "Factory reset…" });
    fireEvent.click(button);
    expect(await screen.findByText("Reset rolled back")).toBeVisible();
    expect(localStorage.getItem(localAgentSessions.PROVIDER_SESSIONS_STORAGE_KEY)).toBe("old");
    expect(client.getQueryData(lockKey)).toMatchObject({ enabled: false });
    expect(workspaceGeneration()).toBeNull();
    expect(client.getQueryData(transcriptKey)).toBe("private transcript");

    fireEvent.click(button);
    expect(await screen.findByText(/Local data was reset.*connection credentials.*GitHub cleanup.*MCP credentials.*restart/)).toBeVisible();
    expect(screen.getByText(/Local data was reset/).textContent?.match(/restart Nodal Studio/g)).toHaveLength(1);
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    expect(localStorage.getItem(localAgentSessions.PROVIDER_SESSIONS_STORAGE_KEY)).toBeNull();
    expect(client.getQueryData(lockKey)).toMatchObject({ enabled: true });
    expect(workspaceGeneration()).toBe("new-workspace");
    expect(client.getQueryData(transcriptKey)).toBeUndefined();
    expect(reset).toHaveBeenCalledTimes(2);
    expect(reset).toHaveBeenLastCalledWith("DELETE LOCAL DATA");
  });
  it("closes Settings and clears the workspace when WebView storage stays unavailable after reset", async () => {
    vi.spyOn(getPlatform(), "factoryReset").mockResolvedValue({ affected: 2, workspaceResetGeneration: "new-workspace", pendingCredentialCleanup: false, pendingGithubCleanup: false, pendingMcpCleanup: true, cacheCleanupFailed: false });
    // Desktop settings writes use IPC and do not touch WebView storage.
    vi.spyOn(getPlatform(), "updateAppSettings").mockResolvedValue(defaultEffectiveSettings());
    vi.spyOn(window, "prompt").mockReturnValue("DELETE LOCAL DATA");
    const client = await mount("desktop");
    const workspace = "reset-workspace";
    saveQuerySession(workspace, { ...loadQuerySession(workspace), draft: "SELECT 42" });
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Advanced" }, { timeout: 5_000 }));
    localStorage.setItem(localAgentSessions.PROVIDER_SESSIONS_STORAGE_KEY, "old");
    const deny = () => { throw new DOMException("Denied", "SecurityError"); };
    const remove = vi.spyOn(localStorage, "removeItem").mockImplementation(deny);
    vi.spyOn(localStorage, "setItem").mockImplementation(deny);
    fireEvent.click(screen.getByRole("button", { name: "Factory reset…" }));
    expect(await screen.findByText(/Local data was reset.*MCP credentials.*Some local caches/)).toBeVisible();
    expect(remove).toHaveBeenCalledWith(localAgentSessions.PROVIDER_SESSIONS_STORAGE_KEY);
    expect(remove).toHaveBeenCalledWith("nodalstudio.query-draft.v1:reset-workspace");
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    expect(client.getQueryData(["global-database-read-only"])).toMatchObject({ enabled: true });
    expect(loadQuerySession(workspace).draft).toBe("");
    expect(workspaceStorage.getItem(localAgentSessions.PROVIDER_SESSIONS_STORAGE_KEY)).toBeNull();
    remove.mockRestore();
    expect(clearQuerySessions()).toBe(true);
  });
  it("restores Docs without a database and waits for a folder before saving a reply", async () => {
    localStorage.setItem("nodalstudio:last-workspace-mode", "docs");
    vi.spyOn(docs, "folders").mockResolvedValue([]);
    const open = vi.spyOn(docs, "open");
    await mount("desktop", "community");
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(await screen.findByRole("button", { name: "Open folder…" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Docs" })).toHaveAttribute("aria-pressed", "true");
    fireEvent(window, new CustomEvent("nodalstudio:save-reply", { detail: "just this reply" }));
    expect(await screen.findByText("Open a folder to save this reply as a document.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(open).not.toHaveBeenCalled();
  });
  it("keeps local Docs unavailable in the web viewer", async () => {
    localStorage.setItem("nodalstudio:last-workspace-mode", "docs");
    const folders = vi.spyOn(docs, "folders").mockResolvedValue([]);
    await mount("web");
    expect(screen.queryByRole("button", { name: "Docs" })).not.toBeInTheDocument();
    expect(folders).not.toHaveBeenCalled();
  });
  it("starts in Model with no Changes segment before a source is selected", async () => {
    await mount("desktop");
    const navigation = within(screen.getByRole("group", { name: "View mode" }));
    expect(navigation.getByRole("button", { name: "Model" })).toHaveAttribute("aria-pressed", "true");
    expect(navigation.queryByRole("button", { name: "Changes" })).not.toBeInTheDocument();
  });
  it("keeps desktop Agents visible when worktree navigation is available", async () => {
    const platform = getPlatform();
    Object.defineProperty(platform, "codeReview", {
      configurable: true,
      value: { current: vi.fn().mockResolvedValue(null), switchWorktree: vi.fn() },
    });
    try {
      await mount("desktop", "community");
      const navigation = within(screen.getByRole("group", { name: "View mode" }));
      const agents = navigation.getByRole("button", { name: "Agents" });
      const model = navigation.getByRole("button", { name: "Model" });
      fireEvent.click(model);
      fireEvent.click(agents);
      // This integration assertion depends on the lazy workspace module, not transform speed.
      await act(async () => { await vi.dynamicImportSettled(); });
      const agentsWorkspace = await screen.findByRole("region", { name: "Agents" });
      expect(agentsWorkspace).toBeVisible();
      fireEvent.click(model);
      expect(agentsWorkspace).not.toBeVisible();
      fireEvent.click(agents);
      expect(agentsWorkspace).toBeVisible();
    } finally {
      Reflect.deleteProperty(platform, "codeReview");
    }
  });
  it.each([
    { distribution: "macAppStore", mode: "sandboxed" },
    { distribution: "community", mode: "full" },
  ] as const)("opens the SSH sidebar from the terminal on $distribution", async ({ distribution, mode }) => {
    const platform = getPlatform();
    Object.defineProperty(platform, "terminal", { configurable: true, value: {} });
    Object.defineProperty(platform, "ops", { configurable: true, value: {} });
    try {
      await mount("desktop", distribution, { terminalAvailable: true, opsSsh: mode });
      fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
      expect(await screen.findByLabelText("Terminal capability")).toHaveTextContent(mode);
      expect(screen.getByRole("button", { name: "Hide Ops SSH sidebar" })).toBeVisible();
    } finally {
      Reflect.deleteProperty(platform, "terminal");
      Reflect.deleteProperty(platform, "ops");
    }
  });
  it("opens Code from the desktop navigation without a database and selects a project", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const platform = getPlatform();
    const current = vi.fn().mockResolvedValue(null);
    const project = { id: "project", key: "project-key", name: "review-fixture", baseline: null, git: "folder" };
    const choose = vi.fn().mockResolvedValue(project);
    const changes = vi.fn().mockResolvedValue({ files: [], limited: false });
    const directory = vi.fn().mockResolvedValue({ entries: [], limited: false });
    const paths = vi.fn().mockResolvedValue({ paths: [], limited: false });
    const searchContent = vi.fn();
    const documentOutline = vi.fn();
    Object.defineProperty(platform, "codeReview", { configurable: true, value: { current, choose, changes, directory, paths, searchContent, documentOutline } });
    Object.defineProperty(platform, "terminal", { configurable: true, value: {} });
    try {
      await mount("desktop", "community", { terminalAvailable: true });
      const navigation = within(screen.getByRole("group", { name: "View mode" }));
      expect(navigation.getAllByRole("button").map((button) => button.textContent)).toEqual(["Code", "Agents", "Terminal", "Model", "Database", "Docs"]);
      const code = navigation.getByRole("button", { name: "Code" });
      const agents = navigation.getByRole("button", { name: "Agents" });
      const terminal = navigation.getByRole("button", { name: "Terminal" });
      expect(code).toHaveAttribute("aria-keyshortcuts", "Meta+1");
      expect(agents).toHaveAttribute("aria-keyshortcuts", "Meta+2");
      expect(terminal).toHaveAttribute("aria-keyshortcuts", "Meta+3");
      expect(navigation.getByRole("button", { name: "Docs" })).toHaveAttribute("aria-keyshortcuts", "Meta+6");
      fireEvent.keyDown(document.body, { key: "P", metaKey: true, shiftKey: true });
      const palette = within(screen.getByRole("dialog", { name: "Command palette" }));
      expect(palette.getByRole("option", { name: "Code Review" })).toHaveTextContent("⌘1");
      expect(palette.getByRole("option", { name: "Open Agents" })).toHaveTextContent("⌘2");
      expect(palette.getByRole("option", { name: "Terminal" })).toHaveTextContent("⌘3");
      fireEvent.keyDown(palette.getByRole("combobox"), { key: "Escape" });
      expect(code).toHaveAttribute("aria-pressed", "true");
      expect(fireEvent.keyDown(document.body, { key: "4", metaKey: true })).toBe(false);
      const headerToggle = screen.getByRole("button", { name: /collapse left sidebar/i });
      expect(fireEvent.keyDown(document.body, { key: "1", metaKey: true })).toBe(false);
      expect(code).toHaveAttribute("aria-pressed", "true");
      expect(screen.queryByRole("combobox", { name: "Search schema" })).not.toBeInTheDocument();
      await act(async () => { await vi.dynamicImportSettled(); });
      const review = await screen.findByRole("region", { name: "Code Review" });
      expect(await within(review).findByText("Code Review")).toBeVisible();
      await screen.findByRole("button", { name: "Open Folder…" });
      const search = screen.getByRole("button", { name: "Search project files and content…" });
      expect(search.closest("header.topbar")).toBeTruthy();
      search.focus();
      fireEvent.click(search);
      const quickOpen = await screen.findByRole("combobox", { name: "Open File Quickly" });
      expect(quickOpen).toHaveFocus();
      expect(screen.getByRole("button", { name: "Project Content" })).toBeVisible();
      expect(paths).toHaveBeenCalledWith(project.id);
      fireEvent.keyDown(quickOpen, { key: "Escape" });
      expect(search).toHaveFocus();
      expect(screen.queryByRole("dialog", { name: "Open File Quickly" })).not.toBeInTheDocument();
      expect(await screen.findByRole("heading", { name: "review-fixture" })).toBeVisible();
      expect(current).toHaveBeenCalledOnce();
      expect(choose).toHaveBeenCalledOnce();
      expect(directory).toHaveBeenCalledWith(project.id, "", "visible");
      const codeRail = within(screen.getByRole("navigation", { name: "Project navigator" }));
      const [files, nextTool] = codeRail.getAllByRole("button");
      expect(files).toHaveAttribute("data-navigation-item", "files");
      fireEvent.keyDown(files, { key: "ArrowDown", altKey: true, shiftKey: true });
      expect(codeRail.getAllByRole("button").slice(0, 2)).toEqual([nextTool, files]);
      const codeReorderFeedback = within(screen.getByRole("group", { name: "Navigation order" }));
      fireEvent.click(codeReorderFeedback.getByRole("button", { name: "Undo" }));
      expect(codeRail.getAllByRole("button").slice(0, 2)).toEqual([files, nextTool]);
      expect(codeReorderFeedback.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
      const sidebar = screen.getByRole("complementary", { name: "Project files" });
      expect(screen.getByRole("button", { name: "Hide project sidebar" })).toBe(headerToggle);
      expect(headerToggle).toHaveAttribute("aria-controls", sidebar.id);
      fireEvent.click(headerToggle);
      expect(screen.getByRole("button", { name: "Show project sidebar" })).toHaveAttribute("aria-expanded", "false");
      expect(sidebar).not.toBeVisible();
      fireEvent.click(headerToggle);
      expect(sidebar).toBeVisible();
      const outline = screen.getByRole("button", { name: "Show Code sidebar" });
      expect(outline).toBe(outline.closest("header.topbar")?.lastElementChild);
      fireEvent.click(outline);
      const panel = screen.getByRole("complementary", { name: "Outline" });
      expect(outline).toHaveAttribute("aria-controls", panel.id);
      expect(outline).toHaveAttribute("aria-expanded", "true");
      expect(outline).toHaveAccessibleName("Hide Code sidebar");
      expect(documentOutline).not.toHaveBeenCalled();
      fireEvent.click(outline);
      expect(panel).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "New code draft" }));
      const draft = await screen.findByRole("textbox", { name: "Untitled-1" });
      draft.focus();
      expect(fireEvent.keyDown(draft, { key: "3", metaKey: true })).toBe(false);
      expect(terminal).toHaveAttribute("aria-pressed", "true");
      const terminalInput = await screen.findByRole("textbox", { name: "Terminal input" });
      terminalInput.focus();
      const detailsToggle = screen.getByRole("button", { name: "Show Terminal details" });
      expect(detailsToggle).toBe(detailsToggle.closest("header.topbar")?.lastElementChild);
      expect(detailsToggle).toHaveAttribute("aria-expanded", "false");
      expect(fireEvent.keyDown(terminalInput, { key: "I", metaKey: true, shiftKey: true })).toBe(false);
      const details = screen.getByRole("complementary", { name: "Session details" });
      expect(detailsToggle).toHaveAttribute("aria-controls", details.id);
      expect(detailsToggle).toHaveAccessibleName("Hide Terminal details");
      expect(fireEvent.keyDown(terminalInput, { key: "1", metaKey: true })).toBe(false);
      expect(terminal).toHaveAttribute("aria-pressed", "true");
      expect(fireEvent.keyDown(terminalInput, { key: "1", ctrlKey: true, metaKey: true })).toBe(false);
      expect(code).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("button", { name: "Show Code sidebar" })).toHaveAttribute("aria-expanded", "false");
      expect(fireEvent.keyDown(document.body, { key: "2", metaKey: true })).toBe(false);
      expect(agents).toHaveAttribute("aria-pressed", "true");

      code.focus();
      fireEvent.keyDown(code, { key: "ArrowRight", altKey: true, shiftKey: true });
      fireEvent.keyDown(code, { key: "ArrowRight", altKey: true, shiftKey: true });
      expect(navigation.getAllByRole("button").map((button) => button.textContent)).toEqual(["Agents", "Terminal", "Code", "Model", "Database", "Docs"]);
      expect(code).toHaveFocus();
      expect(code).toHaveAttribute("aria-keyshortcuts", "Meta+3");
      expect(agents).toHaveAttribute("aria-keyshortcuts", "Meta+1");
      fireEvent.keyDown(document.body, { key: "3", metaKey: true });
      expect(code).toHaveAttribute("aria-pressed", "true");
      fireEvent.keyDown(document.body, { key: "1", metaKey: true });
      expect(agents).toHaveAttribute("aria-pressed", "true");
      expect(await screen.findByRole("complementary", { name: "Agents" })).toBeVisible();
      expect(screen.queryByRole("navigation", { name: "Projects & Task Queue" })).not.toBeInTheDocument();
    } finally {
      Reflect.deleteProperty(platform, "codeReview");
      Reflect.deleteProperty(platform, "terminal");
    }
  });
  it("opens Cloud Sync directly from the desktop toolbar without a data source", async () => {
    await mount("desktop");
    const tools = within(screen.getByRole("group", { name: "Application tools" }));
    expect(tools.queryByRole("button", { name: "Open command palette" })).not.toBeInTheDocument();
    fireEvent.click(tools.getByRole("button", { name: "Open Cloud Sync" }));
    const settings = within(await screen.findByRole("dialog", { name: "Settings" }));
    expect(settings.getByRole("button", { name: "Cloud Sync" })).toHaveAttribute("aria-current", "page");
    expect(settings.getByRole("heading", { name: "Personal Connection Sync" })).toBeVisible();
    expect(window.location.hash).toBe("#/settings/cloud");
  });
  it("keeps a held Command in navigation even when switching into the terminal moves focus", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const platform = getPlatform();
    Object.defineProperty(platform, "terminal", { configurable: true, value: {} });
    try {
      await mount("desktop", "community", { terminalAvailable: true });
      const terminal = screen.getByRole("button", { name: "Terminal" });
      const agents = screen.getByRole("button", { name: "Agents" });
      fireEvent.keyDown(document.body, { key: "Meta", metaKey: true });
      fireEvent.keyDown(document.body, { key: "2", metaKey: true });
      expect(terminal).toHaveAttribute("aria-pressed", "true");
      const input = await screen.findByRole("textbox", { name: "Terminal input" });
      input.focus();
      // A second Meta keydown while already held must not overwrite the locked workspace scope.
      fireEvent.keyDown(input, { key: "Meta", metaKey: true });
      fireEvent.keyDown(input, { key: "1", metaKey: true });
      expect(agents).toHaveAttribute("aria-pressed", "true");
      fireEvent.keyUp(window, { key: "Meta" });
      fireEvent.click(terminal);
      fireEvent.keyDown(input, { key: "1", metaKey: true });
      expect(terminal).toHaveAttribute("aria-pressed", "true");
    } finally {
      Reflect.deleteProperty(platform, "terminal");
    }
  });
  it("routes Cmd+T from Terminal and Database modes via keyboard and native New Tab menu", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const platform = getPlatform();
    const opened = vi.fn();
    let nativeNewTab: (() => void) | undefined;
    Object.defineProperty(platform, "terminal", { configurable: true, value: {} });
    Object.defineProperty(platform, "onNativeNewTabShortcut", { configurable: true, value: (listener: () => void) => {
      nativeNewTab = listener;
      return Promise.resolve(() => { nativeNewTab = undefined; });
    } });
    window.addEventListener("nodalstudio:terminal-new-tab", opened);
    try {
      await mount("desktop", "community", { terminalAvailable: true });
      const terminal = screen.getByRole("button", { name: "Terminal" });
      fireEvent.keyDown(terminal, { key: "t", metaKey: true });
      act(() => nativeNewTab?.());
      expect(opened).not.toHaveBeenCalled();

      fireEvent.click(terminal);
      const input = await screen.findByRole("textbox", { name: "Terminal input" });
      expect(fireEvent.keyDown(input, { key: "t", metaKey: true })).toBe(false);
      expect(fireEvent.keyDown(terminal, { key: "t", metaKey: true })).toBe(false);
      fireEvent.keyDown(input, { key: "t", metaKey: true, repeat: true });
      fireEvent.keyDown(input, { key: "t", metaKey: true, isComposing: true });
      act(() => nativeNewTab?.());
      expect(opened).toHaveBeenCalledTimes(3);

      fireEvent.keyDown(input, { key: "P", metaKey: true, shiftKey: true });
      expect(await screen.findByRole("dialog", { name: "Command palette" })).toBeVisible();
      act(() => nativeNewTab?.());
      expect(opened).toHaveBeenCalledTimes(3);
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });

      // In Database mode, Cmd+T opens a new SQL tab.
      fireEvent.click(screen.getByRole("button", { name: "Model" }));
      fireEvent.click(screen.getByRole("button", { name: "Load PostgreSQL fixture" }));
      fireEvent.click(screen.getByRole("button", { name: "Database" }));
      act(() => nativeNewTab?.());
      expect(await screen.findByRole("tab", { name: "SQL 1" })).toBeVisible();
      const editor = await screen.findByRole("textbox", { name: "SQL editor" });
      act(() => editor.focus());
      fireEvent.compositionStart(editor);
      act(() => nativeNewTab?.());
      expect(screen.queryByRole("tab", { name: "SQL 2" })).not.toBeInTheDocument();
      fireEvent.compositionEnd(editor);
      expect(fireEvent.keyDown(document.body, { key: "t", metaKey: true })).toBe(false);
      expect(await screen.findByRole("tab", { name: "SQL 2" })).toBeVisible();
    } finally {
      window.removeEventListener("nodalstudio:terminal-new-tab", opened);
      Reflect.deleteProperty(platform, "onNativeNewTabShortcut");
      Reflect.deleteProperty(platform, "terminal");
    }
  });
  it("keeps the native Code View menu in sync with shortcuts and the command palette", async () => {
    const platform = getPlatform();
    let nativeView: ((action: CodeViewAction) => void) | undefined;
    localStorage.setItem("nodalstudio:last-workspace-mode", "explore");
    const sync = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(platform, "syncCodeViewMenu", { configurable: true, value: sync });
    Object.defineProperty(platform, "onNativeCodeView", { configurable: true, value: (listener: typeof nativeView) => {
      nativeView = listener;
      return Promise.resolve(() => { nativeView = undefined; });
    } });
    Object.defineProperty(platform, "codeReview", { configurable: true, value: {
      current: () => Promise.resolve({ id: "view", key: "view", name: "View project", git: "folder", baseline: null }),
      changes: () => Promise.resolve({ files: [], limited: false }),
      directory: () => Promise.resolve({ entries: [{ name: "view.txt", path: "view.txt", directory: false }], limited: false }),
      file: () => Promise.resolve({ before: null, after: { state: "text", text: "one long line" }, evidence: null, indexOnly: false }),
      searchContent: () => Promise.resolve({ files: [], limited: false }),
    } });
    try {
      await mount("desktop");
      expect(sync).toHaveBeenLastCalledWith(null);
      fireEvent.click(screen.getByRole("button", { name: "Code" }));
      fireEvent.click(await screen.findByRole("button", { name: "view.txt" }));
      const editor = await screen.findByRole("textbox", { name: "view.txt" });
      expect(sync).toHaveBeenLastCalledWith({ project: true, search: true, git: false, wordWrap: false });
      act(() => nativeView?.("word-wrap"));
      expect(editor).toHaveClass("cm-lineWrapping");
      expect(sync).toHaveBeenLastCalledWith(expect.objectContaining({ wordWrap: true }));
      fireEvent.keyDown(editor, { key: "z", code: "KeyZ", altKey: true });
      expect(editor).not.toHaveClass("cm-lineWrapping");
      expect(sync).toHaveBeenLastCalledWith(expect.objectContaining({ wordWrap: false }));
      act(() => nativeView?.("project-search"));
      expect(document.activeElement).toHaveAttribute("data-code-content-field");
      act(() => nativeView?.("files"));
      expect(screen.getByRole("tree", { name: "Files" })).toBeVisible();
      act(() => nativeView?.("command-palette"));
      const palette = within(screen.getByRole("dialog", { name: "Command palette" }));
      fireEvent.change(palette.getByRole("combobox"), { target: { value: "word wrap" } });
      fireEvent.click(palette.getByRole("option", { name: "Toggle Word Wrap" }));
      expect(editor).toHaveClass("cm-lineWrapping");
      fireEvent.click(screen.getByRole("button", { name: "Model" }));
      expect(sync).toHaveBeenLastCalledWith(null);
      act(() => nativeView?.("word-wrap"));
      expect(editor).toHaveClass("cm-lineWrapping");
    } finally {
      Reflect.deleteProperty(platform, "onNativeCodeView");
      Reflect.deleteProperty(platform, "syncCodeViewMenu");
      Reflect.deleteProperty(platform, "codeReview");
    }
  });

  it("rechecks Code before committing a native Quit requested during an edit", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const platform = getPlatform();
    const quit = vi.fn().mockResolvedValue(undefined);
    let nativeQuit: (() => void) | undefined;
    Object.defineProperty(platform, "codeReview", { configurable: true, value: {
      current: () => Promise.resolve(null), choose: vi.fn(), changes: vi.fn(), file: vi.fn(), directory: vi.fn(),
    } });
    Object.defineProperty(platform, "quitFromKeyboard", { configurable: true, value: quit });
    Object.defineProperty(platform, "onNativeQuit", { configurable: true, value: (listener: () => void) => {
      nativeQuit = listener;
      return Promise.resolve(() => { nativeQuit = undefined; });
    } });
    const edits = projectEdits(platform.codeReview!, "local");
    try {
      await mount("desktop");
      await waitFor(() => expect(nativeQuit).toBeDefined());
      act(() => {
        nativeQuit?.();
        edits.change("file.ts", "v1", EditorState.create().doc, EditorState.create({ doc: "changed" }));
      });
      expect(await screen.findByText(/discard your changes and drafts in Code/)).toBeVisible();
      expect(quit).not.toHaveBeenCalled();
      edits.close(["file.ts"]);
      act(() => { nativeQuit?.(); nativeQuit?.(); });
      await waitFor(() => expect(quit).toHaveBeenCalledOnce());
    } finally {
      Reflect.deleteProperty(platform, "onNativeQuit");
      Reflect.deleteProperty(platform, "quitFromKeyboard");
      Reflect.deleteProperty(platform, "codeReview");
    }
  });

  it("routes the native Close shortcut to the active Code file and otherwise closes the window", async () => {
    const platform = getPlatform();
    let nativeClose: ((close: () => void) => void) | undefined;
    const closeWindow = vi.fn();
    const project = { id: "close-file", key: "close-file", name: "Keyboard project", baseline: null, git: "folder" };
    Object.defineProperty(platform, "codeReview", { configurable: true, value: {
      current: () => Promise.resolve(project),
      changes: () => Promise.resolve({ files: [], limited: false }),
      directory: () => Promise.resolve({ entries: [{ name: "main.py", path: "main.py", directory: false }], limited: false }),
      file: () => Promise.resolve({ before: null, after: { state: "text", text: "pass" }, evidence: null, indexOnly: false }),
    } });
    Object.defineProperty(platform, "onNativeCloseShortcut", { configurable: true, value: (listener: typeof nativeClose) => {
      nativeClose = listener;
      return Promise.resolve(() => { nativeClose = undefined; });
    } });
    try {
      await mount("desktop");
      fireEvent.click(screen.getByRole("button", { name: "Code" }));
      fireEvent.click(await screen.findByRole("button", { name: "main.py" }));
      const files = await screen.findByRole("navigation", { name: "Open files" });
      expect(within(files).getByRole("button", { name: "main.py" })).toBeVisible();
      act(() => nativeClose?.(closeWindow));
      expect(within(files).queryByRole("button", { name: "main.py" })).not.toBeInTheDocument();
      act(() => nativeClose?.(closeWindow));
      expect(closeWindow).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Model" }));
      act(() => nativeClose?.(closeWindow));
      expect(closeWindow).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(platform, "onNativeCloseShortcut");
      Reflect.deleteProperty(platform, "codeReview");
    }
  });

  it("allows the terminal to finish composing before native Close or application shortcuts", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const platform = getPlatform();
    const closed = vi.fn();
    const closeWindow = vi.fn();
    let nativeClose: ((close: () => void) => void) | undefined;
    Object.defineProperty(platform, "terminal", { configurable: true, value: {} });
    Object.defineProperty(platform, "onNativeCloseShortcut", { configurable: true, value: (listener: typeof nativeClose) => {
      nativeClose = listener;
      return Promise.resolve(() => { nativeClose = undefined; });
    } });
    window.addEventListener("nodalstudio:terminal-close", closed);
    try {
      await mount("desktop", "community", { terminalAvailable: true });
      const terminal = screen.getByRole("button", { name: "Terminal" });
      fireEvent.click(terminal);
      const input = await screen.findByRole("textbox", { name: "Terminal input" });
      const composition = document.createElement("div");
      composition.className = "composition-view active";
      input.parentElement!.append(composition);
      input.focus();
      act(() => nativeClose?.(closeWindow));
      expect(closed).not.toHaveBeenCalled();
      expect(fireEvent.keyDown(input, { key: "4", metaKey: true })).toBe(true);
      expect(terminal).toHaveAttribute("aria-pressed", "true");
      composition.classList.remove("active");
      act(() => nativeClose?.(closeWindow));
      expect(closed).toHaveBeenCalledOnce();
      expect(closeWindow).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("nodalstudio:terminal-close", closed);
      Reflect.deleteProperty(platform, "onNativeCloseShortcut");
      Reflect.deleteProperty(platform, "terminal");
    }
  });
  it("offers bottom Code Checks independently of the Mac App Store outline capability", async () => {
    const platform = getPlatform();
    const documentOutline = vi.fn();
    Object.defineProperty(platform, "codeReview", { configurable: true, value: {
      current: () => Promise.resolve({ id: "project", key: "folder", name: "Local folder", baseline: null, git: "folder" }),
      changes: () => Promise.resolve({ files: [], limited: false }),
      directory: () => Promise.resolve({ entries: [], limited: false }),
      documentOutline,
    } });
    try {
      await mount("desktop", "macAppStore");
      fireEvent.click(screen.getByRole("button", { name: "Code" }));
      await screen.findByRole("heading", { name: "Local folder" });
      expect(screen.queryByRole("button", { name: "Show Code sidebar" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /^Show Checks/ }));
      const panel = within(screen.getByRole("complementary", { name: "Checks" }));
      expect(panel.getByRole("button", { name: "Check Current File" })).toBeDisabled();
      expect(documentOutline).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(platform, "codeReview");
    }
  });
  it("updates the Cloud Sync badge as the folder status changes and removes it when healthy", async () => {
    vi.spyOn(getPlatform(), "getConnectionFolderStatus").mockResolvedValue({ ...folderStatus, folder: null, library: null, provider: null });
    const client = await mount("desktop");
    const button = screen.getByRole("button", { name: "Open Cloud Sync" });
    await waitFor(() => expect(button).toHaveAccessibleDescription("Sync is off"));
    expect(button.querySelector(".connection-folder-badge")).toHaveTextContent("−");

    const states = [
      { details: { problem: "cannotWrite", pending: 1 }, description: "Sync failed", tone: "danger" },
      { details: { problem: "folderWaiting" }, description: "Waiting for the sync files to become available on this device.", tone: "neutral" },
      { details: { paused: true }, description: "Paused", tone: "neutral" },
      { details: { pending: 1 }, description: "Connection updates available", tone: "accent" },
    ];
    for (const { details, description, tone } of states) {
      act(() => { client.setQueryData(["connection-folder-status"], { ...folderStatus, ...details }); });
      await waitFor(() => expect(button).toHaveAccessibleDescription(description));
      expect(button.querySelector(".connection-folder-badge")).toHaveAttribute("data-tone", tone);
    }
    act(() => { client.setQueryData(["connection-folder-status"], folderStatus); });
    await waitFor(() => expect(button.querySelector(".connection-folder-badge")).not.toBeInTheDocument());
  });
  it("surfaces a connection merge failure after leaving Settings and clears it on retry", async () => {
    const platform = getPlatform();
    vi.spyOn(platform, "getConnectionFolderStatus").mockResolvedValue({ ...folderStatus, pending: 1, pendingId: "pending" });
    vi.spyOn(platform, "previewConnectionFolderUpdates").mockResolvedValue({
      token: "reviewed", outgoing: 0, createsLibrary: false, deferredIncoming: false,
      rows: [{ action: "add", existing: null, connection: {
        displayName: "Fixture", databaseType: "postgreSql", host: "local.example", port: 5432,
        database: "fixture", username: "reader", sslMode: "verifyFull", ssh: null,
      } }],
    });
    vi.spyOn(platform, "applyConnectionFolderUpdates").mockRejectedValueOnce("stalePreview").mockResolvedValueOnce(folderStatus);
    await mount("desktop");

    const button = screen.getByRole("button", { name: "Open Cloud Sync" });
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole("button", { name: "Preview Updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Merge" }));
    const changed = "The file or saved connections changed. Preview the merge again.";
    expect(await screen.findByRole("alert")).toHaveTextContent(changed);
    const settings = within(screen.getByRole("dialog", { name: "Settings" }));
    fireEvent.click(settings.getByRole("button", { name: "← Back" }));
    expect(button).toHaveAttribute("aria-description", "Merge failed");
    expect(button.querySelector(".connection-folder-badge")).toHaveAttribute("data-tone", "danger");

    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(changed);
    fireEvent.click(screen.getByRole("button", { name: "Preview Updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Merge" }));
    expect(await screen.findByText("Reviewed connection updates were merged.")).toBeVisible();
    expect(button.querySelector(".connection-folder-badge")).not.toBeInTheDocument();
  });
  it.each([
    { platform: "MacIntel", modifier: "metaKey", modifierKey: "Meta", shortcut: "Meta", hint: "⌘3" },
    { platform: "Win32", modifier: "ctrlKey", modifierKey: "Control", shortcut: "Control", hint: "Ctrl+3" },
  ])("switches visible workspaces by position from the SQL editor on $platform", async ({ platform, modifier, modifierKey, shortcut, hint }) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    await mount("desktop");
    const navigation = within(screen.getByRole("group", { name: "View mode" }));
    expect(navigation.queryByRole("button", { name: "Ontology" })).not.toBeInTheDocument();
    expect(navigation.queryByRole("button", { name: "Query" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load PostgreSQL fixture" }));
    const agents = navigation.getByRole("button", { name: "Agents" });
    const model = navigation.getByRole("button", { name: "Model" });
    const database = navigation.getByRole("button", { name: "Database" });
    expect(agents).toHaveAttribute("aria-keyshortcuts", `${shortcut}+1`);
    expect(model).toHaveAttribute("aria-keyshortcuts", `${shortcut}+2`);
    expect(database).toHaveAttribute("aria-keyshortcuts", `${shortcut}+3`);
    expect(fireEvent.keyDown(document.body, { key: "3", [modifier]: true })).toBe(false);
    expect(database).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getAllByRole("button", { name: "New SQL" })[0]);
    const editor = await screen.findByRole("textbox", { name: "SQL editor" });
    expect(fireEvent.keyDown(editor, { key: "2", [modifier]: true })).toBe(false);
    expect(model).toHaveAttribute("aria-pressed", "true");
    expect(fireEvent.keyDown(document.body, { key: "3", [modifier]: true })).toBe(false);
    expect(database).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(document.body, { key: "P", [modifier]: true, shiftKey: true });
    const option = screen.getByRole("option", { name: "Open Database" });
    expect(option).toHaveTextContent(hint);
    fireEvent.click(option);
    expect(database).toHaveAttribute("aria-pressed", "true");

    // Holding Command/Ctrl reveals floating shortcut badges on top-level workspace tabs.
    fireEvent.keyDown(window, { key: modifierKey, [modifier]: true });
    await waitFor(() => {
      expect(database.querySelector(".segmented-shortcut-badge")).toHaveTextContent(hint);
    });
    fireEvent.keyUp(window, { key: modifierKey });
    expect(database.querySelector(".segmented-shortcut-badge")).not.toBeInTheDocument();
  });
  it("leaves the browser’s numbered tab shortcut available in the web viewer", async () => {
    await mount("web");
    expect(screen.queryByRole("button", { name: "Open Cloud Sync" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load PostgreSQL fixture" }));
    const navigation = within(screen.getByRole("group", { name: "View mode" }));
    const database = navigation.getByRole("button", { name: "Database" });
    fireEvent.click(database);
    expect(fireEvent.keyDown(document.body, { key: "1", metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: "1", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: "4", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: "5", metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: "6", ctrlKey: true })).toBe(true);
    expect(database).toHaveAttribute("aria-pressed", "true");
  });
  it.each([1, 2])("shows the MySQL history comparison empty state with %s saved versions", async (count) => {
    vi.spyOn(getPlatform(), "listRecentSnapshotIds").mockResolvedValue(Array.from({ length: count }, (_, i) => `snapshot-${i}`));
    vi.spyOn(getPlatform(), "listSnapshots").mockResolvedValue(Array.from({ length: count }, (_, i) => ({
      id: `snapshot-${i}`, sourceId: "mysql", capturedAt: reportSnapshot.capturedAt,
      fingerprint: `${i}`, databaseName: reportSnapshot.database.name, schemaCount: 1, tableCount: 3,
    })));
    await mount("desktop");
    fireEvent.click(screen.getByRole("button", { name: "Load MySQL fixture" }));
    fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
    fireEvent.click(screen.getByRole("button", { name: "History comparison" }));
    expect(await screen.findByText(count === 1 ? "Your first snapshot is the starting point." : "Choose two snapshots to compare.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open history" }));
    expect(screen.getByRole("button", { name: "History" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Model" })).toHaveAttribute("aria-pressed", "true");
  });
  it.each(["desktop", "web"] as const)("uses the matrix to restrict query entry points in %s", async (kind) => {
    await mount(kind);
    fireEvent.click(screen.getByRole("button", { name: "Load PostgreSQL fixture" }));
    expect(screen.getByRole("button", { name: "Canvas query shortcut" })).toHaveProperty("disabled", kind === "web");
    fireEvent.click(screen.getByRole("button", { name: "Database" }));
    if (kind === "web") {
      expect(screen.queryByRole("button", { name: "New SQL" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "AI Canvas" })).not.toBeInTheDocument();
    } else {
      expect(screen.getAllByRole("button", { name: "New SQL" }).length).toBeGreaterThan(0);
    }
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("button", { name: "Load MySQL fixture" }));
    expect(screen.getByRole("button", { name: "Canvas query shortcut" })).toHaveProperty("disabled", kind === "web");
  });
  it("opens the matrix from the command palette and supplies the loaded MySQL context", async () => {
    await mount("desktop"); fireEvent.click(screen.getByRole("button", { name: "Load MySQL fixture" }));
    fireEvent.keyDown(document.body, { key: "P", ctrlKey: true, shiftKey: true });
    fireEvent.click(screen.getByRole("option", { name: /Open capability matrix/ }));
    const settings = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(settings).getByRole("columnheader", { name: "Desktop · MySQL Current" })).toHaveAttribute("data-current", "true");
    expect(window.location.hash).toBe("#/settings/capabilities");
  });
  it("finds native conversations in a saved folder from the command palette", async () => {
    const platform = getPlatform();
    const path = "/projects/folder";
    const list = vi.fn().mockResolvedValue({
      projects: [{ id: "saved-folder", name: "Folder", path, pinned: false }], groups: [],
    });
    Object.defineProperty(platform, "codeReview", {
      configurable: true,
      value: {
        current: vi.fn().mockResolvedValue({ id: "folder", key: "folder", savedProjectId: "saved-folder", name: "Folder", git: "folder" }),
        projects: { list },
      },
    });
    const sessions = vi.spyOn(localAgentSessions, "listLocalAgentSessions").mockResolvedValue([{
      localSessionId: "conversation", repositoryId: "folder", engine: "codex", profile: "fixture", source: "nodal",
      title: "Folder conversation", cwd: path, worktreePath: path, updatedAt: 1,
      providerSessionId: null, branch: null, roleId: null, taskId: null, compareRunId: null,
    }]);
    try {
      await mount("desktop", "community");
      fireEvent.keyDown(document.body, { key: "P", ctrlKey: true, shiftKey: true });
      expect(await screen.findByRole("option", { name: /Folder conversation/ })).toBeVisible();
      expect(list).toHaveBeenCalledOnce();
      expect(sessions).toHaveBeenCalledWith(path, null, 0);
    } finally {
      Reflect.deleteProperty(platform, "codeReview");
    }
  });
  it("shares current workspace availability and configured bindings with the command palette", async () => {
    const platform = getPlatform();
    const settings = await platform.getSettings();
    settings.app.shortcuts.bindings.openSettings = "Mod+Y";
    vi.spyOn(platform, "getSettings").mockResolvedValue(settings);
    const capture = vi.spyOn(platform, "capturePostgresSnapshot");
    await mount("desktop");
    const openPalette = () => fireEvent.keyDown(document.body, { key: "P", ctrlKey: true, shiftKey: true });
    openPalette();
    const options = () => within(screen.getByRole("dialog", { name: "Command palette" }));
    expect(options().queryByRole("option", { name: "Refresh schema" })).not.toBeInTheDocument();
    expect(options().queryByRole("option", { name: /fit.*canvas/i })).not.toBeInTheDocument();
    await waitFor(() => expect(options().getByRole("option", { name: "Open Settings" })).toHaveTextContent(/(?:⌘|Ctrl\+)Y/));
    fireEvent.keyDown(options().getByRole("combobox"), { key: "Escape" });

    fireEvent.click(screen.getByRole("button", { name: "Load PostgreSQL fixture" }));
    fireEvent.click(screen.getByRole("button", { name: "Database" }));
    openPalette();
    expect(options().getByRole("option", { name: "Refresh schema" })).toHaveTextContent(/(?:⌘|Ctrl\+)R/);
    expect(options().queryByRole("option", { name: /fit.*canvas/i })).not.toBeInTheDocument();
    expect(options().queryByRole("option", { name: "Toggle right inspector" })).not.toBeInTheDocument();
    fireEvent.keyDown(options().getByRole("combobox"), { key: "Escape" });

    fireEvent.click(screen.getAllByRole("button", { name: "New SQL" })[0]);
    await screen.findByRole("textbox", { name: "SQL editor" });
    openPalette();
    expect(options().getByRole("option", { name: "Refresh schema" })).toHaveTextContent(/^Refresh schema$/);
    fireEvent.keyDown(options().getByRole("combobox"), { key: "Escape" });
    fireEvent.keyDown(document.body, { key: "r", metaKey: true });
    expect(capture).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "y", metaKey: true });
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeVisible();
  });
});
