import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { defaultEffectiveSettings, getPlatform, type CaptureSnapshotResult, type DatabaseSnapshot, type DataSourceProfile } from "./platform";
import { reportSemantics, reportSnapshot } from "./test/schema-report-fixture";

const saved = { ...reportSnapshot, sourceId: "startup-source" };
const manual = { ...reportSnapshot, sourceId: "manual-source" };
vi.mock("./components/SchemaCanvas", () => ({ SchemaCanvas: ({ snapshot }: { snapshot: DatabaseSnapshot }) => <output data-testid="loaded-source">{snapshot.sourceId}</output> }));
vi.mock("./components/ConnectionPanel", () => ({ ConnectionPanel: ({ onSnapshot, onSourceOpenStart }: { onSnapshot: (result: CaptureSnapshotResult) => void; onSourceOpenStart: () => void }) => <>
  <button onClick={onSourceOpenStart}>Choose manual source</button>
  <button onClick={() => onSnapshot({ snapshot: manual, stored: false, changeSet: null })}>Finish manual open</button>
</> }));

function setup(autoConnect = false) {
  const platform = getPlatform();
  const settings = (id?: string) => {
    const value = defaultEffectiveSettings(id);
    value.app.legacyStorageMigrationVersion = 3;
    value.app.general.lastSourceId = saved.sourceId;
    value.app.general.startPage = "lastDataSource";
    value.app.general.reopenLastWorkspace = true;
    if (value.source) {
      value.source.legacyStorageMigrationVersion = 3;
      value.source.refresh.autoConnect = autoConnect;
      value.source.refresh.intervalSeconds = 0;
    }
    return value;
  };
  vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind: "desktop", label: "Startup runtime", version: "test" });
  const listSources = vi.spyOn(platform, "listDataSources").mockResolvedValue([{ id: saved.sourceId } as DataSourceProfile]);
  const readSettings = vi.spyOn(platform, "getSettings").mockImplementation((id) => Promise.resolve(settings(id)));
  vi.spyOn(platform, "getSemantics").mockResolvedValue(reportSemantics);
  vi.spyOn(platform, "listRecentSnapshotIds").mockResolvedValue([saved.id]);
  const read = vi.spyOn(platform, "getSnapshot").mockResolvedValue(saved);
  const capture = vi.spyOn(platform, "capturePostgresSnapshot").mockResolvedValue({ snapshot: saved, stored: false, changeSet: null });
  const mount = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><App /></QueryClientProvider>);
  return { read, capture, mount, listSources, readSettings };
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

  it("supports Cmd/Ctrl+N temporary draft files in Code mode when no projects exist", async () => {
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
      await screen.findByText("Add a local project folder.");
      const apple = /Mac|iPhone|iPad/i.test(navigator.platform);
      fireEvent.keyDown(window, { key: "n", metaKey: apple, ctrlKey: !apple });
      const draft = await screen.findByRole("textbox", { name: "Untitled-1" });
      expect(draft).toHaveFocus();
    } finally {
      Reflect.deleteProperty(platform, "codeReview");
    }
  });

  it("enables compact macOS overlay titlebar inset and clears it in fullscreen", async () => {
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

      await act(async () => {
        emitFullscreen?.(false);
        await Promise.resolve();
      });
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
