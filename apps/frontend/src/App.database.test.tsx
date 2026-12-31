import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { defaultEffectiveSettings, getPlatform, type DataSourceProfile } from "./platform";
import { reportSnapshot, reportSemantics } from "./test/schema-report-fixture";

// Keep the history entry point without mounting the diagram's layout observers.
vi.mock("./components/SchemaCanvas", async () => ({
  SchemaCanvas: (await import("./components/DatabaseSnapshotHeader")).DatabaseSnapshotHeader,
}));

const saved = reportSnapshot;
const older = { ...saved, id: "older", fingerprint: "older-schema", capturedAt: "2026-01-10T10:10:00Z" };
const profile = {
  id: saved.sourceId, database: saved.database.name, databaseType: "postgreSql", host: "db.invalid",
  port: 5432, displayName: "Commerce", username: "reader", sslMode: "require",
  createdAt: saved.capturedAt, updatedAt: saved.capturedAt,
} as DataSourceProfile;

function mount(connected = false) {
  const platform = getPlatform();
  localStorage.setItem("nodalstudio:last-workspace-mode", "database");
  vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind: "desktop", label: "Database test", version: "test" });
  vi.spyOn(platform, "getSettings").mockImplementation((id) => {
    const settings = defaultEffectiveSettings(id);
    settings.app.legacyStorageMigrationVersion = 3;
    settings.app.appearance.leftSidebarExpanded = connected;
    settings.app.general.lastViewMode = "database";
    settings.app.general.lastSourceId = saved.sourceId;
    settings.app.general.reopenLastWorkspace = true;
    settings.app.general.startPage = "lastDataSource";
    if (settings.source) {
      settings.source.refresh.autoConnect = true;
      settings.source.refresh.intervalSeconds = 0;
    }
    return Promise.resolve(settings);
  });
  vi.spyOn(platform, "listDataSources").mockResolvedValue(connected ? [profile] : []);
  vi.spyOn(platform, "getSemantics").mockResolvedValue(reportSemantics);
  vi.spyOn(platform, "listRecentSnapshotIds").mockResolvedValue([saved.id, older.id]);
  vi.spyOn(platform, "getSnapshot").mockImplementation((id) => Promise.resolve(id === older.id ? older : saved));
  vi.spyOn(platform, "listSnapshots").mockResolvedValue([saved, older].map(({ id, sourceId, fingerprint, capturedAt }) => ({
    id, sourceId, fingerprint, capturedAt, schemaCount: 2, tableCount: 3, databaseName: saved.database.name,
  })));
  const capture = vi.spyOn(platform, "capturePostgresSnapshot").mockResolvedValue({ snapshot: saved, stored: false, changeSet: null });
  const query = vi.spyOn(platform, "executeReadonlyQuery");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><App /></QueryClientProvider>);
  return { capture, query };
}

describe("Database workspace entry and history", { timeout: 20_000 }, () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

  it.each([["Open SQLite…", "sqlite"], ["Add database", "postgreSql"]])("opens %s with a collapsed sidebar", async (label, engine) => {
    const { capture } = mount();
    const entry = await screen.findByRole("button", { name: "Open SQLite…" });
    const actions = within(entry.parentElement!);
    expect(document.querySelector(".sidebar")).not.toBeVisible();
    fireEvent.click(actions.getByRole("button", { name: label }));
    const field = await screen.findByRole("combobox", { name: "Database engine" });
    expect(field).toHaveValue(engine);
    if (engine === "sqlite") {
      expect(screen.getByRole("button", { name: "Choose database file" })).toBeVisible();
      expect(screen.queryByRole("textbox", { name: "Host" })).toBeNull();
    }
    expect(capture).not.toHaveBeenCalled();
  });

  it("keeps an existing SQL tab paused on a historical schema until explicitly returning to the latest schema", async () => {
    const { capture, query } = mount(true);
    fireEvent.click((await screen.findAllByRole("button", { name: "New SQL" }))[0]);
    await screen.findByRole("textbox", { name: "SQL editor" }, { timeout: 5000 });
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open schema history" }));
    fireEvent.click(await screen.findByRole("button", { name: /older-sc/ }));
    await screen.findByRole("button", { name: "Return to latest model" });
    fireEvent.click(screen.getByRole("button", { name: "Database" }));
    expect(await screen.findByText(/^Historical schema ·/)).toBeVisible();
    const editor = screen.getByRole("textbox", { name: "SQL editor" });
    fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
    expect(screen.getByRole("button", { name: /^Run Query/ })).toBeDisabled();
    expect(screen.getByText(/You can still edit your SQL/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Return to latest schema" }));
    await waitFor(() => expect(screen.queryByText(/^Historical schema ·/)).toBeNull());
    expect(screen.getByRole("button", { name: "Database" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("textbox", { name: "SQL editor" })).toBeVisible();
    expect(query).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledOnce();
  });
});
