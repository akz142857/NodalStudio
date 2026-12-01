import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { parseAgentError } from "../../platform/agent-models";
import {
  detectNativeAgentTools,
  launchNativeAgentTool,
  type NativeAgentToolStatus,
} from "../../platform/agent-tools";
import type { CodeReviewPlatform, CodeReviewProject } from "../../platform/code-review";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type { TerminalPlatform } from "../../platform/terminal";
import type { DatabaseSnapshot, SemanticBundle } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  createLeadAgent,
  createSpecialistAgent,
  deleteAgentRole,
  listAgentRoles,
  saveAgentRole,
} from "../code-view/agents/agent-storage";
import {
  AGENT_NATIVE_TOOLS,
  LEAD_AGENT_ID,
  type AgentNativeTool,
  type AgentRoleRecord,
} from "../code-view/agents/agent-types";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import { AgentSessionTerminal, type PendingTerminalInject } from "./AgentSessionTerminal";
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
  antigravity: "Google Antigravity",
  opencode: "OpenCode",
};

const DB_ENGINE_LABELS: Record<DatabaseSnapshot["database"]["databaseType"], string> = {
  postgreSql: "PostgreSQL",
  mySql: "MySQL",
  sqlite: "SQLite",
};

type HandoffIntent = "review_fix" | "review_spec" | "develop";

function isCliTool(tool: AgentNativeTool): tool is Exclude<AgentNativeTool, "antigravity"> {
  return tool !== "antigravity";
}

function buildSessionContextPayload(params: {
  projectName: string;
  sessionTitle: string;
  brief: string;
  targetCommit: string | null;
  changedPaths: readonly string[];
  includeChanged: boolean;
  databaseContextMarkdown: string;
}): string {
  const lines: string[] = [];
  if (params.brief.trim()) {
    lines.push(params.brief.trim());
  }
  const meta: string[] = [`Project: ${params.projectName}`, `Session: ${params.sessionTitle}`];
  if (params.targetCommit) {
    meta.push(`HEAD: ${params.targetCommit.slice(0, 10)}`);
  }
  lines.push("", `---`, meta.join(" · "));
  if (params.includeChanged && params.changedPaths.length > 0) {
    lines.push(
      "",
      `### Changed Files (${params.changedPaths.length})`,
      ...params.changedPaths.slice(0, 40).map((p) => `- \`${p}\``),
    );
  }
  if (params.databaseContextMarkdown.trim()) {
    lines.push("", params.databaseContextMarkdown.trim());
  }
  return lines.join("\n").trim();
}

