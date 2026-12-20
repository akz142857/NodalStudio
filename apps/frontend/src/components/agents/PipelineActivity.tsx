import { useId, useState } from "react";
import { useI18n } from "../../i18n";
import { isPipelineImplementation, type PipelineEvent, type PipelineRun } from "../../platform/agent-pipeline";
import { currentPipelineRuns } from "./pipeline-progress";
import { pipelineLoadFailed, type useProjectPipeline } from "./use-project-pipeline";
import { ActionIcon } from "../ActionIcon";
import { Button } from "../../design-system/Button";
import {
  evidenceLostReasonMessageKey,
  formatDurationCompact,
  formatLedgerTokens,
  isEvidenceLostAlert,
  triggerKindMessageKey,
} from "../../platform/lead-follow-up";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";

const activityLabels = {
  task_cancelled: "agentPipeline.l4.stopped",
  "nodal-dependencies": "agentPipeline.l4.dependencies",
  "nodal-replan": "agentPipeline.l4.correctionPlan",
  engine_fallback: "agentPipeline.l4.switchedEngine",
  model_fallback: "agentPipeline.l4.fallback",
  environment_retry: "agentPipeline.l4.retry",
  submitted: "agentPipeline.event.submitted",
  paused: "agentPipeline.progress.paused",
  unpaused: "agentPipeline.event.unpaused",
  late_result: "agentPipeline.event.lateResult",
  claimed: "agentPipeline.state.claimed",
  started: "agentPipeline.state.running",
  completed: "agentPipeline.state.completed",
  failed: "agentPipeline.state.failed",
  blocked: "agentPipeline.state.blocked",
  interrupted: "agentPipeline.event.interrupted",
  cancel_requested: "agentPipeline.state.cancelling",
  cancelled: "agentPipeline.state.cancelled",
  approved: "agentPipeline.event.approved",
  declined: "agentPipeline.event.declined",
  recovered: "agentPipeline.event.recovered",
  retried: "agentPipeline.event.retried",
  rework: "agentPipeline.event.rework",
  rework_exhausted: "lead.repairLimit",
  rework_stalled: "agentPipeline.l4.stalled",
  superseded: "agentPipeline.event.superseded",
  dependency_invalidated: "milestone.event.dependencyInvalidated",
} as const;

