import { invoke } from "@tauri-apps/api/core";
import { afterEach, expect, it, vi } from "vitest";
import { PROVIDER_SESSIONS_STORAGE_KEY } from "./local-agent-sessions";
import { TauriPlatform } from "./tauri-platform";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(PROVIDER_SESSIONS_STORAGE_KEY);
});

it("discards the old session mapping on committed resets with deferred keychain cleanup", async () => {
  const receipt = { affected: 1, workspaceResetGeneration: "new-workspace", pendingCredentialCleanup: false, pendingGithubCleanup: false, pendingMcpCleanup: true, cacheCleanupFailed: false };
  vi.mocked(invoke).mockResolvedValueOnce(receipt);
  localStorage.setItem(PROVIDER_SESSIONS_STORAGE_KEY, "old");
  await expect(new TauriPlatform().factoryReset("DELETE LOCAL DATA")).resolves.toEqual(receipt);
  expect(invoke).toHaveBeenCalledWith("factory_reset", { input: { confirmation: "DELETE LOCAL DATA" } });
  expect(localStorage.getItem(PROVIDER_SESSIONS_STORAGE_KEY)).toBeNull();
});

it("does not turn a committed reset into a rejected command if WebView storage is unavailable", async () => {
  vi.mocked(invoke).mockResolvedValueOnce({ affected: 2, workspaceResetGeneration: "new-workspace", pendingCredentialCleanup: false, pendingGithubCleanup: false, pendingMcpCleanup: false, cacheCleanupFailed: false });
  vi.spyOn(localStorage, "removeItem").mockImplementationOnce(() => { throw new Error("unavailable"); });
  await expect(new TauriPlatform().factoryReset("DELETE LOCAL DATA")).resolves.toEqual({
    affected: 2, workspaceResetGeneration: "new-workspace", pendingCredentialCleanup: false, pendingGithubCleanup: false, pendingMcpCleanup: false, cacheCleanupFailed: true,
  });
});
