import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import {
  cancelAgentChatRequest,
  extractEndpointHost,
  parseAgentError,
  sendAgentChatCompletion,
  type AgentChatMessage,
} from "../../platform/agent-models";
import {
  detectNativeAgentTools,
  launchNativeAgentTool,
  type NativeAgentToolStatus,
} from "../../platform/agent-tools";
import type { CodeReviewPlatform, CodeReviewProject } from "../../platform/code-review";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type { DatabaseSnapshot, SemanticBundle } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import { AgentContextPreviewDialog, type PreparedAgentSend } from "../code-view/agents/AgentContextPreviewDialog";
import { AgentHandoffSection } from "../code-view/agents/AgentHandoffSection";
import {
  buildTeamPlanningPrompt,
  computeDiffFingerprint,
  isVersionOutdated,
} from "../code-view/agents/agent-handoff";
import { parseAgentSpawnProposals } from "../code-view/agents/agent-proposals";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  createLeadAgent,
  createSpecialistAgent,
  deleteAgentRole,
  generateAgentRecordId,
  listAgentConnections,
  listAgentRoles,
  listAgentRuns,
  listAgentTasks,
  saveAgentRole,
  saveAgentRun,
  saveAgentTask,
} from "../code-view/agents/agent-storage";
import {
  AGENT_NATIVE_TOOLS,
  LEAD_AGENT_ID,
  type AgentConnectionRecord,
  type AgentContextItemSummary,
  type AgentNativeTool,
  type AgentRoleKey,
  type AgentRoleRecord,
  type AgentRunRecord,
  type AgentSpawnProposal,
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
  nativeTool: AgentNativeTool;
  mandate: string;
}

const AGENT_PRESETS: readonly AgentPresetTemplate[] = [
  {
    key: "architect",
    labelKey: "agentsWorkspace.preset.architect",
    nativeTool: "codex",
    mandate: "Clarify requirements, break down implementation milestones, and align schema & API contracts.",
  },
  {
    key: "database",
    labelKey: "agentsWorkspace.preset.database",
    nativeTool: "claude_code",
    mandate: "Inspect schema structure, virtual relationships, migrations, indexes, and SQL query correctness.",
  },
  {
    key: "coder",
    labelKey: "agentsWorkspace.preset.coder",
    nativeTool: "claude_code",
    mandate: "Implement production code changes cleanly against the agreed task specification.",
  },
  {
    key: "reviewer",
    labelKey: "agentsWorkspace.preset.reviewer",
    nativeTool: "antigravity",
    mandate: "Audit diffs for regressions, edge cases, security boundaries, and maintainability.",
  },
  {
    key: "tester",
    labelKey: "agentsWorkspace.preset.tester",
    nativeTool: "antigravity",
    mandate: "Design verification plans, run regression tests, and capture reproducible test evidence.",
  },
];

