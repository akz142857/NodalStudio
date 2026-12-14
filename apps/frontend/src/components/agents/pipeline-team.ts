import { supportsPipeline, type PipelineEngine, type ReviewEngine } from "../../platform/agent-engine-registry";
import type { Translate } from "../../i18n/messages";
import { createSpecialistAgent } from "../code-view/agents/agent-storage";
import type { AgentRoleRecord, AgentWorkspaceDefaults, AgentTaskRecord, PipelineCollaboration } from "../code-view/agents/agent-types";
import { deriveRoleCapabilities } from "./agent-orchestration";
import { resolveEffectiveAgentRuntime, supportsEnforcedReadOnly } from "./model-picker/engine-capabilities";

export function missingPipelineRoles(
  team: readonly AgentRoleRecord[],
  existingRoles: readonly AgentRoleRecord[],
  repoKey: string,
  leadTool: ReviewEngine,
  defaults: AgentWorkspaceDefaults,
  t: Translate,
) {
  const specialists = team.filter(role => !role.isLead).map(role => ({
    role,
    runtime: resolveEffectiveAgentRuntime(role, defaults, leadTool),
    capabilities: deriveRoleCapabilities(role),
  })).filter(({ runtime }) => supportsPipeline(runtime.tool));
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

export function validCollaboration(pair: PipelineCollaboration, engines: readonly PipelineEngine[]) {
  const { developer, reviewer } = pair;
  return engines.includes(developer.engine) && engines.includes(reviewer.engine)
    && supportsEnforcedReadOnly(reviewer.engine)
    && (developer.engine !== reviewer.engine || (!!developer.model && !!reviewer.model && developer.model.toLowerCase() !== reviewer.model.toLowerCase()));
}

const TASK_WORKER_PREFIX = "nodal-pair-";

export function isTaskWorker(roleId: string) {
  return roleId.startsWith(TASK_WORKER_PREFIX);
}

// Task-local workers never become default specialists for unrelated projects or turns.
export function assignedWorkers(task: AgentTaskRecord, t: Translate): AgentRoleRecord[] {
  const pair = task.options?.collaboration;
  if (!pair) return [];
  return (["developer", "reviewer"] as const).map(presetKey => {
    const { engine, model } = pair[presetKey];
    return createSpecialistAgent({
      id: `${TASK_WORKER_PREFIX}${task.id}-${presetKey}`, repoKey: task.repoKey, createdBy: "system",
      nativeTool: engine, presetKey, label: t(`agentPipeline.team.${presetKey}`),
      mandate: t(`agentsWorkspace.presetMandate.${presetKey}`),
      runtime: { useWorkspaceDefault: false, model, cliSandbox: presetKey === "reviewer" ? "plan_readonly" : "workspace_write" },
    });
  });
}
