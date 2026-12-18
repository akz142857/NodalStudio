import { DialogGrip } from "../../design-system/DialogGrip";
import { PipelineAssignments, type PipelineTeamChoices } from "./PipelineAssignments";
import { validCollaboration } from "./pipeline-team";
import type { PipelineCollaboration } from "../code-view/agents/agent-types";
import type { Requirements, PipelineRevision } from "./task-acceptance";
import { useId, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { PipelineHandoff, PipelineTestCommand, ProjectPipeline } from "../../platform/agent-pipeline";
import type { AutonomyLevel } from "../../platform/agent-cli-driver";

function commandText(command: PipelineTestCommand) {
  return [command.program, ...command.args].map(part => /^[\w./:@=-]+$/.test(part) ? part : JSON.stringify(part)).join(" ");
}

export function PipelineReplanSheet({ initial, teamChoices, collaboration, editOnly, requirements, title, level, project, evidence, previousLevel, changed, disabled, onReviewSettings, onDismiss, onConfirm }: {
  initial?: boolean;
  teamChoices?: PipelineTeamChoices;
  collaboration?: PipelineCollaboration;
  title?: string;
  requirements?: Requirements;
  editOnly?: boolean;
  level?: AutonomyLevel | null;
  project?: Pick<ProjectPipeline, "policy" | "testCommand">;
  evidence?: PipelineHandoff | null;
  previousLevel?: AutonomyLevel;
  changed: boolean;
  disabled: boolean;
  onReviewSettings: () => void;
  onDismiss: () => void;
  onConfirm: (note?: string, revision?: PipelineRevision) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [note, setNote] = useState("");
  const [goal, editGoal] = useState(requirements?.goal ?? "");
  const [criteria, editCriteria] = useState(requirements?.acceptanceCriteria ?? "");
  const [pair, setPair] = useState(collaboration);
  const teamChanged = (["developer", "reviewer"] as const).some(role =>
    pair?.[role].engine !== collaboration?.[role].engine || pair?.[role].model !== collaboration?.[role].model);
  const invalidTeam = !!teamChoices && !!pair && !validCollaboration(pair, teamChoices.engines);
  const edited = requirements && (goal.trim() !== requirements.goal.trim() || criteria.trim() !== (requirements.acceptanceCriteria ?? "").trim());
  const revision = requirements && (teamChanged || edited) ? {
    goal: edited ? goal.trim() : requirements.goal, acceptanceCriteria: edited ? criteria.trim() : requirements.acceptanceCriteria,
    ...(teamChanged ? { collaboration: pair ?? null } : {}),
  } : undefined;
  const levelName = (value: AutonomyLevel) => `${value} · ${t(`agentPipeline.board.level${value}`)}`;
  const previous = evidence?.autonomy ?? previousLevel;
  const unconfigured = t("agentPipeline.l4.unconfigured");
  const rows = [
    {
      label: t("agentPipeline.board.planLevel"),
      value: level ? levelName(level) : t("agentPipeline.l4.inherited"),
      old: previous && level && levelName(previous),
    },
    ...(project?.policy ? [{
      label: t("agentPipeline.settings.verification"),
      value: t(`agentPipeline.l4.${project.policy.rollout}`),
      old: evidence?.policy && t(`agentPipeline.l4.${evidence.policy.rollout}`),
    }] : []),
    {
      label: t("agentPipeline.settings.tests"),
      value: project?.testCommand ? commandText(project.testCommand) : unconfigured,
      old: evidence?.testCommand === undefined ? undefined : evidence.testCommand ? commandText(evidence.testCommand) : unconfigured,
      command: !!project?.testCommand,
    },
  ];

  return <ModalSurface labelledBy={id} describedBy={`${id}-hint`} onDismiss={onDismiss}>
    <div className="ds-surface agents-task-dialog agents-task-form agents-pipeline-task-sheet pipeline-replan-sheet">
      <header>
        <h2 id={id}>{t(initial ? "agentPipeline.pair.configure" : "agentPipeline.l4.replan")}</h2>
        {title && <p title={title}>{title}</p>}
      </header>
      <div className="agents-pipeline-task-fields">
        <section>
          <h3>{t("agentPipeline.l4.current")}</h3>
          <dl className="pipeline-replan-settings">
            {rows.map(row => <div key={row.label}>
              <dt>{row.label}</dt>
              <dd>
                {row.command ? <code>{row.value}</code> : row.value}
                {row.old && row.old !== row.value && <small>{t("agentPipeline.l4.previous", { value: row.old })}</small>}
              </dd>
            </div>)}
          </dl>
          {changed && <div className="pipeline-replan-change">
            <span role="alert">{t("agentPipeline.l4.changed")}</span>
            <Button size="small" onClick={onReviewSettings}>{t("agentPipeline.l4.acceptSettings")}</Button>
          </div>}
          <p id={`${id}-hint`} className="agents-task-meta">{t(initial ? "agentPipeline.pair.planHint" : "agentPipeline.l4.replanHint")}</p>
        </section>
        {requirements && teamChoices && <PipelineAssignments choices={teamChoices} pair={pair} onChange={setPair} />}
        {requirements && <details open={editOnly || undefined}>
          <summary>{t("taskEvidence.editRequirements")}</summary>
          <label className="agents-task-field">{t("taskEvidence.goal")}
            <textarea data-modal-focus={editOnly || undefined} rows={3} value={goal} onChange={event => editGoal(event.target.value)} />
          </label>
          <label className="agents-task-field">{t("taskEvidence.criteria")}
            <textarea rows={4} value={criteria} onChange={event => editCriteria(event.target.value)} />
          </label>
        </details>}
        {revision && <p className="agents-task-meta" role="status">{t("taskEvidence.revisionHint")}</p>}
        <label className="agents-task-field">{t("agentPipeline.l4.note")}
          <textarea data-modal-focus={editOnly ? undefined : true} rows={5} maxLength={4000} placeholder={t("agentPipeline.l4.noteHint")}
            value={note} onChange={event => setNote(event.target.value)} />
        </label>
      </div>
      <footer className="agents-task-actions">
        <Button onClick={onDismiss}>{t("codeReview.cancel")}</Button>
        <Button variant="primary" disabled={disabled || changed || invalidTeam || (editOnly && !revision) || Boolean(edited && (!goal.trim() || (!criteria.trim() && (level !== "L4" || !!requirements?.acceptanceCriteria.trim()))))}
          onClick={() => onConfirm(note.trim() || undefined, revision)}>
          {t(initial ? "agentPipeline.start" : editOnly || revision ? "taskEvidence.saveRevision" : "agentPipeline.l4.confirmReplan")}
        </Button>
      </footer>
      <DialogGrip windowKey="pipeline-replan" minWidth={440} />
    </div>
  </ModalSurface>;
}
