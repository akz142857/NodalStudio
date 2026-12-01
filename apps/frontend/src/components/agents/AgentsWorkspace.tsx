import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { CodeReviewPlatform, CodeReviewProject } from "../../platform/code-review";
import { ActionIcon } from "../ActionIcon";
import { CodeReviewAgentsPanel } from "../code-view/agents/CodeReviewAgentsPanel";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import "./agents-workspace.css";

const EMPTY_API: CodeReviewPlatform = {
  current: () => Promise.resolve(null),
  choose: () => Promise.resolve(null),
  changes: () => Promise.resolve({ files: [], limited: false }),
  directory: () => Promise.resolve({ entries: [], limited: false }),
  file: () => Promise.resolve({ before: null, after: { state: "missing" }, evidence: null, indexOnly: false }),
};

export function AgentsWorkspace({
  codeReview,
  onOpenModelSettings,
  onOpenInTerminal,
}: {
  codeReview?: CodeReviewPlatform;
  onOpenModelSettings: () => void;
  onOpenInTerminal?: (target: { cwd?: string; relativePath?: string }) => void;
}) {
  const { t } = useI18n();
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const api = codeReview ?? EMPTY_API;

  const currentProjectQuery = useQuery({
    queryKey: codeReviewKeys.current,
    queryFn: () => api.current(),
    enabled: Boolean(codeReview),
    retry: false,
  });

  const savedProjectsQuery = useQuery({
    queryKey: codeReviewKeys.projects,
    queryFn: () => api.projects!.list(),
    enabled: Boolean(codeReview?.projects),
    retry: false,
  });

  const activeProject: CodeReviewProject | null = currentProjectQuery.data ?? null;

  const changesQuery = useQuery({
    queryKey: codeReviewKeys.changes(activeProject?.id ?? "none"),
    queryFn: () => api.changes(activeProject!.id),
    enabled: Boolean(codeReview && activeProject),
    retry: false,
  });

  const savedProjects = savedProjectsQuery.data?.projects ?? [];
  const activeWorktreePath = activeProject?.savedProjectId
    ? (savedProjects.find((p) => p.id === activeProject.savedProjectId)?.path ?? null)
    : null;

  const changedPaths = useMemo(
    () => (changesQuery.data?.files ?? []).map((f) => f.path),
    [changesQuery.data?.files],
  );

  const handleCopy = useCallback((text: string, notice?: string) => {
    void navigator.clipboard?.writeText(text).catch(() => undefined);
    setCopyNotice(notice ?? t("codeReview.copied"));
    window.setTimeout(() => setCopyNotice(null), 2600);
  }, [t]);

  async function handleSelectProject(savedId: string) {
    if (!codeReview?.projects) return;
    await codeReview.projects.open(savedId);
    void currentProjectQuery.refetch();
  }

  const repoKey = activeProject?.key ?? "global-workspace";
  const projectName = activeProject?.name ?? t("agentsWorkspace.globalScope");
  const baseCommit = changesQuery.data?.git?.baseline ?? activeProject?.baseline ?? null;
  const targetCommit = changesQuery.data?.git?.head ?? activeProject?.baseline ?? null;

  return (
    <section className="agents-workspace ds-surface" aria-label={t("agentsWorkspace.title")}>
      <aside className="agents-workspace-sidebar" aria-label={t("agentsWorkspace.projectsTitle")}>
        <header className="agents-workspace-sidebar-header">
          <div className="agents-workspace-brand">
            <ActionIcon name="ai" />
            <h2>{t("agentsWorkspace.title")}</h2>
          </div>
          <Button type="button" size="small" onClick={onOpenModelSettings}>
            {t("settings.category.model-connections")}
          </Button>
        </header>

        <div className="agents-workspace-section">
          <h3>{t("agentsWorkspace.activeProject")}</h3>
          {savedProjects.length > 0 ? (
            <ul className="agents-workspace-projects">
              {savedProjects.map((entry) => {
                const isSelected = activeProject?.savedProjectId === entry.id;
                return (
                  <li key={entry.id}>
                    <button
                      type="button"
                      className="agents-workspace-project-btn"
                      aria-current={isSelected ? "true" : undefined}
                      onClick={() => void handleSelectProject(entry.id)}
                    >
                      <ActionIcon name="folder" />
                      <span className="agents-workspace-project-name">{entry.name}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="agents-workspace-hint">
              {activeProject ? activeProject.name : t("agentsWorkspace.noProjectHint")}
            </p>
          )}
        </div>

        <div className="agents-workspace-section">
          <h3>{t("agentsWorkspace.contextSummary")}</h3>
          <dl className="agents-workspace-meta">
            <div>
              <dt>{t("agentsWorkspace.projectLabel")}</dt>
              <dd>{projectName}</dd>
            </div>
            {targetCommit && (
              <div>
                <dt>{t("codeReview.agents.versionAnchor")}</dt>
                <dd>{targetCommit.slice(0, 10)}</dd>
              </div>
            )}
            <div>
              <dt>{t("codeReview.changesLabel")}</dt>
              <dd>{String(changedPaths.length)}</dd>
            </div>
            {activeWorktreePath && (
              <div>
                <dt>{t("agentsWorkspace.worktreeLabel")}</dt>
                <dd title={activeWorktreePath}>{activeWorktreePath}</dd>
              </div>
            )}
          </dl>
        </div>

        {copyNotice && (
          <div className="agents-workspace-toast" role="status">
            {copyNotice}
          </div>
        )}
      </aside>

      <div className="agents-workspace-main">
        <header className="agents-workspace-toolbar">
          <div className="agents-workspace-toolbar-source">
            <ActionIcon name="folder" />
            <div>
              <strong>{projectName}</strong>
              <span>
                {targetCommit
                  ? `${targetCommit.slice(0, 10)} · ${t("codeReview.changesLabel")}: ${changedPaths.length}`
                  : `${t("codeReview.changesLabel")}: ${changedPaths.length}`}
              </span>
            </div>
          </div>
          <div className="agents-workspace-toolbar-actions">
            <Button type="button" size="small" onClick={onOpenModelSettings}>
              {t("codeReview.agents.manageConnections")}
            </Button>
          </div>
        </header>
        <div className="agents-workspace-canvas">
          <CodeReviewAgentsPanel
            layout="workspace"
            projectId={activeProject?.id ?? "global"}
            projectName={projectName}
            repoKey={repoKey}
            worktreePath={activeWorktreePath}
            changedPaths={changedPaths}
            baseCommit={baseCommit}
            targetCommit={targetCommit}
            api={api}
            onCopy={handleCopy}
            onOpenModelSettings={onOpenModelSettings}
            onOpenInTerminal={onOpenInTerminal}
          />
        </div>
      </div>
    </section>
  );
}
