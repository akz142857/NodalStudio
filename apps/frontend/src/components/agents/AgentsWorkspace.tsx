import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type { CodeReviewPlatform, CodeReviewProject } from "../../platform/code-review";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type { DatabaseSnapshot, SemanticBundle } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import { CodeReviewAgentsPanel } from "../code-view/agents/CodeReviewAgentsPanel";
import { computeDiffFingerprint, isVersionOutdated } from "../code-view/agents/agent-handoff";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  generateAgentRecordId,
  listAgentConnections,
  listAgentRoles,
  listAgentTasks,
  saveAgentTask,
} from "../code-view/agents/agent-storage";
import {
  DEFAULT_AGENT_ROLE_KEYS,
  type AgentConnectionRecord,
  type AgentRoleKey,
  type AgentRoleRecord,
  type AgentTaskRecord,
} from "../code-view/agents/agent-types";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import {
  compileAgentDatabaseContext,
  EMPTY_DB_CONTEXT_SELECTION,
  formatTableId,
  listSnapshotTables,
  MAX_DB_CONTEXT_CHARS,
  sanitizeLogicalDatabaseName,
  type AgentDbContextSelection,
} from "./agent-db-context";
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
  snapshot,
  semantics,
  ontologyDefinitions = [],
  onOpenModelSettings,
  onOpenInTerminal,
}: {
  codeReview?: CodeReviewPlatform;
  snapshot?: DatabaseSnapshot;
  semantics?: SemanticBundle;
  ontologyDefinitions?: readonly ConfirmedDefinition[];
  onOpenModelSettings: () => void;
  onOpenInTerminal?: (target: { cwd?: string; relativePath?: string }) => void;
}) {
  const { t } = useI18n();
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [selectedRoleKey, setSelectedRoleKey] = useState<AgentRoleKey>("plan");
  const [selectedTaskId, setSelectedTaskId] = useState<string>("");
  const [tasks, setTasks] = useState<AgentTaskRecord[]>([]);
  const [roles, setRoles] = useState<AgentRoleRecord[]>([]);
  const [connections, setConnections] = useState<AgentConnectionRecord[]>([]);
  const [creatingTask, setCreatingTask] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskGoal, setNewTaskGoal] = useState("");

  // Collapsible Right Shared Context Dock
  const [contextDockOpen, setContextDockOpen] = useState(true);
  const [dbSelectionBySource, setDbSelectionBySource] = useState<Record<string, AgentDbContextSelection>>({});
  const [tableFilter, setTableFilter] = useState("");
  const [includeChangedSummary, setIncludeChangedSummary] = useState(true);

  const snapshotSourceId = snapshot?.sourceId ?? "";
  const dbSelection = dbSelectionBySource[snapshotSourceId] ?? EMPTY_DB_CONTEXT_SELECTION;
  const setDbSelection = useCallback(
    (updater: AgentDbContextSelection | ((prev: AgentDbContextSelection) => AgentDbContextSelection)) => {
      setDbSelectionBySource((prev) => {
        const current = prev[snapshotSourceId] ?? EMPTY_DB_CONTEXT_SELECTION;
        const next = typeof updater === "function" ? updater(current) : updater;
        return { ...prev, [snapshotSourceId]: next };
      });
    },
    [snapshotSourceId],
  );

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

  const repoKey = activeProject?.key ?? "global-workspace";
  const projectName = activeProject?.name ?? t("agentsWorkspace.globalScope");
  const baseCommit = changesQuery.data?.git?.baseline ?? activeProject?.baseline ?? null;
  const targetCommit = changesQuery.data?.git?.head ?? activeProject?.baseline ?? null;
  const currentFingerprint = useMemo(
    () => computeDiffFingerprint(changedPaths, targetCommit),
    [changedPaths, targetCommit],
  );

  useEffect(() => {
    let active = true;
    const load = async () => {
      const [taskList, roleList, connList] = await Promise.all([
        listAgentTasks(repoKey),
        listAgentRoles(repoKey),
        listAgentConnections(),
      ]);
      if (!active) return;
      setTasks(taskList);
      setRoles(roleList);
      setConnections(connList);
      setSelectedTaskId((current) => (
        current && taskList.some((item) => item.id === current)
          ? current
          : (taskList[0]?.id ?? "")
      ));
    };
    void load();
    const onChange = () => {
      void load();
    };
    window.addEventListener(AGENT_RECORDS_CHANGED_EVENT, onChange);
    return () => {
      active = false;
      window.removeEventListener(AGENT_RECORDS_CHANGED_EVENT, onChange);
    };
  }, [repoKey]);

  const roleLabels = useMemo<Record<AgentRoleKey, string>>(() => ({
    plan: t("codeReview.agents.role.plan"),
    develop: t("codeReview.agents.role.develop"),
    review: t("codeReview.agents.role.review"),
    test: t("codeReview.agents.role.test"),
  }), [t]);

  const logicalDbName = useMemo(
    () => (snapshot ? sanitizeLogicalDatabaseName(snapshot.database.name, snapshot.database.databaseType) : null),
    [snapshot],
  );

  const allTables = useMemo(() => listSnapshotTables(snapshot), [snapshot]);
  const filteredTables = useMemo(() => {
    const q = tableFilter.trim().toLowerCase();
    if (!q) return allTables.slice(0, 30);
    return allTables
      .filter((tbl) => formatTableId(tbl.key.schema, tbl.key.name).toLowerCase().includes(q))
      .slice(0, 40);
  }, [allTables, tableFilter]);

  const compiledDbContext = useMemo(
    () => compileAgentDatabaseContext({
      snapshot,
      semantics,
      ontologyDefinitions,
      selection: dbSelection,
    }),
    [dbSelection, ontologyDefinitions, semantics, snapshot],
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

  async function handleCreateQuickTask() {
    const title = newTaskTitle.trim();
    if (!title) return;
    const isDirty = changedPaths.length > 0;
    const next: AgentTaskRecord = {
      id: generateAgentRecordId("task"),
      repoKey,
      title,
      goal: newTaskGoal.trim(),
      acceptanceCriteria: "",
      stage: selectedRoleKey,
      revision: 1,
      deviceWorktreePath: activeWorktreePath,
      baseCommit,
      targetCommit,
      isWorktreeSnapshot: isDirty,
      diffFingerprint: isDirty ? currentFingerprint : null,
      contextPaths: changedPaths.slice(0, 10),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await saveAgentTask(next);
    setSelectedTaskId(next.id);
    setNewTaskTitle("");
    setNewTaskGoal("");
    setCreatingTask(false);
  }

  function toggleViewId(id: string) {
    setDbSelection((prev) => ({
      ...prev,
      selectedViewIds: prev.selectedViewIds.includes(id)
        ? prev.selectedViewIds.filter((v) => v !== id)
        : [...prev.selectedViewIds, id],
    }));
  }

  function toggleTableId(id: string) {
    setDbSelection((prev) => ({
      ...prev,
      selectedTableIds: prev.selectedTableIds.includes(id)
        ? prev.selectedTableIds.filter((v) => v !== id)
        : [...prev.selectedTableIds, id],
    }));
  }

  function toggleOntologyId(id: string) {
    setDbSelection((prev) => ({
      ...prev,
      selectedOntologyIds: prev.selectedOntologyIds.includes(id)
        ? prev.selectedOntologyIds.filter((v) => v !== id)
        : [...prev.selectedOntologyIds, id],
    }));
  }

  function getRoleEngineSummary(roleKey: AgentRoleKey): string {
    const record = roles.find((r) => r.roleKey === roleKey);
    if (record?.connectionId) {
      const conn = connections.find((c) => c.id === record.connectionId);
      const model = record.model || conn?.defaultModel;
      if (conn && model) return `${conn.name} · ${model}`;
      if (model) return model;
    }
    if (record?.nativeTool) return record.nativeTool;
    const fallbackConn = connections[0];
    if (fallbackConn) return `${fallbackConn.name} · ${fallbackConn.defaultModel}`;
    return t("agentsWorkspace.roleUnassigned");
  }

  const savedViews = semantics?.savedViews ?? [];
  const hasDbSelection = dbSelection.selectedViewIds.length > 0
    || dbSelection.selectedTableIds.length > 0
    || dbSelection.selectedOntologyIds.length > 0;

  return (
    <section
      className="agents-workspace ds-surface"
      data-dock-open={contextDockOpen ? "true" : "false"}
      aria-label={t("agentsWorkspace.title")}
    >
      {/* Left Column: Project Switcher & Task Queue */}
      <aside className="agents-workspace-sidebar" aria-label={t("agentsWorkspace.projectsTitle")}>
        <header className="agents-workspace-sidebar-header">
          <div className="agents-workspace-brand">
            <ActionIcon name="ai" />
            <h2>{t("agentsWorkspace.title")}</h2>
          </div>
          <Button type="button" size="small" onClick={() => setCreatingTask((v) => !v)}>
            + {t("agentsWorkspace.newTask")}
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

        <div className="agents-workspace-section agents-workspace-tasks-section">
          <div className="agents-workspace-section-head">
            <h3>{t("agentsWorkspace.taskQueue")}</h3>
            <span className="agents-workspace-count">{tasks.length}</span>
          </div>

          {creatingTask && (
            <div className="agents-workspace-quick-task">
              <input
                type="text"
                value={newTaskTitle}
                placeholder={t("codeReview.agents.handoff.titlePlaceholder")}
                onChange={(e) => setNewTaskTitle(e.currentTarget.value)}
              />
              <textarea
                rows={2}
                value={newTaskGoal}
                placeholder={t("codeReview.agents.handoff.goalPlaceholder")}
                onChange={(e) => setNewTaskGoal(e.currentTarget.value)}
              />
              <div className="agents-workspace-quick-task-actions">
                <Button type="button" size="small" onClick={() => setCreatingTask(false)}>
                  {t("codeReview.cancel")}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="small"
                  disabled={!newTaskTitle.trim()}
                  onClick={() => void handleCreateQuickTask()}
                >
                  {t("codeReview.agents.handoff.saveTask")}
                </Button>
              </div>
            </div>
          )}

          {tasks.length === 0 ? (
            <p className="agents-workspace-hint">{t("agentsWorkspace.noTasksHint")}</p>
          ) : (
            <ul className="agents-workspace-task-list">
              {tasks.map((task) => {
                const isSelected = task.id === selectedTaskId;
                const outdated = isVersionOutdated({
                  recordedTargetCommit: task.targetCommit,
                  currentTargetCommit: targetCommit,
                  isWorktreeSnapshot: task.isWorktreeSnapshot,
                  recordedDiffFingerprint: task.diffFingerprint,
                  currentDiffFingerprint: currentFingerprint,
                });
                return (
                  <li key={task.id}>
                    <button
                      type="button"
                      className="agents-workspace-task-card"
                      aria-current={isSelected ? "true" : undefined}
                      onClick={() => setSelectedTaskId(task.id)}
                    >
                      <div className="agents-workspace-task-top">
                        <span className="agents-workspace-task-title">{task.title}</span>
                        <span className="agents-workspace-stage-pill">
                          {t(`codeReview.agents.handoff.stage.${task.stage}`)}
                        </span>
                      </div>
                      <div className="agents-workspace-task-meta">
                        <span>{`rev ${task.revision}`}</span>
                        {task.targetCommit && <span>{task.targetCommit.slice(0, 7)}</span>}
                        {outdated && (
                          <span className="agents-workspace-outdated-pill">
                            {t("agentsWorkspace.outdatedBadge")}
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {copyNotice && (
          <div className="agents-workspace-toast" role="status">
            {copyNotice}
          </div>
        )}
      </aside>

      {/* Center Main Stage: Toolbar + Role Pipeline Strip + Execution Workspace */}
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
                {logicalDbName ? ` · DB: ${logicalDbName}` : ""}
              </span>
            </div>
          </div>
          <div className="agents-workspace-toolbar-actions">
            <Button type="button" size="small" onClick={onOpenModelSettings}>
              {t("codeReview.agents.manageConnections")}
            </Button>
            <Button
              type="button"
              size="small"
              aria-pressed={contextDockOpen}
              onClick={() => setContextDockOpen((open) => !open)}
            >
              {t("agentsWorkspace.toggleContextDock")}
            </Button>
          </div>
        </header>

        {/* Virtual Team Role Pipeline Strip */}
        <div
          className="agents-workspace-pipeline"
          role="tablist"
          aria-label={t("agentsWorkspace.rolePipeline")}
        >
          {DEFAULT_AGENT_ROLE_KEYS.map((roleKey, index) => {
            const active = selectedRoleKey === roleKey;
            return (
              <button
                key={roleKey}
                type="button"
                role="tab"
                aria-selected={active}
                className="agents-workspace-role-card"
                onClick={() => setSelectedRoleKey(roleKey)}
              >
                <span className="agents-workspace-role-index">{String(index + 1)}</span>
                <span className="agents-workspace-role-info">
                  <strong>{roleLabels[roleKey]}</strong>
                  <span>{getRoleEngineSummary(roleKey)}</span>
                </span>
              </button>
            );
          })}
        </div>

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
            controlledRoleKey={selectedRoleKey}
            onSelectRoleKey={setSelectedRoleKey}
            controlledTaskId={selectedTaskId}
            onSelectTaskId={setSelectedTaskId}
            databaseContext={compiledDbContext}
            controlledIncludeChangedSummary={includeChangedSummary}
            hideRoleTabs
            onCopy={handleCopy}
            onOpenModelSettings={onOpenModelSettings}
            onOpenInTerminal={onOpenInTerminal}
          />
        </div>
      </div>

      {/* Right Column: Collapsible Shared Context Dock (Database + Code) */}
      {contextDockOpen && (
        <aside className="agents-workspace-dock" aria-label={t("agentsWorkspace.contextDockTitle")}>
          <section className="agents-workspace-dock-group">
            <header className="agents-workspace-dock-header">
              <h3>{t("agentsWorkspace.dbContextTitle")}</h3>
              {hasDbSelection && (
                <button
                  type="button"
                  className="agents-workspace-link-btn"
                  onClick={() => setDbSelection(EMPTY_DB_CONTEXT_SELECTION)}
                >
                  {t("agentsWorkspace.dbContextClear")}
                </button>
              )}
            </header>

            {!snapshot ? (
              <p className="agents-workspace-hint">{t("agentsWorkspace.dbContextEmpty")}</p>
            ) : (
              <div className="agents-workspace-dock-card">
                <div className="agents-workspace-db-identity">
                  <strong>{logicalDbName}</strong>
                  <span>{snapshot.database.databaseType}</span>
                </div>

                <div className="agents-workspace-budget-row">
                  <span>
                    {t("agentsWorkspace.dbContextBudget", {
                      used: compiledDbContext.charCount,
                      max: MAX_DB_CONTEXT_CHARS,
                    })}
                  </span>
                  {compiledDbContext.truncated && (
                    <span className="agents-workspace-outdated-pill">
                      {t("agentsWorkspace.dbContextTruncated")}
                    </span>
                  )}
                </div>

                {savedViews.length > 0 && (
                  <div className="agents-workspace-dock-sub">
                    <h4>{t("agentsWorkspace.dbContextViews")}</h4>
                    <div className="agents-workspace-check-list">
                      {savedViews.map((view) => (
                        <label key={view.id} className="agents-workspace-check-item">
                          <input
                            type="checkbox"
                            checked={dbSelection.selectedViewIds.includes(view.id)}
                            onChange={() => toggleViewId(view.id)}
                          />
                          <span>{view.name}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {allTables.length > 0 && (
                  <div className="agents-workspace-dock-sub">
                    <h4>{t("agentsWorkspace.dbContextTables")}</h4>
                    <input
                      type="search"
                      className="agents-workspace-table-search"
                      value={tableFilter}
                      placeholder={t("agentsWorkspace.dbContextTableFilter")}
                      onChange={(e) => setTableFilter(e.currentTarget.value)}
                    />
                    <div className="agents-workspace-check-list agents-workspace-check-scroll">
                      {filteredTables.map((table) => {
                        const id = formatTableId(table.key.schema, table.key.name);
                        return (
                          <label key={id} className="agents-workspace-check-item">
                            <input
                              type="checkbox"
                              checked={dbSelection.selectedTableIds.includes(id)}
                              onChange={() => toggleTableId(id)}
                            />
                            <span title={id}>{id}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                <label className="agents-workspace-check-item">
                  <input
                    type="checkbox"
                    checked={dbSelection.includeVirtualRelationships}
                    onChange={(e) => setDbSelection((prev) => ({
                      ...prev,
                      includeVirtualRelationships: e.currentTarget.checked,
                    }))}
                  />
                  <span>{t("agentsWorkspace.dbContextVirtualRels")}</span>
                </label>

                {ontologyDefinitions.length > 0 && (
                  <div className="agents-workspace-dock-sub">
                    <h4>{t("agentsWorkspace.dbContextOntology")}</h4>
                    <div className="agents-workspace-check-list">
                      {ontologyDefinitions.map((entry) => (
                        <label key={entry.id} className="agents-workspace-check-item">
                          <input
                            type="checkbox"
                            checked={dbSelection.selectedOntologyIds.includes(entry.id)}
                            onChange={() => toggleOntologyId(entry.id)}
                          />
                          <span>{entry.definition.name}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                <p className="agents-workspace-privacy-note">{t("agentsWorkspace.dbContextPrivacy")}</p>
              </div>
            )}
          </section>

          <section className="agents-workspace-dock-group">
            <header className="agents-workspace-dock-header">
              <h3>{t("agentsWorkspace.codeContextTitle")}</h3>
            </header>
            <div className="agents-workspace-dock-card">
              <dl className="agents-workspace-meta-flat">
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
              </dl>
              {changedPaths.length > 0 && (
                <label className="agents-workspace-check-item">
                  <input
                    type="checkbox"
                    checked={includeChangedSummary}
                    onChange={(e) => setIncludeChangedSummary(e.currentTarget.checked)}
                  />
                  <span>{t("agentsWorkspace.codeContextIncludeChanged", { count: changedPaths.length })}</span>
                </label>
              )}
            </div>
          </section>
        </aside>
      )}
    </section>
  );
}
