import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ModalSurface } from "../../design-system/ModalSurface";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { computeWorkspaceDiffFingerprint, getAgentOrchestratorArtifact, type OrchestratorPlan } from "../../platform/agent-cli-driver";
import {
  getAgentPipelineHandoff, inspectAgentPipelineRecovery, pipelineRunDisplayState, readPipelineResult, updateAgentPipeline,
  type PipelineAction, type PipelineCiFailure, type PipelineDraftPrProof, type PipelineHandoff,
  type PipelineRun,
} from "../../platform/agent-pipeline";
import type { LocalAgentSession } from "../../platform/local-agent-sessions";
import { ActionIcon } from "../ActionIcon";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { PipelineDetail, PipelineRequirements, type DetailView } from "./PipelineDetail";
import { NewPipelineTaskSheet } from "./NewPipelineTaskSheet";
import { PipelineConversationButton } from "./PipelineConversationButton";
import { PipelinePullRequest } from "./PipelinePullRequest";
import { checkoutIssue, matchesPipelineSubmission, currentPipelineRuns, orderedPipelineRuns, pipelineProgress } from "./pipeline-progress";
import { TurnToolActivityBar } from "./TurnToolActivityBar";
import type { useProjectPipeline } from "./use-project-pipeline";
import "./pipeline-detail.css";

function canCancelStep(run: PipelineRun) {
  return !run.cancelRequested && ["queued", "claimed", "running"].includes(run.state);
}

export interface MissionPipelineProps {
  pipeline: ReturnType<typeof useProjectPipeline>;
  projectPath: string;
  repoKey: string;
  taskId: string;
  activePlan?: OrchestratorPlan | null;
  onStart?: (previousPlan?: string, handoff?: PipelineHandoff | null, ci?: PipelineCiFailure) => Promise<void>;
  onOpenDraftPr?: (proof: PipelineDraftPrProof) => void;
  onOpenConversation?: (session: LocalAgentSession) => void;
  planApprovalPending?: boolean;
  humanQuestion?: boolean;
  decisionPanel?: ReactNode;
  planning?: boolean;
  planningError?: string;
  startBlockedReason?: string;
  task?: AgentTaskRecord;
  verification?: ReactNode;
  onBack?: () => void;
  onOpenPlan?: () => void;
  onRelatedTask?: (task: AgentTaskRecord, start: boolean) => void;
  outputFor?: (runId?: string) => (() => void) | undefined;
  onOpenChanges?: (path: string) => void;
  onOpenCodeDiff?: (path: string, view: "local" | "branch") => void;
  savedView?: DetailView;
  onViewChange?: (view: DetailView) => void;
  offline?: boolean;
}

function StepReport({ run, artifactId, worktreePath }: { run: PipelineRun; artifactId: string; worktreePath: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const report = useQuery({
    queryKey: ["agent-pipeline-report", artifactId],
    queryFn: () => getAgentOrchestratorArtifact(artifactId),
    enabled: open, networkMode: "always", retry: false,
  });
  const checkout = useQuery({
    queryKey: ["agent-pipeline-report-checkout", worktreePath, run.id],
    queryFn: () => computeWorkspaceDiffFingerprint(worktreePath),
    enabled: open, networkMode: "always", retry: false, refetchInterval: open ? 5_000 : false,
  });
  const result = readPipelineResult(run);
  const stale = checkout.data
    && (result?.headCommit !== checkout.data.headCommit || result?.afterFingerprint !== checkout.data.fingerprint);
  const nativeStatus = run.engine !== "local_test" ? result?.executionStatus : undefined;
  const toolActivities = open ? result?.toolOutcomes?.map((tool, index) => ({
    ...tool, id: `${run.id}:${index}`, label: tool.category,
  })) : undefined;
  return <details className="agents-task-disclosure" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t("agentPipeline.report")}</summary>
    {open && <>
      {stale && <p role="status">{t("agentPipeline.staleReport")}</p>}
      {nativeStatus && <p>
        {t(`agentPipeline.nativeTurn.${nativeStatus}`)}
        {typeof result?.exitCode === "number" && ` · ${t("agentPipeline.testExitCode", { code: result.exitCode })}`}
      </p>}
      {toolActivities && <TurnToolActivityBar toolsUsed={[]} running={false} activities={toolActivities} evidence />}
      {report.data?.planId === run.planId && report.data.stepId === run.stepId
        ? <pre>{report.data.content}</pre>
        : !report.isPending && <p>{t("agentPipeline.reportUnavailable")}</p>}
    </>}
  </details>;
}

