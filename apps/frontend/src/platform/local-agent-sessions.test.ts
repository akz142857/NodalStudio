import type { AgentRunRecord } from "../components/code-view/agents/agent-types";
import { afterEach, expect, it, vi } from "vitest";
import { selectWorkspaceGeneration } from "./workspace-storage";
import { invoke } from "./desktop-invoke";

vi.mock("./desktop-invoke", () => ({ invoke: vi.fn() }));
vi.mock("./workspace-records", () => ({ isDesktopRecordStoreAvailable: () => true }));

afterEach(() => {
  selectWorkspaceGeneration(null);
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

it("does not seal the legacy mapping with empty data when reset state cannot be read", async () => {
  const { snapshotLegacyAgentSessions } = await import("./local-agent-sessions");
  selectWorkspaceGeneration(undefined);
  await snapshotLegacyAgentSessions();
  expect(invoke).not.toHaveBeenCalled();
});

it("keeps the original generation for a history import and stops between pages on reset", async () => {
  const { migrateLocalAgentRuns, saveLocalAgentSessions } = await import("./local-agent-sessions");
  selectWorkspaceGeneration("first");
  const runs = Array.from({ length: 101 }, (_, i) => ({
    id: String(i), prompt: "old", startedAt: "2026-12-29T00:00:00Z",
  } as AgentRunRecord));
  vi.mocked(invoke).mockImplementationOnce(() => {
    selectWorkspaceGeneration("second");
    return Promise.resolve();
  });
  await migrateLocalAgentRuns("/project", "repo", runs);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith("migrate_local_agent_runs", expect.objectContaining({ workspaceResetGeneration: "first" }));
  await saveLocalAgentSessions("/project", []);
  expect(invoke).toHaveBeenLastCalledWith("save_local_agent_sessions", {
    projectRoot: "/project", inputs: [], workspaceResetGeneration: "second",
  });
});
