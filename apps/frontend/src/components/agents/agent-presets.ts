import type {
  AgentNativeTool,
  AgentPresetKey,
  AgentRoleRecord,
  AgentRunRecord,
} from "../code-view/agents/agent-types";
import {
  PRESET_AVATAR_IDENTITIES,
  type AgentAvatarIdentity,
} from "./avatar";

export interface AgentRolePreset {
  key: Exclude<AgentPresetKey, "lead" | "custom">;
  labelKey:
    | "agentsWorkspace.preset.architect"
    | "agentsWorkspace.preset.coder"
    | "agentsWorkspace.preset.reviewer"
    | "agentsWorkspace.preset.tester"
    | "agentsWorkspace.preset.database";
  mandateKey:
    | "agentsWorkspace.presetMandate.architect"
    | "agentsWorkspace.presetMandate.developer"
    | "agentsWorkspace.presetMandate.reviewer"
    | "agentsWorkspace.presetMandate.tester"
    | "agentsWorkspace.presetMandate.database";
  identity: AgentAvatarIdentity;
}

export const AGENT_ROLE_PRESETS: readonly AgentRolePreset[] = [
  {
    key: "architect",
    labelKey: "agentsWorkspace.preset.architect",
    mandateKey: "agentsWorkspace.presetMandate.architect",
    identity: PRESET_AVATAR_IDENTITIES.architect,
  },
  {
    key: "developer",
    labelKey: "agentsWorkspace.preset.coder",
    mandateKey: "agentsWorkspace.presetMandate.developer",
    identity: PRESET_AVATAR_IDENTITIES.developer,
  },
  {
    key: "reviewer",
    labelKey: "agentsWorkspace.preset.reviewer",
    mandateKey: "agentsWorkspace.presetMandate.reviewer",
    identity: PRESET_AVATAR_IDENTITIES.reviewer,
  },
  {
    key: "tester",
    labelKey: "agentsWorkspace.preset.tester",
    mandateKey: "agentsWorkspace.presetMandate.tester",
    identity: PRESET_AVATAR_IDENTITIES.tester,
  },
  {
    key: "database",
    labelKey: "agentsWorkspace.preset.database",
    mandateKey: "agentsWorkspace.presetMandate.database",
    identity: PRESET_AVATAR_IDENTITIES.database,
  },
];

export const NATIVE_TOOL_SHORT_LABELS: Record<AgentNativeTool, string> = {
  codex: "Codex",
  claude_code: "Claude",
  antigravity: "AGY",
  opencode: "OC",
};

export function resolveHandoffIdentity(intent: "review_fix" | "review_spec" | "develop"): {
  presetKey: Exclude<AgentPresetKey, "lead" | "custom">;
  identity: AgentAvatarIdentity;
} {
  if (intent === "review_fix") {
    return { presetKey: "reviewer", identity: PRESET_AVATAR_IDENTITIES.reviewer };
  }
  if (intent === "review_spec") {
    return { presetKey: "architect", identity: PRESET_AVATAR_IDENTITIES.architect };
  }
  return { presetKey: "developer", identity: PRESET_AVATAR_IDENTITIES.developer };
}

/**
 * Extracts a clean, single-line plain-text snippet from Markdown or raw text
 * for the roster card's second line.
 */
export function extractRosterSnippet(raw: string | null | undefined, maxLength = 72): string {
  if (!raw) return "";
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+>]\s+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1).trimEnd()}…` : cleaned;
}

export function deriveAgentRosterPreview(params: {
  role: AgentRoleRecord;
  latestRun: AgentRunRecord | undefined;
  liveText?: string | null;
  liveToolName?: string | null;
  isLiveRunning?: boolean;
  labels: {
    runningTool: (toolName: string) => string;
    runningGeneric: string;
    failedFallback: string;
    cancelledFallback: string;
    emptyFallback: string;
  };
}): string {
  const { role, latestRun, liveText, liveToolName, isLiveRunning, labels } = params;

  if (isLiveRunning) {
    const liveSnippet = extractRosterSnippet(liveText);
    if (liveSnippet) return liveSnippet;
    if (liveToolName) return labels.runningTool(liveToolName);
    return labels.runningGeneric;
  }

  if (latestRun) {
    const responseSnippet = extractRosterSnippet(latestRun.responseText);
    if (responseSnippet) return responseSnippet;
    if (latestRun.status === "failed") {
      return extractRosterSnippet(latestRun.errorMessage) || labels.failedFallback;
    }
    if (latestRun.status === "cancelled") {
      return labels.cancelledFallback;
    }
    const promptSnippet = extractRosterSnippet(latestRun.prompt);
    if (promptSnippet) return promptSnippet;
  }

  const mandateSnippet = extractRosterSnippet(role.mandate);
  if (mandateSnippet) return mandateSnippet;

  return labels.emptyFallback;
}
