import { useId } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { PipelineAction, PipelineProjectLimits, ProjectPipeline } from "../../platform/agent-pipeline";
import { ActionIcon } from "../ActionIcon";

const capacityFields = ["project", "codex", "claude_code", "antigravity"] as const;

export function PipelineSettings({ data, packagingEnabled, onSave, onDismiss, busy, error, saved }: {
  data: ProjectPipeline;
  packagingEnabled: boolean;
  onSave: (action: PipelineAction) => void;
  onDismiss: () => void;
  busy: boolean;
  error: Error | null;
  saved: boolean;
}) {
  const { t } = useI18n();
  const heading = useId();
  const { limits, testCommand, packaging } = data;
  return <ModalSurface labelledBy={heading} onDismiss={onDismiss}>
    <section className="ds-surface agents-task-dialog agents-task-form pipeline-settings">
      <header>
        <h2 id={heading}>{t("agentPipeline.detail.settings")}</h2>
        <Button variant="ghost" data-modal-focus aria-label={t("settings.close")} onClick={onDismiss}><ActionIcon name="close" /></Button>
      </header>
      <p className="agents-task-meta">{t("agentPipeline.detail.settingsScope")}</p>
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
          onSave({ kind: "configure", limits: nextLimits });
        }}>
          {capacityFields.map(field => <label key={field} className="agents-task-field">
            {t(field === "project" ? "agentPipeline.capacityTotal" : `agentPipeline.engine.${field}`)}
            <input type="number" name={field} min={1} max={4_294_967_295} required defaultValue={limits[field]} />
          </label>)}
          <Button type="submit" size="small" variant="ghost" disabled={busy}>{t("agentPipeline.saveCapacity")}</Button>
        </form>
      </details>}
      <details className="agents-task-disclosure">
        <summary>{t("agentPipeline.testConfiguration")}</summary>
        <form key={JSON.stringify(testCommand ?? null)} onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const executable = data.get("program");
          const argumentsText = data.get("args");
          const program = typeof executable === "string" ? executable.trim() : "";
          const args = typeof argumentsText === "string" ? argumentsText.split(/\r?\n/).filter(argument => argument.length > 0) : [];
          onSave({ kind: "set_test_command", command: program ? { program, args } : null });
        }}>
          <label className="agents-task-field">
            {t("agentPipeline.testProgram")}
            <input name="program" defaultValue={testCommand?.program} placeholder="pnpm" />
          </label>
          <label className="agents-task-field">
            {t("agentPipeline.testArguments")}
            <textarea name="args" defaultValue={testCommand?.args.join("\n")} placeholder="test" />
          </label>
          <Button type="submit" size="small" variant="ghost" disabled={busy}>{t("agentPipeline.saveTestCommand")}</Button>
        </form>
      </details>
      {packagingEnabled && <details className="agents-task-disclosure">
        <summary>{t("agentPipeline.packaging.configuration")}</summary>
        <form key={JSON.stringify(packaging ?? null)} onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const workflowField = data.get("workflow");
          const artifactField = data.get("artifacts");
          const workflow = typeof workflowField === "string" ? workflowField.trim() : "";
          const artifacts = typeof artifactField === "string" ? artifactField.split(/\r?\n/).map(name => name.trim()).filter(Boolean) : [];
          onSave({ kind: "set_packaging", config: workflow || artifacts.length ? { workflow, artifacts } : null });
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
          <Button type="submit" size="small" variant="ghost" disabled={busy}>
            {t("agentPipeline.packaging.save")}
          </Button>
        </form>
      </details>}
      {error && <p role="alert">{error.message}</p>}
      {saved && <p role="status">{t("agentPipeline.detail.saved")}</p>}
    </section>
  </ModalSurface>;
}
