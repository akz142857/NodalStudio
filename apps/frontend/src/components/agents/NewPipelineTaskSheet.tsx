import { DialogGrip } from "../../design-system/DialogGrip";
import { PipelineAssignments, type PipelineTeamChoices } from "./PipelineAssignments";
import { validCollaboration } from "./pipeline-team";
import { pipelineTaskDraft } from "./pipeline-task-draft";
import { useContext, useLayoutEffect, useId, useRef, useState } from "react";
import { DocsContext, checkDocs, taskFields, taskLink, useDocLinks, type DocSource } from "../docs/handoff";
import { useMutation } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { AutonomyLevel } from "../../platform/agent-cli-driver";
import { AUTONOMY_LEVELS, DEFAULT_AUTONOMY, limitAutonomy } from "./task-autonomy";
import { parseAgentError } from "../../platform/agent-models";
import { generateAgentRecordId, saveAgentTask } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord, PipelineCollaboration } from "../code-view/agents/agent-types";
import { hasActiveKeyboardComposition } from "../keyboard-composition";

const fields = [
  { name: "title", label: "agentPipeline.board.taskTitle", placeholder: "agentPipeline.board.exampleTitle", required: "agentPipeline.board.titleRequired" },
  { name: "goal", label: "taskEvidence.goal", placeholder: "agentPipeline.board.exampleGoal", required: "agentPipeline.board.goalRequired" },
  { name: "criteria", label: "taskEvidence.criteria", placeholder: "agentPipeline.board.exampleCriteria", required: "agentPipeline.board.criteriaRequired" },
] as const;
type TaskField = typeof fields[number]["name"];

