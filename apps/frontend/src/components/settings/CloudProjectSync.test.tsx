import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { defaultEffectiveSettings, type NodalStudioPlatform } from "../../platform";
import { invoke } from "../../platform/desktop-invoke";
import { TauriPlatform } from "../../platform/tauri-platform";
import type { CloudReview, SyncProjectOutcome } from "../../platform/types";
import { SettingsPage } from "../SettingsPage";

vi.mock("../../platform/desktop-invoke", () => ({ invoke: vi.fn() }));

afterEach(() => { vi.unstubAllEnvs(); });

const review: CloudReview = {
  token: "review-1", version: 5,
  items: [
    {
      key: "annotation:orders", kind: "annotation", label: "public.orders",
      local: { description: "Local note", owner: "Fulfilment", tags: ["paid", "delivered"], isCore: true },
      remote: { description: "Remote note", owner: "Billing", tags: [], isCore: false },
    },
    {
      key: "domain:billing", kind: "domain", label: "Billing",
      local: null, remote: { name: "Remote billing", tableKeys: [{ schema: "public", name: "invoices" }] },
    },
  ],
};
const success = { version: 6, fingerprint: "schema", deduplicated: false, uploadedEvents: 2 };
const input = { sourceId: "source", projectId: "project", apiUrl: "https://example.invalid", accessToken: "", baseVersion: 3 };

function settingsFor(source = "source") {
  const settings = defaultEffectiveSettings(source);
  settings.app.general.language = "en";
  settings.app.privacy.offlineMode = false;
  settings.source!.cloud = {
    ...settings.source!.cloud, enabled: true, credentialConfigured: true, endpoint: input.apiUrl,
    projectId: input.projectId, baseVersion: input.baseVersion, conflictStrategy: "keepLocal",
  };
  return settings;
}

function mount() {
  vi.stubEnv("VITE_ENABLE_TEAM_CLOUD_SYNC", "true");
  const syncProject = vi.fn<NodalStudioPlatform["syncProject"]>().mockResolvedValueOnce({ review });
  const listSyncDiagnostics = vi.fn<NodalStudioPlatform["listSyncDiagnostics"]>().mockResolvedValue([
    { id: "event", eventKind: "annotation.save", state: "pending", attempts: 0, createdAt: "2026-01-01" },
  ]);
  const onReload = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const platform = { syncProject, listSyncDiagnostics } as unknown as NodalStudioPlatform;
  const view = (settings: ReturnType<typeof settingsFor>, activeSourceId = settings.source!.sourceId) => (
    <SettingsPage platform={platform} settings={settings} activeSourceId={activeSourceId} initialCategory="cloud"
      runtime={{ kind: "desktop", label: "Test", version: "test" }} dataSources={[]}
      onClose={vi.fn()} onUpdateApp={vi.fn()} onUpdateSource={vi.fn()} onResetApp={vi.fn()} onResetSource={vi.fn()}
      onReload={onReload} onDataSourcesChanged={vi.fn()} onFactoryReset={vi.fn()} />
  );
  const { rerender, unmount } = render(view(settingsFor()));
  return {
    syncProject, onReload, listSyncDiagnostics, unmount,
    show: (settings: ReturnType<typeof settingsFor>, activeSourceId?: string) => rerender(view(settings, activeSourceId)),
  };
}

const publish = () => fireEvent.click(screen.getByRole("button", { name: "Publish now" }));
const apply = () => screen.getByRole("button", { name: "Apply choices and retry sync" });
const choose = (group: string, side: string) =>
  fireEvent.click(within(screen.getByRole("group", { name: group })).getByRole("radio", { name: side }));

async function decide() {
  publish();
  await screen.findByText("Review conflicts with remote version 5");
  expect(apply()).toBeDisabled();
  choose("Annotation · public.orders", "Keep local");
  choose("Business domain · Billing", "Keep remote");
  expect(apply()).toBeDisabled();
  choose("All other synced content", "Keep remote");
  expect(apply()).toBeEnabled();
}

