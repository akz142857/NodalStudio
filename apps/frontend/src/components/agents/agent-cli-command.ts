import type {
  AgentCliSandboxMode,
  AgentNativeTool,
  AgentReasoningEffort,
} from "../code-view/agents/agent-types";
import { supportsEnforcedReadOnly } from "./model-picker/engine-capabilities";

export const TOOL_CLI_COMMAND: Record<AgentNativeTool, string> = {
  codex: "codex",
  claude_code: "claude",
  antigravity: "agy",
  opencode: "opencode",
};

const SAFE_PROVIDER_SESSION_ID_RE = /^[A-Za-z0-9_.:-]+$/;
const SAFE_MODEL_ID_RE = /^[A-Za-z0-9_.:/@-]+$/;

function sanitizeProviderSessionId(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || trimmed.startsWith("-")) return null;
  return SAFE_PROVIDER_SESSION_ID_RE.test(trimmed) ? trimmed : null;
}

function sanitizeModelId(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || trimmed.startsWith("-")) return null;
  return SAFE_MODEL_ID_RE.test(trimmed) ? trimmed : null;
}

export interface InteractiveCliRuntimeOptions {
  model?: string | null;
  reasoningEffort?: AgentReasoningEffort | null;
  fastMode?: boolean;
  cliSandbox?: AgentCliSandboxMode | null;
}

export function buildInteractiveCliCommand(
  tool: AgentNativeTool,
  providerSessionId?: string | null,
  runtime?: InteractiveCliRuntimeOptions | null,
): string {
  const base = TOOL_CLI_COMMAND[tool];
  const sid = sanitizeProviderSessionId(providerSessionId);
  const model = sanitizeModelId(runtime?.model);
  const effort = runtime?.reasoningEffort && runtime.reasoningEffort !== "default"
    ? runtime.reasoningEffort
    : null;
  const fastMode = Boolean(runtime?.fastMode);
  const sandbox = runtime?.cliSandbox && runtime.cliSandbox !== "inherit"
    ? runtime.cliSandbox
    : null;
  if (sandbox === "plan_readonly" && !supportsEnforcedReadOnly(tool)) {
    throw new Error("unsupported_sandbox");
  }

  const parts: string[] = [base];
  switch (tool) {
    case "codex": {
      if (sid) parts.push("resume", sid);
      if (model) parts.push("-c", `model="${model}"`);
      if (effort) {
        const mapped = effort === "max" ? "xhigh" : effort;
        parts.push("-c", `model_reasoning_effort="${mapped}"`);
      }
      if (fastMode) parts.push("-c", 'service_tier="fast"');
      if (sandbox === "plan_readonly") parts.push("-c", 'sandbox_mode="read-only"');
      else if (sandbox === "workspace_write") parts.push("-c", 'sandbox_mode="workspace-write"');
      else if (sandbox === "full_access") parts.push("-c", 'sandbox_mode="danger-full-access"');
      return parts.join(" ");
    }
    case "claude_code": {
      if (model) parts.push("--model", model);
      if (effort) {
        const mapped = effort === "minimal" ? "low" : effort === "xhigh" ? "max" : effort;
        parts.push("--effort", mapped);
      }
      if (sandbox === "plan_readonly") parts.push("--permission-mode", "plan");
      else if (sandbox === "workspace_write") parts.push("--permission-mode", "acceptEdits");
      else if (sandbox === "full_access") parts.push("--permission-mode", "bypassPermissions");
      if (sid) parts.push("--resume", sid);
      return parts.join(" ");
    }
    case "opencode": {
      if (model) parts.push("-m", model);
      if (effort) parts.push("--variant", effort);
      if (sid) parts.push("--session", sid);
      return parts.join(" ");
    }
    case "antigravity": {
      if (model) parts.push("--model", model);
      if (sid) parts.push("--resume", sid);
      return parts.join(" ");
    }
  }
}
