import { memo } from "react";
import { useI18n } from "../../../i18n";
import type { AgentRoleRecord, AgentRunRecord } from "../../code-view/agents/agent-types";
import { deriveAgentRosterPreview } from "../agent-presets";
import { useLiveTurnForSession, type AgentTurnsStore } from "../state/agent-turns-store";

export interface AgentRosterRowSnippetProps {
  role: AgentRoleRecord;
  latestRun: AgentRunRecord | undefined;
  repoKey: string;
  turnsStore: AgentTurnsStore;
}

/**
 * Render-isolated roster snippet subscribing only to this session's live turn slice.
 */
export const AgentRosterRowSnippet = memo(function AgentRosterRowSnippet({
  role,
  latestRun,
  repoKey,
  turnsStore,
}: AgentRosterRowSnippetProps) {
  const { t } = useI18n();
  const liveTurn = useLiveTurnForSession(turnsStore, repoKey, role.id);
  const liveToolName = liveTurn
    ? liveTurn.toolsUsed[liveTurn.toolsUsed.length - 1] ?? null
    : null;
  const snippet = deriveAgentRosterPreview({
    role,
    latestRun,
    liveText: liveTurn ? liveTurn.text : null,
    liveToolName,
    isLiveRunning: liveTurn !== null,
    labels: {
      runningTool: (toolName) => t("agentsWorkspace.rosterRunningTool", { tool: toolName }),
      runningGeneric: t("agentsWorkspace.rosterRunning"),
      failedFallback: t("agentsWorkspace.rosterFailed"),
      cancelledFallback: t("agentsWorkspace.rosterCancelled"),
      emptyFallback: t("agentsWorkspace.rosterEmptySnippet"),
    },
  });

  return <span className="agents-workspace-roster-snippet">{snippet}</span>;
});
