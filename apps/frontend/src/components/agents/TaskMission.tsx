import { taskModelEvidence } from "../github/github-evidence";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { getPlatform, type DatabaseSnapshot, type SchemaChangeSet } from "../../platform";
import { computeWorkspaceDiffFingerprint } from "../../platform/agent-cli-driver";
import { listAgentRuns } from "../code-view/agents/agent-storage";
import type { AgentRunRecord, AgentTaskRecord, TaskSchemaComparison } from "../code-view/agents/agent-types";
import { TaskAcceptance } from "./TaskAcceptance";
import { worktreePathKey } from "./managed-worktree-items";
import { MissionPipeline, type MissionPipelineProps } from "./MissionPipeline";
import { verifiedMigration } from "../github/publication-evidence";
import { evidenceTaskSession, matchesSchemaEvidence } from "./task-evidence";

interface Props {
  task: AgentTaskRecord;
  repoKey: string;
  worktreeName?: string | null;
  runs: readonly AgentRunRecord[];
  onOpenCodeDiff?: (path: string, view: "local" | "branch") => void;
  onOpenModelComparison?: (after: DatabaseSnapshot, changes: SchemaChangeSet) => void;
  pipeline?: Omit<MissionPipelineProps, "repoKey" | "taskId">;
  fullPage?: boolean;
}