export function AgentsWorkspace({
  codeReview,
  snapshot,
  semantics,
  ontologyDefinitions = [],
  sidebarId,
  sidebarOpen = true,
  contextDockId,
  contextDockOpen = true,
  onOpenModelSettings,
  onOpenInTerminal,
}: {
  codeReview?: CodeReviewPlatform;
  snapshot?: DatabaseSnapshot;
  semantics?: SemanticBundle;
  ontologyDefinitions?: readonly ConfirmedDefinition[];
  sidebarId?: string;
  sidebarOpen?: boolean;
  contextDockId?: string;
  contextDockOpen?: boolean;
  onOpenModelSettings: () => void;
  onOpenInTerminal?: (target: { cwd?: string; relativePath?: string }) => void;
}) {
  const { t } = useI18n();
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [selectedRoleKey, setSelectedRoleKey] = useState<AgentRoleKey>(LEAD_AGENT_ID);
  const [selectedTaskId, setSelectedTaskId] = useState<string>("");
  const [tasks, setTasks] = useState<AgentTaskRecord[]>([]);
  const [roles, setRoles] = useState<AgentRoleRecord[]>([]);
  const [runs, setRuns] = useState<AgentRunRecord[]>([]);
  const [connections, setConnections] = useState<AgentConnectionRecord[]>([]);
  const [nativeTools, setNativeTools] = useState<NativeAgentToolStatus[]>([]);

  // Quick task creator
  const [creatingTask, setCreatingTask] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskGoal, setNewTaskGoal] = useState("");

  // Dynamic native specialist creator
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [newAgentName, setNewAgentName] = useState("");
  const [newAgentMandate, setNewAgentMandate] = useState("");
  const [newAgentNativeTool, setNewAgentNativeTool] = useState<AgentNativeTool | "">("");

  // Zero-API-first Team Planning drawer + optional auxiliary API helper
  const [planningOpen, setPlanningOpen] = useState(false);
  const [planGoal, setPlanGoal] = useState("");
  const [preparedPlanSend, setPreparedPlanSend] = useState<PreparedAgentSend | null>(null);
  const [activePlanReqId, setActivePlanReqId] = useState<string | null>(null);
  const [planProposals, setPlanProposals] = useState<AgentSpawnProposal[]>([]);
  const [planSummaryNote, setPlanSummaryNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Collapsible Right Shared Context Dock state (controlled by App Header sidebar toggles)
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
      const [taskList, roleList, runList, connList, detectedTools] = await Promise.all([
        listAgentTasks(repoKey),
        listAgentRoles(repoKey),
        listAgentRuns(repoKey),
        listAgentConnections(),
        detectNativeAgentTools(),
      ]);
      if (!active) return;
      setTasks(taskList);
      setRoles(roleList);
      setRuns(runList);
      setConnections(connList);
      setNativeTools(detectedTools);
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

  const defaultNativeTool = useMemo<AgentNativeTool>(() => {
    const firstAvailable = nativeTools.find((tool) => tool.available);
    return firstAvailable?.id ?? "claude_code";
  }, [nativeTools]);

  const effectiveRoles = useMemo<AgentRoleRecord[]>(() => {
    const savedLead = roles.find((r) => r.id === LEAD_AGENT_ID || r.isLead);
    const lead = savedLead
      ? {
        ...savedLead,
        id: LEAD_AGENT_ID,
        roleKey: LEAD_AGENT_ID,
        isLead: true,
        mode: "native_agent" as const,
        nativeTool: savedLead.nativeTool ?? defaultNativeTool,
      }
      : createLeadAgent(
        repoKey,
        t("agentsWorkspace.leadAgent"),
        t("agentsWorkspace.leadAgentMandate"),
        defaultNativeTool,
      );
    const specialists = roles.filter((r) => r.id !== LEAD_AGENT_ID && !r.isLead);
    return [lead, ...specialists];
  }, [defaultNativeTool, repoKey, roles, t]);

  const activeRoleKey = effectiveRoles.some((r) => r.id === selectedRoleKey)
    ? selectedRoleKey
    : LEAD_AGENT_ID;
  const activeRoleRecord = effectiveRoles.find((r) => r.id === activeRoleKey) ?? effectiveRoles[0];
  const leadRoleRecord = effectiveRoles[0];
  const activeTaskRecord = useMemo(
    () => tasks.find((item) => item.id === selectedTaskId) ?? null,
    [selectedTaskId, tasks],
  );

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

  async function handleBindProjectFolder(): Promise<string | null> {
    if (activeWorktreePath) return activeWorktreePath;
    if (savedProjects.length > 0 && codeReview?.projects) {
      const first = savedProjects[0];
      await codeReview.projects.open(first.id);
      void currentProjectQuery.refetch();
      return first.path ?? null;
    }
    if (codeReview) {
      const chosen = await codeReview.choose();
      if (chosen) {
        const [projList] = await Promise.all([
          savedProjectsQuery.refetch(),
          currentProjectQuery.refetch(),
        ]);
        const matched = projList.data?.projects.find((p) => p.id === chosen.savedProjectId);
        return matched?.path ?? null;
      }
    }
    return null;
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
    const isPresetAvailable = nativeTools.some((tool) => tool.id === preset.nativeTool && tool.available);
    setNewAgentNativeTool(isPresetAvailable ? preset.nativeTool : defaultNativeTool);
  }

  async function handleCreateSpecialist() {
    const label = newAgentName.trim();
    if (!label) return;
    const chosenTool: AgentNativeTool = newAgentNativeTool || defaultNativeTool;
    const specialist = createSpecialistAgent({
      repoKey,
      label,
      mandate: newAgentMandate.trim(),
      mode: "native_agent",
      nativeTool: chosenTool,
      createdBy: "user",
    });
    await saveAgentRole(specialist);
    setSelectedRoleKey(specialist.id);
    setNewAgentName("");
    setNewAgentMandate("");
    setNewAgentNativeTool("");
    setCreatingAgent(false);
  }

  async function handleRemoveSpecialist(roleId: string) {
    if (roleId === LEAD_AGENT_ID) return;
    await deleteAgentRole(repoKey, roleId);
    if (selectedRoleKey === roleId) {
      setSelectedRoleKey(LEAD_AGENT_ID);
    }
  }

  async function handleAdoptProposal(proposal: AgentSpawnProposal) {
    const existing = effectiveRoles.find(
      (r) => r.label.trim().toLowerCase() === proposal.label.trim().toLowerCase(),
    );
    if (existing) {
      setSelectedRoleKey(existing.id);
      return;
    }
    const specialist = createSpecialistAgent({
      repoKey,
      label: proposal.label,
      mandate: proposal.mandate,
      mode: "native_agent",
      nativeTool: proposal.nativeTool ?? defaultNativeTool,
      createdBy: "lead_suggestion",
    });
    await saveAgentRole(specialist);
    setSelectedRoleKey(specialist.id);
    setPlanSummaryNote({
      kind: "ok",
      text: `${specialist.label} · ${t("agentsWorkspace.proposalAdopted")}`,
    });
  }

  function buildCurrentPlanningPrompt(): string {
    return buildTeamPlanningPrompt({
      projectName,
      repoKey,
      goalText: planGoal.trim() || activeTaskRecord?.goal || "",
      task: activeTaskRecord,
      installedTools: nativeTools,
      changedPaths: includeChangedSummary ? changedPaths : [],
      databaseContextMarkdown: compiledDbContext.markdown,
    });
  }

  function handleCopyPlanPrompt() {
    const promptText = buildCurrentPlanningPrompt();
    handleCopy(promptText, t("agentsWorkspace.copiedPlanPrompt"));
  }

  async function handleOpenLeadForPlanning() {
    const promptText = buildCurrentPlanningPrompt();
    handleCopy(promptText, t("agentsWorkspace.copiedPlanPrompt"));
    const leadTool = leadRoleRecord?.nativeTool ?? defaultNativeTool;
    const toolStatus = nativeTools.find((item) => item.id === leadTool);
    let dir = activeWorktreePath ?? activeTaskRecord?.deviceWorktreePath ?? "";
    if (!dir) {
      dir = (await handleBindProjectFolder()) ?? "";
    }
    if (!dir) {
      setPlanSummaryNote({ kind: "error", text: t("agentsWorkspace.selectProjectFirst") });
      return;
    }
    try {
      if (leadTool !== "antigravity" && onOpenInTerminal && !toolStatus?.launchSupported) {
        onOpenInTerminal({ cwd: dir || undefined });
      } else {
        const res = await launchNativeAgentTool(leadTool, dir);
        setPlanSummaryNote({ kind: "ok", text: res.message });
      }
    } catch (error) {
      setPlanSummaryNote({ kind: "error", text: parseAgentError(error).message });
    }
  }

  function handlePrepareAuxApiPlan() {
    const conn = connections[0];
    if (!conn) return;
    const model = conn.defaultModel || conn.availableModels[0] || "";
    if (!model) return;
    const endpointHost = extractEndpointHost(conn.endpoint) ?? conn.endpoint;
    const promptText = buildCurrentPlanningPrompt();

    const contextSummary: AgentContextItemSummary[] = [];
    if (compiledDbContext.markdown.trim()) {
      contextSummary.push(...compiledDbContext.summary);
    }
    if (includeChangedSummary && changedPaths.length > 0) {
      contextSummary.push({
        kind: "diff",
        path: t("codeReview.agents.changedFilesSummary", { count: changedPaths.length }),
        truncated: changedPaths.length > 30,
        charCount: changedPaths.slice(0, 30).join("\n").length,
      });
    }

    setPlanSummaryNote(null);
    setPreparedPlanSend({
      connectionId: conn.id,
      connectionName: conn.name,
      provider: conn.provider,
      endpoint: conn.endpoint,
      endpointHost,
      model,
      isOverride: false,
      prompt: promptText,
      contextText: compiledDbContext.markdown,
      contextSummary,
      baseCommit,
      targetCommit,
    });
  }

  async function handleConfirmAuxApiPlan() {
    if (!preparedPlanSend) return;
    const requestId = generateAgentRecordId("req");
    const runId = generateAgentRecordId("run");
    const startedAt = new Date().toISOString();

    const initialRun: AgentRunRecord = {
      id: runId,
      repoKey,
      taskId: selectedTaskId || null,
      roleId: LEAD_AGENT_ID,
      roleLabel: leadRoleRecord?.label ?? t("agentsWorkspace.leadAgent"),
      mode: "model_api",
      isOverride: false,
      connectionId: preparedPlanSend.connectionId,
      connectionName: preparedPlanSend.connectionName,
      provider: preparedPlanSend.provider,
      model: preparedPlanSend.model,
      endpointHost: preparedPlanSend.endpointHost,
      baseCommit: preparedPlanSend.baseCommit,
      targetCommit: preparedPlanSend.targetCommit,
      prompt: preparedPlanSend.prompt,
      contextSummary: preparedPlanSend.contextSummary,
      responseText: null,
      status: "running",
      errorCode: null,
      errorMessage: null,
      startedAt,
      completedAt: null,
    };

    setPreparedPlanSend(null);
    setActivePlanReqId(requestId);
    setPlanSummaryNote(null);
    await saveAgentRun(initialRun);

    const messages: AgentChatMessage[] = [
      {
        role: "system",
        content: "You are an auxiliary engineering team planner in Nodal Studio. Recommend native coding tool specialists only when truly helpful, using the ```nodal-agents JSON array format.",
      },
      {
        role: "user",
        content: preparedPlanSend.prompt,
      },
    ];

    try {
      const response = await sendAgentChatCompletion({
        requestId,
        connectionId: preparedPlanSend.connectionId,
        provider: preparedPlanSend.provider,
        endpoint: preparedPlanSend.endpoint,
        model: preparedPlanSend.model,
        messages,
      });
      await saveAgentRun({
        ...initialRun,
        status: "completed",
        responseText: response.content,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        completedAt: response.completedAt,
      });
      const proposals = parseAgentSpawnProposals(response.content);
      setPlanProposals(proposals);
      if (proposals.length === 0) {
        setPlanSummaryNote({ kind: "ok", text: t("agentsWorkspace.leadSingleEnough") });
      }
    } catch (error) {
      const parsed = parseAgentError(error);
      await saveAgentRun({
        ...initialRun,
        status: parsed.code === "cancelled" ? "cancelled" : "failed",
        errorCode: parsed.code,
        errorMessage: parsed.message,
        completedAt: new Date().toISOString(),
      });
      setPlanSummaryNote({ kind: "error", text: parsed.message });
    } finally {
      setActivePlanReqId(null);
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

  function getToolLabelWithStatus(toolId: AgentNativeTool): string {
    const label = NATIVE_TOOL_LABELS[toolId] ?? toolId;
    const status = nativeTools.find((item) => item.id === toolId);
    if (!status) return label;
    return status.available
      ? `${label} · ${t("agentsWorkspace.installedBadge")}`
      : `${label} · ${t("agentsWorkspace.notDetectedBadge")}`;
  }

  function getRoleEngineSummary(role: AgentRoleRecord): string {
    const toolId = role.nativeTool ?? defaultNativeTool;
    return NATIVE_TOOL_LABELS[toolId] ?? toolId;
  }

  const savedViews = semantics?.savedViews ?? [];
  const hasDbSelection = dbSelection.selectedViewIds.length > 0
    || dbSelection.selectedTableIds.length > 0
    || dbSelection.selectedOntologyIds.length > 0;
  const leadToolLabel = NATIVE_TOOL_LABELS[leadRoleRecord?.nativeTool ?? defaultNativeTool];
  const auxConnection = connections[0] ?? null;

  return (
    <section
      className="agents-workspace ds-surface"
      data-sidebar-open={sidebarOpen ? "true" : "false"}
      data-dock-open={contextDockOpen ? "true" : "false"}
      aria-label={t("agentsWorkspace.title")}
    >
      {/* Left Column: Project Switcher & Task Queue */}
      {sidebarOpen && (
      <aside id={sidebarId} className="agents-workspace-sidebar" aria-label={t("agentsWorkspace.projectsTitle")}>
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
      )}

      {/* Center Main Stage: Unified Native-First Command Center */}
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
          <div className="agents-workspace-toolbar-actions">
            <Button
              type="button"
              size="small"
              aria-expanded={planningOpen}
              onClick={() => setPlanningOpen((open) => !open)}
            >
              ✨ {t("agentsWorkspace.planTeam")}
            </Button>
          </div>
        </header>

        {/* Dynamic Native-First Project Agent Roster */}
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

          {/* Native-First Specialist Creator */}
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
                <div className="agents-workspace-creator-row">
                  <input
                    type="text"
                    value={newAgentName}
                    placeholder={t("agentsWorkspace.agentNamePlaceholder")}
                    onChange={(e) => setNewAgentName(e.currentTarget.value)}
                  />
                  <select
                    aria-label={t("agentsWorkspace.nativeToolLabel")}
                    value={newAgentNativeTool || defaultNativeTool}
                    onChange={(e) => setNewAgentNativeTool(e.currentTarget.value as AgentNativeTool)}
                  >
                    {AGENT_NATIVE_TOOLS.map((tool) => (
                      <option key={tool} value={tool}>{getToolLabelWithStatus(tool)}</option>
                    ))}
                  </select>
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

          {/* Zero-API-First Team Planning Drawer + Optional Auxiliary API */}
          {planningOpen && (
            <div className="agents-workspace-plan-drawer">
              <div className="agents-workspace-plan-head">
                <strong>✨ {t("agentsWorkspace.planTeamTitle")}</strong>
                <button
                  type="button"
                  className="agents-workspace-link-btn"
                  onClick={() => setPlanningOpen(false)}
                >
                  {t("codeReview.cancel")}
                </button>
              </div>
              <p className="agents-workspace-hint">{t("agentsWorkspace.planTeamHint")}</p>
              <textarea
                rows={2}
                value={planGoal}
                placeholder={t("agentsWorkspace.planGoalPlaceholder")}
                onChange={(e) => setPlanGoal(e.currentTarget.value)}
              />
              <div className="agents-workspace-plan-actions">
                <Button type="button" size="small" onClick={handleCopyPlanPrompt}>
                  {t("agentsWorkspace.copyPlanPrompt")}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="small"
                  onClick={() => void handleOpenLeadForPlanning()}
                >
                  {t("agentsWorkspace.openInLeadTool", { tool: leadToolLabel })}
                </Button>
                {auxConnection ? (
                  activePlanReqId ? (
                    <Button
                      type="button"
                      variant="danger"
                      size="small"
                      onClick={() => void cancelAgentChatRequest(activePlanReqId)}
                    >
                      {t("codeReview.agents.cancelRun")}
                    </Button>
                  ) : (
                    <Button type="button" size="small" onClick={handlePrepareAuxApiPlan}>
                      {t("agentsWorkspace.planWithAuxApi")}
                    </Button>
                  )
                ) : (
                  <button
                    type="button"
                    className="agents-workspace-link-btn"
                    onClick={onOpenModelSettings}
                  >
                    {t("settings.category.model-connections")}
                  </button>
                )}
              </div>
              {!auxConnection && (
                <p className="agents-workspace-hint">{t("agentsWorkspace.auxApiOptionalHint")}</p>
              )}
              {planSummaryNote && (
                <div className="code-agents-notice" data-kind={planSummaryNote.kind} role="status">
                  {planSummaryNote.text}
                </div>
              )}
              {planProposals.length > 0 && (
                <ul className="code-agents-proposal-list">
                  {planProposals.map((proposal) => {
                    const alreadyExists = effectiveRoles.some(
                      (r) => r.label.trim().toLowerCase() === proposal.label.trim().toLowerCase(),
                    );
                    const toolId = proposal.nativeTool ?? defaultNativeTool;
                    return (
                      <li key={proposal.label} className="code-agents-proposal-card">
                        <div className="code-agents-proposal-meta">
                          <strong>{proposal.label}</strong>
                          <span>{NATIVE_TOOL_LABELS[toolId] ?? toolId}</span>
                        </div>
                        <p>{proposal.reason || proposal.mandate}</p>
                        <Button
                          type="button"
                          size="small"
                          variant={alreadyExists ? "secondary" : "primary"}
                          disabled={alreadyExists}
                          onClick={() => void handleAdoptProposal(proposal)}
                        >
                          {alreadyExists
                            ? t("agentsWorkspace.proposalAdopted")
                            : t("agentsWorkspace.adoptProposal")}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>

        {/* Centered Native-First Command Stage */}
        <div className="agents-workspace-stage">
          <div className="agents-workspace-stage-inner">
            {activeRoleRecord?.mandate && (
              <div className="agents-workspace-active-mandate">
                <strong>{activeRoleRecord.label}</strong>
                <span>{activeRoleRecord.mandate}</span>
              </div>
            )}

            <AgentHandoffSection
              projectName={projectName}
              repoKey={repoKey}
              worktreePath={activeWorktreePath}
              roleKey={activeRoleKey}
              roleLabel={activeRoleRecord?.label ?? t("agentsWorkspace.leadAgent")}
              changedPaths={changedPaths}
              baseCommit={baseCommit}
              targetCommit={targetCommit}
              runs={runs}
              controlledTaskId={selectedTaskId}
              onSelectTaskId={setSelectedTaskId}
              preferredTool={activeRoleRecord?.nativeTool ?? defaultNativeTool}
              databaseContextMarkdown={compiledDbContext.markdown}
              hideTaskSelector
              onBindProject={handleBindProjectFolder}
              onCopy={handleCopy}
              onOpenInTerminal={onOpenInTerminal}
            />
          </div>
        </div>
      </div>

      {/* Right Column: Collapsible Shared Context Dock (Database + Code) */}
      {contextDockOpen && (
        <aside id={contextDockId} className="agents-workspace-dock" aria-label={t("agentsWorkspace.contextDockTitle")}>
          <section className="agents-workspace-dock-group">
            <header className="agents-workspace-dock-header">
              <h3>{t("agentsWorkspace.dbContextTitle")}</h3>
              <button
                type="button"
                className="agents-workspace-link-btn"
                data-hidden={hasDbSelection ? "false" : "true"}
                disabled={!hasDbSelection}
                tabIndex={hasDbSelection ? 0 : -1}
                onClick={() => setDbSelection(EMPTY_DB_CONTEXT_SELECTION)}
              >
                {t("agentsWorkspace.dbContextClear")}
              </button>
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
                      <span
                        className="agents-workspace-count"
                        data-hidden={dbSelection.selectedTableIds.length > 0 ? "false" : "true"}
                      >
                        {t("agentsWorkspace.selectedTablesCount", { count: dbSelection.selectedTableIds.length })}
                      </span>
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

      {preparedPlanSend && (
        <AgentContextPreviewDialog
          prepared={preparedPlanSend}
          sending={activePlanReqId !== null}
          onConfirm={() => void handleConfirmAuxApiPlan()}
          onCancel={() => setPreparedPlanSend(null)}
        />
      )}
    </section>
  );
}