export function ProjectPipelineActivity({ pipeline, tasks, onOpenTask, onOpenMilestone }: {
  pipeline?: ReturnType<typeof useProjectPipeline>;
  tasks: readonly AgentTaskRecord[];
  onOpenTask: (task: AgentTaskRecord) => void;
  onOpenMilestone?: (milestoneId?: string | null) => void;
}) {
  const { t } = useI18n();
  const [showAllAlerts, setShowAllAlerts] = useState(false);
  const data = pipeline?.data;
  const followUp = data?.followUp;
  const followUpRepoKey = followUp?.consumer.repoKey;
  const resolvedDispatchReasons = followUp?.resolvedDispatchReasons ?? {};
  const resolvedAssessmentIds = new Set(
    (followUp?.topicDispatches ?? [])
      .filter(dispatch => dispatch.acknowledged || Boolean(resolvedDispatchReasons[dispatch.dispatchKey]))
      .map(dispatch => dispatch.assessmentId),
  );

  // 1. Pending decisions & risks (authoritative active alerts + blocked/interrupted tasks + milestone blockers)
  const activeAlerts = [...(followUp?.activeAlerts ?? [])]
    .filter(alert => !resolvedAssessmentIds.has(alert.assessmentId))
    .sort((a, b) => {
      const sevDiff = Number(a.severity !== "critical") - Number(b.severity !== "critical");
      if (sevDiff !== 0) return sevDiff;
      return b.updatedAtMs - a.updatedAtMs;
    });
  const visibleAlerts = showAllAlerts ? activeAlerts : activeAlerts.slice(0, 3);
  const hiddenAlertCount = Math.max(0, activeAlerts.length - visibleAlerts.length);
  const activeAlertIds = new Set(activeAlerts.map(alert => alert.assessmentId));

  const tasksById = new Map(tasks.map(task => [task.id, task]));
  const tasksByPlan = new Map(data?.plans.map(plan => [`${plan.planId}:${plan.planVersion}`, tasksById.get(plan.taskId)]));

  const latestPlanByTask = new Map<string, { planId: string; planVersion: number }>();
  for (const plan of data?.plans ?? []) {
    const existing = latestPlanByTask.get(plan.taskId);
    if (!existing || (plan.planId === existing.planId && plan.planVersion > existing.planVersion)) {
      latestPlanByTask.set(plan.taskId, { planId: plan.planId, planVersion: plan.planVersion });
    }
  }
  const activePlanKeys = new Set(
    [...latestPlanByTask.values()].map(item => `${item.planId}:${item.planVersion}`),
  );

  const attentionTasks: Array<{ task: AgentTaskRecord; state: "interrupted" | "awaiting_approval" | "failed" | "blocked" }> = [];
  const seenAttentionTaskIds = new Set<string>();
  for (const run of currentPipelineRuns(data?.runs ?? [])) {
    if (!activePlanKeys.has(`${run.planId}:${run.planVersion}`)) continue;
    if (
      run.state !== "awaiting_approval" &&
      run.state !== "failed" &&
      run.state !== "blocked" &&
      !(run.state === "interrupted" && !run.recoveredAtMs)
    ) {
      continue;
    }
    const task = tasksByPlan.get(`${run.planId}:${run.planVersion}`);
    if (!task || task.stage === "done" || seenAttentionTaskIds.has(task.id)) continue;
    seenAttentionTaskIds.add(task.id);
    attentionTasks.push({ task, state: run.state });
  }

  // 2. Experienceable / active milestones (prioritize awaiting_experience, then active/blocked, skip already accepted)
  const milestones = data?.milestones ?? [];
  const experienceableMilestones = milestones.filter(
    graph => graph.summary.status === "awaiting_experience",
  );
  const activeMilestone =
    experienceableMilestones[0] ??
    milestones.find(
      graph => graph.summary.status !== "accepted" && graph.summary.status !== "paused_or_cancelled",
    );

  // 3. Active non-historical follow-up summary (skip duplicating the top active alert)
  const activeSummaries = (followUp?.topicSummaries ?? []).filter(item => !item.historical);
  const latestFollowUp = activeSummaries.find(item => !activeAlertIds.has(item.latestAssessmentId));
  const historicalSummaries = (followUp?.topicSummaries ?? []).filter(item => Boolean(item.historical));
  const historicalDispatches = (followUp?.topicDispatches ?? []).filter(
    dispatch => dispatch.acknowledged || Boolean(resolvedDispatchReasons[dispatch.dispatchKey]),
  );
  const historicalEntries = (() => {
    const out: Array<{ id: string; triggerKind: string; conclusion: string; completedSummary: string | null }> = [];
    const seen = new Set<string>(activeAlertIds);
    if (latestFollowUp) {
      seen.add(latestFollowUp.latestAssessmentId);
    }
    for (const summary of historicalSummaries) {
      if (seen.has(summary.latestAssessmentId)) continue;
      seen.add(summary.latestAssessmentId);
      out.push({
        id: summary.key,
        triggerKind: summary.triggerKind,
        conclusion: summary.conclusion,
        completedSummary: summary.completedSummary,
      });
    }
    for (const dispatch of historicalDispatches) {
      if (seen.has(dispatch.assessmentId)) continue;
      seen.add(dispatch.assessmentId);
      out.push({
        id: dispatch.dispatchKey,
        triggerKind: dispatch.triggerKind,
        conclusion: dispatch.conclusion,
        completedSummary: dispatch.completedSummary,
      });
    }
    return out.slice(0, 6);
  })();

  const primaryFollowUpContext = activeAlerts[0] ?? latestFollowUp;
  const latestLedger = primaryFollowUpContext
    ? followUp?.costLedgers?.find(ledger => {
        if (followUpRepoKey && ledger.repoKey !== followUpRepoKey) return false;
        if ("rootRequirementId" in primaryFollowUpContext && primaryFollowUpContext.rootRequirementId) {
          return ledger.rootRequirementId === primaryFollowUpContext.rootRequirementId;
        }
        return Boolean(
          (primaryFollowUpContext.topic && ledger.topic === primaryFollowUpContext.topic)
          || (primaryFollowUpContext.milestoneId && ledger.milestoneId === primaryFollowUpContext.milestoneId),
        );
      })
    : undefined;

  const hasPriorityDecisionsOrRisks =
    activeAlerts.length > 0 ||
    attentionTasks.length > 0 ||
    Boolean(activeMilestone && activeMilestone.summary.blockers.length > 0);

  return <section className="agents-pipeline-activity" aria-label={t("agentPipeline.projectActivity")}>
    <h3><ActionIcon name="history" />{t("agentPipeline.projectActivity")}</h3>

    {hasPriorityDecisionsOrRisks && <div className="pipeline-activity-group" data-priority="decisions">
      <strong className="pipeline-activity-heading">{t("leadUx.activity.decisionsAndRisks")}</strong>
      {visibleAlerts.map(alert => {
        const evidenceLost = isEvidenceLostAlert(alert);
        const version = alert.versionLabel || "—";
        const conclusionText = evidenceLost
          ? t("leadUx.evidenceLost.conclusion", {
              version,
              reason: t(evidenceLostReasonMessageKey(alert.evidenceReasonCode)),
            })
          : alert.conclusion;
        const decisionText = evidenceLost
          ? t("leadUx.evidenceLost.decisionNeeded", { version })
          : alert.decisionNeeded;
        const nextStepText = evidenceLost
          ? t("leadUx.evidenceLost.nextStep", { version })
          : alert.nextStep;
        return (
          <div key={alert.assessmentId} className="milestone-activity-summary" role="status" aria-live="polite">
            <div className="milestone-activity-summary-head">
              <strong>{t(triggerKindMessageKey(alert.triggerKind))}</strong>
              <span className="milestone-badge" data-status={alert.severity}>
                {t(alert.severity === "critical" ? "leadFollowUp.severity.critical" : "leadFollowUp.severity.attention")}
              </span>
            </div>
            <div>{conclusionText}</div>
            {decisionText && <small>{t("leadFollowUp.decisionNeededLabel", { text: decisionText })}</small>}
            {nextStepText && <small>{t("leadFollowUp.nextStepLabel", { text: nextStepText })}</small>}
            {evidenceLost && onOpenMilestone && (
              <div>
                <Button size="small" variant="secondary" onClick={() => onOpenMilestone(alert.milestoneId)}>
                  {t("leadUx.action.inspectEvidence")}
                </Button>
              </div>
            )}
          </div>
        );
      })}
      {activeAlerts.length > 3 && (
        <Button
          size="small"
          variant="ghost"
          aria-expanded={showAllAlerts}
          onClick={() => setShowAllAlerts(prev => !prev)}
        >
          {showAllAlerts
            ? t("leadUx.alerts.showLess")
            : t("leadUx.alerts.showMore", { count: hiddenAlertCount })}
        </Button>
      )}
      {attentionTasks.slice(0, 3).map(({ task, state }) => (
        <div key={task.id} className="milestone-activity-summary" data-priority="task-risk">
          <div className="milestone-activity-summary-head">
            <Button size="small" variant="ghost" onClick={() => onOpenTask(task)}>{task.title}</Button>
            <span className="milestone-badge" data-status={state === "failed" || state === "blocked" ? "critical" : "attention"}>
              {t(`agentPipeline.state.${state}`)}
            </span>
          </div>
        </div>
      ))}
      {activeMilestone && activeMilestone.summary.blockers.length > 0 && (
        <div className="milestone-activity-summary" role="alert">
          <strong>{activeMilestone.milestone.versionLabel} · {activeMilestone.milestone.title}</strong>
          {activeMilestone.summary.blockers.slice(0, 2).map((blocker, index) => (
            <div key={`${blocker.code}-${index}`}>
              <strong>{blocker.taskKey ? `[${blocker.taskKey}] ` : ""}</strong>
              {blocker.reason} — {blocker.nextStep}
            </div>
          ))}
        </div>
      )}
    </div>}

    {activeMilestone && <div className="pipeline-activity-group" data-priority="experience">
      <strong className="pipeline-activity-heading">
        {t(activeMilestone.summary.status === "awaiting_experience"
          ? "leadUx.activity.readyToExperience"
          : "milestone.summaryTitle")}
      </strong>
      <div className="milestone-activity-summary" aria-label={t("milestone.summaryTitle")}>
        <div className="milestone-activity-summary-head">
          <strong>{activeMilestone.milestone.versionLabel} · {activeMilestone.milestone.title}</strong>
          <span className="milestone-badge" data-status={activeMilestone.summary.status}>
            {t(`milestone.status.${activeMilestone.summary.status}`)}
          </span>
        </div>
        <div>
          {t("milestone.requiredProgress", {
            done: activeMilestone.summary.requiredCompleted,
            total: activeMilestone.summary.requiredTotal,
          })}
          {" · "}
          {t("milestone.qualityVerdictLabel", {
            verdict: t(`milestone.quality.${activeMilestone.summary.qualityVerdict}`),
          })}
        </div>
        <small>{t("milestone.nextActionLabel", { action: activeMilestone.summary.nextAction })}</small>
      </div>
    </div>}

    {latestFollowUp && <div className="milestone-activity-summary" role="status" aria-live="polite">
      <div className="milestone-activity-summary-head">
        <strong>{t("leadFollowUp.title")} · {t(triggerKindMessageKey(latestFollowUp.triggerKind))}</strong>
        <span className="milestone-badge" data-status={latestFollowUp.severity}>
          {t(latestFollowUp.severity === "critical" ? "leadFollowUp.severity.critical" : "leadFollowUp.severity.attention")}
        </span>
      </div>
      <div>{latestFollowUp.conclusion}</div>
      {latestFollowUp.nextStep && <small>{t("leadFollowUp.nextStepLabel", { text: latestFollowUp.nextStep })}</small>}
      {latestLedger && <small>
        {t("leadFollowUp.cost.runs", { count: latestLedger.runCount })}
        {" · "}
        {t("leadFollowUp.cost.duration", { value: formatDurationCompact(latestLedger.totalDurationMs) })}
        {" · "}
        {t("leadFollowUp.cost.tokens", {
          value: formatLedgerTokens(
            latestLedger,
            t("leadFollowUp.tokens.unknown"),
            t(`leadFollowUp.tokenSource.${latestLedger.tokenSource}`),
          ),
        })}
      </small>}
    </div>}

    {historicalEntries.length > 0 && <details className="pipeline-activity-details">
      <summary>{t("leadUx.history.toggle", { count: historicalEntries.length })}</summary>
      <div className="pipeline-activity-history">
        {historicalEntries.map(entry => (
          <div key={entry.id} className="milestone-activity-summary" data-historical="true">
            <div className="milestone-activity-summary-head">
              <strong>{t(triggerKindMessageKey(entry.triggerKind))}</strong>
              <span className="milestone-badge" data-status="historical">{t("leadUx.history.badge")}</span>
            </div>
            <div>{entry.conclusion}</div>
            {entry.completedSummary && <small>{t("leadFollowUp.completedLabel", { text: entry.completedSummary })}</small>}
          </div>
        ))}
      </div>
    </details>}

    {pipeline && pipelineLoadFailed(pipeline) && <p role="alert" className="agents-task-error">{t("agentPipeline.loadFailed")}</p>}
    {data ? <PipelineActivity events={data.events} runs={data.runs} live openTask={onOpenTask}
        taskByEvent={event => tasksByPlan.get(`${event.planId}:${event.planVersion}`)} />
      : !pipeline?.isError && <p className="agents-task-meta">{t(pipeline?.isPending
        ? "agentPipeline.progress.loading" : "agentPipeline.noProjectActivity")}</p>}
  </section>;
}

