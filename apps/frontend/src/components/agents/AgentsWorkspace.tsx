import { readPanelWidth, WORKSPACE_LEFT_WIDTH, writePanelWidth } from "../../design-system/workspace-layout";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useResolvedTheme } from "../../design-system/theme";
import { useI18n } from "../../i18n";
import {
  findTaskLocalSession, getLegacySessionEngines, listCompareCandidateSessions, validateLocalSessionExecution, saveLocalAgentSession, type LocalAgentSession, type LocalAgentSessionInput,
} from "../../platform/local-agent-sessions";
import { ConversationList } from "./ConversationList";
import { useProjectConversations, useConversationHistory, useLinkedRunHistory, sessionHistoryKey, sessionRunsKey } from "./use-project-conversations";
import { validateCodexSessionExecution } from "./native-codex-reader";
import { buildInteractiveCliCommand } from "./agent-cli-command";
import {
  cancelAgentCliTurn,
  cleanupManagedWorktree,
  computeWorkspaceDiffFingerprint,
  createCompareWorktrees,
  inspectCompareWorktreesDiff,
  inspectWorktreeBootstrapConfig,
  listAgentOrchestratorPlans,
  preserveManagedWorktreeHead,
  listenAgentCliTurnEvents,
  listenAgentOrchestratorEvents,
  prepareResumeAgentOrchestratorPlan,
  respondAgentOrchestratorDecision,
  runAgentCliTurn,
  type AutonomyLevel,
  type CompareWorktreeDiffEntry,
  type OrchestratorMode,
} from "../../platform/agent-cli-driver";
import { parseAgentError } from "../../platform/agent-models";
import {
  isInstalledAgentCli,
  listNativeAgentModels,
  type NativeAgentModelCatalog,
} from "../../platform/agent-tools";
import {
  resolveCodeProjectRepoKey,
  type CodeFinderAction,
  type CodeFinderTarget,
  type CodeReviewPlatform,
  type CodeReviewProject,
} from "../../platform/code-review";
import { LocalAdaptationEnabled } from "../../platform/local-adaptation";
import { useLocalContextSummary } from "../../platform/local-context-summary";
import { isDesktopRecordStoreAvailable } from "../../platform/workspace-records";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type { BrowserBridgeSettings, TerminalSettings } from "../../platform/settings-types";
import type { TerminalPlatform } from "../../platform/terminal";
import type { DatabaseSnapshot, SemanticBundle } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../SchemaObjectMenu";
import { SidebarRail } from "../SidebarRail";
import { CodeProjectsPanel, CodeProjectSwitcher, type ProjectAction } from "../code-view/CodeProjectsPanel";
import "../code-view/code-review.css";
import {
  AgentContentCanvas,
  type AgentTableRef,
} from "./renderer";
import { AgentTurnBubble } from "./sections/AgentTurnBubble";
import { ActiveAgentRunProgress } from "./sections/AgentRunProgress";
import { AgentRosterRowSnippet } from "./sections/AgentRosterRowSnippet";
import {
  createAgentTurnsStore,
  findLiveTurnInMap,
  selectRunningSignatureForRepo,
  useAgentTurns,
  type LiveTurnStream,
} from "./state/agent-turns-store";
import {
  createAgentOrchestrationStore,
  useRepoOrchestrationState,
} from "./state/agent-orchestration-store";
import { buildForwardedQuotePrompt } from "./user-prompt-parser";
import type { TerminalCodeNavigation } from "../terminal/TerminalPane";
import {
  AGENT_RECORDS_CHANGED_EVENT,
  createLeadAgent,
  createSpecialistAgent,
  deleteAgentRole,
  generateAgentRecordId,
  getAgentWorkspaceDefaults,
  githubTaskSessionId,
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
  type AgentAvatarPortraitId,
  type AgentNativeTool,
  type AgentRoleRecord,
  type AgentRunRecord,
  type AgentTaskRecord,
  type AgentWorkspaceDefaults,
  type GitHubExternalRef,
} from "../code-view/agents/agent-types";
import { githubDeleteManagedWorktreeRecord } from "../../platform/github";
import {
  buildManagedWorktreeItems, managedWorktreeHygieneKey, managedWorktreeLinksKey, useManagedWorktreeHygiene,
  worktreePathKey, type ManagedWorktreeItem, type WorktreeInspectRequest,
} from "./managed-worktree-items";
import { useActiveTask } from "../github/ActiveTaskContext";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import {
  AgentAvatar,
  getAvatarPortraitLabel,
  isDefaultOrPortraitAgentLabel,
  PRESET_AVATAR_IDENTITIES,
  randomizeAgentIdentity,
  resolveAgentIdentity,
} from "./avatar";
import {
  AgentCapabilityPicker,
  type AgentCapabilityUpdate,
} from "./model-picker/AgentCapabilityPicker";
import { useNativeAgentTools } from "./useNativeAgentTools";
import { AgentEngineBrandIcon } from "./model-picker/AgentEngineBrandIcon";
import {
  buildDefaultWorkspaceConfig,
  clampEffortForSelection,
  formatModelDisplayName,
  getEffortLabel,
  getEffortStopsForSelection,
  resolveEffectiveAgentRuntime,
  supportsFastForSelection,
} from "./model-picker/engine-capabilities";
import {
  sortPresenceMembers,
  type AgentPresenceMember,
  type AgentPresencePendingDecision,
  type AgentPresenceStore,
} from "./agent-presence-store";
import { AgentMissionReader } from "./AgentMissionReader";
import type { BrowserBridgeMcpMode } from "../../platform/browser-bridge";
import {
  BrowserPreviewPopoverButton,
} from "./BrowserBridgeCard";
import {
  formatAttachmentsForPrompt,
  type AgentDraftAttachment,
} from "./agent-draft-attachments";
import {
  filterPreviewPortsForWorktree,
  useLocalPreviewPorts,
} from "../terminal/terminal-preview-ports";
import { TaskReviewHandoff } from "./TaskReviewHandoff";
import { TaskMission } from "./TaskMission";
import { findSessionTask } from "./task-session";
import { taskGoalPrompt } from "./task-evidence";
import { AgentRightInspector, type InspectorTab } from "./AgentRightInspector";
import {
  AgentProfileSheet,
  type AgentProfileUpdate,
} from "./AgentProfileSheet";
import {
  OrchestratorChatStrip,
  OrchestratorDecisionDock,
} from "./AgentOrchestrationCards";
import {
  AutonomySliderPopover,
  LeadModeMenuButton,
} from "./AgentComposerControls";
import {
  buildOrchestratorTurnConfig,
  extractActiveMentionQuery,
  extractMentionedSpecialists,
  loadLeadOrchestratorPrefs,
  saveLeadOrchestratorPrefs,
  type MissionReaderTarget,
} from "./agent-orchestration";
import { extractSessionArtifacts } from "./agent-artifacts";
import {
  AGENT_ROLE_PRESETS,
  NATIVE_TOOL_SHORT_LABELS,
  deriveAgentRosterPreview,
  extractRosterSnippet,
  type AgentRolePreset,
} from "./agent-presets";
import { AgentSessionTerminal, type PendingTerminalInject } from "./AgentSessionTerminal";
import {
  compileAgentDatabaseContext,
  EMPTY_DB_CONTEXT_SELECTION,
  formatTableId,
  listSnapshotTables,
  sanitizeLogicalDatabaseName,
  wrapUntrustedDbMetadata,
  type AgentDbContextSelection,
} from "./agent-db-context";
import { AgentCompareModal, type AgentCompareLaunchRequest } from "./compare/AgentCompareModal";
import { AgentComparePanel } from "./compare/AgentComparePanel";
import {
  COMPARE_RUN_MAX_CANDIDATES,
  COMPARE_RUN_MIN_CANDIDATES,
  buildCompareBranchSuffix,
  buildCompareCandidateSessionId,
  buildCompareRunSlug,
  createCompareRunId,
  listCompareRuns,
  listLinkedCompareRuns,
  saveCompareRun,
  type CompareCandidateSlot,
  type CompareRunRecord,
} from "./compare/compare-run";
import "./compare/agent-compare.css";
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

export interface AgentPromptRequest {
  id: number;
  source: "code-comments" | "query-sql" | "query-error" | "terminal-output" | "model" | "database" | "github-task";
  prompt: string;
  notice?: string;
  mountTableIds?: readonly string[];
  taskId?: string | null;
  taskRevision?: number;
  interactionMode?: "develop" | "review";
  externalRef?: GitHubExternalRef | null;
  sessionLabel?: string;
  worktreePath?: string | null;
  sourceCwd?: string | null;
  deliveryMode?: "attach" | "replace_draft" | "auto_start";
  switchToWorkspace?: boolean;
  attachments?: readonly AgentDraftAttachment[];
  autoStart?: boolean;
}

interface SessionGitHubTaskMeta {
  repoKey: string;
  taskId: string | null;
  taskRevision?: number;
  interactionMode: "develop" | "review";
  externalRef?: GitHubExternalRef | null;
}

interface ActiveLeadRunMeta {
  projectRoot?: string;
  runId: string;
  repoKey: string;
  worktreePath: string;
  leadSessionId: string;
  taskId: string | null;
  taskRevision: number | null;
  externalRef: GitHubExternalRef | null;
}

type GitHubLinkedAgentRunRecord = AgentRunRecord & {
  externalRef?: GitHubExternalRef | null;
};

function latestRunsByRole(runs: readonly AgentRunRecord[]): Map<string, AgentRunRecord> {
  const latest = new Map<string, AgentRunRecord>();
  for (const run of runs) {
    const previous = latest.get(run.roleId);
    if (!previous || run.startedAt >= previous.startedAt) latest.set(run.roleId, run);
  }
  return latest;
}

