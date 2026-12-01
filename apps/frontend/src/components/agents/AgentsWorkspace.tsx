import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useResolvedTheme } from "../../design-system/theme";
import { useI18n } from "../../i18n";
import {
  cancelAgentCliTurn,
  listenAgentCliTurnEvents,
  runAgentCliTurn,
} from "../../platform/agent-cli-driver";
import { parseAgentError } from "../../platform/agent-models";
import {
  detectNativeAgentTools,
  type NativeAgentToolStatus,
} from "../../platform/agent-tools";
import type {
  CodeFinderAction,
  CodeFinderTarget,
  CodeReviewPlatform,
  CodeReviewProject,
} from "../../platform/code-review";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type { TerminalSettings } from "../../platform/settings-types";
import type { TerminalPlatform } from "../../platform/terminal";
import type { DatabaseSnapshot, SemanticBundle } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { SidebarRail } from "../SidebarRail";
import type { SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { CodeProjectsPanel, CodeProjectSwitcher, type ProjectAction } from "../code-view/CodeProjectsPanel";
import "../code-view/code-review.css";
import type { TerminalCodeNavigation } from "../terminal/TerminalPane";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  createLeadAgent,
  createSpecialistAgent,
  deleteAgentRole,
  generateAgentRecordId,
  listAgentRoles,
  listAgentRuns,
  saveAgentRole,
  saveAgentRun,
} from "../code-view/agents/agent-storage";
import {
  AGENT_NATIVE_TOOLS,
  LEAD_AGENT_ID,
  type AgentNativeTool,
  type AgentRoleRecord,
  type AgentRunRecord,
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

function normalizeNativeTool(tool: string | null | undefined, fallback: AgentNativeTool): AgentNativeTool {
  if (tool === "codex" || tool === "claude_code" || tool === "antigravity" || tool === "opencode") {
    return tool;
  }
  if (tool === "gemini_cli") {
    return "antigravity";
  }
  return fallback;
}

const DB_ENGINE_LABELS: Record<DatabaseSnapshot["database"]["databaseType"], string> = {
  postgreSql: "PostgreSQL",
  mySql: "MySQL",
  sqlite: "SQLite",
};

type HandoffIntent = "review_fix" | "review_spec" | "develop";

interface LiveTurnStream {
  requestId: string;
  sessionId: string;
  sessionToolKey: string;
  tool: AgentNativeTool;
  prompt: string;
  text: string;
  toolsUsed: string[];
}

function buildContextPromptSuffix(params: {
  changedPaths: readonly string[];
  includeChanged: boolean;
  databaseContextMarkdown: string;
}): string {
  const parts: string[] = [];
  if (params.includeChanged && params.changedPaths.length > 0) {
    parts.push(
      `### Changed Files (${params.changedPaths.length})\n${params.changedPaths.slice(0, 40).map((p) => `- \`${p}\``).join("\n")}`,
    );
  }
  if (params.databaseContextMarkdown.trim()) {
    parts.push(params.databaseContextMarkdown.trim());
  }
  return parts.length > 0 ? `\n\n---\nContext:\n${parts.join("\n\n")}` : "";
}

export function AgentsWorkspace({
  codeReview,
  terminal,
  terminalSettings,
  codeNavigation,
  offlineMode = false,
  allowFinder = false,
  allowFinderReveal = allowFinder,
  visible = true,
  snapshot,
  semantics,
  ontologyDefinitions = [],
  sidebarId,
  sidebarOpen = true,
  setSidebarOpen,
  contextDockId,
  contextDockOpen = true,
  onOpenInTerminal,
}: {
  codeReview?: CodeReviewPlatform;
  terminal?: TerminalPlatform;
  terminalSettings?: TerminalSettings;
  codeNavigation?: TerminalCodeNavigation;
  offlineMode?: boolean;
  allowFinder?: boolean;
  allowFinderReveal?: boolean;
  visible?: boolean;
  snapshot?: DatabaseSnapshot;
  semantics?: SemanticBundle;
  ontologyDefinitions?: readonly ConfirmedDefinition[];
  sidebarId?: string;
  sidebarOpen?: boolean;
  setSidebarOpen?: (open: boolean) => void;
  contextDockId?: string;
  contextDockOpen?: boolean;
  onOpenModelSettings?: () => void;
  onOpenInTerminal?: (target: { cwd?: string; relativePath?: string }) => void;
}) {
  const { t, locale } = useI18n();
  const colorMode = useResolvedTheme();
  const queryClient = useQueryClient();
  const [sidebarView, setSidebarView] = useState<"projects" | "sessions">("projects");
  const [leftWidth, setLeftWidth] = useState(280);
  const [dockWidth, setDockWidth] = useState(280);
  const [projectFilter, setProjectFilter] = useState("");
  const projectScrollTopRef = useRef(0);
  const [toast, setToast] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(LEAD_AGENT_ID);
  const [sessions, setSessions] = useState<AgentRoleRecord[]>([]);
  const [runs, setRuns] = useState<AgentRunRecord[]>([]);
  const [nativeTools, setNativeTools] = useState<NativeAgentToolStatus[]>([]);
  const [viewMode, setViewMode] = useState<"chat" | "terminal">("chat");

  // Chat input & live streaming state per session
  const [draftBySession, setDraftBySession] = useState<Record<string, string>>({});
  const [providerSessionIdBySession, setProviderSessionIdBySession] = useState<Record<string, string>>({});
  const [liveTurn, setLiveTurn] = useState<LiveTurnStream | null>(null);
  const liveTurnTextRef = useRef("");
  const [cliStatusBySession, setCliStatusBySession] = useState<Record<string, "starting" | "running" | "exited" | "error">>({});
  const [injectBySession, setInjectBySession] = useState<Record<string, PendingTerminalInject>>({});
  const injectSeqRef = useRef(1);
  const streamEndRef = useRef<HTMLDivElement>(null);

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

  const catalogEntries = savedProjectsQuery.data?.projects;
  const savedProjects = useMemo(() => {
    if (!catalogEntries) return [];
    const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
    return [...catalogEntries].sort((a, b) => collator.compare(a.name, b.name)
      || collator.compare(a.path, b.path) || a.id.localeCompare(b.id));
  }, [catalogEntries, locale]);
  const savedGroups = savedProjectsQuery.data?.groups ?? [];
  const currentWorktreePath = changesQuery.data?.git?.worktrees?.find((w) => w.current)?.path ?? null;
  const savedProjectPath = activeProject?.savedProjectId
    ? (savedProjects.find((p) => p.id === activeProject.savedProjectId)?.path ?? null)
    : null;
  const waitingForWorktree = Boolean(
    codeReview && activeProject && activeProject.git !== "folder" && changesQuery.isPending,
  );
  const activeWorktreePath = waitingForWorktree ? null : (currentWorktreePath ?? savedProjectPath);

  const changedPaths = useMemo(
    () => (changesQuery.data?.files ?? []).map((f) => f.path),
    [changesQuery.data?.files],
  );

  const repoKey = activeProject?.key ?? "global-workspace";
  const projectName = activeProject?.name ?? t("agentsWorkspace.globalScope");
  const baseCommit = changesQuery.data?.git?.baseline ?? activeProject?.baseline ?? null;
  const targetCommit = changesQuery.data?.git?.head ?? activeProject?.baseline ?? null;

  useEffect(() => {
    let active = true;
    const load = async () => {
      const [roleList, runList, detectedTools] = await Promise.all([
        listAgentRoles(repoKey),
        listAgentRuns(repoKey),
        detectNativeAgentTools(),
      ]);
      if (!active) return;
      setSessions(roleList);
      setRuns(runList);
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

  // Subscribe to real-time NDJSON streaming events from Rust CLI driver.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void listenAgentCliTurnEvents((ev) => {
      setLiveTurn((current) => {
        if (!current || current.requestId !== ev.requestId) return current;
        if (ev.kind === "session" && ev.providerSessionId) {
          setProviderSessionIdBySession((prev) => ({
            ...prev,
            [current.sessionToolKey]: ev.providerSessionId!,
          }));
          return current;
        }
        if (ev.kind === "delta" && ev.text) {
          const nextText = current.text + ev.text;
          liveTurnTextRef.current = nextText;
          return { ...current, text: nextText };
        }
        if (ev.kind === "tool" && ev.toolName) {
          const nextTools = current.toolsUsed.includes(ev.toolName)
            ? current.toolsUsed
            : [...current.toolsUsed.slice(-7), ev.toolName];
          return { ...current, toolsUsed: nextTools };
        }
        return current;
      });
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  const defaultNativeTool = useMemo<AgentNativeTool>(() => {
    const preferredOrder: AgentNativeTool[] = ["codex", "antigravity", "claude_code", "opencode"];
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
        nativeTool: normalizeNativeTool(savedLead.nativeTool, defaultNativeTool),
      }
      : createLeadAgent(repoKey, t("agentsWorkspace.mainSession"), "", defaultNativeTool);
    const extras = sessions
      .filter((r) => r.id !== LEAD_AGENT_ID && !r.isLead)
      .map((r) => ({
        ...r,
        nativeTool: normalizeNativeTool(r.nativeTool, defaultNativeTool),
      }));
    return [lead, ...extras];
  }, [defaultNativeTool, repoKey, sessions, t]);

  const activeSession = useMemo<AgentRoleRecord>(
    () => effectiveSessions.find((s) => s.id === selectedSessionId) ?? effectiveSessions[0],
    [effectiveSessions, selectedSessionId],
  );
  const workspaceScopeKey = `${repoKey}:${activeWorktreePath ?? ""}`;
  const sessionScopeKey = (sessionId: string) => `${workspaceScopeKey}:${sessionId}`;
  const activeTool: AgentNativeTool = activeSession.nativeTool ?? defaultNativeTool;
  const activeSessionKey = sessionScopeKey(activeSession.id);
  const activeDraft = draftBySession[activeSessionKey] ?? "";

  const sessionRuns = useMemo(
    () => runs
      .filter((r) => r.roleId === activeSession.id)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
    [activeSession.id, runs],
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
    showToast(notice ?? t("codeReview.copied"), "ok");
  }, [showToast, t]);

  const library = codeReview?.projects;
  const finder = allowFinder ? codeReview?.finder : undefined;
  const finderReveal = allowFinderReveal ? codeReview?.finder : undefined;

  const {
    mutate: manageProject,
    mutateAsync: manageProjectAsync,
    isPending: projectBusy,
    error: projectActionError,
    variables: lastProjectAction,
  } = useMutation({
    mutationFn: async (input: ProjectAction) => {
      if (!codeReview) return undefined;
      if (input.kind === "add") return codeReview.choose();
      if (input.kind === "open") return library?.open(input.id);
      if (input.kind === "relocate") return library?.relocate(input.id);
      if (input.kind === "remove") return library?.remove(input.id);
      if (input.kind === "pin") await library?.pin(input.id, input.pinned);
      if (input.kind === "group") await library?.editGroups(input.input);
      if (input.kind === "pasteProjects" && finder) {
        try {
          const result = await finder.addProjects();
          if (result.added) showToast(t("codeReview.projects.pastedFolders", result), "ok");
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), "error");
        }
      }
      return undefined;
    },
    onSuccess: async (result, input) => {
      if (result || input.kind === "remove") {
        queryClient.setQueryData(codeReviewKeys.current, result ?? null);
      }
      if (library) await queryClient.invalidateQueries({ queryKey: codeReviewKeys.projects });
    },
  });

  const runFinder = useCallback(async (target: CodeFinderTarget, action: CodeFinderAction) => {
    const native = action === "reveal" ? finderReveal : finder;
    if (!native) return;
    try {
      const result = await native.act(target, action);
      if (action === "copy") showToast(t("codeReview.copied"), "ok");
      if (action === "paste" && result.added) {
        showToast(t("codeReview.files.pastedItems", result), "ok");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [finder, finderReveal, showToast, t]);

  const hasFinderMenu = Boolean(finder || finderReveal || onOpenInTerminal);
  const projectFinderActions = useCallback((id: string): SchemaObjectMenuAction[] => {
    const target: CodeFinderTarget = { kind: "project", id };
    const saved = savedProjects.find((entry) => entry.id === id);
    const showTerminal = Boolean(onOpenInTerminal && saved);
    return [
      ...(finderReveal ? [{ label: t("codeReview.files.revealFinder"), separatorBefore: true, run: () => void runFinder(target, "reveal") }] : []),
      ...(showTerminal ? [{ label: t("codeReview.files.openInTerminal"), separatorBefore: !finderReveal, run: () => { if (saved) onOpenInTerminal?.({ cwd: saved.path }); } }] : []),
      ...(finder ? [
        { label: t("codeReview.files.copyItem"), run: () => void runFinder(target, "copy") },
        { label: t("codeReview.files.pasteItem"), run: () => void runFinder(target, "paste") },
      ] : []),
    ];
  }, [finder, finderReveal, onOpenInTerminal, runFinder, savedProjects, t]);

  function handleOpenProjectFolder() {
    manageProject({ kind: "add" });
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
      ? (nativeTools.some((item) => item.id === "claude_code" && item.available) ? "claude_code" : "codex")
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

  async function executeStreamingTurn(params: {
    session: AgentRoleRecord;
    tool: AgentNativeTool;
    userMessage: string;
  }) {
    if (!activeWorktreePath) return;
    if (offlineMode) {
      showToast(t("settings.modelConnections.offlineWarning"), "error");
      return;
    }
    const cleanPrompt = params.userMessage.trim();
    if (!cleanPrompt || liveTurn) return;

    const requestId = generateAgentRecordId("cli");
    const runId = generateAgentRecordId("run");
    const startedAt = new Date().toISOString();
    const fullPrompt = cleanPrompt + buildContextPromptSuffix({
      changedPaths,
      includeChanged: includeChangedSummary,
      databaseContextMarkdown: compiledDbContext.markdown,
    });

    const initialRun: AgentRunRecord = {
      id: runId,
      repoKey,
      roleId: params.session.id,
      roleLabel: params.session.label,
      mode: "native_agent",
      nativeTool: params.tool,
      isOverride: false,
      connectionId: null,
      connectionName: NATIVE_TOOL_LABELS[params.tool],
      provider: null,
      model: null,
      endpointHost: null,
      baseCommit,
      targetCommit,
      prompt: cleanPrompt,
      contextSummary: compiledDbContext.summary,
      responseText: null,
      status: "running",
      errorCode: null,
      errorMessage: null,
      startedAt,
      completedAt: null,
    };

    const scopedSessionKey = sessionScopeKey(params.session.id);
    const sessionToolKey = `${scopedSessionKey}:${params.tool}`;
    liveTurnTextRef.current = "";
    setDraftBySession((prev) => ({ ...prev, [scopedSessionKey]: "" }));
    setLiveTurn({
      requestId,
      sessionId: params.session.id,
      sessionToolKey,
      tool: params.tool,
      prompt: cleanPrompt,
      text: "",
      toolsUsed: [],
    });
    await saveAgentRun(initialRun);

    try {
      const result = await runAgentCliTurn({
        requestId,
        tool: params.tool,
        worktreePath: activeWorktreePath,
        prompt: fullPrompt,
        providerSessionId: providerSessionIdBySession[sessionToolKey] ?? null,
      });
      if (result.providerSessionId) {
        setProviderSessionIdBySession((prev) => ({
          ...prev,
          [sessionToolKey]: result.providerSessionId!,
        }));
      }
      if (result.exitCode !== null && result.exitCode !== 0) {
        const message = `CLI exited with status ${result.exitCode}`;
        await saveAgentRun({
          ...initialRun,
          status: "failed",
          responseText: result.content || liveTurnTextRef.current || null,
          errorCode: "provider_error",
          errorMessage: message,
          completedAt: result.completedAt,
        });
        setDraftBySession((prev) => ({ ...prev, [scopedSessionKey]: cleanPrompt }));
        showToast(message, "error");
        return;
      }
      await saveAgentRun({
        ...initialRun,
        status: "completed",
        responseText: result.content,
        completedAt: result.completedAt,
      });
    } catch (error) {
      const parsed = parseAgentError(error);
      await saveAgentRun({
        ...initialRun,
        status: parsed.code === "cancelled" ? "cancelled" : "failed",
        responseText: liveTurnTextRef.current || null,
        errorCode: parsed.code,
        errorMessage: parsed.message,
        completedAt: new Date().toISOString(),
      });
      // Restore draft on failure/cancel so user never loses their prompt.
      setDraftBySession((prev) => ({ ...prev, [scopedSessionKey]: cleanPrompt }));
      showToast(parsed.message, "error");
    } finally {
      liveTurnTextRef.current = "";
      setLiveTurn(null);
      window.setTimeout(() => {
        streamEndRef.current?.scrollIntoView({ behavior: "smooth" });
      }, 60);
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
      ? "Review the current changes in this repository, identify any bugs, schema mismatches, or regressions, and fix them cleanly."
      : handoffIntent === "review_spec"
        ? "Review the design document and plan in this repository, call out edge cases or missing constraints, and suggest improvements."
        : "Implement the agreed specification cleanly and verify with tests.";

    const combinedPrompt = handoffNote.trim()
      ? `[${intentLabel}] ${handoffNote.trim()}\n\n${intentInstruction}`
      : `[${intentLabel}] ${intentInstruction}`;

    const nextSession = createSpecialistAgent({
      repoKey,
      label: `${intentLabel} · ${NATIVE_TOOL_LABELS[handoffTool]}`,
      mandate: combinedPrompt,
      mode: "native_agent",
      nativeTool: handoffTool,
      createdBy: "user",
    });

    await saveAgentRole(nextSession);
    setSelectedSessionId(nextSession.id);
    setHandoffNote("");
    setHandoffOpen(false);

    if (activeWorktreePath && viewMode === "chat" && !offlineMode) {
      await executeStreamingTurn({
        session: nextSession,
        tool: handoffTool,
        userMessage: combinedPrompt,
      });
    }
  }

  function handleInjectIntoTerminal() {
    const suffix = buildContextPromptSuffix({
      changedPaths,
      includeChanged: includeChangedSummary,
      databaseContextMarkdown: compiledDbContext.markdown,
    }).trim();
    if (!suffix) return;
    const seq = injectSeqRef.current + 1;
    injectSeqRef.current = seq;
    setInjectBySession((prev) => ({ ...prev, [activeSessionKey]: { seq, text: suffix } }));
    handleCopy(suffix, t("agentsWorkspace.injectedContext"));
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
  const starterPrompts = [
    t("agentsWorkspace.starter.plan"),
    t("agentsWorkspace.starter.review"),
    t("agentsWorkspace.starter.schema"),
  ];

  return (
    <section
      className="agents-workspace ds-surface"
      hidden={!visible}
      data-sidebar-open={sidebarOpen ? "true" : "false"}
      data-dock-open={contextDockOpen ? "true" : "false"}
      aria-label={t("agentsWorkspace.title")}
    >
      {/* Left Column: Activity Rail + Active Panel (Projects / Sessions), matching Code mode */}
      <div className="agents-workspace-left code-review ds-surface">
        <nav className="code-review-activity" aria-label={t("agentsWorkspace.projectsTitle")}>
          {(
            [
              { id: "projects" as const, icon: "folder" as const, label: t("codeReview.projects.title") },
              { id: "sessions" as const, icon: "comment" as const, label: t("agentsWorkspace.sessionsTitle"), count: effectiveSessions.length > 1 ? effectiveSessions.length : undefined },
            ]
          ).map((item) => {
            const isActive = sidebarOpen && sidebarView === item.id;
            return (
              <IconButton
                key={item.id}
                className="code-review-tool code-review-activity-button"
                icon={item.icon}
                label={item.label}
                aria-pressed={isActive}
                aria-controls={sidebarId}
                onClick={() => {
                  if (isActive && setSidebarOpen) {
                    setSidebarOpen(false);
                  } else {
                    setSidebarView(item.id);
                    setSidebarOpen?.(true);
                  }
                }}
              >
                {item.count !== undefined && (
                  <span className="code-review-activity-count" aria-hidden="true">
                    {item.count > 99 ? "99+" : item.count}
                  </span>
                )}
              </IconButton>
            );
          })}
        </nav>

        <aside
          id={sidebarId}
          className="agents-workspace-sidebar"
          style={{ width: leftWidth }}
          hidden={!sidebarOpen}
          aria-label={sidebarView === "projects" ? t("codeReview.projects.title") : t("agentsWorkspace.sessionsTitle")}
        >
          {sidebarView === "projects" ? (
            library ? (
              <CodeProjectsPanel
                projects={savedProjects}
                groups={savedGroups}
                currentId={activeProject?.savedProjectId}
                failedId={String(projectActionError) === "codeReviewSavedProjectUnavailable" && lastProjectAction?.kind === "open" ? lastProjectAction.id : undefined}
                busy={projectBusy}
                loading={savedProjectsQuery.isPending}
                loadFailed={savedProjectsQuery.isError}
                finderActions={hasFinderMenu ? projectFinderActions : undefined}
                allowPasteProjects={Boolean(finder)}
                filter={projectFilter}
                onFilterChange={setProjectFilter}
                scrollTopRef={projectScrollTopRef}
                onRetry={() => { void savedProjectsQuery.refetch(); }}
                onAction={manageProject}
                onActionAsync={manageProjectAsync}
              />
            ) : (
              <header className="code-review-header">
                <h2>{t("agentsWorkspace.title")}</h2>
                <div className="code-review-header-actions">
                  <IconButton
                    className="code-review-tool"
                    icon="add"
                    label={t("agentsWorkspace.openProject")}
                    onClick={() => handleOpenProjectFolder()}
                  />
                </div>
              </header>
            )
          ) : (
            <>
              <header className="code-review-header">
                {library && activeProject ? (
                  <CodeProjectSwitcher
                    name={activeProject.name}
                    currentId={activeProject.savedProjectId}
                    projects={savedProjects}
                    busy={projectBusy}
                    onAction={manageProject}
                    onManage={() => setSidebarView("projects")}
                  />
                ) : (
                  <h2 className="code-review-project-name">{t("agentsWorkspace.sessionsTitle")}</h2>
                )}
                <div className="code-review-header-actions">
                  <IconButton
                    className="code-review-tool"
                    icon="add"
                    label={t("agentsWorkspace.newSession")}
                    onClick={() => void handleNewBlankSession()}
                  />
                </div>
              </header>
              <div className="agents-workspace-sessions-body">
                <ul className="agents-workspace-session-list" role="tablist" aria-label={t("agentsWorkspace.sessionsTitle")}>
                  {effectiveSessions.map((session) => {
                    const isSelected = session.id === activeSession.id;
                    const tool = session.nativeTool ?? defaultNativeTool;
                    const scopedKey = sessionScopeKey(session.id);
                    const liveRunning = liveTurn?.sessionId === session.id || cliStatusBySession[scopedKey] === "running";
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
            </>
          )}

          {toast && (
            <div className="agents-workspace-toast" data-kind={toast.kind} role="status">
              {toast.text}
            </div>
          )}
        </aside>
        {sidebarOpen && (
          <SidebarRail
            side="left"
            expanded
            width={leftWidth}
            minWidth={220}
            maxWidth={420}
            onResize={setLeftWidth}
            onToggle={() => setSidebarOpen?.(false)}
          />
        )}
      </div>

      {/* Center Main Stage: Clean Single-Row Header + Streaming Native Chat / Terminal */}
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

            <div className="agents-workspace-segmented" role="tablist" aria-label={t("agentsWorkspace.title")}>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "chat"}
                onClick={() => setViewMode("chat")}
              >
                {t("agentsWorkspace.viewModeChat")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "terminal"}
                onClick={() => setViewMode("terminal")}
              >
                {t("agentsWorkspace.viewModeTerminal")}
              </button>
            </div>

            {viewMode === "terminal" && (
              <Button type="button" size="small" onClick={handleInjectIntoTerminal}>
                {t("agentsWorkspace.injectContext")}
              </Button>
            )}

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

        {/* Compact 1-click Handoff Strip */}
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
                {t("agentsWorkspace.handoffAutoStart")}
              </Button>
            </div>
          </div>
        )}

        {/* Session Canvas */}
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
                    onClick={() => manageProject({ kind: "open", id: entry.id })}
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
              {/* Streaming Apple-Native Chat Mode (Default for Codex / Antigravity / Claude Code / OpenCode) */}
              {viewMode === "chat" && (
                <div className="agents-chat-studio">
                  <div className="agents-chat-stream">
                    <div className="agents-chat-stream-inner">
                      {sessionRuns.length === 0 && !liveTurn ? (
                        <div className="agents-chat-hero">
                          <div className="agents-workspace-empty-icon" aria-hidden="true">
                            <ActionIcon name="ai" />
                          </div>
                          <h3>{NATIVE_TOOL_LABELS[activeTool]}</h3>
                          <p>{t("agentsWorkspace.localSubHint")}</p>
                          <div className="agents-chat-starters">
                            {starterPrompts.map((starter) => (
                              <button
                                key={starter}
                                type="button"
                                className="agents-workspace-preset-chip"
                                onClick={() => setDraftBySession((prev) => ({ ...prev, [activeSessionKey]: starter }))}
                              >
                                {starter}
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="agents-chat-messages">
                          {sessionRuns.map((run) => {
                            const isLiveThisRun = liveTurn && run.status === "running" && liveTurn.sessionId === activeSession.id;
                            const replyText = isLiveThisRun ? liveTurn.text : (run.responseText ?? "");
                            return (
                              <div key={run.id} className="agents-chat-turn">
                                <div className="agents-chat-bubble-user">
                                  <p>{run.prompt}</p>
                                </div>
                                <div className="agents-chat-bubble-assistant" data-status={run.status}>
                                  <div className="agents-chat-assistant-head">
                                    <strong>{run.connectionName ?? NATIVE_TOOL_LABELS[activeTool]}</strong>
                                    {run.targetCommit && <span>{run.targetCommit.slice(0, 8)}</span>}
                                    <span className="agents-chat-status-pill" data-status={run.status}>
                                      {t(`codeReview.agents.status.${run.status}`)}
                                    </span>
                                  </div>
                                  {isLiveThisRun && liveTurn.toolsUsed.length > 0 && (
                                    <div className="agents-workspace-context-pills">
                                      {liveTurn.toolsUsed.map((toolName) => (
                                        <span key={toolName} className="agents-workspace-context-pill">
                                          {toolName}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                  {replyText ? (
                                    <pre className="agents-chat-reply">{replyText}</pre>
                                  ) : isLiveThisRun ? (
                                    <p className="agents-chat-thinking">
                                      {t("agentsWorkspace.streamingThinking", { tool: NATIVE_TOOL_LABELS[activeTool] })}
                                    </p>
                                  ) : null}
                                  {run.errorMessage && (
                                    <p className="agents-chat-error">{run.errorMessage}</p>
                                  )}
                                  {replyText && !isLiveThisRun && (
                                    <div className="agents-chat-reply-actions">
                                      <Button
                                        type="button"
                                        size="small"
                                        onClick={() => handleCopy(replyText, t("codeReview.agents.responseCopied"))}
                                      >
                                        {t("codeReview.copy")}
                                      </Button>
                                    </div>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                          <div ref={streamEndRef} />
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Docked Apple Composer */}
                  <div className="agents-chat-composer-wrap">
                    <div className="agents-chat-composer-card">
                      {(compiledDbContext.markdown.trim() || (includeChangedSummary && changedPaths.length > 0)) && (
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
                        className="agents-chat-input"
                        rows={3}
                        value={activeDraft}
                        placeholder={t("agentsWorkspace.chatPlaceholder", { tool: NATIVE_TOOL_LABELS[activeTool] })}
                        onChange={(e) => {
                          const value = e.currentTarget.value;
                          setDraftBySession((prev) => ({ ...prev, [activeSessionKey]: value }));
                        }}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && activeDraft.trim() && !liveTurn && !offlineMode) {
                            e.preventDefault();
                            void executeStreamingTurn({
                              session: activeSession,
                              tool: activeTool,
                              userMessage: activeDraft,
                            });
                          }
                        }}
                      />

                      <div className="agents-chat-composer-footer">
                        <span className="agents-chat-sub-hint">
                          {offlineMode ? t("settings.modelConnections.offlineWarning") : t("agentsWorkspace.localSubHint")}
                        </span>
                        {liveTurn ? (
                          <Button
                            type="button"
                            variant="danger"
                            size="small"
                            onClick={() => void cancelAgentCliTurn(liveTurn.requestId)}
                          >
                            {t("agentsWorkspace.stopRun")}
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="primary"
                            size="small"
                            disabled={offlineMode || !activeDraft.trim()}
                            onClick={() => void executeStreamingTurn({
                              session: activeSession,
                              tool: activeTool,
                              userMessage: activeDraft,
                            })}
                          >
                            {t("agentsWorkspace.sendMessage")}
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Optional Embedded Live Terminal Mode (kept alive when opened) */}
              {viewMode === "terminal" && effectiveSessions.map((session) => {
                const tool = session.nativeTool ?? defaultNativeTool;
                const scopedKey = sessionScopeKey(session.id);
                return (
                  <AgentSessionTerminal
                    key={`${scopedKey}:${tool}`}
                    terminalApi={terminal}
                    tool={tool}
                    cwd={activeWorktreePath}
                    visible={visible && session.id === activeSession.id}
                    offlineMode={offlineMode}
                    settings={terminalSettings}
                    colorMode={colorMode}
                    codeNavigation={codeNavigation}
                    pendingInject={injectBySession[scopedKey] ?? null}
                    onStatusChange={(nextStatus) =>
                      setCliStatusBySession((prev) => ({ ...prev, [scopedKey]: nextStatus }))
                    }
                    onCopyFallback={(cmd) => handleCopy(cmd, t("codeReview.copied"))}
                  />
                );
              })}
            </>
          )}
        </div>
      </div>

      {/* Right Column: Collapsible Shared Context Dock (Database + Code, resizable) */}
      {contextDockOpen && (
        <div className="agents-workspace-right">
          <SidebarRail
            side="right"
            expanded
            width={dockWidth}
            minWidth={220}
            maxWidth={480}
            onResize={setDockWidth}
            onToggle={() => {}}
          />
          <aside
            id={contextDockId}
            className="agents-workspace-dock"
            style={{ width: dockWidth }}
            aria-label={t("agentsWorkspace.contextDockTitle")}
          >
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
        </div>
      )}
    </section>
  );
}
