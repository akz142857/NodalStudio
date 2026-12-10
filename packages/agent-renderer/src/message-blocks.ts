export interface AgentToolActivity {
  id: string;
  label: string;
  category: string;
  phase: "running" | "completed" | "failed" | "unknown";
  detail?: string;
  detailTruncated?: boolean;
  exitCode?: number;
  output?: string;
  outputTruncated?: boolean;
}

/**
 * Unified Agent Message Block union aligned with Anthropic Content Blocks
 * & OpenAI Responses structured output items, rendered natively via an
 * Apple HIG flat editorial surface.
 */
export type AgentMessageBlock =
  | {
      type: "thinking";
      text: string;
      streaming: boolean;
      durationMs: number | null;
    }
  | {
      type: "tool_trace";
      tools: string[];
      activities?: readonly AgentToolActivity[];
      running: boolean;
    }
  | {
      type: "markdown";
      id?: string;
      text: string;
      streaming: boolean;
    }
  | {
      type: "error";
      message: string;
    };

export interface AgentTurnRunInput {
  responseText?: string | null;
  thinkingText?: string | null;
  toolsUsed?: readonly string[] | null;
  toolActivities?: readonly AgentToolActivity[] | null;
  durationMs?: number | null;
  errorMessage?: string | null;
  status?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface LiveTurnSnapshot {
  text: string;
  thinkingText: string;
  toolsUsed: readonly string[];
  toolActivities?: readonly AgentToolActivity[];
  startedAtMs: number;
}

export function formatTurnDuration(durationMs: number | null | undefined): string | null {
  if (!durationMs || durationMs < 200) return null;
  if (durationMs < 10_000) {
    return `${(durationMs / 1000).toFixed(1)}s`;
  }
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/**
 * Builds an ordered list of renderable blocks for either a live streaming turn
 * or a persisted historical turn.
 */
export function buildTurnMessageBlocks(
  run: AgentTurnRunInput,
  liveTurn: LiveTurnSnapshot | null,
): AgentMessageBlock[] {
  const blocks: AgentMessageBlock[] = [];
  const isStreaming = Boolean(liveTurn);

  const thinkingText = (liveTurn ? liveTurn.thinkingText : (run.thinkingText ?? "")).trim();
  const toolsUsed = liveTurn ? [...liveTurn.toolsUsed] : [...(run.toolsUsed ?? [])];
  const activities = (liveTurn ? liveTurn.toolActivities : run.toolActivities) ?? undefined;
  const replyText = liveTurn ? liveTurn.text : (run.responseText ?? "");

  let durationMs: number | null = run.durationMs ?? null;
  if (durationMs === null && !isStreaming && run.startedAt && run.completedAt) {
    const start = Date.parse(run.startedAt);
    const end = Date.parse(run.completedAt);
    if (!Number.isNaN(start) && !Number.isNaN(end) && end > start) {
      durationMs = end - start;
    }
  }

  if (thinkingText) {
    blocks.push({
      type: "thinking",
      text: thinkingText,
      streaming: isStreaming && !replyText.trim(),
      durationMs: isStreaming ? null : durationMs,
    });
  }

  if (toolsUsed.length > 0 || activities?.length) {
    blocks.push({
      type: "tool_trace",
      tools: toolsUsed,
      ...(activities?.length ? { activities } : {}),
      running: isStreaming,
    });
  }

  if (replyText.trim()) {
    blocks.push({
      type: "markdown",
      text: replyText,
      streaming: isStreaming,
    });
  }

  if (run.errorMessage) {
    blocks.push({
      type: "error",
      message: run.errorMessage,
    });
  }

  return blocks;
}
