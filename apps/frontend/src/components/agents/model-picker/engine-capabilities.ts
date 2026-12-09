import type { Translate } from "../../../i18n";
import type { OrchestratorMode } from "../../../platform/agent-cli-driver";
import type {
  AgentCliSandboxMode,
  AgentNativeTool,
  AgentReasoningEffort,
  AgentRoleRecord,
  AgentRuntimeConfig,
  AgentWorkspaceDefaults,
} from "../../code-view/agents/agent-types";
import { AGENT_NATIVE_TOOLS } from "../../code-view/agents/agent-types";
import {
  fallbackModelCatalogForTool,
  type NativeAgentModelCatalog,
  type NativeAgentModelDescriptor,
} from "../../../platform/agent-tools";

export type EffectiveCliSandbox = Exclude<AgentCliSandboxMode, "inherit">;

export function supportsEnforcedReadOnly(tool: AgentNativeTool): tool is "codex" | "claude_code" {
  return tool === "codex" || tool === "claude_code";
}

export function resolveLeadOrchestratorMode(mode: OrchestratorMode, tool: AgentNativeTool): OrchestratorMode {
  return mode !== "direct" && !supportsEnforcedReadOnly(tool) ? "direct" : mode;
}

export const EFFORT_LABEL_KEYS = {
  default: "agentsWorkspace.modelPicker.effortDefault",
  minimal: "agentsWorkspace.modelPicker.effortMinimal",
  low: "agentsWorkspace.modelPicker.effortLow",
  medium: "agentsWorkspace.modelPicker.effortMedium",
  high: "agentsWorkspace.modelPicker.effortHigh",
  xhigh: "agentsWorkspace.modelPicker.effortXHigh",
  max: "agentsWorkspace.modelPicker.effortMax",
} as const satisfies Record<AgentReasoningEffort, string>;

export const SANDBOX_LABEL_KEYS = {
  plan_readonly: "agentsWorkspace.modelPicker.sandboxPlanReadonly",
  workspace_write: "agentsWorkspace.modelPicker.sandboxWorkspaceWrite",
  full_access: "agentsWorkspace.modelPicker.sandboxFullAccess",
} as const satisfies Record<EffectiveCliSandbox, string>;

export const SANDBOX_DESC_KEYS = {
  plan_readonly: "agentsWorkspace.modelPicker.sandboxPlanReadonlyDesc",
  workspace_write: "agentsWorkspace.modelPicker.sandboxWorkspaceWriteDesc",
  full_access: "agentsWorkspace.modelPicker.sandboxFullAccessDesc",
} as const satisfies Record<EffectiveCliSandbox, string>;

export function getEffortLabel(effort: AgentReasoningEffort, t: Translate): string {
  return t(EFFORT_LABEL_KEYS[effort]);
}

export function normalizeEffectiveCliSandbox(
  raw: string | null | undefined,
  fallback: EffectiveCliSandbox = "workspace_write",
): EffectiveCliSandbox {
  if (!raw) return fallback;
  const val = raw.trim().toLowerCase();
  if (val === "plan_readonly" || val === "read_only" || val === "read-only") {
    return "plan_readonly";
  }
  if (val === "full_access" || val === "danger-full-access") {
    return "full_access";
  }
  if (val === "workspace_write" || val === "workspace-write") {
    return "workspace_write";
  }
  return fallback;
}

export function getSandboxLabel(sandbox: string | null | undefined, t: Translate): string {
  const normalized = normalizeEffectiveCliSandbox(sandbox);
  return t(SANDBOX_LABEL_KEYS[normalized]);
}

export interface ResolvedAgentRuntime {
  tool: AgentNativeTool;
  model: string | null;
  reasoningEffort: AgentReasoningEffort;
  fastMode: boolean;
  cliSandbox: EffectiveCliSandbox;
  rawCliSandbox: AgentCliSandboxMode;
  isUsingWorkspaceDefault: boolean;
  isInheritingSandbox: boolean;
}

export function buildDefaultWorkspaceConfig(
  defaultTool: AgentNativeTool,
  saved?: AgentWorkspaceDefaults | null,
): AgentWorkspaceDefaults {
  if (saved) {
    return {
      nativeTool: saved.nativeTool,
      model: saved.model ?? null,
      reasoningEffort: saved.reasoningEffort ?? "default",
      fastMode: Boolean(saved.fastMode),
      cliSandbox: saved.cliSandbox ?? "workspace_write",
      updatedAt: saved.updatedAt,
    };
  }
  return {
    nativeTool: defaultTool,
    model: null,
    reasoningEffort: "default",
    fastMode: false,
    cliSandbox: "workspace_write",
  };
}

