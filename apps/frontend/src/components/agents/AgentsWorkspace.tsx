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
  createLeadAgent,
  createSpecialistAgent,
  deleteAgentRole,
  generateAgentRecordId,
  listAgentConnections,
  listAgentRoles,
  listAgentTasks,
  saveAgentRole,
  saveAgentTask,
} from "../code-view/agents/agent-storage";
import {
  AGENT_NATIVE_TOOLS,
  LEAD_AGENT_ID,
  type AgentConnectionRecord,
  type AgentNativeTool,
  type AgentRoleKey,
  type AgentRoleRecord,
  type AgentRunMode,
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

const NATIVE_TOOL_LABELS: Record<AgentNativeTool, string> = {
  codex: "Codex",
  claude_code: "Claude Code",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};

const DB_ENGINE_LABELS: Record<DatabaseSnapshot["database"]["databaseType"], string> = {
  postgreSql: "PostgreSQL",
  mySql: "MySQL",
  sqlite: "SQLite",
};

interface AgentPresetTemplate {
  key: string;
  labelKey:
    | "agentsWorkspace.preset.architect"
    | "agentsWorkspace.preset.database"
    | "agentsWorkspace.preset.coder"
    | "agentsWorkspace.preset.reviewer"
    | "agentsWorkspace.preset.tester";
  mode: AgentRunMode;
  nativeTool?: AgentNativeTool;
  mandate: string;
}

const AGENT_PRESETS: readonly AgentPresetTemplate[] = [
  {
    key: "architect",
    labelKey: "agentsWorkspace.preset.architect",
    mode: "model_api",
    mandate: "Clarify requirements, break down implementation milestones, and align schema & API contracts.",
  },
  {
    key: "database",
    labelKey: "agentsWorkspace.preset.database",
    mode: "model_api",
    mandate: "Inspect schema structure, virtual relationships, migrations, indexes, and SQL query correctness.",
  },
  {
    key: "coder",
    labelKey: "agentsWorkspace.preset.coder",
    mode: "native_agent",
    nativeTool: "claude_code",
    mandate: "Implement production code changes cleanly against the agreed task specification.",
  },
  {
    key: "reviewer",
    labelKey: "agentsWorkspace.preset.reviewer",
    mode: "model_api",
    mandate: "Audit diffs for regressions, edge cases, security boundaries, and maintainability.",
  },
  {
    key: "tester",
    labelKey: "agentsWorkspace.preset.tester",
    mode: "native_agent",
    nativeTool: "antigravity",
    mandate: "Design verification plans, run regression tests, and capture reproducible test evidence.",
  },
];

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
  const [selectedRoleKey, setSelectedRoleKey] = useState<AgentRoleKey>(LEAD_AGENT_ID);
  const [panelTabByRole, setPanelTabByRole] = useState<Record<string, "chat" | "handoff">>({});
  const [selectedTaskId, setSelectedTaskId] = useState<string>("");
  const [tasks, setTasks] = useState<AgentTaskRecord[]>([]);
  const [roles, setRoles] = useState<AgentRoleRecord[]>([]);
  const [connections, setConnections] = useState<AgentConnectionRecord[]>([]);
  const [creatingTask, setCreatingTask] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskGoal, setNewTaskGoal] = useState("");

  // Dynamic specialist creator
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [newAgentName, setNewAgentName] = useState("");
  const [newAgentMandate, setNewAgentMandate] = useState("");
  const [newAgentMode, setNewAgentMode] = useState<AgentRunMode>("model_api");
  const [newAgentConnectionId, setNewAgentConnectionId] = useState<string>("");
  const [newAgentNativeTool, setNewAgentNativeTool] = useState<AgentNativeTool>("claude_code");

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

  const effectiveRoles = useMemo<AgentRoleRecord[]>(() => {
    const savedLead = roles.find((r) => r.id === LEAD_AGENT_ID || r.isLead);
    const lead = savedLead
      ? { ...savedLead, id: LEAD_AGENT_ID, roleKey: LEAD_AGENT_ID, isLead: true }
      : createLeadAgent(repoKey, t("agentsWorkspace.leadAgent"), t("agentsWorkspace.leadAgentMandate"));
    const specialists = roles.filter((r) => r.id !== LEAD_AGENT_ID && !r.isLead);
    return [lead, ...specialists];
  }, [repoKey, roles, t]);

  const activeRoleKey = effectiveRoles.some((r) => r.id === selectedRoleKey)
    ? selectedRoleKey
    : LEAD_AGENT_ID;
  const activeRoleRecord = effectiveRoles.find((r) => r.id === activeRoleKey) ?? effectiveRoles[0];
  const activePanelTab: "chat" | "handoff" = panelTabByRole[activeRoleKey]
    ?? (activeRoleRecord?.mode === "native_agent" ? "handoff" : "chat");
  const setActivePanelTab = (next: "chat" | "handoff") => {
    setPanelTabByRole((prev) => ({ ...prev, [activeRoleKey]: next }));
  };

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
      stage: "plan",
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

  function applyPreset(preset: AgentPresetTemplate) {
    setNewAgentName(t(preset.labelKey));
    setNewAgentMandate(preset.mandate);
    setNewAgentMode(preset.mode);
    if (preset.nativeTool) {
      setNewAgentNativeTool(preset.nativeTool);
    }
  }

  async function handleCreateSpecialist() {
    const label = newAgentName.trim();
    if (!label) return;
    const chosenConn = connections.find((c) => c.id === newAgentConnectionId) ?? connections[0] ?? null;
    const specialist = createSpecialistAgent({
      repoKey,
      label,
      mandate: newAgentMandate.trim(),
      mode: newAgentMode,
      connectionId: newAgentMode === "model_api" ? (chosenConn?.id ?? null) : null,
      model: newAgentMode === "model_api" ? (chosenConn?.defaultModel ?? null) : null,
      nativeTool: newAgentMode === "native_agent" ? newAgentNativeTool : null,
      createdBy: "user",
    });
    await saveAgentRole(specialist);
    setSelectedRoleKey(specialist.id);
    setNewAgentName("");
    setNewAgentMandate("");
    setCreatingAgent(false);
  }

  async function handleRemoveSpecialist(roleId: string) {
    if (roleId === LEAD_AGENT_ID) return;
    await deleteAgentRole(repoKey, roleId);
    if (selectedRoleKey === roleId) {
      setSelectedRoleKey(LEAD_AGENT_ID);
    }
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

  function getRoleEngineSummary(role: AgentRoleRecord): string {
    if (role.mode === "native_agent" && role.nativeTool) {
      return NATIVE_TOOL_LABELS[role.nativeTool] ?? role.nativeTool;
    }
    if (role.connectionId) {
      const conn = connections.find((c) => c.id === role.connectionId);
      const model = role.model || conn?.defaultModel;
      if (conn && model) return `${conn.name} · ${model}`;
      if (model) return model;
    }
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
            <div className="agents-workspace-empty-sidebar">
              <p className="agents-workspace-hint">{t("agentsWorkspace.noTasksHint")}</p>
            </div>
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

      {/* Center Main Stage: Unified Apple Toolbar + Dynamic Agent Roster + Studio Canvas */}
      <div className="agents-workspace-main">
        <header className="agents-workspace-toolbar">
          <div className="agents-workspace-toolbar-source">
            <ActionIcon name="folder" />
            <div>
              <strong>{projectName}</strong>
              <span>
                {targetCommit
                  ? `${targetCommit.slice(0, 8)} · ${t("codeReview.changesLabel")}: ${changedPaths.length}`
                  : `${t("codeReview.changesLabel")}: ${changedPaths.length}`}
                {logicalDbName ? ` · ${logicalDbName}` : ""}
              </span>
            </div>
          </div>
          <div className="agents-workspace-segmented" role="tablist" aria-label={t("codeReview.agents.title")}>
            <button
              type="button"
              role="tab"
              aria-selected={activePanelTab === "chat"}
              onClick={() => setActivePanelTab("chat")}
            >
              {t("codeReview.agents.tabModelChat")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activePanelTab === "handoff"}
              onClick={() => setActivePanelTab("handoff")}
            >
              {t("codeReview.agents.tabHandoff")}
            </button>
          </div>
          <div className="agents-workspace-toolbar-actions">
            <Button type="button" size="small" onClick={onOpenModelSettings}>
              {t("settings.category.model-connections")}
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

        {/* Dynamic Project Agent Roster: Default 1 Lead Agent + on-demand specialists */}
        <div className="agents-workspace-roster-bar">
          <div
            className="agents-workspace-roster"
            role="tablist"
            aria-label={t("agentsWorkspace.rolePipeline")}
          >
            {effectiveRoles.map((role) => {
              const active = activeRoleKey === role.id;
              return (
                <div
                  key={role.id}
                  className="agents-workspace-agent-chip"
                  data-selected={active ? "true" : "false"}
                  data-lead={role.isLead ? "true" : "false"}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className="agents-workspace-agent-btn"
                    onClick={() => setSelectedRoleKey(role.id)}
                  >
                    <span className="agents-workspace-agent-badge" aria-hidden="true">
                      {role.isLead ? "★" : "●"}
                    </span>
                    <span className="agents-workspace-role-info">
                      <strong>{role.label}</strong>
                      <span>{getRoleEngineSummary(role)}</span>
                    </span>
                  </button>
                  {!role.isLead && (
                    <button
                      type="button"
                      className="agents-workspace-agent-remove"
                      aria-label={`${t("agentsWorkspace.removeAgent")}: ${role.label}`}
                      title={t("agentsWorkspace.removeAgent")}
                      onClick={() => void handleRemoveSpecialist(role.id)}
                    >
                      ×
                    </button>
                  )}
                </div>
              );
            })}

            <button
              type="button"
              className="agents-workspace-add-agent-btn"
              aria-expanded={creatingAgent}
              onClick={() => setCreatingAgent((open) => !open)}
            >
              + {t("agentsWorkspace.addAgent")}
            </button>
          </div>

          {creatingAgent && (
            <div className="agents-workspace-agent-creator">
              <div className="agents-workspace-preset-row">
                <span className="agents-workspace-preset-label">{t("agentsWorkspace.agentPresets")}</span>
                <div className="agents-workspace-preset-chips">
                  {AGENT_PRESETS.map((preset) => (
                    <button
                      key={preset.key}
                      type="button"
                      className="agents-workspace-preset-chip"
                      onClick={() => applyPreset(preset)}
                    >
                      {t(preset.labelKey)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="agents-workspace-creator-fields">
                <input
                  type="text"
                  value={newAgentName}
                  placeholder={t("agentsWorkspace.agentNamePlaceholder")}
                  onChange={(e) => setNewAgentName(e.currentTarget.value)}
                />
                <div className="agents-workspace-creator-row">
                  <select
                    aria-label={t("agentsWorkspace.agentModeModel")}
                    value={newAgentMode}
                    onChange={(e) => setNewAgentMode(e.currentTarget.value as AgentRunMode)}
                  >
                    <option value="model_api">{t("agentsWorkspace.agentModeModel")}</option>
                    <option value="native_agent">{t("agentsWorkspace.agentModeNative")}</option>
                  </select>
                  {newAgentMode === "model_api" ? (
                    <select
                      aria-label={t("codeReview.agents.connection")}
                      value={newAgentConnectionId || connections[0]?.id || ""}
                      onChange={(e) => setNewAgentConnectionId(e.currentTarget.value)}
                    >
                      {connections.length === 0 ? (
                        <option value="">{t("agentsWorkspace.roleUnassigned")}</option>
                      ) : (
                        connections.map((c) => (
                          <option key={c.id} value={c.id}>{`${c.name} · ${c.defaultModel}`}</option>
                        ))
                      )}
                    </select>
                  ) : (
                    <select
                      aria-label={t("agentsWorkspace.agentModeNative")}
                      value={newAgentNativeTool}
                      onChange={(e) => setNewAgentNativeTool(e.currentTarget.value as AgentNativeTool)}
                    >
                      {AGENT_NATIVE_TOOLS.map((tool) => (
                        <option key={tool} value={tool}>{NATIVE_TOOL_LABELS[tool]}</option>
                      ))}
                    </select>
                  )}
                </div>
                <textarea
                  rows={2}
                  value={newAgentMandate}
                  placeholder={t("agentsWorkspace.agentMandatePlaceholder")}
                  onChange={(e) => setNewAgentMandate(e.currentTarget.value)}
                />
                <div className="agents-workspace-quick-task-actions">
                  <Button type="button" size="small" onClick={() => setCreatingAgent(false)}>
                    {t("codeReview.cancel")}
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="small"
                    disabled={!newAgentName.trim()}
                    onClick={() => void handleCreateSpecialist()}
                  >
                    {t("agentsWorkspace.createAgentSubmit")}
                  </Button>
                </div>
              </div>
            </div>
          )}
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
            controlledRoleKey={activeRoleKey}
            onSelectRoleKey={setSelectedRoleKey}
            controlledTaskId={selectedTaskId}
            onSelectTaskId={setSelectedTaskId}
            controlledPanelTab={activePanelTab}
            onPanelTabChange={setActivePanelTab}
            databaseContext={compiledDbContext}
            controlledIncludeChangedSummary={includeChangedSummary}
            hideRoleTabs
            hideModeTabs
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
                  <span className="agents-workspace-engine-badge">
                    {DB_ENGINE_LABELS[snapshot.database.databaseType]}
                  </span>
                </div>

                <div className="agents-workspace-budget-block">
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
                  <div className="agents-workspace-budget-track" aria-hidden="true">
                    <div
                      className="agents-workspace-budget-fill"
                      style={{
                        width: `${Math.min(100, Math.round((compiledDbContext.charCount / MAX_DB_CONTEXT_CHARS) * 100))}%`,
                      }}
                    />
                  </div>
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
                    <div className="agents-workspace-section-head">
                      <h4>{t("agentsWorkspace.dbContextTables")}</h4>
                      {dbSelection.selectedTableIds.length > 0 && (
                        <span className="agents-workspace-count">
                          {t("agentsWorkspace.selectedTablesCount", { count: dbSelection.selectedTableIds.length })}
                        </span>
                      )}
                    </div>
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
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setDbSelection((prev) => ({
                        ...prev,
                        includeVirtualRelationships: checked,
                      }));
                    }}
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
