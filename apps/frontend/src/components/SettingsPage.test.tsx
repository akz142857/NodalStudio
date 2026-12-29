import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: tauriMocks.isTauri,
  invoke: tauriMocks.invoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: tauriMocks.listen,
}));

import { defaultEffectiveSettings, type AppSettings, type DataSourceProfile, type DataSourceSettings, type NodalStudioPlatform } from "../platform";
import type { SemanticIndexStatus } from "../platform/local-semantic";
import { SettingsPage } from "./SettingsPage";

afterEach(() => {
  cleanup();
  tauriMocks.isTauri.mockReset();
  tauriMocks.isTauri.mockReturnValue(false);
  tauriMocks.invoke.mockReset();
  tauriMocks.listen.mockReset();
});

const baseProps = {
  platform: {} as NodalStudioPlatform,
  runtime: { kind: "desktop", label: "Tauri desktop runtime", version: "0.1.0" } as const,
  dataSources: [],
  activeSourceId: "source",
  onClose: vi.fn(),
  onUpdateApp: vi.fn(() => Promise.resolve()),
  onUpdateSource: vi.fn(() => Promise.resolve()),
  onResetApp: vi.fn(() => Promise.resolve()),
  onResetSource: vi.fn(() => Promise.resolve()),
  onReload: vi.fn(() => Promise.resolve()),
  onDataSourcesChanged: vi.fn(() => Promise.resolve()),
  onFactoryReset: vi.fn(() => Promise.resolve()),
};

