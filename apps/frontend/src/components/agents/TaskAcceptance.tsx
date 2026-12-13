import { documentEvidence } from "./document-evidence";
import { useContext } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { PipelineHandoff, PipelineRun } from "../../platform/agent-pipeline";
import { ActionIcon } from "../ActionIcon";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { DocsContext, useDocLinks } from "../docs/handoff";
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
  return (
    <div className="task-acceptance">
      {showGoal && (
        <div>
          <strong>{t("taskEvidence.goal")}</strong>
          <p>{task.goal}</p>
        </div>
      )}
      {rows.length > 0 && (
        <div>
          <strong>
            {t("taskEvidence.criteria")} · {t("taskEvidence.revision", { revision: task.revision })}
          </strong>
          <ol>
            {rows.map(({ text, index, state, run, step }, i) => (
              <li key={task.revision + ":" + index}>
                <span>{text}</span>
                {run && step?.review && step.artifactId && task.deviceWorktreePath ? (
                  <details>
                    <summary data-result={state}>{t(`taskEvidence.${state}`)}</summary>
                    <code>
                      {run.id} · HEAD {step.review.headCommit?.slice(0, 10)} ·{" "}
                      {step.review.fingerprint?.slice(0, 12)}
                    </code>
                    <PipelineStepDocuments
                      onUpdate={update(rows[i])}
                      run={run}
                      title={step.title}
                      report={{ artifactId: step.artifactId, worktreePath: task.deviceWorktreePath }}
                    />
                    {state === "fail" && onReview && (
                      <Button size="small" onClick={() => onReview(rows[i])}>
                        {t("taskEvidence.reviewFailure")}
                      </Button>
                    )}
                  </details>
                ) : (
                  <small data-result={state}>{t(`taskEvidence.${state}`)}</small>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}
      {source && bridge?.repo === task.repoKey && (
        <Button size="small" variant="ghost" onClick={() => bridge.openDocs(source)}>
          <ActionIcon name="documents" />
          {t("docs.openSource")}
          {source.revision !== task.revision && " · " + t("taskEvidence.revision", { revision: source.revision })}
        </Button>
      )}
    </div>
  );
}
