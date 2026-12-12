import { useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { PipelinePackagingConfig } from "../../platform/agent-pipeline";
import { githubGetPackagingStatus, parseGitHubError } from "../../platform/github";
import { openPlatformExternalUrl } from "../../platform/open-external-url";
import type { GitHubExternalRef } from "../code-view/agents/agent-types";

export function PipelinePackaging({ reference, config, sha, branch, refreshPaused }: {
  reference: GitHubExternalRef;
  config: PipelinePackagingConfig;
  sha: string;
  branch: string;
  refreshPaused: boolean;
}) {
  const { t, formatDate } = useI18n();
  const { host, owner, repo } = reference;
  const required = [...new Set(config.artifacts.map(name => name.replaceAll("${{ github.sha }}", sha)))];
  const input = { host, owner, repo, sha, branch, workflow: config.workflow, artifacts: required };
  const key = ["agent-pipeline-packaging", input];
  const manual = useRef(false);
  const status = useQuery({
    queryKey: key,
    enabled: !refreshPaused,
    queryFn: () => {
      const background = !manual.current;
      manual.current = false;
      return githubGetPackagingStatus({ ...input, background });
    },
    retry: false,
    staleTime: 30_000,
    refetchInterval: query => {
      const code = query.state.error && parseGitHubError(query.state.error).code;
      if (code && ["forbidden", "not_found", "rate_limited", "sso_required", "unauthenticated"].includes(code)) {
        return false;
      }
      return query.state.data?.run?.status === "completed" && !code ? 300_000 : 30_000;
    },
  });
  const cached = useQuery({
    queryKey: [...key, "cache"],
    enabled: !status.data && Boolean(refreshPaused || status.error),
    queryFn: () => githubGetPackagingStatus({ ...input, background: true, cacheOnly: true }),
    networkMode: "always",
    retry: false,
  });
  const snapshot = status.data ?? cached.data;
  const evidence = snapshot?.sha === sha ? snapshot : undefined;
  const run = evidence?.run;
  const names = new Set(evidence?.artifacts.map(artifact => artifact.name));
  const label = !run ? "waiting" : run.status !== "completed" ? "running"
    : run.conclusion !== "success" ? "failed"
    : required.every(name => names.has(name)) ? "ready" : "artifactsMissing";
  const error = status.error ? parseGitHubError(status.error) : null;
  return <details className="agents-task-disclosure">
    <summary>{t(`agentPipeline.packaging.${label}`)}</summary>
    <p>{config.workflow} · <code>{sha.slice(0, 12)}</code></p>
    {evidence && <p>{t("agentPipeline.ciSynced", { time: formatDate(evidence.fetchedAt) })}</p>}
    {(refreshPaused || error) && <p role="status">{t("agentPipeline.ciRefreshPending")}</p>}
    {error?.message && <p>{error.message}</p>}
    {run?.conclusion && <p>{t("agentPipeline.packaging.conclusion", { conclusion: run.conclusion })}</p>}
    {run?.conclusion === "success" && <ul>{required.map(name =>
      <li key={name}>{name} · {t(names.has(name) ? "agentPipeline.packaging.available" : "agentPipeline.packaging.missing")}</li>)}</ul>}
    {run && <Button size="small" variant="ghost" onClick={() => openPlatformExternalUrl(`https://${host}/${owner}/${repo}/actions/runs/${run.id}`)}>
      {t("agentPipeline.packaging.openWorkflow")}
    </Button>}
    {!refreshPaused && <Button size="small" variant="ghost" disabled={status.isFetching} onClick={() => {
      manual.current = true;
      void status.refetch();
    }}>{t("activeTask.refreshLiveStatus")}</Button>}
  </details>;
}
