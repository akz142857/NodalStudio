import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { getPlatform } from "../../platform";
import { computeWorkspaceDiffFingerprint } from "../../platform/agent-cli-driver";
import type { CodeReviewWorktree } from "../../platform/code-review";
import { listTaskLocalSessions, type LocalAgentSession } from "../../platform/local-agent-sessions";
import { sessionListKey } from "./use-project-conversations";
import { codeReviewCreateManagedWorktree } from "../../platform/github";
import { generateAgentRecordId, listAgentRuns, saveAgentTask } from "../code-view/agents/agent-storage";
import type { AgentRunRecord, AgentTaskRecord } from "../code-view/agents/agent-types";
import { useActiveTask } from "../github/ActiveTaskContext";
import { schemaEvidenceStatus } from "./task-evidence";

interface Props {
  repoKey: string;
  projectId: string;
  projectRoot: string;
  worktrees: readonly CodeReviewWorktree[];
  runs: readonly AgentRunRecord[];
  sessionTaskId?: string | null;
  onStart: (task: AgentTaskRecord) => Promise<void>;
  onOpenSession: (session: LocalAgentSession) => void;
  onOpenChanges?: (path: string, view: "local") => void;
}

export function TaskMission({ repoKey, projectId, projectRoot, worktrees, runs, sessionTaskId, onStart, onOpenSession, onOpenChanges }: Props) {
  const { t } = useI18n();
  const { tasks, activeTask, selectTask } = useActiveTask();
  const task = sessionTaskId ? tasks.find((item) => item.id === sessionTaskId) : activeTask;
  const [editing, setEditing] = useState(false);
  const [goal, setGoal] = useState("");
  const [criteria, setCriteria] = useState("");
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [pending, setPending] = useState<{ id: string; path: string }>();
  const current = worktrees.find((wt) => wt.current);
  const path = task?.deviceWorktreePath;
  const comparison = task?.attachedEvidence?.schemaComparison;
  const sourceRuns = useQuery({
    queryKey: ["task-runs-original-scope", task?.repoKey, task?.id, task?.updatedAt],
    queryFn: () => listAgentRuns(task!.repoKey),
    enabled: Boolean(task && task.repoKey !== repoKey), networkMode: "always", retry: false,
  });
  const taskRuns = task ? [...new Map([...(sourceRuns.data ?? []), ...runs].map(run => [run.id, run])).values()].filter((run) => run.taskId === task.id)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt)) : [];
  const checkout = useQuery({
    queryKey: ["task-evidence-checkout", repoKey, path, taskRuns[0]?.completedAt ?? null],
    queryFn: () => computeWorkspaceDiffFingerprint(path!),
    networkMode: "always",
    enabled: Boolean(path),
    staleTime: 15_000, retry: false,
  });
  const snapshots = useQuery({
    queryKey: ["task-evidence-snapshots", comparison?.sourceId, comparison?.beforeId, comparison?.afterId],
    queryFn: () => Promise.all([getPlatform().getSnapshot(comparison!.beforeId), getPlatform().getSnapshot(comparison!.afterId)]),
    enabled: Boolean(comparison), networkMode: "always", retry: false,
  });
  const status = schemaEvidenceStatus(comparison, checkout.data, snapshots.data?.[0], snapshots.data?.[1]);
  const sessions = useInfiniteQuery({
    queryKey: [...sessionListKey(projectRoot), "task", task?.id],
    queryFn: ({ pageParam }) => listTaskLocalSessions(projectRoot, task!.id, pageParam),
    initialPageParam: 0,
    getNextPageParam: (page, _pages, offset) => page.length === 50 ? offset + 50 : undefined,
    enabled: Boolean(task), networkMode: "always", retry: false,
  });
  const taskSessions = sessions.data?.pages.flat() ?? [];
  const test = taskRuns.find((run) => run.testEvidence);
  const testStale = test && (!checkout.data || !test.diffFingerprint || test.diffFingerprint !== checkout.data.fingerprint
    || test.targetCommit !== checkout.data.headCommit);

  async function start(seed?: AgentTaskRecord) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      let next = seed;
      if (!next) {
        if (!goal.trim() || !criteria.trim() || !target) return;
        const draft = pending ? { ...pending } : { id: generateAgentRecordId("task"), path: "" };
        if (!draft.path) {
          if (target === "new") {
            const wt = await codeReviewCreateManagedWorktree(projectId, {
              branchName: `nodal/${draft.id}`, baseRef: current?.head ?? "HEAD", worktreeName: draft.id, detached: false,
            }, true);
            draft.path = wt.path;
          } else {
            if (!worktrees.some((wt) => wt.path === target)) throw new Error(t("taskEvidence.missingTree"));
            draft.path = target;
          }
          setPending(draft);
        }
        const fp = await computeWorkspaceDiffFingerprint(draft.path);
        if (fp.fingerprint === "unavailable") throw new Error(t("taskEvidence.missingTree"));
        const now = new Date().toISOString();
        next = {
          id: draft.id, repoKey, title: goal.trim().split("\n")[0].slice(0, 120),
          goal: goal.trim(), acceptanceCriteria: criteria.trim(), stage: "plan", revision: 1,
          deviceWorktreePath: draft.path, baseCommit: fp.headCommit, targetCommit: fp.headCommit,
          diffFingerprint: fp.fingerprint, isWorktreeSnapshot: fp.dirtyFiles.length > 0, contextPaths: [],
          createdAt: now, updatedAt: now,
        };
        await saveAgentTask(next);
      }
      selectTask(next);
      await onStart(next);
      setPending(undefined);
      setEditing(false);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { saving.current = false; setBusy(false); }
  }

  return <section className="agents-mission-group">
    <header className="agents-mission-group-head"><strong>{t("taskEvidence.title")}</strong>
      <Button size="small" disabled={busy} onClick={() => {
        if (!editing) { setPending(undefined); setGoal(""); setCriteria(""); setTarget(current?.path ?? "new"); }
        setEditing(!editing); setError("");
      }}>{t(editing ? "codeReview.cancel" : "taskEvidence.new")}</Button></header>
    {editing ? <form className="code-agents-task-editor" onSubmit={(event) => { event.preventDefault(); void start(); }}>
      <label>{t("taskEvidence.goal")}<textarea required value={goal} onChange={(e) => setGoal(e.target.value)} /></label>
      <label>{t("taskEvidence.criteria")}<textarea required value={criteria} onChange={(e) => setCriteria(e.target.value)} /></label>
      <label>{t("taskEvidence.worktree")}<select disabled={busy || Boolean(pending)} value={target} onChange={(e) => setTarget(e.target.value)}>
        {worktrees.map((wt) => <option key={wt.path} value={wt.path}>{wt.branch || wt.name} · {wt.path}</option>)}
        <option value="new">{t("taskEvidence.createTree")}</option>
      </select></label>
      <Button type="submit" size="small" disabled={busy || !goal.trim() || !criteria.trim()}>{t("taskEvidence.start")}</Button>
    </form> : <>
      {tasks.length > 0 && <label>{t("taskEvidence.select")}<select value={task?.id ?? ""} onChange={(event) => {
        const next = tasks.find((item) => item.id === event.target.value);
        if (next) void start(next);
      }} disabled={busy}>
        <option value="" disabled>—</option>
        {tasks.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>}
      {sessionTaskId && !task && <p role="status">{t("taskEvidence.missingTask")}</p>}
      {task && <div className="agents-mission-group-card task-mission-evidence">
        <strong>{task.title}</strong>
        <p>{task.acceptanceCriteria}</p>
        <small>{path ?? t("taskEvidence.missingTree")}</small>
        {path && <div className="code-agents-actions">
          <Button size="small" disabled={busy} onClick={() => void start(task)}>{t("taskEvidence.openChat")}</Button>
          {onOpenChanges && <Button size="small" onClick={() => onOpenChanges(path, "local")}>{t("activeTask.openChanges")}</Button>}
          <Button size="small" onClick={() => { void checkout.refetch(); if (comparison) void snapshots.refetch(); }}>{t("agentsWorkspace.inspectorRefreshChanges")}</Button>
        </div>}
        {taskSessions.length > 0 && <div className="code-agents-actions">{taskSessions.map((session) => (
          <Button key={session.localSessionId} size="small" onClick={() => onOpenSession(session)}>
            {session.title} · {session.engine}
          </Button>
        ))}{sessions.hasNextPage && <Button size="small" onClick={() => void sessions.fetchNextPage()}>{t("agentsWorkspace.sessions.more")}</Button>}</div>}
        {checkout.data && <code>{checkout.data.headCommit?.slice(0, 10)} · {checkout.data.fingerprint}</code>}
        <p>{t(`taskEvidence.${status}`)}{comparison && ` · ${comparison.beforeFingerprint.slice(0, 8)} → ${comparison.afterFingerprint.slice(0, 8)}`}</p>
        {task.attachedEvidence?.modelMigrationMarkdown && <details><summary>{t("activeTask.modelEvidenceAttached")}</summary><pre>{task.attachedEvidence.modelMigrationMarkdown}</pre></details>}
        {test?.testEvidence && <details><summary>{t("taskEvidence.tests")} · {test.testEvidence.passed ? "PASS" : "FAIL"}{testStale && ` · ${t("taskEvidence.stale")}`}</summary><pre>{test.testEvidence.summary}</pre></details>}
      </div>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
