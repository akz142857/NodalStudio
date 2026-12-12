import { useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { PipelineSettings } from "./PipelineSettings";
import { PipelineConversationButton } from "./PipelineConversationButton";
import { PipelinePullRequest } from "./PipelinePullRequest";
import { currentPipelineRuns, orderedPipelineRuns, pipelineProgress } from "./pipeline-progress";
import { TurnToolActivityBar } from "./TurnToolActivityBar";
import { useProjectPipeline } from "./use-project-pipeline";
import "./pipeline-detail.css";

export interface MissionPipelineProps {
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
  projectPath, repoKey, taskId, activePlan, onStart, onOpenDraftPr, onOpenConversation, task, offline = false,
  planApprovalPending, humanQuestion, decisionPanel, planning, planningError, startBlockedReason, verification,
  onBack, onOpenChanges, outputFor, onOpenPlan, onOpenCodeDiff, savedView, onViewChange,
}: MissionPipelineProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const settingsButton = useRef<HTMLButtonElement>(null);
  const [settings, setSettings] = useState(false);
  const key = ["agent-pipeline", projectPath, repoKey] as const;
  const handoffKey = ["agent-pipeline-handoff", projectPath, repoKey, taskId] as const;
  const pipeline = useProjectPipeline(projectPath, repoKey);
  const actions = useMutation({
    mutationFn: (action: PipelineAction) => updateAgentPipeline(projectPath, repoKey, action),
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
  const start = useMutation({
    mutationFn: async ({ previousPlan, ci }: { previousPlan?: string; ci?: PipelineCiFailure }) => {
      const evidence = previousPlan ? (await handoff.refetch()).data : null;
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
        || current.planId !== submission?.planId || current.planVersion !== submission.planVersion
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
  const projectRuns = pipeline.data?.runs ?? [];
  const runs = projectRuns.filter(run => run.planId === submission?.planId
    && run.planVersion === submission.planVersion);
  const evidence = !handoff.isError && !pipeline.isError && submission && handoff.data?.planId === submission.planId
    && handoff.data.planVersion === submission.planVersion ? handoff.data : null;
  const plan = activePlan && activePlan.id === submission?.planId && activePlan.version === submission.planVersion ? activePlan : null;
  const latestRuns = orderedPipelineRuns(currentPipelineRuns(runs), plan?.steps ?? [], evidence?.steps);
  const taskPlans = new Set(pipeline.data?.plans.filter(item => item.taskId === taskId).map(item => item.planId));
  const history = pipeline.data?.events.filter(event => taskPlans.has(event.planId)) ?? [];
  const blockedPlan = activePlan?.status === "blocked" && (activePlan.id !== submission?.planId
    || activePlan.version !== submission?.planVersion) ? activePlan : null;
  const canPause = latestRuns.some(run => run.state === "awaiting_approval" || run.state === "queued");
  const canRevise = Boolean(blockedPlan || evidence?.phase === "stale" || latestRuns.some(run => ["failed", "blocked", "cancelled"].includes(run.state) || run.recoveredAtMs))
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
  const status = failedTest ? t("agentPipeline.detail.testFailed")
    : progress.status === "checking" && active?.engine === "local_test" ? t("agentPipeline.detail.testing")
    : verified && !showDraft ? t("agentPipeline.progress.verified") : t(`agentPipeline.progress.${progress.status}`);
  const subtitle = verified ? (dirty ? t("agentPipeline.detail.dirty", { count: dirty }) : t("agentPipeline.detail.clean"))
    : progress.status === "results" ? t("agentPipeline.detail.pending")
    : progress.status === "checking" && active?.engine === "local_test" ? null
    : progress.status === "building" || progress.status === "checking" ? (active ? titleOf(active) : null)
    : t(`agentPipeline.next.${progress.status}`);
  const startAvailable = !planApprovalPending && !humanQuestion && !planning && (!submission || canRevise) && !(submission?.paused && canPause)
    && !pipeline.isPending && !pipeline.isError && task?.stage !== "done";

  const currentRunIds = new Set(latestRuns.map(run => run.id));

  function titleOf(run: PipelineRun) {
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
    const current = currentRunIds.has(run.id);
    const decision = current && run.state === "awaiting_approval" ? run.decisionId : null;
    const interrupted = current && run.state === "interrupted" && !run.recoveredAtMs;
    const preview = recovery.data?.runId === run.id ? recovery.data : null;
    return <div className="pipeline-step-content">
      {run.engine !== "local_test" && proof && proof.title !== titleOf(run) && <strong>{proof.title}</strong>}
      {step && run.engine !== "local_test" && step.goal !== step.title && <p>{step.goal}</p>}
      {proof?.exitCode != null && <small>{t("agentPipeline.testExitCode", { code: proof.exitCode })}</small>}
      {proof?.verdict && <small>{proof.verdict}</small>}
      {proof?.detail && proof.detail !== error && <pre>{proof.detail}</pre>}
      {!step && !proof && <p>{t(`agentPipeline.engine.${run.engine}`)} · {t(`agentPipeline.state.${pipelineRunDisplayState(run)}`)}</p>}
      {(providerFailure === "rate_limit" || providerFailure === "connection") &&
        <p>{t(`agentPipeline.providerFailure.${providerFailure}`)}</p>}
      {error && <p>{error}</p>}
      {typeof result?.recoveryReason === "string" && <p>{result.recoveryReason}</p>}
      {submission && typeof result?.artifactId === "string" &&
        <StepReport run={run} artifactId={result.artifactId} worktreePath={submission.worktreePath} />}
      {output && <Button size="small" variant="ghost" onClick={output}>
        <ActionIcon name="terminal" />{t("agentPipeline.detail.output")}
      </Button>}
      {onOpenConversation && <PipelineConversationButton projectPath={projectPath}
        repoKey={repoKey} run={run} onOpen={onOpenConversation} />}
      {decision && <>
        <Button size="small" variant="primary" disabled={actions.isPending} onClick={() => actions.mutate({ kind: "decide", decisionId: decision, approved: true })}>
          {t("agentPipeline.approve")}
        </Button>
        <Button size="small" variant="ghost" disabled={actions.isPending} onClick={() => actions.mutate({ kind: "decide", decisionId: decision, approved: false })}>
          {t("agentPipeline.decline")}
        </Button>
      </>}
      {current && !run.cancelRequested && ["queued", "claimed", "running"].includes(run.state) &&
        <Button size="small" variant="ghost" disabled={actions.isPending} onClick={() => actions.mutate({ kind: "cancel", runId: run.id })}>
          {t("agentPipeline.cancel")}
        </Button>}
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
  const pause = submission && canPause && !submission.paused && (
    <Button size="small" variant="ghost" disabled={actions.isPending} onClick={() => actions.mutate({
      kind: "pause", planId: submission.planId, planVersion: submission.planVersion, paused: true,
    })}>
      {t("agentPipeline.pause")}
    </Button>
  );
  return <section className="pipeline-task-detail">
    <nav aria-label={t("agentPipeline.board.title")}>
      {onBack && <Button size="small" variant="ghost" onClick={onBack}>
        <ActionIcon name="chevronLeft" />{t("agentPipeline.board.title")}
      </Button>}
      {pipeline.data && <Button ref={settingsButton} size="small" variant="ghost" disabled={actions.isPending} onClick={() => { actions.reset(); setSettings(true); }}>
        <ActionIcon name="settings" />{t("agentPipeline.detail.settings")}
      </Button>}
    </nav>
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
        {planApprovalPending && onOpenPlan ? <Button variant="primary" onClick={onOpenPlan}>
          <ActionIcon name="report" />{t("agentPipeline.detail.plan")}
        </Button> : showDraft ? <Button variant="primary" busy={openDraft.isPending} onClick={() => openDraft.mutate()}>
          {t("activeTask.publishPr")}
        </Button> : submission?.paused && canPause ? <Button variant="primary" busy={actions.isPending} onClick={() => actions.mutate({
          kind: "pause", planId: submission.planId, planVersion: submission.planVersion, paused: false,
        })}>{t("agentPipeline.unpause")}</Button> : openOutput && !humanQuestion && !planApprovalPending ?
          <Button variant="primary" onClick={openOutput}><ActionIcon name="terminal" />{t("agentPipeline.detail.output")}</Button>
          : canOpenChanges && <Button variant={startAvailable && onStart ? "secondary" : "primary"} onClick={() => onOpenChanges(path)}>
            <ActionIcon name="diff" />{t(dirty ? "agentPipeline.detail.local" : "activeTask.openChanges")}
          </Button>}
        {startAvailable && onStart && <Button variant="primary" busy={start.isPending}
          onClick={() => start.mutate({ previousPlan: blockedPlan?.id ?? submission?.planId })}>
          {t(start.isPending ? "agentPipeline.preparing" : blockedPlan || submission ? "agentPipeline.revise" : "agentPipeline.start")}
        </Button>}
        {startAvailable && !onStart && startBlockedReason && <p>{startBlockedReason}</p>}
      </div>
    </header>
    {planningError && <p role="alert">{planningError}</p>}
    {blockedPlan?.preflightIssues?.length ? <ul>
      {blockedPlan.preflightIssues.map((issue, index) =>
        <li key={`${issue.stepId ?? ""}:${issue.reason}:${index}`}>{t(`agentsWorkspace.evidence.preflight.${issue.reason}`)}</li>)}
    </ul> : null}
    {pipeline.isError && <p role="alert">{t("agentPipeline.loadFailed")}</p>}
    {handoff.isError && <p role="alert">{t("agentPipeline.board.evidenceUnavailable")}</p>}
    {start.isError && <p role="alert">{String(start.error)}</p>}
    {actions.isError && !settings && <p role="alert">{String(actions.error)}</p>}
    {recovery.isError && <p role="alert">{String(recovery.error)}</p>}
    {openDraft.isError && <p role="alert">{String(openDraft.error)}</p>}
    {decisionPanel}
    <div className="pipeline-detail-layout">
      <PipelineDetail scope={JSON.stringify([repoKey, taskId, submission?.planId, submission?.planVersion])}
        runs={latestRuns} allRuns={runs} evidence={evidence} history={history} verification={verification}
        savedView={savedView} onViewChange={onViewChange} renderRun={renderRun} titleOf={titleOf} trailing={pause} />
      {onBack && task && <PipelineRequirements task={task} path={path} evidence={evidence} onOpenCodeDiff={onOpenCodeDiff} />}
    </div>
    {task?.externalRef?.linkedPrNumber &&
      <PipelinePullRequest task={task} offline={offline} packaging={packaging}
        verification={evidence?.phase === "ready_for_pr" && !handoff.isError && !planning && !start.isPending && !planApprovalPending
          ? { projectPath, planId: evidence.planId, planVersion: evidence.planVersion, headSha: evidence.headSha } : null}
        onRework={submission && onStart && !start.isPending ? ci => start.mutate({ previousPlan: submission.planId, ci }) : undefined} />}
    {settings && pipeline.data && <PipelineSettings data={pipeline.data} packagingEnabled={Boolean(task?.externalRef)}
      busy={actions.isPending} saved={actions.isSuccess} error={actions.error}
      onSave={action => actions.mutate(action)} onDismiss={() => { setSettings(false); requestAnimationFrame(() => settingsButton.current?.focus()); }} />}
  </section>;
}
