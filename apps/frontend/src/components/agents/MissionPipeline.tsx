import { useContext, useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ModalSurface } from "../../design-system/ModalSurface";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { unsupportedCodexChatGPTModel } from "../../platform/agent-models";
import type { AutonomyLevel, OrchestratorPlan } from "../../platform/agent-cli-driver";
import {
  getAgentPipelineHandoff, inspectAgentPipelineRecovery, pipelineRunDisplayState, readPipelineResult, updateAgentPipeline,
  type PipelineAction, type PipelineCiFailure, type PipelineDraftPrProof, type PipelineHandoff,
  type PipelineRun,
} from "../../platform/agent-pipeline";
import { verifyAgentPrReadiness } from "../../platform/delivery-evidence";
import { DeliveryEvidencePanel } from "./DeliveryEvidencePanel";
import type { LocalAgentSession } from "../../platform/local-agent-sessions";
import { ActionIcon } from "../ActionIcon";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { DocsContext, useDocLinks } from "../docs/handoff";
import { validateTraceReference } from "./lead-trace-links";
import { PipelineDetail, PipelineRequirements, type DetailView } from "./PipelineDetail";
import { PipelineReplanSheet } from "./PipelineReplanSheet";
import type { PipelineTeamChoices } from "./PipelineAssignments";
import { NewPipelineTaskSheet } from "./NewPipelineTaskSheet";
import { PipelineConversationButton } from "./PipelineConversationButton";
import { PipelinePullRequest } from "./PipelinePullRequest";
import { canEditPipelineRevision, checkoutIssue, matchesPipelineSubmission, currentPipelineRuns, orderedPipelineRuns, pipelineDetailScope, pipelineProgress, reviewChangesRequested, reviewFinding } from "./pipeline-progress";
import type { PipelineRevision } from "./task-acceptance";
import { TaskAcceptance } from "./TaskAcceptance";
import { PipelineStepDocuments } from "./PipelineStepDocuments";
import { pipelineLoadFailed, type useProjectPipeline } from "./use-project-pipeline";
import { PipelineRecoveryReview } from "./PipelineRecoveryReview";
import { LeadRecoveryStrip } from "./LeadRecoveryStrip";
import {
  buildParentRepoOrDirtyScenario,
  classifyPipelineBlockingError,
} from "./lead-error-recovery";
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
  onStart?: (previousPlan?: string, handoff?: PipelineHandoff | null, ci?: PipelineCiFailure, note?: string, revision?: PipelineRevision) => Promise<void>;
  onOpenDraftPr?: (proof: PipelineDraftPrProof) => void;
  onOpenConversation?: (session: LocalAgentSession) => void;
  planApprovalPending?: boolean;
  humanQuestion?: boolean;
  decisionPanel?: ReactNode;
  planning?: boolean;
  planningError?: string;
  startBlockedReason?: string;
  task?: AgentTaskRecord;
  teamChoices?: PipelineTeamChoices;
  taskLevel?: AutonomyLevel;
  verification?: ReactNode;
  onBack?: () => void;
  onOpenPlan?: () => void;
  onRelatedTask?: (task: AgentTaskRecord, start: boolean) => void;
  outputFor?: (runId?: string) => (() => void) | undefined;
  onOpenChanges?: (path: string) => void;
  onOpenCodeDiff?: (path: string, view: "local" | "branch") => void;
  onOpenTestSettings?: () => void;
  onOpenModelSettings?: () => void;
  onRedetectTools?: () => void;
  initialReplanNonce?: number;
  onConsumeReplan?: (nonce: number) => void;
  savedView?: DetailView;
  onViewChange?: (view: DetailView) => void;
  offline?: boolean;
}

