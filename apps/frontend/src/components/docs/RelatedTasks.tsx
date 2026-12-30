import { useContext, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { docs, type TaskSource } from "../../platform/docs";
import { getAgentPipeline, getAgentPipelineHandoff } from "../../platform/agent-pipeline";
import { documentEvidence } from "../agents/document-evidence";
import { currentPipelineRuns, matchesPipelineSubmission } from "../agents/pipeline-progress";
import { acceptanceRows } from "../agents/task-acceptance";
import { listAgentTasks } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { DocsContext, matchesTaskSource, type DocUpdate } from "./handoff";
import type { Session } from "./session";
import { errorText } from "./error";

async function verifySource(session: Session, source: TaskSource) {
  const root = session.root;
  if (!root || root.key !== source.folder) throw new Error("changed");
  const [links, disk] = await Promise.all([docs.links(), docs.read(root, source.path)]);
  const current = links.sources.find(item => item.repo === source.repo && item.task === source.task);
  if (!current || current.folder !== source.folder || current.path !== source.path ||
      current.revision !== source.revision || current.line !== source.line || current.version !== source.version ||
      current.excerptDigest !== source.excerptDigest || current.range?.from !== source.range?.from ||
      current.range?.to !== source.range?.to || !await matchesTaskSource(source, disk)) throw new Error("changed");
  const tab = session.tabs.find(item => item.path === source.path);
  if (session.root !== root || session.busy || tab?.dirty || tab?.error || tab?.saving || tab?.conflict ||
      (tab && tab.version !== disk.version)) throw new Error("changed");
}

function RelatedTask({ session, source, task }: { session: Session; source: TaskSource; task: AgentTaskRecord }) {
  const { t } = useI18n();
  const bridge = useContext(DocsContext);
  const live = useRef(bridge);
  useLayoutEffect(() => {
    live.current = bridge;
    return () => { live.current = null; };
  }, [bridge]);
  const [error, fail] = useState("");
  const [checking, setChecking] = useState(false);
  const [expanded, expand] = useState(false);
  const project = bridge?.projectRoot;
  const tab = session.tabs.find(item => item.path === source.path);
  const old = task.revision !== source.revision || !!tab?.dirty || !!tab?.error || !!tab?.conflict ||
    tab?.version !== source.version;
  const result = useQuery({
    queryKey: ["docs-acceptance", project, source, task.revision, task.updatedAt, session.searchRevision],
    enabled: expanded && !old, networkMode: "always", retry: false, gcTime: 0,
    queryFn: async () => {
      await verifySource(session, source);
      if (!project || !task.deviceWorktreePath) return null;
      const [board, proof] = await Promise.all([
        getAgentPipeline(project, task.repoKey, 0),
        getAgentPipelineHandoff(project, task.repoKey, task.id),
      ]);
      if (!proof) return null;
      const plan = board.plans.find(item => item.taskId === task.id && item.repoKey === task.repoKey);
      const runs = currentPipelineRuns(board.runs.filter(run =>
        run.planId === proof.planId && run.planVersion === proof.planVersion));
      if (proof.taskRevision !== task.revision || proof.repoKey !== task.repoKey || proof.taskId !== task.id ||
          !matchesPipelineSubmission(plan, runs, proof) || !proof.verdict?.criteria.length || proof.verdict.legacyRecordNeedsReverification)
        throw new Error("changedEvidence");
      return { proof, runs };
    },
  });
  const data = !old && !result.isError && !result.isFetching ? result.data : undefined;
  const rows = acceptanceRows(task, data?.proof, data?.runs);
  const blocked = rows.some(row => row.state !== "pass");
  const target = { repo: task.repoKey, taskId: task.id, revision: task.revision, title: task.title };

  async function review(request: DocUpdate) {
    const evidence = request.evidence;
    if (!evidence || checking) return;
    setChecking(true);
    fail("");
    const check = async () => {
      await evidence.check();
      await verifySource(session, source);
    };
    try {
      await check();
      if (!live.current?.canTask || live.current.repo !== task.repoKey || live.current.projectRoot !== project)
        throw new Error("changedEvidence");
      live.current.updateDocument?.({ ...request, evidence: { ...evidence, check }, findRelated: task.title,
        returnToTask: () => bridge?.returnToTask?.(target) });
    } catch (reason) {
      fail(errorText(t, reason));
    } finally {
      setChecking(false);
    }
  }

  return <section className="docs-task">
    <strong>{task.title}</strong>
    <small>{t("taskEvidence.revision", { revision: source.revision })}{source.line && " · L" + source.line}</small>
    {old && <div role="status">{t("docs.historyOnly")}</div>}
    {task.stage === "plan" && !task.deviceWorktreePath && <div>{t("docs.draftOnly")}</div>}
    {!old && <button type="button" className="docs-link" aria-expanded={expanded}
      onClick={() => expand(!expanded)}>{t("taskEvidence.criteria")} ({rows.length})</button>}
    {expanded && !old && <>
      {result.isFetching && <div role="status">{t("docs.looking")}</div>}
      {result.error && <div role="alert">{errorText(t, result.error)}</div>}
      {rows.map(row => {
        const request = !blocked && data && project && bridge?.updateDocument
          ? documentEvidence(project, task, data.proof, row) : undefined;
        return <div className="docs-quote" data-difference={row.state === "fail"} key={row.criterionId}>
          <strong>{row.verdictStatus ? t(`deliveryEvidence.status.${row.verdictStatus}`) : t(`taskEvidence.${row.state}`)}</strong>
          <p>{row.text}</p>
          {row.failureReasons?.map((reason, i) => <p key={i}>{reason}</p>)}
          {row.run && <small>{row.run.id} · {new Date(row.run.updatedAtMs).toLocaleString()}</small>}
          {request && <Button size="small" disabled={checking} onClick={() => void review(request)}>{t("docs.findRelated")}</Button>}
        </div>;
      })}
      {error && <div role="alert">{error}</div>}
    </>}
    {bridge?.returnToTask && <Button size="small" onClick={() => bridge.returnToTask?.(target)}>
      {t("docs.returnTask")} · {t("taskEvidence.revision", { revision: task.revision })}
    </Button>}
  </section>;
}

export function RelatedTasks({ session, sources }: { session: Session; sources: TaskSource[] }) {
  const { t } = useI18n();
  const bridge = useContext(DocsContext);
  const repo = bridge?.repo;
  const tasks = useQuery({
    queryKey: ["docs-link-tasks", repo], queryFn: () => listAgentTasks(repo!),
    enabled: !!repo && !!bridge?.canTask, networkMode: "always", retry: false,
  });
  const visible = tasks.data?.filter(task => task.repoKey === repo && sources.some(item => item.task === task.id));
  return <div className="docs-review-body">
    <div className="docs-row">
      <strong>{bridge?.project ?? repo}</strong>
      <Button size="small" variant="ghost" disabled={tasks.isFetching} onClick={() => void tasks.refetch()}>{t("docs.refresh")}</Button>
    </div>
    {tasks.isFetching ? <div role="status">{t("docs.looking")}</div> :
      tasks.isError || !visible?.length ? <div role="status">{t("taskEvidence.unavailable")}</div> :
      visible.map(task => <RelatedTask key={task.id} task={task} session={session}
        source={sources.find(item => item.task === task.id)!} />)}
  </div>;
}
