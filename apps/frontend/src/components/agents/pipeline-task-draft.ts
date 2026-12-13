import { generateAgentRecordId } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";

export function pipelineTaskDraft(
  fields: Pick<AgentTaskRecord, "repoKey" | "title" | "goal" | "acceptanceCriteria" | "options" | "relatedFailure">,
  id = generateAgentRecordId("task"),
): AgentTaskRecord {
  const timestamp = new Date().toISOString();
  return {
    ...fields, id,
    stage: "plan", revision: 1, deviceWorktreePath: null, baseCommit: null, targetCommit: null,
    isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [],
    createdAt: timestamp, updatedAt: timestamp,
  };
}