it("passes the resolution beside the original target through the desktop bridge", async () => {
  const platform = new TauriPlatform();
  const resolution = { token: "token", choices: {}, other: "remote" } as const;
  vi.mocked(invoke).mockResolvedValueOnce({ review }).mockResolvedValueOnce(success);
  await expect(platform.syncProject(input)).resolves.toEqual({ review });
  expect(invoke).toHaveBeenLastCalledWith("sync_project", { input, resolution: null });
  await expect(platform.syncProject(input, resolution)).resolves.toEqual(success);
  expect(invoke).toHaveBeenLastCalledWith("sync_project", { input, resolution });
});

it("shows both versions and missing items, then retries with exactly the explicit decisions and refreshes the queue", async () => {
  const { syncProject, listSyncDiagnostics, onReload } = mount();
  syncProject.mockRejectedValueOnce(new Error("Network interrupted")).mockResolvedValueOnce(success);
  await decide();
  expect(syncProject).toHaveBeenCalledExactlyOnceWith(input);
  expect(onReload).not.toHaveBeenCalled();
  expect(screen.queryByText("Metadata published.")).not.toBeInTheDocument();
  const annotation = screen.getByRole("group", { name: "Annotation · public.orders" });
  expect(annotation).toHaveTextContent("Local note");
  expect(annotation).toHaveTextContent("Remote note");
  const domain = screen.getByRole("group", { name: "Business domain · Billing" });
  expect(domain).toHaveTextContent("Item does not exist");
  expect(domain).toHaveTextContent("public.invoices");
  fireEvent.click(apply());
  expect(await screen.findByText("Network interrupted")).toBeVisible();
  expect(apply()).toBeEnabled();
  fireEvent.click(apply());
  expect(await screen.findByText("Metadata published.")).toBeVisible();
  const resolution = {
    token: review.token, other: "remote", choices: { "annotation:orders": "local", "domain:billing": "remote" },
  };
  expect(syncProject.mock.calls).toEqual([[input], [input, resolution], [input, resolution]]);
  expect(onReload).toHaveBeenCalledOnce();
  expect(listSyncDiagnostics).toHaveBeenCalledExactlyOnceWith(input.sourceId);
  expect(screen.getByText("annotation.save")).toBeVisible();
  expect(screen.queryByText("Network interrupted")).not.toBeInTheDocument();
  expect(screen.queryByRole("radio")).not.toBeInTheDocument();
});

it("requires a new decision on every item after another conflict and allows cancellation", async () => {
  const { syncProject, onReload } = mount();
  syncProject.mockResolvedValueOnce({ review: { ...review, token: "review-2", version: 7 } });
  await decide();
  fireEvent.click(apply());
  await screen.findByText("Review conflicts with remote version 7");
  expect(screen.getByText(/project changed again/i)).toBeVisible();
  expect(screen.getAllByRole("radio")).toHaveLength(6);
  expect(screen.queryByRole("radio", { checked: true })).toBeNull();
  expect(apply()).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("radio")).toBeNull();
  expect(syncProject).toHaveBeenCalledTimes(2);
  expect(onReload).not.toHaveBeenCalled();
});

it.each(["projectId", "endpoint", "baseVersion", "syncDomains", "source"] as const)(
  "drops a pending resolution when %s changes, including after switching back", async (field) => {
    const { syncProject, onReload, listSyncDiagnostics, show } = mount();
    let resolve!: (value: SyncProjectOutcome) => void;
    const late = new Promise<SyncProjectOutcome>((done) => { resolve = done; });
    syncProject.mockReturnValueOnce(late);
    await decide();
    fireEvent.click(apply());
    expect(apply()).toBeDisabled();
    const next = settingsFor(field === "source" ? "other" : "source");
    const cloud = next.source!.cloud;
    if (field === "baseVersion") cloud.baseVersion++;
    else if (field === "syncDomains") cloud.syncDomains = !cloud.syncDomains;
    else if (field !== "source") cloud[field] = "changed";
    show(next);
    expect(screen.queryByRole("radio")).toBeNull();
    show(settingsFor());
    await act(async () => { resolve(field === "baseVersion" ? { review } : success); await late; });
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByText("Metadata published.")).toBeNull();
    expect(onReload).not.toHaveBeenCalled();
    expect(listSyncDiagnostics).not.toHaveBeenCalled();
  },
);