function buildContextPromptSuffix(params: {
  changedPaths: readonly string[];
  includeChanged: boolean;
  databaseContextMarkdown: string;
  databaseSourceLabel?: string | null;
}): string {
  const parts: string[] = [];
  if (params.includeChanged && params.changedPaths.length > 0) {
    parts.push(
      `### Changed Files (${params.changedPaths.length})\n${params.changedPaths.slice(0, 40).map((p) => `- \`${p}\``).join("\n")}`,
    );
  }
  if (params.databaseContextMarkdown.trim()) {
    parts.push(
      wrapUntrustedDbMetadata(
        params.databaseSourceLabel ?? "database",
        params.databaseContextMarkdown.trim(),
      ),
    );
  }
  return parts.length > 0 ? `\n\n---\nContext:\n${parts.join("\n\n")}` : "";
}

const PROVIDER_SESSIONS_STORAGE_KEY = "nodalstudio.agents.providerSessions.v1";
const MAX_STORED_PROVIDER_SESSIONS = 120;
const MAX_KEPT_TERMINALS = 8;

interface MountedTerminalEntry {
  key: string;
  repoKey: string;
  sessionId: string;
  sessionKey: string;
  sessionToolKey: string;
  tool: AgentNativeTool;
  runtime: ReturnType<typeof resolveEffectiveAgentRuntime>;
  cwd: string;
  localSessionId?: string;
  providerId?: string | null;
  nativeSession?: import("../../platform/agent-cli-driver").NativeSessionExecution;
}

function codexTarget(session: LocalAgentSession | null) {
  if (session?.engine !== "codex" || !session.providerSessionId || !session.cwd || !session.worktreePath) return undefined;
  return { providerSessionId: session.providerSessionId, cwd: session.cwd, profile: session.profile, worktreePath: session.worktreePath };
}

function loadStoredProviderSessions(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(PROVIDER_SESSIONS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) {
        result[k] = v.trim();
      }
    }
    return result;
  } catch {
    return {};
  }
}

function saveStoredProviderSessions(map: Record<string, string>): void {
  try {
    const entries = Object.entries(map);
    const trimmed = entries.length > MAX_STORED_PROVIDER_SESSIONS
      ? Object.fromEntries(entries.slice(entries.length - MAX_STORED_PROVIDER_SESSIONS))
      : map;
    window.localStorage.setItem(PROVIDER_SESSIONS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota/unavailable errors.
  }
}

export function AgentsWorkspace({
  nativeSessionsEnabled = false,
  codeReview,
  terminal,
  terminalSettings,
  browserBridgeSettings,
  codeNavigation,
  offlineMode = false,
  remoteAiAllowed = true,
  databaseProjectRemoteAiAllowed,
  databaseRemoteAiAllowed = true,
  allowFinder = false,
  allowFinderReveal = allowFinder,
  visible = true,
  snapshot,
  isLatestSnapshot = true,
  historyPreview = false,
  semantics,
  ontologyDefinitions = [],
  sidebarId,
  sidebarOpen = true,
  setSidebarOpen,
  contextDockId,
  contextDockOpen = true,
  setContextDockOpen,
  managedWorktrees,
  worktreeInspectRequest,
  onConsumeWorktreeInspect,
  onOpenWorktreeChanges,
  onOpenInTerminal,
  onOpenSqlInQuery,
  onRunInTerminal,
  onOpenDatabaseMode,
  onOpenCodeMode,
  onLocateTable,
  onOpenTableInDatabase,
  promptRequest,
  onConsumePromptRequest,
  presenceStore,
  onSwitchToAgentsMode,
}: {
  nativeSessionsEnabled?: boolean;
  codeReview?: CodeReviewPlatform;
  terminal?: TerminalPlatform;
  terminalSettings?: TerminalSettings;
  browserBridgeSettings?: BrowserBridgeSettings;
  codeNavigation?: TerminalCodeNavigation;
  offlineMode?: boolean;
  remoteAiAllowed?: boolean;
  databaseProjectRemoteAiAllowed?: boolean;
  databaseRemoteAiAllowed?: boolean;
  allowFinder?: boolean;
  allowFinderReveal?: boolean;
  visible?: boolean;
  snapshot?: DatabaseSnapshot;
  isLatestSnapshot?: boolean;
  historyPreview?: boolean;
  semantics?: SemanticBundle;
  ontologyDefinitions?: readonly ConfirmedDefinition[];
  sidebarId?: string;
  sidebarOpen?: boolean;
  setSidebarOpen?: (open: boolean) => void;
  contextDockId?: string;
  contextDockOpen?: boolean;
  setContextDockOpen?: (open: boolean) => void;
  managedWorktrees?: readonly ManagedWorktreeItem[];
  worktreeInspectRequest?: WorktreeInspectRequest | null;
  onConsumeWorktreeInspect?: (nonce: number) => void;
  onOpenWorktreeChanges?: (path: string, view: "local" | "branch") => void;
  onOpenModelSettings?: () => void;
  onOpenInTerminal?: (target: { cwd?: string; relativePath?: string }) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (target: { command: string; cwd?: string }) => void;
  onOpenDatabaseMode?: () => void;
  onOpenCodeMode?: () => void;
  onLocateTable?: (table: AgentTableRef) => void;
  onOpenTableInDatabase?: (table: AgentTableRef) => void;
  promptRequest?: AgentPromptRequest;
  onConsumePromptRequest?: (id: number) => void;
  presenceStore?: AgentPresenceStore;
  onSwitchToAgentsMode?: () => void;
}) {
  const { t, locale } = useI18n();
  const colorMode = useResolvedTheme();
  const queryClient = useQueryClient();
  const [sidebarView, setSidebarView] = useState<"projects" | "sessions">("sessions");
  const [sidebarTransition, setSidebarTransition] = useState<"to-projects" | "to-sessions">();
  const sidebarRef = useRef<HTMLElement>(null);
  const sidebarFocusFrameRef = useRef(0);
  const [leftWidth, setLeftWidth] = useState(() => readPanelWidth("nodalstudio:agents:sidebar-width", WORKSPACE_LEFT_WIDTH, 240, 460));
  const [dockWidth, setDockWidth] = useState(() => readPanelWidth("nodalstudio:agents:dock-width", 280, 220, 480));
  const [projectFilter, setProjectFilter] = useState("");
  const projectScrollTopRef = useRef(0);
  const [toast, setToast] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(LEAD_AGENT_ID);
  const [sessions, setSessions] = useState<AgentRoleRecord[]>([]);
  const [loadedRolesRepoKey, setLoadedRolesRepoKey] = useState<string | null>(null);
  const [runs, setRuns] = useState<AgentRunRecord[]>([]);
  const [allWorktrees, setAllWorktrees] = useState(false);
  const [listLimit, setListLimit] = useState(50);
  const [expandedRunRecord, setExpandedRunRecord] = useState<string | null>(null);
  const [selection, setSelection] = useState<{ root: string; session: LocalAgentSession; writable: boolean } | null>(null);
  const currentConversation = useRef<LocalAgentSession | null>(null);
  const runBindings = useRef(new Map<string, { root: string; input: LocalAgentSessionInput }>());
  const submittingDrafts = useRef(new Set<string>());
  const { nativeTools, nativeToolsLoaded, redetectTools } = useNativeAgentTools(visible);
  const installedTools = useMemo(
    () => AGENT_NATIVE_TOOLS.filter((id) => nativeTools.some((tool) => tool.id === id && isInstalledAgentCli(tool))),
    [nativeTools],
  );
  const [workspaceDefaultsLoaded, setWorkspaceDefaultsLoaded] = useState(false);
  const [sessionWorktreePathByKey, setSessionWorktreePathByKey] = useState<Record<string, string>>({});
  const [compareRuns, setCompareRuns] = useState<CompareRunRecord[]>([]);
  const compareRunsRef = useRef<CompareRunRecord[]>([]);
  useEffect(() => {
    compareRunsRef.current = compareRuns;
  }, [compareRuns]);
  const [activeCompareRunEntry, setActiveCompareRunEntry] = useState<{ repoKey: string; id: string } | null>(null);
  const [compareModalEntry, setCompareModalEntry] = useState<{ repoKey: string; open: boolean } | null>(null);
  const [launchingCompare, setLaunchingCompare] = useState(false);
  const fetchedModelToolsRef = useRef<Set<AgentNativeTool>>(new Set());
  const [viewMode, setViewMode] = useState<"chat" | "terminal">("chat");
  const [terminalToolbar, setTerminalToolbar] = useState<HTMLDivElement | null>(null);
  const [worktreeActionPath, setWorktreeActionPath] = useState<string | null>(null);
  const worktreeActionRef = useRef<string | null>(null);

  // Chat input, live streaming & lazy keep-alive terminal sessions
  const [draftBySession, setDraftBySession] = useState<Record<string, string>>({});
  const [providerSessionIdBySession, setProviderSessionIdBySession] = useState<Record<string, string>>(
    () => loadStoredProviderSessions(),
  );
  const [keptTerminals, setKeptTerminals] = useState<MountedTerminalEntry[]>([]);
  const [turnsStore] = useState(() => createAgentTurnsStore());
  const [orchestrationStore] = useState(() => createAgentOrchestrationStore());
  const delegatedRunByRequestIdRef = useRef<Record<string, GitHubLinkedAgentRunRecord>>({});
  const activeLeadRunsRef = useRef<Map<string, ActiveLeadRunMeta>>(new Map());
  const liveTurnScopeByRequestIdRef = useRef<Record<string, string>>({});
  const [orchestratorMode, setOrchestratorMode] = useState<OrchestratorMode>(
    () => loadLeadOrchestratorPrefs().mode,
  );
  const [autonomyLevel, setAutonomyLevel] = useState<AutonomyLevel>(
    () => loadLeadOrchestratorPrefs().autonomy,
  );
  const handleChangeOrchestratorMode = useCallback((nextMode: OrchestratorMode) => {
    setOrchestratorMode(nextMode);
    saveLeadOrchestratorPrefs({ mode: nextMode, autonomy: autonomyLevel });
  }, [autonomyLevel]);
  const handleChangeAutonomyLevel = useCallback((nextLevel: AutonomyLevel) => {
    setAutonomyLevel(nextLevel);
    saveLeadOrchestratorPrefs({ mode: orchestratorMode, autonomy: nextLevel });
  }, [orchestratorMode]);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("mission");
  const [injectBySession, setInjectBySession] = useState<Record<string, PendingTerminalInject>>({});
  const injectSeqRef = useRef(1);
  const chatStreamRef = useRef<HTMLDivElement>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [composerFocusTick, setComposerFocusTick] = useState(0);
  const consumedPromptIdRef = useRef<number | undefined>(undefined);
  const { tasks: activeRepoTasks, activeTask: activeGitHubTask, setActiveTaskId, selectTask } = useActiveTask();
  const [githubTaskMetaBySession, setGithubTaskMetaBySession] = useState<
    Record<string, SessionGitHubTaskMeta>
  >({});
  const githubTaskMetaBySessionRef = useRef<Record<string, SessionGitHubTaskMeta>>({});
  useEffect(() => {
    githubTaskMetaBySessionRef.current = githubTaskMetaBySession;
  }, [githubTaskMetaBySession]);
  const updateSessionGitHubTaskMeta = useCallback(
    (sessionKey: string, nextMeta: SessionGitHubTaskMeta | null) => {
      setGithubTaskMetaBySession((prev) => {
        if (nextMeta === null) {
          if (!(sessionKey in prev)) return prev;
          const next = { ...prev };
          delete next[sessionKey];
          return next;
        }
        return { ...prev, [sessionKey]: nextMeta };
      });
    },
    [],
  );
  const toastTimerRef = useRef<number | undefined>(undefined);
  const scrollTimerRef = useRef<number | undefined>(undefined);
  const loadSeqRef = useRef(0);
  const selectedSessionIdRef = useRef(selectedSessionId);
  const workspaceScopeKeyRef = useRef("");
  const viewModeRef = useRef(viewMode);
  const visibleRef = useRef(visible);

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId]);

  useEffect(() => {
    viewModeRef.current = viewMode;
  }, [viewMode]);

  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);

  useEffect(() => () => {
    window.clearTimeout(toastTimerRef.current);
    window.clearTimeout(scrollTimerRef.current);
  }, []);

  useEffect(() => {
    if (composerFocusTick === 0) return;
    const timer = window.setTimeout(() => {
      composerRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [composerFocusTick]);

  // Contextual Apple HIG menus & single-engine capability picker
  const [forwardMenu, setForwardMenu] = useState<{ replyText: string; anchor: HTMLElement } | null>(null);
  const [forwardedQuoteBySession, setForwardedQuoteBySession] = useState<
    Record<string, { sourceLabel: string; sourcePortraitId?: AgentAvatarPortraitId; branchNote: string; replyText: string }>
  >({});
  const [quotePreviewSessionKey, setQuotePreviewSessionKey] = useState<string | null>(null);
  const [createAgentMenuAnchor, setCreateAgentMenuAnchor] = useState<HTMLElement | null>(null);
  const [capabilityPickerOpen, setCapabilityPickerOpen] = useState(false);
  const [workspaceDefaultsRaw, setWorkspaceDefaultsRaw] = useState<AgentWorkspaceDefaults | null>(null);
  const [modelCatalogs, setModelCatalogs] = useState<Partial<Record<AgentNativeTool, NativeAgentModelCatalog>>>({});
  const [refreshingModelTool, setRefreshingModelTool] = useState<AgentNativeTool | null>(null);

  // Agent Roster search, unread badges, profile sheet & Apple HIG context menu
  const [rosterSearchOpen, setRosterSearchOpen] = useState(false);
  const [rosterQuery, setRosterQuery] = useState("");
  const [unreadSessionIds, setUnreadSessionIds] = useState<Record<string, boolean>>({});
  const [editingRole, setEditingRole] = useState<AgentRoleRecord | null>(null);

  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "m") {
        event.preventDefault();
        setEditingRole(null);
        setCapabilityPickerOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible]);
  const [missionReaderEntry, setMissionReaderEntry] = useState<{
    repoKey: string;
    target: MissionReaderTarget;
  } | null>(null);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const [rosterRollTickById, setRosterRollTickById] = useState<Record<string, number>>({});
  const [rosterMenu, setRosterMenu] = useState<
    | { role: AgentRoleRecord; x: number; y: number; anchor?: never }
    | { role: AgentRoleRecord; anchor: HTMLElement; x?: never; y?: never }
    | null
  >(null);

  // Right Shared Context Dock state
  const [dbSelectionBySource, setDbSelectionBySource] = useState<Record<string, AgentDbContextSelection>>({});
  const [allowDynamicDbToolsBySource, setAllowDynamicDbToolsBySource] = useState<Record<string, boolean>>({});
  const [enableBrowserMcp, setEnableBrowserMcp] = useState(false);
  const [browserMcpModeOverride, setBrowserMcpModeOverride] = useState<BrowserBridgeMcpMode | null>(null);
  const browserMcpMode: BrowserBridgeMcpMode = browserMcpModeOverride ?? browserBridgeSettings?.defaultMcpMode ?? "observe_only";
  const [attachmentsBySession, setAttachmentsBySession] = useState<Record<string, AgentDraftAttachment[]>>({});
  const [expandedAttachmentId, setExpandedAttachmentId] = useState<string | null>(null);
  const detectedPreviewPorts = useLocalPreviewPorts();
  const [allowFullSchemaDbMcpBySource, setAllowFullSchemaDbMcpBySource] = useState<Record<string, boolean>>({});
  const [tableFilter, setTableFilter] = useState("");
  const [includeChangedSummary, setIncludeChangedSummary] = useState(true);

  const snapshotSourceId = snapshot?.sourceId ?? "";
  const dbSelection = dbSelectionBySource[snapshotSourceId] ?? EMPTY_DB_CONTEXT_SELECTION;
  const allowDynamicDbTools = Boolean(snapshotSourceId && allowDynamicDbToolsBySource[snapshotSourceId]);
  const allowFullSchemaDbMcp = Boolean(snapshotSourceId && allowFullSchemaDbMcpBySource[snapshotSourceId]);
  const setAllowDynamicDbTools = useCallback(
    (enabled: boolean) => {
      if (!snapshotSourceId) return;
      setAllowDynamicDbToolsBySource((prev) => ({ ...prev, [snapshotSourceId]: enabled }));
    },
    [snapshotSourceId],
  );
  const setAllowFullSchemaDbMcp = useCallback(
    (enabled: boolean) => {
      if (!snapshotSourceId) return;
      setAllowFullSchemaDbMcpBySource((prev) => ({ ...prev, [snapshotSourceId]: enabled }));
    },
    [snapshotSourceId],
  );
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
    window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3000);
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
  const worktreeHygieneQuery = useManagedWorktreeHygiene(
    activeWorktreePath,
    managedWorktrees === undefined && Boolean(activeProject && activeProject.git !== "folder"),
  );
  const worktreeBootstrapQuery = useQuery({
    queryKey: ["worktree-bootstrap-config", activeWorktreePath],
    queryFn: () => inspectWorktreeBootstrapConfig(activeWorktreePath ?? ""),
    enabled: Boolean(activeWorktreePath && activeProject && activeProject.git !== "folder"),
    staleTime: 60_000,
    retry: false,
  });
  const repoKey = resolveCodeProjectRepoKey(activeProject) ?? "global-workspace";
  const sessionProjectRoot = savedProjectPath ?? activeWorktreePath ?? "";
  const useSessionList = nativeSessionsEnabled && Boolean(activeWorktreePath && sessionProjectRoot);
  const legacyEngines = useQuery({ queryKey: ["legacy-agent-engines"], queryFn: getLegacySessionEngines,
    enabled: nativeSessionsEnabled, staleTime: Infinity, retry: false });
  const readerAvailable = !offlineMode && remoteAiAllowed && installedTools.includes("codex")
    && legacyEngines.isSuccess && !legacyEngines.data.includes("codex");
  const conversations = useProjectConversations({
    root: sessionProjectRoot, repoKey, enabled: useSessionList && visible, canReadCodex: readerAvailable,
    scope: allWorktrees ? null : activeWorktreePath, roleIds: [...new Set([LEAD_AGENT_ID, ...sessions.map(s => s.id)])],
    paths: [...new Set([...(changesQuery.data?.git?.worktrees ?? []).map(w => w.path), ...(activeWorktreePath ? [activeWorktreePath] : [])])],
    runs, ready: loadedRolesRepoKey === repoKey,
  });
  const sessionRows = useMemo(() => [...new Map((conversations.local.data?.pages.flat() ?? []).map(row => [row.localSessionId, row])).values()], [conversations.local.data]);
  const savedSelection = selection && worktreePathKey(selection.root) === worktreePathKey(sessionProjectRoot)
    ? selection.session : null;
  const indexedSelection = savedSelection && sessionRows.find(row => row.localSessionId === savedSelection.localSessionId);
  const latestSelection = indexedSelection && (indexedSelection.source === "history" || indexedSelection.updatedAt >= savedSelection.updatedAt)
    ? indexedSelection : savedSelection;
  const selectedLocalSession = useSessionList && latestSelection && (allWorktrees
    || Boolean(indexedSelection) || (latestSelection.worktreePath && activeWorktreePath
      && worktreePathKey(latestSelection.worktreePath) === worktreePathKey(activeWorktreePath))) ? latestSelection : null;
  useLayoutEffect(() => { currentConversation.current = selectedLocalSession; }, [selectedLocalSession]);
  const localTask = activeRepoTasks.find(task => task.id === selectedLocalSession?.taskId);
  const recoveredTask = useQuery({
    queryKey: ["session-task", sessionProjectRoot, repoKey, selectedLocalSession?.localSessionId, selectedLocalSession?.taskId],
    queryFn: () => findSessionTask(sessionProjectRoot, repoKey, selectedLocalSession!.taskId!, selectedLocalSession!.localSessionId),
    enabled: Boolean(selectedLocalSession?.taskId && !localTask), retry: false, networkMode: "always",
  });
  const selectedTask = localTask ?? recoveredTask.data ?? null;
  useEffect(() => {
    if (!localTask && recoveredTask.data) selectTask(recoveredTask.data);
  }, [localTask, recoveredTask.data, selectTask]);
  const planRepoKey = selectedTask?.repoKey ?? repoKey;
  const localCodexTarget = codexTarget(selectedLocalSession);
  const nativeHistory = useConversationHistory(sessionProjectRoot, selectedLocalSession, useSessionList && visible && readerAvailable);
  const linkedHistory = useLinkedRunHistory(sessionProjectRoot, selectedLocalSession?.localSessionId);
  const historicalOnly = selectedLocalSession?.source === "history" || selectedLocalSession?.worktreeId === null;
  const readonlyConversation = selectedLocalSession && (!selection?.writable || historicalOnly || offlineMode || !remoteAiAllowed
    || selectedLocalSession.engine === "model_api" || !installedTools.includes(selectedLocalSession.engine));
  const localHistoryItems = useMemo(() => {
    const items = new Map<string, import("./native-codex-reader").CodexPreviewItem>();
    for (const page of [...(nativeHistory.data?.pages ?? [])].reverse()) {
      for (const turn of page.turns) {
        for (const item of turn.items) items.set(`${turn.id}/${item.id}`, item);
      }
    }
    return items;
  }, [nativeHistory.data]);
  const pendingWorktreeInspect = worktreeInspectRequest?.repoKey === repoKey ? worktreeInspectRequest : null;
  const worktreeItems = useMemo(() => managedWorktrees
    ?? buildManagedWorktreeItems(worktreeHygieneQuery.data?.entries ?? [], repoKey),
    [managedWorktrees, repoKey, worktreeHygieneQuery.data]);
  const agentWorktreeAlerts = useMemo(() => {
    const alerts = new Map<string, string[]>();
    for (const { entry, agents } of worktreeItems) {
      if (!entry.needsAttention) continue;
      for (const agent of agents) alerts.set(agent.id, [...(alerts.get(agent.id) ?? []), entry.name]);
    }
    return alerts;
  }, [worktreeItems]);
  const inspectNonce = pendingWorktreeInspect?.nonce;
  const [lastWorktreeInspectNonce, setLastWorktreeInspectNonce] = useState<number>();
  if (inspectNonce !== undefined && inspectNonce !== lastWorktreeInspectNonce) {
    setLastWorktreeInspectNonce(inspectNonce);
    setInspectorTab("context");
  }
  const activeCompareRunId = activeCompareRunEntry?.repoKey === repoKey ? activeCompareRunEntry.id : null;
  const setActiveCompareRunId = useCallback(
    (id: string | null) => {
      setActiveCompareRunEntry(id ? { repoKey, id } : null);
    },
    [repoKey],
  );
  const compareModalOpen = compareModalEntry?.repoKey === repoKey ? compareModalEntry.open : false;
  const setCompareModalOpen = useCallback(
    (open: boolean) => {
      setCompareModalEntry(open ? { repoKey, open: true } : null);
    },
    [repoKey],
  );
  const linkedComparisons = useQuery({
    queryKey: ["local-agent-sessions", sessionProjectRoot, "linked-comparisons", repoKey],
    queryFn: () => listLinkedCompareRuns(sessionProjectRoot, repoKey), enabled: useSessionList && visible,
    retry: false, networkMode: "always",
  });
  const repoCompareRuns = useMemo(() => {
    const current = compareRuns.filter(run => run.repoKey === repoKey);
    const ids = new Set(current.map(run => run.id));
    return [...current, ...(linkedComparisons.data ?? []).filter(run => !ids.has(run.id))];
  }, [compareRuns, linkedComparisons.data, repoKey]);
  const activeCompareRun = useMemo(
    () => repoCompareRuns.find((run) => run.id === activeCompareRunId) ?? null,
    [activeCompareRunId, repoCompareRuns],
  );
  const sourceCompareRuns = useQuery({
    queryKey: ["compare-original-runs", activeCompareRun?.repoKey, activeCompareRun?.id],
    queryFn: () => listAgentRuns(activeCompareRun!.repoKey),
    enabled: Boolean(activeCompareRun && activeCompareRun.repoKey !== repoKey), retry: false, networkMode: "always",
  });
  const activeCompareWorktreePaths = useMemo(
    () => (activeCompareRun ? activeCompareRun.candidates.map((c) => c.worktreePath) : []),
    [activeCompareRun],
  );
  const compareDiffsQuery = useQuery({
    queryKey: [
      "compare-worktrees-diff",
      activeWorktreePath,
      activeCompareRun?.id ?? null,
      activeCompareRun?.baseCommitSha ?? null,
      activeCompareWorktreePaths.join("|"),
    ],
    queryFn: () =>
      inspectCompareWorktreesDiff(
        activeWorktreePath ?? "",
        activeCompareRun?.baseCommitSha ?? "",
        activeCompareWorktreePaths,
      ),
    enabled: Boolean(
      activeWorktreePath
      && activeProject
      && activeProject.git !== "folder"
      && activeCompareRun
      && activeCompareWorktreePaths.length > 0,
    ),
    staleTime: 10_000,
    retry: false,
  });
  const compareDiffsByPath = useMemo(() => {
    const map: Record<string, CompareWorktreeDiffEntry> = {};
    for (const entry of compareDiffsQuery.data ?? []) {
      map[entry.worktreePath] = entry;
    }
    return map;
  }, [compareDiffsQuery.data]);
  const runWorktreeAction = async (path: string, action: () => Promise<string>) => {
    if (worktreeActionRef.current) return;
    worktreeActionRef.current = path;
    setWorktreeActionPath(path);
    try {
      showToast(await action(), "ok");
    } catch (err) {
      showToast(parseAgentError(err).message, "error");
    } finally {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: managedWorktreeHygieneKey }),
        queryClient.invalidateQueries({ queryKey: managedWorktreeLinksKey }),
      ]);
      worktreeActionRef.current = null;
      setWorktreeActionPath(null);
    }
  };

  function handleCleanupManagedWorktree(path: string, force = false) {
    if (!activeWorktreePath || !activeProject) return;
    void runWorktreeAction(path, async () => {
      await cleanupManagedWorktree(activeWorktreePath, path, force);
      const cleanedPathKey = worktreePathKey(path);
      setSessionWorktreePathByKey((prev) => {
        const prefix = `${repoKey}:`;
        let changed = false;
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (k.startsWith(prefix) && worktreePathKey(v) === cleanedPathKey) {
            changed = true;
          } else {
            next[k] = v;
          }
        }
        return changed ? next : prev;
      });
      void queryClient.invalidateQueries({ queryKey: ["compare-worktrees-diff"] });
      void queryClient.invalidateQueries({ queryKey: codeReviewKeys.changes(activeProject.id) });
      await githubDeleteManagedWorktreeRecord(repoKey, path);
      const tasks = await listAgentTasks(repoKey);
      for (const task of tasks) {
        if (task.deviceWorktreePath && worktreePathKey(task.deviceWorktreePath) === worktreePathKey(path)) {
          await saveAgentTask({ ...task, deviceWorktreePath: null });
        }
      }
      return t("agentsWorkspace.worktreeHygieneCleaned");
    });
  }

  function handlePreserveManagedWorktree(path: string, head: string) {
    if (!activeWorktreePath) return;
    void runWorktreeAction(path, async () => {
      const branch = await preserveManagedWorktreeHead(activeWorktreePath, path, head);
      return t("agentsWorkspace.worktreeBranchSaved", { branch });
    });
  }

  const [pullingProjectId, setPullingProjectId] = useState<string | null>(null);
  const pullingBranch = pullingProjectId !== null && pullingProjectId === activeProject?.id;
  const activeProjectIdRef = useRef<string | null>(activeProject?.id ?? null);
  const agentsMountedRef = useRef(true);
  useEffect(() => {
    activeProjectIdRef.current = activeProject?.id ?? null;
  }, [activeProject?.id]);
  useEffect(() => {
    agentsMountedRef.current = true;
    return () => {
      agentsMountedRef.current = false;
    };
  }, []);
  const handlePullLatestBranch = useCallback(async () => {
    if (!activeProject || !codeReview?.gitPull || offlineMode || pullingProjectId) return;
    const targetProjectId = activeProject.id;
    const fallbackBranch = changesQuery.data?.git?.branch ?? "HEAD";
    setPullingProjectId(targetProjectId);
    try {
      const result = await codeReview.gitPull(targetProjectId, "ff_only");
      if (!agentsMountedRef.current) return;
      void queryClient.invalidateQueries({ queryKey: codeReviewKeys.changes(targetProjectId) });
      void queryClient.invalidateQueries({ queryKey: codeReviewKeys.files(targetProjectId) });
      void queryClient.invalidateQueries({ queryKey: codeReviewKeys.directories(targetProjectId) });
      void queryClient.invalidateQueries({ queryKey: codeReviewKeys.paths(targetProjectId) });
      void queryClient.invalidateQueries({ queryKey: managedWorktreeHygieneKey });
      if (activeProjectIdRef.current === targetProjectId) {
        await changesQuery.refetch();
        showToast(
          t("codeReview.gitSync.pulled", { branch: result.branch ?? fallbackBranch }),
          "ok",
        );
      }
    } catch (err) {
      if (!agentsMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      const raw = err instanceof Error ? err.message : String(err);
      const detail = raw.includes("::") ? raw.slice(raw.indexOf("::") + 2) : raw;
      showToast(detail || t("settings.operationFailed"), "error");
    } finally {
      if (agentsMountedRef.current) {
        setPullingProjectId((current) => (current === targetProjectId ? null : current));
      }
    }
  }, [activeProject, changesQuery, codeReview, offlineMode, pullingProjectId, queryClient, showToast, t]);

  const changedPaths = useMemo(
    () => (changesQuery.data?.files ?? []).map((f) => f.path),
    [changesQuery.data?.files],
  );
  const missionReader = missionReaderEntry?.repoKey === repoKey ? missionReaderEntry.target : null;
  const setMissionReader = useCallback(
    (target: MissionReaderTarget | null) => {
      setMissionReaderEntry(target ? { repoKey, target } : null);
    },
    [repoKey],
  );
  const projectName = savedProjects.find((project) => project.id === activeProject?.savedProjectId)?.name
    ?? changesQuery.data?.git?.worktrees?.find((worktree) => worktree.primary)?.name
    ?? activeProject?.name ?? t("agentsWorkspace.globalScope");
  const baseCommit = changesQuery.data?.git?.baseline ?? activeProject?.baseline ?? null;
  const targetCommit = changesQuery.data?.git?.head ?? activeProject?.baseline ?? null;

  useEffect(() => {
    let active = true;
    const loadDefaults = () => {
      void getAgentWorkspaceDefaults("global")
        .then((saved) => {
          if (active) setWorkspaceDefaultsRaw(saved);
        })
        .catch(() => {
          // Keep default workspace config on load error.
        })
        .finally(() => {
          if (active) setWorkspaceDefaultsLoaded(true);
        });
    };
    loadDefaults();
    window.addEventListener(AGENT_RECORDS_CHANGED_EVENT, loadDefaults);
    return () => {
      active = false;
      window.removeEventListener(AGENT_RECORDS_CHANGED_EVENT, loadDefaults);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const load = async () => {
      const seq = ++loadSeqRef.current;
      try {
        const [roleList, runList, compareList] = await Promise.all([
          listAgentRoles(repoKey),
          listAgentRuns(repoKey),
          listCompareRuns(repoKey),
        ]);
        if (!active || seq !== loadSeqRef.current) return;
        setSessions(roleList);
        setRuns((previous) => {
          const liveRuns = turnsStore.getState().byRequestId;
          const localRuns = new Map(previous.map((run) => [run.id, run]));
          const records = new Set(runList.map((run) => run.id));
          const pending = previous.filter((run) => run.repoKey === repoKey && !records.has(run.id)
            && Object.values(liveRuns).some((turn) => turn.runId === run.id));
          const history = runList.map((run) => {
            const local = localRuns.get(run.id);
            return run.status === "running" && local && local.status !== "running" ? local : run;
          });
          return [...history, ...pending];
        });
        setCompareRuns(compareList);
        if (compareList.length > 0) {
          setSessionWorktreePathByKey((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const run of compareList) {
              for (const cand of run.candidates) {
                const key = `${repoKey}:${cand.sessionId}`;
                if (!next[key] && cand.worktreePath) {
                  next[key] = cand.worktreePath;
                  changed = true;
                }
              }
            }
            return changed ? next : prev;
          });
        }
      } catch {
        // Keep existing in-memory sessions/runs if storage read fails.
      } finally {
        if (active && seq === loadSeqRef.current) {
          setLoadedRolesRepoKey(repoKey);
        }
      }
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
  }, [repoKey, turnsStore]);

  const repoKeyRef = useRef(repoKey);
  const bindProvider = useCallback(async (runId: string, providerSessionId: string) => {
    const binding = runBindings.current.get(runId);
    if (!binding) return;
    binding.input = { ...binding.input, providerSessionId, updatedAt: Date.now() };
    const saved = await saveLocalAgentSession(binding.root, binding.input);
    setSelection(prev => prev?.root === binding.root && prev.session.localSessionId === binding.input.localSessionId
      ? { ...prev, session: saved } : prev);
  }, []);
  const leadLabelRef = useRef("");

  useEffect(() => {
    repoKeyRef.current = repoKey;
  }, [repoKey]);

  // Subscribe to real-time NDJSON streaming events from Rust CLI driver (supports concurrent Lead + Specialist turns).
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenAgentCliTurnEvents((ev) => {
      if (disposed) return;
      turnsStore.getState().applyCliEvent(ev);
      if (ev.kind === "session" && ev.providerSessionId) {
        const sid = ev.providerSessionId;
        const current = turnsStore.getState().byRequestId[ev.requestId];
        if (!current) return;
        const toolKey = current.sessionToolKey;
        if (runBindings.current.has(current.runId)) {
          void bindProvider(current.runId, sid).catch(err => showToast(parseAgentError(err).message, "error"));
          return;
        }
        queueMicrotask(() => {
          if (disposed) return;
          setProviderSessionIdBySession((stored) => {
            if (stored[toolKey] === sid) return stored;
            const next = { ...stored, [toolKey]: sid };
            saveStoredProviderSessions(next);
            return next;
          });
        });
        return;
      }
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [bindProvider, showToast, turnsStore]);

  // Hydrate locally persisted SQLite orchestrator plans for the current repository on mount / repo switch.
  useEffect(() => {
    if (!planRepoKey || !isDesktopRecordStoreAvailable()) return;
    let disposed = false;
    const sinceRevision = orchestrationStore.getState().liveRevisionByRepo[planRepoKey] ?? 0;
    void listAgentOrchestratorPlans(planRepoKey)
      .then((plans) => {
        if (!disposed) {
          orchestrationStore.getState().hydrateRepoPlans(planRepoKey, plans, {
            authoritative: true,
            sinceRevision,
          });
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [orchestrationStore, planRepoKey]);

  // Subscribe to real-time Multi-Agent MCP Orchestrator events from Rust backend.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenAgentOrchestratorEvents((ev) => {
      if (disposed) return;
      orchestrationStore.getState().applyEvent(ev);
      if (
        ev.kind === "plan_updated"
        || ev.kind === "delegation_started"
        || ev.kind === "human_question"
      ) {
        setInspectorTab("mission");
      }

      if (
        ev.kind === "delegation_started"
        && ev.requestId
        && ev.targetRoleId
        && ev.targetTool
      ) {
        const reqId = ev.requestId;
        const roleId = ev.targetRoleId;
        const tool = ev.targetTool;
        const runId = generateAgentRecordId("run");
        const translate = tRef.current;
        const modeTag = ev.mode === "write"
          ? translate("agentsWorkspace.orchestrator.modeWrite")
          : ev.mode === "verify"
            ? translate("agentsWorkspace.orchestrator.modeVerify")
            : translate("agentsWorkspace.orchestrator.modeReadOnly");
        const leadName = leadLabelRef.current || translate("agentsWorkspace.leadAgent");
        const delegatedPrompt = `[${translate("agentsWorkspace.orchestrator.delegatedFrom", { lead: leadName })} · ${modeTag}] ${ev.title ?? ""}\n\n${ev.goal ?? ""}`.trim();
        const eventScopeKey = ev.worktreePath !== undefined
          ? `${ev.repoKey}:${ev.worktreePath}`
          : workspaceScopeKeyRef.current;
        const sessionToolKey = `${eventScopeKey}:${roleId}:${tool}`;
        let originatingLeadMeta: ActiveLeadRunMeta | null = null;
        for (const leadMeta of activeLeadRunsRef.current.values()) {
          if (leadMeta.repoKey !== ev.repoKey) continue;
          if (ev.leadSessionId && leadMeta.leadSessionId !== ev.leadSessionId) continue;
          if (ev.taskId && leadMeta.taskId !== ev.taskId) continue;
          if (ev.worktreePath !== undefined && leadMeta.worktreePath !== ev.worktreePath) continue;
          originatingLeadMeta = leadMeta;
        }
        const initialRun: GitHubLinkedAgentRunRecord = {
          id: runId,
          repoKey: ev.repoKey,
          taskId: ev.taskId ?? originatingLeadMeta?.taskId ?? null,
          taskRevision: originatingLeadMeta?.taskRevision ?? null,
          ...(originatingLeadMeta?.externalRef ? { externalRef: originatingLeadMeta.externalRef } : {}),
          roleId,
          roleLabel: ev.targetRoleLabel ?? roleId,
          mode: "native_agent",
          nativeTool: tool,
          isOverride: false,
          connectionId: null,
          connectionName: NATIVE_TOOL_LABELS[tool],
          provider: null,
          model: null,
          endpointHost: null,
          baseCommit: ev.headCommit ?? null,
          targetCommit: ev.headCommit ?? null,
          worktreePath: ev.worktreePath ?? originatingLeadMeta?.worktreePath ?? null,
          diffFingerprint: ev.beforeFingerprint ?? null,
          prompt: delegatedPrompt,
          contextSummary: [],
          responseText: null,
          status: "running",
          errorCode: null,
          errorMessage: null,
          startedAt: new Date().toISOString(),
          completedAt: null,
        };
        delegatedRunByRequestIdRef.current[reqId] = initialRun;
        if (originatingLeadMeta?.projectRoot && initialRun.worktreePath) {
          const input: LocalAgentSessionInput = { localSessionId: crypto.randomUUID(), engine: tool,
            source: "nodal", title: ev.title || initialRun.roleLabel, roleId, taskId: initialRun.taskId,
            cwd: initialRun.worktreePath, worktreePath: initialRun.worktreePath, repoKey: ev.repoKey, runId, updatedAt: Date.now() };
          runBindings.current.set(runId, { root: originatingLeadMeta.projectRoot, input });
        }
        liveTurnScopeByRequestIdRef.current[reqId] = eventScopeKey;
        turnsStore.getState().startTurn({
          requestId: reqId,
          runId,
          repoKey: ev.repoKey,
          workspaceScopeKey: eventScopeKey,
          sessionId: roleId,
          sessionToolKey,
          tool,
          prompt: delegatedPrompt,
          text: "",
          thinkingText: "",
          toolsUsed: [],
          startedAtMs: Date.now(),
        });
        void saveAgentRun(initialRun);
      } else if (ev.kind === "delegation_completed" && ev.requestId) {
        const reqId = ev.requestId;
        const existingRun = delegatedRunByRequestIdRef.current[reqId];
        const existingTurnScopeKey = liveTurnScopeByRequestIdRef.current[reqId];
        delete delegatedRunByRequestIdRef.current[reqId];
        delete liveTurnScopeByRequestIdRef.current[reqId];
        const finishedTurn = turnsStore.getState().finishTurn(reqId);
        const streamedText = finishedTurn?.text ?? "";
        const streamedThinking = (finishedTurn?.thinkingText ?? "").trim() || null;
        const streamedTools = finishedTurn?.toolsUsed ?? [];

        if (ev.providerSessionId && ev.targetRoleId && ev.targetTool && !(existingRun && runBindings.current.has(existingRun.id))) {
          const eventScopeKey = ev.worktreePath !== undefined
            ? `${ev.repoKey}:${ev.worktreePath}`
            : (existingTurnScopeKey ?? workspaceScopeKeyRef.current);
          const toolKey = `${eventScopeKey}:${ev.targetRoleId}:${ev.targetTool}`;
          const sid = ev.providerSessionId;
          setProviderSessionIdBySession((stored) => {
            if (stored[toolKey] === sid) return stored;
            const next = { ...stored, [toolKey]: sid };
            saveStoredProviderSessions(next);
            return next;
          });
        }

        if (existingRun) {
          const binding = runBindings.current.get(existingRun.id);
          if (binding) {
            const input = { ...binding.input, providerSessionId: ev.providerSessionId ?? binding.input.providerSessionId };
            void saveLocalAgentSession(binding.root, input)
              .then(() => Promise.all([
                queryClient.invalidateQueries({ queryKey: ["local-agent-sessions", binding.root] }),
                queryClient.invalidateQueries({ queryKey: ["local-agent-run-links", binding.root] }),
              ]))
              .catch(err => showToast(parseAgentError(err).message, "error"))
              .finally(() => runBindings.current.delete(existingRun.id));
          }
          const finalText = ev.artifact?.content || streamedText || null;
          const isFailed = ev.status === "failed" || Boolean(ev.contractViolation);
          const completedAt = new Date().toISOString();
          const durationMs = Math.max(0, Date.parse(completedAt) - Date.parse(existingRun.startedAt));
          void saveAgentRun({
            ...existingRun,
            status: isFailed ? "failed" : "completed",
            responseText: finalText,
            thinkingText: streamedThinking,
            toolsUsed: streamedTools.length > 0 ? streamedTools : undefined,
            durationMs: Number.isFinite(durationMs) ? durationMs : null,
            targetCommit: ev.headCommit ?? existingRun.targetCommit,
            changedFilesSummary: ev.dirtyFilesDelta ?? undefined,
            testEvidence: ev.artifact?.mode === "verify" ? {
              command: ev.artifact.title,
              passed: !isFailed && ev.artifact.specialistVerdict === "PASS",
              summary: ev.artifact.content,
            } : null,
            diffFingerprint: ev.afterFingerprint ?? existingRun.diffFingerprint ?? null,
            errorCode: ev.contractViolation ? "provider_error" : isFailed ? "provider_error" : null,
            errorMessage: ev.violationReason ?? null,
            completedAt,
          });
        }

        if (ev.targetRoleId && ev.targetRoleId !== selectedSessionIdRef.current) {
          setUnreadSessionIds((prev) => ({ ...prev, [ev.targetRoleId!]: true }));
        }
      }
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [orchestrationStore, queryClient, showToast, turnsStore]);

  const defaultNativeTool = useMemo<AgentNativeTool>(() => {
    const preferredOrder: AgentNativeTool[] = ["codex", "antigravity", "claude_code", "opencode"];
    for (const id of preferredOrder) {
      if (installedTools.includes(id)) {
        return id;
      }
    }
    return "codex";
  }, [installedTools]);

  const workspaceDefaults = useMemo(
    () => buildDefaultWorkspaceConfig(defaultNativeTool, workspaceDefaultsRaw),
    [defaultNativeTool, workspaceDefaultsRaw],
  );
  const allSessions = useMemo<AgentRoleRecord[]>(() => {
    const repoSessions = sessions.filter((session) => session.repoKey === repoKey);
    const savedLead = repoSessions.find((r) => r.id === LEAD_AGENT_ID || r.isLead);
    const lead: AgentRoleRecord = savedLead
      ? {
        ...savedLead,
        id: LEAD_AGENT_ID,
        roleKey: LEAD_AGENT_ID,
        isLead: true,
        mode: "native_agent",
        nativeTool: normalizeNativeTool(savedLead.nativeTool, defaultNativeTool),
      }
      : createLeadAgent(
        repoKey,
        getAvatarPortraitLabel(PRESET_AVATAR_IDENTITIES.lead.portraitId, t),
        t("agentsWorkspace.leadAgentMandate"),
        defaultNativeTool,
      );
    const extras = repoSessions
      .filter((r) => r.id !== LEAD_AGENT_ID && !r.isLead)
      .map((r) => ({
        ...r,
        nativeTool: normalizeNativeTool(r.nativeTool, defaultNativeTool),
      }));
    return [lead, ...extras];
  }, [defaultNativeTool, repoKey, sessions, t]);

  const effectiveSessions = useMemo(() => allSessions.filter((session) => {
    const runtime = resolveEffectiveAgentRuntime(session, workspaceDefaults, defaultNativeTool);
    return installedTools.includes(runtime.tool);
  }), [allSessions, defaultNativeTool, installedTools, workspaceDefaults]);

  const teamRoles = useMemo(() => {
    const candidates = new Set(repoCompareRuns.flatMap(run => run.candidates
      .filter(candidate => candidate.sessionId !== candidate.agentId).map(candidate => candidate.sessionId)));
    return allSessions.filter(role => role.isLead || (!role.externalRef && !candidates.has(role.id)));
  }, [allSessions, repoCompareRuns]);
  const availableTeam = useMemo(() => teamRoles.filter(role => effectiveSessions.includes(role)), [teamRoles, effectiveSessions]);
  const availableSpecialists = useMemo(
    () => availableTeam.filter((agent) => !agent.isLead && agent.id !== LEAD_AGENT_ID),
    [availableTeam],
  );
  const conversationOwner = selectedLocalSession ? allSessions.find(role => role.id === selectedLocalSession.roleId) : undefined;
  const canEditConversationRuntime = !selectedLocalSession || (conversationOwner &&
    resolveEffectiveAgentRuntime(conversationOwner, workspaceDefaults, defaultNativeTool).tool === selectedLocalSession.engine);
  const activeSession = useMemo<AgentRoleRecord>(
    () => {
      if (selectedLocalSession) {
        const role = conversationOwner;
        const tool = selectedLocalSession.engine === "model_api" ? defaultNativeTool : selectedLocalSession.engine;
        if (role) {
          const runtime = resolveEffectiveAgentRuntime(role, workspaceDefaults, defaultNativeTool);
          if (runtime.tool === tool) return role;
          // A historical chat stays with its original engine after the agent is reconfigured.
          return { ...role, nativeTool: tool, model: null, runtime: { cliSandbox: runtime.cliSandbox } };
        }
        return { id: selectedLocalSession.localSessionId, repoKey, roleKey: selectedLocalSession.localSessionId,
          label: selectedLocalSession.title, mode: "native_agent", nativeTool: tool, isLead: false,
          connectionId: null, model: null, updatedAt: new Date(selectedLocalSession.updatedAt).toISOString() };
      }
      const roster = useSessionList ? allSessions : effectiveSessions;
      return roster.find(s => s.id === selectedSessionId) ?? effectiveSessions[0] ?? allSessions[0];
    },
    [allSessions, conversationOwner, defaultNativeTool, effectiveSessions, repoKey, selectedLocalSession, selectedSessionId, useSessionList, workspaceDefaults],
  );
  const activeRuntime = useMemo(
    () => resolveEffectiveAgentRuntime(activeSession, workspaceDefaults, defaultNativeTool),
    [activeSession, defaultNativeTool, workspaceDefaults],
  );
  const hasActiveAgent = Boolean(selectedLocalSession) || installedTools.includes(activeRuntime.tool);
  const activeAvatar = useMemo(() => resolveAgentIdentity(activeSession), [activeSession]);
  const workspaceScopeKey = `${repoKey}:${activeWorktreePath ?? ""}`;
  const sessionScopeKey = (sessionId: string) => `${workspaceScopeKey}:${sessionId}`;
  const activeTool: AgentNativeTool = activeRuntime.tool;

  const loadModelCatalog = useCallback((tool: AgentNativeTool) => {
    if (fetchedModelToolsRef.current.has(tool)) return;
    fetchedModelToolsRef.current.add(tool);
    void listNativeAgentModels(tool, false)
      .then((catalog) => setModelCatalogs((prev) => (prev[tool] ? prev : { ...prev, [tool]: catalog })))
      .catch(() => { fetchedModelToolsRef.current.delete(tool); });
  }, []);

  useEffect(() => {
    if (capabilityPickerOpen) loadModelCatalog(activeTool);
  }, [activeTool, capabilityPickerOpen, loadModelCatalog]);

  const resolveSessionWorktreePath = useCallback(
    (session: AgentRoleRecord): string | null => {
      const bound = sessionWorktreePathByKey[`${repoKey}:${session.id}`];
      if (bound) return bound;
      if (session.externalRef) {
        const matchedTask = activeRepoTasks.find(
          (item) =>
            item.deviceWorktreePath
            && item.externalRef?.provider === "github"
            && item.externalRef.host.toLowerCase() === session.externalRef!.host.toLowerCase()
            && item.externalRef.owner.toLowerCase() === session.externalRef!.owner.toLowerCase()
            && item.externalRef.repo.toLowerCase() === session.externalRef!.repo.toLowerCase()
            && item.externalRef.kind === session.externalRef!.kind
            && item.externalRef.number === session.externalRef!.number,
        );
        if (matchedTask?.deviceWorktreePath) return matchedTask.deviceWorktreePath;
      }
      return activeWorktreePath ?? null;
    },
    [activeRepoTasks, activeWorktreePath, repoKey, sessionWorktreePathByKey],
  );
  const activeSessionWorktreePath = selectedLocalSession ? selectedLocalSession.cwd : resolveSessionWorktreePath(activeSession);
  const activeConversationId = selectedLocalSession?.localSessionId ?? activeSession.id;
  const activeSessionKey = selectedLocalSession ? `${repoKey}:session:${activeConversationId}` : sessionScopeKey(activeSession.id);
  const rawSessionGitHubTaskMeta = githubTaskMetaBySession[activeSessionKey] ?? null;
  const activeSessionGitHubTaskMeta = rawSessionGitHubTaskMeta?.repoKey === repoKey
    ? rawSessionGitHubTaskMeta
    : null;
  const activeDraft = draftBySession[activeSessionKey] ?? "";
  const switchViewMode = useCallback((nextMode: "chat" | "terminal") => {
    setCapabilityPickerOpen(false);
    setViewMode(nextMode);
  }, []);

  useEffect(() => {
    workspaceScopeKeyRef.current = workspaceScopeKey;
  }, [workspaceScopeKey]);

  const leadSession = effectiveSessions.find((session) => session.isLead);
  useEffect(() => {
    leadLabelRef.current = leadSession?.label ?? "";
  }, [leadSession?.label]);

  // Subscribe only to the primitive running signature (never re-renders root on streaming token deltas).
  const runningBySessionKey = useAgentTurns(turnsStore, selectRunningSignatureForRepo(repoKey));

  const liveTurnForSession = useCallback(
    (sessionId: string): LiveTurnStream | null => {
      void runningBySessionKey;
      return findLiveTurnInMap(turnsStore.getState().byRequestId, repoKey, sessionId);
    },
    [repoKey, runningBySessionKey, turnsStore],
  );

  const liveRoles = useMemo(() => {
    void runningBySessionKey;
    return new Set(Object.values(turnsStore.getState().byRequestId).filter(turn => turn.repoKey === repoKey).map(turn => turn.roleId ?? turn.sessionId));
  }, [repoKey, runningBySessionKey, turnsStore]);
  const activeSessionLiveTurn = liveTurnForSession(activeConversationId);
  const isLiveActiveSession = activeSessionLiveTurn !== null;
  const liveWorktreePath = useAgentTurns(turnsStore, (state) => {
    const scope = findLiveTurnInMap(state.byRequestId, repoKey, activeConversationId)?.workspaceScopeKey;
    return scope?.slice(repoKey.length + 1) || null;
  });

  const latestRunBySessionId = useMemo(() => latestRunsByRole(runs), [runs]);
  const compareResultsByRole = useMemo(() => sourceCompareRuns.data
    ? latestRunsByRole(sourceCompareRuns.data) : latestRunBySessionId, [latestRunBySessionId, sourceCompareRuns.data]);

  const mountedActiveTerminal = keptTerminals.find((entry) => entry.repoKey === repoKey
    && (selectedLocalSession ? entry.localSessionId === activeConversationId : entry.sessionId === activeSession.id && !entry.localSessionId));
  const displayedWorktreePath = selectedLocalSession?.worktreePath
    ?? (viewMode === "terminal" ? mountedActiveTerminal?.cwd : null)
    ?? liveWorktreePath
    ?? activeSessionWorktreePath;
  const sessionGitWorktree = displayedWorktreePath
    ? changesQuery.data?.git?.worktrees?.find((worktree) => worktreePathKey(worktree.path) === worktreePathKey(displayedWorktreePath))
    : null;
  const sessionWorktreeName = activeProject?.git !== "folder" && displayedWorktreePath
    ? sessionGitWorktree?.name ?? worktreePathKey(displayedWorktreePath).split("/").at(-1)
    : null;
  const sessionWorktreeHead = sessionGitWorktree?.head
    ?? (displayedWorktreePath === activeWorktreePath ? targetCommit : null);
  const terminalPreview = viewMode === "terminal" && (!mountedActiveTerminal || isLiveActiveSession);
  const showTranscript = viewMode === "chat" || terminalPreview;

  async function openInteractiveTerminal() {
    if (!terminal || !activeSessionWorktreePath || remoteAiBlocked || mountedActiveTerminal
      || findLiveTurnInMap(turnsStore.getState().byRequestId, repoKey, activeConversationId)
      || historicalOnly) return;
    if (selectedLocalSession?.taskId && (!selectedTask?.deviceWorktreePath ||
      worktreePathKey(selectedTask.deviceWorktreePath) !== worktreePathKey(selectedLocalSession.worktreePath ?? ""))) {
      showToast(t(selectedTask ? "taskEvidence.missingTree" : "taskEvidence.missingTask"), "error");
      return;
    }
    if (selectedLocalSession && (selectedLocalSession.providerSessionId || selectedLocalSession.taskId)) {
      const ticket = selectedLocalSession;
      try {
        await validateLocalSessionExecution(sessionProjectRoot, selectedLocalSession.localSessionId);
        if (localCodexTarget && selectedLocalSession.source === "codex") await validateCodexSessionExecution(sessionProjectRoot, localCodexTarget);
      }
      catch (err) { showToast(parseAgentError(err).message, "error"); return; }
      if (ticket.localSessionId !== currentConversation.current?.localSessionId) return;
    }

    const sessionKey = selectedLocalSession ? activeSessionKey : `${repoKey}:${activeSessionWorktreePath}:${activeSession.id}`;
    const sessionToolKey = `${sessionKey}:${activeTool}`;
    const readOnlyReview = selectedTask?.interactionMode === "review" || activeSessionGitHubTaskMeta?.interactionMode === "review"
      || (activeSessionGitHubTaskMeta?.interactionMode !== "develop" && activeSession.externalRef?.kind === "pr"
        && latestRunBySessionId.get(activeSession.id)?.cliSandbox === "plan_readonly");
    const entry: MountedTerminalEntry = {
      key: sessionToolKey,
      repoKey,
      sessionId: activeSession.id,
      sessionKey,
      sessionToolKey,
      tool: activeTool,
      runtime: readOnlyReview ? { ...activeRuntime, cliSandbox: "plan_readonly" } : activeRuntime,
      cwd: activeSessionWorktreePath,
      localSessionId: selectedLocalSession?.localSessionId,
      providerId: selectedLocalSession?.providerSessionId,
      nativeSession: selectedLocalSession && (selectedLocalSession.providerSessionId || selectedLocalSession.taskId) ? { projectPath: sessionProjectRoot, localSessionId: selectedLocalSession.localSessionId } : undefined,
    };
    setKeptTerminals((prev) => {
      if (prev.some((current) => current.repoKey === repoKey && current.sessionId === activeSession.id
        && current.localSessionId === entry.localSessionId)
        || prev.length >= MAX_KEPT_TERMINALS) return prev;
      return [...prev, entry];
    });
  }

  async function stopLiveTurn(requestId: string) {
    try {
      const accepted = await cancelAgentCliTurn(requestId);
      if (!accepted && turnsStore.getState().byRequestId[requestId]) {
        showToast(t("agentsWorkspace.progress.stopNotAccepted"), "error");
      }
    } catch (error) {
      showToast(parseAgentError(error).message, "error");
    }
  }

  const filteredSessions = useMemo(() => {
    const q = rosterQuery.trim().toLowerCase();
    const roster = useSessionList ? allSessions : effectiveSessions;
    if (!q) return roster;
    return roster.filter((session) => {
      const { tool, model } = resolveEffectiveAgentRuntime(session, workspaceDefaults, defaultNativeTool);
      const sessionLive = liveTurnForSession(session.id);
      const liveToolName = sessionLive
        ? sessionLive.toolsUsed[sessionLive.toolsUsed.length - 1] ?? null
        : null;
      const preview = deriveAgentRosterPreview({
        role: session,
        latestRun: latestRunBySessionId.get(session.id),
        liveText: sessionLive ? sessionLive.text : null,
        liveToolName,
        isLiveRunning: sessionLive !== null,
        labels: {
          runningTool: (toolName) => t("agentsWorkspace.rosterRunningTool", { tool: toolName }),
          runningGeneric: t("agentsWorkspace.rosterRunning"),
          failedFallback: t("agentsWorkspace.rosterFailed"),
          cancelledFallback: t("agentsWorkspace.rosterCancelled"),
          emptyFallback: t("agentsWorkspace.rosterEmptySnippet"),
        },
      });
      return session.label.toLowerCase().includes(q)
        || Boolean(formatModelDisplayName(modelCatalogs, tool, model)?.toLowerCase().includes(q))
        || (session.mandate ?? "").toLowerCase().includes(q)
        || NATIVE_TOOL_LABELS[tool].toLowerCase().includes(q)
        || NATIVE_TOOL_SHORT_LABELS[tool].toLowerCase().includes(q)
        || preview.toLowerCase().includes(q);
    });
  }, [allSessions, defaultNativeTool, effectiveSessions, latestRunBySessionId, liveTurnForSession, modelCatalogs, rosterQuery, t, useSessionList, workspaceDefaults]);

  const sessionRuns = useMemo(() => {
    const matching = selectedLocalSession ? runs.filter(run => conversations.links.data?.[run.id] === selectedLocalSession.localSessionId)
      : runs.filter(r => r.roleId === activeSession.id && (!useSessionList || legacyEngines.data?.includes(activeTool)
        || Boolean(r.worktreePath === activeSessionWorktreePath && !conversations.links.data?.[r.id])));
    const byId = new Map((linkedHistory.data?.pages.flat() ?? []).map(run => [run.id, run]));
    for (const run of matching) byId.set(run.id, run);
    return [...byId.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }, [activeSession.id, activeSessionWorktreePath, activeTool, conversations.links.data, legacyEngines.data, linkedHistory.data, runs, selectedLocalSession, useSessionList]);

  // Snap chat canvas to the latest bottom message when entering/returning to Chat, switching sessions, or loading runs.
  useLayoutEffect(() => {
    if (!visible || !showTranscript) return;
    const snapToBottom = () => {
      const container = chatStreamRef.current;
      if (!container) return;
      container.scrollTop = container.scrollHeight;
    };
    snapToBottom();
    const raf = window.requestAnimationFrame(snapToBottom);
    return () => window.cancelAnimationFrame(raf);
  }, [activeSessionKey, sessionRuns.length, showTranscript, viewMode, visible]);

  const logicalDbName = useMemo(
    () => (snapshot ? sanitizeLogicalDatabaseName(snapshot.database.name, snapshot.database.databaseType) : null),
    [snapshot],
  );

  const allTables = useMemo(() => listSnapshotTables(snapshot), [snapshot]);
  const knownTables = useMemo<AgentTableRef[]>(
    () => allTables.map((tbl) => ({ schema: tbl.key.schema, name: tbl.key.name })),
    [allTables],
  );
  const filteredTables = useMemo(() => {
    const q = tableFilter.trim().toLowerCase();
    if (!q) return allTables.slice(0, 30);
    return allTables
      .filter((tbl) => formatTableId(tbl.key.schema, tbl.key.name).toLowerCase().includes(q))
      .slice(0, 40);
  }, [allTables, tableFilter]);

  const sessionArtifacts = useMemo(() => {
    const texts: string[] = [];
    for (const run of sessionRuns) {
      if (run.responseText) texts.push(run.responseText);
    }
    if (isLiveActiveSession && activeSessionLiveTurn?.text) {
      texts.push(activeSessionLiveTurn.text);
    }
    return extractSessionArtifacts(texts, knownTables);
  }, [activeSessionLiveTurn, isLiveActiveSession, knownTables, sessionRuns]);

  const repoOrchestration = useRepoOrchestrationState(orchestrationStore, planRepoKey);
  const missionTaskId = selectedLocalSession?.taskId;
  const activePlan = missionTaskId
    ? Object.values(repoOrchestration.plansById).filter((plan) => plan.taskId === missionTaskId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? null
    : repoOrchestration.activePlanId ? repoOrchestration.plansById[repoOrchestration.activePlanId] ?? null : null;
  const missionDelegations = missionTaskId
    ? repoOrchestration.delegations.filter((entry) => entry.planId === activePlan?.id || entry.taskId === missionTaskId)
    : repoOrchestration.delegations;
  const pendingPlanApproval = useMemo(
    () => repoOrchestration.decisions.find(
      (d) => d.kind === "plan_approval" && !d.resolved && d.planId === activePlan?.id,
    ) ?? null,
    [activePlan?.id, repoOrchestration.decisions],
  );
  const humanQuestions = useMemo(
    () => repoOrchestration.decisions.filter((d) => d.kind === "human_question" && !d.resolved
      && (!missionTaskId || d.taskId === missionTaskId || (Boolean(d.planId) && d.planId === activePlan?.id))),
    [activePlan?.id, missionTaskId, repoOrchestration.decisions],
  );
  const activeVerdict = activePlan ? repoOrchestration.verdictsByPlanId[activePlan.id] ?? null : null;

  const isLeadActiveSession = Boolean(activeSession.isLead || activeSession.id === LEAD_AGENT_ID);
  const activeMention = useMemo(
    () => (isLeadActiveSession && orchestratorMode !== "direct"
      ? extractActiveMentionQuery(activeDraft)
      : null),
    [activeDraft, isLeadActiveSession, orchestratorMode],
  );
  const mentionCandidates = useMemo(() => {
    if (!activeMention) return [];
    const q = activeMention.query.trim().toLowerCase();
    return availableSpecialists
      .filter((s) => !q || s.label.toLowerCase().includes(q) || (s.presetKey ?? "").toLowerCase().includes(q))
      .slice(0, 6);
  }, [activeMention, availableSpecialists]);

  const handleInsertMention = useCallback((role: AgentRoleRecord) => {
    if (!activeMention) return;
    const prefix = activeDraft.slice(0, activeMention.startIndex);
    const nextText = `${prefix}@${role.label} `;
    setDraftBySession((prev) => ({ ...prev, [activeSessionKey]: nextText }));
    composerRef.current?.focus();
  }, [activeDraft, activeMention, activeSessionKey]);

  const handleOrchestratorDecision = useCallback(async (decisionId: string, approved: boolean, answer?: string) => {
    const ok = await respondAgentOrchestratorDecision({
      decisionId,
      approved,
      answer: answer ?? null,
    });
    if (!ok) {
      orchestrationStore.getState().setRepoState(repoKey, (current) => {
        const expiredDecision = current.decisions.find((d) => d.decisionId === decisionId);
        const nextDecisions = current.decisions.map((d) => (
          d.decisionId === decisionId
            ? { ...d, resolved: true, approved: false, answer: d.answer ?? null }
            : d
        ));
        const nextPlansById = { ...current.plansById };
        if (expiredDecision?.planId) {
          const affected = nextPlansById[expiredDecision.planId];
          if (affected && affected.status === "awaiting_approval") {
            nextPlansById[expiredDecision.planId] = {
              ...affected,
              status: "interrupted",
            };
          }
        }
        return {
          ...current,
          plansById: nextPlansById,
          decisions: nextDecisions,
        };
      });
      showToast(t("agentsWorkspace.orchestrator.decisionExpired"), "error");
    }
  }, [orchestrationStore, repoKey, showToast, t]);

  const remoteAiBlocked = offlineMode || !remoteAiAllowed;
  const terminalStatusHint = isLiveActiveSession
    ? pendingPlanApproval || humanQuestions.length > 0
      ? t("agentsWorkspace.progress.terminalDecision")
      : t("agentsWorkspace.progress.terminalObserving", { tool: NATIVE_TOOL_LABELS[activeTool] })
    : remoteAiBlocked ? (offlineMode ? t("settings.modelConnections.offlineWarning") : t("agentsWorkspace.remoteAiBlockedPolicy"))
    : !terminal ? t("agentsWorkspace.terminalUnavailableHint")
    : keptTerminals.length >= MAX_KEPT_TERMINALS ? t("agentsWorkspace.progress.terminalLimit")
    : t("agentsWorkspace.progress.terminalReady", { tool: NATIVE_TOOL_LABELS[activeTool] });
  const dbContextAllowed = !remoteAiBlocked && databaseRemoteAiAllowed;
  const dbMcpAllowed = !remoteAiBlocked && (databaseProjectRemoteAiAllowed ?? databaseRemoteAiAllowed);
  const remoteAiBlockMessage = remoteAiBlocked
    ? (offlineMode
      ? t("settings.modelConnections.offlineWarning")
      : t("agentsWorkspace.remoteAiBlockedPolicy"))
    : "";
  const dbContextBlockedReason = remoteAiBlocked
    ? remoteAiBlockMessage
    : (!databaseRemoteAiAllowed ? t("agentsWorkspace.dbContextRemoteAiBlocked") : null);

  const localAdaptationEnabled = useContext(LocalAdaptationEnabled);
  const localContextEnabled = Boolean(localAdaptationEnabled && isLatestSnapshot && !historyPreview);
  const localContext = useLocalContextSummary(snapshot, localContextEnabled);

  const compiledDbContext = useMemo(() => {
    const resolved = dbContextAllowed || (allowDynamicDbTools && dbMcpAllowed)
      ? compileAgentDatabaseContext({
        snapshot,
        semantics,
        ontologyDefinitions,
        selection: dbSelection,
        localContext,
      })
      : undefined;
    if (dbContextAllowed && resolved) return resolved;
    return {
        markdown: "",
        summary: [],
        charCount: 0,
        truncated: false,
        selectedTableCount: 0,
        resolvedTableKeys: resolved?.resolvedTableKeys ?? [],
        localTableCount: 0,
        localJoinCount: 0,
        attachmentDetail: "",
        logicalDatabaseName: logicalDbName,
    };
  }, [allowDynamicDbTools, dbContextAllowed, dbMcpAllowed, dbSelection, localContext, logicalDbName, ontologyDefinitions, semantics, snapshot]);

  const handleCopy = useCallback((text: string, notice?: string) => {
    void navigator.clipboard?.writeText(text).catch(() => undefined);
    showToast(notice ?? t("codeReview.copied"), "ok");
  }, [showToast, t]);

  const waitingForProjectScope = Boolean(
    (codeReview && (currentProjectQuery.isPending || waitingForWorktree))
      || !nativeToolsLoaded
      || !workspaceDefaultsLoaded
      || loadedRolesRepoKey !== repoKey,
  );
  const selectConversation = useCallback((session: LocalAgentSession, writable = session.source === "nodal") => {
    if (session.taskId) setActiveTaskId(session.taskId);
    setSelection({ root: sessionProjectRoot, session, writable });
    setSelectedSessionId(session.roleId ?? session.localSessionId);
    setEditingRole(null);
    setCapabilityPickerOpen(false);
    setActiveCompareRunId(null);
    setViewMode("chat");
    if (!session.worktreePath || !activeWorktreePath || worktreePathKey(session.worktreePath) !== worktreePathKey(activeWorktreePath)) setAllWorktrees(true);
  }, [setActiveTaskId, activeWorktreePath, sessionProjectRoot, setActiveCompareRunId]);

  const executeStreamingTurnRef = useRef<
    ((params: {
      session: AgentRoleRecord;
      userMessage: string;
      conversation?: LocalAgentSession | null;
      taskMeta?: SessionGitHubTaskMeta;
      worktreePathOverride?: string | null;
      forceReadOnlySandbox?: boolean;
      orchestratorModeOverride?: OrchestratorMode;
      compareBaseCommit?: string;
      compareRunId?: string;
    }) => Promise<void>) | null
  >(null);

  useEffect(() => {
    if (!promptRequest || consumedPromptIdRef.current === promptRequest.id || waitingForProjectScope) {
      return;
    }
    consumedPromptIdRef.current = promptRequest.id;
    if (installedTools.length === 0) {
      onConsumePromptRequest?.(promptRequest.id);
      return;
    }
    const {
      id,
      source,
      prompt,
      mountTableIds,
      notice,
      taskId,
      taskRevision,
      interactionMode,
      externalRef,
      sessionLabel,
      worktreePath,
      sourceCwd,
      deliveryMode,
      attachments: incomingAttachments,
      autoStart,
    } = promptRequest;
    const targetRepoKey = repoKey;
    const targetSourceId = snapshotSourceId;
    const matchedCwdWorktree = (() => {
      if (worktreePath) return worktreePath;
      if (!sourceCwd) return null;
      const normCwd = worktreePathKey(sourceCwd);
      const candidates = (changesQuery.data?.git?.worktrees ?? []).map((wt) => wt.path);
      let best: string | null = null;
      let bestLen = -1;
      for (const wt of candidates) {
        const normWt = worktreePathKey(wt);
        if (normWt && (normCwd === normWt || normCwd.startsWith(`${normWt}/`))) {
          if (normWt.length > bestLen) {
            best = wt;
            bestLen = normWt.length;
          }
        }
      }
      return best;
    })();
    const effectiveTargetWorktree = matchedCwdWorktree ?? activeWorktreePath ?? null;
    const resolvedExternalRef = externalRef
      ?? (taskId
        ? (activeRepoTasks.find((item) => item.id === taskId)?.externalRef
          ?? (activeGitHubTask?.id === taskId ? activeGitHubTask.externalRef : null))
        : null)
      ?? null;

    void (async () => {
      let targetSession: AgentRoleRecord = activeSession;
      if (!resolvedExternalRef && matchedCwdWorktree) {
        const normTarget = worktreePathKey(matchedCwdWorktree);
        const boundSession = effectiveSessions.find((session) => {
          const boundPath = sessionWorktreePathByKey[`${targetRepoKey}:${session.id}`];
          return boundPath && worktreePathKey(boundPath) === normTarget;
        });
        if (boundSession) {
          targetSession = boundSession;
          setSelectedSessionId(boundSession.id);
          setSelection(null);
        }
      }
      if (source === "github-task" && resolvedExternalRef) {
        const dedicatedId = githubTaskSessionId(resolvedExternalRef);
        const existing = effectiveSessions.find((item) => item.id === dedicatedId);
        if (existing) {
          targetSession = existing;
        } else {
          const usedPortraitIds = effectiveSessions.map((item) => resolveAgentIdentity(item).portraitId);
          const identity = randomizeAgentIdentity(activeAvatar, usedPortraitIds, { rareHiddenChance: 0.12 });
          const fallbackLabel = `#${resolvedExternalRef.number}`;
          const compactLabel = (sessionLabel?.trim() || fallbackLabel).slice(0, 42);
          const isReview = interactionMode === "review";
          const created = createSpecialistAgent({
            id: dedicatedId,
            repoKey: targetRepoKey,
            label: compactLabel,
            mandate: isReview
              ? `Read-only PR audit for ${resolvedExternalRef.owner}/${resolvedExternalRef.repo}#${resolvedExternalRef.number}. Do not modify repository files.`
              : `Work on GitHub ${resolvedExternalRef.kind} ${resolvedExternalRef.owner}/${resolvedExternalRef.repo}#${resolvedExternalRef.number}.`,
            mode: "native_agent",
            nativeTool: defaultNativeTool,
            runtime: isReview ? { useWorkspaceDefault: true, cliSandbox: "plan_readonly" } : undefined,
            avatarId: identity.portraitId,
            presetKey: isReview ? "reviewer" : "developer",
            externalRef: resolvedExternalRef,
            createdBy: "user",
          });
          try {
            await saveAgentRole(created);
          } catch {
            // Keep in-memory dedicated session even if storage fails.
          }
          targetSession = created;
          setSessions((prev) => (prev.some((item) => item.id === created.id) ? prev : [...prev, created]));
        }
        setSelectedSessionId(targetSession.id);
        setSelection(null);
      }

      if (matchedCwdWorktree && deliveryMode !== "attach") {
        setSessionWorktreePathByKey((prev) => (
          prev[`${targetRepoKey}:${targetSession.id}`] === matchedCwdWorktree
            ? prev
            : { ...prev, [`${targetRepoKey}:${targetSession.id}`]: matchedCwdWorktree }
        ));
      }

      let existingTaskConversation: LocalAgentSession | null = null;
      if (useSessionList && taskId && effectiveTargetWorktree && source === "github-task") {
        try {
          existingTaskConversation = await findTaskLocalSession(sessionProjectRoot, taskId, targetSession.id, effectiveTargetWorktree);
          if (existingTaskConversation) selectConversation(existingTaskConversation, true);
        } catch (error) {
          showToast(parseAgentError(error).message, "error");
          onConsumePromptRequest?.(id);
          return;
        }
      }
      const targetSessionKey = existingTaskConversation ? `${targetRepoKey}:session:${existingTaskConversation.localSessionId}` : deliveryMode === "attach"
        ? `${targetRepoKey}:${sessionWorktreePathByKey[`${targetRepoKey}:${targetSession.id}`] ?? activeWorktreePath ?? ""}:${targetSession.id}`
        : `${targetRepoKey}:${effectiveTargetWorktree ?? ""}:${targetSession.id}`;
      const currentScopeSessionKey = `${targetRepoKey}:${activeWorktreePath ?? ""}:${targetSession.id}`;

      if (source === "github-task") {
        const nextMeta: SessionGitHubTaskMeta = {
          repoKey: targetRepoKey,
          taskId: taskId ?? null,
          taskRevision,
          interactionMode: interactionMode ?? "develop",
          ...(resolvedExternalRef ? { externalRef: resolvedExternalRef } : {}),
        };
        updateSessionGitHubTaskMeta(targetSessionKey, nextMeta);
        if (currentScopeSessionKey !== targetSessionKey) {
          updateSessionGitHubTaskMeta(currentScopeSessionKey, nextMeta);
        }
      } else {
        updateSessionGitHubTaskMeta(targetSessionKey, null);
      }

      switchViewMode("chat");
      if (dbContextAllowed && mountTableIds && mountTableIds.length > 0 && targetSourceId) {
        setInspectorTab("context");
        setDbSelectionBySource((prev) => {
          const current = prev[targetSourceId] ?? EMPTY_DB_CONTEXT_SELECTION;
          const merged = [...new Set([...current.selectedTableIds, ...mountTableIds])];
          return {
            ...prev,
            [targetSourceId]: {
              ...current,
              selectedTableIds: merged,
              includeVirtualRelationships: true,
            },
          };
        });
      }

      const canAutoStart = Boolean(
        source === "github-task"
          && autoStart
          && effectiveTargetWorktree
          && !remoteAiBlocked
          && executeStreamingTurnRef.current,
      );

      if (canAutoStart) {
        if (notice) {
          showToast(notice, "ok");
        }
        onConsumePromptRequest?.(id);
        void executeStreamingTurnRef.current?.({
          session: targetSession,
          userMessage: prompt,
          worktreePathOverride: effectiveTargetWorktree,
          conversation: existingTaskConversation,
          taskMeta: { repoKey: targetRepoKey, taskId: taskId ?? null, taskRevision, interactionMode: interactionMode ?? "develop", externalRef: resolvedExternalRef },
          forceReadOnlySandbox: interactionMode === "review",
        });
        return;
      }

      if (deliveryMode === "attach" && incomingAttachments && incomingAttachments.length > 0) {
        setAttachmentsBySession((prev) => {
          const mergeList = (existing: AgentDraftAttachment[] | undefined) => {
            const list = existing ? [...existing] : [];
            for (const item of incomingAttachments) {
              const idx = list.findIndex((entry) => entry.id === item.id);
              if (idx >= 0) list[idx] = item;
              else list.push(item);
            }
            return list.slice(-8);
          };
          return {
            ...prev,
            [targetSessionKey]: mergeList(prev[targetSessionKey]),
          };
        });
      } else {
        setDraftBySession((prev) => ({
          ...prev,
          [targetSessionKey]: prompt,
          ...(currentScopeSessionKey !== targetSessionKey ? { [currentScopeSessionKey]: prompt } : {}),
        }));
      }
      setComposerFocusTick((n) => n + 1);
      if (notice) {
        showToast(notice, "ok");
      }
      onConsumePromptRequest?.(id);
    })();
  }, [
    selectConversation, sessionProjectRoot, useSessionList,
    activeAvatar,
    activeGitHubTask,
    activeRepoTasks,
    activeSession,
    activeWorktreePath,
    changesQuery.data?.git?.worktrees,
    dbContextAllowed,
    defaultNativeTool,
    effectiveSessions,
    installedTools.length,
    onConsumePromptRequest,
    promptRequest,
    remoteAiBlocked,
    repoKey,
    sessionWorktreePathByKey,
    showToast,
    snapshotSourceId,
    switchViewMode,
    updateSessionGitHubTaskMeta,
    waitingForProjectScope,
  ]);

  const handleOpenFilePath = useCallback((target: { relativePath: string; line?: number; column?: number }) => {
    if (!codeNavigation) return;
    const { relativePath, line, column } = target;
    const absolute = relativePath.startsWith("/") || /^[a-z]:[\\/]/iu.test(relativePath);
    void codeNavigation
      .resolve({ path: relativePath, absolute, line, column }, activeSessionWorktreePath ?? undefined)
      .then((resolved) => {
        if (resolved) {
          codeNavigation.open(resolved);
        }
      });
  }, [activeSessionWorktreePath, codeNavigation]);

  const handleRunCommandInTerminal = useCallback((command: string) => {
    if (!onRunInTerminal) return;
    onRunInTerminal({ command, cwd: activeSessionWorktreePath ?? undefined });
  }, [activeSessionWorktreePath, onRunInTerminal]);

  const syncComposerHeight = useCallback(() => {
    const el = composerRef.current;
    if (!el) return;
    const minHeight = 36;
    const maxHeight = 220;
    el.style.height = "auto";
    const scrollHeight = el.scrollHeight;
    const nextHeight = Math.min(Math.max(scrollHeight, minHeight), maxHeight);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = scrollHeight > maxHeight ? "auto" : "hidden";
  }, []);

  useLayoutEffect(() => {
    if (viewMode !== "chat") return;
    syncComposerHeight();
  }, [activeDraft, activeSessionKey, syncComposerHeight, viewMode, visible]);

  useEffect(() => {
    const el = composerRef.current;
    if (!el || viewMode !== "chat" || typeof ResizeObserver === "undefined") return;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver((entries) => {
      const nextWidth = entries[0]?.contentRect.width ?? el.clientWidth;
      if (Math.abs(nextWidth - lastWidth) > 1) {
        lastWidth = nextWidth;
        syncComposerHeight();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncComposerHeight, viewMode, visible]);

  const library = codeReview?.projects;
  const finder = allowFinder ? codeReview?.finder : undefined;
  const finderReveal = allowFinderReveal ? codeReview?.finder : undefined;

  const openProjectsView = useCallback(() => {
    setSidebarTransition("to-projects");
    setSidebarView("projects");
    setSidebarOpen?.(true);
    cancelAnimationFrame(sidebarFocusFrameRef.current);
    sidebarFocusFrameRef.current = requestAnimationFrame(() => {
      const target = sidebarRef.current?.querySelector<HTMLElement>("[data-code-project-filter], .code-projects-panel button");
      target?.focus({ preventScroll: true });
    });
  }, [setSidebarOpen]);
  const closeProjectsView = useCallback(() => {
    setSidebarTransition("to-sessions");
    setSidebarView("sessions");
    setSidebarOpen?.(true);
    cancelAnimationFrame(sidebarFocusFrameRef.current);
    sidebarFocusFrameRef.current = requestAnimationFrame(() => {
      sidebarRef.current?.querySelector<HTMLButtonElement>("[data-code-project-switcher]")?.focus({ preventScroll: true });
    });
  }, [setSidebarOpen]);
  useEffect(() => () => cancelAnimationFrame(sidebarFocusFrameRef.current), []);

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
        if ((input.kind === "open" || input.kind === "add") && result) {
          if (sidebarView === "projects") {
            setSidebarTransition("to-sessions");
            setSidebarView("sessions");
            cancelAnimationFrame(sidebarFocusFrameRef.current);
            sidebarFocusFrameRef.current = requestAnimationFrame(() => {
              sidebarRef.current?.querySelector<HTMLButtonElement>("[data-code-project-switcher]")?.focus({ preventScroll: true });
            });
          }
        }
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

  async function handleChangeCapability(update: AgentCapabilityUpdate) {
    if (!canEditConversationRuntime || (selectedLocalSession && selectedLocalSession.engine !== update.nativeTool)) return;
    await saveAgentRole({
      ...activeSession,
      mode: "native_agent",
      nativeTool: update.nativeTool,
      model: update.model,
      runtime: update.runtime,
    });
  }

  async function handleRefreshModelCatalog(tool: AgentNativeTool) {
    setRefreshingModelTool(tool);
    try {
      const fresh = await listNativeAgentModels(tool, true);
      setModelCatalogs((prev) => ({ ...prev, [tool]: fresh }));
    } catch {
      // Keep existing catalog silently on transient CLI probe failure.
    } finally {
      setRefreshingModelTool((current) => (current === tool ? null : current));
    }
  }

  function handleSelectSession(sessionId: string) {
    setActiveCompareRunId(null);
    setCapabilityPickerOpen(false);
    setSelection(null);
    setEditingRole(null);
    setSelectedSessionId(sessionId);
    setUnreadSessionIds((prev) => {
      if (!prev[sessionId]) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
  }

  async function continueConversation() {
    if (!selectedLocalSession || remoteAiBlocked || historicalOnly) return;
    const ticket = selectedLocalSession;
    try {
      await validateLocalSessionExecution(sessionProjectRoot, selectedLocalSession.localSessionId);
      if (localCodexTarget && selectedLocalSession.source === "codex") await validateCodexSessionExecution(sessionProjectRoot, localCodexTarget);
      if (ticket.localSessionId === currentConversation.current?.localSessionId) {
        selectConversation(selectedLocalSession, true);
        setComposerFocusTick(tick => tick + 1);
      }
    } catch (error) { showToast(parseAgentError(error).message, "error"); }
  }

  async function createConversation(role: AgentRoleRecord, cwd: string, task?: AgentTaskRecord) {
    const engine = resolveEffectiveAgentRuntime(role, workspaceDefaults, defaultNativeTool).tool;
    if (legacyEngines.data?.includes(engine)) { handleSelectSession(role.id); return null; }
    const session = await saveLocalAgentSession(sessionProjectRoot, { source: "nodal", title: task?.title ?? t("agentsWorkspace.sessions.new"),
      engine, roleId: role.id, cwd, worktreePath: cwd, taskId: task?.id, updatedAt: Date.now() });
    selectConversation(session, true);
    void conversations.reloadLocal();
    return session;
  }

  async function workerProviderIds(taskId: string | null, path: string, scope: string) {
    const ids: Record<string, string> = {};
    if (!taskId) return ids;
    await Promise.all(availableSpecialists.map(async role => {
      const worker = await findTaskLocalSession(sessionProjectRoot, taskId, role.id, path);
      const tool = resolveEffectiveAgentRuntime(role, workspaceDefaults, defaultNativeTool).tool;
      if (worker?.engine === tool && worker.providerSessionId) {
        ids[`${scope}:${role.id}:${tool}`] = worker.providerSessionId;
      }
    }));
    return ids;
  }

  async function handleStartTaskConversation(task: AgentTaskRecord, leadRole: AgentRoleRecord) {
    if (!task.deviceWorktreePath || !useSessionList) return null;
    const existing = await findTaskLocalSession(sessionProjectRoot, task.id, leadRole.id, task.deviceWorktreePath);
    if (existing) { selectConversation(existing, true); return existing; }
    return createConversation(leadRole, task.deviceWorktreePath, task);
  }

  async function handleQuickCreateAgent(tool = defaultNativeTool) {
    if (!installedTools.includes(tool)) return;
    const usedPortraitIds = allSessions.map((session) => resolveAgentIdentity(session).portraitId);
    const identity = randomizeAgentIdentity(activeAvatar, usedPortraitIds, { rareHiddenChance: 0.18 });
    const created = createSpecialistAgent({
      repoKey,
      label: getAvatarPortraitLabel(identity.portraitId, t),
      mandate: "",
      mode: "native_agent",
      nativeTool: tool,
      avatarId: identity.portraitId,
      presetKey: "custom",
      createdBy: "user",
    });
    await saveAgentRole(created);
    setRosterRollTickById((prev) => ({ ...prev, [created.id]: (prev[created.id] ?? 0) + 1 }));
    handleSelectSession(created.id);
    switchViewMode("chat");
    setComposerFocusTick((tick) => tick + 1);
  }

  async function handleSwitchEmptySessionEngine(nextTool: AgentNativeTool) {
    if (sessionRuns.length > 0 || activeSessionLiveTurn || !installedTools.includes(nextTool)) return;
    const nextEffortStops = getEffortStopsForSelection(modelCatalogs, nextTool, null);
    const nextSupportsFast = supportsFastForSelection(modelCatalogs, nextTool, null);
    const clampedEffort = clampEffortForSelection(
      activeSession.runtime?.reasoningEffort ?? "default",
      nextEffortStops,
    );
    await saveAgentRole({
      ...activeSession,
      mode: "native_agent",
      nativeTool: nextTool,
      model: null,
      runtime: {
        ...(activeSession.runtime ?? {}),
        useWorkspaceDefault: false,
        model: null,
        reasoningEffort: clampedEffort,
        fastMode: nextSupportsFast ? Boolean(activeSession.runtime?.fastMode) : false,
      },
    });
  }

  async function handleApplyRolePreset(preset: AgentRolePreset) {
    await saveAgentRole({
      ...activeSession,
      label: t(preset.labelKey),
      mandate: t(preset.mandateKey),
      avatarId: preset.identity.portraitId,
      presetKey: preset.key,
    });
    setComposerFocusTick((tick) => tick + 1);
  }

  async function handleProfileSheetSave(update: AgentProfileUpdate) {
    if (!editingRole) return;
    await saveAgentRole({
      ...editingRole,
      label: update.label,
      mandate: update.mandate,
      mode: "native_agent",
      nativeTool: editingRole.nativeTool ?? update.nativeTool,
      avatarId: update.identity.portraitId,
      pinned: editingRole.isLead ? true : update.pinned,
    });
    setEditingRole(null);
  }

  async function handleCloseSession(sessionId: string) {
    if (sessionId === LEAD_AGENT_ID) return;
    const runningForClosed = liveTurnForSession(sessionId);
    if (runningForClosed && runningForClosed.repoKey === repoKey) {
      void cancelAgentCliTurn(runningForClosed.requestId);
    }
    const closedSessionKey = sessionScopeKey(sessionId);
    const closedScopePrefix = `${closedSessionKey}:`;
    updateSessionGitHubTaskMeta(closedSessionKey, null);
    setKeptTerminals((prev) => prev.filter((item) => !(item.repoKey === repoKey && item.sessionId === sessionId)));
    setProviderSessionIdBySession((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(closedScopePrefix)) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      if (!changed) return prev;
      saveStoredProviderSessions(next);
      return next;
    });
    await deleteAgentRole(repoKey, sessionId);
    if (editingRole?.id === sessionId) {
      setEditingRole(null);
    }
    if (selectedSessionId === sessionId) {
      handleSelectSession(LEAD_AGENT_ID);
    }
  }

  function openAgentPass(role: AgentRoleRecord) {
    setCapabilityPickerOpen(false);
    if (role.id !== activeSession.id) handleSelectSession(role.id);
    setEditingRole(role);
  }

  async function handleQuickRollAvatar(role: AgentRoleRecord) {
    const currentIdentity = resolveAgentIdentity(role);
    const usedIds = effectiveSessions
      .filter((item) => item.id !== role.id)
      .map((item) => resolveAgentIdentity(item).portraitId);
    const next = randomizeAgentIdentity(currentIdentity, usedIds, { rareHiddenChance: 0.25 });
    const updated: AgentRoleRecord = {
      ...role,
      avatarId: next.portraitId,
      ...(isDefaultOrPortraitAgentLabel(role.label)
        ? { label: getAvatarPortraitLabel(next.portraitId, t) }
        : {}),
    };
    await saveAgentRole(updated);
    setRosterRollTickById((prev) => ({ ...prev, [role.id]: (prev[role.id] ?? 0) + 1 }));
    setEditingRole((current) => (current?.id === role.id ? updated : current));
  }

  function buildRosterMenuActions(role: AgentRoleRecord): SchemaObjectMenuAction[] {
    const isLead = role.id === LEAD_AGENT_ID || role.isLead === true;
    const actions: SchemaObjectMenuAction[] = [
      {
        label: t("agentsWorkspace.rosterViewPass"),
        leading: <ActionIcon name="badge" />,
        run: () => openAgentPass(role),
      },
      {
        label: t("agentsWorkspace.rosterRollAvatar"),
        leading: <ActionIcon name="refresh" />,
        run: () => {
          void handleQuickRollAvatar(role);
        },
      },
    ];
    if (!isLead) {
      actions.push({
        label: role.pinned ? t("agentsWorkspace.rosterUnpinAgent") : t("agentsWorkspace.rosterPinAgent"),
        leading: <ActionIcon name="pin" />,
        run: () => {
          void saveAgentRole({ ...role, pinned: !role.pinned });
        },
      });
      actions.push({
        label: t("agentsWorkspace.removeAgent"),
        leading: <ActionIcon name="trash" />,
        danger: true,
        separatorBefore: true,
        run: () => {
          void handleCloseSession(role.id);
        },
      });
    }
    return actions;
  }

  async function executeStreamingTurn(params: {
    session: AgentRoleRecord;
    conversation?: LocalAgentSession | null;
    taskMeta?: SessionGitHubTaskMeta;
    userMessage: string;
    worktreePathOverride?: string | null;
    forceReadOnlySandbox?: boolean;
    orchestratorModeOverride?: OrchestratorMode;
    consumeComposerDraft?: boolean;
    reviewHandoff?: boolean;
    boundTask?: AgentTaskRecord;
    compareBaseCommit?: string;
    compareRunId?: string;
  }) {
    const turnRuntime = resolveEffectiveAgentRuntime(params.session, workspaceDefaults, defaultNativeTool);
    if (!installedTools.includes(turnRuntime.tool)) return;
    const conversation = params.conversation !== undefined ? params.conversation
      : params.consumeComposerDraft ? selectedLocalSession : null;
    if (conversation?.source === "history" || (conversation && params.consumeComposerDraft && readonlyConversation)) return;
    const effectiveWorktreePath = conversation ? conversation.cwd : params.worktreePathOverride ?? resolveSessionWorktreePath(params.session);
    if (!effectiveWorktreePath) return;
    if (remoteAiBlocked) {
      showToast(remoteAiBlockMessage, "error");
      return;
    }
    const cleanPrompt = params.userMessage.trim();
    const useIndex = useSessionList && !legacyEngines.data?.includes(turnRuntime.tool);
    const liveId = conversation?.localSessionId ?? (useIndex ? crypto.randomUUID() : params.session.id);
    const newDraftKey = useIndex && !conversation && params.consumeComposerDraft ? sessionScopeKey(params.session.id) : null;
    if (newDraftKey && submittingDrafts.current.has(newDraftKey)) return;
    if (!cleanPrompt || liveTurnForSession(liveId)) return;
    if (keptTerminals.some((entry) => entry.repoKey === repoKey
      && (conversation ? entry.localSessionId === liveId : !entry.localSessionId && entry.sessionId === params.session.id))) {
      const scopedKey = `${repoKey}:${effectiveWorktreePath}:${params.session.id}`;
      const activeScopedKey = sessionScopeKey(params.session.id);
      setDraftBySession((prev) => ({
        ...prev,
        [scopedKey]: prev[scopedKey] || cleanPrompt,
        ...(activeScopedKey !== scopedKey ? { [activeScopedKey]: prev[activeScopedKey] || cleanPrompt } : {}),
      }));
      showToast(t("agentsWorkspace.progress.terminalOwns"), "error");
      return;
    }

    // Auto-title a brand-new unnamed agent from its first message (Apple Notes style)
    let activeRole = params.session;
    if (!useIndex && !params.compareBaseCommit && !activeRole.isLead && activeRole.label === t("agentsWorkspace.newAgentName")) {
      const autoTitle = extractRosterSnippet(cleanPrompt, 20);
      if (autoTitle) {
        activeRole = { ...activeRole, label: autoTitle };
        void saveAgentRole(activeRole);
      }
    }

    const requestId = generateAgentRecordId("cli");
    const runId = generateAgentRecordId("run");
    const startedAt = new Date().toISOString();
    const effectiveOrchestratorMode = params.orchestratorModeOverride ?? orchestratorMode;
    const isLeadOrchestrated = Boolean(activeRole.isLead || activeRole.id === LEAD_AGENT_ID)
      && effectiveOrchestratorMode !== "direct";
    const mentionedSpecialists = isLeadOrchestrated
      ? extractMentionedSpecialists(cleanPrompt, availableTeam)
      : [];
    const mentionHint = mentionedSpecialists.length > 0
      ? `\n\n[Explicit target specialist(s) requested via @mention: ${mentionedSpecialists.map((m) => `${m.label} (id=${m.id})`).join(", ")}. You MUST dispatch to them via nodal_step_dispatch.]`
      : "";
    const roleContext = (params.compareBaseCommit || (useIndex && !isLeadOrchestrated && (!conversation || conversation.roleId))) && activeRole.mandate?.trim()
      ? `Agent role: ${activeRole.mandate.trim()}

Task: `
      : "";
    const effectiveScopeKey = `${repoKey}:${effectiveWorktreePath}`;
    const scopedSessionKey = conversation ? `${repoKey}:session:${conversation.localSessionId}` : `${effectiveScopeKey}:${params.session.id}`;
    const activeScopedKey = conversation ? `${repoKey}:session:${conversation.localSessionId}` : sessionScopeKey(params.session.id);
    const submittedDraftKey = params.consumeComposerDraft ? activeScopedKey : scopedSessionKey;
    const submittedAttachments: AgentDraftAttachment[] = params.consumeComposerDraft && !params.compareBaseCommit
      ? (
        (attachmentsBySession[submittedDraftKey]?.length ?? 0) > 0
          ? attachmentsBySession[submittedDraftKey]
          : (attachmentsBySession[scopedSessionKey]?.length ?? 0) > 0
            ? attachmentsBySession[scopedSessionKey]
            : []
      )
      : [];
    const attachmentsSuffix = formatAttachmentsForPrompt(submittedAttachments);
    const rawTurnGitHubMeta = params.taskMeta ?? githubTaskMetaBySession[scopedSessionKey]
      ?? githubTaskMetaBySessionRef.current[scopedSessionKey]
      ?? githubTaskMetaBySession[sessionScopeKey(params.session.id)]
      ?? githubTaskMetaBySessionRef.current[sessionScopeKey(params.session.id)]
      ?? null;
    const turnGitHubMeta = rawTurnGitHubMeta?.repoKey === repoKey ? rawTurnGitHubMeta : null;
    const turnTaskId = conversation?.taskId ?? turnGitHubMeta?.taskId ?? null;
    let turnTask = turnTaskId
      ? [params.boundTask, selectedTask, ...activeRepoTasks].find(task => task?.id === turnTaskId)
      : null;
    // Model, terminal and Code may each be looking at a different checkout.
    const sameCheckout = Boolean(activeWorktreePath && worktreePathKey(activeWorktreePath) === worktreePathKey(effectiveWorktreePath));
    const effectiveTurnTool = turnRuntime.tool;
    const turnEffortStops = getEffortStopsForSelection(modelCatalogs, effectiveTurnTool, turnRuntime.model);
    const effectiveReasoningEffort = clampEffortForSelection(turnRuntime.reasoningEffort, turnEffortStops);
    const effectiveFastMode = supportsFastForSelection(modelCatalogs, effectiveTurnTool, turnRuntime.model) && turnRuntime.fastMode;
    const continuingReadOnlyReview = !turnGitHubMeta && activeRole.externalRef?.kind === "pr"
      && latestRunBySessionId.get(activeRole.id)?.cliSandbox === "plan_readonly";
    let effectiveCliSandbox = params.forceReadOnlySandbox || turnTask?.interactionMode === "review" || turnGitHubMeta?.interactionMode === "review" || continuingReadOnlyReview
      ? "plan_readonly"
      : turnRuntime.cliSandbox;
    const isLeadRole = Boolean(activeRole.isLead || activeRole.id === LEAD_AGENT_ID);
    const effectiveExternalRef = turnGitHubMeta?.externalRef ?? activeRole.externalRef ?? null;
    const initialRun: GitHubLinkedAgentRunRecord = {
      id: runId,
      repoKey,
      taskId: turnTaskId,
      taskRevision: turnTask?.revision ?? turnGitHubMeta?.taskRevision ?? null,
      ...(effectiveExternalRef ? { externalRef: effectiveExternalRef } : {}),
      roleId: conversation && !conversation.roleId ? "native-conversation" : activeRole.id,
      roleLabel: activeRole.label,
      mode: "native_agent",
      nativeTool: effectiveTurnTool,
      isOverride: false,
      connectionId: null,
      connectionName: NATIVE_TOOL_LABELS[effectiveTurnTool],
      provider: null,
      model: turnRuntime.model,
      reasoningEffort: effectiveReasoningEffort !== "default" ? effectiveReasoningEffort : null,
      fastMode: effectiveFastMode || undefined,
      cliSandbox: effectiveCliSandbox,
      endpointHost: null,
      baseCommit: params.compareBaseCommit ?? turnTask?.baseCommit ?? (sameCheckout ? baseCommit : null),
      targetCommit: sameCheckout ? targetCommit : null,
      worktreePath: conversation?.worktreePath ?? effectiveWorktreePath,
      attachedEvidenceSummaries: submittedAttachments.length > 0
        ? submittedAttachments.map((item) => ({ kind: item.kind, title: item.title }))
        : undefined,
      prompt: cleanPrompt,
      contextSummary: params.reviewHandoff ? [] : compiledDbContext.summary,
      responseText: null,
      status: "running",
      errorCode: null,
      errorMessage: null,
      startedAt,
      completedAt: null,
    };

    const sessionToolKey = `${conversation ? activeScopedKey : scopedSessionKey}:${effectiveTurnTool}`;
    if (newDraftKey) submittingDrafts.current.add(newDraftKey);
    const turnStartedAtMs = Date.now();
    if (isLeadRole) {
      activeLeadRunsRef.current.set(runId, {
        projectRoot: useIndex ? sessionProjectRoot : undefined,
        runId,
        repoKey,
        worktreePath: effectiveWorktreePath,
        leadSessionId: liveId,
        taskId: turnTaskId,
        taskRevision: turnTask?.revision ?? turnGitHubMeta?.taskRevision ?? null,
        externalRef: turnGitHubMeta?.externalRef ?? null,
      });
    }
    updateSessionGitHubTaskMeta(scopedSessionKey, null);
    if (activeScopedKey !== scopedSessionKey) {
      updateSessionGitHubTaskMeta(activeScopedKey, null);
    }
    setDraftBySession((prev) => ({ ...prev, [submittedDraftKey]: "", [scopedSessionKey]: "" }));
    if (submittedAttachments.length > 0) {
      const submittedIds = new Set(submittedAttachments.map((item) => item.id));
      setAttachmentsBySession((prev) => {
        const next: Record<string, AgentDraftAttachment[]> = { ...prev };
        for (const key of [submittedDraftKey, scopedSessionKey]) {
          const remaining = (prev[key] ?? []).filter((entry) => !submittedIds.has(entry.id));
          if (remaining.length > 0) next[key] = remaining;
          else delete next[key];
        }
        return next;
      });
    }
    setForwardedQuoteBySession((prev) => {
      if (!prev[scopedSessionKey] && !prev[submittedDraftKey]) return prev;
      const next = { ...prev };
      delete next[scopedSessionKey];
      delete next[submittedDraftKey];
      return next;
    });
    setQuotePreviewSessionKey((prev) => (prev === scopedSessionKey || prev === submittedDraftKey ? null : prev));
    turnsStore.getState().startTurn({
      requestId,
      runId,
      repoKey,
      workspaceScopeKey: effectiveScopeKey,
      sessionId: liveId, roleId: activeRole.id,
      sessionToolKey,
      tool: effectiveTurnTool,
      prompt: cleanPrompt,
      text: "",
      thinkingText: "",
      toolsUsed: [],
      startedAtMs: turnStartedAtMs,
    });
    setRuns((prev) => [...prev, initialRun]);
    let waitingForCliResult = false;
    async function persistResult(run: AgentRunRecord) {
      if (repoKeyRef.current === repoKey) {
        setRuns((prev) => [...prev.filter((entry) => entry.id !== run.id), run]);
      }
      try {
        await saveAgentRun(run);
      } catch (error) {
        if (parseAgentError(error).code !== "factory_reset") {
          showToast(t("agentsWorkspace.progress.saveFailed"), "error");
        }
      }
    }
    try {
      if (conversation?.taskId) {
        turnTask = await findSessionTask(sessionProjectRoot, turnTask?.repoKey ?? repoKey, conversation.taskId, conversation.localSessionId);
        if (!turnTask) throw new Error(t("taskEvidence.missingTask"));
      }
      if (turnTask) {
        initialRun.repoKey = turnTask.repoKey;
        initialRun.taskRevision = turnTask.revision ?? null;
        initialRun.baseCommit = turnTask.baseCommit ?? null;
        if (turnTask.interactionMode === "review") effectiveCliSandbox = initialRun.cliSandbox = "plan_readonly";
        const lead = activeLeadRunsRef.current.get(runId);
        if (lead) { lead.repoKey = turnTask.repoKey; lead.taskRevision = initialRun.taskRevision; }
      }
      const taskPath = turnTask?.deviceWorktreePath;
      if (turnTask && (!taskPath || (worktreePathKey(taskPath) !== worktreePathKey(effectiveWorktreePath)
        && worktreePathKey(taskPath) !== worktreePathKey(conversation?.worktreePath ?? "")))) {
        throw new Error(t("taskEvidence.missingTree"));
      }
      const treeBefore = turnTaskId ? await computeWorkspaceDiffFingerprint(taskPath ?? effectiveWorktreePath) : null;
      if (treeBefore?.fingerprint === "unavailable") throw new Error(t("taskEvidence.missingTree"));
      if (treeBefore) {
        initialRun.targetCommit = treeBefore.headCommit;
        initialRun.diffFingerprint = treeBefore.fingerprint;
        initialRun.isWorktreeSnapshot = treeBefore.dirtyFiles.length > 0;
      }
      if (useIndex) {
        const input: LocalAgentSessionInput = {
          localSessionId: liveId, engine: effectiveTurnTool, profile: conversation?.profile,
          providerSessionId: conversation?.providerSessionId, source: conversation?.source === "codex" ? "codex" : "nodal",
          title: conversation?.providerSessionId ? conversation.title : extractRosterSnippet(cleanPrompt, 80),
          cwd: effectiveWorktreePath, worktreePath: conversation?.worktreePath ?? effectiveWorktreePath,
          taskId: initialRun.taskId, roleId: conversation ? conversation.roleId : activeRole.id,
          compareRunId: conversation?.compareRunId ?? params.compareRunId ?? repoCompareRuns.find(run => run.candidates.some(c => c.sessionId === activeRole.id))?.id,
          repoKey: initialRun.repoKey, runId, updatedAt: turnStartedAtMs,
        };
        const saved = await saveLocalAgentSession(sessionProjectRoot, input);
        input.localSessionId = saved.localSessionId;
        runBindings.current.set(runId, { root: sessionProjectRoot, input });
        if (!conversation && params.consumeComposerDraft && repoKeyRef.current === repoKey) selectConversation(saved, true);
        await conversations.reloadLocal();
      }
      await saveAgentRun(initialRun);
      const contextPaths = treeBefore?.dirtyFiles ?? (sameCheckout ? changedPaths : []);
      const taskContext = turnTask ? taskGoalPrompt(turnTask) : "";
      const fullPrompt = params.reviewHandoff ? cleanPrompt : (taskContext && taskContext !== cleanPrompt ? taskContext + "\n\n" : "")
        + roleContext + cleanPrompt + mentionHint + attachmentsSuffix + buildContextPromptSuffix({
          changedPaths: contextPaths, includeChanged: includeChangedSummary,
          databaseContextMarkdown: compiledDbContext.markdown, databaseSourceLabel: compiledDbContext.logicalDatabaseName,
        });
      const orchestrationConfig = isLeadOrchestrated
        ? buildOrchestratorTurnConfig({
          repoKey: initialRun.repoKey,
          taskId: turnTaskId,
          leadSession: activeRole,
          leadConversationId: liveId,
          sessions: availableTeam,
          nativeTools,
          defaultNativeTool,
          workspaceDefaults,
          providerSessionIdBySession: useIndex ? await workerProviderIds(turnTaskId, effectiveWorktreePath, effectiveScopeKey) : providerSessionIdBySession,
          sessionScopeKey: (id) => `${effectiveScopeKey}:${id}`,
          orchestratorMode: effectiveOrchestratorMode,
          autonomyLevel,
          preferCrossEngineReview: true,
          contextFiles: includeChangedSummary ? contextPaths : [],
        })
        : null;

      const hasStaticDbContext = !params.reviewHandoff && Boolean(compiledDbContext.markdown.trim() && snapshot?.sourceId);
      const dynamicDbMcpEnabled = !params.reviewHandoff && Boolean(allowDynamicDbTools && dbMcpAllowed && snapshot?.sourceId);
      const attachedDatabaseSourceId = (hasStaticDbContext || dynamicDbMcpEnabled) && snapshot?.sourceId
        ? snapshot.sourceId
        : null;
      void queryClient.invalidateQueries({ queryKey: managedWorktreeHygieneKey });
      const canTrackWorktreeDiff = Boolean(
        effectiveCliSandbox !== "plan_readonly"
        && activeProject
        && codeReview
        && activeWorktreePath
        && worktreePathKey(activeWorktreePath) === worktreePathKey(effectiveWorktreePath),
      );
      const fingerprintChanges = (files: readonly { path: string; kind: string; additions?: number; deletions?: number }[]) =>
        files
          .map((file) => `${file.path}|${file.kind}|${file.additions ?? ""}|${file.deletions ?? ""}`)
          .sort()
          .join("\n");
      const preChanges = canTrackWorktreeDiff && activeProject && codeReview
        ? await codeReview.changes(activeProject.id).catch(() => null)
        : null;
      const preChangeFingerprint = preChanges ? fingerprintChanges(preChanges.files) : null;
      waitingForCliResult = true;
      const result = await runAgentCliTurn({
        localSessionId: useIndex ? liveId : undefined,
        requestId,
        tool: effectiveTurnTool,
        worktreePath: effectiveWorktreePath,
        prompt: fullPrompt,
        providerSessionId: useIndex ? conversation?.providerSessionId ?? null : providerSessionIdBySession[`${scopedSessionKey}:${effectiveTurnTool}`] ?? null,
        nativeSession: conversation && (conversation.providerSessionId || conversation.taskId) ? { projectPath: sessionProjectRoot, localSessionId: conversation.localSessionId } : undefined,
        model: turnRuntime.model,
        reasoningEffort: effectiveReasoningEffort !== "default" ? effectiveReasoningEffort : null,
        fastMode: effectiveFastMode,
        cliSandbox: effectiveCliSandbox,
        orchestration: orchestrationConfig,
        attachedDatabaseSourceId,
        hasStaticDbContext,
        allowDynamicDbTools: dynamicDbMcpEnabled,
        allowFullSchemaDbMcp: dynamicDbMcpEnabled && allowFullSchemaDbMcp,
        selectedDbTableKeys: compiledDbContext.resolvedTableKeys,
        enableBrowserMcp: enableBrowserMcp && !params.compareBaseCommit && !params.reviewHandoff,
        browserMcpMode,
        defaultPreviewUrl:
          filterPreviewPortsForWorktree(detectedPreviewPorts, effectiveWorktreePath).find(
            (item) => item.alive,
          )?.url ?? null,
        browserProfileMode: browserBridgeSettings?.profileMode ?? "ephemeral",
        browserRepoKey: repoKey || null,
        browserBinaryPath: browserBridgeSettings?.customBinaryPath?.trim() || null,
      });
      waitingForCliResult = false;
      if (result.providerSessionId && useIndex) {
        await bindProvider(runId, result.providerSessionId);
      } else if (result.providerSessionId) {
        setProviderSessionIdBySession((prev) => {
          const next = {
            ...prev,
            [sessionToolKey]: result.providerSessionId!,
          };
          saveStoredProviderSessions(next);
          return next;
        });
      }
      const liveSnapshotAtEnd = turnsStore.getState().byRequestId[requestId];
      const streamedThinking = (liveSnapshotAtEnd?.thinkingText ?? "").trim();
      const resultThinking = (result.thinkingText ?? "").trim();
      const capturedThinking = (resultThinking.length >= streamedThinking.length ? resultThinking : streamedThinking) || null;
      const streamedTools = liveSnapshotAtEnd?.toolsUsed ?? [];
      const resultTools = result.toolsUsed ?? [];
      const capturedTools = resultTools.length >= streamedTools.length ? resultTools : streamedTools;
      const durationMs = Math.max(0, Date.now() - turnStartedAtMs);
      if (result.exitCode !== null && result.exitCode !== 0) {
        const message = t("agentsWorkspace.cliExitError", { code: result.exitCode });
        await persistResult({
          ...initialRun,
          status: "failed",
          responseText: result.content || liveSnapshotAtEnd?.text || null,
          thinkingText: capturedThinking,
          toolsUsed: capturedTools.length > 0 ? capturedTools : undefined,
          durationMs,
          errorCode: "provider_error",
          errorMessage: message,
          completedAt: result.completedAt,
        });
        if (!params.compareBaseCommit) {
          setDraftBySession((prev) => ({
            ...prev,
            [scopedSessionKey]: prev[scopedSessionKey] || cleanPrompt,
            ...(activeScopedKey !== scopedSessionKey ? { [activeScopedKey]: prev[activeScopedKey] || cleanPrompt } : {}),
          }));
          if (submittedAttachments.length > 0) {
            setAttachmentsBySession((prev) => {
              const mergeBack = (existing: AgentDraftAttachment[] | undefined) => {
                const seen = new Set(submittedAttachments.map((item) => item.id));
                return [...submittedAttachments, ...(existing ?? []).filter((entry) => !seen.has(entry.id))].slice(0, 8);
              };
              return {
                ...prev,
                [submittedDraftKey]: mergeBack(prev[submittedDraftKey]),
              };
            });
          }
        }
        showToast(message, "error");
        return;
      }
      const treeAfter = turnTaskId ? await computeWorkspaceDiffFingerprint(taskPath ?? effectiveWorktreePath).catch(() => null) : null;
      const postChanges = canTrackWorktreeDiff && activeProject && codeReview
        ? await codeReview.changes(activeProject.id).catch(() => null)
        : null;
      const postChangeFingerprint = postChanges ? fingerprintChanges(postChanges.files) : null;
      const postChangedFiles = postChanges
        && postChanges.files.length > 0
        && (preChangeFingerprint === null || postChangeFingerprint !== preChangeFingerprint)
        ? postChanges.files.map((file) => file.path).slice(0, 60)
        : [];
      await persistResult({
        ...initialRun,
        status: "completed",
        responseText: result.content,
        thinkingText: capturedThinking,
        toolsUsed: capturedTools.length > 0 ? capturedTools : undefined,
        targetCommit: treeAfter ? treeAfter.headCommit : initialRun.targetCommit,
        diffFingerprint: turnTaskId ? treeAfter?.fingerprint ?? null : initialRun.diffFingerprint,
        changedFilesSummary: treeAfter ? treeAfter.dirtyFiles.slice(0, 60) : postChangedFiles.length > 0 ? postChangedFiles : undefined,
        durationMs,
        completedAt: result.completedAt,
      });
      if (!params.compareBaseCommit && (params.session.id !== selectedSessionIdRef.current || workspaceScopeKey !== workspaceScopeKeyRef.current)) {
        setUnreadSessionIds((prev) => ({ ...prev, [params.session.id]: true }));
      }
    } catch (error) {
      const parsed = parseAgentError(error);
      if (parsed.code === "factory_reset") {
        setRuns((prev) => prev.filter((entry) => entry.id !== initialRun.id));
        return;
      }
      const liveSnapshotOnErr = turnsStore.getState().byRequestId[requestId];
      const capturedThinking = (liveSnapshotOnErr?.thinkingText ?? "").trim() || null;
      const capturedTools = liveSnapshotOnErr?.toolsUsed ?? [];
      const durationMs = Math.max(0, Date.now() - turnStartedAtMs);
      const deliveryUnknown = waitingForCliResult && useIndex && /stream_failed|timeout|network|connection.*(lost|closed)|channel.*closed/i.test(String(error));
      if (deliveryUnknown && conversation?.engine === "codex" && readerAvailable) {
        await queryClient.invalidateQueries({ queryKey: sessionHistoryKey(conversation) });
      }
      const errorMessage = deliveryUnknown ? `${t("agentsWorkspace.sessions.uncertain")} ${parsed.message}`
        : /conversation is open in another app|thread (?:is )?(?:already open|locked)/i.test(parsed.message)
        ? t("agentsWorkspace.progress.sessionLocked")
        : parsed.message;
      await persistResult({
        ...initialRun,
        status: parsed.code === "cancelled" ? "cancelled" : "failed",
        responseText: liveSnapshotOnErr?.text || null,
        thinkingText: capturedThinking,
        toolsUsed: capturedTools.length > 0 ? capturedTools : undefined,
        durationMs,
        errorCode: parsed.code,
        errorMessage,
        completedAt: new Date().toISOString(),
      });
      // Compare prompts are already saved in the board.
      if (!params.compareBaseCommit) {
        if (submittedAttachments.length > 0) {
          setAttachmentsBySession((prev) => {
            const mergeBack = (existing: AgentDraftAttachment[] | undefined) => {
              const seen = new Set(submittedAttachments.map((item) => item.id));
              return [...submittedAttachments, ...(existing ?? []).filter((entry) => !seen.has(entry.id))].slice(0, 8);
            };
            return {
              ...prev,
              [submittedDraftKey]: mergeBack(prev[submittedDraftKey]),
            };
          });
        }
        setDraftBySession((prev) => ({
          ...prev,
          [scopedSessionKey]: prev[scopedSessionKey] || cleanPrompt,
          ...(activeScopedKey !== scopedSessionKey ? { [activeScopedKey]: prev[activeScopedKey] || cleanPrompt } : {}),
        }));
      }
      showToast(errorMessage, "error");
    } finally {
      activeLeadRunsRef.current.delete(runId);
      if (newDraftKey) submittingDrafts.current.delete(newDraftKey);
      turnsStore.getState().finishTurn(requestId);
      if (useSessionList) {
        void conversations.reloadLocal();
        void queryClient.invalidateQueries({ queryKey: sessionRunsKey(sessionProjectRoot, liveId) });
        if (conversation?.engine === "codex" && readerAvailable) {
          void queryClient.invalidateQueries({ queryKey: sessionHistoryKey(conversation) });
        }
        runBindings.current.delete(runId);
      }
      void queryClient.invalidateQueries({ queryKey: managedWorktreeHygieneKey });
      void queryClient.invalidateQueries({ queryKey: ["compare-worktrees-diff"] });
      window.clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = window.setTimeout(() => {
        if (selectedSessionIdRef.current === params.session.id && workspaceScopeKeyRef.current === workspaceScopeKey) {
          const target = streamEndRef.current;
          if (target && typeof target.scrollIntoView === "function") {
            target.scrollIntoView({ behavior: "smooth" });
          }
        }
      }, 60);
    }
  }

  useLayoutEffect(() => {
    executeStreamingTurnRef.current = executeStreamingTurn;
  });

  async function handleLaunchCompare(request: AgentCompareLaunchRequest): Promise<string | null> {
    if (launchingCompare) return null;
    if (!activeWorktreePath || !activeProject || activeProject.git === "folder") {
      return t("agentsWorkspace.selectProjectTitle");
    }
    if (remoteAiBlocked) return remoteAiBlockMessage;
    const selectedAgents = new Map(request.agents.map((agent) => [agent.id, agent.overrides]));
    const agents = availableSpecialists.filter((agent) => selectedAgents.has(agent.id));
    if (agents.length !== request.agents.length || agents.length < COMPARE_RUN_MIN_CANDIDATES
      || agents.length > COMPARE_RUN_MAX_CANDIDATES || !request.prompt.trim()) {
      return t("agentsWorkspace.compare.needAgents");
    }

    const executeCandidateTurn = executeStreamingTurnRef.current;
    if (!executeCandidateTurn) return t("agentsWorkspace.compare.launchUnavailable");
    setLaunchingCompare(true);
    let worktreePaths: string[] = [];
    try {
      const runId = createCompareRunId();
      const selections = agents.map((agent, index) => {
        const baseRuntime = resolveEffectiveAgentRuntime(agent, workspaceDefaults, defaultNativeTool);
        const override = selectedAgents.get(agent.id);
        const model = override?.model === undefined ? baseRuntime.model : override.model;
        const reasoningEffort = clampEffortForSelection(
          override?.reasoningEffort ?? baseRuntime.reasoningEffort,
          getEffortStopsForSelection(modelCatalogs, baseRuntime.tool, model),
        );
        const runtime = {
          ...baseRuntime,
          model,
          reasoningEffort,
          fastMode: override?.fastMode ?? baseRuntime.fastMode,
          cliSandbox: override?.cliSandbox ?? baseRuntime.cliSandbox,
        };
        return { agent, id: `candidate-${index + 1}`, runtime };
      });
      const created = await createCompareWorktrees({
        repoPath: activeWorktreePath,
        runSlug: buildCompareRunSlug(),
        baseRef: targetCommit ?? null,
        candidates: selections.map(({ agent, id, runtime }, index) => ({
          id,
          label: agent.label,
          branchSuffix: buildCompareBranchSuffix({ label: agent.label, tool: runtime.tool }, index),
        })),
      });
      worktreePaths = created.candidates.map((worktree) => worktree.path);
      const candidates = selections.map(({ agent, id, runtime }) => {
        const worktree = created.candidates.find((item) => item.id === id);
        if (!worktree) throw new Error(t("agentsWorkspace.compare.worktreeMissing", { agent: agent.label }));
        const sessionId = buildCompareCandidateSessionId(runId, id);
        const slot: CompareCandidateSlot = {
          id,
          agentId: agent.id,
          label: agent.label,
          tool: runtime.tool,
          model: runtime.model,
          reasoningEffort: runtime.reasoningEffort,
          sessionId,
          worktreePath: worktree.path,
          worktreeName: worktree.name,
          branch: worktree.branch,
          bootstrap: worktree.bootstrap ?? null,
        };
        // This identity scopes the turn and its history to the comparison.
        const session: AgentRoleRecord = {
          ...agent,
          id: sessionId,
          roleKey: sessionId,
          isLead: false,
          externalRef: null,
          nativeTool: runtime.tool,
          model: runtime.model,
          runtime: {
            useWorkspaceDefault: false,
            model: runtime.model,
            reasoningEffort: runtime.reasoningEffort,
            fastMode: runtime.fastMode,
            cliSandbox: runtime.cliSandbox,
          },
        };
        return { slot, session };
      });

      const now = new Date().toISOString();
      const compareRecord: CompareRunRecord = {
        id: runId,
        repoKey,
        prompt: request.prompt,
        baseCommitSha: created.baseCommitSha,
        baseBranch: created.baseBranch,
        candidates: candidates.map(({ slot }) => slot),
        selectedWinnerId: null,
        createdAt: now,
        updatedAt: now,
      };
      await saveCompareRun(compareRecord);
      worktreePaths = [];
      setCompareModalOpen(false);
      if (workspaceScopeKeyRef.current === workspaceScopeKey) {
        setCompareRuns((prev) => [compareRecord, ...prev.filter((item) => item.id !== runId)]);
        setActiveCompareRunId(runId);
        showToast(t("agentsWorkspace.compare.startedToast", { count: candidates.length }), "ok");
      }
      void worktreeHygieneQuery.refetch();

      for (const { slot, session } of candidates) {
        void executeCandidateTurn({
          session,
          userMessage: request.prompt,
          worktreePathOverride: slot.worktreePath,
          orchestratorModeOverride: "direct",
          compareBaseCommit: created.baseCommitSha,
          compareRunId: runId,
        });
      }
    } catch (err) {
      if (worktreePaths.length > 0) {
        // Brand-new unrecorded compare worktrees may contain untracked bootstrap copies;
        // force-clean them so rollback never leaks orphaned worktrees.
        await Promise.allSettled(worktreePaths.map((path) => cleanupManagedWorktree(activeWorktreePath, path, true)));
        void worktreeHygieneQuery.refetch();
      }
      return parseAgentError(err).message;
    } finally {
      setLaunchingCompare(false);
    }
    return null;
  }

  async function openCompareCandidate(candidate: CompareCandidateSlot) {
    if (!activeCompareRun || candidate.cleaned || compareDiffsByPath[candidate.worktreePath]?.exists === false) return;
    if (!useSessionList) {
      if (!candidate.agentId && effectiveSessions.some(role => role.id === candidate.sessionId)) {
        setSessionWorktreePathByKey(prev => ({ ...prev, [`${repoKey}:${candidate.sessionId}`]: candidate.worktreePath }));
        handleSelectSession(candidate.sessionId);
      }
      return;
    }
    try {
      const rows = await listCompareCandidateSessions(sessionProjectRoot, activeCompareRun.id, candidate.sessionId);
      const matches = rows.filter(row => row.engine === candidate.tool
        && worktreePathKey(row.worktreePath ?? "") === worktreePathKey(candidate.worktreePath));
      if (matches.length !== 1) throw new Error(t("taskEvidence.candidateUnavailable"));
      const session = matches[0];
      selectConversation(session, false);
    } catch (err) { showToast(parseAgentError(err).message, "error"); }
  }

  const handleReviewCompareCandidateInCode = useCallback(async (candidate: CompareCandidateSlot) => {
    if (!activeProject || !codeReview?.switchWorktree) {
      onOpenCodeMode?.();
      return;
    }
    try {
      await codeReview.switchWorktree(activeProject.id, candidate.worktreePath);
      await queryClient.invalidateQueries({ queryKey: codeReviewKeys.current });
      await queryClient.invalidateQueries({ queryKey: codeReviewKeys.changes(activeProject.id) });
      showToast(
        t("agentsWorkspace.compare.switchedToCodeToast", { label: candidate.label }),
        "ok",
      );
      onOpenCodeMode?.();
    } catch (err) {
      const parsed = parseAgentError(err);
      showToast(parsed.message, "error");
    }
  }, [activeProject, codeReview, onOpenCodeMode, queryClient, showToast, t]);

  const markCleaned = useCallback((candidate: CompareCandidateSlot): CompareCandidateSlot => {
    const diff = compareDiffsByPath[candidate.worktreePath];
    if (!diff?.exists || diff.error) return { ...candidate, cleaned: true };
    const { changedFiles, additions, deletions, headCommit, commitsAhead } = diff;
    return { ...candidate, cleaned: true, lastDiff: { changedFiles, additions, deletions, headCommit, commitsAhead } };
  }, [compareDiffsByPath]);

  const handleCleanCompareCandidate = useCallback(async (
    candidate: CompareCandidateSlot,
    force: boolean,
  ) => {
    if (!activeWorktreePath || !activeCompareRun) return;
    const targetRunId = activeCompareRun.id;
    const targetRepoKey = activeCompareRun.repoKey;
    const targetRepoPath = activeWorktreePath;
    const fallbackRun = activeCompareRun;
    try {
      await cleanupManagedWorktree(targetRepoPath, candidate.worktreePath, force);
      const latestRun = compareRunsRef.current.find((r) => r.id === targetRunId) ?? fallbackRun;
      const updated: CompareRunRecord = {
        ...latestRun,
        candidates: latestRun.candidates.map((c) =>
          c.id === candidate.id ? markCleaned(c) : c,
        ),
        updatedAt: new Date().toISOString(),
      };
      await saveCompareRun(updated);
      if (targetRepoKey !== repoKey) await linkedComparisons.refetch();
      if (repoKeyRef.current === targetRepoKey) {
        setCompareRuns((prev) =>
          prev.map((r) =>
            r.id === targetRunId
              ? {
                  ...r,
                  candidates: r.candidates.map((c) =>
                    c.id === candidate.id ? markCleaned(c) : c,
                  ),
                  updatedAt: updated.updatedAt,
                }
              : r,
          ),
        );
      }
      showToast(t("agentsWorkspace.worktreeHygieneCleaned"), "ok");
      void worktreeHygieneQuery.refetch();
      void compareDiffsQuery.refetch();
    } catch (err) {
      const parsed = parseAgentError(err);
      showToast(parsed.message, "error");
    }
  }, [activeCompareRun, activeWorktreePath, compareDiffsQuery, linkedComparisons, markCleaned, repoKey, showToast, t, worktreeHygieneQuery]);

  const handleKeepWinnerAndCleanOthers = useCallback(async (winner: CompareCandidateSlot) => {
    if (!activeWorktreePath || !activeCompareRun) return;
    const targetRunId = activeCompareRun.id;
    const targetRepoKey = activeCompareRun.repoKey;
    const targetRepoPath = activeWorktreePath;
    const fallbackRun = activeCompareRun;
    const others = activeCompareRun.candidates.filter(
      (c) => c.id !== winner.id && !c.cleaned,
    );
    let cleanedCount = 0;
    const cleanedIds = new Set<string>();
    for (const other of others) {
      try {
        await cleanupManagedWorktree(targetRepoPath, other.worktreePath, true);
        cleanedIds.add(other.id);
        cleanedCount += 1;
      } catch (err) {
        const parsed = parseAgentError(err);
        showToast(parsed.message, "error");
      }
    }
    const latestRun = compareRunsRef.current.find((r) => r.id === targetRunId) ?? fallbackRun;
    const updated: CompareRunRecord = {
      ...latestRun,
      selectedWinnerId: winner.id,
      candidates: latestRun.candidates.map((c) =>
        cleanedIds.has(c.id) ? markCleaned(c) : c,
      ),
      updatedAt: new Date().toISOString(),
    };
    try {
      await saveCompareRun(updated);
      if (targetRepoKey !== repoKey) await linkedComparisons.refetch();
      if (repoKeyRef.current === targetRepoKey) {
        setCompareRuns((prev) =>
          prev.map((r) =>
            r.id === targetRunId
              ? {
                  ...r,
                  selectedWinnerId: winner.id,
                  candidates: r.candidates.map((c) =>
                    cleanedIds.has(c.id) ? markCleaned(c) : c,
                  ),
                  updatedAt: updated.updatedAt,
                }
              : r,
          ),
        );
      }
    } catch (err) {
      const parsed = parseAgentError(err);
      showToast(parsed.message, "error");
      return;
    }
    if (cleanedCount > 0) {
      showToast(
        t("agentsWorkspace.compare.cleanedOthersToast", {
          label: winner.label,
          count: cleanedCount,
        }),
        "ok",
      );
    }
    void worktreeHygieneQuery.refetch();
    void compareDiffsQuery.refetch();
  }, [activeCompareRun, activeWorktreePath, compareDiffsQuery, linkedComparisons, markCleaned, repoKey, showToast, t, worktreeHygieneQuery]);

  async function handleResumeInterruptedPlan(planId: string) {
    try {
      if (!leadSession) throw new Error(t("agentsWorkspace.sessions.leadUnavailable"));
      const prep = await prepareResumeAgentOrchestratorPlan(planId, false);
      orchestrationStore.getState().hydrateRepoPlans(prep.plan.repoKey, [prep.plan]);
      if (prep.workspaceDrifted) {
        showToast(t("agentsWorkspace.orchestrator.resumeDriftNotice"), "ok");
      }
      const task = prep.plan.taskId ? await findSessionTask(sessionProjectRoot, prep.plan.repoKey, prep.plan.taskId,
        selectedLocalSession?.taskId === prep.plan.taskId ? selectedLocalSession.localSessionId : undefined) : null;
      if (prep.plan.taskId && !task) throw new Error(t("taskEvidence.missingTask"));
      if (prep.plan.taskId && (!task?.deviceWorktreePath || worktreePathKey(task.deviceWorktreePath) !== worktreePathKey(prep.plan.worktreePath ?? ""))) {
        throw new Error(t("taskEvidence.missingTree"));
      }
      const conversation = task ? await handleStartTaskConversation(task, leadSession) : null;
      if (task && !conversation) return;
      if (!conversation) handleSelectSession(leadSession.id);
      await executeStreamingTurn({
        session: leadSession,
        conversation,
        boundTask: task ?? undefined,
        userMessage: prep.checkpointPrompt,
        worktreePathOverride: prep.plan.worktreePath || resolveSessionWorktreePath(leadSession),
        orchestratorModeOverride: orchestratorMode === "direct" ? "orchestrate" : orchestratorMode,
      });
    } catch (err) {
      const parsed = parseAgentError(err);
      showToast(parsed.message, "error");
    }
  }

  function insertPromptAndFocus(promptText: string, targetSessionId = activeSession.id) {
    const targetKey = sessionScopeKey(targetSessionId);
    setDraftBySession((prev) => ({ ...prev, [targetKey]: promptText }));
    switchViewMode("chat");
    setComposerFocusTick((tick) => tick + 1);
  }

  function attachForwardedQuoteToSession(targetSessionId: string, replyText: string) {
    const cleanReply = replyText.trim();
    if (!cleanReply) return;
    const targetKey = sessionScopeKey(targetSessionId);
    const branchNote = targetCommit ? ` (${targetCommit.slice(0, 8)})` : "";
    setForwardedQuoteBySession((prev) => ({
      ...prev,
      [targetKey]: {
        sourceLabel: activeSession.label,
        sourcePortraitId: resolveAgentIdentity(activeSession).portraitId,
        branchNote,
        replyText: cleanReply,
      },
    }));
    setQuotePreviewSessionKey(null);
    setComposerFocusTick((tick) => tick + 1);
  }

  function forwardReplyToAgent(targetRole: AgentRoleRecord, replyText: string) {
    handleSelectSession(targetRole.id);
    attachForwardedQuoteToSession(targetRole.id, replyText);
    setForwardMenu(null);
  }

  async function forwardReplyToNewEngine(tool: AgentNativeTool, replyText: string) {
    const usedPortraitIds = effectiveSessions.map((session) => resolveAgentIdentity(session).portraitId);
    const identity = randomizeAgentIdentity(activeAvatar, usedPortraitIds, { rareHiddenChance: 0.18 });
    const created = createSpecialistAgent({
      repoKey,
      label: getAvatarPortraitLabel(identity.portraitId, t),
      mandate: t("agentsWorkspace.presetMandate.reviewer"),
      mode: "native_agent",
      nativeTool: tool,
      avatarId: identity.portraitId,
      presetKey: "reviewer",
      createdBy: "user",
    });
    await saveAgentRole(created);
    setRosterRollTickById((prev) => ({ ...prev, [created.id]: (prev[created.id] ?? 0) + 1 }));
    handleSelectSession(created.id);
    attachForwardedQuoteToSession(created.id, replyText);
    setForwardMenu(null);
  }

  const [reviewedRunIds, setReviewedRunIds] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem("nodalstudio:agents:reviewed-runs:v1");
      if (!raw) return {};
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, boolean>)
        : {};
    } catch {
      return {};
    }
  });
  const markRunReviewed = useCallback((runId: string) => {
    setReviewedRunIds((prev) => {
      if (prev[runId]) return prev;
      const keys = Object.keys(prev);
      const trimmed = keys.length >= 200
        ? Object.fromEntries(keys.slice(-199).map((k) => [k, true]))
        : prev;
      const next = { ...trimmed, [runId]: true };
      try {
        window.localStorage.setItem("nodalstudio:agents:reviewed-runs:v1", JSON.stringify(next));
      } catch {
        // Ignore storage quota / privacy mode failures.
      }
      return next;
    });
  }, []);
  const presenceActionsRef = useRef({
    handleSelectSession,
    handleOrchestratorDecision,
    handleQuickCreateAgent,
    executeStreamingTurn,
    stopLiveTurn,
    availableTeam,
    onSwitchToAgentsMode,
    onOpenWorktreeChanges,
  });
  useEffect(() => {
    presenceActionsRef.current = {
      handleSelectSession,
      handleOrchestratorDecision,
      handleQuickCreateAgent,
      executeStreamingTurn,
      stopLiveTurn,
      availableTeam,
      onSwitchToAgentsMode,
      onOpenWorktreeChanges,
    };
  });

  useEffect(() => {
    if (!presenceStore) return;
    presenceStore.getState().setActions({
      focusAgent: (roleId) => {
        presenceActionsRef.current.handleSelectSession(roleId);
        presenceActionsRef.current.onSwitchToAgentsMode?.();
      },
      cancelTurn: (requestId) => {
        void presenceActionsRef.current.stopLiveTurn(requestId);
      },
      resolveDecision: (decisionId, approved, answer) => {
        void presenceActionsRef.current.handleOrchestratorDecision(decisionId, approved, answer);
      },
      dispatchQuickPrompt: ({ roleId, prompt, switchToAgents }) => {
        const cur = presenceActionsRef.current;
        const target = roleId ? cur.availableTeam.find((s) => s.id === roleId) : cur.availableTeam.find(s => s.isLead);
        if (!target) return;
        if (switchToAgents) {
          cur.handleSelectSession(target.id);
          cur.onSwitchToAgentsMode?.();
        }
        void cur.executeStreamingTurn({
          session: target,
          userMessage: prompt,
        });
      },
      createNewAgent: () => {
        presenceActionsRef.current.onSwitchToAgentsMode?.();
        void presenceActionsRef.current.handleQuickCreateAgent();
      },
      openRunDiff: (item) => {
        markRunReviewed(item.runId);
        presenceActionsRef.current.onOpenWorktreeChanges?.(item.worktreePath, "local");
      },
    });
  }, [markRunReviewed, presenceStore]);

  const canOpenWorktreeChanges = Boolean(onOpenWorktreeChanges);
  useEffect(() => {
    if (!presenceStore) return;
    const unresolvedDecisions = repoOrchestration.decisions.filter((d) => !d.resolved);
    const interruptedPlanCount = Object.values(repoOrchestration.plansById).filter(
      (p) => p.status === "interrupted",
    ).length;
    const activeTurnMap = new Map<string, LiveTurnStream>();
    for (const turn of Object.values(turnsStore.getState().byRequestId)) {
      if (turn.repoKey === repoKey) {
        activeTurnMap.set(turn.roleId ?? turn.sessionId, turn);
      }
    }

    const pendingDecisions: AgentPresencePendingDecision[] = unresolvedDecisions.map((d) => {
      const lead = allSessions.find(s => s.isLead);
      const leadAvatar = lead ? resolveAgentIdentity(lead) : PRESET_AVATAR_IDENTITIES.lead;
      return {
        decisionId: d.decisionId,
        repoKey: d.repoKey,
        kind: d.kind,
        roleId: lead?.id ?? LEAD_AGENT_ID,
        roleLabel: lead?.label ?? t("agentsWorkspace.leadAgent"),
        portraitId: leadAvatar.portraitId,
        question: d.question,
        options: d.options,
      };
    });

    const hasPendingLeadDecision = unresolvedDecisions.length > 0;
    const rawMembers: AgentPresenceMember[] = availableTeam.map((session) => {
      const avatar = resolveAgentIdentity(session);
      const resolved = resolveEffectiveAgentRuntime(session, workspaceDefaults, defaultNativeTool);
      const live = activeTurnMap.get(session.id);
      const latestRun = latestRunBySessionId.get(session.id);
      const isLeadRole = Boolean(session.isLead || session.id === LEAD_AGENT_ID);
      const isUnread = Boolean(unreadSessionIds[session.id]);
      const isFailed = !live && latestRun?.status === "failed";

      let status: AgentPresenceMember["status"] = "idle";
      if (isLeadRole && hasPendingLeadDecision) status = "needs_attention";
      else if (live) status = "running";
      else if (isFailed) status = "error";
      else if (isUnread) status = "unread";

      const statusSnippet = live
        ? extractRosterSnippet(live.prompt, 44)
        : isFailed
          ? (latestRun?.errorMessage ? extractRosterSnippet(latestRun.errorMessage, 44) : null)
          : latestRun?.responseText
            ? extractRosterSnippet(latestRun.responseText, 44)
            : null;

      return {
        id: session.id,
        repoKey: session.repoKey,
        label: session.label,
        portraitId: avatar.portraitId,
        isLead: isLeadRole,
        pinned: Boolean(session.pinned || isLeadRole),
        tool: resolved.tool,
        toolLabel: NATIVE_TOOL_SHORT_LABELS[resolved.tool],
        modelLabel: formatModelDisplayName(modelCatalogs, resolved.tool, resolved.model),
        effortLabel: (() => {
          const clamped = clampEffortForSelection(
            resolved.reasoningEffort,
            getEffortStopsForSelection(modelCatalogs, resolved.tool, resolved.model),
          );
          return clamped !== "default" ? getEffortLabel(clamped, t) : null;
        })(),
        fastMode: supportsFastForSelection(modelCatalogs, resolved.tool, resolved.model) && resolved.fastMode,
        status,
        statusSnippet,
        activeRequestId: live?.requestId ?? null,
        worktreePath: (live?.workspaceScopeKey.startsWith(`${repoKey}:`)
          ? live.workspaceScopeKey.slice(repoKey.length + 1) : null)
          || sessionWorktreePathByKey[`${repoKey}:${session.id}`] || null,
      };
    });

    const reviewItems = canOpenWorktreeChanges
      ? effectiveSessions
        .map((session) => {
          const latestRun = latestRunBySessionId.get(session.id);
          if (
            !latestRun
            || latestRun.status !== "completed"
            || !latestRun.worktreePath
            || !latestRun.changedFilesSummary?.length
            || reviewedRunIds[latestRun.id]
            || activeTurnMap.has(session.id)
          ) {
            return null;
          }
          return {
            runId: latestRun.id,
            roleId: session.id,
            roleLabel: session.label,
            worktreePath: latestRun.worktreePath,
            changedCount: latestRun.changedFilesSummary.length,
            summary: extractRosterSnippet(latestRun.prompt, 48),
          };
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      : [];

    const sortedMembers = sortPresenceMembers(rawMembers);
    presenceStore.getState().setSnapshot({
      members: sortedMembers,
      pendingDecisions,
      reviewItems,
      activeRoleId: activeSession.id,
      runningCount: sortedMembers.filter((m) => m.status === "running").length,
      pendingDecisionCount: pendingDecisions.length,
      unreadCount: sortedMembers.filter((m) => m.status === "unread").length,
      errorCount: sortedMembers.filter((m) => m.status === "error").length,
      interruptedPlanCount,
    });
  }, [
    activeSession.id,
    canOpenWorktreeChanges,
    defaultNativeTool,
    allSessions,
    availableTeam,
    effectiveSessions,
    modelCatalogs,
    presenceStore,
    repoKey,
    repoOrchestration.decisions,
    repoOrchestration.plansById,
    reviewedRunIds,
    runningBySessionKey,
    latestRunBySessionId,
    t,
    turnsStore,
    unreadSessionIds,
    workspaceDefaults,
    workspaceScopeKey,
    sessionWorktreePathByKey,
  ]);

  const handleToggleForwardMenu = useCallback((replyText: string, anchor: HTMLButtonElement) => {
    setForwardMenu((current) => (
      current?.anchor === anchor ? null : { replyText, anchor }
    ));
  }, []);

  function buildForwardMenuActions(replyText: string): SchemaObjectMenuAction[] {
    const otherAgents = availableTeam.filter((item) => item.id !== activeSession.id);
    const actions: SchemaObjectMenuAction[] = otherAgents.map((role) => {
      const avatar = resolveAgentIdentity(role);
      const tool = resolveEffectiveAgentRuntime(role, workspaceDefaults, defaultNativeTool).tool;
      return {
        label: role.label,
        description: NATIVE_TOOL_SHORT_LABELS[tool],
        leading: (
          <AgentAvatar
            portraitId={avatar.portraitId}
            size="xs"
          />
        ),
        run: () => forwardReplyToAgent(role, replyText),
      };
    });

    installedTools.forEach((toolId, index) => {
      actions.push({
        label: t("agentsWorkspace.forwardWithEngine", { tool: NATIVE_TOOL_LABELS[toolId] }),
        separatorBefore: index === 0 && otherAgents.length > 0,
        run: () => {
          void forwardReplyToNewEngine(toolId, replyText);
        },
      });
    });

    return actions;
  }

  const compiledContextPayload = useMemo(() => buildContextPromptSuffix({
    changedPaths,
    includeChanged: includeChangedSummary,
    databaseContextMarkdown: compiledDbContext.markdown,
  }).trim(), [changedPaths, compiledDbContext.markdown, includeChangedSummary]);

  function handleInjectIntoTerminal() {
    if (!compiledContextPayload || !mountedActiveTerminal || isLiveActiveSession) return;
    const seq = injectSeqRef.current + 1;
    injectSeqRef.current = seq;
    setInjectBySession((prev) => ({
      ...prev,
      [mountedActiveTerminal.sessionKey]: { seq, text: compiledContextPayload },
    }));
    handleCopy(compiledContextPayload, t("agentsWorkspace.injectedContext"));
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

  function renderRoleCard(session: AgentRoleRecord, expanded?: boolean, onClick?: () => void) {
    const isSelected = session.id === activeSession.id && !activeCompareRunId;
    const runtime = resolveEffectiveAgentRuntime(session, workspaceDefaults, defaultNativeTool);
    const tool = runtime.tool;
    const model = formatModelDisplayName(modelCatalogs, tool, runtime.model) ?? t("agentsWorkspace.modelPicker.engineDefaultModel");
    const liveRunning = liveRoles.has(session.id);
    const isUnread = Boolean(unreadSessionIds[session.id]) && !isSelected;
    const latestRun = latestRunBySessionId.get(session.id);
    const avatar = resolveAgentIdentity(session);
    const badge = liveRunning
      ? "running"
      : isUnread
        ? "unread"
        : latestRun?.status === "failed"
          ? "error"
          : (session.isLead || session.pinned)
            ? "star"
            : null;
    const isMenuOpen = rosterMenu?.role.id === session.id;
    const isPassOpen = editingRole?.id === session.id;
    return (
      <div
        className="agents-workspace-roster-row"
        data-selected={isSelected ? "true" : "false"}
        data-unread={isUnread ? "true" : "false"}
        data-menu-open={isMenuOpen ? "true" : "false"}
        data-pass-open={isPassOpen ? "true" : "false"}
        onContextMenu={(event) => {
          event.preventDefault();
          setRosterMenu({ role: session, x: event.clientX, y: event.clientY });
        }}
      >
        <button
          type="button"
          role={expanded === undefined ? "tab" : undefined}
          aria-selected={expanded === undefined ? isSelected : undefined}
          aria-expanded={expanded}
          className="agents-workspace-roster-btn"
          onClick={onClick ?? (() => handleSelectSession(session.id))}
          onDoubleClick={() => openAgentPass(session)}
        >
          {expanded !== undefined && <ActionIcon name={expanded ? "chevronDown" : "chevronRight"} />}
          <span
            className="agents-workspace-roster-avatar-hit"
            onClick={(event) => {
              if (!isSelected) return;
              event.stopPropagation();
              setCapabilityPickerOpen(false);
              setEditingRole((current) => (current?.id === session.id ? null : session));
            }}
          >
            <AgentAvatar
              portraitId={avatar.portraitId}
              size="md"
              rollTick={rosterRollTickById[session.id]}
              badge={badge}
            />
          </span>
          <span className="agents-workspace-roster-content">
            <span className="agents-workspace-roster-top">
              <span className="agents-workspace-roster-title">{session.label}</span>
              {agentWorktreeAlerts.has(session.id) && (
                <span className="agents-worktree-roster-indicator"
                  title={agentWorktreeAlerts.get(session.id)?.join(", ")}>
                  <ActionIcon name="warning" />
                  <span className="visually-hidden">{t("agentsWorkspace.worktreeNeedsInspection")}</span>
                </span>
              )}
              <span className="agents-workspace-roster-tool">{NATIVE_TOOL_SHORT_LABELS[tool]}</span>
            </span>
            {expanded !== undefined ? <>
              <span className="agents-workspace-roster-snippet" title={session.mandate}>{session.mandate || t("agentsWorkspace.sessions.noMandate")}</span>
              <small className="agents-role-model" title={model}>{[session.isLead && t("agentsWorkspace.leadAgent"), model,
                !installedTools.includes(tool) && t("agentsWorkspace.sessions.engineMissing")].filter(Boolean).join(" · ")}</small>
            </> : (
              <AgentRosterRowSnippet
                role={session}
                latestRun={latestRun}
                repoKey={repoKey}
                turnsStore={turnsStore}
              />
            )}
          </span>
        </button>
        <button
          type="button"
          className="agents-workspace-roster-pass-btn"
          aria-label={`${t("agentsWorkspace.rosterViewPass")}: ${session.label}`}
          aria-haspopup="dialog"
          aria-expanded={isPassOpen}
          data-active={isPassOpen ? "true" : "false"}
          onClick={(event) => {
            event.stopPropagation();
            if (isPassOpen) {
              setEditingRole(null);
            } else {
              openAgentPass(session);
            }
          }}
        >
          <ActionIcon name="badge" />
          <span>{t("agentsWorkspace.rosterPassPill")}</span>
        </button>
      </div>
    );
  }

  const savedViews = semantics?.savedViews ?? [];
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
      {/* Left Column: Unified Agents Sidebar with drill-down Projects library */}
      <div className="agents-workspace-left code-review ds-surface">
        <aside
          ref={sidebarRef}
          id={sidebarId}
          className="agents-workspace-sidebar"
          style={{ width: leftWidth }}
          hidden={!sidebarOpen}
          aria-label={sidebarView === "projects" ? t("codeReview.projects.title") : t("agentsWorkspace.rosterTitle")}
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
                onBack={closeProjectsView}
                backLabel={t("agentsWorkspace.backToAgents")}
                animateIn={sidebarTransition === "to-projects"}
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
            <div className="code-review-sidebar-pane" data-transition={sidebarTransition === "to-sessions" ? "from-right" : undefined}>
              <header className="code-review-header">
                {library ? (
                  <CodeProjectSwitcher
                    name={activeProject ? projectName : t("agentsWorkspace.selectProjectShort")}
                    currentId={activeProject?.savedProjectId ?? null}
                    projects={savedProjects}
                    groups={savedGroups}
                    busy={projectBusy}
                    showBack
                    onAction={manageProject}
                    onManage={openProjectsView}
                  />
                ) : (
                  <h2 className="code-review-project-name">{t("agentsWorkspace.rosterTitle")}</h2>
                )}
                <div className="code-review-header-actions">
                  <IconButton
                    className="code-review-tool"
                    icon="search"
                    label={t("agentsWorkspace.rosterSearchLabel")}
                    aria-pressed={rosterSearchOpen}
                    onClick={() => {
                      setRosterSearchOpen((open) => {
                        if (open) setRosterQuery("");
                        return !open;
                      });
                    }}
                  />
                  <IconButton
                    className="code-review-tool"
                    icon="add"
                    label={t("agentsWorkspace.addAgent")}
                    disabled={installedTools.length === 0}
                    onClick={(event) => {
                      if (installedTools.length >= 2) {
                        setCreateAgentMenuAnchor((cur) => (cur ? null : event.currentTarget));
                      } else {
                        void handleQuickCreateAgent(installedTools[0]);
                      }
                    }}
                  />
                </div>
              </header>

              {rosterSearchOpen && (
                <div className="agents-workspace-roster-search">
                  <div className="agents-workspace-roster-search-field">
                    <ActionIcon name="search" />
                    <input
                      type="search"
                      value={rosterQuery}
                      onChange={(e) => setRosterQuery(e.currentTarget.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === "Escape") {
                          setRosterQuery("");
                          setRosterSearchOpen(false);
                        }
                      }}
                      placeholder={t("agentsWorkspace.rosterSearchPlaceholder")}
                      aria-label={t("agentsWorkspace.rosterSearchLabel")}
                      autoFocus
                    />
                  </div>
                </div>
              )}

              <div className="agents-workspace-sessions-body">
                {useSessionList ? (
                  <ConversationList key={repoKey} root={sessionProjectRoot} excludedEngines={legacyEngines.data} roles={teamRoles}
                    matchingRoles={new Set(filteredSessions.map(role => role.id))} renderRole={renderRoleCard}
                    onOpenRole={role => { handleSelectSession(role.id); setViewMode("chat"); }}
                    canCreate={role => {
                      const tool = resolveEffectiveAgentRuntime(role, workspaceDefaults, defaultNativeTool).tool;
                      return Boolean(activeWorktreePath && installedTools.includes(tool) && !legacyEngines.data?.includes(tool));
                    }}
                    onCreate={role => { if (activeWorktreePath) void createConversation(role, activeWorktreePath)
                      .catch(error => showToast(parseAgentError(error).message, "error")); }}
                    sessions={sessionRows.filter(s => s.engine === "model_api" || !legacyEngines.data?.includes(s.engine))} comparisons={repoCompareRuns}
                    currentPath={activeWorktreePath ?? ""} all={allWorktrees}
                    currentBranch={changesQuery.data?.git?.worktrees?.find(w => w.current)?.branch}
                    onScopeChange={all => { setAllWorktrees(all); setListLimit(50); }}
                    search={rosterQuery} selectedId={selectedLocalSession?.localSessionId}
                    selectedRoleId={selectedLocalSession ? selectedLocalSession.roleId ?? undefined : activeSession.id} compareId={activeCompareRunId}
                    taskTitles={new Map(activeRepoTasks.map(task => [task.id, task.title]))}
                    pendingTaskIds={new Set(repoOrchestration.decisions.flatMap(d => {
                      const taskId = !d.resolved && d.planId && repoOrchestration.plansById[d.planId]?.taskId;
                      return taskId ? [taskId] : [];
                    }))}
                    onSelect={session => selectConversation(session)}
                    onCompare={id => { setActiveCompareRunId(id); setViewMode("chat"); }}
                    refresh={() => { void conversations.reloadLocal(); if (readerAvailable) void conversations.refreshDiscovery().catch(err => showToast(parseAgentError(err).message, "error")); }}
                    more={conversations.local.hasNextPage || conversations.discovery.hasNextPage && readerAvailable ? () => {
                      if (conversations.local.hasNextPage) void conversations.local.fetchNextPage();
                      if (readerAvailable && conversations.discovery.hasNextPage) void conversations.discovery.fetchNextPage();
                    } : undefined}
                    busy={conversations.local.isFetching || conversations.discovery.isFetching}
                    error={[conversations.local.error, conversations.migration.error, conversations.discovery.error].filter(Boolean).map(String).join(" · ")}
                    limit={listLimit} onExpand={() => setListLimit(limit => limit + 50)} />
                ) : filteredSessions.length === 0 ? (
                  <p className="agents-workspace-roster-empty">{t("agentsWorkspace.rosterNoMatches")}</p>
                ) : (
                  <ul className="agents-workspace-roster-list" role="tablist" aria-label={t("agentsWorkspace.rolePipeline")}>
                    {filteredSessions.map(role => <li key={role.id}>{renderRoleCard(role)}</li>)}
                  </ul>
                )}
              </div>
            </div>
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
            minWidth={240}
            maxWidth={460}
            onResize={(width) => { writePanelWidth("nodalstudio:agents:sidebar-width", width); setLeftWidth(width); }}
            onToggle={() => setSidebarOpen?.(false)}
          />
        )}
      </div>

      {/* Center Main Stage: Clean Single-Row Header + Streaming Native Chat / Terminal */}
      <div className="agents-workspace-main">
        <header className="agents-workspace-toolbar">
          <div className="agents-workspace-toolbar-source">
            {selectedLocalSession && <strong>{selectedLocalSession.title}</strong>}
            {hasActiveAgent && !selectedLocalSession && <button
              type="button"
              className="agents-workspace-identity-trigger"
              aria-label={`${t("agentsWorkspace.rosterEditAgent")}: ${activeSession.label}`}
              aria-haspopup="dialog"
              aria-expanded={editingRole !== null}
              data-open={editingRole !== null ? "true" : "false"}
              title={activeSession.mandate || t("agentsWorkspace.rosterEditAgent")}
              onClick={() => {
                setCapabilityPickerOpen(false);
                setEditingRole((current) => (current?.id === activeSession.id ? null : activeSession));
              }}
            >
              <AgentAvatar
                portraitId={activeAvatar.portraitId}
                size="sm"
                badge={(activeSession.isLead || activeSession.pinned) ? "star" : null}
              />
              <strong>{activeSession.label}</strong>
              <ActionIcon name="chevronDown" />
            </button>}
            <span className="agents-workspace-toolbar-context">
              {sessionWorktreeName ? t("agentsWorkspace.worktreeToolbarContext", { name: sessionWorktreeName }) : projectName}
              {sessionWorktreeHead ? ` · ${sessionWorktreeHead.slice(0, 8)}` : ""}
              {logicalDbName ? ` · ${logicalDbName}` : ""}
            </span>
          </div>

          <div className="agents-workspace-toolbar-actions">
            {hasActiveAgent && (!activeWorktreePath || (viewMode === "terminal" && !mountedActiveTerminal && !isLiveActiveSession)) && (
              <AgentCapabilityPicker
                open={(!activeWorktreePath || viewMode === "terminal") && capabilityPickerOpen}
                onOpenChange={(nextOpen) => {
                  if (nextOpen) setEditingRole(null);
                  setCapabilityPickerOpen(nextOpen);
                }}
                resolved={activeRuntime}
                workspaceDefaults={workspaceDefaults}
                toolLabels={NATIVE_TOOL_LABELS}
                nativeTools={nativeTools}
                catalogs={modelCatalogs}
                refreshingTool={refreshingModelTool}
                onRefreshModels={(toolId) => void handleRefreshModelCatalog(toolId)}
                onRedetectTools={() => void redetectTools()}
                disabled={!canEditConversationRuntime}
                onChange={(update) => void handleChangeCapability(update)}
                placement="down"
              />
            )}
            {mountedActiveTerminal && viewMode === "chat" && (
              <span id={`${contextDockId ?? "agents"}-terminal-status`} role="status"
                className="agents-terminal-open-status" title={t("agentsWorkspace.progress.terminalDraftHint")}>
                <ActionIcon name="terminal" />
                {t("agentsWorkspace.progress.terminalOpenStatus")}
              </span>
            )}
            <div className="agents-terminal-toolbar" ref={setTerminalToolbar} />
            {hasActiveAgent && <div className="agents-workspace-segmented" role="tablist" aria-label={t("agentsWorkspace.title")}>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "chat"}
                onClick={() => switchViewMode("chat")}
              >
                {t("agentsWorkspace.viewModeChat")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "terminal"}
                aria-describedby={mountedActiveTerminal && viewMode === "chat" ? `${contextDockId ?? "agents"}-terminal-status` : undefined}
                onClick={() => switchViewMode("terminal")}
              >
                {t("agentsWorkspace.viewModeTerminal")}
              </button>
            </div>}
          </div>
        </header>

        {/* Session Canvas */}
        <div className="agents-workspace-session-canvas">
          {editingRole && allSessions.some((session) => session.id === editingRole.id) && (
            <AgentProfileSheet
              key={editingRole.id}
              role={editingRole}
              boundTool={resolveEffectiveAgentRuntime(editingRole, workspaceDefaults, defaultNativeTool).tool}
              toolLabels={NATIVE_TOOL_LABELS}
              onDismiss={() => setEditingRole(null)}
              onSave={handleProfileSheetSave}
              onDelete={async (roleId) => {
                await handleCloseSession(roleId);
                setEditingRole(null);
              }}
            />
          )}
          {compareModalOpen && (
            <AgentCompareModal
              initialPrompt={activeDraft}
              baseCommit={targetCommit}
              baseBranch={changesQuery.data?.git?.branch ?? null}
              bootstrapConfig={worktreeBootstrapQuery.data ?? null}
              agents={availableSpecialists.map((agent) => {
                const runtime = resolveEffectiveAgentRuntime(agent, workspaceDefaults, defaultNativeTool);
                return {
                  id: agent.id,
                  label: agent.label,
                  portraitId: resolveAgentIdentity(agent).portraitId,
                  runtime,
                };
              })}
              toolLabels={NATIVE_TOOL_LABELS}
              workspaceDefaults={workspaceDefaults}
              catalogs={modelCatalogs}
              onLoadCatalog={loadModelCatalog}
              refreshingTool={refreshingModelTool}
              onRefreshModels={(tool) => void handleRefreshModelCatalog(tool)}
              launching={launchingCompare}
              onDismiss={() => setCompareModalOpen(false)}
              onLaunch={handleLaunchCompare}
            />
          )}
          {missionReader && (
            <AgentMissionReader
              target={missionReader}
              onChangeTarget={setMissionReader}
              onDismiss={() => setMissionReader(null)}
              plan={activePlan}
              delegations={missionDelegations}
              sessions={effectiveSessions}
              toolLabels={NATIVE_TOOL_LABELS}
              pendingPlanApproval={pendingPlanApproval}
              verdict={activeVerdict}
              onApprovePlan={(decisionId) => void handleOrchestratorDecision(decisionId, true)}
              onRejectPlan={(decisionId, feedback) => void handleOrchestratorDecision(decisionId, false, feedback)}
              onJumpToSession={(roleId) => handleSelectSession(roleId)}
              onCopy={(text) => handleCopy(text, t("codeReview.copied"))}
              onOpenFilePath={codeNavigation ? handleOpenFilePath : undefined}
              knownTables={knownTables}
              onLocateTable={onLocateTable}
              onOpenSqlInQuery={onOpenSqlInQuery}
              onRunInTerminal={onRunInTerminal ? handleRunCommandInTerminal : undefined}
              worktreePath={activeWorktreePath}
            />
          )}
          {!hasActiveAgent && !activeCompareRun ? (
            <div className="agents-workspace-empty-stage">
              <div className="agents-workspace-empty-icon" aria-hidden="true">
                <ActionIcon name="agent" />
              </div>
              <h3>{t(!nativeToolsLoaded ? "agentsWorkspace.detectingCli" : installedTools.length === 0
                ? "agentsWorkspace.noInstalledCli" : "agentsWorkspace.noAvailableAgents")}</h3>
              {nativeToolsLoaded && installedTools.length === 0 && (
                <Button type="button" size="small" onClick={() => void redetectTools()}>
                  {t("agentsWorkspace.modelPicker.redetect")}
                </Button>
              )}
            </div>
          ) : !activeWorktreePath ? (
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
              {/* Streaming Apple-Native Chat Mode (kept mounted while hidden to preserve DOM & scroll state) */}
              <div className="agents-chat-studio" hidden={!showTranscript}>
                {terminalPreview && (
                  <div className="agents-terminal-activity-bar">
                    <div>
                      <strong>{t("agentsWorkspace.progress.terminalActivityTitle")}</strong>
                      <span>{terminalStatusHint}</span>
                    </div>
                    {activeSessionLiveTurn ? (
                      <div className="agents-terminal-activity-actions">
                        <Button variant="ghost" size="small" onClick={() => switchViewMode("chat")}>
                          {t("agentsWorkspace.progress.backToChat")}
                        </Button>
                        <Button variant="danger" size="small" onClick={() => void stopLiveTurn(activeSessionLiveTurn.requestId)}>
                          {t("agentsWorkspace.stopRun")}
                        </Button>
                      </div>
                    ) : (
                      <Button size="small" disabled={!terminal || !activeSessionWorktreePath || remoteAiBlocked
                        || keptTerminals.length >= MAX_KEPT_TERMINALS} onClick={() => void openInteractiveTerminal()}>
                        {t("agentsWorkspace.progress.openInteractive")}
                      </Button>
                    )}
                  </div>
                )}
                <ActiveAgentRunProgress store={turnsStore} repoKey={repoKey} sessionId={activeConversationId} toolLabels={NATIVE_TOOL_LABELS} />
                {viewMode === "chat" && activeCompareRun && (
                  <AgentComparePanel
                    key={activeCompareRun.id}
                    compareRun={activeCompareRun}
                    activeSessionId={activeSession.id}
                    diffsByPath={compareDiffsByPath}
                    turnsStore={turnsStore}
                    repoKey={repoKey}
                    liveTurnsBySessionId={Object.fromEntries(
                      activeCompareRun.candidates.map((cand) => [
                        cand.sessionId,
                        Object.values(turnsStore.getState().byRequestId).find(turn => turn.repoKey === repoKey &&
                          (turn.sessionId === cand.sessionId || turn.roleId === cand.sessionId)),
                      ]),
                    )}
                    latestRunBySessionId={compareResultsByRole}
                    toolLabels={NATIVE_TOOL_LABELS}
                    refreshingDiff={compareDiffsQuery.isFetching}
                    onRefreshDiff={() => { void compareDiffsQuery.refetch(); }}
                    indexedCandidates={useSessionList}
                    onSelectSession={candidate => void openCompareCandidate(candidate)}
                    onCopy={(text) => handleCopy(text)}
                    onStopCandidate={(requestId) => void stopLiveTurn(requestId)}
                    onReviewInCode={
                      onOpenCodeMode
                        ? (candidate) => void handleReviewCompareCandidateInCode(candidate)
                        : undefined
                    }
                    onCleanCandidate={(candidate, force) =>
                      void handleCleanCompareCandidate(candidate, force)
                    }
                    onKeepAndCleanOthers={(winner) =>
                      void handleKeepWinnerAndCleanOthers(winner)
                    }
                    onDismiss={() => setActiveCompareRunId(null)}
                  />
                )}
                {hasActiveAgent && <>
                <div ref={chatStreamRef} className="agents-chat-stream">
                    <div className="agents-chat-stream-body">
                      <div className="agents-chat-stream-inner">
                        {selectedLocalSession && <section className="agents-conversation-preview" aria-label={t("agentsWorkspace.sessions.title")}>
                          {readonlyConversation && <strong>{t("agentsWorkspace.sessions.preview")}</strong>}
                          <small>{[selectedLocalSession.branch, selectedLocalSession.cwd,
                            selectedLocalSession.updatedAt > 0 && new Date(selectedLocalSession.updatedAt).toLocaleString(locale)].filter(Boolean).join(" · ")}</small>
                          {nativeHistory.hasNextPage && readerAvailable && <Button size="small" onClick={() => void nativeHistory.fetchNextPage()}>
                            {t("agentsWorkspace.sessions.earlier")}</Button>}
                          {nativeHistory.resumeBookmark && readerAvailable && <Button size="small" onClick={nativeHistory.resumeBookmark}>
                            {t("agentsWorkspace.sessions.lastPosition")}</Button>}
                          {linkedHistory.hasNextPage && !localHistoryItems.size && <Button size="small" onClick={() => void linkedHistory.fetchNextPage()}>
                            {t("agentsWorkspace.sessions.earlier")}</Button>}
                          {[...localHistoryItems].map(([key, item]) => <article key={key} className="agents-native-message" data-role={item.role}>
                            <strong>{item.role === "user" ? t("agentsWorkspace.sessions.user") : "Codex"}</strong>
                            <div>{item.text}</div>
                          </article>)}
                          {historicalOnly && <p>{t("agentsWorkspace.sessions.historyReason")}</p>}
                          {selectedLocalSession.providerSessionId && (selectedLocalSession.engine !== "codex" || !readerAvailable || nativeHistory.isError) && <p role="status">
                            {t(localHistoryItems.size || sessionRuns.length ? "agentsWorkspace.sessions.partial" : "agentsWorkspace.sessions.summary")}
                            {nativeHistory.error && ` ${parseAgentError(nativeHistory.error).message}`}
                          </p>}
                          <div className="agents-conversation-actions">
                            {localCodexTarget && readerAvailable && <Button size="small" disabled={nativeHistory.isFetching}
                              onClick={() => void nativeHistory.refreshLatest()}>{t("agentsWorkspace.sessions.refresh")}</Button>}
                            {readonlyConversation && !historicalOnly && <Button size="small" variant="primary"
                              disabled={remoteAiBlocked || selectedLocalSession.engine === "model_api" || !installedTools.includes(selectedLocalSession.engine)}
                              onClick={() => void continueConversation()}>{t("agentsWorkspace.sessions.resume")}</Button>}
                            {!historicalOnly && selectedLocalSession.providerSessionId && selectedLocalSession.engine !== "model_api" && <Button size="small" variant="ghost"
                              onClick={() => { if (selectedLocalSession.engine !== "model_api") handleCopy(buildInteractiveCliCommand(selectedLocalSession.engine, selectedLocalSession.providerSessionId)); }}>
                              {t("agentsWorkspace.sessions.copy")}</Button>}
                          </div>
                        </section>}
                        {!selectedLocalSession && sessionRuns.length === 0 && !isLiveActiveSession ? (
                          terminalPreview ? null :
                        <div className="agents-chat-hero">
                          <button
                            type="button"
                            className="agents-chat-hero-avatar"
                            aria-label={`${t("agentsWorkspace.rosterEditAgent")}: ${activeSession.label}`}
                            title={t("agentsWorkspace.rosterEditAgent")}
                            onClick={() => setEditingRole(activeSession)}
                          >
                            <AgentAvatar
                              portraitId={activeAvatar.portraitId}
                              size="xl"
                              ambient
                              badge={(activeSession.isLead || activeSession.pinned) ? "star" : null}
                            />
                          </button>
                          <h3>{activeSession.label}</h3>
                          <p>{activeSession.mandate || t("agentsWorkspace.localSubHint")}</p>
                          <div
                            className="agents-chat-hero-engines"
                            role="radiogroup"
                            aria-label={t("agentsWorkspace.sheetFieldTool")}
                          >
                            {installedTools.map((toolId) => {
                              const selected = activeTool === toolId;
                              return (
                                <button
                                  key={toolId}
                                  type="button"
                                  role="radio"
                                  aria-checked={selected}
                                  className="agents-chat-hero-engine-pill"
                                  data-selected={selected ? "true" : "false"}
                                  onClick={() => void handleSwitchEmptySessionEngine(toolId)}
                                >
                                  <AgentEngineBrandIcon tool={toolId} />
                                  <span>{NATIVE_TOOL_LABELS[toolId]}</span>
                                </button>
                              );
                            })}
                          </div>
                          {!activeSession.isLead && activeSession.presetKey === "custom" && !activeSession.mandate && (
                            <div className="agents-chat-role-presets" aria-label={t("agentsWorkspace.agentPresets")}>
                              {AGENT_ROLE_PRESETS.map((preset) => (
                                <button
                                  key={preset.key}
                                  type="button"
                                  className="agents-chat-role-pill"
                                  onClick={() => void handleApplyRolePreset(preset)}
                                >
                                  <AgentAvatar
                                    portraitId={preset.identity.portraitId}
                                    size="xs"
                                  />
                                  <span>{t(preset.labelKey)}</span>
                                </button>
                              ))}
                            </div>
                          )}
                          <div className="agents-chat-starters">
                            {starterPrompts.map((starter) => (
                              <button
                                key={starter}
                                type="button"
                                className="agents-workspace-preset-chip"
                                onClick={() => {
                                  setDraftBySession((prev) => ({ ...prev, [activeSessionKey]: starter }));
                                  composerRef.current?.focus();
                                }}
                              >
                                {starter}
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="agents-chat-messages">
                          {localHistoryItems.size > 0 && sessionRuns.some(run => run.status === "completed") && <div className="agents-conversation-source">
                            <strong>{t("agentsWorkspace.sessions.records")}</strong>
                            {sessionRuns.filter(run => run.status === "completed").map(run => <button key={run.id} type="button"
                              aria-expanded={expandedRunRecord === run.id}
                              onClick={() => setExpandedRunRecord(current => current === run.id ? null : run.id)}>
                              {run.roleLabel} · {new Date(run.startedAt).toLocaleString(locale)}
                            </button>)}
                          </div>}
                          {sessionRuns.filter(run => !localHistoryItems.size || run.status !== "completed" || run.id === expandedRunRecord).map((run) => (
                            <AgentTurnBubble
                              key={run.id}
                              run={run}
                              repoKey={repoKey}
                              sessionId={activeConversationId}
                              turnsStore={turnsStore}
                              knownTables={knownTables}
                              activeWorktreePath={activeWorktreePath}
                              forwardMenuReplyText={forwardMenu?.replyText ?? null}
                              onCopy={handleCopy}
                              onOpenFilePath={codeNavigation ? handleOpenFilePath : undefined}
                              onLocateTable={onLocateTable}
                              onOpenSqlInQuery={onOpenSqlInQuery}
                              onRunInTerminal={onRunInTerminal ? handleRunCommandInTerminal : undefined}
                              onToggleForwardMenu={handleToggleForwardMenu}
                              onOpenRunDiff={onOpenWorktreeChanges ? (targetRun) => {
                                if (!targetRun.worktreePath) {
                                  showToast(t("agentsWorkspace.attachments.diffWorktreeUnavailable"), "error");
                                  return;
                                }
                                markRunReviewed(targetRun.id);
                                onOpenWorktreeChanges(targetRun.worktreePath, "local");
                              } : undefined}
                              onEditFailedPrompt={
                                (run.status === "failed" || run.status === "cancelled")
                                && run === sessionRuns.at(-1)
                                && !isLiveActiveSession
                                && !mountedActiveTerminal
                                  ? () => {
                                    switchViewMode("chat");
                                    setDraftBySession((prev) => ({ ...prev, [activeSessionKey]: prev[activeSessionKey] || run.prompt }));
                                    setComposerFocusTick((tick) => tick + 1);
                                  }
                                  : undefined
                              }
                            />
                          ))}
                          {isLeadActiveSession && (
                            <OrchestratorChatStrip
                              plan={activePlan}
                              delegations={missionDelegations}
                              sessions={effectiveSessions}
                              toolLabels={NATIVE_TOOL_LABELS}
                              verdict={activeVerdict}
                              onOpenPlanReader={() => setMissionReader({ kind: "plan" })}
                              onResumeInterruptedPlan={(planId) => void handleResumeInterruptedPlan(planId)}
                              onJumpToSession={(roleId) => handleSelectSession(roleId)}
                            />
                          )}
                          <div ref={streamEndRef} />
                        </div>
                      )}
                      </div>
                    </div>

                    {/* Docked Apple Composer (shares scroll container width for exact edge alignment) */}
                    <div className="agents-chat-composer-wrap" hidden={viewMode !== "chat" || Boolean(readonlyConversation)}>
                      <OrchestratorDecisionDock
                        plan={activePlan}
                        toolLabels={NATIVE_TOOL_LABELS}
                        pendingApproval={pendingPlanApproval}
                        pendingQuestions={humanQuestions}
                        onApprovePlan={(decisionId) => void handleOrchestratorDecision(decisionId, true)}
                        onRejectPlan={(decisionId, feedback) => void handleOrchestratorDecision(decisionId, false, feedback)}
                        onRespondQuestion={(decisionId, answer) => void handleOrchestratorDecision(decisionId, true, answer)}
                        onOpenFullPlan={() => setMissionReader({ kind: "plan" })}
                      />
                      {mentionCandidates.length > 0 && (
                        <div
                          className="agents-orch-mention-menu"
                          role="listbox"
                          aria-label={t("agentsWorkspace.orchestrator.mentionHint")}
                        >
                          {mentionCandidates.map((candidate) => {
                            const identity = resolveAgentIdentity(candidate);
                            const candidateTool = candidate.nativeTool ?? defaultNativeTool;
                            return (
                              <button
                                key={candidate.id}
                                type="button"
                                role="option"
                                aria-selected={false}
                                className="agents-orch-mention-item"
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  handleInsertMention(candidate);
                                }}
                              >
                                <AgentAvatar portraitId={identity.portraitId} size="xs" />
                                <span className="agents-orch-mention-name">{candidate.label}</span>
                                <span className="agents-orch-mention-tool">
                                  {NATIVE_TOOL_SHORT_LABELS[candidateTool]}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                      <div className="agents-chat-composer-card">
                      {(activeSessionGitHubTaskMeta?.interactionMode === "review" || compiledDbContext.markdown.trim() || (includeChangedSummary && changedPaths.length > 0) || enableBrowserMcp) && (
                        <div className="agents-workspace-context-pills">
                          {activeSessionGitHubTaskMeta?.interactionMode === "review" && (
                            <span className="agents-workspace-context-pill" data-mode="review">
                              {t("activeTask.reviewMode")}
                            </span>
                          )}
                          {compiledDbContext.markdown.trim() && (
                            <span className="agents-workspace-context-pill">
                              {compiledDbContext.logicalDatabaseName && compiledDbContext.attachmentDetail
                                ? t("agentsWorkspace.dbContextMountedDetail", {
                                  db: compiledDbContext.logicalDatabaseName,
                                  details: compiledDbContext.attachmentDetail,
                                  chars: compiledDbContext.charCount,
                                })
                                : t("agentsWorkspace.dbContextMounted", { chars: compiledDbContext.charCount })}
                            </span>
                          )}
                          {includeChangedSummary && changedPaths.length > 0 && (
                            <span className="agents-workspace-context-pill">
                              {t("codeReview.agents.changedFilesSummary", { count: changedPaths.length })}
                            </span>
                          )}
                          {enableBrowserMcp && (
                            <span className="agents-workspace-context-pill">
                              {browserMcpMode === "interactive"
                                ? t("agentsWorkspace.browserBridge.pillInteractive")
                                : t("agentsWorkspace.browserBridge.pillObserveOnly")}
                            </span>
                          )}
                        </div>
                      )}

                      {(() => {
                        const activeAttachments = attachmentsBySession[activeSessionKey] ?? [];
                        if (activeAttachments.length === 0) return null;
                        return (
                          <div className="agents-composer-attachments">
                            {activeAttachments.map((item) => {
                              const isExpanded = expandedAttachmentId === item.id;
                              return (
                                <div key={item.id} className="agents-composer-attachment-card" data-expanded={isExpanded ? "true" : "false"}>
                                  <div className="agents-composer-attachment-bar">
                                    <div className="agents-composer-attachment-meta">
                                      {item.kind === "browser_evidence" && item.thumbnailDataUrl ? (
                                        <img
                                          src={item.thumbnailDataUrl}
                                          alt={item.title}
                                          className="browser-bridge-evidence-thumb"
                                        />
                                      ) : (
                                        <ActionIcon
                                          name={
                                            item.kind === "code_review_batch"
                                              ? "comment"
                                              : item.kind === "browser_evidence"
                                                ? "globe"
                                                : "terminal"
                                          }
                                        />
                                      )}
                                      <span className="agents-composer-attachment-title" title={item.title}>
                                        {item.title}
                                      </span>
                                      {item.redactedCount > 0 && (
                                        <span className="agents-composer-attachment-badge" data-tone="warn">
                                          {t("agentsWorkspace.attachments.redactedBadge", { count: item.redactedCount })}
                                        </span>
                                      )}
                                      {item.truncated && (
                                        <span className="agents-composer-attachment-badge">
                                          {t("agentsWorkspace.attachments.truncatedBadge")}
                                        </span>
                                      )}
                                    </div>
                                    <div className="agents-composer-quote-actions">
                                      <button
                                        type="button"
                                        className="agents-composer-quote-btn"
                                        aria-expanded={isExpanded}
                                        onClick={() => setExpandedAttachmentId((prev) => (prev === item.id ? null : item.id))}
                                      >
                                        {isExpanded ? t("navigation.collapse") : t("codeReview.preview")}
                                      </button>
                                      <button
                                        type="button"
                                        className="agents-composer-quote-remove"
                                        aria-label={t("agentsWorkspace.rosterClose")}
                                        onClick={() => {
                                          setAttachmentsBySession((prev) => ({
                                            ...prev,
                                            [activeSessionKey]: (prev[activeSessionKey] ?? []).filter((entry) => entry.id !== item.id),
                                          }));
                                          setExpandedAttachmentId((prev) => (prev === item.id ? null : prev));
                                        }}
                                      >
                                        <ActionIcon name="close" />
                                      </button>
                                    </div>
                                  </div>
                                  {isExpanded && (
                                    <div className="agents-composer-attachment-preview">
                                      <textarea
                                        className="agents-composer-attachment-editor"
                                        rows={6}
                                        value={item.excerpt}
                                        onChange={(event) => {
                                          const nextExcerpt = event.currentTarget.value;
                                          setAttachmentsBySession((prev) => ({
                                            ...prev,
                                            [activeSessionKey]: (prev[activeSessionKey] ?? []).map((entry) =>
                                              entry.id === item.id ? { ...entry, excerpt: nextExcerpt } : entry,
                                            ),
                                          }));
                                        }}
                                      />
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        );
                      })()}

                      {(() => {
                        const activeQuote = forwardedQuoteBySession[activeSessionKey] ?? null;
                        if (!activeQuote) return null;
                        const isPreviewOpen = quotePreviewSessionKey === activeSessionKey;
                        const excerpt = extractRosterSnippet(activeQuote.replyText, 72);
                        return (
                          <div className="agents-composer-quote-card" data-expanded={isPreviewOpen ? "true" : "false"}>
                            <div className="agents-composer-quote-bar">
                              <div className="agents-composer-quote-meta">
                                {activeQuote.sourcePortraitId && (
                                  <AgentAvatar portraitId={activeQuote.sourcePortraitId} size="xs" />
                                )}
                                <span className="agents-composer-quote-source">{activeQuote.sourceLabel}</span>
                                {excerpt && (
                                  <span className="agents-composer-quote-snippet">{excerpt}</span>
                                )}
                                <span className="agents-composer-quote-chars">
                                  {activeQuote.replyText.length.toLocaleString()}
                                </span>
                              </div>
                              <div className="agents-composer-quote-actions">
                                <button
                                  type="button"
                                  className="agents-composer-quote-btn"
                                  aria-expanded={isPreviewOpen}
                                  onClick={() => setQuotePreviewSessionKey((prev) => (prev === activeSessionKey ? null : activeSessionKey))}
                                >
                                  {isPreviewOpen ? t("navigation.collapse") : t("codeReview.preview")}
                                </button>
                                <button
                                  type="button"
                                  className="agents-composer-quote-remove"
                                  aria-label={t("agentsWorkspace.rosterClose")}
                                  title={t("agentsWorkspace.rosterClose")}
                                  onClick={() => {
                                    setForwardedQuoteBySession((prev) => {
                                      const next = { ...prev };
                                      delete next[activeSessionKey];
                                      return next;
                                    });
                                    setQuotePreviewSessionKey((prev) => (prev === activeSessionKey ? null : prev));
                                  }}
                                >
                                  <ActionIcon name="close" />
                                </button>
                              </div>
                            </div>
                            {isPreviewOpen && (
                              <div className="agents-composer-quote-preview">
                                <AgentContentCanvas
                                  text={activeQuote.replyText}
                                  onCopy={(text) => handleCopy(text, t("codeReview.copied"))}
                                  onOpenFilePath={codeNavigation ? handleOpenFilePath : undefined}
                                  knownTables={knownTables}
                                  onLocateTable={onLocateTable}
                                  onOpenSqlInQuery={onOpenSqlInQuery}
                                  onRunInTerminal={onRunInTerminal ? handleRunCommandInTerminal : undefined}
                                  worktreePath={activeWorktreePath}
                                  className="agents-chat-markdown agents-chat-user-markdown"
                                />
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      <textarea
                        ref={composerRef}
                        className="agents-chat-input"
                        rows={1}
                        value={activeDraft}
                        placeholder={mountedActiveTerminal
                          ? t("agentsWorkspace.progress.terminalDraftHint")
                          : t("agentsWorkspace.chatPlaceholder", { tool: NATIVE_TOOL_LABELS[activeTool] })}
                        title={mountedActiveTerminal ? t("agentsWorkspace.progress.terminalDraftHint") : undefined}
                        onChange={(e) => {
                          const value = e.currentTarget.value;
                          setDraftBySession((prev) => ({ ...prev, [activeSessionKey]: value }));
                        }}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === "Tab" && mentionCandidates.length > 0) {
                            e.preventDefault();
                            handleInsertMention(mentionCandidates[0]);
                            return;
                          }
                          if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
                            e.preventDefault();
                            const activeQuote = forwardedQuoteBySession[activeSessionKey] ?? null;
                            const hasAttachments = (attachmentsBySession[activeSessionKey]?.length ?? 0) > 0;
                            if ((activeDraft.trim() || activeQuote || hasAttachments) && !activeSessionLiveTurn && !mountedActiveTerminal && !remoteAiBlocked) {
                              const userMessage = activeQuote
                                ? buildForwardedQuotePrompt({
                                  instruction: activeDraft.trim() || t("agentsWorkspace.forwardPromptLead", {
                                    source: activeQuote.sourceLabel,
                                    branch: activeQuote.branchNote,
                                  }),
                                  sourceLabel: activeQuote.sourceLabel,
                                  branchNote: activeQuote.branchNote,
                                  replyText: activeQuote.replyText,
                                })
                                : (activeDraft.trim() || t("agentsWorkspace.attachments.defaultPromptLead"));
                              void executeStreamingTurn({
                                session: activeSession,
                                userMessage,
                                consumeComposerDraft: true,
                              });
                            }
                          }
                        }}
                      />

                      <div className="agents-chat-composer-footer">
                        <div className="agents-chat-composer-left">
                          <AgentCapabilityPicker
                            open={Boolean(activeWorktreePath) && viewMode === "chat" && capabilityPickerOpen}
                            onOpenChange={(nextOpen) => {
                              if (nextOpen) setEditingRole(null);
                              setCapabilityPickerOpen(nextOpen);
                            }}
                            resolved={activeRuntime}
                            workspaceDefaults={workspaceDefaults}
                            toolLabels={NATIVE_TOOL_LABELS}
                            nativeTools={nativeTools}
                            catalogs={modelCatalogs}
                            refreshingTool={refreshingModelTool}
                            onRefreshModels={(toolId) => void handleRefreshModelCatalog(toolId)}
                            onRedetectTools={() => void redetectTools()}
                            disabled={!canEditConversationRuntime}
                onChange={(update) => void handleChangeCapability(update)}
                            placement="up"
                          />
                          {isLeadActiveSession && (
                            <LeadModeMenuButton
                              value={orchestratorMode}
                              onChange={handleChangeOrchestratorMode}
                            />
                          )}
                          {activeWorktreePath && activeProject && activeProject.git !== "folder" && (
                            <button
                              type="button"
                              className="agents-composer-compare-trigger"
                              disabled={remoteAiBlocked}
                              title={t("agentsWorkspace.compare.launchTooltip")}
                              onClick={() => setCompareModalOpen(true)}
                            >
                              <ActionIcon name="git" />
                              <span>{t("agentsWorkspace.compare.launchButton")}</span>
                            </button>
                          )}
                          <BrowserPreviewPopoverButton
                            repoKey={repoKey}
                            worktreePath={activeWorktreePath}
                            enableBrowserMcp={enableBrowserMcp}
                            onEnableBrowserMcpChange={setEnableBrowserMcp}
                            browserMcpMode={browserMcpMode}
                            onBrowserMcpModeChange={setBrowserMcpModeOverride}
                            defaultProfileMode={browserBridgeSettings?.profileMode ?? "ephemeral"}
                            customBinaryPath={browserBridgeSettings?.customBinaryPath?.trim() || null}
                            onAttachEvidence={(item) => {
                              const converted: AgentDraftAttachment = {
                                id: `browser:${item.id}`,
                                kind: "browser_evidence",
                                title: item.detail ? `${item.label} · ${item.detail}` : item.label,
                                excerpt: item.markdown,
                                truncated: false,
                                redactedCount: 0,
                                thumbnailDataUrl: item.thumbnailDataUri ?? undefined,
                                meta: {
                                  detail: item.detail,
                                  capturedAt: new Date().toISOString(),
                                },
                              };
                              setAttachmentsBySession((prev) => ({
                                ...prev,
                                [activeSessionKey]: [...(prev[activeSessionKey] ?? []).filter((e) => e.id !== converted.id).slice(-7), converted],
                              }));
                              showToast(t("agentsWorkspace.browserBridge.evidenceAttached"), "ok");
                            }}
                          />
                          {remoteAiBlocked && (
                            <span className="agents-chat-sub-hint">
                              {remoteAiBlockMessage}
                            </span>
                          )}
                        </div>
                        <div className="agents-chat-composer-right">
                          {isLeadActiveSession && orchestratorMode !== "direct" && (
                            <AutonomySliderPopover
                              value={autonomyLevel}
                              onChange={handleChangeAutonomyLevel}
                            />
                          )}
                          {isLiveActiveSession && activeSessionLiveTurn ? (
                            <Button
                              type="button"
                              variant="danger"
                              size="small"
                              onClick={() => void stopLiveTurn(activeSessionLiveTurn.requestId)}
                            >
                              {t("agentsWorkspace.stopRun")}
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              variant="primary"
                              size="small"
                              disabled={
                                remoteAiBlocked
                                || Boolean(activeSessionLiveTurn || mountedActiveTerminal)
                                || (!activeDraft.trim()
                                  && !forwardedQuoteBySession[activeSessionKey]
                                  && (attachmentsBySession[activeSessionKey]?.length ?? 0) === 0)
                              }
                              onClick={() => {
                                const activeQuote = forwardedQuoteBySession[activeSessionKey] ?? null;
                                const userMessage = activeQuote
                                  ? buildForwardedQuotePrompt({
                                    instruction: activeDraft.trim() || t("agentsWorkspace.forwardPromptLead", {
                                      source: activeQuote.sourceLabel,
                                      branch: activeQuote.branchNote,
                                    }),
                                    sourceLabel: activeQuote.sourceLabel,
                                    branchNote: activeQuote.branchNote,
                                    replyText: activeQuote.replyText,
                                  })
                                  : (activeDraft.trim() || t("agentsWorkspace.attachments.defaultPromptLead"));
                                void executeStreamingTurn({
                                  session: activeSession,
                                  userMessage,
                                  consumeComposerDraft: true,
                                });
                              }}
                            >
                              {t("agentsWorkspace.sendMessage")}
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>
                    </div>
                  </div>
                </>}
              </div>

              {/* Embedded Live Terminal Mode (lazy-mounted & kept alive across Chat <-> Terminal and agent switches) */}
              {keptTerminals.map((entry) => {
                const isActiveTerminal = visible && viewMode === "terminal" && !terminalPreview && mountedActiveTerminal?.key === entry.key;
                return (
                  <AgentSessionTerminal
                    key={entry.key}
                    terminalApi={terminal}
                    tool={entry.tool}
                    cwd={entry.cwd}
                    visible={isActiveTerminal}
                    toolbar={terminalToolbar}
                    offlineMode={offlineMode}
                    remoteAiAllowed={remoteAiAllowed}
                    settings={terminalSettings}
                    colorMode={colorMode}
                    codeNavigation={codeNavigation}
                    providerSessionId={entry.localSessionId ? entry.providerId : providerSessionIdBySession[entry.sessionToolKey] ?? null}
                    nativeSession={entry.nativeSession}
                    localSessionId={entry.localSessionId}
                    runtime={entry.runtime}
                    pendingInject={injectBySession[entry.sessionKey] ?? null}
                    canInjectContext={Boolean(compiledContextPayload)}
                    onInjectContext={handleInjectIntoTerminal}
                    onStatusChange={(status) => {
                      if (status !== "starting") void queryClient.invalidateQueries({ queryKey: managedWorktreeHygieneKey });
                      if (status === "exited") {
                        setKeptTerminals(prev => prev.filter(current => current.key !== entry.key));
                        if (isActiveTerminal) switchViewMode("chat");
                      }
                    }}
                    onClose={() => {
                      void queryClient.invalidateQueries({ queryKey: managedWorktreeHygieneKey });
                      setKeptTerminals((prev) => prev.filter((current) => current.key !== entry.key));
                      if (
                        visibleRef.current
                        && viewModeRef.current === "terminal"
                        && repoKeyRef.current === entry.repoKey
                        && selectedSessionIdRef.current === entry.sessionId
                      ) {
                        switchViewMode("chat");
                        requestAnimationFrame(() => composerRef.current?.focus());
                      }
                    }}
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
            onResize={(width) => { writePanelWidth("nodalstudio:agents:dock-width", width); setDockWidth(width); }}
            onToggle={() => setContextDockOpen?.(false)}
          />
          <AgentRightInspector
            id={contextDockId ?? "agents-context-dock"}
            sessionSource={selectedLocalSession && <div className="agents-conversation-source">
              <strong>{selectedLocalSession.engine === "model_api" ? "API" : NATIVE_TOOL_LABELS[selectedLocalSession.engine]}
                {" · "}{t(`agentsWorkspace.sessions.source.${selectedLocalSession.source}`)}</strong>
              <small>{selectedLocalSession.worktreePath ?? t("agentsWorkspace.sessions.history")}</small>
              <div className="agents-conversation-actions">
                {selectedLocalSession.worktreePath && onOpenWorktreeChanges && <Button size="small" variant="ghost"
                  onClick={() => onOpenWorktreeChanges(selectedLocalSession.worktreePath!, "local")}>{t("agentsWorkspace.sessions.code")}</Button>}
                {terminal && !historicalOnly && selectedLocalSession.engine !== "model_api" && <Button size="small" variant="ghost"
                  disabled={remoteAiBlocked || !installedTools.includes(selectedLocalSession.engine)}
                  onClick={() => { switchViewMode("terminal"); void openInteractiveTerminal(); }}>{t("agentsWorkspace.sessions.terminal")}</Button>}
              </div>
            </div>}
            taskMission={useSessionList && activeProject && activeProject.git !== "folder" ? (
              <>{leadSession && <TaskMission key={repoKey} repoKey={repoKey} projectId={activeProject.id} projectRoot={sessionProjectRoot}
                worktrees={changesQuery.data?.git?.worktrees ?? []} runs={runs}
                sessionTaskId={selectedLocalSession?.taskId} onOpenChanges={onOpenWorktreeChanges}
                onOpenSession={session => selectConversation(session)}
                onStart={async (task) => {
                  const role = task.externalRef
                    ? effectiveSessions.find((item) => item.id === githubTaskSessionId(task.externalRef!)) ?? leadSession
                    : leadSession;
                  const conversation = await handleStartTaskConversation(task, role);
                  if (!conversation) throw new Error(t("taskEvidence.missingTree"));
                  if (!conversation.providerSessionId) {
                    const draftKey = `${repoKey}:session:${conversation.localSessionId}`;
                    setDraftBySession((prev) => ({ ...prev, [draftKey]: prev[draftKey] || taskGoalPrompt(task) }));
                  }
                  switchViewMode("chat");
                  setComposerFocusTick((tick) => tick + 1);
                }} />}
              {selectedLocalSession?.cwd && selectedLocalSession.worktreePath && selectedLocalSession.source !== "history"
                && selectedLocalSession.engine !== "model_api" && (!selectedLocalSession.taskId || selectedTask) && !remoteAiBlocked && (
                <TaskReviewHandoff key={selectedLocalSession.localSessionId}
                  repoKey={repoKey} title={selectedLocalSession.title} path={selectedLocalSession.worktreePath}
                  task={selectedTask ?? undefined}
                  sourceSummary={Array.from(localHistoryItems.values()).reverse().find(item => item.role === "assistant")?.text
                    ?? [...sessionRuns].reverse().find(run => run.responseText)?.responseText ?? ""}
                  engines={installedTools.filter((engine): engine is "codex" | "claude_code" =>
                    (engine === "codex" || engine === "claude_code") && engine !== selectedLocalSession.engine)}
                  onReview={async (task, engine, prompt) => {
                    if (!selectedLocalSession.taskId) {
                      await saveLocalAgentSession(sessionProjectRoot, {
                        ...selectedLocalSession, cwd: selectedLocalSession.cwd!, worktreePath: selectedLocalSession.worktreePath!,
                        engine: selectedLocalSession.engine, source: selectedLocalSession.source === "codex" ? "codex" : "nodal",
                        taskId: task.id, updatedAt: Date.now(),
                      });
                    }
                    let reviewer = effectiveSessions.find(role => role.presetKey === "reviewer" && !role.externalRef
                      && role.runtime?.cliSandbox === "plan_readonly"
                      && resolveEffectiveAgentRuntime(role, workspaceDefaults, defaultNativeTool).tool === engine);
                    if (!reviewer) {
                      reviewer = createSpecialistAgent({ repoKey, label: `${NATIVE_TOOL_LABELS[engine]} · ${t("taskEvidence.reviewer")}`,
                        presetKey: "reviewer", nativeTool: engine, runtime: { useWorkspaceDefault: false, cliSandbox: "plan_readonly" } });
                      await saveAgentRole(reviewer);
                    }
                    const conversation = await handleStartTaskConversation(task, reviewer);
                    if (!conversation) throw new Error(t("taskEvidence.missingTree"));
                    await executeStreamingTurn({ session: reviewer, conversation, boundTask: task, userMessage: prompt,
                      forceReadOnlySandbox: true, orchestratorModeOverride: "direct", reviewHandoff: true });
                  }} />
              )}</>
            ) : undefined}
            width={dockWidth}
            activeTab={inspectorTab}
            onActiveTabChange={setInspectorTab}
            snapshot={snapshot}
            logicalDbName={logicalDbName}
            savedViews={savedViews}
            allTables={allTables}
            filteredTables={filteredTables}
            tableFilter={tableFilter}
            onTableFilterChange={setTableFilter}
            sessions={effectiveSessions}
            toolLabels={NATIVE_TOOL_LABELS}
            activePlan={activePlan}
            delegations={missionDelegations}
            pendingPlanApproval={pendingPlanApproval}
            humanQuestions={humanQuestions}
            activeVerdict={activeVerdict}
            onOpenMissionReader={setMissionReader}
            onJumpToSession={(roleId) => handleSelectSession(roleId)}
            dbSelection={dbSelection}
            onDbSelectionChange={setDbSelection}
            onToggleViewId={toggleViewId}
            onToggleTableId={toggleTableId}
            onToggleOntologyId={toggleOntologyId}
            ontologyDefinitions={ontologyDefinitions}
            localContext={localContext}
            compiledDbCharCount={compiledDbContext.charCount}
            compiledDbTruncated={compiledDbContext.truncated}
            dbContextAllowed={dbContextAllowed}
            dbContextBlockedReason={dbContextBlockedReason}
            allowDynamicDbTools={allowDynamicDbTools}
            allowFullSchemaDbMcp={allowFullSchemaDbMcp}
            dbMcpAllowed={dbMcpAllowed}
            onAllowDynamicDbToolsChange={setAllowDynamicDbTools}
            onAllowFullSchemaDbMcpChange={setAllowFullSchemaDbMcp}
            projectName={projectName}
            worktreePath={selectedLocalSession?.worktreePath ?? activeSessionWorktreePath}
            branchName={sessionGitWorktree?.branch ?? selectedLocalSession?.branch ?? null}
            targetCommit={sessionGitWorktree?.head ?? (displayedWorktreePath === activeWorktreePath ? targetCommit : null)}
            changedFiles={displayedWorktreePath === activeWorktreePath ? changesQuery.data?.files ?? [] : []}
            includeChangedSummary={includeChangedSummary}
            onIncludeChangedSummaryChange={setIncludeChangedSummary}
            artifacts={sessionArtifacts}
            viewMode={viewMode}
            hasMountedContext={Boolean(compiledContextPayload)}
            onInjectIntoTerminal={mountedActiveTerminal && !isLiveActiveSession ? handleInjectIntoTerminal : undefined}
            onCopyContext={compiledContextPayload ? () => handleCopy(compiledContextPayload, t("codeReview.copied")) : undefined}
            onCopy={(text) => handleCopy(text, t("codeReview.copied"))}
            onOpenFilePath={codeNavigation ? handleOpenFilePath : undefined}
            onLocateTable={onLocateTable}
            onOpenTableInDatabase={onOpenTableInDatabase}
            onOpenSqlInQuery={onOpenSqlInQuery}
            onRunInTerminal={onRunInTerminal ? handleRunCommandInTerminal : undefined}
            onOpenDatabaseMode={onOpenDatabaseMode}
            onOpenCodeMode={onOpenCodeMode}
            onRefreshChanges={activeProject ? () => { void changesQuery.refetch(); } : undefined}
            managedWorktrees={worktreeItems}
            worktreeInspectRequest={pendingWorktreeInspect}
            onConsumeWorktreeInspect={onConsumeWorktreeInspect}
            worktreeActionPath={worktreeActionPath}
            onOpenWorktreeChanges={onOpenWorktreeChanges}
            onPreserveWorktreeHead={handlePreserveManagedWorktree}
            linkedAgentIds={effectiveSessions.map((session) => session.id)}
            onOpenLinkedWorktreeAgent={(id) => {
              if (!effectiveSessions.some((session) => session.id === id)) return;
              setSidebarOpen?.(true);
              setSidebarView("sessions");
              setRosterQuery("");
              switchViewMode("chat");
              handleSelectSession(id);
            }}
            worktreeBootstrapConfig={worktreeBootstrapQuery.data ?? null}
            behindCount={changesQuery.data?.git?.behind ?? 0}
            behindRef={changesQuery.data?.git?.upstream ?? changesQuery.data?.git?.mainRef ?? null}
            pullingBranch={pullingBranch}
            onPullLatestBranch={
              !offlineMode && activeProject && codeReview?.gitPull && changesQuery.data?.git?.canSyncRemote
                ? () => { void handlePullLatestBranch(); }
                : undefined
            }
            activeCompareRunCount={compareRuns.length}
            onOpenCompareBoard={compareRuns.length > 0 ? () => {
              setViewMode("chat");
              setActiveCompareRunId(compareRuns[0].id);
            } : undefined}
            onRefreshWorktreeHygiene={() => {
              void queryClient.invalidateQueries({ queryKey: managedWorktreeHygieneKey });
              void queryClient.invalidateQueries({ queryKey: managedWorktreeLinksKey });
              void worktreeBootstrapQuery.refetch();
            }}
            onCleanupManagedWorktree={(wtPath, force) => void handleCleanupManagedWorktree(wtPath, force)}
            onReviewChangesWithAgent={() => {
              switchViewMode("chat");
              insertPromptAndFocus(t("agentsWorkspace.quickPromptText.reviewBranch"));
            }}
          />
        </div>
      )}

      {rosterMenu && (
        <SchemaObjectMenu
          {...(rosterMenu.anchor
            ? { anchor: rosterMenu.anchor, align: "end" as const }
            : { x: rosterMenu.x, y: rosterMenu.y })}
          name={rosterMenu.role.label}
          showName={false}
          actions={buildRosterMenuActions(rosterMenu.role)}
          onClose={() => setRosterMenu(null)}
        />
      )}

      {createAgentMenuAnchor && installedTools.length > 0 && (
        <SchemaObjectMenu anchor={createAgentMenuAnchor} align="end" name={t("agentsWorkspace.addAgent")} showName={false}
          onClose={() => setCreateAgentMenuAnchor(null)}
          actions={installedTools.map(tool => ({
            label: NATIVE_TOOL_LABELS[tool], leading: <AgentEngineBrandIcon tool={tool} />,
            run: () => { setCreateAgentMenuAnchor(null); void handleQuickCreateAgent(tool).catch(err => showToast(parseAgentError(err).message, "error")); },
          }))} />
      )}

      {forwardMenu && (
        <SchemaObjectMenu
          anchor={forwardMenu.anchor}
          align="start"
          name={t("agentsWorkspace.forwardReply")}
          showName={false}
          actions={buildForwardMenuActions(forwardMenu.replyText)}
          onClose={() => setForwardMenu(null)}
        />
      )}
    </section>
  );
}