export function AgentsWorkspace({
  codeReview,
  terminal,
  colorMode = "light",
  snapshot,
  semantics,
  ontologyDefinitions = [],
  sidebarId,
  sidebarOpen = true,
  contextDockId,
  contextDockOpen = true,
}: {
  codeReview?: CodeReviewPlatform;
  terminal?: TerminalPlatform;
  colorMode?: "light" | "dark";
  snapshot?: DatabaseSnapshot;
  semantics?: SemanticBundle;
  ontologyDefinitions?: readonly ConfirmedDefinition[];
  sidebarId?: string;
  sidebarOpen?: boolean;
  contextDockId?: string;
  contextDockOpen?: boolean;
  onOpenModelSettings?: () => void;
  onOpenInTerminal?: (target: { cwd?: string; relativePath?: string }) => void;
}) {
  const { t } = useI18n();
  const [toast, setToast] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(LEAD_AGENT_ID);
  const [sessions, setSessions] = useState<AgentRoleRecord[]>([]);
  const [nativeTools, setNativeTools] = useState<NativeAgentToolStatus[]>([]);
  const [briefBySession, setBriefBySession] = useState<Record<string, string>>({});
  const [cliStatusBySession, setCliStatusBySession] = useState<Record<string, "starting" | "running" | "exited" | "error">>({});
  const [injectBySession, setInjectBySession] = useState<Record<string, PendingTerminalInject>>({});
  const injectSeqRef = useRef(1);

  // One-click Handoff to New Session popover
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffTool, setHandoffTool] = useState<AgentNativeTool>("codex");
  const [handoffIntent, setHandoffIntent] = useState<HandoffIntent>("review_fix");
  const [handoffNote, setHandoffNote] = useState("");

  // Right Shared Context Dock state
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

  const showToast = useCallback((text: string, kind: "ok" | "error" = "ok") => {
    setToast({ kind, text });
    window.setTimeout(() => setToast(null), 3000);
  }, []);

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
  const targetCommit = changesQuery.data?.git?.head ?? activeProject?.baseline ?? null;

  useEffect(() => {
    let active = true;
    const load = async () => {
      const [roleList, detectedTools] = await Promise.all([
        listAgentRoles(repoKey),
        detectNativeAgentTools(),
      ]);
      if (!active) return;
      setSessions(roleList);
      setNativeTools(detectedTools);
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

  // Prefer an installed CLI tool (codex / claude_code) or antigravity as default.
  const defaultNativeTool = useMemo<AgentNativeTool>(() => {
    const preferredOrder: AgentNativeTool[] = ["codex", "claude_code", "antigravity", "opencode"];
    for (const id of preferredOrder) {
      if (nativeTools.some((tool) => tool.id === id && tool.available)) {
        return id;
      }
    }
    return "codex";
  }, [nativeTools]);

  const effectiveSessions = useMemo<AgentRoleRecord[]>(() => {
    const savedLead = sessions.find((r) => r.id === LEAD_AGENT_ID || r.isLead);
    const lead: AgentRoleRecord = savedLead
      ? {
        ...savedLead,
        id: LEAD_AGENT_ID,
        roleKey: LEAD_AGENT_ID,
        isLead: true,
        mode: "native_agent",
        nativeTool: savedLead.nativeTool ?? defaultNativeTool,
      }
      : createLeadAgent(repoKey, t("agentsWorkspace.mainSession"), "", defaultNativeTool);
    const extras = sessions.filter((r) => r.id !== LEAD_AGENT_ID && !r.isLead);
    return [lead, ...extras];
  }, [defaultNativeTool, repoKey, sessions, t]);

  const activeSession = useMemo<AgentRoleRecord>(
    () => effectiveSessions.find((s) => s.id === selectedSessionId) ?? effectiveSessions[0],
    [effectiveSessions, selectedSessionId],
  );
  const activeTool: AgentNativeTool = activeSession.nativeTool ?? defaultNativeTool;
  const activeBrief = briefBySession[activeSession.id] ?? activeSession.mandate ?? "";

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
    showToast(notice ?? t("codeReview.copied"), "ok");
  }, [showToast, t]);

  async function handleSelectProject(savedId: string) {
    if (!codeReview?.projects) return;
    await codeReview.projects.open(savedId);
    void currentProjectQuery.refetch();
  }

  async function handleOpenProjectFolder() {
    if (!codeReview) return;
    const chosen = await codeReview.choose();
    if (chosen) {
      await Promise.all([savedProjectsQuery.refetch(), currentProjectQuery.refetch()]);
    }
  }

  async function handleChangeSessionTool(nextTool: AgentNativeTool) {
    await saveAgentRole({
      ...activeSession,
      mode: "native_agent",
      nativeTool: nextTool,
    });
  }

  async function handleNewBlankSession() {
    const alternateTool: AgentNativeTool = activeTool === "codex"
      ? (nativeTools.some((item) => item.id === "claude_code" && item.available) ? "claude_code" : "antigravity")
      : "codex";
    const created = createSpecialistAgent({
      repoKey,
      label: `${t("agentsWorkspace.newSession")} ${effectiveSessions.length}`,
      mandate: "",
      mode: "native_agent",
      nativeTool: alternateTool,
      createdBy: "user",
    });
    await saveAgentRole(created);
    setSelectedSessionId(created.id);
  }

  async function handleCloseSession(sessionId: string) {
    if (sessionId === LEAD_AGENT_ID) return;
    await deleteAgentRole(repoKey, sessionId);
    if (selectedSessionId === sessionId) {
      setSelectedSessionId(LEAD_AGENT_ID);
    }
  }

  function openHandoffPopover() {
    const suggestedTarget: AgentNativeTool = activeTool === "codex"
      ? (nativeTools.some((item) => item.id === "claude_code" && item.available) ? "claude_code" : "antigravity")
      : "codex";
    setHandoffTool(suggestedTarget);
    setHandoffOpen((open) => !open);
  }

  async function handleCreateHandoffSession() {
    const intentLabel = handoffIntent === "review_fix"
      ? t("agentsWorkspace.handoffIntentReviewFix")
      : handoffIntent === "review_spec"
        ? t("agentsWorkspace.handoffIntentReviewSpec")
        : t("agentsWorkspace.handoffIntentDevelop");

    const intentInstruction = handoffIntent === "review_fix"
      ? "Please review the current changes in this repository, identify any bugs, schema mismatches, or regressions, and fix them cleanly."
      : handoffIntent === "review_spec"
        ? "Please review the design document / specification produced in the previous session, call out edge cases or missing constraints, and suggest improvements."
        : "Please implement the agreed design / specification cleanly and verify with tests.";

    const combinedBrief = [
      `[${intentLabel}]`,
      handoffNote.trim() ? handoffNote.trim() : intentInstruction,
    ].join("\n");

    const nextSession = createSpecialistAgent({
      repoKey,
      label: `${intentLabel} · ${NATIVE_TOOL_LABELS[handoffTool]}`,
      mandate: combinedBrief,
      mode: "native_agent",
      nativeTool: handoffTool,
      createdBy: "user",
    });

    await saveAgentRole(nextSession);
    setBriefBySession((prev) => ({ ...prev, [nextSession.id]: combinedBrief }));
    setSelectedSessionId(nextSession.id);
    setHandoffNote("");
    setHandoffOpen(false);

    const payload = buildSessionContextPayload({
      projectName,
      sessionTitle: nextSession.label,
      brief: combinedBrief,
      targetCommit,
      changedPaths,
      includeChanged: includeChangedSummary,
      databaseContextMarkdown: compiledDbContext.markdown,
    });
    handleCopy(payload, t("agentsWorkspace.copiedContext"));

    if (isCliTool(handoffTool)) {
      const seq = injectSeqRef.current + 1;
      injectSeqRef.current = seq;
      // Queue context injection after the new CLI session settles.
      window.setTimeout(() => {
        setInjectBySession((prev) => ({ ...prev, [nextSession.id]: { seq, text: payload } }));
      }, 900);
    }
  }

  function handleInjectContextToActive() {
    const payload = buildSessionContextPayload({
      projectName,
      sessionTitle: activeSession.label,
      brief: activeBrief,
      targetCommit,
      changedPaths,
      includeChanged: includeChangedSummary,
      databaseContextMarkdown: compiledDbContext.markdown,
    });
    if (isCliTool(activeTool)) {
      const seq = injectSeqRef.current + 1;
      injectSeqRef.current = seq;
      setInjectBySession((prev) => ({ ...prev, [activeSession.id]: { seq, text: payload } }));
      handleCopy(payload, t("agentsWorkspace.injectedContext"));
    } else {
      handleCopy(payload, t("agentsWorkspace.copiedContext"));
    }
  }

  async function handleCopyAndOpenAntigravity() {
    const payload = buildSessionContextPayload({
      projectName,
      sessionTitle: activeSession.label,
      brief: activeBrief,
      targetCommit,
      changedPaths,
      includeChanged: includeChangedSummary,
      databaseContextMarkdown: compiledDbContext.markdown,
    });
    handleCopy(payload, t("agentsWorkspace.copiedContext"));
    if (!activeWorktreePath) return;
    try {
      const res = await launchNativeAgentTool("antigravity", activeWorktreePath);
      showToast(res.message, "ok");
    } catch (error) {
      showToast(parseAgentError(error).message, "error");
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

  function getToolOptionLabel(toolId: AgentNativeTool): string {
    const label = NATIVE_TOOL_LABELS[toolId];
    const status = nativeTools.find((item) => item.id === toolId);
    if (!status) return label;
    return status.available
      ? `${label} (${t("agentsWorkspace.installedBadge")})`
      : `${label} (${t("agentsWorkspace.notDetectedBadge")})`;
  }

  const savedViews = semantics?.savedViews ?? [];
  const hasDbSelection = dbSelection.selectedViewIds.length > 0
    || dbSelection.selectedTableIds.length > 0
    || dbSelection.selectedOntologyIds.length > 0;
  const cliSessionsToKeepAlive = effectiveSessions.filter((s) => isCliTool(s.nativeTool ?? defaultNativeTool));

  return (
    <section
      className="agents-workspace ds-surface"
      data-sidebar-open={sidebarOpen ? "true" : "false"}
      data-dock-open={contextDockOpen ? "true" : "false"}
      aria-label={t("agentsWorkspace.title")}
    >
      {/* Left Column: Projects & Sessions */}
      {sidebarOpen && (
        <aside id={sidebarId} className="agents-workspace-sidebar" aria-label={t("agentsWorkspace.projectsTitle")}>
          <header className="agents-workspace-sidebar-header">
            <div className="agents-workspace-brand">
              <ActionIcon name="ai" />
              <h2>{t("agentsWorkspace.title")}</h2>
            </div>
            <Button type="button" size="small" onClick={() => void handleOpenProjectFolder()}>
              + {t("agentsWorkspace.openProject")}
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
              <h3>{t("agentsWorkspace.sessionsTitle")}</h3>
              <button
                type="button"
                className="agents-workspace-link-btn"
                onClick={() => void handleNewBlankSession()}
              >
                + {t("agentsWorkspace.newSession")}
              </button>
            </div>

            <ul className="agents-workspace-session-list" role="tablist" aria-label={t("agentsWorkspace.sessionsTitle")}>
              {effectiveSessions.map((session) => {
                const isSelected = session.id === activeSession.id;
                const tool = session.nativeTool ?? defaultNativeTool;
                const liveRunning = cliStatusBySession[session.id] === "running";
                return (
                  <li key={session.id} className="agents-workspace-session-row" data-selected={isSelected ? "true" : "false"}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      className="agents-workspace-session-btn"
                      onClick={() => setSelectedSessionId(session.id)}
                    >
                      <span className="agents-workspace-session-top">
                        <span className="agents-workspace-session-title">{session.label}</span>
                        {liveRunning && <span className="agents-workspace-live-dot" aria-hidden="true" />}
                      </span>
                      <span className="agents-workspace-session-tool">{NATIVE_TOOL_LABELS[tool]}</span>
                    </button>
                    {!session.isLead && (
                      <button
                        type="button"
                        className="agents-workspace-agent-remove"
                        aria-label={`${t("agentsWorkspace.closeSession")}: ${session.label}`}
                        onClick={() => void handleCloseSession(session.id)}
                      >
                        ×
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>

          {toast && (
            <div className="agents-workspace-toast" data-kind={toast.kind} role="status">
              {toast.text}
            </div>
          )}
        </aside>
      )}

      {/* Center Main Stage: Single-Row Session Header + Live Session Canvas */}
      <div className="agents-workspace-main">
        <header className="agents-workspace-toolbar">
          <div className="agents-workspace-toolbar-source">
            <ActionIcon name="folder" />
            <div>
              <strong>{activeSession.label}</strong>
              <span>
                {projectName}
                {targetCommit ? ` · ${targetCommit.slice(0, 8)}` : ""}
                {logicalDbName ? ` · ${logicalDbName}` : ""}
              </span>
            </div>
          </div>

          <div className="agents-workspace-toolbar-actions">
            <select
              aria-label={t("agentsWorkspace.nativeToolLabel")}
              className="agents-workspace-tool-select"
              value={activeTool}
              onChange={(e) => void handleChangeSessionTool(e.currentTarget.value as AgentNativeTool)}
            >
              {AGENT_NATIVE_TOOLS.map((toolId) => (
                <option key={toolId} value={toolId}>{getToolOptionLabel(toolId)}</option>
              ))}
            </select>

            <Button
              type="button"
              size="small"
              onClick={handleInjectContextToActive}
            >
              {t("agentsWorkspace.injectContext")}
            </Button>

            <Button
              type="button"
              variant="primary"
              size="small"
              aria-expanded={handoffOpen}
              onClick={openHandoffPopover}
            >
              {t("agentsWorkspace.handoffNewSession")}
            </Button>
          </div>
        </header>

        {/* Compact 1-click Handoff Strip (only shown when user clicks "交接新会话") */}
        {handoffOpen && (
          <div className="agents-workspace-handoff-strip">
            <div className="agents-workspace-handoff-row">
              <span className="agents-workspace-preset-label">{t("agentsWorkspace.handoffTargetLabel")}</span>
              <select
                aria-label={t("agentsWorkspace.handoffTargetLabel")}
                className="agents-workspace-tool-select"
                value={handoffTool}
                onChange={(e) => setHandoffTool(e.currentTarget.value as AgentNativeTool)}
              >
                {AGENT_NATIVE_TOOLS.map((toolId) => (
                  <option key={toolId} value={toolId}>{getToolOptionLabel(toolId)}</option>
                ))}
              </select>
              <div className="agents-workspace-preset-chips">
                {(
                  [
                    ["review_fix", "agentsWorkspace.handoffIntentReviewFix"],
                    ["review_spec", "agentsWorkspace.handoffIntentReviewSpec"],
                    ["develop", "agentsWorkspace.handoffIntentDevelop"],
                  ] as const
                ).map(([intentKey, msgKey]) => (
                  <button
                    key={intentKey}
                    type="button"
                    className="agents-workspace-preset-chip"
                    data-active={handoffIntent === intentKey ? "true" : "false"}
                    onClick={() => setHandoffIntent(intentKey)}
                  >
                    {t(msgKey)}
                  </button>
                ))}
              </div>
            </div>
            <div className="agents-workspace-handoff-row">
              <input
                type="text"
                className="agents-workspace-handoff-note"
                value={handoffNote}
                placeholder={t("agentsWorkspace.handoffNotePlaceholder")}
                onChange={(e) => setHandoffNote(e.currentTarget.value)}
              />
              <Button type="button" size="small" onClick={() => setHandoffOpen(false)}>
                {t("codeReview.cancel")}
              </Button>
              <Button type="button" variant="primary" size="small" onClick={() => void handleCreateHandoffSession()}>
                {t("agentsWorkspace.handoffCreate")}
              </Button>
            </div>
          </div>
        )}

        {/* Session Canvas: Project Empty State OR Live Embedded CLI Terminal OR Clean Antigravity Card */}
        <div className="agents-workspace-session-canvas">
          {!activeWorktreePath ? (
            <div className="agents-workspace-empty-stage">
              <div className="agents-workspace-empty-icon" aria-hidden="true">
                <ActionIcon name="folder" />
              </div>
              <h3>{t("agentsWorkspace.selectProjectTitle")}</h3>
              <p>{t("agentsWorkspace.selectProjectDesc")}</p>
              <div className="agents-workspace-empty-actions">
                {savedProjects.map((entry) => (
                  <Button
                    key={entry.id}
                    type="button"
                    variant="primary"
                    size="small"
                    onClick={() => void handleSelectProject(entry.id)}
                  >
                    {entry.name}
                  </Button>
                ))}
                <Button
                  type="button"
                  variant={savedProjects.length === 0 ? "primary" : "secondary"}
                  size="small"
                  onClick={() => void handleOpenProjectFolder()}
                >
                  + {t("agentsWorkspace.openProject")}
                </Button>
              </div>
            </div>
          ) : (
            <>
              {/* Keep all CLI sessions mounted so switching sessions never kills live Codex / Claude Code PTYs */}
              {cliSessionsToKeepAlive.map((session) => {
                const tool = session.nativeTool ?? defaultNativeTool;
                if (!isCliTool(tool)) return null;
                const isVisible = session.id === activeSession.id;
                return (
                  <AgentSessionTerminal
                    key={`${session.id}:${tool}:${activeWorktreePath}`}
                    terminalApi={terminal}
                    tool={tool}
                    cwd={activeWorktreePath}
                    visible={isVisible}
                    colorMode={colorMode}
                    pendingInject={injectBySession[session.id] ?? null}
                    onStatusChange={(nextStatus) =>
                      setCliStatusBySession((prev) => ({ ...prev, [session.id]: nextStatus }))
                    }
                    onCopyFallback={(cmd) => handleCopy(cmd, t("codeReview.copied"))}
                  />
                );
              })}

              {/* Clean Single-Card Desktop Handoff when active tool is Google Antigravity */}
              {activeTool === "antigravity" && (
                <div className="agents-workspace-desktop-stage">
                  <div className="agents-workspace-desktop-card">
                    <div className="agents-workspace-desktop-head">
                      <strong>Google Antigravity</strong>
                      <span title={activeWorktreePath}>{activeWorktreePath}</span>
                    </div>

                    {(compiledDbContext.markdown.trim() || changedPaths.length > 0) && (
                      <div className="agents-workspace-context-pills">
                        {compiledDbContext.markdown.trim() && (
                          <span className="agents-workspace-context-pill">
                            {t("agentsWorkspace.dbContextMounted", { chars: compiledDbContext.charCount })}
                          </span>
                        )}
                        {includeChangedSummary && changedPaths.length > 0 && (
                          <span className="agents-workspace-context-pill">
                            {t("codeReview.agents.changedFilesSummary", { count: changedPaths.length })}
                          </span>
                        )}
                      </div>
                    )}

                    <textarea
                      className="agents-workspace-desktop-textarea"
                      rows={7}
                      value={activeBrief}
                      placeholder={t("agentsWorkspace.antigravityBriefPlaceholder")}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        setBriefBySession((prev) => ({ ...prev, [activeSession.id]: value }));
                      }}
                    />

                    <div className="agents-workspace-desktop-actions">
                      <Button type="button" size="small" onClick={handleInjectContextToActive}>
                        {t("agentsWorkspace.copyContextOnly")}
                      </Button>
                      <Button
                        type="button"
                        variant="primary"
                        size="small"
                        onClick={() => void handleCopyAndOpenAntigravity()}
                      >
                        {t("agentsWorkspace.copyAndOpenAntigravity")}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Right Column: Collapsible Shared Context Dock (Database + Code, 0px layout shift) */}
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
    </section>
  );
}
