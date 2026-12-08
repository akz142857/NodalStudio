import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "./desktop-invoke";

vi.mock("./desktop-invoke", () => ({ invoke: vi.fn() }));
vi.mock("./workspace-records", () => ({ isDesktopRecordStoreAvailable: () => true }));

afterEach(() => {
  localStorage.clear();
  vi.mocked(invoke).mockReset();
});

it("stages startup bytes before old mappings are evicted and retries with those same bytes", async () => {
  const { PROVIDER_SESSIONS_STORAGE_KEY, snapshotLegacyAgentSessions, discardLegacyAgentSnapshot } =
    await import("./local-agent-sessions");
  const original = JSON.stringify({ "repo:C:\\tree:reviewer:codex": "original" });
  localStorage.setItem(PROVIDER_SESSIONS_STORAGE_KEY, original);
  vi.mocked(invoke).mockRejectedValueOnce(new Error("busy")).mockResolvedValue(undefined);
  const first = snapshotLegacyAgentSessions();
  localStorage.setItem(PROVIDER_SESSIONS_STORAGE_KEY, "{}");
  await expect(first).rejects.toThrow("busy");
  await Promise.all([snapshotLegacyAgentSessions(), snapshotLegacyAgentSessions()]);
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["snapshot_legacy_agent_sessions", { rawJson: original }],
    ["snapshot_legacy_agent_sessions", { rawJson: original }],
  ]);
  discardLegacyAgentSnapshot();
  expect(localStorage.getItem(PROVIDER_SESSIONS_STORAGE_KEY)).toBeNull();
  await snapshotLegacyAgentSessions();
  expect(invoke).toHaveBeenLastCalledWith("snapshot_legacy_agent_sessions", { rawJson: "{}" });
});
