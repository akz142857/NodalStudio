import { listLocalSessionRuns } from "../../platform/local-agent-sessions";
import { listAgentTasks } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";

export async function findSessionTask(projectRoot: string, repoKey: string, taskId: string, sessionId?: string): Promise<AgentTaskRecord | null> {
  const tried = new Set<string>();
  async function findInScope(scope: string) {
    if (tried.has(scope)) return null;
    tried.add(scope);
    return (await listAgentTasks(scope)).find(task => task.repoKey === scope && task.id === taskId) ?? null;
  }

  const local = await findInScope(repoKey);
  if (local || !sessionId) return local;
  // A separately opened linked checkout has a new Code project key. Only follow
  // run-to-chat links from this stable repository, and only runs of this task.
  for (let offset = 0; ; offset += 50) {
    const runs = await listLocalSessionRuns(projectRoot, sessionId, offset);
    for (const run of runs) {
      if (run.taskId !== taskId || !run.repoKey) continue;
      const task = await findInScope(run.repoKey);
      if (task) return task;
    }
    if (runs.length < 50) return null;
  }
}