function readTaskField(form: FormData, name: TaskField) {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

export function NewPipelineTaskSheet({ teamChoices, repoKey, canPlan, ceiling, autoRework, related, documentSource, onDismiss, onCreate }: {
  teamChoices?: PipelineTeamChoices;
  repoKey: string;
  canPlan: boolean;
  ceiling?: AutonomyLevel | null;
  autoRework?: boolean;
  documentSource?: DocSource;
  related?: { taskId: string; runId: string; title: string };
  onDismiss: () => void;
  onCreate: (task: AgentTaskRecord, start: boolean) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const submitting = useRef(false);
  const bridge = useContext(DocsContext);
  const links = useDocLinks(!!documentSource);
  const [taskId] = useState(() => documentSource ? generateAgentRecordId("task") : undefined);
  const [keepSource, setKeepSource] = useState(!documentSource?.dirty);
  const [savedTask, setSavedTask] = useState<AgentTaskRecord>();
  const initial = documentSource && taskFields(documentSource);
  const live = useRef(true);
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const [recovery, setRecovery] = useState(true);
  const [collaboration, setCollaboration] = useState<PipelineCollaboration>();
  const invalidPair = !!collaboration && !validCollaboration(collaboration, teamChoices?.engines ?? []);
  const [selectedLevel, setSelectedLevel] = useState<AutonomyLevel>(() => limitAutonomy(DEFAULT_AUTONOMY, ceiling));
  const level = limitAutonomy(selectedLevel, ceiling);
  const [missing, setMissing] = useState<readonly TaskField[]>([]);
  const create = useMutation({
    mutationFn: async ({ task }: { task: AgentTaskRecord; start: boolean }) => {
      if (documentSource) {
        await checkDocs(bridge?.session, repoKey, [documentSource]);
        if (!live.current) throw new Error(t("handoff.projectChanged"));
      }
      if (!savedTask) await saveAgentTask(task);
      if (documentSource && keepSource) {
        setSavedTask(task);
        await links.update(taskLink(documentSource, task));
      }
    },
    onSettled: () => { submitting.current = false; },
    networkMode: "always",
  });

  function dismiss() {
    if (!submitting.current && !create.isPending) {
      if (savedTask) onCreate(savedTask, false);
      else onDismiss();
    }
  }

  function submit(form: HTMLFormElement, start: boolean) {
    if ((invalidPair && !savedTask) || submitting.current || create.isPending || hasActiveKeyboardComposition(document.activeElement)) return;
    const data = new FormData(form);
    const invalid = savedTask ? [] : fields.filter(field => (level !== "L4" || field.name === "goal") && !readTaskField(data, field.name)).map(field => field.name);
    setMissing(invalid);
    if (invalid.length) {
      const first = form.elements.namedItem(invalid[0]);
      if (first instanceof HTMLElement) first.focus();
      return;
    }
    const goal = readTaskField(data, "goal");
    const task = pipelineTaskDraft({
      repoKey,
      title: readTaskField(data, "title") || goal.split("\n")[0].slice(0, 120).trim(), goal, acceptanceCriteria: readTaskField(data, "criteria"),
      ...(related ? { relatedFailure: { taskId: related.taskId, runId: related.runId } } : {}),
      options: {
        ...(collaboration ? { collaboration } : {}),
        ...(level === "L4" && autoRework && data.has("recovery") ? {
          autonomousRecovery: true,
          ...(!collaboration && data.has("crossEngine") ? { crossEngineRecovery: true } : {}),
          ...(data.has("onlineDependencies") ? { onlineDependencies: true } : {}),
        } : {}),
        priority: Number(data.get("priority")),
        autonomy: level, confirmEach: level === "L1",
      },
    }, taskId);
    submitting.current = true;
    create.mutate({ task: savedTask ?? task, start: !savedTask && start }, { onSuccess: (_, saved) => onCreate(saved.task, saved.start) });
  }

  return <ModalSurface labelledBy={`${id}-heading`} onDismiss={dismiss}>
    <form ref={formRef} className="ds-surface agents-task-dialog agents-task-form agents-pipeline-task-sheet" noValidate
      onSubmit={event => { event.preventDefault(); submit(event.currentTarget, canPlan && !documentSource); }}>
      <header>
        <h2 id={`${id}-heading`}>{t("agentsWorkspace.newTask")}</h2>
      </header>
      <fieldset className="agents-pipeline-task-fields" disabled={create.isPending || !!savedTask}
        onInput={event => {
          const target = event.target;
          if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.value.trim()) {
            setMissing(previous => previous.filter(field => field !== target.name));
          }
        }}>
        {documentSource && <div className="agents-task-field docs-task-source">
          <strong>{bridge?.project}</strong>
          <details><summary>{documentSource.path} · {t(documentSource.selection ? "docs.selection" : "docs.full")}</summary>
            <pre className="docs-task-excerpt">{documentSource.text}</pre></details>
          <p className="agents-task-meta">{t("docs.taskPrivacy")}</p>
          {!documentSource.dirty && <label><input type="checkbox" checked={keepSource} disabled={create.isPending || !!savedTask}
            onChange={event => setKeepSource(event.target.checked)} /> {t("docs.keepSource")}</label>}
        </div>}
        {fields.map(field => {
          const fieldId = `${id}-${field.name}`;
          const invalid = missing.includes(field.name);
          const props = {
            defaultValue: initial ? initial[field.name] : related ? t(`agentPipeline.l4.repair.${field.name}`, { title: related.title }) : undefined,
            id: fieldId, name: field.name, required: true,
            placeholder: level === "L4" && field.name !== "goal" ? t("agentPipeline.l4.infer") : t(field.placeholder), "aria-invalid": invalid || undefined,
            "aria-describedby": invalid ? `${fieldId}-error` : undefined,
          };
          return <div key={field.name} className="agents-task-field">
            <label htmlFor={fieldId}>{t(field.label)}</label>
            {field.name === "title" ? <input {...props} data-modal-focus autoComplete="off" />
              : <textarea {...props} rows={field.name === "goal" ? 6 : 2} wrap="soft" />}
            {invalid && <p id={`${fieldId}-error`} className="agents-task-error" role="alert">{t(field.required)}</p>}
          </div>;
        })}
        {teamChoices && <PipelineAssignments choices={teamChoices} pair={collaboration} onChange={setCollaboration} />}
        <div className="pipeline-task-plan">
          <div className="pipeline-task-plan-heading">
            <strong id={`${id}-level`}>{t("agentPipeline.board.planLevel")}</strong>
            {ceiling && ceiling !== "L4" && <span className="agents-task-meta">{t("agentPipeline.board.limit", { level: ceiling })}</span>}
          </div>
          <div className="pipeline-task-segments pipeline-task-levels" role="radiogroup" aria-labelledby={`${id}-level`} aria-describedby={`${id}-hint`}>
            {AUTONOMY_LEVELS.map(value => <label key={value}>
              <input type="radio" name="autonomy" value={value} checked={level === value}
                disabled={limitAutonomy(value, ceiling) !== value} onChange={() => setSelectedLevel(value)} />
              <span><b>{value}</b> {t(`agentPipeline.board.level${value}`)}</span>
            </label>)}
          </div>
          <p id={`${id}-hint`} className="agents-task-meta" aria-live="polite">
            {level === "L4" && autoRework === false
              ? t("agentPipeline.board.reworkOff")
              : t(`agentsWorkspace.orchestrator.autonomy${level}Desc`)}
            {autoRework && (level === "L2" || level === "L3") && <> · {t("agentPipeline.board.reworkOn")}</>}
          </p>
          {level === "L4" && autoRework && <>
            <label className="agents-task-meta">
              <input type="checkbox" name="recovery" checked={recovery} onChange={event => setRecovery(event.target.checked)} /> {t("agentPipeline.l4.recover")}
            </label>
            {recovery && !collaboration && <label className="agents-task-meta">
              <input type="checkbox" name="crossEngine" /> {t("agentPipeline.l4.crossEngine")}
            </label>}
            {recovery && <label className="agents-task-meta">
              <input type="checkbox" name="onlineDependencies" /> {t("agentPipeline.l4.onlineDependencies")}
            </label>}
          </>}
        </div>
        <div className="pipeline-task-options">
          <div className="pipeline-task-setting">
            <span id={`${id}-priority`}>{t("agentPipeline.l4.priority")}</span>
            <div className="pipeline-task-segments pipeline-task-priority" role="radiogroup"
              aria-labelledby={`${id}-priority`} aria-describedby={`${id}-priority-hint`}>
              {(["low", "normal", "high"] as const).map((name, index) => <label key={name}>
                <input type="radio" name="priority" value={index - 1} defaultChecked={name === "normal"} />
                <span>{t(`agentPipeline.l4.${name}`)}</span>
              </label>)}
            </div>
          </div>
          <p className="agents-task-meta" id={`${id}-priority-hint`}>{t("agentPipeline.board.priorityHint")}</p>
        </div>
      </fieldset>
      <footer className="agents-task-actions">
        {create.isError && <p className="agents-task-error" role="alert">{savedTask ? t("docs.bindFailed") : documentSource && String(create.error).includes("changed") ? t("docs.changed") : parseAgentError(create.error).message}</p>}
        {documentSource && canPlan && !savedTask && <Button variant="ghost" disabled={create.isPending || invalidPair}
          onClick={() => { if (formRef.current) submit(formRef.current, true); }}>{t("agentPipeline.board.createAndPlan")}</Button>}
        {!documentSource && canPlan && <Button variant="ghost" className="pipeline-save-draft" disabled={create.isPending || invalidPair} busy={create.isPending && !create.variables?.start}
          onClick={() => { if (formRef.current) submit(formRef.current, false); }}>
          {t("agentPipeline.board.saveDraft")}
        </Button>}
        <Button variant="secondary" disabled={create.isPending} onClick={dismiss}>{t(savedTask ? "docs.close" : "codeReview.cancel")}</Button>
        <Button type="submit" variant="primary" disabled={create.isPending || (invalidPair && !savedTask)} busy={create.isPending && (!canPlan || create.variables?.start)}>
          {t(savedTask ? "docs.retry" : documentSource ? "agentPipeline.board.saveDraft" : canPlan ? "agentPipeline.board.createAndPlan" : "agentPipeline.board.createTask")}
        </Button>
      </footer>
      <DialogGrip windowKey="pipeline-task" minWidth={440} />
    </form>
  </ModalSurface>;
}
