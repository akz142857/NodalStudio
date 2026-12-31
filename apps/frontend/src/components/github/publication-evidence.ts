import { getPlatform, type DatabaseSnapshot, type NodalStudioPlatform } from "../../platform";
import { computeWorkspaceDiffFingerprint, type WorkspaceFingerprint } from "../../platform/agent-cli-driver";
import { checkoutStamp, evidenceTaskBinding, evidenceTaskSession, schemaEvidenceStatus } from "../agents/task-evidence";
import { listAgentTasks } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord, TaskSchemaComparison } from "../code-view/agents/agent-types";
import { taskModelEvidence } from "./github-evidence";
import { confirmRecordedComparison } from "./migration-evidence";

/** The display copy of a task may outlive the original review, checkout or PR.
 * A matching pair alone says nothing about a later capture failure. */
export async function verifiedMigration(
  platform: NodalStudioPlatform, task: AgentTaskRecord, checkout: WorkspaceFingerprint | undefined,
  before: DatabaseSnapshot | undefined, after: DatabaseSnapshot | undefined,
): Promise<boolean> {
  const pair = task.attachedEvidence?.schemaComparison;
  if (!before || !after || !pair || !task.attachedEvidence?.modelMigrationMarkdown
    || pair.taskBinding !== evidenceTaskBinding(task)
    || schemaEvidenceStatus(pair, checkout, before, after) !== "attached") return false;
  try {
    if (!pair.checkoutStamp || pair.checkoutStamp !== await checkoutStamp(task)) return false;
    return await confirmRecordedComparison(platform, pair, before, after, task.attachedEvidence.modelMigrationMarkdown);
  } catch {
    return false;
  }
}

export function shareableModel(task: AgentTaskRecord, verified: boolean) {
  const evidence = task.attachedEvidence;
  if (!evidence) return null;
  const key = evidenceTaskBinding(task);
  const include = verified && evidence.schemaComparison?.taskBinding === key;
  const markdown = taskModelEvidence({
    ...evidence,
    modelPreflightMarkdown: evidence.modelPreflightBinding === key ? evidence.modelPreflightMarkdown : null,
  }, include ? "verified" : "unverified");
  if (!markdown) return null;
  return {
    markdown,
    migration: include && !!taskModelEvidence({ ...evidence, modelPreflightMarkdown: null }, "verified"),
    preflight: !!evidence.modelPreflightMarkdown && evidence.modelPreflightBinding === key,
  };
}

function comparisonKey(pair?: TaskSchemaComparison | null) {
  if (!pair) return "";
  const review = pair.origin?.kind === "review" ? pair.origin : null;
  return JSON.stringify([
    pair.taskBinding, pair.checkoutStamp, pair.sourceId, pair.beforeId, pair.afterId, pair.beforeFingerprint, pair.afterFingerprint,
    pair.headCommit, pair.diffFingerprint, !!pair.selectionChanged, pair.origin?.kind,
    review?.roundId, review?.revision, review?.completed,
  ]);
}

/** Do not use the editable Markdown as the authority for the selected task.
 * Re-read it after the comparison, before sending the previously previewed text.
 * This is a client-side freshness check, not a transaction with the remote PR. */
export async function currentPublicationEvidence(
  task: AgentTaskRecord, selected: NonNullable<ReturnType<typeof shareableModel>>,
) {
  const { migration, preflight } = selected;
  if (shareableModel(task, migration)?.markdown !== selected.markdown) return false;
  const evidence = task.attachedEvidence;
  const pair = evidence?.schemaComparison;
  if (!evidence || (!migration && !preflight)) return false;
  try {
    if (migration) {
      if (!task.deviceWorktreePath || !pair) return false;
      const platform = getPlatform();
      const [checkout, before, after] = await Promise.all([
        computeWorkspaceDiffFingerprint(task.deviceWorktreePath),
        platform.getSnapshot(pair.beforeId), platform.getSnapshot(pair.afterId),
      ]);
      if (!await verifiedMigration(platform, task, checkout, before, after)) return false;
    }
    const binding = evidenceTaskBinding(task);
    const records = (await listAgentTasks(task.repoKey)).filter(item => item.id === task.id && item.repoKey === task.repoKey);
    const [saved] = records;
    if (records.length !== 1 || !saved || evidenceTaskSession(saved) !== evidenceTaskSession(task)) return false;
    const live = saved.attachedEvidence;
    if (preflight && (!evidence.modelPreflightMarkdown || evidence.modelPreflightBinding !== binding
      || live?.modelPreflightBinding !== binding || live.modelPreflightMarkdown !== evidence.modelPreflightMarkdown)) return false;
    if (migration && (live?.modelMigrationMarkdown !== evidence.modelMigrationMarkdown
      || comparisonKey(live?.schemaComparison) !== comparisonKey(pair))) return false;
    return true;
  } catch {
    return false;
  }
}
