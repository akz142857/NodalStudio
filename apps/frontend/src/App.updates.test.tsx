import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { useAvailableUpdate } from "./components/settings/use-available-update";
import { defaultEffectiveSettings, getPlatform, type CaptureSnapshotResult, type UpdateStatus, type UpgradeCelebration } from "./platform";
import { reportSemantics, reportSnapshot } from "./test/schema-report-fixture";

vi.mock("./components/SchemaCanvas", () => ({ SchemaCanvas: () => <p>Restored model</p> }));
vi.mock("./components/ConnectionPanel", () => ({ ConnectionPanel: ({ onSnapshot }: { onSnapshot: (value: CaptureSnapshotResult) => void }) =>
  <button onClick={() => onSnapshot({ snapshot: reportSnapshot, stored: false, changeSet: null })}>Restore model</button> }));

const available: UpdateStatus = { phase: "available", currentVersion: "0.2.0", availableVersion: "0.2.1", notes: "Update notice improvements",
  downloadUrl: null, downloadedBytes: 0, totalBytes: null, checkedAt: null, error: null,
  configured: true, canCheck: true, manualOnly: false, source: "GitHub Releases", configurationMessage: null, canDownload: true, canInstall: false };
const updateButtonName = "Nodal Studio 0.2.1 is available";
const updateBannerName = "Application update";
const pendingCelebration: UpgradeCelebration = { version: "0.2.0", portraitId: "nikola-tesla" };

function setup(options: { automatic?: boolean; offline?: boolean; web?: boolean; store?: boolean; managed?: boolean; notifications?: boolean; quiet?: boolean } = {}) {
  if (options.quiet) vi.spyOn(Date.prototype, "toTimeString").mockReturnValue("12:00:00");
  const platform = getPlatform();
  const settings = (sourceId?: string) => {
    const value = defaultEffectiveSettings(sourceId);
    value.app.legacyStorageMigrationVersion = 3;
    value.app.updates.automaticChecks = options.automatic ?? value.app.updates.automaticChecks;
    value.app.privacy.offlineMode = options.offline ?? false;
    value.app.notifications.updateAvailable = options.notifications ?? true;
    value.app.notifications.quietHoursEnabled = options.quiet ?? false;
    value.app.notifications.quietHoursStart = "00:00";
    value.app.notifications.quietHoursEnd = "23:59";
    if (options.managed) value.managed.push({ path: "updates.automaticChecks", source: "Organization Policy", reason: "Update checks disabled" });
    if (value.source) { value.source.legacyStorageMigrationVersion = 3; value.source.refresh.intervalSeconds = 0; }
    return value;
  };
  vi.spyOn(platform, "getRuntimeInfo").mockResolvedValue({ kind: options.web ? "web" : "desktop", label: "Update test runtime", version: "0.2.0",
    distribution: options.store ? "macAppStore" : undefined });
  vi.spyOn(platform, "listDataSources").mockResolvedValue([]);
  const getSettings = vi.spyOn(platform, "getSettings").mockImplementation((id) => Promise.resolve(settings(id)));
  vi.spyOn(platform, "getSemantics").mockResolvedValue(reportSemantics);
  vi.spyOn(platform, "listRecentSnapshotIds").mockResolvedValue([]);
  const check = vi.spyOn(platform, "checkForUpdates").mockResolvedValue(available);
  const readStatus = vi.spyOn(platform, "getUpdateStatus").mockResolvedValue(available);
  const download = vi.spyOn(platform, "downloadUpdate").mockResolvedValue();
  const install = vi.spyOn(platform, "installUpdate").mockResolvedValue();
  const prepareCelebration = vi.spyOn(platform, "prepareUpgradeCelebration").mockResolvedValue(null);
  const claimCelebration = vi.spyOn(platform, "claimUpgradeCelebration").mockResolvedValue(true);
  const mount = () => render(<StrictMode><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><App /></QueryClientProvider></StrictMode>);
  return { check, readStatus, download, install, getSettings, settings, mount, prepareCelebration, claimCelebration };
}

beforeEach(() => { localStorage.clear(); window.history.replaceState(null, "", "/"); });
afterEach(() => vi.restoreAllMocks());