describe("SettingsPage", () => {
  it("lets existing desktop users opt in to batching PostgreSQL read setup", async () => {
    const legacy = defaultEffectiveSettings();
    legacy.app.advanced.betaFeatures = true;
    delete legacy.app.advanced.experimentalFeatures.postgresBatchReadSetup;
    const onUpdateApp = vi.fn<(settings: AppSettings) => Promise<void>>(() => Promise.resolve());
    render(<SettingsPage {...baseProps} settings={legacy} onUpdateApp={onUpdateApp} />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "PostgreSQL read-only query setup" } });
    const checkbox = screen.getByRole("checkbox", { name: /Batch PostgreSQL read-only query setup/ });
    expect(checkbox).not.toBeChecked();
    expect(screen.getByText(/statement_timestamp\(\) and transaction_timestamp\(\)/)).toBeVisible();
    expect(screen.getByText(/current_query\(\) also includes the setup statements/)).toBeVisible();
    fireEvent.click(checkbox);

    await waitFor(() => expect(onUpdateApp).toHaveBeenCalledOnce());
    expect(onUpdateApp.mock.calls[0][0].advanced.experimentalFeatures.postgresBatchReadSetup).toBe(true);
  });

  it("shows saved connections and marks the server for the current database workspace", () => {
    const server: DataSourceProfile = {
      id: "server", displayName: "Shared server", database: "", databaseType: "postgreSql", host: "server.test", port: 5432,
      username: "reader", sslMode: "require", createdAt: "2026-10-15T00:00:00Z", updatedAt: "2026-10-15T00:00:00Z",
    };
    const workspace = { ...server, id: "workspace", displayName: "Linked workspace", database: "inventory", serverSourceId: server.id };
    const detached = { ...workspace, id: "detached", displayName: "Detached workspace", serverSourceId: "removed-server" };
    const fixed = { ...server, id: "fixed", displayName: "Pinned database", database: "warehouse" };
    render(<SettingsPage {...baseProps} initialCategory="data-sources" settings={defaultEffectiveSettings(workspace.id)}
      dataSources={[workspace, fixed, server, detached]} activeSourceId={workspace.id} />);

    expect(screen.getByText("2 saved connections")).toBeVisible();
    const rows = screen.getAllByRole("article");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Pinned database");
    expect(rows[1]).toHaveTextContent("Shared server");
    expect(within(rows[1]).getByText("Current")).toBeVisible();
    expect(screen.getByRole("group", { name: "Database maintenance · inventory" })).toBeVisible();
    expect(screen.queryByText("Detached workspace")).not.toBeInTheDocument();
  });

  it("shows an empty state instead of stale preferences when search has no results", () => {
    render(<SettingsPage {...baseProps} settings={defaultEffectiveSettings()} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "no-such-preference" } });
    expect(screen.getByRole("heading", { name: "No settings found" })).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Theme" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByRole("combobox", { name: "Theme" })).toBeVisible();
  });

  it("supports keyboard navigation and resets content scroll when changing categories", () => {
    render(<SettingsPage {...baseProps} settings={defaultEffectiveSettings("source")} />);
    const general = screen.getByRole("button", { name: "General" });
    general.focus();
    fireEvent.keyDown(general, { key: "ArrowDown" });
    const appearance = screen.getByRole("button", { name: "Appearance" });
    expect(appearance).toHaveFocus();
    const content = screen.getByRole("main");
    content.scrollTop = 200;
    fireEvent.click(appearance);
    expect(appearance).toHaveAttribute("aria-current", "page");
    expect(general).not.toHaveAttribute("aria-current");
    expect(content.scrollTop).toBe(0);
    fireEvent.keyDown(appearance, { key: "End" });
    expect(screen.getByRole("button", { name: "Advanced" })).toHaveFocus();
  });

  it("keeps AI drafts local until explicitly saved", async () => {
    const onUpdateSource = vi.fn<(settings: DataSourceSettings) => Promise<void>>(() => Promise.resolve());
    render(<SettingsPage {...baseProps} settings={defaultEffectiveSettings("source")} initialCategory="ai" onUpdateSource={onUpdateSource} />);
    // Let the existing source synchronization effect settle before editing.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
    fireEvent.change(screen.getByRole("combobox", { name: "Provider" }), { target: { value: "openAiCompatible" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Model" }), { target: { value: "review-model" } });
    expect(onUpdateSource).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save AI configuration" }));
    await waitFor(() => expect(onUpdateSource).toHaveBeenCalledOnce());
    expect(onUpdateSource.mock.calls[0][0].ai.model).toBe("review-model");
    expect(onUpdateSource.mock.calls[0][0].ai.enabled).toBe(false);
  });

  it("finds the capability matrix in Settings search and renders scope without platform requests", () => {
    render(<SettingsPage {...baseProps} settings={defaultEffectiveSettings()} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "capabilities" } });
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    expect(screen.getByRole("region", { name: "Product capabilities" })).toBeVisible();
    expect(screen.getByRole("table")).toBeVisible(); expect(screen.getByText(/No loaded database/)).toBeVisible();
  });
  it("supports the capabilities category deep link with a loaded MySQL context", () => {
    render(<SettingsPage {...baseProps} settings={defaultEffectiveSettings()} initialCategory="capabilities" activeDatabase={{ name: "fixture", databaseType: "mySql", version: "8.4" }} />);
    expect(screen.getByRole("columnheader", { name: "Desktop · MySQL Current" })).toHaveAttribute("data-current", "true");
    expect(screen.getByText(/Desktop MySQL: read-only SELECT or WITH queries/)).toBeVisible();
  });
  it("searches settings and saves a Canvas preference", async () => {
    const onUpdateApp = vi.fn<(settings: AppSettings) => Promise<void>>(() => Promise.resolve());
    render(
      <SettingsPage
        {...baseProps}
        settings={defaultEffectiveSettings("source")}
        onUpdateApp={onUpdateApp}
      />,
    );

    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), {
      target: { value: "foreign key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Canvas & ER" }));
    expect(screen.getByRole("checkbox", { name: /Inferred relationships/ })).toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: /Inferred relationships/ }));

    await waitFor(() => expect(onUpdateApp).toHaveBeenCalledOnce());
    const saved = onUpdateApp.mock.calls.at(0)?.at(0);
    expect(saved?.canvas.showInferredRelationships).toBe(false);
  });

  it("renders organization-managed settings as locked with their source", () => {
    const settings = defaultEffectiveSettings("source");
    settings.managed = [
      {
        path: "privacy.offlineMode",
        source: "Security team",
        reason: "Required for this environment",
      },
    ];
    render(
      <SettingsPage
        {...baseProps}
        settings={settings}
        initialCategory="privacy"
      />,
    );

    expect(screen.getByRole("checkbox", { name: /Restrict app external requests/ })).toBeDisabled();
    expect(screen.getByText("Managed · Security team")).toBeVisible();
  });

  it("rejects conflicting custom shortcuts before saving", () => {
    const onUpdateApp = vi.fn<(settings: AppSettings) => Promise<void>>(() => Promise.resolve());
    render(
      <SettingsPage
        {...baseProps}
        settings={defaultEffectiveSettings("source")}
        initialCategory="shortcuts"
        onUpdateApp={onUpdateApp}
      />,
    );

    const shortcuts = screen.getByRole("button", { name: "Keyboard Shortcuts" });
    expect(shortcuts.querySelector('svg[aria-hidden="true"] > rect')).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Refresh Schema" }), {
      target: { value: "Mod+," },
    });

    expect(screen.getByText(/already assigned to Open Settings/)).toBeVisible();
    const desktopShortcuts = screen.getByRole("group", { name: "Workspaces and tools" });
    expect(desktopShortcuts).toHaveTextContent("Open Database");
    expect(desktopShortcuts).not.toHaveTextContent("Open Query");
    expect(desktopShortcuts).toHaveTextContent("Note");
    fireEvent.change(screen.getByRole("textbox", { name: "Refresh Schema" }), { target: { value: "Mod+1" } });
    expect(screen.getByText(/already assigned to Open Code/)).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Refresh Schema" }), { target: { value: "Mod+2" } });
    expect(screen.getByText(/already assigned to Open Agents/)).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Refresh Schema" }), { target: { value: "Mod+3" } });
    expect(screen.getByText(/already assigned to Open Terminal/)).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Refresh Schema" }), { target: { value: "Mod+4" } });
    expect(screen.getByText(/already assigned to Open Model/)).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Refresh Schema" }), { target: { value: "Mod+5" } });
    expect(screen.getByText(/already assigned to Open Database/)).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Refresh Schema" }), { target: { value: "Alt+Mod+N" } });
    expect(screen.getByText(/already assigned to Note/)).toBeVisible();
    expect(onUpdateApp).not.toHaveBeenCalled();
  });

  it("shows a saved custom refresh interval and commits only valid numeric edits", async () => {
    const settings = defaultEffectiveSettings("source");
    if (!settings.source) throw new Error("Expected a source fixture");
    settings.source.refresh.intervalSeconds = 75;
    const onUpdateSource = vi.fn<(value: DataSourceSettings) => Promise<void>>().mockResolvedValue(undefined);
    render(<SettingsPage {...baseProps} settings={settings} initialCategory="data-sources" onUpdateSource={onUpdateSource} />);
    expect(screen.getByRole("option", { name: "Custom interval", selected: true })).toBeVisible();
    const field = screen.getByRole("spinbutton", { name: "Custom refresh interval" });
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.blur(field);
    expect(field).toHaveValue(75);
    expect(onUpdateSource).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "120" } });
    expect(onUpdateSource).not.toHaveBeenCalled();
    fireEvent.blur(field);
    await waitFor(() => expect(onUpdateSource).toHaveBeenCalledOnce());
    expect(onUpdateSource.mock.calls[0][0].refresh.intervalSeconds).toBe(120);
  });
});

