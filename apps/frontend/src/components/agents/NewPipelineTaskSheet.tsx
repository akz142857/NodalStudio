import { useId, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { parseAgentError } from "../../platform/agent-models";
import { generateAgentRecordId, saveAgentTask } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { hasActiveKeyboardComposition } from "../keyboard-composition";

const fields = [
  { name: "title", label: "agentPipeline.board.taskTitle", placeholder: "agentPipeline.board.exampleTitle", required: "agentPipeline.board.titleRequired" },
  { name: "goal", label: "taskEvidence.goal", placeholder: "agentPipeline.board.exampleGoal", required: "agentPipeline.board.goalRequired" },
  { name: "criteria", label: "taskEvidence.criteria", placeholder: "agentPipeline.board.exampleCriteria", required: "agentPipeline.board.criteriaRequired" },
] as const;
type TaskField = typeof fields[number]["name"];

function readTaskField(form: FormData, name: TaskField | "verification") {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

export function NewPipelineTaskSheet({ repoKey, canPlan, related, onDismiss, onCreate }: {
  repoKey: string;
  canPlan: boolean;
  related?: { taskId: string; runId: string; title: string };
  onDismiss: () => void;
  onCreate: (task: AgentTaskRecord, start: boolean) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const submitting = useRef(false);
  const [missing, setMissing] = useState<readonly TaskField[]>([]);
  const create = useMutation({
    mutationFn: async ({ task }: { task: AgentTaskRecord; start: boolean }) => {
      await saveAgentTask(task);
    },
    onSettled: () => { submitting.current = false; },
    networkMode: "always",
  });

  function dismiss() {
    if (!submitting.current && !create.isPending) onDismiss();
  }

  function submit(form: HTMLFormElement, start: boolean) {
    if (submitting.current || create.isPending || hasActiveKeyboardComposition(document.activeElement)) return;
    const data = new FormData(form);
    const invalid = fields.filter(field => !readTaskField(data, field.name)).map(field => field.name);
    setMissing(invalid);
    if (invalid.length) {
      const first = form.elements.namedItem(invalid[0]);
      if (first instanceof HTMLElement) first.focus();
      return;
    }
    const timestamp = new Date().toISOString();
    const task: AgentTaskRecord = {
      id: generateAgentRecordId("task"), repoKey,
      title: readTaskField(data, "title"), goal: readTaskField(data, "goal"), acceptanceCriteria: readTaskField(data, "criteria"),
      ...(related ? { relatedFailure: { taskId: related.taskId, runId: related.runId } } : {}),
      options: {
        verification: readTaskField(data, "verification"), priority: Number(data.get("priority")),
        budget: Number(data.get("budget")), confirmEach: data.has("confirmEach"),
      },
      stage: "plan", revision: 1, deviceWorktreePath: null, baseCommit: null, targetCommit: null,
      isWorktreeSnapshot: false, diffFingerprint: null, contextPaths: [],
      createdAt: timestamp, updatedAt: timestamp,
    };
    submitting.current = true;
    create.mutate({ task, start }, { onSuccess: (_, saved) => onCreate(saved.task, saved.start) });
  }

  return <ModalSurface labelledBy={`${id}-heading`} describedBy={canPlan ? `${id}-hint` : undefined} onDismiss={dismiss}>
    <form ref={formRef} className="ds-surface agents-task-dialog agents-task-form agents-pipeline-task-sheet" noValidate
      onSubmit={event => { event.preventDefault(); submit(event.currentTarget, canPlan); }}>
      <header>
        <h2 id={`${id}-heading`}>{t("agentsWorkspace.newTask")}</h2>
        {canPlan && <p id={`${id}-hint`} className="agents-task-meta">{t("agentPipeline.board.planningHint")}</p>}
      </header>
      <fieldset className="agents-pipeline-task-fields" disabled={create.isPending}
        onInput={event => {
          const target = event.target;
          if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.value.trim()) {
            setMissing(previous => previous.filter(field => field !== target.name));
          }
        }}>
        {fields.map(field => {
          const fieldId = `${id}-${field.name}`;
          const invalid = missing.includes(field.name);
          const props = {
            defaultValue: related ? t(`agentPipeline.l4.repair.${field.name}`, { title: related.title }) : undefined,
            id: fieldId, name: field.name, required: true,
            placeholder: t(field.placeholder), "aria-invalid": invalid || undefined,
            "aria-describedby": invalid ? `${fieldId}-error` : undefined,
          };
          return <div key={field.name} className="agents-task-field">
            <label htmlFor={fieldId}>{t(field.label)}</label>
            {field.name === "title" ? <input {...props} data-modal-focus autoComplete="off" />
              : <textarea {...props} rows={3} wrap="soft" />}
            {invalid && <p id={`${fieldId}-error`} className="agents-task-error" role="alert">{t(field.required)}</p>}
          </div>;
        })}
        <details className="pipeline-advanced">
          <summary>{t("agentPipeline.l4.advanced")}</summary>
          <p className="agents-task-meta">{t("agentPipeline.l4.inherit")}</p>
          <label>{t("agentPipeline.l4.custom")}<textarea rows={2} name="verification" maxLength={2000} placeholder={t("agentPipeline.l4.autoCheck")} /></label>
          <label>{t("agentPipeline.l4.priority")}<select name="priority" defaultValue="0">
            <option value="1">{t("agentPipeline.l4.high")}</option>
            <option value="0">{t("agentPipeline.l4.normal")}</option>
            <option value="-1">{t("agentPipeline.l4.low")}</option>
          </select></label>
          <label>{t("agentPipeline.l4.budget")}<select name="budget" defaultValue="2">
            {[0, 1, 2, 3, 4].map(n => <option value={n} key={n}>{n}</option>)}
          </select></label>
          <label><input type="checkbox" name="confirmEach" />{t("agentPipeline.l4.confirmEach")}</label>
        </details>
      </fieldset>
      {create.isError && <p className="agents-task-error" role="alert">{parseAgentError(create.error).message}</p>}
      <footer className="agents-task-actions">
        <Button variant="secondary" disabled={create.isPending} onClick={dismiss}>{t("codeReview.cancel")}</Button>
        {canPlan && <Button variant="secondary" disabled={create.isPending} busy={create.isPending && !create.variables?.start}
          onClick={() => { if (formRef.current) submit(formRef.current, false); }}>
          {t("agentPipeline.board.saveDraft")}
        </Button>}
        <Button type="submit" variant="primary" disabled={create.isPending} busy={create.isPending && (!canPlan || create.variables?.start)}>
          {t(canPlan ? "agentPipeline.board.createAndPlan" : "agentPipeline.board.createTask")}
        </Button>
      </footer>
    </form>
  </ModalSurface>;
}
