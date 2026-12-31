import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { defaultEffectiveSettings, getPlatform, type CaptureSnapshotResult, type DatabaseSnapshot, type DataSourceProfile, type TerminalPlatform } from "./platform";
import { reportSemantics, reportSnapshot } from "./test/schema-report-fixture";

const saved = { ...reportSnapshot, sourceId: "startup-source" };
const manual = { ...reportSnapshot, sourceId: "manual-source" };
vi.mock("./components/SchemaCanvas", () => ({ SchemaCanvas: ({ snapshot }: { snapshot: DatabaseSnapshot }) => <output data-testid="loaded-source">{snapshot.sourceId}</output> }));
vi.mock("./components/ConnectionPanel", () => ({ ConnectionPanel: ({ onSnapshot, onSourceOpenStart }: { onSnapshot: (result: CaptureSnapshotResult) => void; onSourceOpenStart: () => void }) => <>
  <button onClick={onSourceOpenStart}>Choose manual source</button>
  <button onClick={() => onSnapshot({ snapshot: manual, stored: false, changeSet: null })}>Finish manual open</button>
</> }));

function setup(autoConnect = false, intervalSeconds = 0, offline = false) {
  const platform = getPlatform();
  const settings = (id?: string) => {
    const value = defaultEffectiveSettings(id);
    value.app.legacyStorageMigrationVersion = 3;
    value.app.privacy.offlineMode = offline;
    value.app.general.lastSourceId = saved.sourceId;
    value.app.general.startPage = "lastDataSource";
    value.app.general.reopenLastWorkspace = true;
    if (value.source) {
      value.source.legacyStorageMigrationVersion = 3;
      value.source.refresh.autoConnect = autoConnect;
      value.source.refresh.intervalSeconds = intervalSeconds;
    }
    return value;
  };
  const readRuntime = vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind: "desktop", label: "Startup runtime", version: "test" });
  const listSources = vi.spyOn(platform, "listDataSources").mockResolvedValue([{ id: saved.sourceId } as DataSourceProfile]);
  const readSettings = vi.spyOn(platform, "getSettings").mockImplementation((id) => Promise.resolve(settings(id)));
  vi.spyOn(platform, "getSemantics").mockResolvedValue(reportSemantics);
  vi.spyOn(platform, "listRecentSnapshotIds").mockResolvedValue([saved.id]);
  const read = vi.spyOn(platform, "getSnapshot").mockResolvedValue(saved);
  const capture = vi.spyOn(platform, "capturePostgresSnapshot").mockResolvedValue({ snapshot: saved, stored: false, changeSet: null });
  const mount = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><App /></QueryClientProvider>);
  return { read, capture, mount, listSources, readSettings, readRuntime };
}

