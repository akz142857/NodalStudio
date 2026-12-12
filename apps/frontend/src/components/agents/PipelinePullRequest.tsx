import { useEffect, useRef } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { normalizeGitHubCheckTone, useGitHubTaskStatusSync } from "../../lib/github-sync";
import { updateAgentPipeline, type PipelineCiFailure, type PipelinePackagingConfig, type PipelineHandoff } from "../../platform/agent-pipeline";
import { openPlatformExternalUrl } from "../../platform/open-external-url";
import { notifyAgentRecordsChanged } from "../code-view/agents/agent-storage";
import type { AgentTaskRecord } from "../code-view/agents/agent-types";
import { PipelinePackaging } from "./PipelinePackaging";

export function PipelinePullRequest({
  task, verification, offline, onRework, packaging,
}: {
  task: AgentTaskRecord;
  verification: (Pick<PipelineHandoff, "planId" | "planVersion" | "headSha"> & { projectPath: string }) | null;
  offline?: boolean;
  onRework?: (failure: PipelineCiFailure) => void;
  packaging?: PipelinePackagingConfig | null;
}) {
  const { t } = useI18n();
  const reference = task.externalRef;
  const number = reference?.linkedPrNumber;
  const status = useGitHubTaskStatusSync({
    host: reference?.host, owner: reference?.owner, repo: reference?.repo,
    kind: "pr", number, enabled: Boolean(number), cacheOnly: offline, visible: true, pollChecks: true,
  });
  const remote = status.data;
  const headMatches = Boolean(remote?.headSha && remote.headSha === verification?.headSha);
  const historical = !headMatches && Boolean(remote?.headSha && remote.headSha === reference?.pipelineVerifiedHeadSha);
  const finalizing = useRef<string | null>(null);
  useEffect(() => {
    if (!reference || !number || !remote?.headSha || offline || status.error || !headMatches || !verification
      || !remote.mergeConfirmed || remote.state !== "merged"
      || remote.kind !== "pr" || remote.number !== number || task.stage === "done") return;
    const { projectPath, planId, planVersion } = verification;
    const proof = {
      host: reference.host, owner: reference.owner, repo: reference.repo, number, headSha: remote.headSha,
      taskId: task.id, taskRevision: task.revision, planId, planVersion,
    };
    const key = JSON.stringify(proof);
    if (finalizing.current === key) return;
    finalizing.current = key;
    void updateAgentPipeline(projectPath, task.repoKey, { kind: "confirm_merge", proof })
      .then(changed => { if (changed) notifyAgentRecordsChanged(); })
      .catch(() => { /* Retry on the next refresh. */ })
      .finally(() => { if (finalizing.current === key) finalizing.current = null; });
  }, [reference, number, remote, offline, status.error, headMatches, verification, task.id, task.revision, task.repoKey, task.stage]);

  if (!reference || !number) return null;
  const checksPending = Boolean(status.error || status.isRateLimitPaused || offline || remote?.checksError
    || (remote && !remote.checksSyncedAt));
  const tone = headMatches && !checksPending ? normalizeGitHubCheckTone(remote?.checkState ?? null) : "unknown";
  const label = remote?.state === "merged" ? t("codeReview.tasks.mergedBadge")
    : remote?.state === "closed" ? t("codeReview.tasks.closedBadge")
    : historical ? t("agentPipeline.ciHistorical")
    : remote?.headSha && !headMatches ? t("agentPipeline.prHeadNeedsVerification")
    : tone === "success" ? t("activeTask.ciPassing")
    : tone === "failure" ? t("activeTask.ciFailing")
    : tone === "pending" ? t("activeTask.ciPending")
    : t("agentPipeline.ciUnavailable");
  const failure = tone === "failure" && remote?.headSha && remote.state === "open"
    ? {
      headSha: remote.headSha,
      number,
      checks: remote.checks.filter(check => check.conclusion && !["success", "neutral", "skipped"].includes(check.conclusion)),
    } : null;
  return <div className="agents-task-field">
    <strong>{label}</strong>
    {tone === "success" && remote?.state === "open" && !remote.isDraft && <p>{t("agentPipeline.awaitingMerge")}</p>}
    {remote?.headSha && <p><code>{remote.headSha.slice(0, 12)}</code></p>}
    {remote?.state === "merged" && !headMatches && <p>{t(historical
      ? "agentPipeline.ciHistorical" : "agentPipeline.prHeadNeedsVerification")}</p>}
    {remote?.checksSyncedAt && <p>{t("agentPipeline.ciSynced", { time: new Date(remote.checksSyncedAt).toLocaleString() })}</p>}
    {checksPending && <p role="status">{t("agentPipeline.ciRefreshPending")}</p>}
    {(headMatches || historical) && remote?.checks.length ? <ul>{remote.checks.map((check, index) =>
      <li key={`${check.name}:${index}`}>{check.name} · {check.conclusion ?? check.status}</li>)}</ul> : null}
    {reference.linkedPrUrl && <Button size="small" variant="ghost" onClick={() => openPlatformExternalUrl(reference.linkedPrUrl ?? "")}>
      {t("agentPipeline.openPr", { number })}
    </Button>}
    {!offline && <Button size="small" variant="ghost" disabled={status.isFetching} onClick={() => void status.refreshNow()}>
      {t("activeTask.refreshLiveStatus")}
    </Button>}
    {failure && onRework &&
      <Button size="small" onClick={() => onRework(failure)}>{t("agentPipeline.reworkFailedCi")}</Button>}
    {packaging && (remote?.state === "merged" && remote.mergeCommitSha && remote.baseBranch
      ? <PipelinePackaging reference={reference} config={packaging} sha={remote.mergeCommitSha}
        branch={remote.baseBranch} refreshPaused={Boolean(offline || status.error || status.isRateLimitPaused)} />
      : <p>{t("agentPipeline.packaging.waitingForMerge")}</p>)}
  </div>;
}
