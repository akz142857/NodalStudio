import { NATIVE_TOOL_LABELS, requiresReadOnlyHandoff, supportsPipeline, supportsPipelineLead, type PipelineEngine, type ReviewEngine } from "../../platform/agent-engine-registry";
import type { Translate } from "../../i18n/messages";
import { createSpecialistAgent } from "../code-view/agents/agent-storage";
import type { AgentRoleRecord, AgentWorkspaceDefaults, AgentTaskRecord, PipelineCollaboration } from "../code-view/agents/agent-types";
import { deriveRoleCapabilities } from "./agent-orchestration";
import { resolveEffectiveAgentRuntime, supportsEnforcedReadOnly } from "./model-picker/engine-capabilities";

export type LeadRole = "lead" | "proposal_reviewer" | "developer" | "code_reviewer";

export interface EngineRoleCapability {
  engine: PipelineEngine;
  lead: boolean;
  proposal_reviewer: boolean;
  developer: boolean;
  code_reviewer: boolean;
  readOnlyHandoffOnly: boolean;
}

export const ROLE_ENGINE_CAPABILITY_MATRIX: Record<PipelineEngine, EngineRoleCapability> = {
  codex: {
    engine: "codex",
    lead: supportsPipelineLead("codex"),
    proposal_reviewer: supportsEnforcedReadOnly("codex"),
    developer: supportsPipeline("codex"),
    code_reviewer: supportsEnforcedReadOnly("codex"),
    readOnlyHandoffOnly: requiresReadOnlyHandoff("codex"),
  },
  claude_code: {
    engine: "claude_code",
    lead: supportsPipelineLead("claude_code"),
    proposal_reviewer: supportsEnforcedReadOnly("claude_code"),
    developer: supportsPipeline("claude_code"),
    code_reviewer: supportsEnforcedReadOnly("claude_code"),
    readOnlyHandoffOnly: requiresReadOnlyHandoff("claude_code"),
  },
  antigravity: {
    engine: "antigravity",
    lead: false,
    proposal_reviewer: false,
    developer: supportsPipeline("antigravity"),
    code_reviewer: false,
    readOnlyHandoffOnly: requiresReadOnlyHandoff("antigravity"),
  },
};

export function canEngineServeRole(engine: PipelineEngine, role: LeadRole): boolean {
  return ROLE_ENGINE_CAPABILITY_MATRIX[engine]?.[role] === true;
}

export function eligibleEnginesForRole(role: LeadRole, availableEngines: readonly PipelineEngine[]): PipelineEngine[] {
  return availableEngines.filter(engine => canEngineServeRole(engine, role));
}

export type TeamValidationResult =
  | { ok: true }
  | {
    ok: false;
    reason: "reviewer_unsupported" | "developer_unsupported" | "engine_unavailable" | "same_engine_same_model";
    invalidEngine?: PipelineEngine;
    alternatives: PipelineCollaboration[];
  };

export function suggestedAlternatives(
  availableEngines: readonly PipelineEngine[],
  preferredDeveloper?: PipelineEngine,
): PipelineCollaboration[] {
  const developers = eligibleEnginesForRole("developer", availableEngines);
  const reviewers = eligibleEnginesForRole("code_reviewer", availableEngines);
  const out: PipelineCollaboration[] = [];
  const orderedDevs = preferredDeveloper && developers.includes(preferredDeveloper)
    ? [preferredDeveloper, ...developers.filter(e => e !== preferredDeveloper)]
    : developers;
  for (const dev of orderedDevs) {
    for (const rev of reviewers) {
      if (dev === rev) continue;
      out.push({ developer: { engine: dev, model: null }, reviewer: { engine: rev, model: null } });
    }
  }
  return out;
}

export function validateTeamAssignment(
  pair: PipelineCollaboration,
  engines: readonly PipelineEngine[],
): TeamValidationResult {
  const { developer, reviewer } = pair;
  if (!canEngineServeRole(developer.engine, "developer")) {
    return {
      ok: false,
      reason: "developer_unsupported",
      invalidEngine: developer.engine,
      alternatives: suggestedAlternatives(engines),
    };
  }
  if (!canEngineServeRole(reviewer.engine, "code_reviewer")) {
    return {
      ok: false,
      reason: "reviewer_unsupported",
      invalidEngine: reviewer.engine,
      alternatives: suggestedAlternatives(engines, developer.engine),
    };
  }
  if (!engines.includes(developer.engine)) {
    return {
      ok: false,
      reason: "engine_unavailable",
      invalidEngine: developer.engine,
      alternatives: suggestedAlternatives(engines),
    };
  }
  if (!engines.includes(reviewer.engine)) {
    return {
      ok: false,
      reason: "engine_unavailable",
      invalidEngine: reviewer.engine,
      alternatives: suggestedAlternatives(engines, developer.engine),
    };
  }
  if (
    developer.engine === reviewer.engine
    && (!developer.model || !reviewer.model || developer.model.toLowerCase() === reviewer.model.toLowerCase())
  ) {
    return {
      ok: false,
      reason: "same_engine_same_model",
      invalidEngine: reviewer.engine,
      alternatives: suggestedAlternatives(engines, developer.engine),
    };
  }
  return { ok: true };
}

