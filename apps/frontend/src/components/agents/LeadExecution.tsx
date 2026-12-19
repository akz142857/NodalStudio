import { useContext, useLayoutEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { LeadExecution, type Project } from "./lead-execution-context";
import { execution, type LeadRequest, type Terms, type Ticket } from "../../platform/lead-execution";
import { notifyAgentRecordsChanged } from "../code-view/agents/agent-storage";
import { DocsContext } from "../docs/handoff";
import type { Discussion } from "./lead-discussion";
import { deleteLocalRequirementSnapshot, ensureLocalRequirementSnapshot, getLocalRequirementSnapshot, type Proposal } from "./lead-proposal";
import { checkProposalDocument, firstChange, proposalText } from "./proposal-document";
import { acceptanceRows } from "./task-acceptance";
import { currentPipelineRuns } from "./pipeline-progress";
import { PipelineStepDocuments } from "./PipelineStepDocuments";
import { usePipelineProgress } from "./usePipelineProgress";

export function ConfirmProposal({ store, plan, plans, disabled }: {
  store: Discussion; plan: Proposal; plans: Proposal[]; disabled: boolean;
}) {
  const project = useContext(LeadExecution);
  const docs = useContext(DocsContext);
  const { t } = useI18n();
  const [online, setOnline] = useState(false);
  const [cross, setCross] = useState(false);
  const policy = project?.pipeline.policy;
  const previous = project?.pipeline.leadRequests?.find(row => row.topic === plan.topic);
  const old = plans.find(item => item.id === previous?.proposal);
  const level = project?.level;
  const localSnapshot = getLocalRequirementSnapshot(plan.id);
  const terms: Terms | undefined = policy && level && plan.display && plan.digest && plan.document ? {
    display: plan.display.id, document: plan.document.digest, digest: plan.digest, policy: policy.revision,
    level, cross: level === "L4" && policy.rollout === "auto" && cross, online: level === "L4" && policy.rollout === "auto" && online, previous: previous?.proposal ?? null,
    ...(plan.requirementDigest ? { requirementDigest: plan.requirementDigest } : {}),
    ...(localSnapshot ? { requirementSnapshot: localSnapshot } : {}),
  } : undefined;
  const signature = JSON.stringify(terms);
  const live = useRef({ signature, disabled });
  useLayoutEffect(() => {
    live.current = { signature, disabled };
    return () => { live.current.disabled = true; };
  }, [signature, disabled]);
  const mutation = useMutation({
    networkMode: "always", retry: false,
    mutationFn: async (ticket?: Ticket) => {
      if (!project || !terms || !docs?.session || docs.repo !== project.repo) throw new Error("access");
      await store.save();
      await checkProposalDocument(plan, docs.session, project.root);
      if (!store.isCurrent(plan) || store.snapshot().saveFailed || !project.current()
        || live.current.signature !== signature || live.current.disabled) throw new Error("lead_changed");
      const api = execution(project.root, project.repo, plan.id);
      const resolvedSnapshot = terms.requirementSnapshot
        ?? await ensureLocalRequirementSnapshot(plan, store.snapshot().turns);
      const resolvedTerms: Terms = resolvedSnapshot
        ? { ...terms, requirementSnapshot: resolvedSnapshot }
        : terms;
      if (!ticket) return { signature, view: await api.review(resolvedTerms) };
      await api.confirm(resolvedTerms, ticket.ticket);
      deleteLocalRequirementSnapshot(plan.id);
      notifyAgentRecordsChanged();
      project.refresh();
      return { signature, view: null };
    },
  });
  if (!terms || !project || !policy || (previous && (previous.state !== "frozen" || previous.revision >= plan.revision))) return null;
  const view = mutation.data?.signature === signature ? mutation.data.view : undefined;
  const diff = old?.candidate && firstChange(proposalText(old, t).split("\n").slice(4).join("\n"),
    proposalText(plan, t).split("\n").slice(4).join("\n"));
  const reason = mutation.error instanceof Error ? mutation.error.message : String(mutation.error);
  return <div className="lead-confirm">
    <strong>{t("execution.terms", { revision: plan.revision, level: terms.level })}</strong>
    <small>{t("execution.scope")} · {plan.baseline?.head?.slice(0, 10)}</small>
    <small>{t(`agentPipeline.l4.${policy.rollout}`)} · {project.pipeline.testCommand
      ? [project.pipeline.testCommand.program, ...project.pipeline.testCommand.args].join(" ") : t("execution.noTests")}</small>
    {policy.revision === 0 && policy.rollout === "observe" && (level === "L3" || level === "L4")
      && <small>{t("lead.repairDefault")}</small>}
    {level === "L4" && policy.rollout === "auto" && <>
      <label><input type="checkbox" checked={cross} disabled={mutation.isPending} onChange={event => {
        setCross(event.target.checked); mutation.reset();
      }} /> {t("execution.cross")}</label>
      <label><input type="checkbox" checked={online} disabled={mutation.isPending} onChange={event => {
        setOnline(event.target.checked); mutation.reset();
      }} /> {t("execution.online")}</label>
    </>}
    {previous && <details><summary>{t("execution.replace", { version: previous.revision })}</summary>
      {diff && <pre>{["− " + diff.before, "+ " + diff.after].join("\n")}</pre>}
      {old?.candidate && <pre>{proposalText(old, t)}</pre>}
    </details>}
    {!!view?.files?.length && <div>{t("execution.keep")}<pre>{view.files.join("\n")}</pre></div>}
    <div className="proposal-actions">
      <Button size="small" variant={view ? "primary" : "ghost"}
        disabled={disabled || mutation.isPending || view === null}
        onClick={() => mutation.mutate(view ?? undefined)}>
        {t(view === null ? "execution.pending" : view ? "execution.confirm" : "execution.review")}
      </Button>
      {view && <Button size="small" variant="ghost" disabled={mutation.isPending}
        onClick={() => mutation.reset()}>{t("execution.back")}</Button>}
    </div>
    {mutation.isError && <small role="alert">{t(reason === "dirty" ? "execution.dirty"
      : reason === "access" || reason === "baseline" || reason === "conflict" ? `proposal.${reason}` : "execution.stale")}</small>}
  </div>;
}

export function TopicExecution({ topic, visible }: { topic: string; visible: boolean }) {
  const project = useContext(LeadExecution);
  const row = project?.pipeline.leadRequests?.find(item => item.topic === topic);
  return project && row && <ExecutionStatus key={row.proposal} project={project} row={row} visible={visible} />;
}

function ExecutionStatus({ project, row, visible }: { project: Project; row: LeadRequest; visible: boolean }) {
  const { t } = useI18n();
  const [worktreeCheckRequested, setWorktreeCheckRequested] = useState(false);
  const { root, repo, pipeline } = project;
  const task = project.tasks.get(row.taskId);
  const submission = pipeline.plans.find(p => p.taskId === row.taskId && p.planId === row.plan && p.planVersion === row.version);
  const runs = currentPipelineRuns(pipeline.runs.filter(r => r.planId === row.plan && r.planVersion === row.version));
  const events = pipeline.events.filter(event => event.planId === row.plan && event.planVersion === row.version);
  const repairs = events.filter(event => event.kind === "rework").length;
  const stop = events.find(event => (event.kind === "rework_exhausted" || event.kind === "rework_stalled")
    && runs.some(run => run.id === event.runId));
  const draining = runs.some(r => r.state === "running");
  // Default to Layer 1 DB projection in chat cards; worktree Git verification runs only on explicit user demand.
  const { progress, proof, verifying, verifyNow } = usePipelineProgress({
    root,
    repo,
    taskId: row.taskId,
    taskRevision: task?.revision,
    expectedTaskRevision: row.taskRevision,
    submission,
    runs,
    verifyWorktree: visible && worktreeCheckRequested && !!submission && row.state === "queued" && !draining,
    planApproval: project.approvals.has(row.taskId),
    testConfigured: Boolean(pipeline.testCommand),
    reworkCount: repairs,
  });
  const checks = task && task.revision === row.taskRevision ? acceptanceRows(task, proof, runs) : [];
  // A narrative review is evidence for the task as a whole. Do not infer
  // per-criterion verdicts by parsing prose or display a misleading zero.
  const narrative = Boolean(
    proof
      && (proof.phase === "verified" || proof.phase === "ready_for_pr")
      && proof.verdict
      && proof.verdict.overallStatus === "passed"
      && !proof.verdict.legacyRecordNeedsReverification
      && checks.every(check => check.state === "unverified")
      && !proof.steps.some(step => step.review),
  );
  const report = proof?.steps.find(step => step.state === "completed" && step.verdict === "APPROVE" && step.artifactId);
  const reviewer = report && runs.find(run => run.id === report.runId && !run.writes && run.engine !== "local_test");
  const status = row.state === "planning" && project.approvals.has(row.taskId) ? t("execution.waiting")
    : row.state === "queued" ? t(`agentPipeline.progress.${submission ? progress.status : "loading"}`)
    : t(`execution.${row.state === "frozen" && draining ? "draining" : row.state}`);
  const sourceLabel = row.state === "queued" && submission
    ? t(progress.source === "worktree_verified" ? "agentPipeline.progress.worktreeVerified" : "agentPipeline.progress.dbRecorded")
    : null;
  const freeze = useMutation({
    networkMode: "always", retry: false,
    mutationFn: () => execution(root, repo, row.proposal).freeze(),
    onSuccess: project.refresh,
  });
  return <section className="lead-confirm">
    <strong role="status">v{row.revision} · {status}</strong>
    {sourceLabel && <small>{sourceLabel}</small>}
    {row.state === "queued" && stop && <small>{t(stop.kind === "rework_exhausted" ? "lead.repairLimit" : "agentPipeline.l4.stalled")}</small>}
    {row.state === "queued" && !stop && repairs > 0 && <small>{t("lead.repairCount", { count: repairs })}</small>}
    {row.state === "blocked" && <small>{project.errors[repo + ":" + row.taskId]}</small>}
    {row.state === "frozen" && <small>{t("execution.frozenHelp")}</small>}
    {proof?.verdict?.legacyRecordNeedsReverification && (
      <small role="alert">{t("deliveryEvidence.legacyNeedsReverification")}</small>
    )}
    {proof?.verdict && proof.verdict.overallStatus !== "passed" && !proof.verdict.legacyRecordNeedsReverification && proof.verdict.blockingReasons[0] && (
      <small role="alert">{proof.verdict.blockingReasons[0]}</small>
    )}
    {!!checks.length && <details>
      <summary>{narrative ? t("execution.reviewCriteria", { total: checks.length })
        : t("execution.evidence", { count: checks.filter(c => c.state === "pass").length, total: checks.length })}</summary>
      {checks.map(check => (
        <p key={check.criterionId}>
          {!narrative && (
            <strong>
              {check.verdictStatus
                ? t(`deliveryEvidence.status.${check.verdictStatus}`)
                : t(`execution.${check.state}`)}{" "}
            </strong>
          )}
          <code>{check.criterionId}</code> {check.text}
        </p>
      ))}
    </details>}
    {reviewer && report?.artifactId && submission && <PipelineStepDocuments run={reviewer} title={report.title}
      report={{ artifactId: report.artifactId, worktreePath: submission.worktreePath }} />}
    <div className="proposal-actions">
      {task && <Button size="small" variant="ghost" onClick={() => project.open(task)}>{t("execution.task")}</Button>}
      {row.state === "queued" && submission && !draining && (
        <Button size="small" variant="ghost" disabled={verifying} onClick={() => {
          setWorktreeCheckRequested(true);
          void verifyNow();
        }}>
          {t(verifying ? "agentPipeline.progress.verifyingWorktree" : "agentPipeline.progress.verifyWorktree")}
        </Button>
      )}
      {task?.deviceWorktreePath && project.changes && <Button size="small" variant="ghost"
        onClick={() => project.changes?.(task.deviceWorktreePath!)}>{t("execution.changes")}</Button>}
      {row.state === "blocked" && <Button size="small" onClick={() => project.retry(row)}>{t("execution.retry")}</Button>}
      {row.state !== "frozen" && task?.stage !== "done" && <Button size="small" variant="ghost"
        disabled={freeze.isPending} onClick={() => freeze.mutate()}>{t("execution.freeze")}</Button>}
    </div>
    {freeze.isError && <small role="alert">{t("execution.stale")}</small>}
  </section>;
}