describe("startup update notifications", () => {
  it("checks by default and opens the update page from the banner without downloading or installing", async () => {
    const { check, download, install, mount } = setup();
    mount();
    const banner = await screen.findByRole("region", { name: updateBannerName });
    expect(banner).toHaveTextContent(updateButtonName);
    expect(screen.queryByRole("button", { name: updateButtonName })).not.toBeInTheDocument();
    expect(check).toHaveBeenCalledOnce();
    fireEvent.click(within(banner).getByRole("button", { name: "View update" }));
    await vi.dynamicImportSettled();
    expect(await screen.findByRole("heading", { name: "An update is available" })).toBeVisible();
    expect(window.location.hash).toBe("#/settings/updates");
    expect(screen.getByRole("button", { name: "Download update" })).toBeEnabled();
    expect(download).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });

  it("keeps the toolbar entry after dismissing the banner and clearing the notification", async () => {
    const { check, download, install, mount } = setup();
    mount();
    const banner = await screen.findByRole("region", { name: updateBannerName });
    fireEvent.click(within(banner).getByRole("button", { name: "Later" }));
    expect(banner).not.toBeInTheDocument();
    const toolbar = screen.getByRole("button", { name: updateButtonName });
    expect(toolbar.closest(".app-tools")).toBeInTheDocument();
    fireEvent.focus(toolbar);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent(updateButtonName);
    expect(tooltip.parentElement).toBe(document.body);
    fireEvent.click(screen.getByRole("button", { name: "Open notifications" }));
    const notifications = screen.getByRole("region", { name: "Notifications" });
    expect(notifications).toHaveTextContent("Application update available");
    expect(within(notifications).getByRole("button", { name: "View update" })).toBeEnabled();
    fireEvent.click(within(notifications).getByRole("button", { name: "Clear" }));
    expect(notifications).not.toHaveTextContent("Application update available");
    fireEvent.click(screen.getByRole("button", { name: updateButtonName }));
    await vi.dynamicImportSettled();
    expect(await screen.findByRole("heading", { name: "An update is available" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Notifications" })).not.toBeInTheDocument();
    expect(check).toHaveBeenCalledOnce();
    expect(download).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });

  it("retains a late startup update result while restoring the workspace", async () => {
    const { check, mount } = setup();
    let finish!: (value: UpdateStatus) => void;
    check.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    mount();
    await waitFor(() => expect(check).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Restore model" }));
    expect(await screen.findByText("Restored model")).toBeVisible();
    await act(() => { finish(available); return Promise.resolve(); });
    expect(await screen.findByRole("region", { name: updateBannerName })).toHaveTextContent(updateButtonName);
    expect(check).toHaveBeenCalledOnce();
  });

  it.each([{ automatic: false }, { offline: true }, { web: true }, { store: true }, { managed: true }])("does not automatically check under restrictions %j", async (options) => {
    const { check, mount } = setup(options);
    mount();
    await act(async () => {});
    expect(check).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: updateButtonName })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: updateBannerName })).not.toBeInTheDocument();
  });

  it.each([{ notifications: false }, { quiet: true }])("keeps the passive toolbar entry while honoring notification preferences %j", async (options) => {
    const { check, mount } = setup(options);
    mount();
    expect(await screen.findByRole("button", { name: updateButtonName })).toBeVisible();
    expect(screen.queryByRole("region", { name: updateBannerName })).not.toBeInTheDocument();
    expect(check).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Open notifications" }));
    expect(screen.queryByText("Application update available")).not.toBeInTheDocument();
  });

  it("does not use enabled defaults to send a request when stored settings fail to load", async () => {
    const { check, getSettings, mount } = setup();
    getSettings.mockRejectedValue(new Error("Fixture storage unavailable"));
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Open notifications" }));
    expect(await screen.findByText("Stored settings could not be loaded")).toBeVisible();
    expect(check).not.toHaveBeenCalled();
  });

  it.each(["upToDate", "error"] as const)("does not advertise an update for %s", async (phase) => {
    const { check, mount } = setup();
    if (phase === "error") check.mockRejectedValue(new Error("Fixture network unavailable"));
    else check.mockResolvedValue({ ...available, availableVersion: null });
    mount();
    await waitFor(() => expect(check).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: updateButtonName })).not.toBeInTheDocument();
  });

  it("shares a manual GitHub check with the toolbar when startup checks are off", async () => {
    const { check, readStatus, mount } = setup({ automatic: false });
    window.history.replaceState(null, "", "#/settings/updates");
    const release: UpdateStatus = { ...available, manualOnly: true, canDownload: false };
    readStatus.mockResolvedValue({ ...release, phase: "idle", availableVersion: null });
    check.mockImplementation(() => { readStatus.mockResolvedValue(release); return Promise.resolve(release); });
    mount();
    expect(screen.queryByRole("button", { name: updateButtonName })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
    expect(await screen.findByRole("button", { name: updateButtonName })).toBeVisible();
    expect(await screen.findByRole("button", { name: "Get update on GitHub" })).toBeEnabled();
    expect(check).toHaveBeenCalledOnce();
  });

  it("ignores an old source's response and serializes checks when the channel changes", async () => {
    const { check, settings } = setup();
    let finish!: (value: UpdateStatus) => void;
    check.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ ...available, availableVersion: "0.3.0-beta.1" });
    const stable = settings().app.updates;
    const { result, rerender } = renderHook(({ updates }) => useAvailableUpdate(getPlatform(), true, updates), { initialProps: { updates: stable } });
    await waitFor(() => expect(check).toHaveBeenCalledOnce());
    rerender({ updates: { ...stable, channel: "beta" } });
    expect(check).toHaveBeenCalledOnce();
    expect(result.current.availableVersion).toBeNull();
    await act(() => { finish(available); return Promise.resolve(); });
    await waitFor(() => expect(result.current.availableVersion).toBe("0.3.0-beta.1"));
    expect(check).toHaveBeenCalledTimes(2);
  });
});