function normalizeEngineToken(raw: string): PipelineEngine | undefined {
  const lower = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (lower === "codex") return "codex";
  if (lower === "claude" || lower === "claude_code") return "claude_code";
  if (lower === "antigravity" || lower === "agy") return "antigravity";
  return undefined;
}

export type TeamResolution =
  | { source: "explicit" | "default" | "auto"; pair: PipelineCollaboration }
  | { source: "ambiguous"; pair: PipelineCollaboration; reason: "conflicting_assignment" }
  | { source: "none" }
  | {
    source: "invalid";
    reason: "reviewer_unsupported" | "developer_unsupported" | "engine_unavailable" | "same_engine_same_model";
    invalidEngine?: PipelineEngine;
    alternatives: PipelineCollaboration[];
  };

const ENGINE_TOKEN = "(codex|claude(?:[\\s_-]?code)?|antigravity|agy)";
const OPTIONAL_MODEL_TOKEN = "(?:\\s*[(（/]\\s*([a-z0-9][a-z0-9._:-]{1,40})\\s*[)）]?)?";
const NEGATED_CLAUSE_RE = new RegExp(
  `(?:不用|不要用|别用|不再用|换掉|不要让|别让|不让|排除|exclude|not\\s+using|don['’]t\\s+use|do\\s+not\\s+use|instead\\s+of|rather\\s+than)\\s*${ENGINE_TOKEN}${OPTIONAL_MODEL_TOKEN}(?:\\s*(?:来?(?:开发|实现|负责开发|负责实现|编写|写代码|审查|评审|复核|review)|developer|reviewer))?`,
  "giu",
);
const REASSIGN_HINT_RE = /(?:改用|换成|改为|改由|切换(?:成|到|为)|switch\s+to|instead|rather\s+than)/iu;
const DEV_PREFIX_RE = new RegExp(`(?:改用|换成|改为|改由|由|让|用|使用|developer\\s*[:=]\\s*|dev\\s*[:=]\\s*)?${ENGINE_TOKEN}${OPTIONAL_MODEL_TOKEN}\\s*(?:来实现|来开发|实现|开发|负责开发|负责实现|编写|写代码|implement(?:s|ation)?|develop(?:s|ment)?|write)`, "giu");
const DEV_SUFFIX_RE = new RegExp(`(?:开发(?:者)?|实现(?:者)?|研发|developer|implement(?:ed)?\\s+(?:by|with))\\s*[:：=是为用]?\\s*${ENGINE_TOKEN}${OPTIONAL_MODEL_TOKEN}`, "giu");
const REV_PREFIX_RE = new RegExp(`(?:改用|换成|改为|改由|由|让|用|使用|reviewer\\s*[:=]\\s*)?${ENGINE_TOKEN}${OPTIONAL_MODEL_TOKEN}\\s*(?:来审查|来做?代码审查|来复核|来review|审查|评审|复核|review(?:s|er)?)`, "giu");
const REV_SUFFIX_RE = new RegExp(`(?:代码?审查(?:者)?|评审(?:者)?|复核(?:者)?|reviewer|review(?:ed)?\\s+(?:by|with))\\s*[:：=是为用]?\\s*${ENGINE_TOKEN}${OPTIONAL_MODEL_TOKEN}`, "giu");

interface RoleMention {
  engine: PipelineEngine;
  model: string | null;
  index: number;
}

function collectRoleMentions(cleaned: string, prefixRe: RegExp, suffixRe: RegExp): RoleMention[] {
  const mentions: RoleMention[] = [];
  for (const re of [prefixRe, suffixRe]) {
    for (const match of cleaned.matchAll(re)) {
      const engine = normalizeEngineToken(match[1] ?? "");
      if (!engine) continue;
      mentions.push({
        engine,
        model: match[2]?.trim() || null,
        index: match.index ?? 0,
      });
    }
  }
  mentions.sort((a, b) => a.index - b.index);
  return mentions;
}

