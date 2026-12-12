import { expect, it, vi } from "vitest";
import {
  AGENT_NATIVE_TOOLS, defaultAgentTool, engineDefinition, HANDOFF_ENGINES, isNativeTool,
  NATIVE_HISTORY_ENGINES, NATIVE_TOOL_LABELS, PIPELINE_ENGINES, READ_ONLY_ENGINES, supportsPipelineLead,
} from "./agent-engine-registry";
import { detectNativeAgentTools, fallbackModelCatalogForTool, isInstalledAgentCli } from "./agent-tools";
import { isDesktopRecordStoreAvailable } from "./workspace-records";
import { invoke } from "./desktop-invoke";

vi.mock("./desktop-invoke", () => ({ invoke: vi.fn() }));
vi.mock("./workspace-records", () => ({ isDesktopRecordStoreAvailable: vi.fn() }));

it("distinguishes registered engines, pipeline workers and read-only leads", () => {
  expect(AGENT_NATIVE_TOOLS).toEqual(["codex", "claude_code", "antigravity", "opencode"]);
  expect(PIPELINE_ENGINES).toEqual(["codex", "claude_code", "antigravity"]);
  expect(HANDOFF_ENGINES).toEqual(PIPELINE_ENGINES);
  expect(NATIVE_HISTORY_ENGINES).toEqual(PIPELINE_ENGINES);
  expect(READ_ONLY_ENGINES).toEqual(["codex", "claude_code"]);
  expect(AGENT_NATIVE_TOOLS.filter(supportsPipelineLead)).toEqual(READ_ONLY_ENGINES);
  expect(defaultAgentTool([])).toBe("codex");
  expect(defaultAgentTool(["claude_code", "antigravity"])).toBe("antigravity");
  expect(isNativeTool("toString")).toBe(false);
  expect(isNativeTool("local_test")).toBe(false);
});

it("keeps bundled catalogs and fallback detection consistent without claiming an installation", async () => {
  vi.mocked(isDesktopRecordStoreAvailable).mockReturnValue(false);
  const statuses = await detectNativeAgentTools();
  expect(statuses.map(status => status.binaryName)).toEqual(["codex", "claude", "agy", "opencode"]);
  expect(statuses.some(isInstalledAgentCli)).toBe(false);
  for (const status of statuses) {
    const entry = engineDefinition(status.id);
    expect(status.displayName).toBe(NATIVE_TOOL_LABELS[status.id]);
    expect(Object.values(entry.features).every(value => value === true)).toBe(true);
    const { models, supportsRefresh } = fallbackModelCatalogForTool(status.id);
    expect(supportsRefresh).toBe(status.id !== "antigravity");
    expect(status.supportsDynamicModels).toBe(supportsRefresh);
    expect(models.length).toBeGreaterThan(0);
    expect(new Set(models.map(model => model.id)).size).toBe(models.length);
    for (const model of models) {
      expect(["primary", "more"]).toContain(model.tier);
      for (const level of model.effortLevels) {
        expect(["minimal", "low", "medium", "high", "xhigh", "max"]).toContain(level);
      }
    }
  }
});

it("shares concurrent desktop scans and retries after an error", async () => {
  vi.mocked(isDesktopRecordStoreAvailable).mockReturnValue(true);
  vi.mocked(invoke).mockRejectedValueOnce(new Error("scan failed")).mockResolvedValueOnce([]);
  const first = detectNativeAgentTools();
  expect(detectNativeAgentTools()).toBe(first);
  await expect(first).rejects.toThrow("scan failed");
  await expect(detectNativeAgentTools()).resolves.toEqual([]);
  expect(invoke).toHaveBeenCalledTimes(2);
});
