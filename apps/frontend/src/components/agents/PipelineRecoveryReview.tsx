import { DialogGrip } from "../../design-system/DialogGrip";
import { useId } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { inspectAgentPipelineRecovery, type PipelineRecovery } from "../../platform/agent-pipeline";
import { ActionIcon } from "../ActionIcon";

export function PipelineRecoveryReview({ projectPath, repoKey, runId, title, busy, onViewChanges, onConfirm }: {
  projectPath: string; repoKey: string; runId: string; title: string; busy: boolean;
  onViewChanges?: () => void;
  onConfirm: (preview: PipelineRecovery) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const heading = useId();
  const inspect = useMutation({
    mutationFn: () => inspectAgentPipelineRecovery(projectPath, repoKey, runId),
    networkMode: "always",
  });
  const confirm = useMutation({
    mutationFn: async (preview: PipelineRecovery) => {
      if (!await onConfirm(preview)) throw new Error(t("agentPipeline.recoveryStale"));
    },
    onSuccess: () => inspect.reset(),
    networkMode: "always",
  });
  const preview = inspect.data;
  const locked = busy || confirm.isPending;
  const close = () => {
    if (!confirm.isPending) {
      inspect.reset();
      confirm.reset();
    }
  };
  const label = t("agentPipeline.inspectRecovery");
  return <>
    <Button size="small" aria-haspopup="dialog" disabled={busy} onClick={() => inspect.mutate()}>
      <ActionIcon name="history" />{label}<ActionIcon name="chevronRight" />
    </Button>
    {!inspect.isIdle && <ModalSurface labelledBy={heading} onDismiss={close}>
      <section className="ds-surface agents-task-dialog pipeline-recovery">
        <header>
          <h2 id={heading}>{label}</h2>
          <p>{title}</p>
        </header>
        <div className="pipeline-recovery-body" aria-busy={inspect.isPending}>
          {inspect.isPending && <p role="status">{t("agentPipeline.recoveryChecking")}</p>}
          {preview && <>
            <div className="pipeline-recovery-summary" data-tone={preview.requiresReapproval ? "warning" : "success"}>
              <ActionIcon name={preview.requiresReapproval ? "warning" : "check"} />
              <div>
                <strong>{t(preview.requiresReapproval ? "agentPipeline.recoveryChanged" : "agentPipeline.recoveryMatched")}</strong>
                <p>{t(preview.requiresReapproval ? "agentPipeline.recoveryReapproval" : "agentPipeline.recoveryReady")}</p>
              </div>
            </div>
            <div className="pipeline-recovery-files">
              <h3>{t("agentPipeline.recoveryChanges", { count: preview.workspace.dirtyFiles.length })}</h3>
              {onViewChanges && preview.workspace.dirtyFiles.length > 0 &&
                <Button variant="ghost" size="small" disabled={locked} onClick={() => { close(); onViewChanges(); }}>
                  <ActionIcon name="diff" />{t("agentPipeline.detail.local")}
                </Button>}
            </div>
            {preview.workspace.dirtyFiles.length > 0 && <ul>
              {preview.workspace.dirtyFiles.map(path => <li key={path}><ActionIcon name="document" /><code>{path}</code></li>)}
            </ul>}
            <dl>
              {preview.workspace.headCommit && <div><dt>HEAD</dt><dd><code>{preview.workspace.headCommit}</code></dd></div>}
              <div><dt>{t("agentPipeline.recoveryFingerprint")}</dt><dd><code>{preview.workspace.fingerprint}</code></dd></div>
            </dl>
          </>}
        </div>
        <footer>
          {(inspect.isError || confirm.isError) && <p role="alert">{String(inspect.error ?? confirm.error)}</p>}
          <Button data-modal-focus disabled={confirm.isPending} onClick={close}>{t("codeReview.cancel")}</Button>
          {inspect.isError || confirm.isError
            ? <Button variant="primary" disabled={locked} onClick={() => { confirm.reset(); inspect.mutate(); }}>
              <ActionIcon name="refresh" />{t("agentPipeline.recoveryRecheck")}
            </Button>
            : preview && <Button variant="primary" disabled={locked} busy={confirm.isPending} onClick={() => confirm.mutate(preview)}>
              <ActionIcon name={preview.requiresReapproval ? "check" : "play"} />
              {t(preview.requiresReapproval ? "agentPipeline.reviewed" : "agentPipeline.resumeStep")}
            </Button>}
        </footer>
        <DialogGrip windowKey="pipeline-recovery" minWidth={440} />
      </section>
    </ModalSurface>}
  </>;
}