describe("post-upgrade celebration", () => {
  it("defers in the background, works offline, and closes without stealing focus", async () => {
    const { prepareCelebration, claimCelebration, mount } = setup({ offline: true });
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    prepareCelebration.mockResolvedValue(pendingCelebration);
    mount();
    await waitFor(() => expect(prepareCelebration).toHaveBeenCalledOnce());
    const [portraits] = prepareCelebration.mock.calls[0];
    expect(portraits).toHaveLength(32);
    expect(portraits).toEqual(expect.arrayContaining(["nikola-tesla", "pablo-picasso", "marie-curie", "archaeopteryx", "qilin"]));
    expect(claimCelebration).not.toHaveBeenCalled();

    const bell = screen.getByRole("button", { name: "Open notifications" });
    bell.focus();
    focus.mockReturnValue(true);
    fireEvent(window, new Event("focus"));
    const notice = await screen.findByRole("complementary", { name: "Upgrade celebration" });
    expect(notice).toHaveTextContent("Updated to 0.2.0");
    expect(notice).toHaveTextContent("Nikola Tesla");
    expect(notice.querySelector("img")).toHaveAttribute("src", expect.stringContaining("nikola-tesla.webp"));
    expect(notice.querySelector("img")).toHaveAttribute("data-cutout", "true");
    expect(bell).toHaveFocus();
    expect(claimCelebration).toHaveBeenCalledExactlyOnceWith(pendingCelebration);
    const close = within(notice).getByRole("button", { name: "Dismiss upgrade celebration" });
    close.focus();
    fireEvent.keyDown(close, { key: "Escape" });
    expect(notice).not.toBeInTheDocument();
    expect(bell).toHaveFocus();
    expect(claimCelebration).toHaveBeenCalledOnce();
  });

  it("shows the Picasso card again after the notification panel closes and handles a missing portrait", async () => {
    const { prepareCelebration, claimCelebration, mount } = setup();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    prepareCelebration.mockResolvedValue({ ...pendingCelebration, portraitId: "pablo-picasso" });
    mount();
    const notice = await screen.findByRole("complementary", { name: "Upgrade celebration" });
    const card = notice.querySelector(".agent-portrait-card[data-portrait-only]");
    expect(card).toBeInTheDocument();
    const artwork = card?.querySelector(".agent-portrait-card-art");
    expect(artwork?.childElementCount).toBe(1);
    expect(artwork?.firstElementChild).toBe(notice.querySelector("img"));
    expect(notice).toHaveTextContent("Pablo Picasso");
    expect(notice.querySelector("img")).toHaveAttribute("src", expect.stringContaining("pablo-picasso.webp"));
    expect(await screen.findByRole("button", { name: updateButtonName })).toBeVisible();
    expect(screen.queryByRole("region", { name: updateBannerName })).not.toBeInTheDocument();
    const bell = screen.getByRole("button", { name: "Open notifications" });
    fireEvent.click(bell);
    expect(screen.getByRole("region", { name: "Notifications" })).toBeVisible();
    expect(notice).not.toBeVisible();
    fireEvent.click(bell);
    expect(screen.getByRole("complementary", { name: "Upgrade celebration" })).toBe(notice);
    expect(claimCelebration).toHaveBeenCalledOnce();
    fireEvent.error(notice.querySelector("img")!);
    expect(notice.querySelector("img")).toBeNull();
    expect(notice).toHaveTextContent("Updated to 0.2.0");
    expect(notice).toHaveTextContent("Pablo Picasso");
    fireEvent.click(within(notice).getByRole("button", { name: "Dismiss upgrade celebration" }));
    expect(await screen.findByRole("region", { name: updateBannerName })).toBeVisible();
  });

  it("does not claim an upgrade during quiet hours or for a first install", async () => {
    const { prepareCelebration, claimCelebration, mount } = setup({ quiet: true });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const fresh = mount();
    await waitFor(() => expect(prepareCelebration).toHaveBeenCalledOnce());
    expect(claimCelebration).not.toHaveBeenCalled();
    fresh.unmount();
    prepareCelebration.mockResolvedValue(pendingCelebration);
    mount();
    await act(async () => {});
    expect(prepareCelebration).toHaveBeenCalledTimes(2);
    expect(claimCelebration).not.toHaveBeenCalled();
    expect(screen.queryByRole("complementary", { name: "Upgrade celebration" })).not.toBeInTheDocument();
  });

  it("keeps the pending notice while a modal is open", async () => {
    const { prepareCelebration, claimCelebration, mount } = setup({ store: true });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    prepareCelebration.mockResolvedValue(pendingCelebration);
    const dialog = document.createElement("dialog");
    dialog.open = true;
    document.body.append(dialog);
    try {
      mount();
      await waitFor(() => expect(prepareCelebration).toHaveBeenCalledOnce());
      expect(claimCelebration).not.toHaveBeenCalled();
      dialog.open = false;
      expect(await screen.findByRole("complementary", { name: "Upgrade celebration" })).toBeVisible();
      expect(claimCelebration).toHaveBeenCalledOnce();
    } finally {
      dialog.remove();
    }
  });
});
