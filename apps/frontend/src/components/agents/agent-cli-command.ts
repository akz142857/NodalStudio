import type { AgentNativeTool } from "../code-view/agents/agent-types";

export const TOOL_CLI_COMMAND: Record<AgentNativeTool, string> = {
  codex: "codex",
  claude_code: "claude",
  antigravity: "agy",
  opencode: "opencode",
};

const SAFE_PROVIDER_SESSION_ID_RE = /^[A-Za-z0-9_.:-]+$/;

function sanitizeProviderSessionId(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || trimmed.startsWith("-")) return null;
  return SAFE_PROVIDER_SESSION_ID_RE.test(trimmed) ? trimmed : null;
}

export function buildInteractiveCliCommand(
  tool: AgentNativeTool,
  providerSessionId?: string | null,
): string {
  const base = TOOL_CLI_COMMAND[tool];
  const sid = sanitizeProviderSessionId(providerSessionId);
  if (!sid) return base;
  switch (tool) {
    case "codex":
      return `${base} resume ${sid}`;
    case "claude_code":
      return `${base} --resume ${sid}`;
    case "opencode":
      return `${base} --session ${sid}`;
    case "antigravity":
      return `${base} --resume ${sid}`;
  }
}
