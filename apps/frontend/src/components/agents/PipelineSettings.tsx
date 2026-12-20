import { DialogGrip } from "../../design-system/DialogGrip";
import { PIPELINE_ENGINES } from "../../platform/agent-engine-registry";
import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { updateAgentPipeline, type PipelineAction, type PipelineProjectLimits, type ProjectPipeline } from "../../platform/agent-pipeline";
import type { AutonomyLevel } from "../../platform/agent-cli-driver";
import { NATIVE_TOOL_LABELS, type AgentNativeTool } from "../code-view/agents/agent-types";
import { SchemaObjectMenu } from "../SchemaObjectMenu";
import { AgentEngineBrandIcon } from "./model-picker/AgentEngineBrandIcon";
import { AUTONOMY_LEVELS } from "./task-autonomy";
import { ActionIcon } from "../ActionIcon";
import type { useProjectPipeline } from "./use-project-pipeline";
import "./pipeline-settings.css";

const sections = ["capacity", "tests", "packaging", "verification"] as const;
type Section = typeof sections[number];
type Change = Extract<PipelineAction, { kind: "set_policy" | "configure" | "set_test_command" | "set_packaging" }>;
type Project = { repoKey: string; projectPath: string; projectName: string; installedTools?: readonly AgentNativeTool[] };

export function PipelineAutonomyMenu({ projectLevel, globalLevel, pending, onChange }: {
  projectLevel?: AutonomyLevel | null; globalLevel: AutonomyLevel; pending: boolean; onChange: (level: AutonomyLevel | "") => void;
}) {
  const { t } = useI18n();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const current = projectLevel ?? "";
  const level = current || globalLevel;
  const label = (item: AutonomyLevel | "") => item
    ? `${item} · ${t(`agentsWorkspace.orchestrator.autonomy${item}Label`)}`
    : t("agentPipeline.settings.inherit", { level: globalLevel });
  const description = (item: AutonomyLevel) => t(`agentsWorkspace.orchestrator.autonomy${item}Desc`);
  return <>
    <Button className="pipeline-level-trigger" size="small" variant="ghost"
      aria-label={t("agentPipeline.settings.autonomy")} aria-description={label(current)}
      title={t("agentPipeline.settings.levelHelp", { description: description(level) })}
      aria-haspopup="menu" aria-expanded={!!anchor} disabled={pending}
      onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          setAnchor(event.currentTarget);
        }
      }} onClick={event => setAnchor(anchor ? null : event.currentTarget)}>
      <ActionIcon name={level === "L4" ? "bolt" : "shield"} />
      {label(current)}<ActionIcon name="chevronDown" />
    </Button>
    {anchor && <SchemaObjectMenu anchor={anchor} focusChecked className="pipeline-level-menu"
      name={t("agentPipeline.settings.scope")} onClose={() => setAnchor(null)}
      actions={(["", ...AUTONOMY_LEVELS] as const).map(item => ({
        label: label(item), checked: current === item, separatorBefore: item === "L1",
        trailing: <small>{description(item || globalLevel)}</small>,
        run: () => { if (current !== item) onChange(item); },
      }))} />}
  </>;
}

