import {
  AGENT_NATIVE_TOOLS,
  type AgentNativeTool,
  type AgentRoleRecord,
  type AgentRunMode,
  type AgentSpawnProposal,
} from "./agent-types";

const MAX_PROPOSALS = 6;
const MAX_LABEL_LEN = 48;
const MAX_MANDATE_LEN = 600;
const MAX_REASON_LEN = 240;
const MAX_MODEL_LEN = 80;
export const MAX_SYSTEM_MANDATE_CHARS = 1_200;

const VALID_MODES = new Set<AgentRunMode>(["model_api", "native_agent"]);
const VALID_TOOLS = new Set<AgentNativeTool>(AGENT_NATIVE_TOOLS);

function clampText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

/**
 * Safely parse optional specialist-agent spawn proposals from a Lead Agent response.
 * Strictly validates mode/tool whitelists, caps counts and lengths, and degrades to [] on malformed JSON.
 */
export function parseAgentSpawnProposals(responseText: string | null | undefined): AgentSpawnProposal[] {
  if (!responseText) return [];
  const blockPattern = /```nodal-agents\s*([\s\S]*?)```/gi;
  const proposals: AgentSpawnProposal[] = [];
  const seenLabels = new Set<string>();

  let match: RegExpExecArray | null = blockPattern.exec(responseText);
  while (match !== null && proposals.length < MAX_PROPOSALS) {
    const rawJson = match[1]?.trim();
    if (rawJson) {
      try {
        const parsed: unknown = JSON.parse(rawJson);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of list) {
          if (proposals.length >= MAX_PROPOSALS) break;
          if (!item || typeof item !== "object") continue;
          const record = item as Record<string, unknown>;
          const label = clampText(record.label, MAX_LABEL_LEN);
          const mandate = clampText(record.mandate, MAX_MANDATE_LEN);
          if (!label || !mandate) continue;

          const dedupeKey = label.toLowerCase();
          if (seenLabels.has(dedupeKey)) continue;
          seenLabels.add(dedupeKey);

          const rawMode = typeof record.mode === "string" ? record.mode.trim() : "model_api";
          const mode: AgentRunMode = VALID_MODES.has(rawMode as AgentRunMode)
            ? (rawMode as AgentRunMode)
            : "model_api";

          const rawTool = typeof record.nativeTool === "string" ? record.nativeTool.trim() : "";
          const nativeTool: AgentNativeTool | null = VALID_TOOLS.has(rawTool as AgentNativeTool)
            ? (rawTool as AgentNativeTool)
            : null;

          const suggestedModel = clampText(record.suggestedModel, MAX_MODEL_LEN) || null;
          const reason = clampText(record.reason, MAX_REASON_LEN) || undefined;

          proposals.push({
            label,
            mandate,
            mode: mode === "native_agent" && !nativeTool ? "model_api" : mode,
            nativeTool: mode === "native_agent" ? nativeTool : null,
            suggestedModel,
            reason,
          });
        }
      } catch {
        // Ignore malformed JSON blocks gracefully.
      }
    }
    match = blockPattern.exec(responseText);
  }

  return proposals;
}

export function buildAgentSystemPrompt(role: AgentRoleRecord): string {
  const parts: string[] = [
    `You are "${role.label}", a project engineering agent inside Nodal Studio. Be concise, accurate, and grounded in the provided code and database schema context.`,
  ];
  const mandate = (role.mandate ?? "").trim();
  if (mandate) {
    const clamped = mandate.length > MAX_SYSTEM_MANDATE_CHARS
      ? mandate.slice(0, MAX_SYSTEM_MANDATE_CHARS)
      : mandate;
    parts.push(`Role mandate: ${clamped}`);
  }
  if (role.isLead) {
    parts.push(
      [
        "As the project Lead Agent, if the user's request genuinely benefits from specialized agents (such as a Database/Schema Reviewer, a Claude Code/Codex implementer, or an Antigravity tester), you may append a fenced ```nodal-agents JSON array block proposing them:",
        '```nodal-agents\n[{"label":"Database Reviewer","mandate":"Review schema migrations and virtual FKs","mode":"model_api","reason":"Schema changes affect payments"}]\n```',
        'Valid modes: "model_api" or "native_agent". Valid nativeTool values: ' + AGENT_NATIVE_TOOLS.map(tool => JSON.stringify(tool)).join(", ") + '. Only propose specialists when truly helpful; the user will review and confirm before any agent is created.',
      ].join("\n"),
    );
  }
  return parts.join("\n\n");
}
