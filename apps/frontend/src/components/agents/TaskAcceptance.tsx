import { documentEvidence } from "./document-evidence";
import { useContext, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { readPipelineResult, type PipelineHandoff, type PipelineRun } from "../../platform/agent-pipeline";
import { retestAgentCriterion } from "../../platform/delivery-evidence";
import { ActionIcon } from "../ActionIcon";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { DocsContext, useDocLinks } from "../docs/handoff";
import { validateTraceReference } from "./lead-trace-links";
import { PipelineStepDocuments } from "./PipelineStepDocuments";
import { acceptanceRows, type Criterion } from "./task-acceptance";
import "./task-acceptance.css";

export function TaskAcceptance({
  task,
  evidence,
  runs,
  onReview,
  projectPath,
  showGoal = true,
}: {
  task: AgentTaskRecord;
  evidence?: PipelineHandoff | null;
  runs?: readonly PipelineRun[];
  onReview?: (row: Criterion) => void;
  projectPath?: string;
  showGoal?: boolean;
}) {
  const { t } = useI18n();
  const bridge = useContext(DocsContext);
  const [retestingId, setRetestingId] = useState<string | null>(null);
  const [retestNotice, setRetestNotice] = useState<string | null>(null);
  const links = useDocLinks(bridge?.repo === task.repoKey);
  const source = links.data?.sources.find(
    (item) => item.repo === task.repoKey && item.task === task.id && item.revision <= task.revision,
  );
  const rows = acceptanceRows(task, evidence, runs);
  const failed = rows.some((item) => item.state === "fail");
  const update = (row: Criterion) => {
    if (bridge?.repo !== task.repoKey || !bridge.updateDocument || !projectPath || !evidence || failed) return;
    const request = documentEvidence(projectPath, task, evidence, row);
    return request
      ? (related = false) => bridge.updateDocument?.(related ? { ...request, findRelated: task.title } : request)
      : undefined;
  };
  const handleRetest = async (criterionId: string) => {
    if (!projectPath) return;
    setRetestingId(criterionId);
    setRetestNotice(null);
    try {
      const res = await retestAgentCriterion(projectPath, task.repoKey, task.id, criterionId);
      setRetestNotice(res.message);
    } catch (error) {
      setRetestNotice(String(error));
    } finally {
      setRetestingId(null);
    }
  };
  return (
    <div className="task-acceptance">
      {showGoal && (
        <div>
          <strong>{t("taskEvidence.goal")}</strong>
          <p>{task.goal}</p>
        </div>
      )}
      {evidence?.verdict?.legacyRecordNeedsReverification && (
        <p role="alert">{t("deliveryEvidence.legacyNeedsReverification")}</p>
      )}
      {rows.length > 0 && (
        <div>
          <strong>
            {t("taskEvidence.criteria")} · {t("taskEvidence.revision", { revision: task.revision })}
          </strong>
          <ol>
            {rows.map((row) => {
              const { text, criterionId, state, run, step, method, failureReasons, evidenceItems, canRetest } = row;
              const hasDetails =
                Boolean(run && step?.review && step.artifactId && task.deviceWorktreePath) ||
                Boolean(failureReasons?.length || evidenceItems?.length || (canRetest && projectPath));
              return (
                <li key={task.revision + ":" + criterionId}>
                  <span>
                    {method && <code>{criterionId}</code>} {text}
                  </span>
                  {hasDetails ? (
                    <details>
                      <summary data-result={state}>
                        {row.verdictStatus
                          ? t(`deliveryEvidence.status.${row.verdictStatus}`)
                          : t(`taskEvidence.${state}`)}
                      </summary>
                      {method && <small>{t(`deliveryEvidence.method.${method}`)}</small>}
                      {run && step?.review && (
                        <code>
                          {run.id} · HEAD {step.review.headCommit?.slice(0, 10)} ·{" "}
                          {step.review.fingerprint?.slice(0, 12)}
                        </code>
                      )}
                      {evidenceItems && evidenceItems.length > 0 && (
                        <div>
                          {evidenceItems.map((ev) => (
                            <code key={ev.id}>
                              {ev.id} ({ev.evidenceType}:{ev.status})
                            </code>
                          ))}
                        </div>
                      )}
                      {failureReasons && failureReasons.length > 0 && (
                        <ul>
                          {failureReasons.map((reason, idx) => (
                            <li key={idx}>{reason}</li>
                          ))}
                        </ul>
                      )}
                      {run && step?.artifactId && task.deviceWorktreePath && (
                        <PipelineStepDocuments
                          onUpdate={update(row)}
                          run={run}
                          title={step.title}
                          context={readPipelineResult(run)?.context}
                          report={{ artifactId: step.artifactId, worktreePath: task.deviceWorktreePath }}
                        />
                      )}
                      {state === "fail" && onReview && (
                        <Button size="small" onClick={() => onReview(row)}>
                          {t("taskEvidence.reviewFailure")}
                        </Button>
                      )}
                      {canRetest && projectPath && (
                        <Button
                          size="small"
                          variant="ghost"
                          disabled={retestingId === criterionId}
                          onClick={() => void handleRetest(criterionId)}
                        >
                          <ActionIcon name="refresh" />
                          {t("deliveryEvidence.retest")}
                        </Button>
                      )}
                    </details>
                  ) : (
                    <small data-result={state}>
                      {row.verdictStatus
                        ? t(`deliveryEvidence.status.${row.verdictStatus}`)
                        : t(`taskEvidence.${state}`)}
                    </small>
                  )}
                </li>
              );
            })}
          </ol>
          {retestNotice && <p role="status">{retestNotice}</p>}
        </div>
      )}
      {source && (() => {
        const trace = validateTraceReference({
          currentRepoKey: bridge?.repo,
          targetRepoKey: source.repo,
          sourceTaskId: source.task,
          currentTaskId: task.id,
          sourceRevision: source.revision,
          currentTaskRevision: task.revision,
        });
        if (!trace.canNavigate || !bridge) return null;
        return (
          <div className="lead-trace-links">
            <Button
              size="small"
              variant="ghost"
              onClick={() =>
                bridge.openDocs(source, {
                  repo: source.repo,
                  taskId: task.id,
                  revision: task.revision,
                  title: task.title,
                })
              }
            >
              <ActionIcon name="documents" />
              {t("docs.openSource")}
              {trace.isHistorical &&
                " · " + t("taskEvidence.revision", { revision: source.revision })}
            </Button>
            {trace.isHistorical && (
              <span className="milestone-badge" data-status="historical">
                {t("leadUx.trace.historicalRef")}
              </span>
            )}
          </div>
        );
      })()}
    </div>
  );
}