export function PipelineSettings({
  pipeline,
  requestedSection,
  onConsumeRequest,
  ...project
}: Project & {
  pipeline: ReturnType<typeof useProjectPipeline>;
  requestedSection?: { section: Section; nonce: number } | null;
  onConsumeRequest?: (nonce: number) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [initialSection, setInitialSection] = useState<Section>("capacity");
  const [lastConsumedNonce, setLastConsumedNonce] = useState<number>();
  const trigger = useRef<HTMLButtonElement>(null);
  if (requestedSection && requestedSection.nonce !== lastConsumedNonce && pipeline.data) {
    setLastConsumedNonce(requestedSection.nonce);
    setInitialSection(requestedSection.section);
    setOpen(true);
  }
  useEffect(() => {
    if (requestedSection && lastConsumedNonce === requestedSection.nonce) {
      onConsumeRequest?.(requestedSection.nonce);
    }
  }, [lastConsumedNonce, onConsumeRequest, requestedSection]);
  const label = t("agentPipeline.detail.settings");
  return <>
    <Button ref={trigger} size="small" variant="ghost" aria-label={label} title={label}
      aria-haspopup="dialog" disabled={!pipeline.data} onClick={() => {
        setInitialSection("capacity");
        setOpen(true);
      }}>
      <ActionIcon name="settings" />
    </Button>
    {open && pipeline.data && <SettingsDialog key={`${initialSection}:${lastConsumedNonce ?? 0}`}
      {...project} data={pipeline.data} initialSection={initialSection} onClose={() => {
      setOpen(false);
      requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
    }} />}
  </>;
}

function readChange(section: Section, form: FormData, limits: PipelineProjectLimits): Change {
  const field = (key: string) => {
    const value = form.get(key);
    return typeof value === "string" ? value : "";
  };
  const lines = (key: string) => field(key).split(/\r?\n/).filter(Boolean);
  if (section === "capacity") {
    const next = { ...limits };
    for (const key of Object.keys(next) as (keyof PipelineProjectLimits)[]) {
      if (form.has(key)) next[key] = Number(field(key));
    }
    return { kind: "configure", limits: next };
  }
  if (section === "tests") return { kind: "set_test_command", command: form.has("enabled")
    ? { program: field("program").trim(), args: lines("args") } : null };
  return { kind: "set_packaging", config: form.has("enabled")
    ? { workflow: field("workflow").trim(), artifacts: lines("artifacts").map(name => name.trim()).filter(Boolean) } : null };
}

function SettingsDialog({ repoKey, projectPath, projectName, installedTools, data, initialSection = "capacity", onClose }: Project & {
  data: ProjectPipeline; initialSection?: Section; onClose: () => void;
}) {
  const { t } = useI18n();
  const heading = useId();
  const queryClient = useQueryClient();
  const [section, setSection] = useState<Section>(initialSection);
  // Keep the form's initial settings until the edit is saved or discarded.
  // Otherwise a polling refresh can silently replace the user's input.
  const [draft, setDraft] = useState<Pick<ProjectPipeline, "policy" | "limits" | "testCommand" | "packaging">>();
  const [leave, setLeave] = useState<Section | "close">();
  const save = useMutation({
    networkMode: "always",
    mutationFn: async (action: Change) => {
      if (!await updateAgentPipeline(projectPath, repoKey, action)) throw new Error(t("agentPipeline.settings.notSaved"));
    },
    onSuccess: async (_, action) => {
      const key = ["agent-pipeline", projectPath, repoKey];
      const patch = action.kind === "set_policy" ? { policy: { ...action.policy, revision: action.policy.revision + 1 } }
        : action.kind === "configure" ? { limits: action.limits }
        : action.kind === "set_test_command" ? { testCommand: action.command } : { packaging: action.config };
      queryClient.setQueryData<ProjectPipeline>(key, previous => previous && { ...previous, ...patch });
      setDraft(undefined);
      await queryClient.invalidateQueries({ queryKey: key });
    },
  });
  function go(next: Section | "close") {
    if (save.isPending || next === section) return;
    if (draft && !leave) { setLeave(next); return; }
    if (next === "close") { onClose(); return; }
    setLeave(undefined);
    setDraft(undefined);
    save.reset();
    setSection(next);
  }
  function markDirty() {
    if (!draft) setDraft({ policy: data.policy, limits: data.limits, testCommand: data.testCommand, packaging: data.packaging });
    save.reset();
  }
  const source = draft ?? data;
  const config = (project: typeof source) => section === "verification" ? project.policy : section === "capacity" ? project.limits
    : section === "tests" ? project.testCommand : project.packaging;
  const revision = JSON.stringify(config(source));
  const changed = revision !== JSON.stringify(config(data)) || source.policy?.revision !== data.policy?.revision;
  const title = t("agentPipeline.detail.settings");
  return <ModalSurface labelledBy={heading} onDismiss={() => leave ? setLeave(undefined) : go("close")}>
    <section className="ds-surface agents-task-dialog pipeline-settings">
      <header>
        <div>
          <h2 id={heading}>{title}</h2>
          <p><ActionIcon name="folder" /><span title={projectName}>{projectName} · {t("agentPipeline.detail.settingsScope")}</span></p>
        </div>
        <Button variant="ghost" data-modal-focus aria-label={t("settings.close")} disabled={save.isPending}
          onClick={() => leave ? setLeave(undefined) : go("close")}><ActionIcon name="close" /></Button>
      </header>
      <div className="pipeline-settings-sections" role="group" aria-label={title}>
        {sections.filter(item => item !== "verification" || data.policy).map(item => <button key={item} type="button" aria-pressed={section === item}
          disabled={save.isPending || !!leave} onClick={() => go(item)}>
          <ActionIcon name={item === "capacity" ? "chart" : item === "tests" ? "terminal" : item === "verification" ? "shield" : "github"} />
          {t(`agentPipeline.settings.${item}`)}
        </button>)}
      </div>
      <form key={section + revision} onChange={markDirty}
        onSubmit={event => {
          event.preventDefault();
          if (leave || changed || !draft || save.isPending) return;
          const form = new FormData(event.currentTarget);
          if (section === "verification" && draft.policy) {
            save.mutate({ kind: "set_policy", policy: { ...draft.policy, rollout: form.get("rollout") as typeof draft.policy.rollout } });
          } else {
            const action = readChange(section, form, source.limits);
            save.mutate(draft.policy && action.kind !== "set_policy" ? { ...action, revision: draft.policy.revision } : action);
          }
        }}>
        <div className="pipeline-settings-body">
          <fieldset disabled={save.isPending || !!leave}>
            {section === "verification" ? <>
              <legend>{t("agentPipeline.l4.mode")}</legend>
              <div className="pipeline-settings-group">
                {(["off", "observe", "verify", "auto"] as const).map(value =>
                  <label className="pipeline-verification-option" key={value}>
                    <input type="radio" name="rollout" value={value} defaultChecked={value === source.policy?.rollout} required />
                    <span><strong>{t(`agentPipeline.l4.${value}`)}</strong>
                      <small>{t(`agentPipeline.settings.${value}Hint`)}</small>
                    </span>
                  </label>)}
              </div>
              <p>{t("agentPipeline.l4.trust")}</p>
            </> : section === "capacity" ? <>
              <legend>{t("agentPipeline.capacity")}</legend>
              <div className="pipeline-settings-group">
                <CapacityRow field="project" initial={source.limits.project} onEdit={markDirty} />
                {PIPELINE_ENGINES.filter(tool => Object.hasOwn(source.limits, tool)).map(tool =>
                  <CapacityRow key={tool} field={tool} initial={source.limits[tool]}
                    installed={installedTools?.includes(tool)} onEdit={markDirty} />)}
              </div>
              <p>{t("agentPipeline.settings.capacityHint")}</p>
            </> : <OptionalSettings section={section} data={source} />}
          </fieldset>
        </div>
        {changed && <p role="alert">{t("agentPipeline.settings.changed")}</p>}
        {save.isError && <p role="alert">{String(save.error)}</p>}
        {leave ? <footer role="alert">
          <strong>{t("settings.unsaved.title")}</strong>
          <Button onClick={() => setLeave(undefined)}>{t("settings.unsaved.continue")}</Button>
          <Button variant="danger" onClick={() => go(leave)}>{t("settings.unsaved.discard")}</Button>
        </footer> : <footer>
          {save.isSuccess && <span role="status"><ActionIcon name="check" />{t("agentPipeline.detail.saved")}</span>}
          <Button disabled={save.isPending} onClick={() => go("close")}>{t("codeReview.cancel")}</Button>
          <Button type="submit" variant="primary" busy={save.isPending} disabled={!draft || changed}>
            {t(section === "verification" ? "agentPipeline.l4.save" : section === "capacity" ? "agentPipeline.saveCapacity" : section === "tests" ? "agentPipeline.saveTestCommand" : "agentPipeline.packaging.save")}
          </Button>
        </footer>}
      </form>
      <DialogGrip windowKey="pipeline-settings" minWidth={480} />
    </section>
  </ModalSurface>;
}

function CapacityRow({ field, initial, installed, onEdit }: {
  field: keyof PipelineProjectLimits; initial: number; installed?: boolean; onEdit: () => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(String(initial));
  const label = field === "project" ? t("agentPipeline.capacityTotal") : NATIVE_TOOL_LABELS[field];
  const max = 4_294_967_295;
  const count = Number(value);
  function step(delta: number) {
    setValue(String(Math.min(max, Math.max(1, Math.trunc(count) + delta))));
    onEdit();
  }
  return <div className="pipeline-capacity-row">
    {field === "project" ? <strong>{label}</strong> : <>
      <AgentEngineBrandIcon tool={field} />{label}
      {installed !== undefined && <small>{t(installed ? "agentsWorkspace.installedBadge" : "agentPipeline.settings.missing")}</small>}
    </>}
    <div className="pipeline-stepper">
      <button type="button" aria-label={t("agentPipeline.settings.decrease", { label })}
        disabled={count <= 1} onClick={() => step(-1)}><ActionIcon name="remove" /></button>
      <input type="number" aria-label={label} name={field} min={1} max={max} required value={value}
        onChange={event => setValue(event.target.value)} />
      <button type="button" aria-label={t("agentPipeline.settings.increase", { label })}
        disabled={count >= max} onClick={() => step(1)}><ActionIcon name="add" /></button>
    </div>
  </div>;
}

function OptionalSettings({ section, data }: { section: "tests" | "packaging"; data: Pick<ProjectPipeline, "testCommand" | "packaging"> }) {
  const { t } = useI18n();
  const test = section === "tests";
  const configured = Boolean(test ? data.testCommand : data.packaging);
  const [enabled, setEnabled] = useState(configured);
  return <>
    <legend>{t(test ? "agentPipeline.testConfiguration" : "agentPipeline.packaging.configuration")}</legend>
    <label className="pipeline-settings-switch">
      <strong>{t(test ? "agentPipeline.settings.enableTests" : "agentPipeline.settings.enablePackaging")}</strong>
      <input type="checkbox" className="ds-switch" name="enabled" checked={enabled} onChange={event => setEnabled(event.target.checked)} />
    </label>
    <p>{t(test ? "agentPipeline.settings.testHint" : "agentPipeline.settings.packagingHint")}</p>
    <div className="pipeline-settings-fields">
      {test ? <>
        <label>{t("agentPipeline.testProgram")}
          <input name="program" disabled={!enabled} required pattern=".*\S.*" defaultValue={data.testCommand?.program} placeholder="pnpm" />
        </label>
        <label>{t("agentPipeline.testArguments")}
          <textarea disabled={!enabled} rows={3} name="args" defaultValue={data.testCommand?.args.join("\n")} placeholder="test" />
        </label>
        <p>{t("agentPipeline.testNotice")}</p>
      </> : <>
        <label>{t("agentPipeline.packaging.workflow")}
          <input name="workflow" disabled={!enabled} required pattern=".*\S.*" maxLength={128} defaultValue={data.packaging?.workflow} placeholder="package.yml" />
        </label>
        <label>{t("agentPipeline.packaging.artifacts")}
          <textarea rows={3} name="artifacts" placeholder="desktop-build" disabled={!enabled} required defaultValue={data.packaging?.artifacts.join("\n")} />
        </label>
        <p>{t("agentPipeline.packaging.artifactSha", { expression: "${{ github.sha }}" })}</p>
      </>}
    </div>
    {!enabled && configured && <p role="status">{t("agentPipeline.settings.clear")}</p>}
  </>;
}