it("requires saved cloud settings and the matching active source for publishing", async () => {
  const { show, syncProject } = mount();
  await decide();
  fireEvent.change(screen.getByRole("textbox", { name: "Project ID" }), { target: { value: "new-project" } });
  expect(screen.getByRole("button", { name: "Publish now" })).toBeDisabled();
  expect(screen.queryByRole("radio")).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "Project ID" }), { target: { value: input.projectId } });
  expect(screen.getByRole("button", { name: "Publish now" })).toBeEnabled();
  show(settingsFor(), "other");
  expect(screen.getByRole("button", { name: "Publish now" })).toBeDisabled();
  expect(syncProject).toHaveBeenCalledTimes(1);
});

it.each(["category", "settings", "review"] as const)(
  "reloads only committed results after leaving the cloud panel via %s", async (transition) => {
    const { syncProject, onReload, listSyncDiagnostics, unmount } = mount();
    let resolve!: (value: SyncProjectOutcome) => void;
    const late = new Promise<SyncProjectOutcome>((done) => { resolve = done; });
    syncProject.mockReturnValueOnce(late);
    await decide();
    fireEvent.click(apply());
    if (transition === "settings") unmount();
    else fireEvent.click(screen.getByRole("button", { name: "General" }));
    await act(async () => { resolve(transition === "review" ? { review } : success); await late; });
    expect(onReload).toHaveBeenCalledTimes(transition === "review" ? 0 : 1);
    expect(listSyncDiagnostics).not.toHaveBeenCalled();
    expect(screen.queryByText("Metadata published.")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
  },
);

it("never submits a resolved batch twice when refreshing settings fails", async () => {
  const { syncProject, onReload, listSyncDiagnostics } = mount();
  syncProject.mockResolvedValueOnce(success);
  onReload.mockRejectedValueOnce(new Error("Reload failed"));
  await decide();
  fireEvent.click(apply());
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/Sync succeeded/));
  expect(screen.queryByRole("radio")).toBeNull();
  expect(listSyncDiagnostics).toHaveBeenCalledOnce();
  expect(syncProject).toHaveBeenCalledTimes(2);
});

it.each([
  ["en", "Publish now", "All other synced content", "Keep remote", "Apply choices and retry sync",
    "Sync completed. The remote schema change set was skipped because the matching local snapshot is missing."],
  ["zhCn", "立即发布", "其余所有同步内容", "保留远端", "应用选择并重试同步",
    "同步完成。缺少对应的本地快照，未导入远端结构变更集。"],
] as const)("asks for the remaining content even with no item differences, then reports a skipped change set in %s",
  async (language, start, remaining, remote, confirm, notice) => {
    const { show, syncProject, onReload } = mount();
    const settings = settingsFor();
    settings.app.general.language = language;
    show(settings);
    syncProject.mockReset()
      .mockResolvedValueOnce({ review: { ...review, items: [] } })
      .mockResolvedValueOnce({ ...success, skippedChangeSet: true });
    fireEvent.click(screen.getByRole("button", { name: start }));
    const retry = await screen.findByRole("button", { name: confirm });
    expect(retry).toBeDisabled();
    choose(remaining, remote);
    fireEvent.click(retry);
    expect(await screen.findByText(notice)).toBeVisible();
    expect(syncProject).toHaveBeenLastCalledWith(input, { token: review.token, other: "remote", choices: {} });
    expect(onReload).toHaveBeenCalledOnce();
  });

it("refreshes a committed version while keeping a draft begun during the upload", async () => {
  const { syncProject, onReload, show } = mount();
  let resolve!: (value: SyncProjectOutcome) => void;
  const late = new Promise<SyncProjectOutcome>((done) => { resolve = done; });
  syncProject.mockReturnValueOnce(late).mockResolvedValueOnce(success);
  await decide();
  fireEvent.click(apply());
  const project = () => screen.getByRole("textbox", { name: "Project ID" });
  fireEvent.change(project(), { target: { value: "draft" } });
  await act(async () => { resolve(success); await late; });
  expect(onReload).toHaveBeenCalledTimes(1);
  const latest = settingsFor();
  latest.source!.cloud.baseVersion = success.version;
  show(latest);
  expect(project()).toHaveValue("draft");
  expect(screen.getByRole("button", { name: "Publish now" })).toBeDisabled();
  fireEvent.change(project(), { target: { value: input.projectId } });
  publish();
  await screen.findByText("Metadata published.");
  expect(syncProject).toHaveBeenLastCalledWith({ ...input, baseVersion: success.version });
});