export function resolveEffectiveAgentRuntime(
  role: Pick<AgentRoleRecord, "nativeTool" | "model" | "runtime">,
  workspaceDefaults: AgentWorkspaceDefaults,
  fallbackTool: AgentNativeTool,
): ResolvedAgentRuntime {
  const runtime: AgentRuntimeConfig = role.runtime ?? {};
  const isUsingWorkspaceDefault = runtime.useWorkspaceDefault === true;

  if (isUsingWorkspaceDefault) {
    const rawSandbox = runtime.cliSandbox ?? "inherit";
    const isInheritingSandbox = rawSandbox === "inherit";
    const resolvedDefaultSandbox = normalizeEffectiveCliSandbox(workspaceDefaults.cliSandbox);
    return {
      tool: workspaceDefaults.nativeTool ?? fallbackTool,
      model: workspaceDefaults.model ?? null,
      reasoningEffort: workspaceDefaults.reasoningEffort ?? "default",
      fastMode: Boolean(workspaceDefaults.fastMode),
      cliSandbox: isInheritingSandbox
        ? resolvedDefaultSandbox
        : normalizeEffectiveCliSandbox(rawSandbox, resolvedDefaultSandbox),
      rawCliSandbox: isInheritingSandbox ? "inherit" : normalizeEffectiveCliSandbox(rawSandbox, resolvedDefaultSandbox),
      isUsingWorkspaceDefault: true,
      isInheritingSandbox,
    };
  }

  const tool = role.nativeTool ?? workspaceDefaults.nativeTool ?? fallbackTool;
  const model = runtime.model !== undefined ? (runtime.model ?? null) : (role.model ?? null);
  const reasoningEffort = runtime.reasoningEffort ?? "default";
  const fastMode = Boolean(runtime.fastMode);
  const rawSandbox = runtime.cliSandbox ?? "inherit";
  const isInheritingSandbox = rawSandbox === "inherit";
  const resolvedDefaultSandbox = normalizeEffectiveCliSandbox(workspaceDefaults.cliSandbox);
  const cliSandbox: EffectiveCliSandbox = isInheritingSandbox
    ? resolvedDefaultSandbox
    : normalizeEffectiveCliSandbox(rawSandbox, resolvedDefaultSandbox);

  return {
    tool,
    model,
    reasoningEffort,
    fastMode,
    cliSandbox,
    rawCliSandbox: isInheritingSandbox ? "inherit" : cliSandbox,
    isUsingWorkspaceDefault: false,
    isInheritingSandbox,
  };
}

export function getCatalogForTool(
  catalogs: Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>,
  tool: AgentNativeTool,
): NativeAgentModelCatalog {
  return catalogs[tool] ?? fallbackModelCatalogForTool(tool);
}

export function findModelDescriptor(
  catalogs: Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>,
  tool: AgentNativeTool,
  modelId: string | null | undefined,
): NativeAgentModelDescriptor | null {
  const catalog = getCatalogForTool(catalogs, tool);
  if (!modelId) {
    return catalog.models[0] ?? null;
  }
  const normalized = modelId.trim().toLowerCase();
  return catalog.models.find((m) => m.id.toLowerCase() === normalized) ?? null;
}

export function getEffortStopsForSelection(
  catalogs: Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>,
  tool: AgentNativeTool,
  modelId: string | null | undefined,
): AgentReasoningEffort[] {
  const descriptor = findModelDescriptor(catalogs, tool, modelId);
  if (!descriptor || descriptor.effortLevels.length === 0) {
    return [];
  }
  return ["default", ...descriptor.effortLevels];
}

export function supportsFastForSelection(
  catalogs: Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>,
  tool: AgentNativeTool,
  modelId: string | null | undefined,
): boolean {
  const descriptor = findModelDescriptor(catalogs, tool, modelId);
  return Boolean(descriptor?.supportsFast);
}

export function clampEffortForSelection(
  effort: AgentReasoningEffort,
  stops: readonly AgentReasoningEffort[],
): AgentReasoningEffort {
  if (stops.length === 0) return "default";
  if (stops.includes(effort)) return effort;
  if (effort === "max" && stops.includes("xhigh")) return "xhigh";
  if (effort === "xhigh" && stops.includes("max")) return "max";
  if (effort === "xhigh" && stops.includes("high")) return "high";
  if (effort === "max" && stops.includes("high")) return "high";
  if (effort === "minimal" && stops.includes("low")) return "low";
  return "default";
}

export function formatModelDisplayName(
  catalogs: Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>,
  tool: AgentNativeTool,
  modelId: string | null | undefined,
): string | null {
  if (!modelId) return null;
  const descriptor = findModelDescriptor(catalogs, tool, modelId);
  return descriptor ? descriptor.displayName : modelId;
}

export interface CrossEngineModelMatch {
  tool: AgentNativeTool;
  toolLabel: string;
  model: NativeAgentModelDescriptor;
}

export function searchAllEnginesAndModels(
  query: string,
  catalogs: Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>,
  toolLabels: Record<AgentNativeTool, string>,
): CrossEngineModelMatch[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const results: CrossEngineModelMatch[] = [];
  for (const tool of AGENT_NATIVE_TOOLS) {
    const toolLabel = toolLabels[tool];
    const toolMatches = toolLabel.toLowerCase().includes(q) || tool.toLowerCase().includes(q);
    const catalog = getCatalogForTool(catalogs, tool);
    for (const model of catalog.models) {
      if (
        toolMatches
        || model.displayName.toLowerCase().includes(q)
        || model.id.toLowerCase().includes(q)
      ) {
        results.push({ tool, toolLabel, model });
      }
    }
  }
  return results;
}