export function MissionPipeline({
  pipeline, projectPath, repoKey, taskId, activePlan, onStart, onOpenDraftPr, onOpenConversation, task, offline = false,
  planApprovalPending, humanQuestion, decisionPanel, planning, planningError, startBlockedReason, verification,
  onBack, onRelatedTask, onOpenChanges, outputFor, onOpenPlan, onOpenCodeDiff, savedView, onViewChange,
}: MissionPipelineProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [confirmation, setConfirmation] = useState<{ scope: string; action: "stop" | "replan"; revision?: number }>();
  const [repairRun, setRepairRun] = useState<string>();
  const [cancelId, setCancelId] = useState<string>();
  const key = ["agent-pipeline", projectPath, repoKey] as const;
  const handoffKey = ["agent-pipeline-handoff", projectPath, repoKey, taskId] as const;
  const actions = useMutation({
    mutationFn: (action: PipelineAction | { kind: "restart"; runId: string }) => {
      if (action.kind !== "restart") return updateAgentPipeline(projectPath, repoKey, action);
      return inspectAgentPipelineRecovery(projectPath, repoKey, action.runId).then(preview => {
        if (preview.requiresReapproval) throw new Error(t("agentPipeline.restartChanged"));
        return updateAgentPipeline(projectPath, repoKey, {
          kind: "recover", runId: action.runId, fingerprint: preview.workspace.fingerprint, retry: true,
        });
      });
    },
    onSuccess: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: key }),
      queryClient.invalidateQueries({ queryKey: handoffKey }),
    ]),
    networkMode: "always",
  });
  const recovery = useMutation({
    mutationFn: async (runId: string) => ({ runId, ...await inspectAgentPipelineRecovery(projectPath, repoKey, runId) }),
    networkMode: "always",
  });
  const submission = pipeline.data?.plans.find(plan => plan.taskId === taskId);
  const handoff = useQuery({
    queryKey: handoffKey,
    queryFn: () => getAgentPipelineHandoff(projectPath, repoKey, taskId),
    enabled: Boolean(submission), networkMode: "always", retry: false, refetchInterval: 5_000,
  });
  const projectRuns = pipeline.data?.runs ?? [];
  const runs = projectRuns.filter(run => run.planId === submission?.planId
    && run.planVersion === submission.planVersion);
  const current = currentPipelineRuns(runs);
  const matchesSubmission = (value: PipelineHandoff) => matchesPipelineSubmission(submission, current, value);
  const issue = !handoff.isError && handoff.data && handoff.data.planId === submission?.planId
    && handoff.data.planVersion === submission.planVersion ? checkoutIssue(handoff.data) : null;
  const scope = JSON.stringify([repoKey, taskId, submission?.planId, submission?.planVersion]);
  const start = useMutation({
    mutationFn: async ({ previousPlan, ci }: { previousPlan?: string; ci?: PipelineCiFailure }) => {
      const evidence = previousPlan && previousPlan === submission?.planId
        ? (await handoff.refetch({ throwOnError: true })).data : null;
      if (previousPlan && previousPlan === submission?.planId && (!evidence || checkoutIssue(evidence) || !matchesSubmission(evidence))) throw new Error(t("agentPipeline.publishStale"));
      if (ci && (evidence?.headSha !== ci.headSha || evidence.phase !== "ready_for_pr")) {
        throw new Error(t("agentPipeline.publishStale"));
      }
      await onStart?.(previousPlan, evidence, ci);
    },
    networkMode: "always",
  });
  const openDraft = useMutation({
    mutationFn: async () => {
      const current = await getAgentPipelineHandoff(projectPath, repoKey, taskId);
      if (current?.phase !== "ready_for_pr" || !current.branch || !current.headSha
        || !matchesSubmission(current) || current.branch !== handoff.data?.branch
        || current.headSha !== handoff.data?.headSha || current.checkout.fingerprint !== handoff.data.checkout.fingerprint) {
        throw new Error(t("agentPipeline.publishStale"));
      }
      onOpenDraftPr?.({
        projectPath, planId: current.planId, planVersion: current.planVersion,
        headSha: current.headSha, diffFingerprint: current.checkout.fingerprint,
        branch: current.branch, testsPassed: current.localTestRequired,
      });
    },
    networkMode: "always",
  });
  const packaging = pipeline.data?.packaging;
  const evidence = !handoff.isError && !pipeline.isError && handoff.data && matchesSubmission(handoff.data)
    ? handoff.data : null;
  const plan = activePlan && activePlan.id === submission?.planId && activePlan.version === submission.planVersion ? activePlan : null;
  const latestRuns = orderedPipelineRuns(current, plan?.steps ?? [], evidence?.steps);
  const taskPlans = new Set(pipeline.data?.plans.filter(item => item.taskId === taskId).map(item => item.planId));
  const history = pipeline.data?.events.filter(event => taskPlans.has(event.planId)) ?? [];
  const blockedPlan = activePlan?.status === "blocked" && (activePlan.id !== submission?.planId
    || activePlan.version !== submission?.planVersion) ? activePlan : null;
  const cancelTarget = latestRuns.find(run => run.id === cancelId && canCancelStep(run));
  const stopped = evidence?.taskCancelled || history.some(event => event.kind === "task_cancelled"
    && event.planId === submission?.planId && event.planVersion === submission?.planVersion);
  const canPause = !stopped && latestRuns.some(run => run.state === "awaiting_approval" || canCancelStep(run));
  const correction = evidence?.corrections ?? history.filter(event => event.kind === "rework" && event.planId === submission?.planId
    && event.planVersion === submission?.planVersion).length;
  const correcting = correction > 0 && latestRuns.some(run => canCancelStep(run) && run.writes && run.engine !== "local_test" && run.attempt > 1);
  const canRevise = Boolean(blockedPlan || evidence?.phase === "stale" || evidence?.phase === "blocked" || latestRuns.some(run => ["failed", "blocked", "cancelled"].includes(run.state) || run.recoveredAtMs))
    && !latestRuns.some(run => ["claimed", "running"].includes(run.state)
      || (run.state === "interrupted" && !run.recoveredAtMs));
  const progress = pipelineProgress({
    submission, runs: latestRuns, handoff: evidence, planning: planning || start.isPending,
    planApproval: planApprovalPending, humanQuestion, linkedPr: Boolean(task?.externalRef?.linkedPrNumber),
    planningBlocked: Boolean(blockedPlan || (!submission && planningError)),
    done: task?.stage === "done", loading: pipeline.isPending, unavailable: pipeline.isError && !pipeline.data,
  });
  const verified = progress.status === "verified" || progress.status === "draft";
  const dirty = evidence?.checkout.dirtyFiles.length ?? 0;
  const path = submission?.worktreePath ?? task?.deviceWorktreePath;
  const showDraft = progress.status === "draft" && onOpenDraftPr && !offline && !planning && !start.isPending;
  const active = latestRuns.find(run => run.state === "running" || run.state === "claimed");
  const openOutput = planning ? outputFor?.() : active && outputFor?.(active.id);
  const failedTest = progress.status === "rework" && latestRuns.some(run => run.engine === "local_test" && run.state === "failed");
  const projectCheck = latestRuns.find(run => run.stepId === "project-tests");
  const diagnosis = projectCheck && readPipelineResult(projectCheck)?.verification;
  const status = stopped ? t("agentPipeline.l4.stopped") : active?.stepId === "project-baseline" ? t("agentPipeline.l4.baseline")
    : correcting && !submission?.paused ? t("agentPipeline.correcting", { count: correction })
    : failedTest ? t("agentPipeline.detail.testFailed")
    : progress.status === "checking" && active?.engine === "local_test" ? t("agentPipeline.detail.testing")
    : verified && !showDraft ? t("agentPipeline.progress.verified") : t(`agentPipeline.progress.${progress.status}`);
  const subtitle = stopped ? t("agentPipeline.l4.stoppedHint") : submission?.paused && canPause ? t("agentPipeline.pauseHint")
    : correcting ? t("agentPipeline.correctionHint")
    : !active && diagnosis?.classification === "existing" ? t("agentPipeline.l4.existingHint")
    : projectCheck?.state === "blocked" && diagnosis ? t(`agentPipeline.l4.${diagnosis.classification}`)
    : progress.status === "rework" && correction > 0 && correction >= (evidence?.budget ?? 2) ? t("agentPipeline.correctionLimit")
    : verified ? (dirty ? t("agentPipeline.detail.dirty", { count: dirty }) : t("agentPipeline.detail.clean"))
    : progress.status === "results" ? t("agentPipeline.detail.pending")
    : progress.status === "checking" && active?.engine === "local_test" ? null
    : progress.status === "building" || progress.status === "checking" ? (active ? titleOf(active) : null)
    : t(`agentPipeline.next.${progress.status}`);
  const startAvailable = !issue && !planApprovalPending && !humanQuestion && !planning && (!submission || canRevise) && !(submission?.paused && canPause)
    && !pipeline.isPending && !pipeline.isError && task?.stage !== "done";

  const currentRunIds = new Set(latestRuns.map(run => run.id));

  function titleOf(run: PipelineRun) {
    if (run.stepId === "project-baseline") return t("agentPipeline.l4.baseline");
    if (run.engine === "local_test") return t("agentPipeline.detail.test");
    const proof = evidence?.steps.find(step => step.stepId === run.stepId);
    if (!run.writes && proof?.verdict === "APPROVE" && currentRunIds.has(run.id)) return t("agentPipeline.detail.review");
    const title = plan?.steps.find(step => step.id === run.stepId)?.title ?? proof?.title;
    return title || t(run.writes ? "agentPipeline.detail.implement" : "agentPipeline.detail.review");
  }

  function renderRun(run: PipelineRun) {
    const step = plan?.steps.find(item => item.id === run.stepId);
    const proof = currentRunIds.has(run.id) ? evidence?.steps.find(item => item.stepId === run.stepId) : undefined;
    const output = outputFor?.(run.id);
    const result = readPipelineResult(run);
    const error = typeof result?.error === "string" ? result.error.replace(/^[a-z_]+::/, "") : undefined;
    const providerFailure = result?.providerFailure;
    const context = result?.context;
    const sourceLabel = (source: NonNullable<typeof context>["sources"][number]) =>
      t("agentPipeline.sourceLabel", {
        step: source.stepId, engine: t(`agentPipeline.engine.${source.engine}`),
        version: source.planVersion, attempt: source.attempt,
      });
    const current = currentRunIds.has(run.id);
    const decision = current && run.state === "awaiting_approval" ? run.decisionId : null;
    const interrupted = current && run.state === "interrupted" && !run.recoveredAtMs;
    const cancelled = run.state === "cancelled";
    const restartable = !stopped && current && cancelled && run.cancelRequested && run.recoveredAtMs == null && task?.stage !== "done"
      && !task?.isWorktreeSnapshot && task?.interactionMode !== "review" && !planApprovalPending && !humanQuestion;
    const preview = recovery.data?.runId === run.id ? recovery.data : null;
    return <div className="pipeline-step-content">
      {run.engine !== "local_test" && proof && proof.title !== titleOf(run) && <strong>{proof.title}</strong>}
      {step && run.engine !== "local_test" && step.goal !== step.title && <p>{step.goal}</p>}
      {result?.verification && <p>{t(`agentPipeline.l4.${result.verification.classification}`)}
        {result.verification.count != null && <> · {t("agentPipeline.l4.samples", { count: result.verification.count, failed: result.verification.failed ?? 0 })}</>}
      </p>}
      {proof?.exitCode != null && <small>{t("agentPipeline.testExitCode", { code: proof.exitCode })}</small>}
      {proof?.verdict && <small>{proof.verdict}</small>}
      {!cancelled && (!result?.artifactId || !result.verification) && proof?.detail && proof.detail !== error && <pre>{proof.detail}</pre>}
      {!step && !proof && <p>{t(`agentPipeline.engine.${run.engine}`)} · {t(`agentPipeline.state.${pipelineRunDisplayState(run)}`)}</p>}
      {(providerFailure === "rate_limit" || providerFailure === "connection" || providerFailure === "model_unavailable") && <>
        <p>{t(`agentPipeline.providerFailure.${providerFailure}`)}</p>
        <small>{t(`agentPipeline.retryAdvice.${providerFailure}`)}</small>
      </>}
      {context && <details className="agents-task-disclosure">
        <summary>{t("agentPipeline.contextSources")}</summary>
        <p>{context.resumed ? t("agentPipeline.resumed", { source: sourceLabel(context.resumed) })
          : t("agentPipeline.fresh")}</p>
        {!!context.sources.length && <>
          <strong>{t("agentPipeline.summaries")}</strong>
          <ul>{context.sources.map(source => <li key={source.runId}>{sourceLabel(source)}</li>)}</ul>
        </>}
      </details>}
      {!cancelled && error && <p>{error}</p>}
      {typeof result?.recoveryReason === "string" && <p>{result.recoveryReason}</p>}
      {(!cancelled || !current) && submission && typeof result?.artifactId === "string" &&
        <StepReport run={run} artifactId={result.artifactId} worktreePath={submission.worktreePath} />}
      {output && <Button size="small" variant="ghost" onClick={output}>
        <ActionIcon name="terminal" />{t("agentPipeline.detail.output")}
      </Button>}
      {onOpenConversation && <PipelineConversationButton projectPath={projectPath}
        repoKey={repoKey} run={run} onOpen={onOpenConversation} />}
      {decision && <>
        <small>{t(run.writes ? "agentPipeline.writeNotice" : "agentPipeline.readNotice")}</small>
        <Button size="small" variant="primary" disabled={actions.isPending || Boolean(issue)} onClick={() => actions.mutate({ kind: "decide", decisionId: decision, approved: true })}>
          {t("agentPipeline.approve")}
        </Button>
        <Button size="small" variant="ghost" disabled={actions.isPending} onClick={() => actions.mutate({ kind: "decide", decisionId: decision, approved: false })}>
          {t("agentPipeline.decline")}
        </Button>
      </>}
      {current && canCancelStep(run) &&
        <Button size="small" variant="danger" disabled={actions.isPending} onClick={() => setCancelId(run.id)}>
          <ActionIcon name="stop" />{t("agentPipeline.cancel")}
        </Button>}
      {restartable && <>
        <small>{t(submission?.paused ? "agentPipeline.restartPaused" : "agentPipeline.restartHint")}</small>
        <Button size="small" variant="primary" disabled={actions.isPending || !!issue || start.isPending}
          onClick={() => actions.mutate({ kind: "restart", runId: run.id })}>
          <ActionIcon name="refresh" />{t("agentPipeline.restart")}
        </Button>
      </>}
      {interrupted && !preview &&
        <Button size="small" variant="ghost" disabled={recovery.isPending} onClick={() => recovery.mutate(run.id)}>
          {t("agentPipeline.inspectRecovery")}
        </Button>}
      {interrupted && preview && <div className="agents-task-field">
        <p><code>{preview.workspace.headCommit?.slice(0, 10)} · {preview.workspace.fingerprint}</code></p>
        {preview.workspace.dirtyFiles.length > 0 &&
          <details><summary>{t("agentPipeline.recoveryChanges", { count: preview.workspace.dirtyFiles.length })}</summary>
            <ul>{preview.workspace.dirtyFiles.map(path => <li key={path}>{path}</li>)}</ul>
          </details>}
        <p>{t(preview.requiresReapproval ? "agentPipeline.recoveryReapproval" : "agentPipeline.recoveryReady")}</p>
        <Button size="small" disabled={actions.isPending} onClick={() => actions.mutate({
          kind: "recover", runId: run.id, fingerprint: preview.workspace.fingerprint, retry: !preview.requiresReapproval,
        })}>
          {t(preview.requiresReapproval ? "agentPipeline.reviewed" : "agentPipeline.resumeStep")}
        </Button>
      </div>}
    </div>;
  }

  const canOpenChanges = path && onOpenChanges && (verified || progress.status === "finished" || progress.status === "stale");
  return <section className="pipeline-task-detail">
    {onBack && <nav aria-label={t("agentPipeline.board.title")}>
      <Button size="small" variant="ghost" onClick={onBack}>
        <ActionIcon name="chevronLeft" />{t("agentPipeline.board.title")}
      </Button>
      {submission && <small className="pipeline-plan-scope">
        {t("agentPipeline.settings.plan", { version: submission.planVersion })}
        {plan && <span>{plan.autonomyLevel} · {t(`agentsWorkspace.orchestrator.autonomy${plan.autonomyLevel}Label`)}</span>}
        {latestRuns.some(run => run.engine === "local_test") && <span>{t("agentPipeline.settings.planTest")}</span>}
      </small>}
    </nav>}
    <header className="pipeline-summary">
      <div>
        {onBack && task && <h2>{task.title}</h2>}
        <div role="status" className="pipeline-status">
          <h3 data-tone={progress.tone}>
            <ActionIcon name={progress.tone === "success" ? "check" : progress.tone === "danger" ? "error" : progress.tone === "active" ? "play" : "history"} />
            {status}
          </h3>
          {subtitle && <span>{subtitle}</span>}
        </div>
      </div>
      <div className="agents-task-actions">
        {submission && canPause && <Button variant="danger" disabled={actions.isPending}
          onClick={() => setConfirmation({ scope, action: "stop" })}><ActionIcon name="stop" />{t("agentPipeline.l4.stop")}</Button>}
        {submission && canPause && <Button variant={submission.paused ? "primary" : "secondary"}
          title={t(submission.paused ? "agentPipeline.next.paused" : "agentPipeline.pauseHint")}
          disabled={actions.isPending} onClick={() => actions.mutate({
            kind: "pause", planId: submission.planId, planVersion: submission.planVersion, paused: !submission.paused,
          })}>
          <ActionIcon name={submission.paused ? "play" : "pause"} />
          {t(submission.paused ? "agentPipeline.unpause" : "agentPipeline.pause")}
        </Button>}
        {planApprovalPending && onOpenPlan ? <Button variant="primary" onClick={onOpenPlan}>
          <ActionIcon name="report" />{t("agentPipeline.detail.plan")}
        </Button> : showDraft ? <Button variant="primary" busy={openDraft.isPending} onClick={() => openDraft.mutate()}>
          {t("activeTask.publishPr")}
        </Button> : openOutput && !humanQuestion && !planApprovalPending ?
          <Button variant="primary" onClick={openOutput}><ActionIcon name="terminal" />{t("agentPipeline.detail.output")}</Button>
          : canOpenChanges && <Button variant={startAvailable && onStart ? "secondary" : "primary"} onClick={() => onOpenChanges(path)}>
            <ActionIcon name="diff" />{t(dirty ? "agentPipeline.detail.local" : "activeTask.openChanges")}
          </Button>}
        {startAvailable && onStart && <Button variant="primary" busy={start.isPending}
          onClick={() => submission && pipeline.data?.policy
            ? setConfirmation({ scope, action: "replan", revision: pipeline.data.policy.revision })
            : start.mutate({ previousPlan: blockedPlan?.id ?? submission?.planId })}>
          {t(start.isPending ? "agentPipeline.preparing" : submission && pipeline.data?.policy ? "agentPipeline.l4.replan" : blockedPlan || submission ? "agentPipeline.revise" : "agentPipeline.start")}
        </Button>}
        {startAvailable && !onStart && startBlockedReason && <p>{startBlockedReason}</p>}
      </div>
    </header>
    {evidence && evidence.goalVerified != null && <section className="pipeline-outcomes" aria-label={t("agentPipeline.settings.verification")}>
      <div><small>{t("taskEvidence.goal")}</small><strong>{t(evidence.goalVerified ? "agentPipeline.l4.reviewed" : "agentPipeline.l4.pending")}</strong></div>
      <div><small>{t("agentPipeline.l4.health")}</small><strong>{t(`agentPipeline.l4.${diagnosis?.classification ?? evidence.projectStatus ?? "unknown"}`)}</strong></div>
      <div><small>{t("agentPipeline.l4.delivery")}</small><strong>{verified ? status : t("agentPipeline.l4.locked")}</strong></div>
      {onRelatedTask && projectCheck && diagnosis?.classification === "existing" && !stopped && <>
        <Button size="small" variant="secondary" onClick={() => setRepairRun(projectCheck.id)}>
          {t("agentPipeline.l4.repairTask")}
        </Button>
        {repairRun === projectCheck.id && <NewPipelineTaskSheet repoKey={repoKey} canPlan={!!onStart}
          related={{ taskId, runId: projectCheck.id, title: task?.title ?? taskId }}
          onDismiss={() => setRepairRun(undefined)}
          onCreate={(created, shouldStart) => { setRepairRun(undefined); onRelatedTask(created, shouldStart); }} />}
      </>}
      <details><summary>{t("agentPipeline.l4.usage", { starts: evidence.starts ?? 0, rounds: correction, budget: evidence.budget ?? 2 })}</summary>
        <p>{t("agentPipeline.l4.snapshot")} · {evidence.autonomy} · {evidence.policy ? t(`agentPipeline.l4.${evidence.policy.rollout}`) : t("agentPipeline.l4.unknown")} · v{evidence.policy?.revision ?? "—"}</p>
        <code>{evidence.testCommand ? JSON.stringify([evidence.testCommand.program, ...evidence.testCommand.args]) : t("agentPipeline.l4.unconfigured")}</code>
      </details>
    </section>}
    {submission && confirmation?.scope === scope && <ModalSurface
      label={t(confirmation.action === "stop" ? "agentPipeline.l4.stop" : "agentPipeline.l4.replan")} onDismiss={() => setConfirmation(undefined)}>
      <div className="ds-surface agents-task-dialog agents-task-form">
        <h2>{t(confirmation.action === "stop" ? "agentPipeline.l4.stop" : "agentPipeline.l4.replan")}</h2>
        <strong>{task?.title}</strong>
        {confirmation.action === "stop" ? <p>{t("agentPipeline.l4.stopHint")}</p> : <>
          <p>{t("agentPipeline.l4.snapshot")} · {evidence?.autonomy ?? plan?.autonomyLevel ?? "—"} · {evidence?.policy && t(`agentPipeline.l4.${evidence.policy.rollout}`)} · v{evidence?.policy?.revision ?? "—"}</p>
          <code>{evidence?.testCommand ? JSON.stringify(evidence.testCommand) : t("agentPipeline.l4.unknown")}</code>
          <p>{t("agentPipeline.l4.current")} · {task?.options?.confirmEach ? "L1" : pipeline.data?.policy?.autonomy ?? t("agentPipeline.l4.inherited")} · {pipeline.data?.policy && t(`agentPipeline.l4.${pipeline.data.policy.rollout}`)} · v{pipeline.data?.policy?.revision}</p>
          <code>{pipeline.data?.testCommand ? JSON.stringify(pipeline.data.testCommand) : t("agentPipeline.l4.unconfigured")}</code>
          <p>{t("agentPipeline.l4.replanHint")}</p>
          {confirmation.revision !== pipeline.data?.policy?.revision && <p role="alert">{t("agentPipeline.settings.notSaved")}</p>}
        </>}
        <div className="agents-task-actions">
          <Button data-modal-focus onClick={() => setConfirmation(undefined)}>{t("agentPipeline.l4.back")}</Button>
          {confirmation.action === "stop" ? <Button variant="danger" disabled={actions.isPending || !canPause} onClick={() => {
            setConfirmation(undefined);
            actions.mutate({ kind: "cancel_task", planId: submission.planId, planVersion: submission.planVersion });
          }}>{t("agentPipeline.l4.stop")}</Button> : <Button variant="primary"
            disabled={!startAvailable || confirmation.revision !== pipeline.data?.policy?.revision} onClick={() => {
              setConfirmation(undefined);
              start.mutate({ previousPlan: blockedPlan?.id ?? submission.planId });
            }}>{t("agentPipeline.l4.replan")}</Button>}
        </div>
      </div>
    </ModalSurface>}
    {cancelTarget && <ModalSurface label={t("agentPipeline.confirmCancel")} onDismiss={() => setCancelId(undefined)}>
      <div className="ds-surface agents-task-dialog agents-task-form">
        <h2>{t("agentPipeline.confirmCancel")}</h2>
        <strong>{titleOf(cancelTarget)}</strong>
        <p>{t("agentPipeline.cancelHint")}</p>
        <div className="agents-task-actions">
          <Button data-modal-focus onClick={() => setCancelId(undefined)}>{t("agentPipeline.keep")}</Button>
          <Button variant="danger" disabled={actions.isPending} onClick={() => {
            setCancelId(undefined);
            actions.mutate({ kind: "cancel", runId: cancelTarget.id });
          }}>
            <ActionIcon name="stop" />{t("agentPipeline.cancel")}
          </Button>
        </div>
      </div>
    </ModalSurface>}
    {planningError && <p role="alert">{planningError}</p>}
    {blockedPlan?.preflightIssues?.length ? <ul>
      {blockedPlan.preflightIssues.map((issue, index) =>
        <li key={`${issue.stepId ?? ""}:${issue.reason}:${index}`}>{t(`agentsWorkspace.evidence.preflight.${issue.reason}`)}</li>)}
    </ul> : null}
    {issue && <p role="alert">
      {t(`agentPipeline.issue.${issue}`)}
      <Button size="small" busy={handoff.isFetching} onClick={() => void handoff.refetch()}>
        {t("agentPipeline.board.tryAgain")}
      </Button>
    </p>}
    {(pipeline.isError || handoff.isError) && <p role="alert">
      {t(pipeline.isError ? "agentPipeline.loadFailed" : "agentPipeline.board.evidenceUnavailable")}
      <Button size="small" busy={pipeline.isFetching || handoff.isFetching}
        onClick={() => void (pipeline.isError ? pipeline : handoff).refetch()}>{t("agentPipeline.board.tryAgain")}</Button>
    </p>}
    {start.isError && !handoff.isError && <p role="alert">{String(start.error)}</p>}
    {actions.isSuccess && !actions.data && <p role="status">{t("agentPipeline.stepChanged")}</p>}
    {actions.isError && <p role="alert">{String(actions.error)}</p>}
    {recovery.isError && <p role="alert">{String(recovery.error)}</p>}
    {openDraft.isError && <p role="alert">{String(openDraft.error)}</p>}
    {decisionPanel}
    <div className="pipeline-detail-layout">
      <PipelineDetail key={scope} scope={scope}
        runs={latestRuns} allRuns={runs} evidence={evidence} history={history} verification={verification}
        savedView={savedView} onViewChange={onViewChange} renderRun={renderRun} titleOf={titleOf} />
      {onBack && task && <PipelineRequirements task={task} path={path} evidence={evidence} onOpenCodeDiff={onOpenCodeDiff} />}
    </div>
    {task?.externalRef?.linkedPrNumber &&
      <PipelinePullRequest task={task} offline={offline} packaging={packaging}
        verification={evidence?.phase === "ready_for_pr" && !handoff.isError && !planning && !start.isPending && !planApprovalPending
          ? { projectPath, planId: evidence.planId, planVersion: evidence.planVersion, headSha: evidence.headSha } : null}
        onRework={submission && onStart && !start.isPending ? ci => start.mutate({ previousPlan: submission.planId, ci }) : undefined} />}
  </section>;
}
