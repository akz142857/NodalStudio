import { describe, expect, it } from "vitest";
import { buildInteractiveCliCommand } from "../agent-cli-command";
import {
  buildDefaultWorkspaceConfig,
  clampEffortForSelection,
  getEffortStopsForSelection,
  resolveEffectiveAgentRuntime,
  searchAllEnginesAndModels,
  supportsFastForSelection,
} from "./engine-capabilities";

const TOOL_LABELS = {
  codex: "Codex",
  claude_code: "Claude Code",
  antigravity: "Google Antigravity",
  opencode: "OpenCode",
} as const;

describe("engine-capabilities", () => {
  it("resolves workspace default inheritance vs explicit overrides", () => {
    const defaults = buildDefaultWorkspaceConfig("codex", {
      nativeTool: "claude_code",
      model: "opus",
      reasoningEffort: "high",
      fastMode: true,
      cliSandbox: "plan_readonly",
    });

    const inherited = resolveEffectiveAgentRuntime(
      { nativeTool: "codex", model: null, runtime: { useWorkspaceDefault: true } },
      defaults,
      "codex",
    );
    expect(inherited.tool).toBe("claude_code");
    expect(inherited.model).toBe("opus");
    expect(inherited.reasoningEffort).toBe("high");
    expect(inherited.fastMode).toBe(true);
    expect(inherited.cliSandbox).toBe("plan_readonly");
    expect(inherited.isUsingWorkspaceDefault).toBe(true);

    const custom = resolveEffectiveAgentRuntime(
      {
        nativeTool: "codex",
        model: "gpt-5.4",
        runtime: {
          useWorkspaceDefault: false,
          model: "gpt-5.4",
          reasoningEffort: "xhigh",
          fastMode: false,
          cliSandbox: "workspace_write",
        },
      },
      defaults,
      "codex",
    );
    expect(custom.tool).toBe("codex");
    expect(custom.model).toBe("gpt-5.4");
    expect(custom.reasoningEffort).toBe("xhigh");
    expect(custom.cliSandbox).toBe("workspace_write");
    expect(custom.isUsingWorkspaceDefault).toBe(false);
  });

  it("adapts effort stops and fast support per engine and model", () => {
    expect(getEffortStopsForSelection({}, "codex", "gpt-5.4")).toEqual([
      "default",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(supportsFastForSelection({}, "codex", "gpt-5.4")).toBe(true);
    expect(getEffortStopsForSelection({}, "codex", "gpt-4.1")).toEqual([]);
    expect(supportsFastForSelection({}, "codex", "gpt-4.1")).toBe(false);

    expect(getEffortStopsForSelection({}, "antigravity", "gemini-4-neon")).toEqual([
      "default",
      "low",
      "medium",
      "high",
    ]);
    expect(supportsFastForSelection({}, "antigravity", "gemini-4-neon")).toBe(false);

    expect(clampEffortForSelection("xhigh", ["default", "low", "medium", "high", "max"])).toBe("max");
    expect(clampEffortForSelection("max", ["default", "low", "medium", "high"])).toBe("high");
  });

  it("searches across all engines including collapsed more models", () => {
    const hits = searchAllEnginesAndModels("gpt-4.1", {}, TOOL_LABELS);
    expect(hits.some((h) => h.tool === "codex" && h.model.id === "gpt-4.1")).toBe(true);

    const geminiHits = searchAllEnginesAndModels("neon", {}, TOOL_LABELS);
    expect(geminiHits.some((h) => h.tool === "antigravity" && h.model.id === "gemini-4-neon")).toBe(true);
  });

  it("builds interactive CLI commands with zero flags on default and validated overrides otherwise", () => {
    expect(buildInteractiveCliCommand("codex", "sid_1")).toBe("codex resume sid_1");
    expect(
      buildInteractiveCliCommand("codex", "sid_1", {
        model: "gpt-5.4",
        reasoningEffort: "xhigh",
        fastMode: true,
        cliSandbox: "workspace_write",
      }),
    ).toBe(
      'codex resume sid_1 -c model="gpt-5.4" -c model_reasoning_effort="xhigh" -c service_tier="fast" -c sandbox_mode="workspace-write"',
    );
    expect(
      buildInteractiveCliCommand("claude_code", "sess_2", {
        model: "opus",
        reasoningEffort: "high",
        cliSandbox: "plan_readonly",
      }),
    ).toBe("claude --model opus --effort high --permission-mode plan --resume sess_2");
  });

  it.each(["opencode", "antigravity"] as const)("refuses unsupported read-only terminal launches for %s", (tool) => {
    expect(() => buildInteractiveCliCommand(tool, null, { cliSandbox: "plan_readonly" }))
      .toThrow("unsupported_sandbox");
  });
});