export function TaskMission({ task, repoKey, worktreeName, runs, pipeline, fullPage, onOpenCodeDiff, onOpenModelComparison }: Props) {
  const { t } = useI18n();
  const path = task.deviceWorktreePath;
  const comparison = task.attachedEvidence?.schemaComparison;
  const migration = taskModelEvidence(task.attachedEvidence);
  const [verificationOpen, setVerificationOpen] = useState(false);
  const runtime = useQuery({
    queryKey: ["agent-pipeline-runtime"],
    queryFn: () => getPlatform().getRuntimeInfo?.() ?? null,
    enabled: Boolean(pipeline), networkMode: "always", staleTime: Infinity, retry: false,
  });
  const sourceRuns = useQuery({
    queryKey: ["task-runs-original-scope", task.repoKey, task.id, task.updatedAt],
    queryFn: () => listAgentRuns(task.repoKey),
    enabled: task.repoKey !== repoKey, networkMode: "always", retry: false,
  });
  const taskRuns = [...new Map([...(sourceRuns.data ?? []), ...runs].map(run => [run.id, run])).values()]
    .filter(run => run.repoKey === task.repoKey && run.taskId === task.id).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const testRun = taskRuns.find(run => run.testEvidence);
  const test = testRun?.testEvidence;
  const checkout = useQuery({
    queryKey: ["task-evidence-checkout", repoKey, path, taskRuns[0]?.completedAt ?? null],
    queryFn: () => computeWorkspaceDiffFingerprint(path!),
    enabled: Boolean(path && (comparison || test)), networkMode: "always", staleTime: 15_000, retry: false,
    refetchInterval: verificationOpen ? 5_000 : false,
  });
  const snapshots = useQuery({
    queryKey: ["task-evidence-snapshots", evidenceTaskSession(task), task.updatedAt, comparison, checkout.data?.headCommit, checkout.data?.fingerprint],
    queryFn: async () => {
      const platform = getPlatform();
      const [before, after] = await Promise.all([platform.getSnapshot(comparison!.beforeId), platform.getSnapshot(comparison!.afterId)]);
      return verifiedMigration(platform, task, checkout.data, before, after);
    },
    enabled: Boolean(comparison && checkout.data), networkMode: "always", retry: false,
  });
  const openComparison = useMutation({
    networkMode: "always",
    mutationFn: async (evidence: TaskSchemaComparison) => {
      const platform = getPlatform();
      const [before, after] = await Promise.all([
        platform.getSnapshot(evidence.beforeId), platform.getSnapshot(evidence.afterId),
      ]);
      if (!matchesSchemaEvidence(evidence, before, after)) throw new Error(t("taskEvidence.modelComparisonUnavailable"));
      const changes = await platform.compareSnapshots(before.id, after.id);
      if (changes.beforeSnapshotId !== before.id || changes.afterSnapshotId !== after.id) {
        throw new Error(t("taskEvidence.modelComparisonUnavailable"));
      }
      return { after, changes };
    },
  });
  const verifying = Boolean(path && (comparison || test) && checkout.isPending) || Boolean(comparison && checkout.data && snapshots.isPending);
  const status = snapshots.data && !snapshots.isError && !checkout.isError ? "attached" : "review";
  const testStale = Boolean(testRun && (verifying || !checkout.data || checkout.isError || testRun.taskRevision !== task.revision
    || !path || !testRun.worktreePath || worktreePathKey(testRun.worktreePath) !== worktreePathKey(path)
    || !testRun.diffFingerprint || testRun.diffFingerprint !== checkout.data.fingerprint
    || testRun.targetCommit !== checkout.data.headCommit));
  const summaryTag = test
    ? `${t(test.passed ? "taskEvidence.pass" : "taskEvidence.fail")}${testStale ? ` · ${t("taskEvidence.stale")}` : ""}`
    : comparison && !verifying ? t(`taskEvidence.${status}`) : undefined;

  const verification = (comparison || migration || test) && <details className="agents-task-disclosure"
        onToggle={event => setVerificationOpen(event.currentTarget.open)}>
        <summary>{summaryTag ? `${t("taskEvidence.verification")} · ${summaryTag}` : t("taskEvidence.verification")}</summary>
        {verifying && <p className="agents-task-meta" role="status">{t("agentsWorkspace.contextReadingChanges")}</p>}
        {comparison && !verifying && <p>{t(`taskEvidence.${status}`)} · {comparison.beforeFingerprint.slice(0, 8)} → {comparison.afterFingerprint.slice(0, 8)}</p>}
        {comparison && onOpenModelComparison && <Button size="small" variant="ghost" disabled={openComparison.isPending}
          onClick={() => openComparison.mutate(comparison, { onSuccess: ({ after, changes }) => onOpenModelComparison(after, changes) })}>
          {t("taskEvidence.openModelComparison")}
        </Button>}
        {openComparison.isError && <p role="alert">{t("taskEvidence.modelComparisonUnavailable")}</p>}
        {migration && <details><summary>{t("activeTask.modelEvidenceAttached")}</summary><pre>{migration}</pre></details>}
        {test && <details><summary>{t("taskEvidence.tests")} · {t(test.passed ? "taskEvidence.pass" : "taskEvidence.fail")}{testStale && ` · ${t("taskEvidence.stale")}`}</summary><pre>{test.summary}</pre></details>}
        {checkout.data && <code>{checkout.data.headCommit?.slice(0, 10)} · {checkout.data.fingerprint}</code>}
        {path && (comparison || test) && <Button size="small" variant="ghost" disabled={checkout.isFetching || snapshots.isFetching} onClick={() => {
          void checkout.refetch();
          if (comparison) void snapshots.refetch();
        }}>{t("taskEvidence.refreshEvidence")}</Button>}
      </details>;

  const pipelineEnabled = pipeline && runtime.data?.distribution === "community";
  const brief = <section className="agents-mission-group">
    <h3 className="agents-mission-group-title">{t("taskEvidence.title")}</h3>
    <div className="agents-mission-group-card task-mission-evidence">
      <strong>{task.title}</strong>
      <small className="agents-task-worktree" title={path ?? undefined}>
        {t("taskEvidence.worktree")} · {path ? worktreeName || worktreePathKey(path).split("/").at(-1)
          : t(fullPage && task.stage === "plan" ? "agentPipeline.board.worktreePending" : "taskEvidence.missingTree")}
      </small>
      {task.goal.trim() !== task.title.trim() && <div className="agents-task-field">
        <strong>{t("taskEvidence.goal")}</strong><p>{task.goal}</p>
      </div>}
      {!pipelineEnabled && <TaskAcceptance task={task} showGoal={false} />}
      {path && onOpenCodeDiff && <div className="agents-task-actions">
        <Button size="small" variant="ghost" onClick={() => onOpenCodeDiff(path, "local")}>{t("codeReview.worktrees.local")}</Button>
        <Button size="small" variant="ghost" onClick={() => onOpenCodeDiff(path, "branch")}>{t("codeReview.worktrees.committed")}</Button>
      </div>}
      {verification}
    </div>
  </section>;
  if (fullPage && pipelineEnabled) {
    return <MissionPipeline {...pipeline} repoKey={task.repoKey} taskId={task.id} verification={verification} onOpenCodeDiff={onOpenCodeDiff} />;
  }
  return <div className="agents-mission-stack">
    {brief}
    {pipelineEnabled && <MissionPipeline {...pipeline} repoKey={task.repoKey} taskId={task.id} />}
  </div>;
}