export function PipelineActivity({ events, runs, live, taskByEvent, openTask, onLocate }: {
  events: readonly PipelineEvent[];
  runs: readonly PipelineRun[];
  live?: boolean;
  onLocate?: (run: PipelineRun) => void;
  taskByEvent?: (event: PipelineEvent) => AgentTaskRecord | undefined;
  openTask?: (task: AgentTaskRecord) => void;
}) {
  const { t, formatDate } = useI18n();
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const available = events.filter(event => Object.hasOwn(activityLabels, event.kind));
  if (!available.length) return <p className="agents-task-meta">
    {t(live ? "agentPipeline.noProjectActivity" : "agentPipeline.detail.noActivity")}
  </p>;
  const history = available.slice(live && !expanded ? -4 : 0).reverse();
  const today = new Date().toDateString();
  const byId = new Map(runs.map(run => [run.id, run]));
  const rows = <ol id={listId} className={live ? "agents-pipeline-activity-list" : undefined}
    role={live ? "log" : undefined} aria-label={live ? t("agentPipeline.projectActivity") : undefined}>
      {history.map(event => {
        const when = new Date(event.atMs);
        const run = event.runId ? byId.get(event.runId) : undefined;
        const task = taskByEvent?.(event);
        const label = event.kind === "started" && run && !isPipelineImplementation(run)
          ? "agentPipeline.state.checking" : activityLabels[event.kind as keyof typeof activityLabels];
        return <li key={event.sequence}>
          <time dateTime={when.toISOString()} title={formatDate(when, "local")}>
            {when.toDateString() !== today && <span>{formatDate(when, "local", { month: "short", day: "numeric" })}</span>}
            {formatDate(when, "local", { timeStyle: "medium" })}
          </time>
          {task && (openTask ? <Button size="small" variant="ghost" onClick={() => openTask(task)}>{task.title}</Button>
            : ` · ${task.title}`)}
          <span>{t(label)}{run && ` · ${t(`agentPipeline.engine.${run.engine}`)}`}</span>
          {onLocate && <small>v{event.planVersion}</small>}
          {run && onLocate && <Button variant="ghost" size="small" onClick={() => onLocate(run)}>{t("agentPipeline.detail.openStep")}</Button>}
        </li>;
      })}
    </ol>;
  if (!live || available.length <= 4) return rows;
  return <>
    {rows}
    <Button variant="ghost" size="small" aria-controls={listId} aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)}>
      {expanded ? t("agentPipeline.board.showLess") : t("agentPipeline.board.showMore", { count: available.length - 4 })}
    </Button>
  </>;
}
