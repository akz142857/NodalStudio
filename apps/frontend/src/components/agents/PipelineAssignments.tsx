import { useEffect, useId } from "react";
import { useI18n } from "../../i18n";
import { NATIVE_TOOL_LABELS, supportsEnforcedReadOnly, type AgentNativeTool, type PipelineEngine } from "../../platform/agent-engine-registry";
import type { NativeAgentModelCatalog } from "../../platform/agent-tools";
import type { PipelineAssignment, PipelineCollaboration } from "../code-view/agents/agent-types";
import { pipelineRunDisplayState, type PipelineRun } from "../../platform/agent-pipeline";
import { AgentEngineBrandIcon } from "./model-picker/AgentEngineBrandIcon";
import { ActionIcon } from "../ActionIcon";
import { getCatalogForTool } from "./model-picker/engine-capabilities";
import { reviewChangesRequested } from "./pipeline-progress";
import { formatCollaborationSummary, validateTeamAssignment } from "./pipeline-team";

export interface PipelineTeamChoices {
  lead?: { tool: AgentNativeTool; model: string | null };
  engines: readonly PipelineEngine[];
  catalogs: Partial<Record<PipelineEngine, NativeAgentModelCatalog>>;
  load: (tool: PipelineEngine) => void;
}

export function PipelineAssignments({ choices, pair, onChange }: {
  choices: PipelineTeamChoices;
  pair?: PipelineCollaboration;
  onChange: (next?: PipelineCollaboration) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const { engines, catalogs, load } = choices;
  const reviewers = engines.filter(supportsEnforcedReadOnly);
  useEffect(() => {
    if (pair) engines.forEach(load);
  }, [engines, load, pair]);
  if (!reviewers.length && !pair) return null;

  function toggle(enabled: boolean) {
    if (!enabled) return onChange();
    const developer = reviewers.length === 1
      ? engines.find(engine => engine !== reviewers[0]) ?? engines[0] : engines[0];
    const reviewer = reviewers.find(engine => engine !== developer) ?? reviewers[0];
    onChange({ developer: { engine: developer, model: null }, reviewer: { engine: reviewer, model: null } });
  }

  return <div className="pipeline-task-plan">
    <label className="pipeline-pair-toggle">
      <input type="checkbox" checked={!!pair} aria-expanded={!!pair} aria-describedby={id}
        onChange={event => toggle(event.target.checked)} />
      {t("agentPipeline.pair.title")}
    </label>
    {pair && choices.lead && <span className="pipeline-pair-lead">
      <AgentEngineBrandIcon tool={choices.lead.tool} />
      {t("agentPipeline.pair.lead")} · Lead · {NATIVE_TOOL_LABELS[choices.lead.tool]} · {choices.lead.model ?? t("agentsWorkspace.modelPicker.engineDefaultModel")}
    </span>}
    {pair && <div className="pipeline-pair-fields">
      {(["developer", "reviewer"] as const).map(role => {
        const selected = pair[role];
        const allowed = role === "developer" ? engines : reviewers;
        const key = (item: PipelineAssignment) => JSON.stringify([item.engine, item.model]);
        const groups = allowed.map(engine => ({
          engine, models: getCatalogForTool(catalogs, engine).models,
        }));
        const options: PipelineAssignment[] = groups.flatMap(({ engine, models }) => [
          { engine, model: null }, ...models.map(({ id }) => ({ engine, model: id })),
        ]);
        return <label key={role}>
          {t(`agentPipeline.team.${role}`)}
          <select value={key(selected)} aria-describedby={id}
            onChange={event => {
              const assignment = options.find(item => key(item) === event.currentTarget.value);
              if (assignment) onChange({ ...pair, [role]: assignment });
            }}>
            {(!allowed.some(engine => engine === selected.engine) || (selected.model && !groups.some(group =>
              group.engine === selected.engine && group.models.some(m => m.id === selected.model)))) &&
              <option value={key(selected)}>{NATIVE_TOOL_LABELS[selected.engine]} · {selected.model ?? t("agentsWorkspace.modelPicker.engineDefaultModel")}</option>}
            {groups.map(({ engine, models }) => <optgroup key={engine} label={NATIVE_TOOL_LABELS[engine]}>
              <option value={key({ engine, model: null })}>{NATIVE_TOOL_LABELS[engine]} · {t("agentsWorkspace.modelPicker.engineDefaultModel")}</option>
              {models.map(model => <option key={model.id} value={key({ engine, model: model.id })}>
                {NATIVE_TOOL_LABELS[engine]} · {model.displayName}
              </option>)}
            </optgroup>)}
          </select>
        </label>;
      })}
    </div>}
    <p id={id} className="agents-task-meta" aria-live="polite">
      {(() => {
        if (!pair) return t("agentPipeline.pair.auto");
        const check = validateTeamAssignment(pair, engines);
        if (check.ok) return t("agentPipeline.pair.hint");
        if (check.reason === "reviewer_unsupported" && check.invalidEngine) {
          const alternatives = check.alternatives.map(formatCollaborationSummary).join(" / ");
          return t("agentPipeline.pair.invalidReviewer", {
            engine: NATIVE_TOOL_LABELS[check.invalidEngine],
            alternatives: alternatives || t("agentPipeline.pair.chooseOther"),
          });
        }
        if (check.reason === "same_engine_same_model") return t("agentPipeline.pair.distinct");
        return t("agentPipeline.pair.unavailable");
      })()}
    </p>
  </div>;
}

export function PipelineAssignmentSummary({ pair, runs, jump }: {
  pair: PipelineCollaboration;
  runs: readonly PipelineRun[];
  jump: (run: PipelineRun) => void;
}) {
  const { t } = useI18n();
  return <div className="pipeline-pair-summary" role="group" aria-label={t("agentPipeline.pair.assigned")}>
    {(["developer", "reviewer"] as const).map(role => {
      const { engine, model } = pair[role];
      const steps = runs.filter(run => run.engine === engine && run.writes === (role === "developer")
        && (!run.model || run.model === model));
      const target = steps.find(run => ["claimed", "running"].includes(run.state))
        ?? steps.find(run => run.state !== "completed") ?? steps.at(-1);
      const content = <>
        <span className="pipeline-pair-lead"><AgentEngineBrandIcon tool={engine} />
          {t(role === "developer" ? "agentPipeline.pair.implement" : "agentPipeline.pair.review")}
          {target && <ActionIcon name="chevronRight" />}
        </span>
        <strong>{model ?? NATIVE_TOOL_LABELS[engine]}</strong>
        <small>{model ? NATIVE_TOOL_LABELS[engine] : t("agentsWorkspace.modelPicker.engineDefaultModel")}
          {target && " · " + (reviewChangesRequested(target) ? t("agentPipeline.progress.rework") : t(`agentPipeline.state.${pipelineRunDisplayState(target)}`))}
        </small>
      </>;
      return target
        ? <button key={role} type="button" data-state={target.state} onClick={() => jump(target)}>{content}</button>
        : <div key={role}>{content}</div>;
    })}
  </div>;
}