function extractRoleSignals(instructionText: string) {
  const negatedEngines = new Set<PipelineEngine>();
  const cleaned = instructionText.replace(NEGATED_CLAUSE_RE, (full, rawEngine: string) => {
    const engine = normalizeEngineToken(rawEngine);
    if (engine) negatedEngines.add(engine);
    return " ".repeat(full.length);
  });
  const devMentions = collectRoleMentions(cleaned, DEV_PREFIX_RE, DEV_SUFFIX_RE);
  const revMentions = collectRoleMentions(cleaned, REV_PREFIX_RE, REV_SUFFIX_RE);
  const hasReassign = REASSIGN_HINT_RE.test(instructionText);
  const distinctDevs = new Set(devMentions.map(m => `${m.engine}:${m.model ?? ""}`));
  const distinctRevs = new Set(revMentions.map(m => `${m.engine}:${m.model ?? ""}`));
  const ambiguous = (!hasReassign && (distinctDevs.size > 1 || distinctRevs.size > 1));
  return {
    negatedEngines,
    developer: devMentions.at(-1),
    reviewer: revMentions.at(-1),
    ambiguous,
  };
}

export function parseTeamAssignmentFromInstruction(
  instructionText: string,
  availableEngines: readonly PipelineEngine[],
  defaultPair?: PipelineCollaboration | null,
): TeamResolution {
  const signals = extractRoleSignals(instructionText);
  const explicitDev = signals.developer;
  const explicitRev = signals.reviewer;
  const eligibleEngines = availableEngines.filter(engine => !signals.negatedEngines.has(engine));
  const fallbackPool = eligibleEngines.length > 0 ? eligibleEngines : availableEngines;

  if (explicitDev || explicitRev) {
    const devEngine = explicitDev?.engine
      ?? (defaultPair && !signals.negatedEngines.has(defaultPair.developer.engine) ? defaultPair.developer.engine : undefined)
      ?? fallbackPool[0];
    const revEngine = explicitRev?.engine
      ?? (defaultPair && defaultPair.reviewer.engine !== devEngine && !signals.negatedEngines.has(defaultPair.reviewer.engine)
        ? defaultPair.reviewer.engine : undefined)
      ?? eligibleEnginesForRole("code_reviewer", fallbackPool).find(engine => engine !== devEngine)
      ?? eligibleEnginesForRole("code_reviewer", availableEngines).find(engine => engine !== devEngine)
      ?? eligibleEnginesForRole("code_reviewer", availableEngines)[0];
    if (!devEngine || !revEngine) {
      return {
        source: "invalid",
        reason: "engine_unavailable",
        invalidEngine: explicitRev?.engine ?? explicitDev?.engine,
        alternatives: suggestedAlternatives(availableEngines, explicitDev?.engine),
      };
    }
    const pair: PipelineCollaboration = {
      developer: {
        engine: devEngine,
        model: explicitDev?.model ?? (defaultPair?.developer.engine === devEngine ? defaultPair.developer.model : null),
      },
      reviewer: {
        engine: revEngine,
        model: explicitRev?.model ?? (defaultPair?.reviewer.engine === revEngine ? defaultPair.reviewer.model : null),
      },
    };
    const check = validateTeamAssignment(pair, availableEngines);
    if (!check.ok) {
      return {
        source: "invalid",
        reason: check.reason,
        invalidEngine: check.invalidEngine,
        alternatives: check.alternatives,
      };
    }
    if (signals.ambiguous) {
      return { source: "ambiguous", pair, reason: "conflicting_assignment" };
    }
    return { source: "explicit", pair };
  }

  if (defaultPair && validateTeamAssignment(defaultPair, availableEngines).ok) {
    return { source: "default", pair: defaultPair };
  }

  const auto = suggestedAlternatives(fallbackPool)[0] ?? suggestedAlternatives(availableEngines)[0];
  if (auto) return { source: "auto", pair: auto };
  return { source: "none" };
}