describe("startup workspace restoration", () => {
  beforeEach(() => { localStorage.clear(); window.history.replaceState(null, "", "/"); });
  afterEach(() => vi.restoreAllMocks());

  it("reopens the saved local model without a live connection when auto-connect is off", async () => {
    const { read, capture, mount } = setup();
    mount();
    expect(await screen.findByTestId("loaded-source")).toHaveTextContent(saved.sourceId);
    expect(read).toHaveBeenCalledWith(saved.id);
    expect(capture).not.toHaveBeenCalled();
  });

  it("waits for a successful explicit connection before estimates or background reads", async () => {
    const { capture, mount, listSources } = setup(false, 30);
    listSources.mockResolvedValue([{ id: saved.sourceId, database: saved.database.name, databaseType: "postgreSql", updatedAt: saved.capturedAt } as DataSourceProfile]);
    const counts = vi.spyOn(getPlatform(), "readTableRowCounts").mockResolvedValue([]);
    const query = vi.spyOn(getPlatform(), "executeReadonlyQuery");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      mount();
      const connect = await screen.findByRole("button", { name: "Connect and refresh" });
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(capture).not.toHaveBeenCalled();
      expect(counts).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      capture.mockRejectedValueOnce(new Error("offline"));
      fireEvent.click(connect);
      await waitFor(() => expect(connect).toBeEnabled());
      expect(screen.getByText(/^Local schema ·/)).toBeVisible();
      expect(counts).not.toHaveBeenCalled();
      fireEvent.click(connect);
      await waitFor(() => expect(counts).toHaveBeenCalledOnce());
      expect(capture).toHaveBeenCalledTimes(2);
      expect(capture).toHaveBeenLastCalledWith(saved.sourceId, "manual");
      expect(screen.queryByText(/^Local schema ·/)).toBeNull();
      expect(screen.getByText(/^Connected to /)).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads only the saved schema while offline even when auto-connect was enabled", async () => {
    const { capture, mount } = setup(true, 30, true);
    mount();
    expect(await screen.findByText(/^Offline · Local schema/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Connect and refresh" })).toBeNull();
    expect(capture).not.toHaveBeenCalled();
  });

  it("retains live auto-connect when explicitly enabled", async () => {
    const { capture, mount } = setup(true);
    mount();
    expect(await screen.findByTestId("loaded-source")).toHaveTextContent(saved.sourceId);
    expect(capture).toHaveBeenCalledWith(saved.sourceId, "background");
  });

  it.each([false, true])("skips a restored database whose server changed (auto-connect: %s)", async (autoConnect) => {
    const { read, capture, mount, listSources, readSettings } = setup(autoConnect);
    const server = { id: "startup-server", database: "", databaseType: "postgreSql", updatedAt: "2026-10-15T00:00:00Z" } as DataSourceProfile;
    listSources.mockResolvedValue([server, { ...server, id: saved.sourceId, database: saved.database.name, serverSourceId: server.id, updatedAt: "2026-10-14T00:00:00Z" }]);
    await act(async () => { mount(); await Promise.resolve(); });
    expect(readSettings).toHaveBeenCalled();
    expect(readSettings).not.toHaveBeenCalledWith(saved.sourceId);
    expect(read).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(screen.queryByTestId("loaded-source")).not.toBeInTheDocument();
  });

  it.each([false, true])("skips a database whose server was removed (auto-connect: %s)", async (autoConnect) => {
    const { read, capture, mount, listSources, readSettings } = setup(autoConnect);
    listSources.mockResolvedValue([{ id: saved.sourceId, databaseType: "postgreSql", database: saved.database.name, serverSourceId: "removed-server" } as DataSourceProfile]);
    await act(async () => { mount(); await Promise.resolve(); });
    expect(readSettings).toHaveBeenCalled();
    expect(readSettings).not.toHaveBeenCalledWith(saved.sourceId);
    expect(read).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(screen.queryByTestId("loaded-source")).not.toBeInTheDocument();
  });

  it.each([false, true])("closes the current database after removing its connection from Settings (shared server: %s)", async (sharedServer) => {
    const { mount, listSources } = setup();
    const platform = getPlatform();
    const server = {
      id: "settings-server", database: "", databaseType: "postgreSql", displayName: "Shared server", host: "server.test",
      port: 5432, username: "reader", sslMode: "require", createdAt: saved.capturedAt, updatedAt: saved.capturedAt,
    } as const;
    const database = { ...server, id: saved.sourceId, database: saved.database.name, serverSourceId: sharedServer ? server.id : undefined };
    listSources.mockResolvedValue(sharedServer ? [server, database] : [database]);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.spyOn(platform, "previewSourceDataDeletion").mockResolvedValue({ connectionRecords: 1 } as Awaited<ReturnType<typeof platform.previewSourceDataDeletion>>);
    const remove = vi.spyOn(platform, "deleteSourceData").mockImplementation(() => {
      listSources.mockResolvedValue(sharedServer ? [database] : []);
      return Promise.resolve(1);
    });
    mount();
    expect(await screen.findByTestId("loaded-source")).toHaveTextContent(saved.sourceId);
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await act(async () => { await import("./components/SettingsPage"); });
    fireEvent.click(await screen.findByRole("button", { name: "Data Sources" }));
    fireEvent.click(screen.getByText("Connection maintenance"));
    fireEvent.click(screen.getByRole("button", { name: "Remove connection…" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(sharedServer ? server.id : database.id, expect.objectContaining({ deleteConnection: true, deleteHistory: false })));
    expect(await screen.findByText("0 saved connections")).toBeVisible();
    expect(screen.queryByTestId("loaded-source")).not.toBeInTheDocument();
  });

  it.each([false, true])("does not overwrite a manual selection with a late startup result (auto-connect: %s)", async (autoConnect) => {
    const { read, capture, mount } = setup(autoConnect);
    let finish!: () => void;
    if (autoConnect) capture.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ snapshot: saved, stored: false, changeSet: null }); }));
    else read.mockImplementation(() => new Promise((resolve) => { finish = () => resolve(saved); }));
    mount();
    await waitFor(() => expect(autoConnect ? capture : read).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Choose manual source" }));
    await act(async () => { finish(); await Promise.resolve(); });
    expect(screen.queryByTestId("loaded-source")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Finish manual open" }));
    expect(await screen.findByTestId("loaded-source")).toHaveTextContent(manual.sourceId);
  });

  it.each([false, true])("ignores startup results arriving after a committed factory reset (auto-connect: %s)", async (autoConnect) => {
    const { read, capture, mount } = setup(autoConnect);
    let finish!: () => void;
    if (autoConnect) capture.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ snapshot: saved, stored: false, changeSet: null }); }));
    else read.mockImplementation(() => new Promise((resolve) => { finish = () => resolve(saved); }));
    vi.spyOn(getPlatform(), "factoryReset").mockResolvedValue({ affected: 1, workspaceResetGeneration: "new-workspace", pendingCredentialCleanup: false, pendingGithubCleanup: false, pendingMcpCleanup: false, cacheCleanupFailed: false });
    vi.spyOn(window, "prompt").mockReturnValue("DELETE LOCAL DATA");
    mount();
    await waitFor(() => expect(autoConnect ? capture : read).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await act(async () => { await import("./components/SettingsPage"); });
    fireEvent.click(await screen.findByRole("button", { name: "Advanced" }, { timeout: 5_000 }));
    fireEvent.click(screen.getByRole("button", { name: "Factory reset…" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Factory reset…" })).not.toBeInTheDocument());
    await act(async () => { finish(); await Promise.resolve(); });
    expect(screen.queryByTestId("loaded-source")).not.toBeInTheDocument();
  });

  it("reports an unsuccessful local restore without silently reconnecting", async () => {
    const { read, capture, mount } = setup();
    read.mockRejectedValue(new Error("Fixture storage-pool-timeout"));
    mount();
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    fireEvent.click(await screen.findByRole("button", { name: /Open notifications/ }));
    expect(await screen.findByText("Workspace could not be opened")).toBeVisible();
    expect(screen.getByText(/Fixture storage-pool-timeout/)).toBeVisible();
    expect(capture).not.toHaveBeenCalled();
  });

  it("defaults to Code mode on first desktop launch and remembers Terminal on next launch", async () => {
    const platform = getPlatform();
    const savedAppSettings = defaultEffectiveSettings();
    savedAppSettings.app.legacyStorageMigrationVersion = 3;
    savedAppSettings.app.general.reopenLastWorkspace = false;
    vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind: "desktop", label: "Startup runtime", version: "test", terminalAvailable: true });
    vi.spyOn(platform, "listDataSources").mockResolvedValue([]);
    vi.spyOn(platform, "getSettings").mockResolvedValue(savedAppSettings);
    vi.spyOn(platform, "updateAppSettings").mockImplementation((next) => Promise.resolve({ ...savedAppSettings, app: next }));
    Object.defineProperty(platform, "codeReview", {
      configurable: true,
      value: {
        current: vi.fn().mockResolvedValue(null),
        changes: vi.fn().mockResolvedValue({ files: [], limited: false }),
        directory: vi.fn().mockResolvedValue({ entries: [], limited: false }),
      },
    });
    Object.defineProperty(platform, "terminal", { configurable: true, value: {} });
    try {
      const first = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><App /></QueryClientProvider>);
      const firstNav = await screen.findByRole("group", { name: "View mode" });
      await waitFor(() => expect(firstNav.querySelector('button[aria-pressed="true"]')).toHaveTextContent("Code"));

      fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
      await waitFor(() => expect(firstNav.querySelector('button[aria-pressed="true"]')).toHaveTextContent("Terminal"));
      first.unmount();

      render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><App /></QueryClientProvider>);
      const secondNav = await screen.findByRole("group", { name: "View mode" });
      await waitFor(() => expect(secondNav.querySelector('button[aria-pressed="true"]')).toHaveTextContent("Terminal"));
    } finally {
      Reflect.deleteProperty(platform, "codeReview");
      Reflect.deleteProperty(platform, "terminal");
    }
  });

  it("keeps terminal tabs and sessions alive after leaving Terminal restored at startup", async () => {
    const { mount, listSources, readSettings, readRuntime } = setup();
    const platform = getPlatform();
    const preferences = defaultEffectiveSettings();
    preferences.app.legacyStorageMigrationVersion = 3;
    preferences.app.general.reopenLastWorkspace = false;
    listSources.mockResolvedValue([]);
    readSettings.mockResolvedValue(preferences);
    readRuntime.mockResolvedValue({ kind: "desktop", label: "Startup runtime", version: "test", terminalAvailable: true });
    localStorage.setItem("nodalstudio:last-workspace-mode", "terminal");

    let sessionCount = 0;
    const spawn = vi.fn<TerminalPlatform["spawn"]>(() => Promise.resolve({
      sessionId: `startup-terminal-${++sessionCount}`, shellName: "zsh", sessionKind: "local", initialCwd: "/workspace",
    }));
    const kill = vi.fn().mockResolvedValue(undefined);
    const noop = () => Promise.resolve();
    const terminal: TerminalPlatform = {
      listProfiles: () => Promise.resolve([]), spawn, kill, write: noop, resize: noop, ack: noop, openUrl: noop,
      getCwd: () => Promise.resolve("/workspace"),
    };
    Object.defineProperty(platform, "terminal", { configurable: true, value: terminal });
    Object.defineProperty(platform, "codeReview", {
      configurable: true,
      value: { current: vi.fn().mockResolvedValue(null) },
    });
    try {
      const { container } = mount();
      const navigation = within(await screen.findByRole("group", { name: "View mode" }));
      await waitFor(() => expect(navigation.getByRole("button", { name: "Terminal" })).toHaveAttribute("aria-pressed", "true"));
      // Navigation commits before Suspense resolves the lazy terminal module.
      await act(async () => { await import("./components/terminal/TerminalWorkspace"); });
      fireEvent.click(await screen.findByRole("button", { name: "New Terminal" }));
      fireEvent.click(screen.getByRole("button", { name: "Split Right" }));
      await waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
      const tabList = screen.getByRole("tablist", { name: "Terminal tabs" });
      const tabs = within(tabList).getAllByRole("tab");
      const active = within(tabList).getByRole("tab", { selected: true });
      const panes = [...container.querySelectorAll(".terminal-xterm-host")];
      expect(tabs).toHaveLength(2);
      expect(panes).toHaveLength(3);

      for (const name of ["Code", "Agents", "Model", "Database"]) {
        fireEvent.click(navigation.getByRole("button", { name }));
        expect(navigation.getByRole("button", { name })).toHaveAttribute("aria-pressed", "true");
        expect(tabList).toBeInTheDocument();
        expect(tabList).not.toBeVisible();

        fireEvent.click(navigation.getByRole("button", { name: "Terminal" }));
        expect(screen.getByRole("tablist", { name: "Terminal tabs" })).toBe(tabList);
        expect(within(tabList).getAllByRole("tab")).toEqual(tabs);
        expect(within(tabList).getByRole("tab", { selected: true })).toBe(active);
        expect([...container.querySelectorAll(".terminal-xterm-host")]).toEqual(panes);
      }
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(platform, "terminal");
      Reflect.deleteProperty(platform, "codeReview");
    }
  });

  it("keeps temporary Code draft editors alive and scopes their shortcuts to Code", async () => {
    const platform = getPlatform();
    const savedAppSettings = defaultEffectiveSettings();
    savedAppSettings.app.legacyStorageMigrationVersion = 3;
    savedAppSettings.app.general.reopenLastWorkspace = false;
    vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind: "desktop", label: "Startup runtime", version: "test" });
    vi.spyOn(platform, "listDataSources").mockResolvedValue([]);
    vi.spyOn(platform, "getSettings").mockResolvedValue(savedAppSettings);
    vi.spyOn(platform, "updateAppSettings").mockImplementation((next) => Promise.resolve({ ...savedAppSettings, app: next }));
    Object.defineProperty(platform, "codeReview", {
      configurable: true,
      value: {
        current: vi.fn().mockResolvedValue(null),
        choose: vi.fn().mockResolvedValue(null),
        projects: {
          list: vi.fn().mockResolvedValue({ projects: [], groups: [] }),
          editGroups: vi.fn().mockResolvedValue(undefined),
          open: vi.fn().mockRejectedValue(new Error("unexpected")),
          pin: vi.fn().mockResolvedValue(undefined),
          relocate: vi.fn().mockResolvedValue(null),
          remove: vi.fn().mockResolvedValue(null),
        },
        changes: vi.fn().mockResolvedValue({ files: [], limited: false }),
        directory: vi.fn().mockResolvedValue({ entries: [], limited: false }),
        file: vi.fn().mockResolvedValue({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
      },
    });
    try {
      render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><App /></QueryClientProvider>);
      await screen.findByText("Add a local project folder.", {}, { timeout: 5_000 });
      const apple = /Mac|iPhone|iPad/i.test(navigator.platform);
      fireEvent.keyDown(window, { key: "n", metaKey: apple, ctrlKey: !apple });
      const draft = await screen.findByRole("textbox", { name: "Untitled-1" });
      expect(draft).toHaveFocus();
      const editor = EditorView.findFromDOM(draft.closest<HTMLElement>(".cm-editor")!)!;
      act(() => editor.dispatch({ changes: { from: 0, insert: "Unsaved Code draft" }, selection: { anchor: 7 }, userEvent: "input.type" }));
      fireEvent.keyDown(window, { key: "n", metaKey: apple, ctrlKey: !apple });
      const secondDraft = await screen.findByRole("textbox", { name: "Untitled-2" });
      const secondEditor = EditorView.findFromDOM(secondDraft.closest<HTMLElement>(".cm-editor")!)!;
      act(() => secondEditor.dispatch({ changes: { from: 0, insert: "Another draft" }, selection: { anchor: 3 } }));
      const navigation = within(screen.getByRole("group", { name: "View mode" }));
      fireEvent.click(navigation.getByRole("button", { name: "Model" }));
      expect(secondDraft).toBeInTheDocument();
      expect(secondDraft).not.toBeVisible();
      expect(fireEvent.keyDown(window, { key: "Tab", ctrlKey: true })).toBe(true);
      fireEvent.click(navigation.getByRole("button", { name: "Code" }));
      expect(screen.getByRole("textbox", { name: "Untitled-2" })).toBe(secondDraft);
      expect(secondEditor.state.doc.toString()).toBe("Another draft");
      expect(secondEditor.state.selection.main.head).toBe(3);
      fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
      const restored = screen.getByRole("textbox", { name: "Untitled-1" });
      const restoredEditor = EditorView.findFromDOM(restored.closest<HTMLElement>(".cm-editor")!)!;
      expect(restoredEditor.state.doc.toString()).toBe("Unsaved Code draft");
    } finally {
      Reflect.deleteProperty(platform, "codeReview");
    }
  });

  it("keeps Agents mounted when its startup workspace is restored directly", async () => {
    localStorage.setItem("nodalstudio:last-workspace-mode", "agents");
    const { mount } = setup();
    mount();
    await act(async () => { await import("./components/agents/AgentsWorkspace"); });
    const workspace = await screen.findByRole("region", { name: "Agents" });
    const navigation = within(screen.getByRole("group", { name: "View mode" }));
    expect(navigation.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-pressed", "true");
    const workflowToggle = screen.getByRole("button", { name: "Recent project activity" });
    expect(workflowToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(workflowToggle);
    const drawer = within(workspace).getByRole("complementary", { name: "Recent project activity" });
    expect(workflowToggle).toHaveAttribute("aria-controls", drawer.id);
    expect(drawer).toHaveTextContent("No recent project activity.");
    fireEvent.click(workflowToggle);
    expect(drawer).not.toBeVisible();
    for (const name of ["Model", "Database"]) {
      fireEvent.click(navigation.getByRole("button", { name }));
      expect(workspace).toBeInTheDocument();
      expect(workspace).not.toBeVisible();
      fireEvent.click(navigation.getByRole("button", { name: "Agents" }));
      expect(screen.getByRole("region", { name: "Agents" })).toBe(workspace);
    }
  });

  it("reserves the macOS titlebar inset as soon as fullscreen starts exiting", async () => {
    const { mount } = setup();
    const platform = getPlatform();
    const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(window.navigator, "platform");
    let emitFullscreen: ((fullscreen: boolean) => void) | undefined;
    const unlisten = vi.fn();
    Object.defineProperty(window.navigator, "platform", { configurable: true, value: "MacIntel" });
    Object.defineProperty(platform, "onWindowFullscreenChange", {
      configurable: true,
      value: vi.fn((callback: (fullscreen: boolean) => void) => {
        emitFullscreen = callback;
        callback(false);
        return Promise.resolve(unlisten);
      }),
    });
    try {
      const view = mount();
      const topbar = document.querySelector<HTMLElement>(".app-shell > .topbar");
      expect(topbar).toHaveAttribute("data-macos-titlebar", "overlay");
      expect(topbar).toHaveAttribute("data-tauri-drag-region", "");
      expect(document.documentElement.dataset.macosTitlebar).toBe("overlay");
      expect(document.documentElement.dataset.macosFullscreen).toBeUndefined();

      await act(async () => {
        emitFullscreen?.(true);
        await Promise.resolve();
      });
      expect(document.documentElement.dataset.macosFullscreen).toBe("true");

      emitFullscreen?.(false);
      expect(document.documentElement.dataset.macosFullscreen).toBeUndefined();

      view.unmount();
      expect(unlisten).toHaveBeenCalledOnce();
      expect(document.documentElement.dataset.macosTitlebar).toBeUndefined();
      expect(document.documentElement.dataset.macosFullscreen).toBeUndefined();
    } finally {
      Reflect.deleteProperty(platform, "onWindowFullscreenChange");
      if (originalPlatformDescriptor) {
        Object.defineProperty(window.navigator, "platform", originalPlatformDescriptor);
      } else {
        Reflect.deleteProperty(window.navigator, "platform");
      }
    }
  });
});
