import type { Translate } from "../../i18n/messages";
import { createSpecialistAgent } from "../code-view/agents/agent-storage";
import type { AgentNativeTool, AgentRoleRecord, AgentWorkspaceDefaults } from "../code-view/agents/agent-types";
import { deriveRoleCapabilities } from "./agent-orchestration";
import { resolveEffectiveAgentRuntime, supportsEnforcedReadOnly } from "./model-picker/engine-capabilities";

const supportedTools: readonly AgentNativeTool[] = ["codex", "claude_code", "antigravity"];

export function missingPipelineRoles(
  team: readonly AgentRoleRecord[],
  existingRoles: readonly AgentRoleRecord[],
  repoKey: string,
  leadTool: "codex" | "claude_code",
  defaults: AgentWorkspaceDefaults,
  t: Translate,
) {
  const specialists = team.filter(role => !role.isLead).map(role => ({
    role,
    runtime: resolveEffectiveAgentRuntime(role, defaults, leadTool),
    capabilities: deriveRoleCapabilities(role),
  })).filter(({ runtime }) => supportedTools.includes(runtime.tool));
  const writers = specialists.filter(({ runtime, capabilities }) =>
    capabilities.canEditWorkspace && runtime.cliSandbox !== "plan_readonly");
  const reviewers = specialists.filter(({ runtime }) => supportsEnforcedReadOnly(runtime.tool));
  const missing: ("developer" | "reviewer")[] = [];
  if (!writers.length && defaults.cliSandbox !== "plan_readonly") missing.push("developer");
  if (!reviewers.some(({ role: reviewer }) => !writers.length || writers.some(({ role: writer }) => writer.id !== reviewer.id))) {
    missing.push("reviewer");
  }
  const existingIds = new Set(existingRoles.map(role => role.id));
  return missing.map(presetKey => {
    const idBase = `nodal-pipeline-${presetKey}-${leadTool}`;
    let id = idBase;
    for (let suffix = 2; existingIds.has(id); suffix++) id = `${idBase}-${suffix}`;
    return createSpecialistAgent({
      id, repoKey, nativeTool: leadTool, presetKey, createdBy: "system",
      label: t(`agentPipeline.team.${presetKey}`),
      mandate: t(`agentsWorkspace.presetMandate.${presetKey}`),
      runtime: { useWorkspaceDefault: false, cliSandbox: presetKey === "reviewer" ? "plan_readonly" : "workspace_write" },
    });
  });
}
