import type { AutonomyLevel } from "../../platform/agent-cli-driver";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";

export const AUTONOMY_LEVELS = ["L1", "L2", "L3", "L4"] as const;
export const DEFAULT_AUTONOMY: AutonomyLevel = "L3";

export function limitAutonomy(level: AutonomyLevel, ceiling?: AutonomyLevel | null): AutonomyLevel {
  return ceiling && AUTONOMY_LEVELS.indexOf(level) > AUTONOMY_LEVELS.indexOf(ceiling) ? ceiling : level;
}

// Older tasks followed the project setting unless they requested confirmation at every step.
export function taskAutonomy(options: AgentTaskRecord["options"], ceiling?: AutonomyLevel | null) {
  if (options?.confirmEach) return "L1";
  return options?.autonomy ? limitAutonomy(options.autonomy, ceiling) : ceiling;
}