export function MissionPipeline({
  pipeline, projectPath, repoKey, taskId, activePlan, onStart, onOpenDraftPr, onOpenConversation, task, teamChoices, taskLevel, offline = false,
  planApprovalPending, humanQuestion, decisionPanel, planning, planningError, startBlockedReason, verification,
  onBack, onRelatedTask, onOpenChanges, outputFor, onOpenPlan, onOpenCodeDiff,
  onOpenTestSettings, onOpenModelSettings, onRedetectTools, initialReplanNonce, onConsumeReplan,
  savedView, onViewChange,
}: MissionPipelineProps) {
  const { t } = useI18n();
  const docsBridge = useContext(DocsContext);
  const docLinks = useDocLinks(docsBridge?.repo === repoKey);
  const queryClient = useQueryClient();
  const [confirmation, setConfirmation] = useState<{ scope: string; action: "stop" } | { scope: string; action: "replan"; settings: string }>();
  const [consumedReplanNonce, setConsumedReplanNonce] = useState<number>();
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
  const submission = pipeline.data?.plans.find(plan => plan.taskId === taskId);
  const handoff = useQuery({
    queryKey: handoffKey,
    queryFn: () => getAgentPipelineHandoff(projectPath, repoKey, taskId),
    enabled: Boolean(submission), networkMode: "always", retry: false, refetchInterval: 5_000,
  });
  const pipelineFailed = pipelineLoadFailed(pipeline);
  const handoffFailed = !!submission && pipelineLoadFailed(handoff);
  const reload = useMutation({
    mutationFn: async (target: "pipeline" | "handoff") => {
      await (target === "pipeline" ? pipeline : handoff).refetch({ cancelRefetch: false });
    },
    networkMode: "always",
  });
  const projectRuns = pipeline.data?.runs ?? [];
  const runs = projectRuns.filter(run => run.planId === submission?.planId
    && run.planVersion === submission.planVersion);
  const current = currentPipelineRuns(runs);
  const matchesSubmission = (value: PipelineHandoff) => matchesPipelineSubmission(submission, current, value);
  const issue = !handoffFailed && handoff.data && handoff.data.planId === submission?.planId
    && handoff.data.planVersion === submission.planVersion ? checkoutIssue(handoff.data) : null;
  const settings = JSON.stringify([task?.revision, task?.options?.collaboration, taskLevel, pipeline.data?.policy, pipeline.data?.testCommand]);
  const scope = pipelineDetailScope(repoKey, taskId, submission);
  const start = useMutation({
    mutationFn: async ({ previousPlan, ci, note, revision }: { previousPlan?: string; ci?: PipelineCiFailure; note?: string; revision?: PipelineRevision }) => {
      const evidence = previousPlan && previousPlan === submission?.planId
        ? (await handoff.refetch({ throwOnError: true })).data : null;
      if (previousPlan && previousPlan === submission?.planId && (!evidence || checkoutIssue(evidence) || !matchesSubmission(evidence))) throw new Error(t("agentPipeline.publishStale"));
      if (ci && (evidence?.headSha !== ci.headSha || evidence.phase !== "ready_for_pr")) {
        throw new Error(t("agentPipeline.publishStale"));
      }
      if (revision) await onStart?.(previousPlan, evidence, ci, note, revision);
      else await onStart?.(previousPlan, evidence, ci, note);
    },
    networkMode: "always",
  });
  const openDraft = useMutation({
    mutationFn: async () => {
      const current = await getAgentPipelineHandoff(projectPath, repoKey, taskId);
      if (current?.phase !== "ready_for_pr" || !current.branch || !current.headSha
        || !current.verdict || !current.verdict.canCreatePr || current.verdict.legacyRecordNeedsReverification
        || !matchesSubmission(current) || current.branch !== handoff.data?.branch
        || current.headSha !== handoff.data?.headSha || current.checkout.fingerprint !== handoff.data.checkout.fingerprint) {
        throw new Error(t("agentPipeline.publishStale"));
      }
      const prGate = await verifyAgentPrReadiness(
        projectPath,
        repoKey,
        taskId,
        current.headSha,
        current.checkout.fingerprint,
      );
      if (!prGate.allowed) {
        throw new Error(prGate.blockingReasons[0] || t("agentPipeline.publishStale"));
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
  const matched = !handoffFailed && !pipelineFailed && handoff.data && matchesSubmission(handoff.data) ? handoff.data : null;
  const evidence = matched && task && matched.taskRevision != null && task.revision !== matched.taskRevision
    ? { ...matched, phase: "stale" as const, goalVerified: false, projectStatus: "unknown" as const } : matched;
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
  const exhausted = history.some(event => event.kind === "rework_exhausted" && latestRuns.some(run => run.id === event.runId));
  const stalled = history.some(event => event.kind === "rework_stalled" && latestRuns.some(run => run.id === event.runId));
  const correcting = correction > 0 && latestRuns.some(run => canCancelStep(run) && run.writes && run.engine !== "local_test" && run.attempt > 1);
  const canRevise = Boolean(blockedPlan || evidence?.phase === "stale" || evidence?.phase === "blocked" || latestRuns.some(run => ["failed", "blocked", "cancelled"].includes(run.state) || run.recoveredAtMs))
    && !latestRuns.some(run => ["claimed", "running"].includes(run.state)
      || (run.state === "interrupted" && !run.recoveredAtMs));
  const progress = pipelineProgress({
    submission, runs: latestRuns, handoff: evidence, planning: planning || start.isPending,
    planApproval: planApprovalPending, humanQuestion, linkedPr: Boolean(task?.externalRef?.linkedPrNumber),
    planningBlocked: Boolean(blockedPlan || (!submission && planningError)),
    done: task?.stage === "done", loading: pipeline.isPending && !pipelineFailed, unavailable: pipelineFailed && !pipeline.data,
    testConfigured: Boolean(pipeline.data?.testCommand), reworkCount: correction,
  });
  const verdictPassed = Boolean(
    evidence?.verdict
      && evidence.verdict.overallStatus === "passed"
      && !evidence.verdict.legacyRecordNeedsReverification,
  );
  const verified = verdictPassed && (progress.status === "verified" || progress.status === "draft");
  const dirty = evidence?.checkout.dirtyFiles.length ?? 0;
  const path = submission?.worktreePath ?? task?.deviceWorktreePath;
  const showDraft = verdictPassed && Boolean(evidence?.verdict?.canCreatePr) && progress.status === "draft" && onOpenDraftPr && !offline && !planning && !start.isPending;
  const active = latestRuns.find(run => run.state === "running" || run.state === "claimed");
  const openOutput = planning ? outputFor?.() : active && outputFor?.(active.id);
  const rejectedReview = progress.status === "rework" && latestRuns.some(run =>
    reviewChangesRequested(run, evidence?.steps.find(step => step.runId === run.id)?.verdict));
  const failedTest = progress.status === "rework" && latestRuns.some(run => run.engine === "local_test" && run.state === "failed");
  const projectCheck = latestRuns.find(run => run.stepId === "project-tests");
  const diagnosis = projectCheck && readPipelineResult(projectCheck)?.verification;
  const status = stopped ? t("agentPipeline.l4.stopped") : active?.stepId === "project-baseline" ? t("agentPipeline.l4.baseline")
    : active && (active.stepId === "nodal-dependencies" || active.stepId === "nodal-replan") ? titleOf(active)
    : correcting && !submission?.paused ? t("agentPipeline.correcting", { count: correction })
    : failedTest ? t("agentPipeline.detail.testFailed")
    : progress.status === "checking" && active?.engine === "local_test" ? t("agentPipeline.detail.testing")
    : verified && !showDraft ? t("agentPipeline.progress.verified") : t(`agentPipeline.progress.${progress.status}`);
  const subtitle = stopped ? t("agentPipeline.l4.stoppedHint") : submission?.paused && canPause ? t("agentPipeline.pauseHint")
    : correcting ? t("agentPipeline.correctionHint")
    : !active && diagnosis?.classification === "existing" ? t("agentPipeline.l4.existingHint")
    : projectCheck?.state === "blocked" && diagnosis ? t(`agentPipeline.l4.${diagnosis.classification}`)
    : exhausted ? t("lead.repairLimit")
    : stalled ? t("agentPipeline.l4.stalled")
    : rejectedReview && evidence?.policy && evidence.policy.rollout !== "auto" ? t("agentPipeline.review.manual")
    : rejectedReview ? t("agentPipeline.review.next")
    : evidence?.verdict && evidence.verdict.overallStatus !== "passed" && evidence.verdict.blockingReasons[0]
      ? evidence.verdict.blockingReasons[0]
    : verified ? (dirty ? t("agentPipeline.detail.dirty", { count: dirty }) : t("agentPipeline.detail.clean"))
    : progress.status === "results" ? t("agentPipeline.detail.pending")
    : progress.status === "checking" && active?.engine === "local_test" ? null
    : progress.status === "building" || progress.status === "checking" ? (active ? titleOf(active) : null)
    : t(`agentPipeline.next.${progress.status}`);
  const startAvailable = !issue && !planApprovalPending && !humanQuestion && !planning && (!submission || canRevise) && !(submission?.paused && canPause)
    && !pipeline.isPending && !pipelineFailed && task?.stage !== "done";

  const draft = !submission && startAvailable && !!task && !!onStart;
  const editable = draft || Boolean(task && onStart && submission && evidence && (!blockedPlan || blockedPlan.id === submission.planId) && !issue && !humanQuestion
    && !planning && !planApprovalPending && task.stage !== "done" && !start.isPending
    && canEditPipelineRevision(latestRuns, plan));

  if (
    initialReplanNonce !== undefined &&
    initialReplanNonce !== consumedReplanNonce &&
    (submission || draft) &&
    editable
  ) {
    setConsumedReplanNonce(initialReplanNonce);
    setConfirmation({ scope, action: "replan", settings });
  }
  useEffect(() => {
    if (initialReplanNonce !== undefined && consumedReplanNonce === initialReplanNonce) {
      onConsumeReplan?.(initialReplanNonce);
    }
  }, [consumedReplanNonce, initialReplanNonce, onConsumeReplan]);

  const linkedDocSource = task
    ? docLinks.data?.sources.find(
        (item) =>
          item.repo === task.repoKey &&
          item.task === task.id &&
          item.revision <= task.revision &&
          validateTraceReference({
            currentRepoKey: docsBridge?.repo,
            targetRepoKey: item.repo,
            sourceTaskId: item.task,
            currentTaskId: task.id,
            sourceRevision: item.revision,
            currentTaskRevision: task.revision,
          }).canNavigate,
      )
    : undefined;
  const openLinkedDocsSource =
    linkedDocSource && docsBridge && task
      ? () =>
          docsBridge.openDocs(linkedDocSource, {
            repo: linkedDocSource.repo,
            taskId: task.id,
            revision: task.revision,
            title: task.title,
          })
      : undefined;

  const currentRunIds = new Set(latestRuns.map(run => run.id));

  function titleOf(run: PipelineRun) {
    if (run.stepId === "nodal-dependencies") return t("agentPipeline.l4.dependencies");
    if (run.stepId === "nodal-replan") return t("agentPipeline.l4.correctionPlan");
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
    const rejected = reviewChangesRequested(run, proof?.verdict);
    const finding = rejected ? reviewFinding(proof?.detail) : undefined;
    const output = outputFor?.(run.id);
    const result = readPipelineResult(run);
    const error = typeof result?.error === "string" ? result.error.replace(/^[a-z_]+::/, "") : undefined;
    const unsupportedModel = run.engine === "codex" && unsupportedCodexChatGPTModel(error);
    const providerFailure = result?.providerFailure;
    const current = currentRunIds.has(run.id);
    const cancellable = current && canCancelStep(run);
    const decision = current && run.state === "awaiting_approval" ? run.decisionId : null;
    const interrupted = current && run.state === "interrupted" && !run.recoveredAtMs;
    const cancelled = run.state === "cancelled";
    const restartable = !stopped && current && cancelled && run.cancelRequested && run.recoveredAtMs == null && task?.stage !== "done"
      && !task?.isWorktreeSnapshot && task?.interactionMode !== "review" && !planApprovalPending && !humanQuestion;
    return <div className="pipeline-step-content">
      {run.engine !== "local_test" && !["nodal-dependencies", "nodal-replan"].includes(run.stepId) && proof && proof.title !== titleOf(run) && <strong>{proof.title}</strong>}
      {step && run.engine !== "local_test" && step.goal !== step.title && <p>{step.goal}</p>}
      {!rejected && result?.verification && <p>{t(`agentPipeline.l4.${result.verification.classification}`)}
        {result.verification.count != null && <> · {t("agentPipeline.l4.samples", { count: result.verification.count, failed: result.verification.failed ?? 0 })}</>}
      </p>}
      {proof?.exitCode != null && <small>{t("agentPipeline.testExitCode", { code: proof.exitCode })}</small>}
      {rejected ? <p className="pipeline-review-finding">{finding ?? t("agentPipeline.review.fallback")}</p>
        : proof?.verdict && <small>{proof.verdict}</small>}
      {!cancelled && !rejected && !result?.artifactId && proof?.detail && proof.detail !== error
        && proof.detail !== result?.error && <pre>{proof.detail}</pre>}
      {!step && !proof && !rejected && <p>{t(`agentPipeline.engine.${run.engine}`)} · {t(`agentPipeline.state.${pipelineRunDisplayState(run)}`)}</p>}
      {unsupportedModel ? <>
        <p>{t("agentPipeline.providerFailure.model_unavailable")}</p>
        <small>{t("agentPipeline.codexModelUnavailable", { model: unsupportedModel })}</small>
      </> : (providerFailure === "rate_limit" || providerFailure === "connection" || providerFailure === "model_unavailable") && <>
        <p>{t(`agentPipeline.providerFailure.${providerFailure}`)}</p>
        <small>{t(`agentPipeline.retryAdvice.${providerFailure}`)}</small>
      </>}
      {!cancelled && !unsupportedModel && error && <p>{error}</p>}
      {typeof result?.recoveryReason === "string" && <p>{result.recoveryReason}</p>}
      <PipelineStepDocuments key={run.id} run={run} title={titleOf(run)} context={result?.context}
        report={(!cancelled || !current) && submission && typeof result?.artifactId === "string"
          ? { artifactId: result.artifactId, worktreePath: submission.worktreePath } : undefined} />
      {(output || cancellable) && <div className="pipeline-step-actions">
        {output && <Button size="small" variant="ghost" onClick={output}>
          <ActionIcon name="terminal" />{t("agentPipeline.detail.output")}
        </Button>}
        {cancellable &&
          <Button className="pipeline-step-cancel" size="small" variant="danger" disabled={actions.isPending} onClick={() => setCancelId(run.id)}>
            <ActionIcon name="stop" />{t("agentPipeline.cancel")}
          </Button>}
      </div>}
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
      {restartable && <>
        <small>{t(submission?.paused ? "agentPipeline.restartPaused" : "agentPipeline.restartHint")}</small>
        <Button size="small" variant="primary" disabled={actions.isPending || !!issue || start.isPending}
          onClick={() => actions.mutate({ kind: "restart", runId: run.id })}>
          <ActionIcon name="refresh" />{t("agentPipeline.restart")}
        </Button>
      </>}
      {interrupted && <PipelineRecoveryReview key={`recovery-${run.id}`} title={titleOf(run)} runId={run.id}
        projectPath={projectPath} repoKey={repoKey} busy={actions.isPending}
        onViewChanges={path && onOpenCodeDiff ? () => onOpenCodeDiff(path, "local") : undefined}
        onConfirm={preview => actions.mutateAsync({
          kind: "recover", runId: run.id, fingerprint: preview.workspace.fingerprint, retry: !preview.requiresReapproval,
        })} />}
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
            <ActionIcon name={progress.tone === "success" ? "check" : progress.tone === "danger" ? "error" : rejectedReview ? "warning" : progress.tone === "active" ? "play" : "history"} />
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
        {draft && teamChoices && (task.options?.collaboration || teamChoices.engines.length > 0) &&
          <Button disabled={start.isPending} onClick={() => setConfirmation({ scope, action: "replan", settings })}>
            {t("agentPipeline.pair.configure")}
          </Button>}
        {startAvailable && onStart && <Button variant="primary" busy={start.isPending}
          onClick={() => submission
            ? setConfirmation({ scope, action: "replan", settings })
            : start.mutate({ previousPlan: blockedPlan?.id })}>
          {t(start.isPending ? "agentPipeline.preparing" : rejectedReview ? "agentPipeline.review.replan" : submission && pipeline.data?.policy ? "agentPipeline.l4.replan" : blockedPlan || submission ? "agentPipeline.revise" : "agentPipeline.start")}
        </Button>}
        {startAvailable && !onStart && startBlockedReason && <p>{startBlockedReason}</p>}
      </div>
    </header>
    {evidence && evidence.goalVerified != null && <section className="pipeline-outcomes" aria-label={t("agentPipeline.settings.verification")}>
      <div><small>{t("taskEvidence.goal")}</small><strong>{evidence.verdict ? t(`deliveryEvidence.status.${evidence.verdict.overallStatus}`) : t("agentPipeline.l4.pending")}</strong></div>
      <div><small>{t("agentPipeline.l4.health")}</small><strong>{t(`agentPipeline.l4.${evidence.phase === "stale" || evidence.verdict?.overallStatus === "expired" ? "unknown" : diagnosis?.classification ?? evidence.projectStatus ?? "unknown"}`)}</strong></div>
      <div><small>{t("agentPipeline.l4.delivery")}</small><strong>{verified ? status : t("agentPipeline.l4.locked")}</strong></div>
      {onRelatedTask && projectCheck && diagnosis?.classification === "existing" && !stopped && <>
        <Button size="small" variant="secondary" onClick={() => setRepairRun(projectCheck.id)}>
          {t("agentPipeline.l4.repairTask")}
        </Button>
        {repairRun === projectCheck.id && <NewPipelineTaskSheet teamChoices={teamChoices} repoKey={repoKey} autoRework={pipeline.data?.policy?.rollout === "auto"}
          ceiling={pipeline.data?.policy?.autonomy} canPlan={!!onStart}
          related={{ taskId, runId: projectCheck.id, title: task?.title ?? taskId }}
          onDismiss={() => setRepairRun(undefined)}
          onCreate={(created, shouldStart) => { setRepairRun(undefined); onRelatedTask(created, shouldStart); }} />}
      </>}
      <details><summary>{t("agentPipeline.l4.usage", { starts: evidence.starts ?? 0, rounds: correction })}</summary>
        <p>{t("agentPipeline.l4.snapshot")} · {evidence.autonomy} · {evidence.policy ? t(`agentPipeline.l4.${evidence.policy.rollout}`) : t("agentPipeline.l4.unknown")} · v{evidence.policy?.revision ?? "—"}</p>
        <code>{evidence.testCommand ? JSON.stringify([evidence.testCommand.program, ...evidence.testCommand.args]) : t("agentPipeline.l4.unconfigured")}</code>
      </details>
    </section>}
    {(submission || draft) && confirmation?.scope === scope && confirmation.action === "replan" &&
      <PipelineReplanSheet initial={draft} teamChoices={teamChoices} collaboration={task?.options?.collaboration}
        editOnly={!startAvailable} key={scope + ":" + task?.revision} requirements={editable ? task : undefined} title={task?.title} level={taskLevel ?? pipeline.data?.policy?.autonomy} project={pipeline.data} evidence={evidence}
        previousLevel={plan?.autonomyLevel} changed={confirmation.settings !== settings}
        onReviewSettings={() => setConfirmation({ ...confirmation, settings })}
        disabled={(!startAvailable && !editable) || start.isPending} onDismiss={() => setConfirmation(undefined)}
        onConfirm={(note, revision) => {
          setConfirmation(undefined);
          start.mutate({ previousPlan: blockedPlan?.id ?? submission?.planId, note, revision });
        }} />}
    {submission && confirmation?.scope === scope && confirmation.action === "stop" && <ModalSurface
      label={t("agentPipeline.l4.stop")} onDismiss={() => setConfirmation(undefined)}>
      <div className="ds-surface agents-task-dialog agents-task-form">
        <h2>{t("agentPipeline.l4.stop")}</h2>
        <strong>{task?.title}</strong>
        <p>{t("agentPipeline.l4.stopHint")}</p>
        <div className="agents-task-actions">
          <Button data-modal-focus onClick={() => setConfirmation(undefined)}>{t("agentPipeline.l4.back")}</Button>
          <Button variant="danger" disabled={actions.isPending || !canPause} onClick={() => {
            setConfirmation(undefined);
            actions.mutate({ kind: "cancel_task", planId: submission.planId, planVersion: submission.planVersion });
          }}>{t("agentPipeline.l4.stop")}</Button>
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
    {planningError && (() => {
      const classified = classifyPipelineBlockingError(planningError);
      if (!classified) return null;
      const sourceConflictDetail =
        classified.category === "revision_conflict" && linkedDocSource && task
          ? t("leadUx.recovery.sourceConflictDetail", {
              path: linkedDocSource.path,
              sourceVersion: linkedDocSource.version,
              sourceRevision: linkedDocSource.revision,
              taskRevision: task.revision,
            })
          : undefined;
      return (
        <LeadRecoveryStrip
          compact
          scenario={{ ...classified, detail: sourceConflictDetail }}
          handlers={{
            onOpenGitStatus: path && onOpenCodeDiff ? () => onOpenCodeDiff(path, "local") : path && onOpenChanges ? () => onOpenChanges(path) : undefined,
            onCheckConnections: onOpenModelSettings,
            onRetryCheck: onRedetectTools,
            onReviewAlternativeAssignment: editable ? () => setConfirmation({ scope, settings, action: "replan" }) : undefined,
            onCompareDiff: openLinkedDocsSource,
            onUpdatePlan: editable ? () => setConfirmation({ scope, settings, action: "replan" }) : undefined,
            onOpenTestSettings,
            onInspectReport: onViewChange
              ? () => onViewChange({ ...(savedView ?? { scope, tab: "verification", expanded: {} }), scope, tab: "verification" })
              : undefined,
            onReverify: submission ? () => reload.mutate("handoff") : undefined,
            onInspectCheckoutDiff: path && onOpenCodeDiff ? () => onOpenCodeDiff(path, "local") : path && onOpenChanges ? () => onOpenChanges(path) : undefined,
            onReplan: editable ? () => setConfirmation({ scope, settings, action: "replan" }) : undefined,
          }}
        />
      );
    })()}
    {blockedPlan?.preflightIssues?.length ? <ul>
      {blockedPlan.preflightIssues.map((issue, index) =>
        <li key={`${issue.stepId ?? ""}:${issue.reason}:${index}`}>{t(`agentsWorkspace.evidence.preflight.${issue.reason}`)}</li>)}
    </ul> : null}
    {issue && <>
      <p role="alert">
        {t(`agentPipeline.issue.${issue}`)}
        <Button size="small" busy={reload.isPending} onClick={() => reload.mutate("handoff")}>
          {t("agentPipeline.board.tryAgain")}
        </Button>
      </p>
      <LeadRecoveryStrip
        compact
        scenario={buildParentRepoOrDirtyScenario({
          issue: t(`agentPipeline.issue.${issue}`),
          dirtyFiles: handoff.data?.checkout.dirtyFiles,
        })}
        handlers={{
          onOpenGitStatus: path && onOpenCodeDiff ? () => onOpenCodeDiff(path, "local") : path && onOpenChanges ? () => onOpenChanges(path) : undefined,
        }}
      />
    </>}
    {(pipelineFailed || handoffFailed) && <p role="alert">
      {t(pipelineFailed ? "agentPipeline.loadFailed" : "agentPipeline.board.evidenceUnavailable")}
      <Button size="small" busy={reload.isPending}
        onClick={() => reload.mutate(pipelineFailed ? "pipeline" : "handoff")}>{t("agentPipeline.board.tryAgain")}</Button>
    </p>}
    {start.isError && !handoffFailed && <p role="alert">{String(start.error)}</p>}
    {actions.isSuccess && !actions.data && <p role="status">{t("agentPipeline.stepChanged")}</p>}
    {actions.isError && actions.variables?.kind !== "recover" && <p role="alert">{String(actions.error)}</p>}
    {openDraft.isError && <p role="alert">{String(openDraft.error)}</p>}
    {decisionPanel}
    {!onBack && task && <TaskAcceptance projectPath={projectPath} task={task} showGoal={false} evidence={evidence} runs={latestRuns} />}
    <div className="pipeline-detail-layout">
      <PipelineDetail key={scope} scope={scope} pair={task?.options?.collaboration}
        runs={latestRuns} allRuns={runs} evidence={evidence} history={history}
        verification={<>
          {verification}
          <DeliveryEvidencePanel
            projectPath={projectPath}
            repoKey={repoKey}
            taskId={taskId}
            verdict={evidence?.verdict ?? null}
            buildId={evidence?.checkout.fingerprint ?? null}
            buildDigest={evidence?.checkout.fingerprint ?? null}
            headCommit={evidence?.checkout.headCommit ?? null}
            activeWorktreePath={path ?? null}
            onOpenCodeDiff={onOpenCodeDiff}
            onOpenDocsSource={openLinkedDocsSource}
            onChanged={() => {
              void queryClient.invalidateQueries({ queryKey: key });
              void queryClient.invalidateQueries({ queryKey: handoffKey });
            }}
          />
        </>}
        savedView={savedView} onViewChange={onViewChange} renderRun={renderRun} titleOf={titleOf} />
      {onBack && task && <PipelineRequirements projectPath={projectPath} task={task} runs={latestRuns} path={path} evidence={evidence} onOpenCodeDiff={onOpenCodeDiff}
        onRevise={!startAvailable && editable ? () => setConfirmation({scope, settings, action: "replan"}) : undefined} />}
    </div>
    {task?.externalRef?.linkedPrNumber &&
      <PipelinePullRequest task={task} offline={offline} packaging={packaging}
        verification={evidence?.phase === "ready_for_pr" && !handoffFailed && !planning && !start.isPending && !planApprovalPending
          ? { projectPath, planId: evidence.planId, planVersion: evidence.planVersion, headSha: evidence.headSha } : null}
        onRework={submission && onStart && !start.isPending ? ci => start.mutate({ previousPlan: submission.planId, ci }) : undefined} />}
  </section>;
}
