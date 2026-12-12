import { useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { updateAgentPipeline, type PipelineAction, type ProjectPipeline } from "../../platform/agent-pipeline";
import { ActionIcon } from "../ActionIcon";
import type { useProjectPipeline } from "./use-project-pipeline";
import "./pipeline-settings.css";

const sections = ["capacity", "tests", "packaging", "verification"] as const;
type Section = typeof sections[number];
type Change = Extract<PipelineAction, { kind: "set_policy" | "configure" | "set_test_command" | "set_packaging" }>;
type Project = { repoKey: string; projectPath: string; projectName: string };

export function PipelineSettings({ pipeline, ...project }: Project & { pipeline: ReturnType<typeof useProjectPipeline> }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = t("agentPipeline.detail.settings");
  return <>
    <Button ref={trigger} size="small" variant="ghost" aria-label={label} title={label}
      aria-haspopup="dialog" disabled={!pipeline.data} onClick={() => setOpen(true)}>
      <ActionIcon name="settings" />
    </Button>
    {open && pipeline.data && <SettingsDialog {...project} data={pipeline.data} onClose={() => {
      setOpen(false);
      requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
    }} />}
  </>;
}

function readChange(section: Section, form: FormData): Change {
  const field = (key: string) => {
    const value = form.get(key);
    return typeof value === "string" ? value : "";
  };
  const lines = (key: string) => field(key).split(/\r?\n/).filter(Boolean);
  if (section === "capacity") return { kind: "configure", limits: {
    project: Number(field("project")), codex: Number(field("codex")),
    claude_code: Number(field("claude_code")), antigravity: Number(field("antigravity")),
  } };
  if (section === "tests") return { kind: "set_test_command", command: form.has("enabled")
    ? { program: field("program").trim(), args: lines("args") } : null };
  return { kind: "set_packaging", config: form.has("enabled")
    ? { workflow: field("workflow").trim(), artifacts: lines("artifacts").map(name => name.trim()).filter(Boolean) } : null };
}

function SettingsDialog({ repoKey, projectPath, projectName, data, onClose }: Project & {
  data: ProjectPipeline; onClose: () => void;
}) {
  const { t } = useI18n();
  const heading = useId();
  const queryClient = useQueryClient();
  const [section, setSection] = useState<Section>("capacity");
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
          <p><ActionIcon name="folder" />{projectName} · {t("agentPipeline.detail.settingsScope")}</p>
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
      <form key={section + revision} onChange={() => {
        if (!draft) setDraft({ policy: data.policy, limits: data.limits, testCommand: data.testCommand, packaging: data.packaging });
        save.reset();
      }}
        onSubmit={event => {
          event.preventDefault();
          if (leave || changed || !draft || save.isPending) return;
          const form = new FormData(event.currentTarget);
          if (section === "verification" && draft.policy) {
            save.mutate({ kind: "set_policy", policy: { ...draft.policy, rollout: form.get("rollout") as typeof draft.policy.rollout } });
          } else {
            const action = readChange(section, form);
            save.mutate(draft.policy && action.kind !== "set_policy" ? { ...action, revision: draft.policy.revision } : action);
          }
        }}>
        <fieldset disabled={save.isPending || !!leave}>
          {section === "verification" ? <>
            <legend>{t("agentPipeline.settings.verification")}</legend>
            <div>
              <label>{t("agentPipeline.l4.mode")}
                <select name="rollout" defaultValue={source.policy?.rollout}>
                  {(["off", "observe", "verify", "auto"] as const).map(value =>
                    <option value={value} key={value}>{t(`agentPipeline.l4.${value}`)}</option>)}
                </select>
              </label>
              <p>{t("agentPipeline.l4.hint")}</p>
              <p>{t("agentPipeline.l4.trust")}</p>
            </div>
          </> : section === "capacity" ? <>
            <legend>{t("agentPipeline.capacity")}</legend>
            <div className="pipeline-limit-list">
              {(["project", "codex", "claude_code", "antigravity"] as const).map(field =>
                <label key={field}>
                  {t(field === "project" ? "agentPipeline.capacityTotal" : `agentPipeline.engine.${field}`)}
                  <input type="number" name={field} min={1} max={4_294_967_295} required defaultValue={source.limits[field]} />
                </label>)}
            </div>
            <p>{t("agentPipeline.settings.capacityHint")}</p>
          </> : <OptionalSettings section={section} data={source} />}
        </fieldset>
        {changed && <p role="alert">{t("agentPipeline.settings.changed")}</p>}
        {save.isError && <p role="alert">{String(save.error)}</p>}
        {leave ? <footer role="alert">
          <strong>{t("settings.unsaved.title")}</strong>
          <Button onClick={() => setLeave(undefined)}>{t("settings.unsaved.continue")}</Button>
          <Button variant="danger" onClick={() => go(leave)}>{t("settings.unsaved.discard")}</Button>
        </footer> : <footer>
          {save.isSuccess && <span role="status"><ActionIcon name="check" />{t("agentPipeline.detail.saved")}</span>}
          <Button type="submit" variant="primary" busy={save.isPending} disabled={!draft || changed}>
            {t(section === "verification" ? "agentPipeline.l4.save" : section === "capacity" ? "agentPipeline.saveCapacity" : section === "tests" ? "agentPipeline.saveTestCommand" : "agentPipeline.packaging.save")}
          </Button>
        </footer>}
      </form>
    </section>
  </ModalSurface>;
}

function OptionalSettings({ section, data }: { section: "tests" | "packaging"; data: Pick<ProjectPipeline, "testCommand" | "packaging"> }) {
  const { t } = useI18n();
  const test = section === "tests";
  const configured = Boolean(test ? data.testCommand : data.packaging);
  const [enabled, setEnabled] = useState(configured);
  return <>
    <legend>{t(test ? "agentPipeline.testConfiguration" : "agentPipeline.packaging.configuration")}</legend>
    <label className="pipeline-settings-switch">
      <input type="checkbox" name="enabled" checked={enabled} onChange={event => setEnabled(event.target.checked)} />
      {t(test ? "agentPipeline.settings.enableTests" : "agentPipeline.settings.enablePackaging")}
    </label>
    <p>{t(test ? "agentPipeline.settings.testHint" : "agentPipeline.settings.packagingHint")}</p>
    <div hidden={!enabled}>
      {test ? <>
        <label>{t("agentPipeline.testProgram")}
          <input name="program" disabled={!enabled} required pattern=".*\S.*" defaultValue={data.testCommand?.program} placeholder="pnpm" />
        </label>
        <label>{t("agentPipeline.testArguments")}
          <textarea disabled={!enabled} rows={4} name="args" defaultValue={data.testCommand?.args.join("\n")} placeholder="test" />
        </label>
        <p>{t("agentPipeline.testNotice")}</p>
      </> : <>
        <label>{t("agentPipeline.packaging.workflow")}
          <input name="workflow" disabled={!enabled} required pattern=".*\S.*" maxLength={128} defaultValue={data.packaging?.workflow} placeholder="package.yml" />
        </label>
        <label>{t("agentPipeline.packaging.artifacts")}
          <textarea rows={3} name="artifacts" disabled={!enabled} required defaultValue={data.packaging?.artifacts.join("\n")} />
        </label>
        <p>{t("agentPipeline.packaging.artifactSha", { expression: "${{ github.sha }}" })}</p>
      </>}
    </div>
    {!enabled && configured && <p role="status">{t("agentPipeline.settings.clear")}</p>}
  </>;
}
