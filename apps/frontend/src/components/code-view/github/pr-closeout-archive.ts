import { getAgentPipeline } from "../../../platform/agent-pipeline";
import type { CloseoutTarget } from "../../../platform/pr-closeout";
import { listWorkspaceRecords, upsertWorkspaceRecord } from "../../../platform/workspace-records";
import { archiveEntry } from "../../agents/pipeline-archive";
import { currentPipelineTasks } from "../../agents/pipeline-presence";
import { listAgentTasks } from "../agents/agent-storage";
import { taskRefKey } from "../code-parallel";

export async function archiveCandidate({ repoKey, item }: CloseoutTarget, root: string) {
  const tasks = await listAgentTasks(repoKey);
  const linked = tasks.filter(task => {
    const ref = task.externalRef;
    if (task.repoKey !== repoKey || !ref || task.isWorktreeSnapshot) return false;
    const number = ref.kind === "pr" ? ref.number : ref.linkedPrNumber;
    return number === item.number && taskRefKey({ ...ref, kind: "pr", number }) === taskRefKey(item);
  });
  if (linked.length !== 1) return;
  const [task] = linked;
  if (task.stage !== "done") return;
  const [pipeline, records] = await Promise.all([
    getAgentPipeline(root, repoKey, 0),
    listWorkspaceRecords("agent_task_archive", repoKey),
  ]);
  const execution = currentPipelineTasks(pipeline).get(task.id);
  if (execution && (execution.submission.taskRevision !== task.revision || execution.submission.taskCancelled)) return;
  const entry = archiveEntry(task, execution, undefined, false);
  if (!entry) return;
  const record = records.find(row => row.recordKey === task.id);
  const saved: unknown = record && JSON.parse(record.payloadJson);
  const archived = Boolean(saved && typeof saved === "object" && "token" in saved && saved.token === entry.token
    && "archived" in saved && saved.archived === true);
  return { id: task.id, title: task.title, token: entry.token, updatedAt: task.updatedAt, archived };
}

export type ArchiveCandidate = NonNullable<Awaited<ReturnType<typeof archiveCandidate>>>;

// Manual archive is a reversible preference scoped to the current task attempt.
// Keep the task, test records, handoff and review history intact.
export async function archiveMergedTask(target: CloseoutTarget, root: string, candidate: ArchiveCandidate,
  mergeSha: string, valid: () => boolean) {
  const current = await archiveCandidate(target, root);
  if (!current || current.id !== candidate.id || current.token !== candidate.token || current.archived
    || current.updatedAt !== candidate.updatedAt || !valid()) throw new Error("closeout_changed");
  const { host, owner, repo, number, headSha } = target.item;
  await upsertWorkspaceRecord({
    entityType: "agent_task_archive", scopeKey: target.repoKey, recordKey: candidate.id,
    payloadJson: JSON.stringify({
      token: candidate.token, archived: true, mergedPullRequest: { host, owner, repo, number, headSha, mergeSha },
    }),
  });
}