describe("Mac App Store submission boundaries", () => {
  const runtime = { ...baseProps.runtime, distribution: "macAppStore" } as const;
  it("shows terminal preferences when the App Store runtime enables the local terminal", () => {
    const platform = { terminal: {} } as unknown as NodalStudioPlatform;
    const props = { ...baseProps, platform, settings: defaultEffectiveSettings(), initialCategory: "terminal" as const };
    const { rerender } = render(<SettingsPage {...props} runtime={{ ...runtime, terminalAvailable: true }} />);
    expect(screen.getByRole("textbox", { name: "Default shell path or profile" })).toBeVisible();
    rerender(<SettingsPage {...props} runtime={{ ...runtime, terminalAvailable: false }} />);
    expect(screen.queryByRole("button", { name: "Terminal" })).not.toBeInTheDocument();
  });
  it("saves a terminal preset and makes width available for the bar cursor", async () => {
    const settings = defaultEffectiveSettings();
    const onUpdateApp = vi.fn<(settings: AppSettings) => Promise<void>>().mockResolvedValue(undefined);
    const props = {
      ...baseProps, initialCategory: "terminal" as const, runtime: { ...runtime, terminalAvailable: true },
      platform: { terminal: {} } as NodalStudioPlatform, onUpdateApp,
    };
    const { rerender } = render(<SettingsPage {...props} settings={settings} />);
    expect(screen.getByRole("combobox", { name: "Cursor width" })).toBeDisabled();
    fireEvent.change(screen.getByRole("combobox", { name: "Color preset" }), { target: { value: "solarizedLight" } });
    await waitFor(() => expect(onUpdateApp).toHaveBeenCalledOnce());
    expect(onUpdateApp.mock.calls[0][0].terminal?.palette).toBe("solarizedLight");

    const barSettings = { ...settings, app: { ...settings.app, terminal: { ...settings.app.terminal!, cursorStyle: "bar" as const, palette: "solarizedLight" as const } } };
    rerender(<SettingsPage {...props} settings={barSettings} />);
    const width = screen.getByRole("combobox", { name: "Cursor width" });
    expect(width).toBeEnabled();
    fireEvent.change(width, { target: { value: "4" } });
    await waitFor(() => expect(onUpdateApp).toHaveBeenCalledTimes(2));
    expect(onUpdateApp.mock.calls[1][0].terminal).toMatchObject({ cursorWidth: 4, palette: "solarizedLight" });
  });
  it("preserves both appearance changes made while the first save is pending", async () => {
    const settings = defaultEffectiveSettings();
    let completeSave!: () => void;
    const firstSave = new Promise<void>((resolve) => { completeSave = resolve; });
    const onUpdateApp = vi.fn<(settings: AppSettings) => Promise<void>>()
      .mockReturnValueOnce(firstSave).mockResolvedValue(undefined);
    render(<SettingsPage {...baseProps} initialCategory="terminal" settings={settings}
      runtime={{ ...runtime, terminalAvailable: true }} platform={{ terminal: {} } as NodalStudioPlatform}
      onUpdateApp={onUpdateApp} />);
    fireEvent.change(screen.getByRole("combobox", { name: "Color preset" }), { target: { value: "nord" } });
    await waitFor(() => expect(onUpdateApp).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByRole("combobox", { name: "Cursor style" }), { target: { value: "bar" } });
    expect(onUpdateApp).toHaveBeenCalledOnce();
    await act(async () => {
      completeSave();
      await firstSave;
    });
    expect(onUpdateApp).toHaveBeenCalledTimes(2);
    expect(onUpdateApp.mock.calls[1][0].terminal).toMatchObject({ palette: "nord", cursorStyle: "bar" });
  });
  it("shows personal folder sync and keeps unhosted team projects hidden by default", () => {
    const props = { ...baseProps, settings: defaultEffectiveSettings("source"), initialCategory: "cloud" as const };
    const { rerender } = render(<SettingsPage {...props} runtime={runtime} />);
    expect(screen.getByRole("button", { name: "Cloud Sync" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Personal Connection Sync" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Team Projects" })).not.toBeInTheDocument();
    expect(screen.queryByText("Create cloud account and team")).not.toBeInTheDocument();
    rerender(<SettingsPage {...props} />);
    expect(screen.getByRole("heading", { name: "Personal Connection Sync" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Team Projects" })).not.toBeInTheDocument();
  });
  it("offers a readable offline policy and accurate App Store update status", () => {
    render(<SettingsPage {...baseProps} runtime={runtime} settings={defaultEffectiveSettings()} initialCategory="privacy" />);
    fireEvent.click(screen.getByRole("button", { name: "Privacy policy" }));
    expect(screen.getByRole("region", { name: "Privacy policy" })).toHaveTextContent("Retention and deletion");
    expect(screen.getByText("App Store", { exact: true })).toBeVisible();
    expect(screen.queryByRole("checkbox", { name: /Anonymous diagnostics/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /Crash reports/ })).not.toBeInTheDocument();
  });
  it("explains a blocked same-ID restore without exposing the raw IPC error", async () => {
    const platform = {
      pickWorkspacePath: vi.fn().mockResolvedValue("/chosen/model.nodalmodel"),
      previewPortableBackup: vi.fn().mockResolvedValue({
        sourceId: "source", formatVersion: 1, exportedAt: "2026-12-29T00:00:00Z",
        snapshots: 1, annotations: 0, savedViews: 0, conflictStrategy: "keep",
      }),
      importPortableBackup: vi.fn().mockRejectedValue("private detail [credential-cleanup-pending]"),
    };
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      render(<SettingsPage {...baseProps} runtime={runtime} settings={defaultEffectiveSettings("source")}
        initialCategory="history" platform={platform as unknown as NodalStudioPlatform} />);
      fireEvent.click(screen.getByRole("button", { name: "Choose import file…" }));
      const button = screen.getByRole("button", { name: "Preview & import…" });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      expect(await screen.findByText(/credentials awaiting removal.*restart Nodal Studio/)).toBeVisible();
      expect(screen.queryByText(/private detail/)).not.toBeInTheDocument();
    } finally {
      confirm.mockRestore();
    }
  });
  it("uses the native backup picker, preserves the previous path on cancel, and displays failures", async () => {
    const picker = vi.fn().mockResolvedValueOnce("/chosen/model.nodalmodel").mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Permission unavailable"));
    render(<SettingsPage {...baseProps} runtime={runtime} settings={defaultEffectiveSettings("source")} initialCategory="history" platform={{ pickWorkspacePath: picker } as unknown as NodalStudioPlatform} />);
    const path = screen.getByPlaceholderText("/absolute/path/model.nodalmodel");
    expect(path).toHaveAttribute("readonly");
    fireEvent.click(screen.getByRole("button", { name: "Choose export location…" }));
    await waitFor(() => expect(path).toHaveValue("/chosen/model.nodalmodel"));
    expect(picker).toHaveBeenCalledWith("saveBackup");
    fireEvent.click(screen.getByRole("button", { name: "Choose import file…" }));
    await waitFor(() => expect(picker).toHaveBeenCalledTimes(2));
    expect(path).toHaveValue("/chosen/model.nodalmodel");
    fireEvent.click(screen.getByRole("button", { name: "Choose import file…" }));
    await waitFor(() => expect(screen.getByText("Permission unavailable")).toBeVisible());
  });
});

it("checks MAS model files without offering an external merge driver installer", async () => {
  const settings=defaultEffectiveSettings("source");
  settings.source!.git.repositoryPath="/chosen/repository";
  const checkMergeDriver=vi.fn().mockResolvedValue({repositoryIsGit:true,manifestPresent:true,driverVersion:null,expectedVersion:"0.2.4",driverConfigured:false,attributesConfigured:true,installCommand:"",conflictReports:[],fingerprintMatches:true});
  render(<SettingsPage {...baseProps} settings={settings} runtime={{...baseProps.runtime,distribution:"macAppStore"}} initialCategory="git" platform={{checkMergeDriver} as unknown as NodalStudioPlatform} />);
  fireEvent.click(screen.getByRole("button",{name:"Check repository"}));
  await waitFor(()=>expect(screen.getByText(/This edition exchanges model files/)).toBeVisible());
  expect(screen.queryByRole("button",{name:"Copy install command"})).not.toBeInTheDocument();
  expect(screen.queryByText("Not installed")).not.toBeInTheDocument();
});

describe("personal connection sync", () => {
  const folder = "/sync/fixtures";
  const library = "1f470925-a398-43aa-87c8-b8cb03bfdd40";
  const passphrase = "a disposable test passphrase";
  const status = {
    folder, library, provider: "googleDrive", paused: false, queued: 0, pending: 0,
    lastWrite: null, lastCheck: null, pendingId: null, problem: null,
  } as const;

  it.each([0, 2])("previews a fresh library with %i local connections before enabling it", async (outgoing) => {
    const pickWorkspacePath = vi.fn().mockResolvedValue(folder);
    const inspectConnectionFolder = vi.fn().mockResolvedValue({ libraries: [] });
    const previewConnectionFolderSetup = vi.fn().mockResolvedValue({ token: "ready", rows: [], outgoing, createsLibrary: true });
    const enableConnectionFolder = vi.fn().mockResolvedValue(status);
    const onDataSourcesChanged = vi.fn().mockResolvedValue(undefined);
    const platform = { pickWorkspacePath, inspectConnectionFolder, previewConnectionFolderSetup, enableConnectionFolder } as unknown as NodalStudioPlatform;
    render(<SettingsPage {...baseProps} settings={defaultEffectiveSettings()} initialCategory="cloud"
      activeSourceId={undefined} platform={platform} onDataSourcesChanged={onDataSourcesChanged} />);

    fireEvent.change(screen.getByRole("combobox", { name: "File provider" }), { target: { value: "googleDrive" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose Sync Folder…" }));
    await screen.findByText("Create an encrypted library in this folder. Existing connections on this device are included.");
    expect(pickWorkspacePath).toHaveBeenCalledTimes(1);
    expect(inspectConnectionFolder).toHaveBeenCalledWith(folder);
    const previewButton = screen.getByRole("button", { name: "Preview Setup" });
    const field = screen.getByLabelText("Sync passphrase");
    const confirmation = screen.getByLabelText("Confirm sync passphrase");
    expect(field).toHaveAccessibleDescription("At least 12 characters. Use the same passphrase to unlock this library on another device.");
    fireEvent.change(field, { target: { value: "a😀界short1" } });
    fireEvent.change(confirmation, { target: { value: "a😀界short1" } });
    expect(previewButton).toBeDisabled();
    const minimumPassphrase = "a😀界b12345678";
    fireEvent.change(field, { target: { value: minimumPassphrase } });
    expect(previewButton).toBeDisabled();
    fireEvent.change(confirmation, { target: { value: minimumPassphrase } });
    expect(previewButton).toBeEnabled();
    fireEvent.click(previewButton);
    await screen.findByText("Updates to review 0 · Connections to write " + outgoing);
    expect(enableConnectionFolder).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Enable Sync" }));
    await screen.findByText("Personal connection sync is enabled.");
    expect(enableConnectionFolder).toHaveBeenCalledWith({ folder, library: null, provider: "googleDrive", passphrase: minimumPassphrase }, "ready");
    expect(onDataSourcesChanged).toHaveBeenCalledOnce();
    expect(pickWorkspacePath).toHaveBeenCalledTimes(1);
  });

  const connection = {
    host: "device-a.example", displayName: "Warehouse", databaseType: "postgreSql", database: "dw",
    port: 5432, username: "reader", sslMode: "verifyFull", ssh: null,
  };
  const review = {
    token: "reviewed", outgoing: 0, createsLibrary: false,
    rows: [{ action: "conflict", connection, existing: { ...connection, host: "device-b.example" } }],
  };

  it("rechecks the same folder when another device creates its library during setup", async () => {
    const pickWorkspacePath = vi.fn().mockResolvedValue(folder);
    const inspectConnectionFolder = vi.fn().mockResolvedValueOnce({ libraries: [] })
      .mockResolvedValueOnce({ libraries: [library] });
    const previewConnectionFolderSetup = vi.fn().mockRejectedValueOnce("chooseLibrary").mockResolvedValueOnce(review);
    const platform = { pickWorkspacePath, inspectConnectionFolder, previewConnectionFolderSetup } as unknown as NodalStudioPlatform;
    render(<SettingsPage {...baseProps} platform={platform} settings={defaultEffectiveSettings()} initialCategory="cloud" />);

    fireEvent.click(screen.getByRole("button", { name: "Choose Sync Folder…" }));
    fireEvent.change(await screen.findByLabelText("Sync passphrase"), { target: { value: passphrase } });
    fireEvent.change(screen.getByLabelText("Confirm sync passphrase"), { target: { value: passphrase } });
    fireEvent.click(screen.getByRole("button", { name: "Preview Setup" }));
    fireEvent.click(await screen.findByRole("button", { name: "Check Folder Again" }));
    const field = await screen.findByLabelText("Sync passphrase");
    expect(field).toHaveValue("");
    expect(screen.queryByLabelText("Confirm sync passphrase")).not.toBeInTheDocument();
    expect(pickWorkspacePath).toHaveBeenCalledTimes(1);
    expect(inspectConnectionFolder.mock.calls).toEqual([[folder], [folder]]);
    fireEvent.change(field, { target: { value: passphrase } });
    fireEvent.click(screen.getByRole("button", { name: "Preview Setup" }));
    expect(await screen.findByText("Keep both versions")).toBeVisible();
    expect(previewConnectionFolderSetup).toHaveBeenLastCalledWith({ folder, library, provider: "iCloud", passphrase });
  });

  it("unlocks an existing library and keeps both versions in the setup preview", async () => {
    const enableConnectionFolder = vi.fn().mockResolvedValue(status);
    const platform = {
      pickWorkspacePath: vi.fn().mockResolvedValue(folder),
      inspectConnectionFolder: vi.fn().mockResolvedValue({ libraries: [library] }),
      previewConnectionFolderSetup: vi.fn().mockResolvedValue(review),
      enableConnectionFolder,
    } as unknown as NodalStudioPlatform;
    render(<SettingsPage {...baseProps} platform={platform} settings={defaultEffectiveSettings()} initialCategory="cloud" />);
    fireEvent.click(screen.getByRole("button", { name: "Choose Sync Folder…" }));
    await screen.findByText("This folder has an encrypted connection library. Enter its passphrase to preview the merge.");
    expect(screen.queryByLabelText("Confirm sync passphrase")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Sync passphrase"), { target: { value: passphrase } });
    fireEvent.click(screen.getByRole("button", { name: "Preview Setup" }));
    await screen.findByText("Keep both versions");
    expect(screen.getByText("reader@device-a.example:5432")).toBeVisible();
    expect(screen.getByText("reader@device-b.example:5432")).toBeVisible();
    expect(enableConnectionFolder).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Enable Sync" }));
    await waitFor(() => expect(enableConnectionFolder).toHaveBeenCalledWith({ folder, library, provider: "iCloud", passphrase }, "reviewed"));
  });

  it("requires confirmation for incoming updates after setup", async () => {
    const previewConnectionFolderUpdates = vi.fn().mockResolvedValue(review);
    const applyConnectionFolderUpdates = vi.fn().mockResolvedValue(status);
    const onDataSourcesChanged = vi.fn().mockResolvedValue(undefined);
    const platform = { previewConnectionFolderUpdates, applyConnectionFolderUpdates } as unknown as NodalStudioPlatform;
    render(<SettingsPage {...baseProps} platform={platform} settings={defaultEffectiveSettings()} initialCategory="cloud"
      connectionFolderStatus={{ ...status, pending: 1, pendingId: "pending" }} onDataSourcesChanged={onDataSourcesChanged} />);
    const syncStatus = within(screen.getByRole("group", { name: "Sync status" }));
    expect(syncStatus.getByRole("status")).toHaveTextContent("Waiting to review 1");
    const syncFolder = within(screen.getByRole("group", { name: "Sync folder" }));
    expect(syncFolder.getByRole("combobox", { name: "File provider" })).toHaveValue("googleDrive");
    expect(syncFolder.getByText(folder)).toBeVisible();
    fireEvent.click(syncStatus.getByRole("button", { name: "Preview Updates" }));
    await screen.findByText("Keep both versions");
    expect(applyConnectionFolderUpdates).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Merge" }));
    await screen.findByText("Reviewed connection updates were merged.");
    expect(applyConnectionFolderUpdates).toHaveBeenCalledWith("reviewed");
    expect(onDataSourcesChanged).toHaveBeenCalledOnce();
  });

  it("shows configurable sync categories with local counts and merges extra updates", async () => {
    const initialScope = { connections: true, sshHosts: true, modelViews: true, modelRelationships: true };
    const updatedScope = { ...initialScope, modelViews: false };
    const setConnectionFolderScope = vi.fn().mockResolvedValue({ ...status, scope: updatedScope });
    const setConnectionFolderConflictStrategy = vi.fn().mockResolvedValue({ ...status, scope: updatedScope, conflictStrategy: "keepLocal" });
    const previewConnectionFolderUpdates = vi.fn().mockResolvedValue({
      token: "extra-token",
      rows: [],
      extraRows: [
        { kind: "sshHost", title: "bastion-prod", detail: "deploy@bastion.internal:22", action: "add" },
        { kind: "modelView", title: "Orders View", detail: "Warehouse · 3 tables", action: "add" },
        { kind: "modelRelationship", title: "orders_to_users", detail: "Warehouse", action: "add" },
      ],
      outgoing: 0,
      createsLibrary: false,
      deferredIncoming: false,
    });
    const applyConnectionFolderUpdates = vi.fn().mockResolvedValue(status);
    const onDataSourcesChanged = vi.fn().mockResolvedValue(undefined);
    const onReload = vi.fn().mockResolvedValue(undefined);
    const platform = {
      setConnectionFolderScope,
      setConnectionFolderConflictStrategy,
      previewConnectionFolderUpdates,
      applyConnectionFolderUpdates,
    } as unknown as NodalStudioPlatform;

    render(<SettingsPage {...baseProps} platform={platform} settings={defaultEffectiveSettings()} initialCategory="cloud"
      connectionFolderStatus={{
        ...status,
        pending: 3,
        pendingId: "extra-pending",
        scope: initialScope,
        conflictStrategy: "keepBoth",
        localCounts: { connections: 2, sshHosts: 4, modelViews: 3, modelRelationships: 5 },
      }}
      onDataSourcesChanged={onDataSourcesChanged}
      onReload={onReload} />);

    const scopeGroup = within(screen.getByRole("group", { name: "What to sync" }));
    expect(scopeGroup.getByText(/2 on this device/)).toBeVisible();
    expect(scopeGroup.getByText(/4 on this device/)).toBeVisible();
    expect(scopeGroup.getByText(/3 on this device/)).toBeVisible();
    expect(scopeGroup.getByText(/5 on this device/)).toBeVisible();

    const viewsToggle = scopeGroup.getByRole("checkbox", { name: /Model views/i });
    expect(viewsToggle).toBeChecked();
    fireEvent.click(viewsToggle);
    await waitFor(() => expect(setConnectionFolderScope).toHaveBeenCalledWith(updatedScope));

    const conflictSelect = scopeGroup.getByRole("combobox", { name: /Conflict strategy/i });
    expect(conflictSelect).toHaveValue("keepBoth");
    fireEvent.change(conflictSelect, { target: { value: "keepLocal" } });
    await waitFor(() => expect(setConnectionFolderConflictStrategy).toHaveBeenCalledWith("keepLocal"));

    const syncStatus = within(screen.getByRole("group", { name: "Sync status" }));
    fireEvent.click(syncStatus.getByRole("button", { name: "Preview Updates" }));
    await screen.findByText("bastion-prod");
    expect(screen.getByText("Orders View")).toBeVisible();
    expect(screen.getByText("orders_to_users")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Merge" }));
    await screen.findByText("Reviewed connection updates were merged.");
    expect(applyConnectionFolderUpdates).toHaveBeenCalledWith("extra-token");
    expect(onDataSourcesChanged).toHaveBeenCalledOnce();
    expect(onReload).toHaveBeenCalledOnce();
  });
});

describe("local offline semantic recall settings", () => {
  it("enables localSemanticSearch by default and renders live pack status transitions with redownload/uninstall/clear controls", async () => {
    const defaults = defaultEffectiveSettings("source");
    expect(defaults.app.privacy.localSemanticSearch).toBe(true);

    tauriMocks.isTauri.mockReturnValue(true);
    let currentStatus: SemanticIndexStatus = {
      enabled: true,
      installed: false,
      modelId: "builtin-bilingual-v1",
      indexedTables: 18,
      storageBytes: 4096,
      packState: "downloading",
      packSource: "builtin",
      downloadProgress: 42,
    };

    let emitStatusChanged: (() => void) | undefined;
    const unlistenSpy = vi.fn();
    tauriMocks.listen.mockImplementation((event: string, callback: () => void) => {
      if (event === "local-semantic-status-changed") emitStatusChanged = callback;
      return Promise.resolve(unlistenSpy);
    });
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "semantic_index_status") return Promise.resolve(currentStatus);
      if (command === "semantic_index_redownload") {
        currentStatus = {
          ...currentStatus,
          packState: "downloading",
          downloadProgress: null,
        };
        return Promise.resolve(currentStatus);
      }
      if (command === "semantic_index_uninstall_pack") {
        currentStatus = {
          enabled: true,
          installed: true,
          modelId: "builtin-bilingual-v1",
          indexedTables: 0,
          storageBytes: 0,
          packState: "builtinFallback",
          packSource: "builtin",
          downloadProgress: null,
        };
        return Promise.resolve(currentStatus);
      }
      if (command === "semantic_index_clear") {
        currentStatus = { ...currentStatus, indexedTables: 0, storageBytes: 0 };
        return Promise.resolve(currentStatus);
      }
      return Promise.resolve(undefined);
    });

    const view = render(
      <SettingsPage {...baseProps} settings={defaults} initialCategory="privacy" />,
    );

    const semanticGroup = within(screen.getByRole("group", { name: "Local offline semantic recall" }));
    expect(semanticGroup.getByRole("checkbox", { name: /Enable local offline semantic recall/ })).toBeChecked();
    await semanticGroup.findByText("Downloading (42%)");
    expect(semanticGroup.getByText("builtin-bilingual-v1")).toBeVisible();
    expect(semanticGroup.getByRole("button", { name: "Update / redownload semantic pack" })).toBeDisabled();
    expect(semanticGroup.queryByRole("button", { name: "Remove extended pack" })).not.toBeInTheDocument();

    // Backend notifies download completion -> downloaded extended pack is ready.
    currentStatus = {
      enabled: true,
      installed: true,
      modelId: "bge-small-zh-int8",
      indexedTables: 18,
      storageBytes: 65536,
      packState: "ready",
      packSource: "downloaded",
      downloadProgress: null,
    };
    act(() => { emitStatusChanged?.(); });

    await semanticGroup.findByText("Ready (extended offline pack)");
    expect(semanticGroup.getByText("bge-small-zh-int8")).toBeVisible();
    expect(semanticGroup.getByRole("button", { name: "Update / redownload semantic pack" })).toBeEnabled();
    const uninstallBtn = semanticGroup.getByRole("button", { name: "Remove extended pack" });
    expect(uninstallBtn).toBeEnabled();

    // Uninstall extended pack -> falls back to built-in engine and hides remove button.
    fireEvent.click(uninstallBtn);
    await semanticGroup.findByText("Ready (built-in lightweight engine, offline available)");
    expect(tauriMocks.invoke).toHaveBeenCalledWith("semantic_index_uninstall_pack");
    expect(semanticGroup.queryByRole("button", { name: "Remove extended pack" })).not.toBeInTheDocument();
    expect(screen.getByText("Extended semantic pack removed; using the built-in lightweight engine.")).toBeVisible();

    // Redownload pack -> enters downloading state without percentage when progress is null.
    fireEvent.click(semanticGroup.getByRole("button", { name: "Update / redownload semantic pack" }));
    await semanticGroup.findByText("Downloading…");
    expect(tauriMocks.invoke).toHaveBeenCalledWith("semantic_index_redownload");
    expect(screen.getByText("Started downloading the offline semantic pack in the background.")).toBeVisible();

    // Clear semantic cache invokes semantic_index_clear.
    fireEvent.click(semanticGroup.getByRole("button", { name: "Clear offline semantic cache" }));
    await screen.findByText("Offline semantic cache cleared.");
    expect(tauriMocks.invoke).toHaveBeenCalledWith("semantic_index_clear");

    // Disabled state hides pack action buttons and renders notInstalled cleanly.
    currentStatus = {
      enabled: false,
      installed: false,
      modelId: "",
      indexedTables: 0,
      storageBytes: 0,
      packState: "notInstalled",
      packSource: "builtin",
      downloadProgress: null,
    };
    const disabledSettings = defaultEffectiveSettings("source");
    disabledSettings.app.privacy.localSemanticSearch = false;
    view.rerender(<SettingsPage {...baseProps} settings={disabledSettings} initialCategory="privacy" />);
    await semanticGroup.findByText("Not installed");
    expect(semanticGroup.queryByRole("button", { name: "Update / redownload semantic pack" })).not.toBeInTheDocument();
    expect(semanticGroup.queryByRole("button", { name: "Clear offline semantic cache" })).not.toBeInTheDocument();

    // Unmounting cleans up the Tauri event listener.
    view.unmount();
    await waitFor(() => expect(unlistenSpy).toHaveBeenCalled());
  });
});
