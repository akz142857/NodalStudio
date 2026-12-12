import engines from "../../../../config/agent-engines.json";

export type AgentNativeTool = keyof typeof engines;
export const AGENT_NATIVE_TOOLS: readonly AgentNativeTool[] =
  (Object.keys(engines) as AgentNativeTool[]).sort((a, b) => engines[a].order - engines[b].order);

const defaultOrder = [...AGENT_NATIVE_TOOLS].sort(
  (a, b) => engines[a].defaultPriority - engines[b].defaultPriority,
);

export function defaultAgentTool(installed: readonly AgentNativeTool[]): AgentNativeTool {
  return defaultOrder.find(tool => installed.includes(tool)) ?? defaultOrder[0];
}

export function isNativeTool(value: unknown): value is AgentNativeTool {
  return typeof value === "string" && Object.hasOwn(engines, value);
}

export function engineDefinition(tool: AgentNativeTool) {
  return engines[tool];
}

export const NATIVE_TOOL_LABELS = Object.fromEntries(
  AGENT_NATIVE_TOOLS.map(tool => [tool, engines[tool].displayName]),
) as Record<AgentNativeTool, string>;

// Features are opt-in. Omit unsupported keys so the inferred unions stay narrow.
type EngineWith<Feature extends string> = {
  [Tool in AgentNativeTool]: Feature extends keyof (typeof engines)[Tool]["features"] ? Tool : never
}[AgentNativeTool];

function supporting<Feature extends string>(feature: Feature): readonly EngineWith<Feature>[] {
  return AGENT_NATIVE_TOOLS.filter((tool): tool is EngineWith<Feature> => {
    const flags: Record<string, boolean> = engines[tool].features;
    return flags[feature] === true;
  });
}

export const PIPELINE_ENGINES = supporting("pipeline");
export const HANDOFF_ENGINES = supporting("handoff");
export const NATIVE_HISTORY_ENGINES = supporting("history");
export const DIRECT_SUBMIT_ENGINES = supporting("directSubmit");
export const READ_ONLY_HANDOFF_ENGINES = supporting("readOnlyHandoff");
export const READ_ONLY_ENGINES = supporting("readOnly");
export type PipelineEngine = typeof PIPELINE_ENGINES[number];
export type ReviewEngine = typeof READ_ONLY_ENGINES[number];

export function supportsEnforcedReadOnly(tool: AgentNativeTool): tool is ReviewEngine {
  return READ_ONLY_ENGINES.some(engine => engine === tool);
}

export function supportsPipeline(tool: AgentNativeTool): tool is PipelineEngine {
  return PIPELINE_ENGINES.some(engine => engine === tool);
}

export function supportsPipelineLead(tool: AgentNativeTool): tool is PipelineEngine & ReviewEngine {
  return supportsPipeline(tool) && supportsEnforcedReadOnly(tool);
}

export function requiresReadOnlyHandoff(tool: AgentNativeTool): boolean {
  return READ_ONLY_HANDOFF_ENGINES.some(engine => engine === tool);
}
