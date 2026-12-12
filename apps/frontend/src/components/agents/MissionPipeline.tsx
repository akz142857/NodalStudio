import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { computeWorkspaceDiffFingerprint, getAgentOrchestratorArtifact, type OrchestratorPlan } from "../../platform/agent-cli-driver";
import {
  getAgentPipelineHandoff, inspectAgentPipelineRecovery, pipelineRunDisplayState, readPipelineResult, updateAgentPipeline,
  type PipelineAction, type PipelineCiFailure, type PipelineDraftPrProof, type PipelineHandoff,
  type PipelineProjectLimits, type PipelineRun,
} from "../../platform/agent-pipeline";
import type { LocalAgentSession } from "../../platform/local-agent-sessions";
import { ActionIcon } from "../ActionIcon";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { PipelineActivity } from "./PipelineActivity";
import { PipelineConversationButton } from "./PipelineConversationButton";
import { PipelinePullRequest } from "./PipelinePullRequest";
import { currentPipelineRuns, pipelineProgress, pipelineStages } from "./pipeline-progress";
import { TurnToolActivityBar } from "./TurnToolActivityBar";
import { useProjectPipeline } from "./use-project-pipeline";

const capacityFields = ["project", "codex", "claude_code", "antigravity"] as const;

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
  taskBrief?: ReactNode;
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
  planApprovalPending, humanQuestion, decisionPanel, planning, planningError, startBlockedReason, taskBrief,
}: MissionPipelineProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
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
      if (current?.phase !== "ready_for_pr" || !current.branch || !current.headSha) {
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
  const limits = pipeline.data?.limits;
  const testCommand = pipeline.data?.testCommand;
  const packaging = pipeline.data?.packaging;
  const projectRuns = pipeline.data?.runs ?? [];
  const runs = projectRuns.filter(run => run.planId === submission?.planId
    && run.planVersion === submission.planVersion);
  const latestRuns = currentPipelineRuns(runs);
  const evidence = handoff.data?.planId === submission?.planId && handoff.data?.planVersion === submission?.planVersion
    ? handoff.data : null;
  const history = pipeline.data?.events.filter(event => event.planId === submission?.planId) ?? [];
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
  const review = evidence?.steps.find(step => step.verdict === "APPROVE");
  const localTest = evidence?.localTestRequired && evidence.steps.find(step => step.exitCode === 0);
  const verified = progress.status === "verified" || progress.status === "draft";
  const currentStage = pipelineStages.indexOf(progress.stage);
  const pendingStep = latestRuns.find(run => run.state === "awaiting_approval" && run.decisionId);
  const interruptedStep = latestRuns.find(run => run.state === "interrupted" && !run.recoveredAtMs);
  const nextStep = pendingStep ?? interruptedStep;
  const startAvailable = !planApprovalPending && !humanQuestion && !planning && (!submission || canRevise)
    && !pipeline.isPending && !pipeline.isError && task?.stage !== "done";

  const currentRunIds = new Set(latestRuns.map(run => run.id));
  const olderAttempts = runs.filter(run => !currentRunIds.has(run.id));

  function renderRun(run: PipelineRun) {
    const title = activePlan?.id === run.planId && activePlan.version === run.planVersion
      ? activePlan.steps.find(step => step.id === run.stepId)?.title
      : evidence?.steps.find(step => step.stepId === run.stepId)?.title;
    const result = readPipelineResult(run);
    const error = typeof result?.error === "string" ? result.error.replace(/^[a-z_]+::/, "") : undefined;
    const providerFailure = result?.providerFailure;
    const current = currentRunIds.has(run.id);
    const decision = current && run.state === "awaiting_approval" ? run.decisionId : null;
    const interrupted = current && run.state === "interrupted" && !run.recoveredAtMs;
    const preview = recovery.data?.runId === run.id ? recovery.data : null;
    return <div className="agents-task-field agents-pipeline-run" key={run.id} data-attention={decision || interrupted ? true : undefined}>
      <strong>{title ?? run.stepId}</strong>
      <p>{t(`agentPipeline.engine.${run.engine}`)} · {t(`agentPipeline.state.${pipelineRunDisplayState(run)}`)}</p>
      {(providerFailure === "rate_limit" || providerFailure === "connection") &&
        <p>{t(`agentPipeline.providerFailure.${providerFailure}`)}</p>}
      {error && <p>{error}</p>}
      {typeof result?.recoveryReason === "string" && <p>{result.recoveryReason}</p>}
      {submission && typeof result?.artifactId === "string" &&
        <StepReport run={run} artifactId={result.artifactId} worktreePath={submission.worktreePath} />}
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

  return <section className="agents-mission-group agents-pipeline-task">
    <div className="agents-pipeline-task-status" data-tone={progress.tone}>
      <div>
        <h3>{t(`agentPipeline.progress.${progress.status}`)}</h3>
        <p>{t(`agentPipeline.next.${progress.status}`)}</p>
        {planningError && <p role="alert">{planningError}</p>}
        {blockedPlan?.preflightIssues?.length ? <ul>
          {blockedPlan.preflightIssues.map((issue, index) =>
            <li key={`${issue.stepId ?? ""}:${issue.reason}:${index}`}>{t(`agentsWorkspace.evidence.preflight.${issue.reason}`)}</li>)}
        </ul> : null}
      </div>
      <div className="agents-task-actions">
        {startAvailable && onStart && <Button variant="primary" busy={start.isPending}
          onClick={() => start.mutate({ previousPlan: blockedPlan?.id ?? submission?.planId })}>
          {t(start.isPending ? "agentPipeline.preparing" : blockedPlan || submission ? "agentPipeline.revise" : "agentPipeline.start")}
        </Button>}
        {startAvailable && !onStart && startBlockedReason && <p>{startBlockedReason}</p>}
        {submission?.paused && canPause && <Button variant="primary" busy={actions.isPending} onClick={() => actions.mutate({
          kind: "pause", planId: submission.planId, planVersion: submission.planVersion, paused: false,
        })}>{t("agentPipeline.unpause")}</Button>}
        {progress.status === "draft" && onOpenDraftPr &&
          <Button variant="primary" busy={openDraft.isPending} onClick={() => openDraft.mutate()}>
            {t("activeTask.publishPr")}
          </Button>}
      </div>
    </div>
    {decisionPanel}
    <ol className="agents-pipeline-track" aria-label={t("agentPipeline.title")}>
      {pipelineStages.map((stage, index) => {
        const complete = index < currentStage || (index === currentStage && (verified || progress.status === "finished"));
        return <li key={stage} data-state={complete ? "complete" : index === currentStage ? "current" : "pending"}
          aria-current={index === currentStage ? "step" : undefined}>
          <span aria-hidden="true">{complete ? <ActionIcon name="check" /> : index + 1}</span>
          {t(`agentPipeline.progress.stage.${stage}`)}
        </li>;
      })}
    </ol>
    {verified && (localTest || review) && <div className="agents-pipeline-proofs">
      {localTest && <div><ActionIcon name="check" /><strong>{t("agentPipeline.board.testsPassed")}</strong>
        <span>{t("agentPipeline.testExitCode", { code: 0 })}</span></div>}
      {review && <div><ActionIcon name="check" /><strong>{t("agentPipeline.board.reviewPassed")}</strong><span>{review.verdict}</span></div>}
    </div>}
    {taskBrief}
    <div className="agents-mission-group-card task-mission-evidence">
      {pipeline.isError && <p role="alert">{t("agentPipeline.loadFailed")}</p>}
      {handoff.isError && <p role="alert">{t("agentPipeline.board.evidenceUnavailable")}</p>}
      {start.isError && <p role="alert">{String(start.error)}</p>}
      {actions.isError && <p role="alert">{String(actions.error)}</p>}
      {recovery.isError && <p role="alert">{String(recovery.error)}</p>}
      {openDraft.isError && <p role="alert">{String(openDraft.error)}</p>}
      {[...(nextStep ? [nextStep] : []), ...latestRuns.filter(run => run !== nextStep)].map(renderRun)}
      {olderAttempts.length > 0 && <details className="agents-task-disclosure">
        <summary>{t("agentPipeline.board.previousAttempts", { count: olderAttempts.length })}</summary>
        {olderAttempts.map(renderRun)}
      </details>}
      {evidence && <details className="agents-task-disclosure">
        <summary>{t("agentPipeline.board.verificationEvidence")}</summary>
        {evidence.checkout.headCommit && <p><code>{evidence.checkout.headCommit.slice(0, 12)} · {evidence.checkout.fingerprint}</code></p>}
        {evidence.criteria.length > 0 && <ul>{evidence.criteria.map(criterion => <li key={criterion}>{criterion}</li>)}</ul>}
        {evidence.steps.map(step => <div key={step.stepId} className="agents-task-field">
          <strong>{step.title}</strong>
          <p>{t(`agentPipeline.state.${step.state}`)}
            {step.exitCode !== null && ` · ${t("agentPipeline.testExitCode", { code: step.exitCode })}`}
            {step.verdict && ` · ${step.verdict}`}
          </p>
          {step.detail && <pre>{step.detail}</pre>}
        </div>)}
      </details>}
      {submission && canPause && !submission.paused &&
        <Button size="small" variant="ghost" disabled={actions.isPending} onClick={() => actions.mutate({
          kind: "pause", planId: submission.planId, planVersion: submission.planVersion, paused: !submission.paused,
        })}>
          {t("agentPipeline.pause")}
        </Button>}
      {task?.externalRef?.linkedPrNumber &&
        <PipelinePullRequest task={task} offline={offline} packaging={packaging}
          verification={evidence?.phase === "ready_for_pr" && !handoff.isError && !planning && !start.isPending && !planApprovalPending
            ? { projectPath, planId: evidence.planId, planVersion: evidence.planVersion, headSha: evidence.headSha } : null}
          onRework={submission && onStart && !start.isPending ? ci => start.mutate({ previousPlan: submission.planId, ci }) : undefined} />}
      <PipelineActivity events={history} runs={projectRuns} />
      {limits && <details className="agents-task-disclosure">
        <summary>{t("agentPipeline.capacity")}</summary>
        <form key={JSON.stringify(limits)} onSubmit={event => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const nextLimits: PipelineProjectLimits = {
            project: Number(form.get("project")),
            codex: Number(form.get("codex")),
            claude_code: Number(form.get("claude_code")),
            antigravity: Number(form.get("antigravity")),
          };
          actions.mutate({ kind: "configure", limits: nextLimits });
        }}>
          {capacityFields.map(field => <label key={field} className="agents-task-field">
            {t(field === "project" ? "agentPipeline.capacityTotal" : `agentPipeline.engine.${field}`)}
            <input type="number" name={field} min={1} max={4_294_967_295} required defaultValue={limits[field]} />
          </label>)}
          <Button type="submit" size="small" variant="ghost" disabled={actions.isPending}>{t("agentPipeline.saveCapacity")}</Button>
        </form>
      </details>}
      {pipeline.data && <details className="agents-task-disclosure">
        <summary>{t("agentPipeline.testConfiguration")}</summary>
        <form key={JSON.stringify(testCommand ?? null)} onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const executable = data.get("program");
          const argumentsText = data.get("args");
          const program = typeof executable === "string" ? executable.trim() : "";
          const args = typeof argumentsText === "string" ? argumentsText.split(/\r?\n/).filter(argument => argument.length > 0) : [];
          actions.mutate({ kind: "set_test_command", command: program ? { program, args } : null });
        }}>
          <label className="agents-task-field">
            {t("agentPipeline.testProgram")}
            <input name="program" defaultValue={testCommand?.program} placeholder="pnpm" />
          </label>
          <label className="agents-task-field">
            {t("agentPipeline.testArguments")}
            <textarea name="args" defaultValue={testCommand?.args.join("\n")} placeholder="test" />
          </label>
          <Button type="submit" size="small" variant="ghost" disabled={actions.isPending}>{t("agentPipeline.saveTestCommand")}</Button>
        </form>
      </details>}
      {task?.externalRef && <details className="agents-task-disclosure">
        <summary>{t("agentPipeline.packaging.configuration")}</summary>
        <form key={JSON.stringify(packaging ?? null)} onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const workflowField = data.get("workflow");
          const artifactField = data.get("artifacts");
          const workflow = typeof workflowField === "string" ? workflowField.trim() : "";
          const artifacts = typeof artifactField === "string" ? artifactField.split(/\r?\n/).map(name => name.trim()).filter(Boolean) : [];
          actions.mutate({ kind: "set_packaging", config: workflow || artifacts.length ? { workflow, artifacts } : null });
        }}>
          <label className="agents-task-field">
            {t("agentPipeline.packaging.workflow")}
            <input name="workflow" defaultValue={packaging?.workflow} placeholder="package.yml" />
          </label>
          <label className="agents-task-field">
            {t("agentPipeline.packaging.artifacts")}
            <textarea name="artifacts" defaultValue={packaging?.artifacts.join("\n")} />
            <small>{t("agentPipeline.packaging.artifactSha", { expression: "${{ github.sha }}" })}</small>
          </label>
          <Button type="submit" size="small" variant="ghost" disabled={actions.isPending}>
            {t("agentPipeline.packaging.save")}
          </Button>
        </form>
      </details>}
    </div>
  </section>;
}