export function resolveTeamAndBudgetFromHistory(
  instructionHistory: readonly string[],
  availableEngines: readonly PipelineEngine[],
  defaultPair?: PipelineCollaboration | null,
  priorApproved?: { collaboration?: PipelineCollaboration | null; budget?: number | null },
): {
  team: TeamResolution;
  budget: { specified: false } | { specified: true; valid: true; budget: number } | { specified: true; valid: false; raw: number };
} {
  let latestDev: RoleMention | undefined;
  let latestRev: RoleMention | undefined;
  let latestAmbiguous = false;
  const negatedEngines = new Set<PipelineEngine>();
  let budget: { specified: false } | { specified: true; valid: true; budget: number } | { specified: true; valid: false; raw: number } = { specified: false };

  // Walk newest -> oldest so the latest explicit assignment/reassignment wins while earlier turns carry forward.
  for (let i = instructionHistory.length - 1; i >= 0; i--) {
    const text = instructionHistory[i];
    const signals = extractRoleSignals(text);
    for (const neg of signals.negatedEngines) negatedEngines.add(neg);
    if (!latestDev && signals.developer) {
      latestDev = signals.developer;
      if (signals.ambiguous) latestAmbiguous = true;
    }
    if (!latestRev && signals.reviewer) {
      latestRev = signals.reviewer;
      if (signals.ambiguous) latestAmbiguous = true;
    }
    if (!budget.specified) {
      const parsed = parseBudgetFromInstruction(text);
      if (parsed.specified) budget = parsed;
    }
  }

  if (!budget.specified && priorApproved?.budget != null) {
    budget = { specified: true, valid: true, budget: priorApproved.budget };
  }

  const fallbackPair = priorApproved?.collaboration ?? defaultPair ?? null;
  if (latestDev || latestRev) {
    const eligibleEngines = availableEngines.filter(engine => !negatedEngines.has(engine));
    const fallbackPool = eligibleEngines.length > 0 ? eligibleEngines : availableEngines;
    const devEngine = latestDev?.engine
      ?? (fallbackPair && !negatedEngines.has(fallbackPair.developer.engine) ? fallbackPair.developer.engine : undefined)
      ?? fallbackPool[0];
    const revEngine = latestRev?.engine
      ?? (fallbackPair && fallbackPair.reviewer.engine !== devEngine && !negatedEngines.has(fallbackPair.reviewer.engine)
        ? fallbackPair.reviewer.engine : undefined)
      ?? eligibleEnginesForRole("code_reviewer", fallbackPool).find(engine => engine !== devEngine)
      ?? eligibleEnginesForRole("code_reviewer", availableEngines).find(engine => engine !== devEngine)
      ?? eligibleEnginesForRole("code_reviewer", availableEngines)[0];
    if (!devEngine || !revEngine) {
      return {
        team: {
          source: "invalid",
          reason: "engine_unavailable",
          invalidEngine: latestRev?.engine ?? latestDev?.engine,
          alternatives: suggestedAlternatives(availableEngines, latestDev?.engine),
        },
        budget,
      };
    }
    const pair: PipelineCollaboration = {
      developer: {
        engine: devEngine,
        model: latestDev?.model ?? (fallbackPair?.developer.engine === devEngine ? fallbackPair.developer.model : null),
      },
      reviewer: {
        engine: revEngine,
        model: latestRev?.model ?? (fallbackPair?.reviewer.engine === revEngine ? fallbackPair.reviewer.model : null),
      },
    };
    const check = validateTeamAssignment(pair, availableEngines);
    if (!check.ok) {
      return {
        team: {
          source: "invalid",
          reason: check.reason,
          invalidEngine: check.invalidEngine,
          alternatives: check.alternatives,
        },
        budget,
      };
    }
    return {
      team: latestAmbiguous ? { source: "ambiguous", pair, reason: "conflicting_assignment" } : { source: "explicit", pair },
      budget,
    };
  }

  if (fallbackPair && validateTeamAssignment(fallbackPair, availableEngines).ok) {
    return { team: { source: "default", pair: fallbackPair }, budget };
  }
  const auto = suggestedAlternatives(availableEngines)[0];
  return { team: auto ? { source: "auto", pair: auto } : { source: "none" }, budget };
}

export function formatCollaborationSummary(pair: PipelineCollaboration): string {
  const dev = [NATIVE_TOOL_LABELS[pair.developer.engine], pair.developer.model].filter(Boolean).join(" · ");
  const rev = [NATIVE_TOOL_LABELS[pair.reviewer.engine], pair.reviewer.model].filter(Boolean).join(" · ");
  return `${dev} -> ${rev}`;
}

const BUDGET_RE = /(?:(?:最多|上限|限制|预算|rework\s+budget|max(?:imum)?\s+reworks?|budget)\s*(?:返工|修复|重试)?\s*[:：=为]?\s*(-?\d+)\s*(?:次|轮)?|(?:返工|修复)(?:预算|上限|最多)\s*[:：=为]?\s*(-?\d+)\s*(?:次|轮)?)/iu;

export function parseBudgetFromInstruction(
  instructionText: string,
): { specified: false } | { specified: true; valid: true; budget: number } | { specified: true; valid: false; raw: number } {
  const match = BUDGET_RE.exec(instructionText);
  if (!match) return { specified: false };
  const raw = Number.parseInt(match[1] ?? match[2] ?? "", 10);
  if (!Number.isInteger(raw) || raw < 0 || raw > 4) {
    return { specified: true, valid: false, raw };
  }
  return { specified: true, valid: true, budget: raw };
}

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
  return validateTeamAssignment(pair, engines).ok;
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
