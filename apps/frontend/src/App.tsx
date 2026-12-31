import { Button } from "./design-system/Button";
import { tableForChild } from "./components/schema-change-details";
import { useNumberShortcuts } from "./components/use-number-shortcuts";
import { useCompactInspector } from "./components/use-compact-inspector";
import { createHandoffInbox, type Receipt } from "./components/agents/agent-handoff";
import { tableNodeId } from "./graph/table-identity";
import { useOntologyDefinitions } from "./components/ontology/use-ontology-definitions";
import { codeReviewKeys } from "./components/code-view/code-review-query-keys";
import type { CodeViewAction } from "./platform/types";
import { createCodeReviewStore, useCodeReviewLayout } from "./components/code-view/code-review-store";
import { WORKSPACE_LEFT_WIDTH } from "./design-system/workspace-layout";
import { WorkspaceVisibleContext } from "./design-system/workspace-visibility";
import type { TerminalAgentHandoffPayload } from "./components/agents/agent-draft-attachments";
import type { TerminalCodeNavigation } from "./components/terminal/TerminalPane";
import { useTerminalSidebar } from "./components/terminal/terminal-sidebar";
import { useTerminalFocusBridge } from "./components/terminal/terminal-focus-bridge";
import type { TerminalOpenRequest } from "./components/terminal/terminal-types";
import { hasActiveKeyboardComposition, isKeyboardComposing, observeKeyboardComposition } from "./components/keyboard-composition";
import { performScopedSelectAll } from "./components/editor-selection";
import { DocsContext, type DocOffer, type DocTaskReturnTarget, type DocUpdate } from "./components/docs/handoff";
import type { Session as DocsSession } from "./components/docs/session";
import type { TaskSource } from "./platform/docs";
import type { AgentPromptRequest } from "./components/agents/AgentsWorkspace";
import {
  buildManagedWorktreeItems, managedWorktreeHygieneKey, managedWorktreeLinksKey,
  useManagedWorktreeHygiene, useManagedWorktreeLinks, type WorktreeInspectRequest,
} from "./components/agents/managed-worktree-items";
import { AGENT_RECORDS_CHANGED_EVENT } from "./components/code-view/agents/agent-storage";
import { GITHUB_MANAGED_WORKTREES_CHANGED_EVENT } from "./platform/github";
import { openPlatformExternalUrl } from "./platform/open-external-url";
import { useSystemFiles } from "./components/code-view/use-system-files";
import { resolveCodeProjectRepoKey, type CodeFileOpenRequest, type CodeReviewProject } from "./platform/code-review";
import { CodeDatabaseContext } from "./components/code-graph/code-database-session";
import { useCodeDatabaseReview } from "./components/code-graph/use-code-database-review";
import type { CodeGraphLocationTarget } from "./platform/code-graph";
import { findDocumentObject } from "./components/object-document-model";
import { ObjectDocument, ObjectDocumentProperties } from "./components/ObjectDocument";
import { I18nProvider, useI18n, useEventTranslator } from "./i18n";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { ModelViewNavigation } from "./components/ModelViewNavigation";
import { ConnectionPanel } from "./components/ConnectionPanel";
import { ConnectionEnvironmentBadge } from "./components/ConnectionEnvironmentBadge";
import { GlobalReadOnlyControl, GlobalReadOnlyUnlockDialog } from "./components/GlobalReadOnlyControl";
import { GlobalNote } from "./components/GlobalNote";
import { useGlobalNote } from "./components/use-global-note";
import { hasPendingCodeEdits } from "./components/code-view/code-edit-store";
import { ConfirmQuitShortcut } from "./components/ConfirmQuitShortcut";
import { InspectorPanel } from "./components/InspectorPanel";
import { BusinessExplorer } from "./components/BusinessExplorer";
import { Segmented } from "./components/Segmented";
import { announceNavigationFeedback, useNavigationReorder } from "./components/use-navigation-reorder";
import { NavigationReorderToast } from "./components/NavigationReorderToast";
import { TopbarModeContextMenu, TopbarModeStash, type TopbarModeContextMenuState, type TopbarStashDragState } from "./components/TopbarModeStash";
import {
  normalizeNavigationStash, readNavigationStash, restoreAllNavigationModes, restoreNavigationMode,
  stashNavigationMode, subscribeNavigationStash, undoNavigationStash,
} from "./platform/navigation-stash";
import { SchemaPreflightPanel } from "./components/SchemaPreflightPanel";
import { OperationFeedback } from "./components/OperationFeedback";
import { ActionIcon } from "./components/ActionIcon";
import { IconButton } from "./components/IconButton";
import { ConnectionFolderToolbarButton } from "./components/ConnectionFolderToolbarButton";
import type { ConnectionSyncErrorMessage } from "./components/connection-sync-messages";
import { useOperation } from "./components/use-operation";
import { resolveCapability } from "./platform/capabilities";
import { SchemaCanvas, type CanvasLocateRequest } from "./components/SchemaCanvas";
import { ChangesEmptyState } from "./components/ChangesEmptyState";
import { ComparisonSnapshotSummary, SchemaChangesPanel } from "./components/SchemaChangesPanel";
import { SchemaChangesDiagram } from "./components/SchemaChangesDiagram";
import { SchemaTree } from "./components/SchemaTree";
import { useTableRowCounts } from "./components/use-table-row-counts";
import { DEFAULT_ROW_PANEL_WIDTH, clearTableDataPreferences, readRowPanelWidth, saveRowPanelWidth } from "./platform/table-data-preferences";
import { TableDdlDialog } from "./components/TableDdlDialog";
import { EmptyState } from "./design-system/EmptyState";
import { DatabaseExportDialog, type DatabaseExportTarget } from "./components/DatabaseExportDialog";
import { DatabaseWorkbench } from "./components/database/DatabaseWorkbench";
import { DatabaseIdentifiers } from "./components/database/DatabaseIdentifiers";
import { MySqlEventConfirmDialog } from "./components/database/MySqlEventDesigner";
import { buildMySqlEventDdlInput } from "./components/database/mysql-event-sql";
import { RoutineConfirmDialog } from "./components/database/RoutineDesigner";
import { buildRoutineDdlInput, deriveRoutineIdentityArguments } from "./components/database/routine-sql";
import { ViewConfirmDialog } from "./components/database/ViewDesigner";
import { buildViewDdlInput } from "./components/database/view-sql";
import { createDatabaseWorkbenchStore, useDatabaseWorkbenchStore } from "./components/database/database-workbench-store";
import { StructureTools } from "./components/StructureTools";
import { HeaderSidebarToggle, SidebarRail } from "./components/SidebarRail";
import { useSystemAccent } from "./design-system/system-accent";
import type { SettingsCategory, SettingsLeaveRequest } from "./components/SettingsPage";
import { CommandPalette, type AppCommand } from "./components/CommandPalette";
import { CODE_SHORTCUTS, codeShortcutEvent, databaseNewSqlShortcut, formatCommandShortcut, GLOBAL_NOTE_SHORTCUT, matchesCodeShortcut, matchesDatabaseNewSqlShortcut, QUERY_SAVE_SHORTCUT, shortcutBindingId, tabCycleBracketDirection, tabIndexShortcutDigit, terminalNewTabShortcut, usesAppleKeyboard, WORKSPACE_SHORTCUTS, type CodeShortcut } from "./components/command-shortcuts";
import type { QueryDraftSeed } from "./components/query/QueryDraftPanel";
import { tablePreviewSql } from "./components/query/query-format";
import { clearQuerySessions, clearQuerySessionsForSource, loadQuerySession, queryWorkspaceKey, saveQuerySession } from "./components/query/query-state";
import { effectiveConnectionSafety, isSavedConnection, isServerConnection, propagateServerSafetyToChildren } from "./platform/database-server";
import { clearSavedQueries, deleteNamedQuery, listSavedQueries, saveNamedQuery, useSavedQueries, type SavedQuery } from "./components/query/saved-queries";
import { extractSavedQueryAssetLinks, mergeAssetLinks } from "./graph/asset-links";
import type { SchemaSearchResult, SearchContext } from "./graph/schema-search";
import { GlobalSearch } from "./components/GlobalSearch";
import { useCodeTableLinks } from "./platform/code-table-links";
import { databaseAdaptation, discardPendingAdaptation, listenForSqlAdaptation, LocalAdaptationEnabled, recordAdaptation } from "./platform/local-adaptation";
import {
  LocalSemanticEnabled,
  notifySemanticStatusChanged,
  resetSemanticSyncState,
  syncSemanticIndex,
  useSemanticStatusRevision,
} from "./platform/local-semantic";
import { clearWorkingSet, recordWorkingTable, useWorkingSetTables, WorkingSetBridgeContext } from "./platform/working-set";
import { normalizeSearchText, objectId as searchTableId, snapshotSearchIndex } from "./graph/snapshot-search-index";
import { PersonalAliasDialog } from "./components/PersonalAliasDialog";
import { aliasQueryKey, deletePersonalAlias, savePersonalAlias, SearchAliasesContext, matchingPersonalAliases, usePersonalAliases, type PersonalAlias, type SavePersonalAlias } from "./platform/search-aliases";
import { formatTableId } from "./components/agents/agent-db-context";
import { listLocalAgentSessions, type LocalAgentSession } from "./platform/local-agent-sessions";
import { isUntitledConversation } from "./components/agents/use-project-conversations";
import { saveStoredOrchestrationByRepo } from "./components/agents/agent-orchestration";
import { createSchemaSearchStore, DeferredSearchQuery } from "./components/schema-search-store";
import { createAgentPresenceStore, useAgentPresence } from "./components/agents/agent-presence-store";
import { TopbarAgentHub, type TopbarAgentContextChip } from "./components/agents/TopbarAgentHub";
import { domainMembershipAddition } from "./graph/table-selection";
import { collectModelTableChanges, modelTableKey } from "./graph/model-table-changes";
import { getPlatform } from "./platform";
import { schemaDdlTarget, schemaDdlTargetKey, type SchemaDdlTarget } from "./platform/schema-ddl";
import { sqliteTableSourceKey } from "./platform/sqlite-table";
import { ontologyDefinitionsKey, requiresNewerMySqlForOntology, type ConfirmedDefinition } from "./platform/ontology-types";
import type {
  AppSettings,
  CaptureSnapshotResult,
  DataSourceProfile,
  DataSourceSettings,
  DatabaseSnapshot,
  EffectiveSettings,
  MySqlEventAction,
  RoutineDdlAction,
  SavedView,
  SchemaChangeSet,
  SemanticBundle,
  SaveAnnotationInput,
  SaveLogicalRelationshipInput,
  TableDefinition,
  ViewDdlAction,
  ObjectKey,
} from "./platform";
import { defaultEffectiveSettings } from "./platform";
import { migrateLegacySettings } from "./settings-migration";
import { hydrateWorkspaceRecordsFromSqlite, rehydrateWorkspaceRecordsFromSqlite, resetWorkspaceStorage } from "./platform/workspace-records";
import { useAvailableUpdate } from "./components/settings/use-available-update";
import { UpdateBanner } from "./components/settings/UpdateBanner";
import { isQuietHours, useUpgradeCelebration } from "./components/settings/use-upgrade-celebration";
import { UpgradeCelebrationNotice } from "./components/settings/UpgradeCelebrationNotice";
import type { FailedCheck } from "./components/agents/task-acceptance";
import { ActiveTaskProvider } from "./components/github/ActiveTaskContext";
import { ActiveTaskBar } from "./components/github/ActiveTaskBar";
import { GitHubSyncCoordinator } from "./components/github/GitHubSyncCoordinator";
import type { ParsedGitHubUrl } from "./components/github/github-url";
import type { AgentTaskRecord } from "./components/code-view/agents/agent-types";
import type { PipelineDraftPrProof } from "./platform/agent-pipeline";
import "./components/github/github.css";

const platform = getPlatform();

async function loadAgentDatabaseContext(sourceId: string) {
  const [[snapshotId], effective] = await Promise.all([
    platform.listRecentSnapshotIds(sourceId),
    platform.getSettings(sourceId),
  ]);
  const snapshot = snapshotId ? await platform.getSnapshot(snapshotId)
    : (await platform.capturePostgresSnapshot(sourceId, "manual")).snapshot;
  if (snapshot.sourceId !== sourceId) throw new Error("Database snapshot source mismatch");
  const [semantics, ontologyDefinitions] = await Promise.all([
    platform.getSemantics(sourceId),
    requiresNewerMySqlForOntology(snapshot.database) ? [] : platform.listOntology({ sourceId, snapshotId: snapshot.id }),
  ]);
  const dynamicAllowed = !effective.app.privacy.offlineMode && effective.remoteAiAllowed !== false
    && effective.project?.allowRemoteAi !== false;
  return {
    snapshot, semantics, ontologyDefinitions, dynamicAllowed,
    contextScope: effective.source?.ai.contextScope,
    staticAllowed: dynamicAllowed && (!effective.source || (effective.source.ai.enabled && effective.source.ai.provider !== "offline")),
  };
}

const SettingsPage = lazy(() => import("./components/SettingsPage").then((module) => ({ default: module.SettingsPage })));
const ModelReviewExample = lazy(() => import("./components/change-review/ModelReviewExample").then(module => ({ default: module.ModelReviewExample })));
const ChangeReviewWorkspace = lazy(() => import("./components/change-review/ChangeReviewWorkspace").then((module) => ({ default: module.ChangeReviewWorkspace })));
const OntologyWorkspace = lazy(() => import("./components/ontology/OntologyWorkspace").then((module) => ({ default: module.OntologyWorkspace })));
const CodeReviewWorkspace = lazy(() => import("./components/code-view/CodeReviewWorkspace").then((module) => ({ default: module.CodeReviewWorkspace })));
const DocsWorkspace = lazy(() => import("./components/docs/DocsWorkspace"));
const TerminalWorkspace = lazy(() => import("./components/terminal/TerminalWorkspace").then((module) => ({ default: module.TerminalWorkspace })));
const TerminalQuickDrawer = lazy(() => import("./components/terminal/TerminalQuickDrawer").then((module) => ({ default: module.TerminalQuickDrawer })));
const AgentsWorkspace = lazy(() => import("./components/agents/AgentsWorkspace").then((module) => ({ default: module.AgentsWorkspace })));
const DdlImportPanel = lazy(() => import("./components/DdlImportPanel").then((module) => ({ default: module.DdlImportPanel })));

type ViewMode = "docs" | "explore" | "database" | "changes" | "code" | "terminal" | "agents";
type ModelMode = Extract<ViewMode, "explore" | "changes">;
type StructureWorkspace = "explore" | "database";
type RelationshipSearch = { snapshot: DatabaseSnapshot; mode: ModelMode | "database"; table: TableDefinition; question: string; privateAliases?: readonly PersonalAlias[] };
type AppNotice = { id: string; title: string; message: string; createdAt: string; settingsCategory?: SettingsCategory };

function noticeReason(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

type PanelPreference = {
  expanded: boolean;
  width: number;
};

const LEFT_PANEL_DEFAULT: PanelPreference = { expanded: true, width: WORKSPACE_LEFT_WIDTH };
const RIGHT_PANEL_DEFAULT: PanelPreference = { expanded: false, width: 280 };
const LEFT_PANEL_LIMITS = { min: 220, max: 480 };
const RIGHT_PANEL_LIMITS = { min: 240, max: 520 };

type PersistedWorkspaceMode = "docs" | "code" | "agents" | "terminal" | "explore" | "database";
const LAST_WORKSPACE_MODE_KEY = "nodalstudio:last-workspace-mode";

function parsePersistedWorkspaceMode(raw?: string | null): PersistedWorkspaceMode | undefined {
  if (raw === "docs" || raw === "code" || raw === "agents" || raw === "terminal" || raw === "explore" || raw === "database") return raw;
  if (raw === "query") return "database";
  if (raw === "changes" || raw === "history") return "explore";
  return undefined;
}

function readSavedWorkspaceMode(): PersistedWorkspaceMode | undefined {
  try {
    return parsePersistedWorkspaceMode(localStorage.getItem(LAST_WORKSPACE_MODE_KEY));
  } catch {
    return undefined;
  }
}

function writeSavedWorkspaceMode(next: PersistedWorkspaceMode) {
  try {
    localStorage.setItem(LAST_WORKSPACE_MODE_KEY, next);
  } catch {
    /* Optional navigation preference; app settings persistence is authoritative. */
  }
}

const emptySemantics: SemanticBundle = {
  annotations: [],
  orphanedAnnotations: [],
  domainGroups: [],
  savedViews: [],
  layout: null,
  logicalRelationships: [],
  ignoredRelationshipInferences: [],
};

export function App() {
  useSystemAccent();
  const appleKeyboard = usesAppleKeyboard();
  const macosTitlebarOverlay = appleKeyboard && platform.onWindowFullscreenChange !== undefined;
  useLayoutEffect(() => {
    if (!macosTitlebarOverlay || !platform.onWindowFullscreenChange) return;
    const root = document.documentElement;
    root.dataset.macosTitlebar = "overlay";
    let active = true;
    let unlisten: (() => void) | undefined;
    void platform.onWindowFullscreenChange((fullscreen) => {
      if (!active) return;
      if (fullscreen) root.dataset.macosFullscreen = "true";
      else delete root.dataset.macosFullscreen;
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch(() => {});
    return () => {
      active = false;
      unlisten?.();
      delete root.dataset.macosTitlebar;
      delete root.dataset.macosFullscreen;
    };
  }, [macosTitlebarOverlay]);
  const queryClient = useQueryClient();
  const [snapshot, setSnapshot] = useState<DatabaseSnapshot>();
  const [historyPreview, setHistoryPreview] = useState(false);
  const [localSourceId, setLocalSourceId] = useState<string>();
  const previousTableAccess = useRef<{ sourceId: string; key: string; time: number }>(undefined);
  const [aliasDialog, setAliasDialog] = useState<{ snapshot: DatabaseSnapshot; term?: string; table?: TableDefinition }>();
  const latestWorkspace = useRef<{ snapshot: DatabaseSnapshot; view?: SavedView } | undefined>(undefined);
  const [changeSet, setChangeSet] = useState<SchemaChangeSet>();
  const [explicitMode, setMode] = useState<ViewMode | undefined>(undefined);
  const [lastModelMode, setLastModelMode] = useState<ModelMode>("explore");
  const [modelSubView, setModelSubView] = useState<"er" | "ontology">("er");
  const [workbenchStore] = useState(createDatabaseWorkbenchStore);
  const [preflightOpen, restorePreflightOpen] = useState(false);
  const [preflightMounted, setPreflightMounted] = useState(false);
  const [preflightDetailsExpanded, setPreflightDetailsExpanded] = useState(true);
  const [preflightDetailHost, setPreflightDetailHost] = useState<HTMLDivElement | null>(null);
  const setPreflightOpen = useCallback((open: boolean) => { if (open) { setPreflightMounted(true); setModelSubView("er"); setMode("explore"); } restorePreflightOpen(open); }, []);
  const [ddlPreviewOpen, setDdlActive] = useState(false);
  const [ddlMounted, setDdlMounted] = useState(false);
  const ddlTrigger = useRef<HTMLElement | null>(null);
  const setDdlPreviewOpen = (open: boolean, trigger = document.activeElement) => {
    if (open) { ddlTrigger.current = trigger instanceof HTMLElement ? trigger : null; setDdlMounted(true); }
    setDdlActive(open);
    if (!open) requestAnimationFrame(() => { if (ddlTrigger.current?.isConnected) ddlTrigger.current.focus(); });
  };
  const ddlHost = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ddlMounted) return;
    const topbar = document.querySelector<HTMLElement>(".app-shell > .topbar");
    const banners = document.querySelector<HTMLElement>(".app-shell > .app-shell-banners");
    if ((!topbar && !banners) || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const topOffset = Math.max(
        topbar ? topbar.offsetTop + topbar.offsetHeight : 0,
        banners ? banners.offsetTop + banners.offsetHeight : 0,
      );
      ddlHost.current?.style.setProperty("--ddl-workspace-top", `${topOffset}px`);
    };
    const observer = new ResizeObserver(update);
    if (topbar) observer.observe(topbar);
    if (banners) observer.observe(banners);
    update();
    return () => observer.disconnect();
  }, [ddlMounted, ddlPreviewOpen]);
  const [reviewView, setReviewView] = useState<"review" | "history">("review");
  const [visibleTableCount, setVisibleTableCount] = useState<number>();
  const [reviewReturn, setReviewReturn] = useState<{ snapshot: DatabaseSnapshot; view: SavedView | undefined; expanded: boolean }>();
  const [exampleOpen, setExampleOpen] = useState(false);
  const [modelConnectionRequest, setModelConnectionRequest] = useState<(() => void) | null>(null);
  const [reviewEntryView, setReviewEntryView] = useState<"impact" | "structure">("impact");
  const [reviewRefresh, setReviewRefresh] = useState(0);
  const [ontologySelection, setOntologySelection] = useState<{ sourceId: string; id: string }>();
  const [ontologyReviewSelection, setOntologyReviewSelection] = useState<{ sourceId: string; id: string }>();
  const [changesView, setChangesView] = useState<"list" | "diagram">("list");
  const [modelSearchStore] = useState(createSchemaSearchStore);
  const [databaseSearchStore] = useState(createSchemaSearchStore);
  const [agentPresenceStore, setAgentPresenceStore] = useState(createAgentPresenceStore);
  const [agentResetVersion, setAgentResetVersion] = useState(0);
  const { setQuery: setModelQuery } = modelSearchStore.getState();
  const closeSchemaSearch = useCallback(() => {
    modelSearchStore.getState().setOpen(false);
    databaseSearchStore.getState().setOpen(false);
  }, [modelSearchStore, databaseSearchStore]);
  const [relationshipSearches, setRelationshipSearches] = useState<Partial<Record<StructureWorkspace, RelationshipSearch>>>({});
  const clearRelationshipSearch = useCallback((workspace: StructureWorkspace) => {
    setRelationshipSearches((current) => current[workspace] ? { ...current, [workspace]: undefined } : current);
  }, []);
  const [explainRequest, setExplainRequest] = useState(0);
  const [objectDocument, setObjectDocument] = useState<{ snapshot: DatabaseSnapshot; key: ObjectKey }>();
  const [selectedTable, setSelectedTable] = useState<TableDefinition>();
  const [columnFocus, setColumnFocus] = useState<{ snapshot: DatabaseSnapshot | undefined; table: TableDefinition; name: string }>();
  const [semanticsSettledSnapshot, setSemanticsSettledSnapshot] = useState<DatabaseSnapshot>();
  const [initializingDatabaseSnapshot, setInitializingDatabaseSnapshot] = useState<DatabaseSnapshot>();
  if (initializingDatabaseSnapshot && (initializingDatabaseSnapshot !== snapshot || semanticsSettledSnapshot === snapshot)) {
    setInitializingDatabaseSnapshot(undefined);
  }
  const [locateRequest, setLocateRequest] = useState<CanvasLocateRequest>();
  const locateRevision = useRef(0);
  const finishLocate = useCallback((request: CanvasLocateRequest) => setLocateRequest((current) => current === request ? undefined : current), []);
  const [semantics, setSemantics] = useState<SemanticBundle>(emptySemantics);
  const [semanticsSnapshot, setSemanticsSnapshot] = useState<DatabaseSnapshot>();
  // Every entry point shares one source/snapshot session and response sequence.
  // A -> B -> A is a new session even when the same snapshot object is reused.
  const semanticSession = useMemo(() => ({ snapshot }), [snapshot]);
  const activeSemanticSession = useRef<typeof semanticSession | undefined>(semanticSession);
  const semanticRequest = useRef(0);
  useLayoutEffect(() => {
    activeSemanticSession.current = semanticSession;
    return () => { activeSemanticSession.current = undefined; };
  }, [semanticSession]);
  const changeSemantics = useCallback((bundle: SemanticBundle) => {
    if (activeSemanticSession.current === semanticSession) {
      setSemantics((current) => ({ ...current, domainGroups: bundle.domainGroups, savedViews: bundle.savedViews }));
    }
  }, [semanticSession]);
  const [savedView, setSavedView] = useState<SavedView>();
  const applyView = useCallback((view: SavedView | undefined) => {
    if (activeSemanticSession.current !== semanticSession || (view && view.sourceId !== snapshot?.sourceId)) return;
    setSavedView(view); setModelQuery(""); setLocateRequest(undefined);
    if (snapshot) { try { if (view && !view.id.startsWith("domain:")) localStorage.setItem(`nodalstudio:last-view:${snapshot.sourceId}`, view.id); else localStorage.removeItem(`nodalstudio:last-view:${snapshot.sourceId}`); } catch { /* Optional navigation preference; layout persistence is authoritative. */ } }
  }, [semanticSession, setModelQuery, snapshot]);
  const refreshOperation = useOperation(snapshot?.sourceId ?? "no-source");
  const [refreshReviewTarget, setRefreshReviewTarget] = useState<string>();
  const [connectedSource, setConnectedSource] = useState<string>();
  const runRefresh = refreshOperation.run;
  const refreshState = refreshOperation.busy ? "refreshing" : refreshOperation.state?.phase === "error" ? "error" : "idle";
  const [leftPanel, setLeftPanel] = useState(LEFT_PANEL_DEFAULT);
  const [codeLayoutStore] = useState(createCodeReviewStore);
  const [codeSidebarExpanded, setCodeSidebarExpanded] = useState(true);
  const codeSidebarId = useId();
  const [codeOutlineExpanded, setCodeOutlineExpanded] = useState(false);
  const codeOutlineId = useId();
  const [terminalSidebarExpanded, setTerminalSidebarExpanded, changeTerminalSidebarMode] = useTerminalSidebar();
  const terminalSidebarId = useId();
  const [terminalDetailsExpanded, setTerminalDetailsExpanded] = useState(false);
  const terminalDetailsId = useId();
  const [agentsSidebarExpanded, setAgentsSidebarExpanded] = useState(true);
  const agentsSidebarId = useId();
  const [agentsWorkflowDrawerOpen, setAgentsWorkflowDrawerOpen] = useState(false);
  const agentsWorkflowDrawerId = useId();
  const [databaseIdentifiersPanel, setDatabaseIdentifiersPanel] = useState<PanelPreference>({ expanded: false, width: 320 });
  const databaseIdentifiersId = useId();
  const [codeMounted, setCodeMounted] = useState(false);
  const [modelMounted, setModelMounted] = useState(false);
  const [databaseVisited, setDatabaseVisited] = useState(false);
  const [docsMounted, setDocsMounted] = useState(false);
  const [docsSidebar, setDocsSidebar] = useState(true);
  const docsSidebarId = useId();
  const docsQuit = useRef<() => Promise<boolean>>(() => Promise.resolve(true));
  const [docsReview, setDocsReview] = useState<{ projectId: string }>();
  const [docsSession, registerDocs] = useState<DocsSession>();
  const [docOffer, setDocOffer] = useState<DocOffer>();
  const [locateDoc, setLocateDoc] = useState<TaskSource>();
  const [docsReturnTask, setDocsReturnTask] = useState<DocTaskReturnTarget>();
  const [docsReply, setDocsReply] = useState<{ text: string; update?: DocUpdate }>();
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [agentsMounted, setAgentsMounted] = useState(false);
  const [terminalOpenRequest, setTerminalOpenRequest] = useState<TerminalOpenRequest | undefined>(undefined);
  const [agentInbox] = useState(createHandoffInbox);
  const [agentPromptRequest, setAgentPromptRequest] = useState<AgentPromptRequest>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [auditFailure, setAuditFailure] = useState<string>();
  useEffect(() => {
    if (!receipt || receipt.state === "rejected" || receipt.state === "failed" || receipt.state === "uncertain") return;
    const timer = window.setTimeout(() => setReceipt(undefined), 4500);
    return () => window.clearTimeout(timer);
  }, [receipt]);
  const [codeFileOpenRequest, setCodeFileOpenRequest] = useState<CodeFileOpenRequest>();
  const terminalRequestSeq = useRef(0);
  const leftSidebarToggle = useRef<HTMLButtonElement>(null);
  const rightSidebarToggle = useRef<HTMLButtonElement>(null);
  const [rightPanel, restoreRightPanel] = useState(RIGHT_PANEL_DEFAULT);
  const rightPanelInteracted = useRef(false);
  const setRightPanel = useCallback((update: PanelPreference | ((current: PanelPreference) => PanelPreference)) => {
    rightPanelInteracted.current = true;
    restoreRightPanel(update);
  }, []);
  const [modelChangeRequest, setModelChangeRequest] = useState(0);
  const [settings, setSettings] = useState<EffectiveSettings>(() => defaultEffectiveSettings());
  const i18n = useI18n(settings.app.general.language);
  const { t } = i18n;
  const translate = useEventTranslator(t);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [settingsAvailable, setSettingsAvailable] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsCategory, setSettingsCategory] = useState<SettingsCategory>("general");
  const settingsLeave = useRef<SettingsLeaveRequest>(null);
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    if (window.location.hash.startsWith("#/settings/")) {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    }
  }, []);
  const leaveSettings = useCallback((onLeave: () => void) => {
    const leave = () => { closeSettings(); onLeave(); };
    if (settingsLeave.current) settingsLeave.current(leave);
    else leave();
  }, [closeSettings]);
  const [dataSources, setDataSources] = useState<DataSourceProfile[]>([]);
  const [databaseCreate, setDatabaseCreate] = useState<"default" | "sqlite">();
  const finishDatabaseCreate = useCallback(() => setDatabaseCreate(undefined), []);
  const [agentConnectionRequest, setAgentConnectionRequest] = useState<((createdSourceId?: string) => void) | null>(null);
  const [createdAgentDatabase, setCreatedAgentDatabase] = useState<{ sourceId: string; nonce: number } | null>(null);
  const createdAgentDatabaseNonce = useRef(0);
  const [openAgentConversation, setOpenAgentConversation] = useState<{ session: LocalAgentSession; nonce: number } | null>(null);
  const openAgentConversationNonce = useRef(0);
  const [openAgentTaskRequest, setOpenAgentTaskRequest] = useState<{
    repoKey: string;
    taskId: string;
    revision: number;
    title?: string;
    nonce: number;
  } | null>(null);
  const openAgentTaskNonce = useRef(0);
  const agentDatabaseChoices = useMemo(() => dataSources
    .filter((source) => !isServerConnection(source) && !source.connectionSync?.pending
      && (!source.serverSourceId || dataSources.some((server) => server.id === source.serverSourceId && !server.connectionSync?.pending)))
    .map((source) => ({ value: source.id, label: source.displayName,
      detail: source.databaseType === "sqlite" ? "SQLite" : source.databaseType === "mySql" ? "MySQL" : "PostgreSQL" })), [dataSources]);
  const [activeConnectionId, setActiveConnectionId] = useState<string>();
  const [sourcesRevision, setSourcesRevision] = useState(0);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [savedNotices, setNotices] = useState<AppNotice[]>([]);
  const [noticesOpen, setNoticesOpen] = useState(false);
  const [dismissedUpdate, setDismissedUpdate] = useState<string>();
  const notificationsButton = useRef<HTMLButtonElement>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const commandPaletteTrigger = useRef<Element | null>(null);
  const openCommandPalette = useCallback(() => {
    commandPaletteTrigger.current = document.activeElement;
    closeSchemaSearch();
    setToolsOpen(false);
    setNoticesOpen(false);
    setCommandPaletteOpen(true);
  }, [closeSchemaSearch]);
  const [queryDraftSeed, setQueryDraftSeed] = useState<QueryDraftSeed>();
  const [savedQueryCatalog, setSavedQueryCatalog] = useState<{ sourceId: string; queries: SavedQuery[] }>();
  const [rowPanelWidth, setRowPanelWidth] = useState(readRowPanelWidth);
  const resizeRowPanel = useCallback((width: number) => {
    setRowPanelWidth(width);
    saveRowPanelWidth(width);
  }, []);
  const [databaseExport, setDatabaseExport] = useState<{ snapshot: DatabaseSnapshot; target: DatabaseExportTarget; workspace: StructureWorkspace }>();
  const [tableDdlTarget, setTableDdlTarget] = useState<{ sourceId: string; table: TableDefinition }>();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const codeSearchAnchor = useRef<HTMLButtonElement>(null);
  const autoConnectAttempted = useRef(false);
  const startupRevision = useRef(0);
  const beginSourceOpen = useCallback(() => { startupRevision.current += 1; autoConnectAttempted.current = true; }, []);
  useEffect(() => () => { startupRevision.current += 1; }, []);
  const notifiedUpdate = useRef<string | undefined>(undefined);
  const runtime = useQuery({
    queryKey: ["runtime-info"],
    queryFn: () => platform.getRuntimeInfo(),
    networkMode: "always",
  });
  const startupModeReady = settingsLoaded && runtime.data?.kind === "desktop";
  const hasHashDeepLink = Boolean(window.location.hash && window.location.hash !== "#" && window.location.hash !== "#/");
  const initialWorkspaceMode: ViewMode = (() => {
    if (!startupModeReady || hasHashDeepLink) return "explore";
    const desktopHasCode = Boolean(platform.codeReview);
    const desktopHasTerminal = Boolean(platform.terminal && runtime.data?.terminalAvailable);
    const preferred = readSavedWorkspaceMode() ?? parsePersistedWorkspaceMode(settings.app.general.lastViewMode) ?? "code";
    if (preferred === "code") return desktopHasCode ? "code" : "explore";
    if (preferred === "terminal") return desktopHasTerminal ? "terminal" : (desktopHasCode ? "code" : "explore");
    return preferred;
  })();
  const mode: ViewMode = explicitMode ?? initialWorkspaceMode;
  const viewMode = mode === "changes" ? "explore" : mode;
  const modelVisible = mode === "explore" || mode === "changes";
  const modelMode = modelVisible ? mode : lastModelMode;
  const databaseVisible = mode === "database";
  const searchStore = databaseVisible ? databaseSearchStore : modelSearchStore;
  // The resolved mode also covers startup restoration and navigation initiated by a workspace.
  if (modelVisible && snapshot && !modelMounted) setModelMounted(true);
  const reviewing = modelMode === "changes" && reviewView === "review";
  const returning = reviewReturn && reviewReturn.snapshot === snapshot && !historyPreview;
  if (reviewReturn && !returning) setReviewReturn(undefined);
  if (exampleOpen && snapshot) setExampleOpen(false);
  if (mode !== "explore" && modelConnectionRequest) setModelConnectionRequest(null);
  if (modelMode !== lastModelMode) setLastModelMode(modelMode);
  if (databaseVisible && !databaseVisited) setDatabaseVisited(true);
  if (mode !== "database" && databaseCreate) setDatabaseCreate(undefined);
  if (mode !== "database" && agentConnectionRequest) setAgentConnectionRequest(null);
  const globalNote = useGlobalNote(runtime.data?.kind === "desktop");
  const connectionFolder = useQuery({
    queryKey: ["connection-folder-status"],
    queryFn: () => platform.getConnectionFolderStatus(),
    enabled: runtime.data?.kind === "desktop",
    // Hidden windows already pause polling; an unfocused but visible window polls slowly.
    refetchInterval: () => document.hasFocus() ? 5_000 : 30_000,
    retry: false,
  });
  const [connectionFolderMergeError, setConnectionFolderMergeError] = useState<ConnectionSyncErrorMessage>();
  const notifiedConnectionFolder = useRef<string | null>(null);
  const notices = connectionFolder.data?.pendingId
    ? savedNotices
    : savedNotices.filter(({ id }) => id !== "connection-folder-update");
  const updateCheckAllowed = settingsAvailable && runtime.data?.kind === "desktop"
    && runtime.data.distribution !== "macAppStore" && !settings.app.privacy.offlineMode
    && !settings.managed.some(({ path }) => path === "updates.automaticChecks" || path === "updates");
  const { availableVersion: availableUpdate, checkForUpdates } = useAvailableUpdate(platform, updateCheckAllowed, settings.app.updates);
  const availableUpdateLabel = availableUpdate ? t("updates.toolbarAvailable", { version: availableUpdate }) : undefined;
  const updateNotificationsEnabled = settings.app.notifications.updateAvailable && !isQuietHours(settings.app.notifications);
  const celebrationObscured = settingsOpen || commandPaletteOpen || noticesOpen || toolsOpen || ddlPreviewOpen || globalNote.fullscreen;
  const { celebration, dismiss: dismissCelebration } = useUpgradeCelebration(platform, runtime.data,
    settingsAvailable && !celebrationObscured, settings.app.notifications);
  const showUpdateBanner = Boolean(availableUpdate && updateNotificationsEnabled && dismissedUpdate !== availableUpdate
    && !settingsOpen && !celebration);
  const recentSnapshots = useQuery({
    queryKey: ["recent-snapshot-ids", snapshot?.sourceId, snapshot?.id],
    queryFn: () => platform.listRecentSnapshotIds(snapshot!.sourceId),
    networkMode: "always",
    enabled: runtime.data?.kind === "desktop" && !!snapshot,
  });
  const aliasesLatest = Boolean(runtime.data?.kind === "desktop" && !historyPreview && snapshot && recentSnapshots.data?.[0] === snapshot.id);
  const personalAliases = usePersonalAliases(snapshot?.sourceId, aliasesLatest, snapshot?.id);
  const { refetch: refetchAliases } = personalAliases;
  const aliasContext = useMemo(() => {
    if (!snapshot) return undefined;
    if (!aliasesLatest) return { sourceId: snapshot.sourceId, records: [] as readonly PersonalAlias[], ready: false };
    if (personalAliases.isSuccess && personalAliases.data) {
      return { sourceId: snapshot.sourceId, records: personalAliases.data, ready: true };
    }
    return {
      sourceId: snapshot.sourceId,
      records: [] as readonly PersonalAlias[],
      ready: false,
      failed: personalAliases.isError && !personalAliases.isFetching,
      retry: () => { void refetchAliases(); },
    };
  }, [aliasesLatest, personalAliases.data, personalAliases.isSuccess, personalAliases.isError, personalAliases.isFetching, refetchAliases, snapshot]);
  async function saveAlias(input: SavePersonalAlias) {
    const record = await savePersonalAlias(input);
    queryClient.setQueriesData<PersonalAlias[]>({ queryKey: aliasQueryKey(input.sourceId) }, (current) =>
      [...(current ?? []).filter((item) => item.recordKey !== record.recordKey && item.recordKey !== input.replaceKey), record]);
    void queryClient.invalidateQueries({ queryKey: ["personal-search-aliases"] });
    return record;
  }
  async function removeAlias(sourceId: string, recordKey: string) {
    await deletePersonalAlias(sourceId, recordKey);
    queryClient.setQueriesData<PersonalAlias[]>({ queryKey: aliasQueryKey(sourceId) }, (current) => current?.filter((item) => item.recordKey !== recordKey));
    void queryClient.invalidateQueries({ queryKey: ["personal-search-aliases"] });
  }
  const capturedModelChanges = !historyPreview && snapshot && changeSet?.afterSnapshotId === snapshot.id ? changeSet : undefined;
  const previousModelSnapshotId = snapshot && recentSnapshots.data?.[0] === snapshot.id ? recentSnapshots.data[1] : undefined;
  const storedModelChanges = useQuery({
    queryKey: ["model-table-changes", snapshot?.sourceId, previousModelSnapshotId, snapshot?.id],
    queryFn: () => platform.compareSnapshots(previousModelSnapshotId!, snapshot!.id),
    enabled: modelMode === "explore" && (modelVisible || modelMounted) && !historyPreview && !capturedModelChanges && Boolean(previousModelSnapshotId),
    networkMode: "always",
    refetchOnWindowFocus: false,
    staleTime: Infinity,
    retry: false,
  });
  const modelChangeSet = modelMode === "explore" && !historyPreview ? capturedModelChanges ?? storedModelChanges.data : undefined;
  const { modelTableChanges, ambiguousChanges } = useMemo(() => {
    const diagnostics = { ambiguous: 0 };
    const modelTableChanges = snapshot && modelChangeSet
      ? collectModelTableChanges(snapshot, modelChangeSet, diagnostics) : undefined;
    return { modelTableChanges, ambiguousChanges: diagnostics.ambiguous };
  }, [modelChangeSet, snapshot]);
  const openChangeReview = useCallback((view?: "impact" | "structure") => {
    if (!view && returning) {
      setObjectDocument(undefined);
      setSavedView(reviewReturn.view);
      setRightPanel(current => ({ ...current, expanded: reviewReturn.expanded }));
      setReviewReturn(undefined);
      setReviewView("review"); setMode("changes"); setPreflightOpen(false);
      clearRelationshipSearch("explore"); setToolsOpen(false); setRefreshReviewTarget(undefined);
      return;
    }
    setReviewReturn(undefined);
    setOntologyReviewSelection(undefined);
    setReviewView("review");
    setReviewEntryView(view ?? "impact");
    setMode("changes");
    setPreflightOpen(false);
    clearRelationshipSearch("explore");
    setToolsOpen(false);
    setRefreshReviewTarget(undefined);
  }, [clearRelationshipSearch, setPreflightOpen, returning, reviewReturn, setRightPanel]);
  useEffect(() => {
    const openReview = () => openChangeReview();
    window.addEventListener("nodalstudio:change-review", openReview);
    return () => window.removeEventListener("nodalstudio:change-review", openReview);
  }, [openChangeReview]);
  const queryCapability = resolveCapability("read-only-query", runtime.data?.kind, snapshot?.database.databaseType);
  const networkSource = Boolean(snapshot && snapshot.database.databaseType !== "sqlite" && runtime.data?.kind === "desktop");
  const networkOffline = networkSource && settings.app.privacy.offlineMode;
  const localOnly = networkOffline || (networkSource && snapshot?.sourceId === localSourceId);
  const livePaused = historyPreview || localOnly;
  const querySupported = Boolean(snapshot) && !livePaused && queryCapability.status === "supported";
  const sourceId = snapshot?.sourceId;
  const savedQueries = useMemo(() => sourceId
    ? (savedQueryCatalog?.sourceId === sourceId ? savedQueryCatalog.queries : listSavedQueries(sourceId)) : [], [savedQueryCatalog, sourceId]);
  const activeDatabaseTab = useDatabaseWorkbenchStore(workbenchStore, (state) => {
    if (!sourceId) return undefined;
    const stack = state.stacksBySource[sourceId];
    return stack?.activeTabId ? stack.tabs.find((tab) => tab.id === stack.activeTabId) : undefined;
  });
  const viewTabs = useDatabaseWorkbenchStore(workbenchStore, (state) => sourceId ? state.stacksBySource[sourceId]?.tabs : undefined);
  const hasViewDraft = (schema: string, name: string, tabs = viewTabs) => Boolean(tabs?.some((tab) =>
    tab.kind === "object" && tab.dirty && !tab.createView && tab.key.kind === "view"
    && tab.key.schema === schema && tab.key.name === name));
  const activeDatabaseTable = useMemo(() => (
    activeDatabaseTab?.kind === "table" && snapshot
      ? snapshot.schemas.find((schema) => schema.name === activeDatabaseTab.schema)?.tables.find((table) => table.key.name === activeDatabaseTab.name)
      : undefined
  ), [activeDatabaseTab, snapshot]);
  const activeDatabaseObjectKey = activeDatabaseTab?.kind === "object" && !activeDatabaseTab.createEvent ? activeDatabaseTab.key : undefined;
  const inSqlEditor = mode === "database" && activeDatabaseTab?.kind === "sql";
  const activeProfile = dataSources.find((source) => source.id === snapshot?.sourceId);
  const activeParentServer = activeProfile?.serverSourceId
    ? dataSources.find((source) => source.id === activeProfile.serverSourceId)
    : undefined;
  const { environment: activeEnvironment, readOnlyLock: activeConnectionReadOnlyLock } =
    effectiveConnectionSafety(activeProfile, activeParentServer);
  const [globalUnlockOpen, setGlobalUnlockOpen] = useState(false);
  const [globalReadOnlyBusy, setGlobalReadOnlyBusy] = useState(false);
  const [globalReadOnlyError, setGlobalReadOnlyError] = useState<string>();
  const [resetWarning, setResetWarning] = useState<string>();
  const hasGlobalReadOnlyApi = runtime.data?.kind === "desktop" && typeof platform.getGlobalDatabaseReadOnly === "function";
  const globalReadOnlyQuery = useQuery({
    queryKey: ["global-database-read-only"],
    enabled: hasGlobalReadOnlyApi,
    queryFn: () => platform.getGlobalDatabaseReadOnly!(),
  });
  const policyManagedGlobalReadOnly = settings.managed.find((item) => item.path === "database.globalReadOnly");
  const globalReadOnlyStatus = useMemo(() => {
    if (policyManagedGlobalReadOnly) {
      return {
        enabled: true,
        enforcedByPolicy: true,
        policySource: policyManagedGlobalReadOnly.source,
      };
    }
    if (globalReadOnlyQuery.data) return globalReadOnlyQuery.data;
    if (hasGlobalReadOnlyApi) {
      return {
        enabled: true,
        enforcedByPolicy: false,
        policySource: null,
      };
    }
    return {
      enabled: false,
      enforcedByPolicy: false,
      policySource: null,
    };
  }, [globalReadOnlyQuery.data, hasGlobalReadOnlyApi, policyManagedGlobalReadOnly]);
  const globalReadOnlyEnabled = runtime.data?.kind === "desktop" && globalReadOnlyStatus.enabled;
  const activeReadOnlyLock = Boolean(globalReadOnlyEnabled || activeConnectionReadOnlyLock);
  const activeConnectionProfile = activeConnectionId
    ? dataSources.find((source) => source.id === activeConnectionId)
    : undefined;
  const headerEnvironment = activeEnvironment ?? activeConnectionProfile?.environment;
  const headerReadOnlyLock = activeProfile ? activeConnectionReadOnlyLock : Boolean(activeConnectionProfile?.readOnlyLock);
  const showHeaderReadOnlyLock = headerReadOnlyLock && !inSqlEditor
    && !(mode === "database" && activeDatabaseTab?.kind === "ai-canvas");
  const globalReadOnlyBusyRef = useRef(false);
  const applyGlobalReadOnly = useCallback(async (enabled: boolean, durationMinutes?: number) => {
    if (!platform.setGlobalDatabaseReadOnly || globalReadOnlyBusyRef.current) return;
    globalReadOnlyBusyRef.current = true;
    setGlobalReadOnlyBusy(true);
    setGlobalReadOnlyError(undefined);
    try {
      await queryClient.cancelQueries({ queryKey: ["global-database-read-only"] });
      const next = await platform.setGlobalDatabaseReadOnly(enabled, durationMinutes);
      queryClient.setQueryData(["global-database-read-only"], next);
      if (!enabled) setGlobalUnlockOpen(false);
    } catch (reason) {
      setGlobalReadOnlyError(reason instanceof Error ? reason.message : String(reason));
      void queryClient.invalidateQueries({ queryKey: ["global-database-read-only"] });
    } finally {
      globalReadOnlyBusyRef.current = false;
      setGlobalReadOnlyBusy(false);
    }
  }, [queryClient]);
  const handleGlobalUnlockExpired = useCallback(() => {
    void globalReadOnlyQuery.refetch();
  }, [globalReadOnlyQuery]);
  useEffect(() => {
    if (!hasGlobalReadOnlyApi || globalReadOnlyStatus.enabled || !globalReadOnlyStatus.unlockExpiresAt) {
      return;
    }
    const expiresMs = Date.parse(globalReadOnlyStatus.unlockExpiresAt);
    if (!Number.isFinite(expiresMs)) return;
    let triggered = false;
    const syncIfExpired = () => {
      if (triggered) return;
      if (Date.now() >= expiresMs) {
        triggered = true;
        void globalReadOnlyQuery.refetch();
      }
    };
    const remaining = Math.max(0, expiresMs - Date.now());
    const timerId = window.setTimeout(syncIfExpired, remaining + 50);
    const onWake = () => {
      if (document.visibilityState !== "hidden") syncIfExpired();
    };
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      window.clearTimeout(timerId);
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [globalReadOnlyQuery, globalReadOnlyStatus.enabled, globalReadOnlyStatus.unlockExpiresAt, hasGlobalReadOnlyApi]);
  const hasSavedConnections = dataSources.some(isSavedConnection);
  const countProfile = activeProfile && querySupported && !historyPreview && activeProfile.databaseType === snapshot?.database.databaseType
    && (activeProfile.databaseType === "sqlite" ||
      (settingsAvailable && !settings.app.privacy.offlineMode && activeProfile.database === snapshot.database.name))
    ? activeProfile : undefined;
  const tableRowCounts = useTableRowCounts(platform, countProfile, leftPanel.expanded);
  const sqliteBinding = activeProfile?.sqlite?.path;
  const ddlTarget = useMemo(() => {
    if (runtime.data?.kind !== "desktop" || livePaused || !snapshot || !activeProfile || activeReadOnlyLock
      || activeProfile.databaseType !== snapshot.database.databaseType
      || (activeProfile.databaseType !== "sqlite" && activeProfile.database !== snapshot.database.name)) return undefined;
    return schemaDdlTarget(activeProfile);
  }, [runtime.data?.kind, livePaused, snapshot, activeProfile, activeReadOnlyLock]);
  const [pendingTreeEventAction, setPendingTreeEventAction] = useState<{ sourceId: string; action: MySqlEventAction }>();
  const [treeEventBusy, setTreeEventBusy] = useState(false);
  const [treeEventError, setTreeEventError] = useState<string>();
  const [pendingTreeViewAction, setPendingTreeViewAction] = useState<{ sourceId: string; action: ViewDdlAction }>();
  const [treeViewBusy, setTreeViewBusy] = useState(false);
  const [treeViewError, setTreeViewError] = useState<string>();
  const [pendingTreeRoutineAction, setPendingTreeRoutineAction] = useState<{ sourceId: string; action: RoutineDdlAction }>();
  const [treeRoutineBusy, setTreeRoutineBusy] = useState(false);
  const [treeRoutineError, setTreeRoutineError] = useState<string>();
  const liveSqlite = !historyPreview && Boolean(sqliteBinding)
    && resolveCapability("table-data-edit", runtime.data?.kind, snapshot?.database.databaseType).status === "supported";
  const currentTable = snapshot && selectedTable
    ? snapshot.schemas.find((schema) => schema.name === selectedTable.key.schema)?.tables.find((table) => table.key.name === selectedTable.key.name)
    : undefined;
  const browsableTable = querySupported && !historyPreview ? currentTable : undefined;
  if (tableDdlTarget && (tableDdlTarget.sourceId !== sourceId || !countProfile)) {
    setTableDdlTarget(undefined);
  }
  const ontologySnapshot = runtime.data?.kind === "desktop" && !historyPreview ? snapshot : undefined;
  const inStructureWorkspace = mode === "database" || mode === "explore" || mode === "changes";
  const reviewSummary = useQuery({
    queryKey: ["change-review-summary", ontologySnapshot?.sourceId, ontologySnapshot?.id],
    queryFn: ontologySnapshot ? () => platform.getChangeReviewSummary(ontologySnapshot.sourceId) : skipToken,
    enabled: inStructureWorkspace,
    networkMode: "always",
    staleTime: 30_000,
    retry: false,
  });
  const summary = reviewSummary.data;
  const pendingReviewCount = !reviewSummary.isError && summary && summary.target === ontologySnapshot?.id ? summary.pendingCount : 0;
  const showRefreshReview = (mode === "explore" || mode === "database") && Boolean(refreshReviewTarget)
    && refreshReviewTarget === ontologySnapshot?.id && pendingReviewCount > 0;
  const ontologyRequiresNewerMySql = ontologySnapshot && requiresNewerMySqlForOntology(ontologySnapshot.database);
  const showingModelOntology = modelMode === "explore" && modelSubView === "ontology" && Boolean(ontologySnapshot);
  const modelInspectorVisible = modelVisible && !showingModelOntology;
  const { compact, expanded: compactOpen, toggle: toggleCompact, reveal: revealCompact } =
    useCompactInspector(settings.app.general.uiScalePercent, mode);
  const revealInspector = useCallback(() => {
    if (compact) revealCompact();
    else setRightPanel((panel) => ({ ...panel, expanded: true }));
  }, [compact, revealCompact, setRightPanel]);
  const inspectorExpanded = compact ? (mode === "database" || modelInspectorVisible) && compactOpen : mode === "database"
    ? databaseIdentifiersPanel.expanded
    : modelInspectorVisible && (preflightOpen ? preflightDetailsExpanded : rightPanel.expanded);
  const inspectorWidth = mode === "database" ? databaseIdentifiersPanel.width : rightPanel.width;
  const queryOntologyScope = (databaseVisited || agentsMounted) && ontologySnapshot && !ontologyRequiresNewerMySql
    ? { sourceId: ontologySnapshot.sourceId, snapshotId: ontologySnapshot.id } : undefined;
  const queryOntology = useOntologyDefinitions(platform, queryOntologyScope, databaseVisible || mode === "agents");
  const ontologyDefinitionId = ontologySelection?.sourceId === ontologySnapshot?.sourceId ? ontologySelection?.id : undefined;
  const postgresExport = runtime.data?.kind === "desktop" && snapshot?.database.databaseType === "postgreSql" && !livePaused;
  const postgresDump = postgresExport && runtime.data?.distribution !== "macAppStore";
  // Leaving Explore invalidates all open gestures, even if we return to the same snapshot.
  const writeSession = useMemo(() => ({ snapshot, mode, historyPreview, kind: runtime.data?.kind }),
    [snapshot, mode, historyPreview, runtime.data?.kind]);
  const writableModel = writeSession.kind === "desktop" && !historyPreview && mode === "explore";
  const domainWorkspace = useRef({ writeSession, snapshot, semantics, semanticsSnapshot, savedView, runtimeKind: runtime.data?.kind, mode, reviewView, historyPreview });
  const pendingDomainUpdates = useRef(new Set<string>());
  useLayoutEffect(() => {
    domainWorkspace.current = { writeSession, snapshot, semantics, semanticsSnapshot, savedView, runtimeKind: runtime.data?.kind, mode, reviewView, historyPreview };
  }, [writeSession, snapshot, semantics, semanticsSnapshot, savedView, runtime.data?.kind, mode, reviewView, historyPreview]);

  const addTablesToDomain = useCallback(async (domainId: string, tableKeys: ObjectKey[]) => {
    const workspace = domainWorkspace.current;
    const currentSnapshot = workspace.snapshot;
    if (!currentSnapshot || !writableModel || workspace.writeSession !== writeSession || activeSemanticSession.current !== semanticSession || workspace.semanticsSnapshot !== currentSnapshot) {
      throw new Error(translate("navigation.openALoadedDatabaseDiagramInTheDesktop"));
    }
    const group = workspace.semantics.domainGroups.find((item) => item.id === domainId && item.sourceId === currentSnapshot.sourceId);
    if (!group) throw new Error(translate("navigation.thisBusinessDomainIsNoLongerAvailableChoose"));
    const addition = domainMembershipAddition(currentSnapshot, group, tableKeys);
    if (!addition.addedCount) return group;
    const updateKey = `${currentSnapshot.sourceId}:${domainId}`;
    if (pendingDomainUpdates.current.has(updateKey)) throw new Error(translate("navigation.thisBusinessDomainIsStillBeingSavedTry"));
    pendingDomainUpdates.current.add(updateKey);
    try {
      const saved = await platform.saveDomainGroup(addition.input);
      if (domainWorkspace.current.snapshot === currentSnapshot && !domainWorkspace.current.historyPreview) {
        setSemantics((current) => ({ ...current, domainGroups: current.domainGroups.map((item) => item.id === saved.id ? saved : item) }));
        setSavedView((current) => current?.id === `domain:${saved.id}` ? { ...current, rootTableKeys: saved.tableKeys, name: saved.name, updatedAt: saved.updatedAt } : current);
      }
      return saved;
    } finally {
      pendingDomainUpdates.current.delete(updateKey);
    }
  }, [translate, writableModel, writeSession, semanticSession]);

  const adaptationEnabled = runtime.data?.kind === "desktop" && settings.app.privacy.localAdaptation;
  const liveAdaptation = Boolean(adaptationEnabled && !historyPreview && snapshot && recentSnapshots.data?.[0] === snapshot.id);
  const semanticSearchEnabled = Boolean(
    runtime.data?.kind === "desktop"
    && settings.app.privacy.localSemanticSearch
    && !historyPreview
    && snapshot
    && recentSnapshots.data?.[0] === snapshot.id,
  );
  useEffect(() => {
    if (!adaptationEnabled) {
      discardPendingAdaptation();
      clearWorkingSet();
    } else return listenForSqlAdaptation();
  }, [adaptationEnabled]);
  useEffect(() => {
    if (!settings.app.privacy.localSemanticSearch) {
      resetSemanticSyncState();
    }
  }, [settings.app.privacy.localSemanticSearch]);
  const semanticModelRevision = useSemanticStatusRevision(semanticSearchEnabled);
  useEffect(() => {
    if (!semanticSearchEnabled || !snapshot) return;
    void syncSemanticIndex(snapshot.sourceId, snapshot.id);
  }, [semanticSearchEnabled, semanticModelRevision, snapshot]);
  useEffect(() => {
    previousTableAccess.current = undefined;
  }, [snapshot?.sourceId, historyPreview, liveAdaptation]);

  const rememberWorkingTable = useCallback((table: TableDefinition) => {
    if (!snapshot || !liveAdaptation) return;
    const key = searchTableId(table.key);
    const index = snapshotSearchIndex(snapshot);
    const valid = new Set(index.tables.map((entry) => entry.id));
    const neighbors = new Set<string>();
    const addNeighbor = (schema: string, name: string) => {
      const id = JSON.stringify([schema, name]);
      if (id !== key && valid.has(id) && neighbors.size < 24) neighbors.add(id);
    };
    for (const fk of table.foreignKeys) addNeighbor(fk.referencedSchema, fk.referencedTable);
    for (const entry of index.tables) {
      if (entry.id === key) continue;
      if (entry.table.foreignKeys.some((fk) => fk.referencedSchema === table.key.schema && fk.referencedTable === table.key.name)) {
        addNeighbor(entry.table.key.schema, entry.table.key.name);
      }
    }
    if (semanticsSettledSnapshot === snapshot) {
      for (const rel of semantics.logicalRelationships) {
        if (rel.status === "disabled") continue;
        if (rel.source.schema === table.key.schema && rel.source.table === table.key.name) {
          addNeighbor(rel.target.schema, rel.target.table);
        } else if (rel.target.schema === table.key.schema && rel.target.table === table.key.name) {
          addNeighbor(rel.source.schema, rel.source.table);
        }
      }
    }
    recordWorkingTable(snapshot.sourceId, key, neighbors.size ? [...neighbors] : undefined);
  }, [liveAdaptation, semantics.logicalRelationships, semanticsSettledSnapshot, snapshot]);

  const learnTableAccess = useCallback((table: TableDefinition) => {
    if (!snapshot || !liveAdaptation) return;
    const sourceId = snapshot.sourceId;
    const key = searchTableId(table.key);
    const scope = databaseAdaptation(sourceId);
    recordAdaptation(scope, "table", key);
    rememberWorkingTable(table);
    const now = Date.now();
    const previous = previousTableAccess.current;
    if (previous?.sourceId === sourceId && previous.key !== key && now - previous.time < 90_000) {
      recordAdaptation(scope, "cooccurrence", key, previous.key);
    }
    previousTableAccess.current = { sourceId, key, time: now };
  }, [liveAdaptation, rememberWorkingTable, snapshot]);

  const WorkspaceCanvas = modelMode === "changes" && changeSet ? SchemaChangesDiagram : SchemaCanvas;
  const historicalSelection = Boolean(snapshot && selectedTable && !currentTable);

  const openSchemaSearch = useCallback(() => {
    leaveSettings(() => {
      if (modelVisible) setPreflightOpen(false);
      searchStore.getState().setOpen(true);
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    });
  }, [leaveSettings, modelVisible, searchStore, setPreflightOpen]);

  const locateTable = useCallback((table: TableDefinition, target = snapshot) => {
    if (!target) return;
    if (target.sourceId === snapshot?.sourceId) learnTableAccess(table);
    setObjectDocument(undefined);
    setModelSubView("er");
    setMode("explore");
    clearRelationshipSearch("explore");
    setPreflightOpen(false);
    setModelQuery("");
    closeSchemaSearch();
    setSavedView(undefined);
    setSelectedTable(table);
    setColumnFocus(undefined);
    setLocateRequest({ sourceId: target.sourceId, snapshotId: target.id,
      nodeId: tableNodeId(table.key.schema, table.key.name), revision: ++locateRevision.current });
  }, [snapshot, clearRelationshipSearch, setPreflightOpen, setModelQuery, closeSchemaSearch, learnTableAccess]);
  const locateColumn = useCallback((table: TableDefinition, columnName: string) => {
    if (!snapshot) return;
    setObjectDocument(undefined);
    setModelSubView("er");
    setMode("explore");
    clearRelationshipSearch("explore");
    setPreflightOpen(false);
    setModelQuery("");
    closeSchemaSearch();
    setSavedView(undefined);
    setSelectedTable(table);
    setColumnFocus({ snapshot, table, name: columnName });
    revealInspector();
    setLocateRequest({ sourceId: snapshot.sourceId, snapshotId: snapshot.id,
      nodeId: tableNodeId(table.key.schema, table.key.name), revision: ++locateRevision.current });
  }, [snapshot, clearRelationshipSearch, setPreflightOpen, setModelQuery, closeSchemaSearch, revealInspector]);
  const openRelationshipCreate = useCallback((source: TableDefinition) => {
    if (!snapshot) return;
    locateTable(source);
    revealInspector();
  }, [snapshot, locateTable, revealInspector]);
  const locateSearchResult = useCallback((result: SchemaSearchResult) => locateTable(result.table), [locateTable]);
  const revealModelTableChanges = useCallback(() => {
    revealInspector();
    setModelChangeRequest((request) => request + 1);
  }, [revealInspector]);
  const inspectTable = useCallback((table: TableDefinition | undefined, columnName?: string) => {
    setSelectedTable(table);
    setLocateRequest(undefined);
    setColumnFocus(table && columnName ? { snapshot, table, name: columnName } : undefined);
    if (table && modelTableChanges?.has(modelTableKey(table.key))) revealModelTableChanges();
    else if (columnName) revealInspector();
  }, [modelTableChanges, revealModelTableChanges, revealInspector, snapshot]);

  const publishNotice = useCallback((notice: AppNotice) => {
    if (isQuietHours(settings.app.notifications)) return;
    setNotices((current) => [notice, ...current.filter((item) => item.id !== notice.id)].slice(0, 50));
    if (settings.app.notifications.systemNotifications && Notification.permission === "granted") {
      new Notification(notice.title, { body: notice.message });
    }
  }, [settings.app.notifications]);

  // Effects that only need to *emit* a notice read publishNotice through a ref:
  // its identity changes with every notification setting, and depending on it
  // would make the settings loader re-fetch (and the semantics loader re-run)
  // each time those settings change.
  const publishNoticeRef = useRef(publishNotice);
  useEffect(() => {
    publishNoticeRef.current = publishNotice;
  }, [publishNotice]);
  useEffect(() => {
    if (!availableUpdate || !updateNotificationsEnabled || notifiedUpdate.current === availableUpdate) return;
    notifiedUpdate.current = availableUpdate;
    publishNoticeRef.current({ id: `update-${availableUpdate}`, title: translate("navigation.applicationUpdateAvailable"),
      message: translate("navigation.nodalStudioIsAvailableReviewWhatSNew", { value0: availableUpdate }),
      createdAt: new Date().toISOString(), settingsCategory: "updates" });
  }, [availableUpdate, updateNotificationsEnabled, translate]);
  useEffect(() => {
    if (!connectionFolder.data) return;
    const { pendingId, pending } = connectionFolder.data;
    if (pendingId === notifiedConnectionFolder.current) return;
    notifiedConnectionFolder.current = pendingId;
    if (pendingId) {
      publishNoticeRef.current({
        id: "connection-folder-update",
        title: translate("connectionFolder.updatesAvailable"),
        message: translate("connectionFolder.updatesMessage", { count: pending }),
        createdAt: new Date().toISOString(),
        settingsCategory: "cloud",
      });
    }
  }, [connectionFolder.data, translate]);
  const syncRefreshRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (runtime.data?.kind !== "desktop" || typeof platform.onSyncAutoMerged !== "function") return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void platform.onSyncAutoMerged(() => {
      if (!active) return;
      void syncRefreshRef.current();
      void queryClient.invalidateQueries({ queryKey: ["connection-folder-status"] });
      void rehydrateWorkspaceRecordsFromSqlite().then(() => {
        if (!active) return;
        const currentSourceId = domainWorkspace.current.snapshot?.sourceId;
        if (currentSourceId) workbenchStore.getState().ensureSource(currentSourceId);
      });
      window.dispatchEvent(new CustomEvent("nodalstudio:ops-sync-updated"));
    }).then((dispose) => {
      if (active) unlisten = dispose;
      else dispose();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [queryClient, runtime.data?.kind, workbenchStore]);
  const loadSemantics = useCallback(() => {
    if (!snapshot || activeSemanticSession.current !== semanticSession) return Promise.resolve();
    const request = ++semanticRequest.current;
    const current = () => activeSemanticSession.current === semanticSession && request === semanticRequest.current;
    return platform.getSemantics(snapshot.sourceId).then((bundle) => {
      if (!current()) return;
      setSemantics(bundle);
      if (!historyPreview) setSavedView((currentView) => {
        if (currentView?.sourceId === snapshot.sourceId && currentView.id.startsWith("domain:")) return currentView;
        let preferred: string | undefined = currentView?.sourceId === snapshot.sourceId ? currentView.id : undefined;
        try { preferred ??= localStorage.getItem(`nodalstudio:last-view:${snapshot.sourceId}`) ?? undefined; } catch { /* Preference unavailable. */ }
        return bundle.savedViews.find((view) => view.sourceId === snapshot.sourceId && view.id === preferred);
      });
      setSemanticsSnapshot(snapshot);
      setSemanticsSettledSnapshot(snapshot);
    }).catch((reason: unknown) => {
      if (!current()) return;
      setSemantics(emptySemantics);
      setSemanticsSnapshot(undefined);
      setSemanticsSettledSnapshot(snapshot);
      publishNoticeRef.current({
        id: `semantics-load-failed-${snapshot.sourceId}`,
        title: translate("navigation.semanticModelCouldNotBeLoaded"),
        message: translate("navigation.annotationsDomainGroupsAndSavedViewsAreUnavailable", { value0: noticeReason(reason) }),
        createdAt: new Date().toISOString(),
      });
      throw reason;
    });
  }, [snapshot, semanticSession, historyPreview, translate]);
  const currentSemanticLoader = useRef<{ sourceId: string; load: () => Promise<void> } | undefined>(undefined);
  useLayoutEffect(() => {
    currentSemanticLoader.current = snapshot ? { sourceId: snapshot.sourceId, load: loadSemantics } : undefined;
    return () => { currentSemanticLoader.current = undefined; };
  }, [snapshot, loadSemantics]);
  const refreshSemantics = useCallback(async () => {
    if (snapshot) void queryClient.invalidateQueries({ queryKey: ["change-review-summary", snapshot.sourceId] });
    // A committed write belongs to its source, even if its editor/session has gone.
    // Load through the current session; never apply an old session's read result.
    const current = currentSemanticLoader.current;
    if (!snapshot || current?.sourceId !== snapshot.sourceId) return;
    setSemantics((value) => ({ ...value, knowledge: [] }));
    await current.load();
  }, [snapshot, queryClient]);
  const healthCheckFailing = useRef(false);

  const handleCapture = useCallback((result: CaptureSnapshotResult, preserveMode = false, restored = false) => {
    setLocalSourceId(restored ? result.snapshot.sourceId : undefined);
    startupRevision.current += 1;
    const sameSource = snapshot?.sourceId === result.snapshot.sourceId;
    setToolsOpen(false);
    setRefreshReviewTarget(undefined);
    setHistoryPreview(false);
    setSnapshot(result.snapshot);
    workbenchStore.getState().ensureSource(result.snapshot.sourceId);
    setChangeSet(result.changeSet ?? undefined);
    setChangesView("list");
    if (!preserveMode) setMode("explore");
    setSelectedTable((table) => preserveMode && sameSource && table
      ? result.snapshot.schemas.find((schema) => schema.name === table.key.schema)?.tables.find((item) => item.key.name === table.key.name)
      : undefined);
    setLocateRequest(undefined);
    if (!sameSource) {
      setSemantics(emptySemantics);
      setSemanticsSnapshot(undefined);
      setSemanticsSettledSnapshot(undefined);
      setSavedView(undefined);
      setModelSubView("er");
      setQueryDraftSeed(undefined);
    }
    else if (historyPreview) setSavedView(latestWorkspace.current?.view);
    latestWorkspace.current = { snapshot: result.snapshot, view: sameSource ? (historyPreview ? latestWorkspace.current?.view : savedView) : undefined };
    const notificationSettings = settings.app.notifications;
    const schemaNotificationLevel =
      settings.source?.refresh.changeNotifications ?? notificationSettings.schemaChanges;
    const hasHighRisk = (result.changeSet?.riskSummary.high ?? 0) > 0;
    const shouldNotify = Boolean(result.changeSet) &&
      (schemaNotificationLevel === "all" ||
        (schemaNotificationLevel === "highRisk" && hasHighRisk));
    if (shouldNotify) {
      publishNotice({
        id: result.changeSet?.id ?? result.snapshot.id,
        title: hasHighRisk ? translate("navigation.highRiskSchemaChange") : translate("navigation.schemaChanged"),
        message: translate("navigation.structuralOperationsDetectedIn", { value0: result.changeSet?.operations.length ?? 0, value1: result.snapshot.database.name }),
        createdAt: new Date().toISOString(),
      });
    }
  }, [publishNotice, settings.app.notifications, settings.source?.refresh.changeNotifications, snapshot?.sourceId, savedView, historyPreview, translate, workbenchStore]);

  const clearOpenDatabase = useCallback(() => {
    setLocalSourceId(undefined);
    setSnapshot(undefined);
    setToolsOpen(false);
    setChangeSet(undefined);
    setHistoryPreview(false);
    setModelSubView("er");
    setSelectedTable(undefined);
    setLocateRequest(undefined);
    setSavedView(undefined);
    setSemantics(emptySemantics);
    setSemanticsSnapshot(undefined);
    setSemanticsSettledSnapshot(undefined);
    setQueryDraftSeed(undefined);
    setPreflightOpen(false);
    setPendingTreeEventAction(undefined);
    setTreeEventError(undefined);
    latestWorkspace.current = undefined;
  }, [setPreflightOpen]);

  const refreshDataSources = useCallback(async () => {
    const next = await platform.listDataSources();
    const nextIds = new Set(next.map((profile) => profile.id));
    const nextServerIds = new Set(next.filter(isServerConnection).map((profile) => profile.id));
    const removedIds = new Set<string>();
    for (const prev of dataSources) {
      if (!nextIds.has(prev.id)) {
        removedIds.add(prev.id);
      } else if (prev.serverSourceId && !nextServerIds.has(prev.serverSourceId)) {
        removedIds.add(prev.id);
      }
    }
    for (const profile of next) {
      if (profile.serverSourceId && !nextServerIds.has(profile.serverSourceId)) {
        removedIds.add(profile.id);
      }
    }
    for (const removedId of removedIds) {
      queryClient.removeQueries({ queryKey: ontologyDefinitionsKey({ sourceId: removedId }) });
      clearSavedQueries(removedId);
      clearWorkingSet({ type: "database", sourceId: removedId });
      resetSemanticSyncState(removedId);
      clearQuerySessionsForSource(removedId);
      workbenchStore.getState().removeSource(removedId);
    }
    if (removedIds.size > 0) {
      notifySemanticStatusChanged();
      setSavedQueryCatalog((catalog) => (catalog && removedIds.has(catalog.sourceId) ? undefined : catalog));
    }
    const openedSourceId = domainWorkspace.current.snapshot?.sourceId;
    const openedProfile = next.find((profile) => profile.id === openedSourceId);
    const removedConnection = !openedProfile && dataSources.some((profile) => profile.id === openedSourceId);
    const removedServer = openedProfile?.serverSourceId
      && !nextServerIds.has(openedProfile.serverSourceId);
    if (removedConnection || removedServer) {
      clearOpenDatabase();
    }
    setSourcesRevision((current) => current + 1);
    setDataSources(next);
  }, [clearOpenDatabase, dataSources, queryClient, workbenchStore]);

  useLayoutEffect(() => {
    syncRefreshRef.current = async () => {
      try {
        await refreshDataSources();
        await currentSemanticLoader.current?.load();
      } catch {
        // Non-fatal: keep active workspace responsive if a background refresh fails transiently.
      }
    };
  }, [refreshDataSources]);

  const ddlWorkspace = useRef<{ snapshot: DatabaseSnapshot; targetKey: string; accept: typeof handleCapture } | undefined>(undefined);
  useLayoutEffect(() => {
    ddlWorkspace.current = ddlTarget && snapshot
      ? { snapshot, targetKey: schemaDdlTargetKey(ddlTarget), accept: handleCapture } : undefined;
  }, [handleCapture, ddlTarget, snapshot]);

  const acceptSchemaDdl = useCallback((target: SchemaDdlTarget, result?: CaptureSnapshotResult) => {
    if (target.databaseType === "sqlite") {
      void queryClient.invalidateQueries({ queryKey: sqliteTableSourceKey(target.sourceId, target.filePath) });
    }
    const current = ddlWorkspace.current;
    if (result && current && current.targetKey === schemaDdlTargetKey(target)
      && result.snapshot.id !== current.snapshot.id
      && Date.parse(result.snapshot.capturedAt) >= Date.parse(current.snapshot.capturedAt)) {
      current.accept(result, true);
    }
  }, [queryClient]);

  const refreshActive = useCallback(async (trigger: "manual" | "background" = "manual") => {
    if (!snapshot || historyPreview || networkOffline || (localOnly && trigger === "background")) return;
    await runRefresh(async (isCurrent) => {
      setConnectedSource(undefined);
      if (trigger === "manual") setRefreshReviewTarget(undefined);
      const result = await platform.capturePostgresSnapshot(snapshot.sourceId, trigger);
      if (result.snapshot.sourceId !== snapshot.sourceId) throw new Error(translate("dbContext.mismatch"));
      const visible = domainWorkspace.current;
      const currentReview = visible.mode === "changes" && visible.reviewView === "review" && !visible.historyPreview;
      if (isCurrent() && trigger === "manual" && visible.snapshot === snapshot) {
        setLocalSourceId(undefined);
        if (localOnly) setConnectedSource(snapshot.sourceId);
        if (currentReview) setReviewRefresh(value => value + 1);
        void queryClient.invalidateQueries({ queryKey: ontologyDefinitionsKey({ sourceId: snapshot.sourceId }) });
      }
      if (isCurrent() && result.stored && visible.snapshot === snapshot) {
        const preserveMode = currentReview
          || visible.mode === "database"
          || visible.mode === "explore"
          || visible.mode === "agents"
          || visible.mode === "code"
          || visible.mode === "terminal";
        handleCapture(result, preserveMode);
        if (trigger === "manual" && !visible.historyPreview && (visible.mode === "database" || visible.mode === "explore") && result.changeSet?.operations.length) {
          setRefreshReviewTarget(result.snapshot.id);
        }
        if (trigger === "manual") void queryClient.invalidateQueries({ queryKey: ["table-row-estimates", snapshot.sourceId] });
        if (sqliteBinding) void queryClient.invalidateQueries({ queryKey: sqliteTableSourceKey(snapshot.sourceId, sqliteBinding) });
      }
      return result;
    }, { running: translate("navigation.refreshing", { value0: snapshot.database.name }), success: (result) => translate("navigation.snapshotRefreshedTablesStructuralChanges", { value0: result.snapshot.schemas.reduce((count, schema) => count + schema.tables.length, 0), value1: result.changeSet?.operations.length ?? 0, value2: result.stored ? "" : translate("navigation.refresh.noSnapshot") }), failure: translate("navigation.unableToRefreshTheLoadedSnapshotRemainsAvailable", { value0: snapshot.database.name }) });
  }, [handleCapture, historyPreview, localOnly, networkOffline, queryClient, runRefresh, snapshot, sqliteBinding, translate]);

  useEffect(() => {
    const intervalSeconds = settings.source?.refresh.intervalSeconds ?? 30;
    if (!snapshot || runtime.data?.kind !== "desktop" || livePaused || intervalSeconds === 0) return;
    const timer = window.setInterval(() => {
      if (settings.source?.refresh.pauseInBackground && document.hidden) return;
      void refreshActive("background");
    }, intervalSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [livePaused, refreshActive, runtime.data?.kind, settings.source?.refresh, snapshot]);

  useEffect(() => {
    let active = true;
    void hydrateWorkspaceRecordsFromSqlite().then(() => {
      if (!active) return;
      const currentSourceId = domainWorkspace.current.snapshot?.sourceId;
      if (currentSourceId) workbenchStore.getState().ensureSource(currentSourceId);
    });
    return () => {
      active = false;
    };
  }, [workbenchStore]);

  useEffect(() => {
    let active = true;
    void platform
      .getSettings(snapshot?.sourceId)
      .then((loaded) => migrateLegacySettings(platform, loaded, snapshot?.sourceId))
      .then((loaded) => {
        if (!active) return;
        setSettings(loaded);
        setSettingsAvailable(true);
        if (loaded.app.appearance.restoreSidebarState) {
          setLeftPanel({
            expanded: loaded.app.appearance.leftSidebarExpanded,
            width: loaded.app.appearance.leftSidebarWidth,
          });
          // A delayed settings read must not undo an explicit open/close action.
          if (!rightPanelInteracted.current) {
            restoreRightPanel({
              expanded: loaded.app.appearance.rightSidebarExpanded,
              width: loaded.app.appearance.rightSidebarWidth,
            });
          }
        }
        setSettingsLoaded(true);
      })
      .catch((reason: unknown) => {
        // Carry on with defaults so the app still renders, but say so: silently
        // substituting them makes a load failure indistinguishable from a fresh
        // install, and the defaults include the privacy and cloud posture.
        if (!active) return;
        setSettingsAvailable(false);
        setSettingsLoaded(true);
        publishNoticeRef.current({
          id: "settings-load-failed",
          title: translate("navigation.storedSettingsCouldNotBeLoaded"),
          message: translate("navigation.runningWithDefaultSettingsIncludingDefaultPrivacyAnd", { value0: noticeReason(reason) }),
          createdAt: new Date().toISOString(),
        });
      });
    return () => {
      active = false;
    };
  }, [snapshot?.sourceId, translate]);

  useEffect(() => {
    if (!settingsLoaded) return;
    const timer = window.setTimeout(() => {
      const appearance = {
        ...settings.app.appearance,
        leftSidebarExpanded: leftPanel.expanded,
        leftSidebarWidth: Math.round(leftPanel.width),
        rightSidebarExpanded: rightPanel.expanded,
        rightSidebarWidth: Math.round(rightPanel.width),
      };
      if (JSON.stringify(appearance) === JSON.stringify(settings.app.appearance)) return;
      const next = { ...settings.app, appearance };
      void platform.updateAppSettings(next).then(() =>
        setSettings((current) => ({ ...current, app: next })),
      );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [leftPanel, rightPanel, settings.app, settingsLoaded]);

  useEffect(() => {
    void platform.setWindowThemeBackground?.(settings.app.general.theme);
  }, [settings.app.general.theme]);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.app.general.theme;
    document.documentElement.dataset.density = settings.app.appearance.density;
    document.documentElement.dataset.reduceMotion = String(settings.app.appearance.reduceMotion);
    document.documentElement.dataset.highContrastRelations = String(settings.app.appearance.highContrastRelations);
    document.documentElement.dataset.colorBlindPalette = String(settings.app.appearance.colorBlindPalette);
    document.documentElement.style.setProperty("--ui-font-size", `${settings.app.appearance.uiFontSize}px`);
    document.documentElement.style.setProperty("--node-font-size", `${settings.app.appearance.nodeFontSize}px`);
    document.documentElement.style.setProperty("--monospace-font-size", `${settings.app.appearance.monospaceFontSize}px`);
    const { centerDocuments, centerVideos, readingWidth } = settings.app.appearance;
    const column = `${readingWidth}px`;
    document.documentElement.style.setProperty("--file-content-width", centerDocuments ? column : "none");
    document.documentElement.style.setProperty("--file-video-width", centerVideos ? column : "100%");
    const uiScale = String(settings.app.general.uiScalePercent / 100);
    document.documentElement.style.setProperty("--ui-scale", uiScale);
    document.body.style.setProperty("zoom", uiScale);
  }, [settings.app.appearance, settings.app.general]);

  useEffect(() => {
    if (runtime.data?.kind !== "desktop") return;
    void platform
      .listDataSources()
      .then(setDataSources)
      .catch((reason: unknown) => {
        // An empty list and a failed one look the same in the sidebar, so a
        // connection that exists would read as "you have none".
        setDataSources([]);
        publishNoticeRef.current({
          id: "data-sources-load-failed",
          title: translate("navigation.dataSourcesCouldNotBeListed"),
          message: translate("navigation.existingConnectionsAreNotShownTheyHaveNot", { value0: noticeReason(reason) }),
          createdAt: new Date().toISOString(),
        });
      });
  }, [runtime.data?.kind, translate]);

  useEffect(() => {
    const servers = new Map(dataSources.filter((profile) => isSavedConnection(profile) && isServerConnection(profile)).map((profile) => [profile.id, profile]));
    const connectable = dataSources.filter((profile) => {
      if (profile.connectionSync?.pending || servers.has(profile.id)) return false;
      if (!profile.serverSourceId) return true;
      const server = servers.get(profile.serverSourceId);
      return server && !server.connectionSync?.pending && Date.parse(profile.updatedAt) >= Date.parse(server.updatedAt);
    });
    if (
      autoConnectAttempted.current ||
      !settingsLoaded ||
      snapshot ||
      runtime.data?.kind !== "desktop" ||
      connectable.length === 0
    ) return;
    autoConnectAttempted.current = true;
    const revision = startupRevision.current;
    const isCurrent = () => startupRevision.current === revision;
    void Promise.all(
      connectable.map(async (profile) => ({
        profile,
        effective: await platform.getSettings(profile.id),
      })),
    )
      .then((candidates) => {
        const lastSource = settings.app.general.startPage === "lastDataSource" &&
          settings.app.general.reopenLastWorkspace
          ? candidates.find(({ profile }) => profile.id === settings.app.general.lastSourceId)
          : undefined;
        return lastSource ?? candidates.find(({ effective }) => effective.source?.refresh.autoConnect);
      })
      .then(async (candidate) => {
        if (!candidate || !isCurrent()) return;
        if (candidate.effective.source?.refresh.autoConnect && (!candidate.effective.app.privacy.offlineMode || candidate.profile.databaseType === "sqlite")) {
          const result = await platform.capturePostgresSnapshot(candidate.profile.id, "background");
          if (isCurrent()) handleCapture(result, true);
        } else {
          // Reopening a workspace is a local read. Live introspection is opt-in.
          const [latestId] = await platform.listRecentSnapshotIds(candidate.profile.id);
          if (!isCurrent()) return;
          if (!latestId) throw new Error(translate("navigation.noSavedModelIsAvailableEditTheConnection"));
          const saved = await platform.getSnapshot(latestId);
          if (saved.sourceId !== candidate.profile.id || saved.id !== latestId) throw new Error(translate("dbContext.mismatch"));
          if (isCurrent()) handleCapture({ snapshot: saved, stored: false, changeSet: null }, true, true);
        }
      })
      .catch((reason: unknown) => {
        if (isCurrent()) publishNoticeRef.current({ id: "auto-connect-failed", title: translate("navigation.workspaceCouldNotBeOpened"), message: translate("navigation.chooseTheDataSourceToRetry", { value0: noticeReason(reason) }), createdAt: new Date().toISOString() });
      });
  }, [dataSources, handleCapture, runtime.data?.kind, settings.app.general.lastSourceId, settings.app.general.reopenLastWorkspace, settings.app.general.startPage, settingsLoaded, snapshot, translate]);

  useEffect(() => {
    if (!startupModeReady) return;
    writeSavedWorkspaceMode(viewMode);
    const nextSourceId = snapshot ? snapshot.sourceId : settings.app.general.lastSourceId;
    const lastViewMode = viewMode;
    if (
      settings.app.general.lastSourceId === nextSourceId &&
      settings.app.general.lastViewMode === lastViewMode
    ) return;
    const next = {
      ...settings.app,
      general: {
        ...settings.app.general,
        lastSourceId: nextSourceId,
        lastViewMode,
      },
    };
    let active = true;
    const timer = window.setTimeout(() => {
      void platform.updateAppSettings(next)
        .then((effective) => {
          if (!active) return;
          // This command returns only app settings, without source/project policy.
          setSettings((current) => ({ ...current, app: effective.app }));
        })
        .catch((reason: unknown) => {
          if (!active) return;
          publishNoticeRef.current({
            id: "workspace-settings-save-failed",
            title: translate("navigation.recentWorkspaceCouldNotBeSaved"),
            message: noticeReason(reason),
            createdAt: new Date().toISOString(),
          });
        });
    }, 300);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [viewMode, startupModeReady, settings.app, snapshot, translate]);

  useEffect(() => {
    if (!settings.app.general.confirmBeforeQuit || refreshState !== "refreshing") return;
    const preventQuit = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preventQuit);
    return () => window.removeEventListener("beforeunload", preventQuit);
  }, [refreshState, settings.app.general.confirmBeforeQuit]);

  useEffect(() => {
    if (!settingsLoaded || runtime.data?.kind !== "desktop") return;
    let active = true;
    async function inspectLocalHealth() {
      const usage = await platform.getStorageUsage();
      if (!active) return;
      const totalBytes = usage.snapshotBytes + usage.semanticBytes + usage.layoutBytes + usage.syncQueueBytes + usage.settingsBytes;
      if (settings.app.notifications.storageWarnings && totalBytes >= settings.app.history.storageWarningMegabytes * 1024 * 1024) {
        publishNotice({ id: "storage-warning", title: translate("navigation.localStorageWarning"), message: translate("navigation.nodalStudioLocalDataUses", { value0: formatAppBytes(totalBytes) }), createdAt: new Date().toISOString() });
      }
      if (!snapshot || !settings.source) return;
      if (runtime.data?.distribution !== "macAppStore" && settings.app.notifications.cloudFailures) {
        const queue = await platform.listSyncDiagnostics(snapshot.sourceId);
        if (active && queue.some((item) => item.state === "conflict" || item.attempts > 0)) {
          publishNotice({ id: `cloud-queue-${snapshot.sourceId}`, title: translate("navigation.cloudSyncNeedsAttention"), message: translate("navigation.queuedItemSIncludingFailedOrConflictedMetadata", { value0: queue.length }), createdAt: new Date().toISOString() });
        }
      }
      if (settings.app.notifications.gitConflicts && settings.source.git.repositoryPath) {
        const git = await platform.checkMergeDriver(snapshot.sourceId, settings.source.git.repositoryPath);
        if (active && (git.fingerprintMatches === false || git.conflictReports.length > 0)) {
          publishNotice({ id: `git-conflict-${snapshot.sourceId}`, title: translate("navigation.gitSemanticsNeedAttention"), message: git.conflictReports.length ? translate("navigation.unresolvedSemanticConflictReportS", { value0: git.conflictReports.length }) : translate("navigation.gitWorkspaceFingerprintDiffersFromTheActiveSnapshot"), createdAt: new Date().toISOString() });
        }
      }
    }
    // This check is what raises drift, cloud and Git-conflict warnings, so its
    // own failure has to be visible: otherwise the warnings simply stop and the
    // silence reads as "nothing wrong". Notify on the edge into failure only —
    // it runs every minute.
    function runHealthCheck() {
      void inspectLocalHealth()
        .then(() => {
          healthCheckFailing.current = false;
        })
        .catch((reason: unknown) => {
          if (!active || healthCheckFailing.current) return;
          healthCheckFailing.current = true;
          publishNotice({
            id: "health-check-failed",
            title: translate("navigation.backgroundChecksAreNotRunning"),
            message: translate("navigation.storageCloudSyncAndGitConflictWarningsAre", { value0: noticeReason(reason) }),
            createdAt: new Date().toISOString(),
          });
        });
    }
    runHealthCheck();
    const timer = window.setInterval(runHealthCheck, 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [publishNotice, runtime.data?.kind, runtime.data?.distribution, settings.app.history.storageWarningMegabytes, settings.app.notifications.cloudFailures, settings.app.notifications.gitConflicts, settings.app.notifications.storageWarnings, settings.source, settingsLoaded, snapshot, translate]);

  useEffect(() => {
    function openFromLocation() {
      const match = window.location.hash.match(/^#\/settings\/(.+)$/);
      if (!match) return;
      const category = match[1] as SettingsCategory;
      if (category) setSettingsCategory(category);
      setSettingsOpen(true);
    }
    openFromLocation();
    window.addEventListener("hashchange", openFromLocation);
    return () => {
      window.removeEventListener("hashchange", openFromLocation);
    };
  }, []);

  async function updateAppSettings(next: AppSettings) {
    await platform.updateAppSettings(next);
    const refreshed = await platform.getSettings(snapshot?.sourceId);
    setSettings(refreshed);
    setLeftPanel({ expanded: refreshed.app.appearance.leftSidebarExpanded, width: refreshed.app.appearance.leftSidebarWidth });
    setRightPanel({ expanded: refreshed.app.appearance.rightSidebarExpanded, width: refreshed.app.appearance.rightSidebarWidth });
    return refreshed.app;
  }

  async function updateSourceSettings(next: DataSourceSettings) {
    const refreshed = await platform.updateDataSourceSettings(next);
    setSettings(refreshed);
    void queryClient.invalidateQueries({ queryKey: ["agents-database-context", next.sourceId] });
  }

  const openSettings = useCallback((category: SettingsCategory = "general") => {
    setNoticesOpen(false);
    setSettingsCategory(category);
    setSettingsOpen(true);
    window.history.replaceState(null, "", `#/settings/${category}`);
  }, []);

  useEffect(() => {
    if (!snapshot) return;
    void loadSemantics().catch(() => undefined);
  }, [snapshot, loadSemantics]);

  useEffect(() => {
    if (runtime.data?.kind !== "web" || snapshot) return;
    let active = true;
    void platform
      .loadSharedBundle()
      .then((bundle) => {
        if (!active || !bundle) return;
        if (bundle.snapshot) setSnapshot(bundle.snapshot);
        setChangeSet(bundle.changeSet ?? undefined);
        setSemantics({
          annotations: bundle.annotations,
          orphanedAnnotations: [],
          domainGroups: bundle.domainGroups,
          savedViews: bundle.savedViews,
          layout: bundle.layout,
          logicalRelationships: bundle.logicalRelationships ?? [],
          ignoredRelationshipInferences: [],
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [runtime.data?.kind, snapshot]);

  const inspectingHistory = historyPreview || (mode === "changes" && reviewView === "history");


  // An open menu, dialog or pending gesture can retain a callback from an older canvas.
  const requireCurrentModel = useCallback((sourceId?: string, snapshotId?: string) => {
    const current = domainWorkspace.current;
    if (!snapshot || !writableModel || current.writeSession !== writeSession
      || activeSemanticSession.current !== semanticSession
      || (sourceId !== undefined && sourceId !== snapshot.sourceId)
      || (snapshotId !== undefined && snapshotId !== snapshot.id)) {
      throw new Error(translate("navigation.historicalLayoutsAreTemporaryReturnToTheLatest"));
    }
    return snapshot;
  }, [snapshot, semanticSession, writableModel, writeSession, translate]);

  async function saveAnnotation(input: SaveAnnotationInput) {
    if (!snapshot || input.sourceId !== snapshot.sourceId || inspectingHistory || domainWorkspace.current.historyPreview
      || (domainWorkspace.current.mode === "changes" && domainWorkspace.current.reviewView === "history")
      || activeSemanticSession.current !== semanticSession || domainWorkspace.current.snapshot !== snapshot) {
      throw new Error(translate("navigation.historicalLayoutsAreTemporaryReturnToTheLatest"));
    }
    await platform.saveAnnotation(input);
    await refreshSemantics();
  }

  const createLogicalRelationship = useCallback(async (input: SaveLogicalRelationshipInput) => {
    const relationship = await platform.createLogicalRelationship(input, requireCurrentModel(input.sourceId).id);
    await refreshSemantics();
    return relationship;
  }, [refreshSemantics, requireCurrentModel]);

  const updateLogicalRelationship = useCallback(async (input: SaveLogicalRelationshipInput) => {
    const relationship = await platform.updateLogicalRelationship(input, requireCurrentModel(input.sourceId).id);
    await refreshSemantics();
    return relationship;
  }, [refreshSemantics, requireCurrentModel]);

  const deleteLogicalRelationship = useCallback(async (relationshipId: string, expectedVersion: number) => {
    const currentModel = requireCurrentModel();
    await platform.deleteLogicalRelationship(currentModel.sourceId, relationshipId, currentModel.id, expectedVersion);
    await refreshSemantics();
  }, [requireCurrentModel, refreshSemantics]);

  const ignoreRelationshipInference = useCallback(async (relationshipKey: string) => {
    const currentModel = requireCurrentModel();
    const ignored = await platform.ignoreRelationshipInference(currentModel.sourceId, relationshipKey, currentModel.id);
    if (activeSemanticSession.current !== semanticSession) return;
    setSemantics((current) => ({
      ...current,
      ignoredRelationshipInferences: [
        ignored,
        ...current.ignoredRelationshipInferences.filter((item) => item.relationshipKey !== relationshipKey),
      ],
    }));
  }, [requireCurrentModel, semanticSession]);

  const restoreRelationshipInference = useCallback(async (relationshipKey: string) => {
    const currentModel = requireCurrentModel();
    await platform.restoreRelationshipInference(currentModel.sourceId, relationshipKey, currentModel.id);
    if (activeSemanticSession.current !== semanticSession) return;
    setSemantics((current) => ({ ...current,
      ignoredRelationshipInferences: current.ignoredRelationshipInferences.filter((item) => item.relationshipKey !== relationshipKey),
    }));
  }, [requireCurrentModel, semanticSession]);

  const relationshipBatchApi = useMemo<import("./platform/relationship-batches").RelationshipBatchApi>(() => ({
    preview: async (input) => {
      requireCurrentModel(input.sourceId, input.snapshotId);
      return platform.previewRelationshipBatch(input);
    },
    apply: async (input) => {
      requireCurrentModel(input.request.sourceId, input.request.snapshotId);
      const batch = await platform.applyRelationshipBatch(input);
      await refreshSemantics();
      return batch;
    },
    list: (sourceId) => platform.listRelationshipBatches(sourceId),
    undo: async (sourceId, batchId) => {
      const batch = await platform.undoRelationshipBatch(sourceId, batchId, requireCurrentModel(sourceId).id);
      await refreshSemantics();
      return batch;
    },
  }), [refreshSemantics, requireCurrentModel]);

  const saveCanvasLayout = useCallback(async (positions: Record<string, import("./platform/types").CanvasNodeLayout>, viewport?: import("./platform/types").CanvasLayout["viewport"]) => {
    if (!snapshot || !writableModel || domainWorkspace.current.writeSession !== writeSession || activeSemanticSession.current !== semanticSession) throw new Error(translate("navigation.historicalLayoutsAreTemporaryReturnToTheLatest"));
    const viewId = savedView && !savedView.id.startsWith("domain:") ? savedView.id : null;
    await platform.saveLayout(snapshot.sourceId, viewId, positions, viewport, snapshot.id);
    if (activeSemanticSession.current !== semanticSession) return;
    const layout = { sourceId: snapshot.sourceId, viewId, positions, viewport, updatedAt: new Date().toISOString() };
    setSemantics((current) => ({ ...current, ...(viewId ? {} : { layout }), viewLayouts: [...(current.viewLayouts ?? []).filter((item) => item.viewId !== viewId), layout] }));
  }, [snapshot, savedView, writableModel, writeSession, semanticSession, translate]);

  const saveModelView = useCallback(async (input: import("./platform/types").SaveViewInput) => {
    if (!snapshot || !writableModel || domainWorkspace.current.writeSession !== writeSession || activeSemanticSession.current !== semanticSession || input.sourceId !== snapshot.sourceId || input.snapshotId !== snapshot.id) throw new Error(translate("navigation.returnToTheLatestModelToSaveViews"));
    const view = await platform.saveView(input);
    if (activeSemanticSession.current === semanticSession) {
      setSemantics((current) => ({ ...current, savedViews: [...current.savedViews.filter((item) => item.id !== view.id), view],
        viewLayouts: input.positions ? [...(current.viewLayouts ?? []).filter((item) => item.viewId !== view.id), { sourceId: view.sourceId, viewId: view.id, positions: input.positions, viewport: input.viewport, updatedAt: view.updatedAt }] : current.viewLayouts }));
    }
    return view;
  }, [snapshot, writableModel, writeSession, semanticSession, translate]);

  const deleteModelView = useCallback(async (id: string) => {
    if (!snapshot || !writableModel || domainWorkspace.current.writeSession !== writeSession || activeSemanticSession.current !== semanticSession || semanticsSnapshot !== snapshot) throw new Error(translate("navigation.returnToTheLatestModelToDeleteViews"));
    await platform.deleteView(snapshot.sourceId, id, snapshot.id);
    try {
      const preference = `nodalstudio:last-view:${snapshot.sourceId}`;
      if (localStorage.getItem(preference) === id) localStorage.removeItem(preference);
    } catch { /* Optional navigation preference. */ }
    const latest = latestWorkspace.current;
    if (latest?.snapshot.sourceId === snapshot.sourceId && latest.view?.id === id) latestWorkspace.current = { snapshot: latest.snapshot };
    if (activeSemanticSession.current !== semanticSession) {
      const current = currentSemanticLoader.current;
      if (current?.sourceId === snapshot.sourceId) void current.load().catch(() => undefined);
      return;
    }
    setSemantics((current) => ({ ...current, savedViews: current.savedViews.filter((item) => item.id !== id), viewLayouts: current.viewLayouts?.filter((item) => item.viewId !== id) }));
    if (domainWorkspace.current.savedView?.id === id) applyView(undefined);
  }, [snapshot, writableModel, writeSession, semanticsSnapshot, semanticSession, applyView, translate]);

  function rememberLatestWorkspace() {
    if (snapshot && !historyPreview) latestWorkspace.current = { snapshot, view: savedView };
  }

  async function returnToLatestModel() {
    if (!snapshot) return;
    const stillHere = () => activeSemanticSession.current === semanticSession
      && domainWorkspace.current.writeSession === writeSession;
    const [latestId] = await platform.listRecentSnapshotIds(snapshot.sourceId);
    if (!latestId || !stillHere()) return;
    const latest = await platform.getSnapshot(latestId);
    if (!stillHere()) return;
    if (latest.sourceId !== snapshot.sourceId || latest.id !== latestId) throw new Error(translate("dbContext.mismatch"));
    openLatestModel(latest, mode === "database");
  }

  function openLatestModel(latest: DatabaseSnapshot, inDatabase = false) {
    setSnapshot(latest); setHistoryPreview(false); setChangeSet(undefined); setModelSubView("er"); setMode(inDatabase ? "database" : "explore");
    setSavedView(latestWorkspace.current?.snapshot.sourceId === latest.sourceId ? latestWorkspace.current.view : undefined);
    setModelQuery(""); setSelectedTable(undefined); setLocateRequest(undefined);
  }

  function handleHistorySnapshot(historySnapshot: DatabaseSnapshot, latest: boolean) {
    if (latest) {
      if (historyPreview || snapshot?.id !== historySnapshot.id) openLatestModel(historySnapshot);
      return;
    }
    rememberLatestWorkspace();
    setHistoryPreview(true);
    setSnapshot(historySnapshot);
    setChangeSet(undefined);
    // Viewing an older snapshot is the ordinary canvas with different data, not
    // a mode of its own — "history" never had a branch in the main area.
    setModelSubView("er");
    setMode("explore");
    setSelectedTable(undefined);
    setLocateRequest(undefined);
    setSavedView(undefined);
  }

  function handleComparison(afterSnapshot: DatabaseSnapshot, comparison: SchemaChangeSet) {
    rememberLatestWorkspace();
    setHistoryPreview(true);
    setSnapshot(afterSnapshot);
    setChangeSet(comparison);
    setChangesView("list");
    setReviewView("history");
    setMode("changes");
    setSelectedTable(undefined);
    setLocateRequest(undefined);
    setSavedView(undefined);
  }

  const openTableInQuery = useCallback((table: TableDefinition) => {
    if (!snapshot || !querySupported) return;
    rememberWorkingTable(table);
    setPreflightOpen(false);
    setLocateRequest(undefined);
    closeSchemaSearch();
    clearRelationshipSearch("explore");
    setQueryDraftSeed(undefined);
    workbenchStore.getState().openSqlTab(snapshot.sourceId, {
      title: table.key.name,
      sql: tablePreviewSql(table, 100, snapshot.database.databaseType),
    });
    setMode("database");
  }, [querySupported, rememberWorkingTable, snapshot, clearRelationshipSearch, setPreflightOpen, closeSchemaSearch, workbenchStore]);

  const openSqlInQuery = useCallback((sql: string, title?: string) => {
    if (!snapshot || !querySupported) return;
    setPreflightOpen(false);
    setLocateRequest(undefined);
    closeSchemaSearch();
    clearRelationshipSearch("explore");
    setQueryDraftSeed(undefined);
    workbenchStore.getState().openSqlTab(snapshot.sourceId, {
      title: title ?? t("business.queryDetail"),
      sql,
    });
    setMode("database");
  }, [querySupported, snapshot, clearRelationshipSearch, setPreflightOpen, closeSchemaSearch, t, workbenchStore]);

  function draftFromContext(seed: Omit<QueryDraftSeed, "id">) {
    if (seed.sourceId !== snapshot?.sourceId || seed.snapshotId !== snapshot.id) return;
    setQueryDraftSeed({ ...seed, id: Date.now() });
    closeSchemaSearch();
    if (viewMode === "explore" || viewMode === "database") clearRelationshipSearch(viewMode);
    if (modelVisible) setPreflightOpen(false);
    workbenchStore.getState().openAiCanvasTab(seed.sourceId, { title: t("databaseWorkbench.aiCanvas") });
    setMode("database");
  }

  function searchResultPrivateAliases(query: string, table: TableDefinition, matchedAlias?: string): PersonalAlias[] {
    const records = aliasContext?.records ?? [];
    const tableKey = searchTableId(table.key);
    const normalized = normalizeSearchText(query);
    const result: PersonalAlias[] = [...matchingPersonalAliases(query, records)];
    const addUnique = (record: PersonalAlias) => {
      if (!result.some((item) => item.recordKey === record.recordKey && item.normalizedAlias === record.normalizedAlias)) {
        result.push(record);
      }
    };
    const matchedRecords = records.filter((record) => record.enabled && (
      (matchedAlias && record.alias === matchedAlias && record.tableKey === tableKey)
      || (normalized && record.tableKey === tableKey && record.normalizedAlias.includes(normalized))
    ));
    for (const record of matchedRecords) addUnique(record);
    if (matchedAlias || matchedRecords.length > 0) {
      const base = matchedRecords[0];
      const normalizedMatchedAlias = matchedAlias ? normalizeSearchText(matchedAlias) : "";
      if (normalizedMatchedAlias && !result.some((item) => item.normalizedAlias === normalizedMatchedAlias)) {
        addUnique({
          recordKey: base?.recordKey ?? `search-alias:${tableKey}:${normalizedMatchedAlias}`,
          alias: matchedAlias!,
          normalizedAlias: normalizedMatchedAlias,
          tableKey,
          enabled: true,
          sourceDisplayName: base?.sourceDisplayName ?? activeProfile?.displayName ?? snapshot?.database.name ?? "",
        });
      }
      if (normalized && !result.some((item) => item.normalizedAlias === normalized)) {
        addUnique(base
          ? { ...base, normalizedAlias: normalized }
          : {
            recordKey: `search-alias:${tableKey}:${normalized}`,
            alias: matchedAlias ?? query.trim(),
            normalizedAlias: normalized,
            tableKey,
            enabled: true,
            sourceDisplayName: activeProfile?.displayName ?? snapshot?.database.name ?? "",
          });
      }
    }
    return result;
  }

  function showRelatedTables(table: TableDefinition) {
    if (!snapshot || !(modelVisible || databaseVisible)) return;
    rememberWorkingTable(table);
    const query = searchStore.getState().query.trim();
    const privateAliases = searchResultPrivateAliases(query, table);
    closeSchemaSearch();
    setRelationshipSearches((current) => ({
      ...current,
      [databaseVisible ? "database" : "explore"]: {
        snapshot,
        mode,
        table,
        question: query,
        privateAliases: privateAliases.length ? privateAliases : undefined,
      },
    }));
  }

  function openSearchResultInQuery(result: SchemaSearchResult) {
    const { table } = result;
    if (!snapshot || !querySupported || historyPreview || recentSnapshots.data?.[0] !== snapshot.id) return;
    rememberWorkingTable(table);
    if (snapshot.database.databaseType === "sqlite" || settings.app.privacy.offlineMode
      || !settings.source?.ai.enabled || settings.source.ai.provider !== "openAiCompatible") {
      openTableInQuery(table);
      return;
    }
    const query = searchStore.getState().query.trim();
    const privateAliases = searchResultPrivateAliases(query, table, result.alias);
    draftFromContext({
      sourceId: snapshot.sourceId,
      snapshotId: snapshot.id,
      question: query,
      root: table.key,
      tables: [table.key],
      domainId: null,
      privateAliases: privateAliases.length ? privateAliases : undefined,
    });
  }

  function openSavedQuery(query?: SavedQuery) {
    if (!sourceId || !querySupported) return;
    workbenchStore.getState().openSqlTab(
      sourceId,
      query ? { savedQuery: { id: query.id, name: query.name }, sql: query.sql } : undefined,
    );
    setMode("database");
  }

  function deleteSavedQuery(query: SavedQuery) {
    if (!sourceId || !window.confirm(t("savedQueries.confirmDelete", { value0: query.name }))) return;
    if (deleteNamedQuery(sourceId, query.id)) {
      setSavedQueryCatalog({ sourceId, queries: listSavedQueries(sourceId) });
      workbenchStore.getState().detachSavedQuery(sourceId, query.id);
      const workspace = queryWorkspaceKey(sourceId);
      const session = loadQuerySession(workspace);
      if (session.savedQuery?.id === query.id) saveQuerySession(workspace, { ...session, savedQuery: undefined });
    } else publishNotice({ id: "saved-query-delete", title: t("savedQueries.storageError"), message: query.name, createdAt: new Date().toISOString() });
  }

  const openTable = useCallback((table: TableDefinition, pin = false, target = snapshot) => {
    if (!target || (runtime.data?.kind === "desktop" && (
      resolveCapability("read-only-query", runtime.data.kind, target.database.databaseType).status !== "supported"
      || (target === snapshot && livePaused)
    ))) return;
    if (target.sourceId === snapshot?.sourceId) learnTableAccess(table);
    workbenchStore.getState().openTableTab(target.sourceId, table.key.schema, table.key.name, { pin });
    setMode("database");
  }, [livePaused, learnTableAccess, runtime.data?.kind, snapshot, workbenchStore]);

  const documentObject = objectDocument && objectDocument.snapshot === snapshot ? findDocumentObject(snapshot, objectDocument.key) : undefined;
  const documentVisible = Boolean(documentObject && modelMode === "explore" && !preflightOpen);
  const activeRelationshipSearch = (modelVisible || databaseVisible) && !historyPreview
    && Object.values(relationshipSearches).some((search) => search && search.snapshot === snapshot && search.mode === mode);
  const modelRelationshipSearchOpen = !historyPreview && relationshipSearches.explore?.snapshot === snapshot
    && relationshipSearches.explore?.mode === modelMode;
  const bindings = settings.app.shortcuts.bindings;
  const desktopShortcuts = runtime.data?.kind === "desktop";
  const quitFromKeyboard = async () => {
    if (hasPendingCodeEdits(platform.codeReview)) { switchWorkspace("code"); return t("codeReview.edit.pending"); }
    if (!(await docsQuit.current())) { switchWorkspace("docs"); return t("docs.pending"); }
    if (!(await globalNote.prepareToQuit())) return t("globalNote.quitPending");
    if (hasPendingCodeEdits(platform.codeReview)) { switchWorkspace("code"); return t("codeReview.edit.pending"); }
    await platform.quitFromKeyboard?.();
  };
  const hasCodeWorkspace = Boolean(platform.codeReview && desktopShortcuts);
  const hasTerminalWorkspace = Boolean(platform.terminal && desktopShortcuts && runtime.data?.terminalAvailable);
  useTerminalFocusBridge(
    platform.terminal,
    Boolean(hasTerminalWorkspace && runtime.data?.distribution !== "macAppStore" && usesAppleKeyboard()),
  );
  const codeVisible = mode === "code" && hasCodeWorkspace;
  const showPendingCode = useEffectEvent(() => { if (hasCodeWorkspace) switchWorkspace("code"); });
  useEffect(() => {
    const show = () => showPendingCode();
    window.addEventListener("nodalstudio:code-pending", show);
    return () => window.removeEventListener("nodalstudio:code-pending", show);
  }, []);
  const terminalVisible = mode === "terminal" && hasTerminalWorkspace;
  const [quickTerminalDrawerOpen, setQuickTerminalDrawerOpen] = useState(false);
  const [quickTerminalDrawerMounted, setQuickTerminalDrawerMounted] = useState(false);
  useEffect(() => {
    if (!hasTerminalWorkspace) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasActiveKeyboardComposition(event.target)) return;
      if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.code === "Backquote") {
        if (mode === "terminal") return;
        event.preventDefault();
        setQuickTerminalDrawerMounted(true);
        setQuickTerminalDrawerOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasTerminalWorkspace, mode]);
  const agentsVisible = mode === "agents";
  const docsVisible = desktopShortcuts && mode === "docs";
  if (docsVisible && !docsMounted) setDocsMounted(true);
  if (codeVisible && !codeMounted) setCodeMounted(true);
  if (terminalVisible && !terminalMounted) setTerminalMounted(true);
  if (agentsVisible && !agentsMounted) setAgentsMounted(true);
  const [[codeLabel, codeKey], [agentsLabel, agentsKey], [terminalLabel, terminalKey],
    [modelLabel, modelKey], [databaseLabel, databaseKey], [docsLabel, docsKey]] = WORKSPACE_SHORTCUTS;
  const modeOptions = [
    { value: "code", command: "open-code", label: "codeView.title", icon: "codeDocument", shortcutLabel: codeLabel, available: hasCodeWorkspace },
    { value: "agents", command: "open-agents", label: "agentsWorkspace.title", icon: "agent", shortcutLabel: agentsLabel, available: true },
    { value: "terminal", command: "open-terminal", label: "terminal.title", icon: "terminal", shortcutLabel: terminalLabel, available: hasTerminalWorkspace },
    { value: "explore", command: "open-model", label: "navigation.model", icon: "canvas", shortcutLabel: modelLabel, available: true },
    { value: "database", command: "open-database", label: "navigation.database", icon: "database", shortcutLabel: databaseLabel, available: true },
    { value: "docs", command: "open-docs", label: "docs.title", icon: "documents", shortcutLabel: docsLabel, available: desktopShortcuts },
  ] as const;
  type TopbarModeValue = typeof modeOptions[number]["value"];
  const availableModeValues = modeOptions.filter((option) => option.available).map((option) => option.value);
  const rawStashedModes = useSyncExternalStore(subscribeNavigationStash, readNavigationStash, () => null);
  const stashedModeValues = normalizeNavigationStash(rawStashedModes, availableModeValues);
  const stashedModeSet = new Set<TopbarModeValue>(stashedModeValues);
  const stashDropRef = useRef<HTMLButtonElement>(null);
  const [stashDragState, setStashDragState] = useState<TopbarStashDragState>({ dragging: false, overTarget: false });
  const [modeContextMenu, setModeContextMenu] = useState<TopbarModeContextMenuState<TopbarModeValue> | null>(null);
  const stashMode = (value: TopbarModeValue, label: string) => {
    const result = stashNavigationMode(value, availableModeValues);
    if (!result.changed) return;
    announceNavigationFeedback({
      kind: "stashed",
      label,
      undo: () => {
        const undone = undoNavigationStash(result.previous, result.applied);
        if (undone) announceNavigationFeedback({ kind: "undone" });
        return undone;
      },
    });
  };
  const restoreMode = (value: TopbarModeValue, label: string) => {
    const result = restoreNavigationMode(value, availableModeValues);
    if (!result.changed) return;
    announceNavigationFeedback({
      kind: "restored",
      label,
      undo: () => {
        const undone = undoNavigationStash(result.previous, result.applied);
        if (undone) announceNavigationFeedback({ kind: "undone" });
        return undone;
      },
    });
  };
  const restoreAllModes = () => {
    const result = restoreAllNavigationModes(availableModeValues);
    if (!result.changed) return;
    announceNavigationFeedback({
      kind: "restored",
      label: t("navigation.stashAllLabel"),
      undo: () => {
        const undone = undoNavigationStash(result.previous, result.applied);
        if (undone) announceNavigationFeedback({ kind: "undone" });
        return undone;
      },
    });
  };
  const modeNavigation = useNavigationReorder("modes", "horizontal", availableModeValues, desktopShortcuts, {
    getElement: () => stashDropRef.current,
    canDrop: () => availableModeValues.length - stashedModeValues.length > 1,
    onDragStateChange: (nextState) => {
      if (nextState.dragging) setModeContextMenu(null);
      setStashDragState(nextState);
    },
    onDrop: (sourceId, label) => {
      const matched = modeOptions.find((option) => option.value === sourceId);
      if (matched) stashMode(matched.value, label || t(matched.label));
    },
  });
  const pinnedModeValues = modeNavigation.order.filter((value) => !stashedModeSet.has(value));
  const stashedOrderedModes = modeNavigation.order
    .filter((value) => stashedModeSet.has(value))
    .map((value) => modeOptions.find((option) => option.value === value)!);
  const orderedModes = pinnedModeValues.map((value, index) => ({
    ...modeOptions.find((option) => option.value === value)!,
    shortcut: desktopShortcuts ? [codeKey, agentsKey, terminalKey, modelKey, databaseKey, docsKey][index] : undefined,
  }));
  const workspaceBindings = orderedModes.map(({ command, shortcut }) => [command, shortcut] as const);
  const desktopShortcutRows = [
    ...orderedModes.flatMap(({ shortcutLabel, shortcut }) => shortcut ? [[shortcutLabel, shortcut] as const] : []),
    ...(desktopShortcuts ? [["globalNote.title", GLOBAL_NOTE_SHORTCUT] as const] : []),
  ];
  const workspaceShortcuts = desktopShortcutRows.map(([, shortcut]) => shortcut);
  const modeShortcut = (value: ViewMode) => orderedModes.find((option) => option.value === value)?.shortcut;
  const appShortcut = (binding?: string) => activeAppShortcut(binding, inSqlEditor, workspaceShortcuts);
  const settingsShortcut = appShortcut(bindings.openSettings);
  const refreshAvailable = Boolean(snapshot && runtime.data?.kind === "desktop" && !historyPreview && !networkOffline && refreshState !== "refreshing");
  const canvasAvailable = Boolean(snapshot && !preflightOpen && !documentVisible && !showingModelOntology
    && (mode === "explore" || (mode === "changes" && reviewView === "history" && changeSet && changesView === "diagram")));
  const focusCanvasAvailable = canvasAvailable && Boolean(currentTable) && !activeRelationshipSearch;
  const toggleLeftSidebar = useCallback(() => setLeftPanel(value => ({ ...value, expanded: !value.expanded })), []);
  const toggleRightInspector = useCallback(() => {
    const panelId = mode === "code"
      ? codeOutlineId
      : mode === "terminal"
        ? terminalDetailsId
        : mode === "agents"
          ? agentsWorkflowDrawerId
          : mode === "database" ? databaseIdentifiersId : undefined;
    if (panelId && document.getElementById(panelId)?.contains(document.activeElement)) rightSidebarToggle.current?.focus();
    if (mode === "code") {
      setCodeOutlineExpanded((expanded) => !expanded);
    } else if (mode === "terminal") {
      setTerminalDetailsExpanded((expanded) => !expanded);
    } else if (mode === "agents") {
      setAgentsWorkflowDrawerOpen((expanded) => !expanded);
    } else if (compact) {
      toggleCompact();
    } else if (mode === "database") {
      setDatabaseIdentifiersPanel((panel) => ({ ...panel, expanded: !panel.expanded }));
    } else if (preflightOpen) setPreflightDetailsExpanded(value => !value);
    else setRightPanel(value => ({ ...value, expanded: !value.expanded }));
  }, [agentsWorkflowDrawerId, codeOutlineId, databaseIdentifiersId, terminalDetailsId, mode, preflightOpen, compact, toggleCompact, setRightPanel]);
  const terminalOps = runtime.data?.opsSsh ? platform.ops : undefined;
  const canOpenProjectTerminal = hasTerminalWorkspace && runtime.data?.terminalProjectCwd === true;
  const activeCodeProject = useQuery({
    queryKey: codeReviewKeys.current,
    queryFn: () => platform.codeReview!.current(),
    enabled: hasCodeWorkspace,
    staleTime: 5_000,
  });
  const managedRepoKey = resolveCodeProjectRepoKey(activeCodeProject.data ?? null);
  const managedProjectId = activeCodeProject.data?.id;
  if (!agentsMounted && managedRepoKey && activeCodeProject.data?.git !== "folder"
    && runtime.data?.kind === "desktop" && runtime.data.distribution === "community") setAgentsMounted(true);
  const showManagedWorktrees = Boolean(managedRepoKey && managedProjectId && activeCodeProject.data?.git !== "folder"
    && runtime.data?.kind === "desktop" && runtime.data.distribution !== "macAppStore");
  const managedProjectChanges = useQuery({
    queryKey: codeReviewKeys.changes(managedProjectId ?? "none"),
    queryFn: () => platform.codeReview!.changes(managedProjectId!),
    enabled: showManagedWorktrees,
    networkMode: "always",
    retry: false,
  });
  const managedWorktreePath = managedProjectChanges.data?.git?.worktrees?.find((worktree) => worktree.current)?.path ?? null;
  const managedWorktrees = useManagedWorktreeHygiene(managedWorktreePath, showManagedWorktrees);
  const managedLinks = useManagedWorktreeLinks(managedRepoKey, showManagedWorktrees && Boolean(managedWorktrees.data?.entries.length));
  const worktreeMembers = useAgentPresence(agentPresenceStore, (state) => state.members);
  const projectManagedWorktrees = useMemo(
    () => buildManagedWorktreeItems(managedWorktrees.data?.entries ?? [], managedRepoKey, managedLinks.data, worktreeMembers),
    [managedLinks.data, managedRepoKey, managedWorktrees.data, worktreeMembers],
  );
  const [failedCheck, setFailedCheck] = useState<FailedCheck>();
  const [worktreeInspectRequest, setWorktreeInspectRequest] = useState<WorktreeInspectRequest | null>(null);
  const worktreeInspectNonce = useRef(0);
  const watchManagedWorktrees = platform.codeReview?.subscribeWorkspaceChanges;
  useEffect(() => {
    if (!showManagedWorktrees) return;
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    let timer: number | undefined;
    const refreshInventory = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: managedWorktreeHygieneKey });
      }, 250);
    };
    const refreshLinks = () => {
      void queryClient.invalidateQueries({ queryKey: managedWorktreeLinksKey });
    };
    const refreshInventoryAndLinks = () => { refreshLinks(); refreshInventory(); };
    window.addEventListener(AGENT_RECORDS_CHANGED_EVENT, refreshLinks);
    window.addEventListener(GITHUB_MANAGED_WORKTREES_CHANGED_EVENT, refreshInventoryAndLinks);
    void watchManagedWorktrees?.((event) => {
      if (event.projectId === managedProjectId && (event.gitChanged || event.worktreesChanged)) refreshInventory();
    }).then((stop) => {
      if (disposed) stop();
      else unsubscribe = stop;
    }).catch(() => {});
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      unsubscribe?.();
      window.removeEventListener(AGENT_RECORDS_CHANGED_EVENT, refreshLinks);
      window.removeEventListener(GITHUB_MANAGED_WORKTREES_CHANGED_EVENT, refreshInventoryAndLinks);
    };
  }, [managedProjectId, queryClient, showManagedWorktrees, watchManagedWorktrees]);

  const [pendingGitHubTaskUrl, setPendingGitHubTaskUrl] = useState<ParsedGitHubUrl | null>(null);
  const [externalTaskModalRequest, setExternalTaskModalRequest] = useState<{
    kind: "brief" | "changes" | "draftPr" | "reviewSummary" | "cleanWorktree" | "worktreeChanges";
    worktree?: { repoKey: string; path: string; view: "local" | "branch" | "auto" };
    task?: AgentTaskRecord;
    pipelineProof?: PipelineDraftPrProof;
    nonce: number;
  } | null>(null);
  const externalTaskModalNonceRef = useRef(0);
  const codeHasInspector = hasCodeWorkspace && typeof platform.codeReview?.documentOutline === "function"
    && runtime.data?.distribution !== "macAppStore";
  const codeInspectorAvailable = codeVisible && codeHasInspector;
  const workspaceInspector = codeInspectorAvailable
    ? { id: codeOutlineId, expanded: codeOutlineExpanded, label: t(codeOutlineExpanded ? "codeReview.hideInspector" : "codeReview.showInspector") }
    : terminalVisible
      ? { id: terminalDetailsId, expanded: terminalDetailsExpanded, label: t(terminalDetailsExpanded ? "terminal.hideDetails" : "terminal.showDetails") }
      : mode === "agents"
        ? { id: agentsWorkflowDrawerId, expanded: agentsWorkflowDrawerOpen, label: t("agentPipeline.projectActivity") }
        : mode === "database"
          ? {
            id: databaseIdentifiersId,
            expanded: inspectorExpanded,
            label: t(inspectorExpanded ? "databaseWorkbench.identifiers.hide" : "databaseWorkbench.identifiers.show"),
          }
          : undefined;
  const rightSidebarAvailable = modelInspectorVisible || Boolean(workspaceInspector);
  const rightInspectorShortcut = rightSidebarAvailable ? appShortcut(bindings.toggleRightInspector) : undefined;
  function openCodeReview() {
    if (!hasCodeWorkspace) return;
    setToolsOpen(false);
    switchWorkspace("code");
  }
  const systemFiles = useSystemFiles(hasCodeWorkspace ? platform.codeReview : undefined, codeVisible, openCodeReview, docsVisible);
  function handleOpenCodeLocation(target: CodeGraphLocationTarget) {
    if (!hasCodeWorkspace) return;
    if (queryClient.getQueryData<CodeReviewProject | null>(codeReviewKeys.current)?.id !== target.projectId) return;
    setCodeFileOpenRequest({
      projectId: target.projectId,
      path: target.path,
      position:
        target.line !== null && target.line !== undefined && Number.isFinite(target.line)
          ? { line: Math.max(0, Math.floor(target.line) - 1), character: 0 }
          : undefined,
    });
    openCodeReview();
  }
  function handleOpenGitHubUrl(ref: ParsedGitHubUrl) {
    if (!hasCodeWorkspace) return;
    setPendingGitHubTaskUrl(ref);
    openCodeReview();
  }
  const openExternalUrl = useCallback((url: string) => {
    openPlatformExternalUrl(url);
  }, []);
  function requestExternalTaskModal(
    kind: "brief" | "changes" | "draftPr" | "reviewSummary" | "cleanWorktree",
    task?: AgentTaskRecord,
    pipelineProof?: PipelineDraftPrProof,
  ) {
    if (!hasCodeWorkspace) return;
    externalTaskModalNonceRef.current += 1;
    setExternalTaskModalRequest({
      kind,
      task,
      pipelineProof,
      nonce: externalTaskModalNonceRef.current,
    });
    openCodeReview();
  }
  function inspectManagedWorktree(path: string | null) {
    if (!managedRepoKey) return;
    worktreeInspectNonce.current += 1;
    setWorktreeInspectRequest({ repoKey: managedRepoKey, path, nonce: worktreeInspectNonce.current });
    switchWorkspace("agents");
  }
  function openManagedWorktreeChanges(
    path: string,
    view: "local" | "branch" | "auto",
    originTask?: DocTaskReturnTarget,
  ) {
    if (!managedRepoKey || !hasCodeWorkspace) return;
    setDocsReturnTask(
      originTask && originTask.repo === managedRepoKey ? originTask : undefined,
    );
    externalTaskModalNonceRef.current += 1;
    setExternalTaskModalRequest({
      kind: "worktreeChanges",
      worktree: { repoKey: managedRepoKey, path, view },
      nonce: externalTaskModalNonceRef.current,
    });
    openCodeReview();
  }
  function handleOpenActiveTaskChanges(task: AgentTaskRecord) {
    const originTask: DocTaskReturnTarget = {
      repo: task.repoKey,
      taskId: task.id,
      revision: task.revision,
      title: task.title,
    };
    if (task.deviceWorktreePath) {
      openManagedWorktreeChanges(task.deviceWorktreePath, "local", originTask);
      return;
    }
    setDocsReturnTask(originTask.repo === managedRepoKey ? originTask : undefined);
    requestExternalTaskModal("changes", task);
  }
  function sendTerminalDraft(payload: TerminalAgentHandoffPayload) {
    const { prompt, notice, switchToWorkspace, cwd, attachment, additionalAttachment } = payload;
    const attachments = attachment ? [attachment] : [];
    if (additionalAttachment) attachments.push(additionalAttachment);
    return sendPromptToAgent({
      source: "terminal-output", deliveryMode: "attach", prompt, notice, switchToWorkspace,
      sourceCwd: cwd ?? null,
      attachments: attachments.length ? attachments : undefined,
    });
  }
  function openTerminal() {
    if (!hasTerminalWorkspace) return;
    setToolsOpen(false);
    switchWorkspace("terminal");
  }
  function openTerminalAt(target: { cwd?: string; relativePath?: string; title?: string; command?: string }) {
    if (!hasTerminalWorkspace) return;
    terminalRequestSeq.current += 1;
    setTerminalOpenRequest({ id: terminalRequestSeq.current, ...target });
    setToolsOpen(false);
    switchWorkspace("terminal");
  }
  // A bound agent can load a second copy of the same snapshot over IPC.
  // Navigating back to that copy must preserve history and local-only mode.
  function agentNavigationSnapshot(candidate = snapshot) {
    return snapshot && candidate?.sourceId === snapshot.sourceId && candidate.id === snapshot.id
      ? snapshot : candidate;
  }
  function openAgentSqlInQuery(sql: string, candidate?: DatabaseSnapshot) {
    const target = agentNavigationSnapshot(candidate);
    if (!target || resolveCapability("read-only-query", runtime.data?.kind, target.database.databaseType).status !== "supported") return;
    if (target !== snapshot) handleCapture({ snapshot: target, stored: false, changeSet: null }, true);
    setQueryDraftSeed(undefined);
    workbenchStore.getState().openSqlTab(target.sourceId, { sql });
    switchWorkspace("database");
  }
  function openDatabaseFromAgents() {
    setLeftPanel((current) => ({ ...current, expanded: true }));
    switchWorkspace("database");
  }
  function sendPromptToAgent(request: Omit<AgentPromptRequest, "id">) {
    if (request.source === "docs" && request.originRepoKey !== managedRepoKey) return false;
    const { id, accepted, head } = agentInbox.enqueue({
      ...request, originRepoKey: managedRepoKey ?? undefined,
      originDatabase: snapshot && (request.tableContext || request.source === "query-sql" || request.source === "query-error")
        ? [snapshot.database.name, snapshot.sourceId, snapshot.fingerprint].join(" · ") : undefined,
    });
    if (!accepted) {
      setReceipt({ id, state: "rejected", detail: t("handoff.full") });
      return false;
    }
    setReceipt({ id, state: "queued", detail: "" });
    setAgentPromptRequest(head);
    setToolsOpen(false);
    setAgentsMounted(true);
    if (request.switchToWorkspace !== false) {
      switchWorkspace("agents");
    }
    return true;
  }
  function findSnapshotTableByRef(ref: { schema: string; name: string }, target?: DatabaseSnapshot): TableDefinition | undefined {
    return target?.schemas.find((schema) => schema.name === ref.schema)?.tables.find((item) => item.key.name === ref.name);
  }
  function locateTableFromAgents(ref: { schema: string; name: string }, candidate?: DatabaseSnapshot) {
    const target = agentNavigationSnapshot(candidate);
    const table = findSnapshotTableByRef(ref, target);
    if (!target || !table) return;
    if (target !== snapshot) handleCapture({ snapshot: target, stored: false, changeSet: null }, true);
    locateTable(table, target);
  }
  function openTableInDatabaseFromAgents(ref: { schema: string; name: string }, candidate?: DatabaseSnapshot) {
    const target = agentNavigationSnapshot(candidate);
    if (!target || resolveCapability("read-only-query", runtime.data?.kind, target.database.databaseType).status !== "supported"
      || (target === snapshot && livePaused)) return;
    const table = findSnapshotTableByRef(ref, target);
    if (!table) return;
    if (target !== snapshot) handleCapture({ snapshot: target, stored: false, changeSet: null }, true);
    openTable(table, false, target);
  }
  function askAgentAboutTables(
    tableKeys: readonly { schema: string; name: string }[],
    source: "model" | "database",
  ) {
    const ids = [...new Set(tableKeys.map((key) => formatTableId(key.schema, key.name)))];
    if (!snapshot || ids.length === 0) return;
    const sep = i18n.locale === "zh-CN" ? "、" : ", ";
    const listText = ids.map((id) => `\`${id}\``).join(sep);
    sendPromptToAgent({
      source,
      tableContext: { sourceId: snapshot.sourceId, snapshotId: snapshot.id, ids },
      prompt: t("agentsWorkspace.tableAgentPromptLead", { tables: listText }),
      notice: t("agentsWorkspace.sentTablesToAgent", { count: ids.length }),
    });
  }
  const codeProjectId = activeCodeProject.data?.id;
  const codeDatabase = useCodeDatabaseReview({
    platform, snapshot, profile: activeProfile, parent: activeParentServer, environment: activeEnvironment,
    projectId: codeProjectId, mode, latest: aliasesLatest && !recentSnapshots.isError, querySupported,
    offline: !settingsAvailable || settings.app.privacy.offlineMode,
    locate(table, column) {
      setToolsOpen(false);
      if (column) locateColumn(table, column);
      else {
        locateTable(table);
        revealInspector();
      }
    },
    navigate(next) {
      if (next === "code") openCodeReview();
      else {
        // Bypass the normal switcher's automatic first table preview.
        closeSchemaSearch();
        setMode("database");
      }
    },
  });
  const mysqlEventSchedulerQuery = useQuery({
    queryKey: ["mysql-event-scheduler", snapshot?.sourceId, snapshot?.id],
    queryFn: () => platform.getMySqlEventSchedulerStatus(snapshot!.sourceId),
    enabled: Boolean(
      runtime.data?.kind === "desktop"
      && !livePaused
      && snapshot?.database.databaseType === "mySql"
      && mode === "database" && !codeDatabase.checking,
    ),
    retry: false,
  });
  const liveSavedQueries = useSavedQueries(snapshot?.sourceId, liveAdaptation);
  const codeTableLinks = useCodeTableLinks(codeProjectId, snapshot?.sourceId, snapshot?.id, liveAdaptation);
  const searchAssetLinks = useMemo(
    () => liveAdaptation
      ? mergeAssetLinks(extractSavedQueryAssetLinks(snapshot, liveSavedQueries), codeTableLinks, snapshot)
      : [],
    [codeTableLinks, liveAdaptation, liveSavedQueries, snapshot],
  );
  const workingSetTables = useWorkingSetTables(snapshot?.sourceId, codeTableLinks, codeProjectId, liveAdaptation);
  const workingSetBridge = useMemo(
    () => liveAdaptation && codeProjectId && codeTableLinks.length
      ? { projectId: codeProjectId, codeLinks: codeTableLinks }
      : undefined,
    [codeProjectId, codeTableLinks, liveAdaptation],
  );
  const searchContext = useMemo<SearchContext>(() => ({
    includeComments: Boolean(settings.source?.ai.includeComments),
    semantics: semanticsSettledSnapshot === snapshot
      ? { domainGroups: semantics.domainGroups, knowledge: settings.source?.ai.includeConfirmedSemantics ? semantics.knowledge : undefined }
      : undefined,
    assetLinks: liveAdaptation && searchAssetLinks.length ? searchAssetLinks : undefined,
    workingSetScores: liveAdaptation && workingSetTables.size ? workingSetTables : undefined,
  }), [liveAdaptation, searchAssetLinks, semantics, semanticsSettledSnapshot, settings.source, snapshot, workingSetTables]);
  const resolveCodeFile = platform.codeReview?.resolveFilePath;
  const terminalCodeNavigation: TerminalCodeNavigation | undefined = (mode === "terminal" || mode === "agents") && hasCodeWorkspace && codeProjectId && resolveCodeFile
    ? {
        projectId: codeProjectId,
        resolve: async (target, cwd) => {
          const path = await resolveCodeFile(codeProjectId, target.path, cwd);
          if (!path) return;
          const position = target.line === undefined ? undefined : { line: target.line - 1, character: (target.column ?? 1) - 1 };
          return { projectId: codeProjectId, path, position };
        },
        open: (target) => {
          if (queryClient.getQueryData<CodeReviewProject | null>(codeReviewKeys.current)?.id !== target.projectId) return;
          setCodeFileOpenRequest(target);
          openCodeReview();
        },
      }
    : undefined;

  const nativeSessionsAvailable = runtime.data?.kind === "desktop" && runtime.data.distribution !== "macAppStore";
  const paletteProjectLibrary = platform.codeReview?.projects;
  const paletteSavedProjects = useQuery({
    queryKey: codeReviewKeys.projects,
    queryFn: () => paletteProjectLibrary!.list(),
    enabled: commandPaletteOpen && nativeSessionsAvailable && Boolean(paletteProjectLibrary && activeCodeProject.data?.savedProjectId && !managedWorktreePath),
    staleTime: 10_000,
    retry: false,
  });
  const paletteProjectRoot = managedWorktreePath
    ?? (activeCodeProject.data?.savedProjectId
      ? paletteSavedProjects.data?.projects.find((item) => item.id === activeCodeProject.data?.savedProjectId)?.path ?? null
      : null);
  const paletteAgentSessions = useQuery({
    queryKey: ["command-palette-agent-sessions", paletteProjectRoot],
    queryFn: () => listLocalAgentSessions(paletteProjectRoot!, null, 0),
    enabled: commandPaletteOpen && nativeSessionsAvailable && Boolean(paletteProjectRoot),
    staleTime: 5_000,
    retry: false,
  });
  const paletteSessionById = useMemo(
    () => new Map((paletteAgentSessions.data ?? []).filter((session) => !session.compareRunId).map((session) => [session.localSessionId, session])),
    [paletteAgentSessions.data],
  );
  const conversationCommands: AppCommand<WorkspaceCommandId>[] = useMemo(
    () => [...paletteSessionById.values()].map((session) => {
      const title = isUntitledConversation(session) ? t("agentsWorkspace.sessions.untitled") : session.title;
      const detail = [session.branch || session.worktreePath?.split(/[/\\]/).filter(Boolean).at(-1), session.engine].filter(Boolean).join(" · ");
      return {
        id: `agent-session:${session.localSessionId}` as WorkspaceCommandId,
        group: "conversations",
        icon: "agent",
        label: title,
        detail: detail || undefined,
        keywords: [title, session.branch, session.worktreePath, session.engine, "agent conversation session 会话 智能体"].filter(Boolean).join(" "),
      };
    }),
    [paletteSessionById, t],
  );

  const codeWordWrap = useCodeReviewLayout(codeLayoutStore, (state) => state.wordWrap);
  const codeHasProject = Boolean(activeCodeProject.data);
  const codeCanSearch = codeHasProject && (platform.codeReview?.searchContent !== undefined || platform.codeReview?.streamSearchContent !== undefined);
  const codeHasGit = activeCodeProject.data?.git === "ready" || activeCodeProject.data?.git === "noBaseline";
  const codeViewMenu = useMemo(() => codeVisible && !settingsOpen && !ddlPreviewOpen && !commandPaletteOpen
    ? { project: codeHasProject, search: codeCanSearch, git: codeHasGit, wordWrap: codeWordWrap } : null,
  [codeVisible, settingsOpen, ddlPreviewOpen, commandPaletteOpen, codeHasProject, codeCanSearch, codeHasGit, codeWordWrap]);
  useEffect(() => {
    void platform.syncCodeViewMenu?.(codeViewMenu).catch(() => {});
  }, [codeViewMenu]);

  const commands: AppCommand<WorkspaceCommandId>[] = [
    { id: "word-wrap", group: "view", icon: "codeDocument", label: t("settings.codeShortcut.wrap"), keywords: "word wrap line wrapping 自动换行 折行",
      available: codeVisible, shortcut: formatCommandShortcut(CODE_SHORTCUTS["word-wrap"], appleKeyboard) },
    { id: "files", group: "view", icon: "folder", label: t("codeReview.files"), keywords: "explorer file tree 文件资源管理器 目录树",
      available: codeVisible && codeHasProject, shortcut: formatCommandShortcut(CODE_SHORTCUTS.files, appleKeyboard) },
    { id: "project-search", group: "view", icon: "search", label: t("codeReview.searchProject"), keywords: "project search files 项目搜索",
      available: codeVisible && codeCanSearch, shortcut: formatCommandShortcut(CODE_SHORTCUTS["project-search"], appleKeyboard) },
    { id: "changes", group: "view", icon: "git", label: t("codeReview.changesLabel"), keywords: "git source control changes 源代码管理 版本控制 改动",
      available: codeVisible && codeHasGit, shortcut: formatCommandShortcut(CODE_SHORTCUTS.changes, appleKeyboard) },
    { id: "search", group: "view", icon: "search", label: t(mode === "code" ? "codeReview.find" : "navigation.searchSchema"), keywords: "find code table column 搜索 查找 代码 表 字段",
      available: mode === "code" || Boolean(snapshot), shortcut: appShortcut(bindings.focusSearch) },
    ...modeOptions.map(({ command, icon, shortcutLabel, available, value }): AppCommand<WorkspaceCommandId> => ({
      id: command, group: "view", icon, label: t(value === "code" ? "codeReview.title" : value === "terminal" ? "terminal.title" : shortcutLabel),
      available, shortcut: modeShortcut(value), keywords: {
        docs: "docs markdown notes wiki 文档 资料",
        code: "repository source SQL changes review 仓库 代码 审阅",
        agents: "agent ai codex claude antigravity opencode 智能体 助手",
        terminal: "shell console zsh bash powershell cli 终端 命令行",
        explore: "ER diagram 关系图",
        database: "browse table rows SQL query editor 浏览数据 查询 编辑器",
      }[value],
    })),
    { id: "open-ontology", group: "view", icon: "relationships", label: t("navigation.openOntology"), keywords: "business definitions 业务口径",
      available: Boolean(ontologySnapshot) },
    { id: "open-note", group: "view", icon: "stickyNote", label: t("globalNote.title"), keywords: "sticky scratchpad markdown notes 便签 临时 笔记",
      available: desktopShortcuts, shortcut: GLOBAL_NOTE_SHORTCUT },
    { id: "new-sql-tab", group: "structure", icon: "codeDocument", label: t("databaseWorkbench.newSqlCommand"), keywords: "SQL query new tab editor 新建 查询 标签页",
      available: Boolean(mode === "database" && desktopShortcuts && querySupported && !historyPreview && snapshot),
      shortcut: formatCommandShortcut(databaseNewSqlShortcut(), appleKeyboard) },
    { id: "toggle-left", group: "view", icon: "list", label: t("navigation.toggleLeftSidebar"), keywords: "collapse expand sidebar 展开 收起 导航",
      shortcut: appShortcut(bindings.toggleLeftSidebar) },
    { id: "toggle-right", group: "view", icon: workspaceInspector ? "sidebarRight" : "split",
      label: workspaceInspector?.label ?? t("navigation.toggleRightInspector"),
      keywords: "collapse expand details outline checks 展开 收起 属性 右侧栏 大纲 检查",
      available: rightSidebarAvailable, shortcut: rightInspectorShortcut },
    { id: "fit", group: "view", icon: "fit", label: t("navigation.fitERCanvas"), keywords: "zoom model 缩放 适应 完整",
      available: canvasAvailable, shortcut: appShortcut(bindings.fitCanvas) },
    { id: "view-all", group: "view", icon: "table", label: t("navigation.viewAllDatabaseTables"), keywords: "fit current view exit focus 适配当前视图 退出聚焦", available: canvasAvailable },
    { id: "focus-selected", group: "view", icon: "select", label: t("navigation.focusSelectedTable"), keywords: "isolate relationship table 关系 邻居",
      available: focusCanvasAvailable, shortcut: appShortcut(bindings.focusSelectedTable) },
    { id: "relayout", group: "view", icon: "canvas", label: t("navigation.reLayoutERCanvas"), keywords: "auto layout 整理 排列",
      available: canvasAvailable, shortcut: appShortcut(bindings.relayoutCanvas) },
    { id: "ddl-preview", group: "structure", icon: "import", label: t("navigation.openReadOnlyDDLPreview"), keywords: "SQL file clipboard PostgreSQL MySQL import 导入 文件 剪贴板" },
    { id: "refresh", group: "structure", icon: "refresh", label: t(mode === "code" ? "codeReview.refresh" : "navigation.refreshSchema"), keywords: "refresh project database snapshot 刷新 项目 数据库 快照",
      available: mode === "code" || refreshAvailable, shortcut: appShortcut(bindings.refreshSchema) },
    { id: "preflight", group: "structure", icon: "preflight", label: t("navigation.openStructurePreflight"), keywords: "schema check validation PostgreSQL MySQL 检查 验证",
      available: Boolean(snapshot && !preflightOpen) },
    { id: "review", group: "structure", icon: "report", label: t("navigation.reviewChanges"), keywords: "change review ontology 变更 本体 口径",
      available: Boolean(ontologySnapshot && (mode !== "changes" || reviewView !== "review")) },
    { id: "settings", group: "settings", icon: "settings", label: t("navigation.openSettings"), keywords: "preferences general 偏好 通用",
      shortcut: settingsShortcut },
    { id: "settings-git", group: "settings", icon: "git", label: t("navigation.openGitSettings"), keywords: "repository merge conflict 仓库 合并 冲突" },
    { id: "settings-ai", group: "settings", icon: "ai", label: t("navigation.openAISettings"), keywords: "provider model explanation 提供方 模型 解释" },
    { id: "capabilities", group: "settings", icon: "grid", label: t("navigation.openCapabilityMatrix"), keywords: "support PostgreSQL MySQL SQLite Desktop Web limitations 功能 支持 范围" },
    ...conversationCommands,
  ];

  function switchWorkspace(next: ViewMode) {
    setToolsOpen(false);
    closeSchemaSearch();
    writeSavedWorkspaceMode(next === "changes" ? "explore" : next);
    if (next === "database" && snapshot) {
      const stack = workbenchStore.getState().ensureSource(snapshot.sourceId);
      if (stack.tabs.length === 0 && browsableTable) {
        openTable(browsableTable);
        return;
      }
    }
    setMode(next);
  }

  function openModel() {
    if (modelVisible) {
      setPreflightOpen(false);
      clearRelationshipSearch("explore");
    }
    switchWorkspace(modelVisible ? "explore" : modelMode);
  }

  function selectWorkspace(next: TopbarModeValue) {
    if (next === "code") return openCodeReview();
    if (next === "terminal") return openTerminal();
    if (next === "explore") return openModel();
    switchWorkspace(next);
  }

  function runWorkspaceCommand(id: WorkspaceCommandId) {
    if (id.startsWith("agent-session:")) {
      const session = paletteSessionById.get(id.slice("agent-session:".length));
      if (!session) return;
      openAgentConversationNonce.current += 1;
      setOpenAgentConversation({ session, nonce: openAgentConversationNonce.current });
      switchWorkspace("agents");
      return;
    }
    switch (id) {
      case "open-model": return openModel();
      case "open-ontology":
        setOntologySelection(undefined);
        setObjectDocument(undefined);
        setPreflightOpen(false);
        clearRelationshipSearch("explore");
        setModelSubView("ontology");
        return switchWorkspace("explore");
      case "open-database": return switchWorkspace("database");
      case "open-note": return globalNote.setOpen(true);
      case "new-sql-tab":
        if (mode === "database" && desktopShortcuts && querySupported && !historyPreview && snapshot) {
          window.dispatchEvent(new Event("nodalstudio:database-new-sql-tab"));
        }
        return;
      case "word-wrap":
        if (codeVisible) codeLayoutStore.getState().toggleWordWrap();
        return;
      case "files":
      case "project-search":
      case "changes":
        if (codeVisible) dispatchCodeShortcut(id);
        return;
      case "open-code": return openCodeReview();
      case "open-terminal": return openTerminal();
      case "open-docs": return switchWorkspace("docs");
      case "open-agents": return switchWorkspace("agents");
      case "search":
        if (mode === "code") { window.dispatchEvent(new Event("nodalstudio:code-find")); return; }
        return openSchemaSearch();
      case "toggle-left":
        if (mode === "docs") { setDocsSidebar((open) => !open); return; }
        if (mode === "code") {
          if (document.getElementById(codeSidebarId)?.contains(document.activeElement)) leftSidebarToggle.current?.focus();
          setCodeSidebarExpanded((expanded) => !expanded);
          return;
        }
        if (mode === "terminal") {
          if (document.getElementById(terminalSidebarId)?.contains(document.activeElement)) leftSidebarToggle.current?.focus();
          setTerminalSidebarExpanded((expanded) => !expanded);
          return;
        }
        if (mode === "agents") {
          if (document.getElementById(agentsSidebarId)?.contains(document.activeElement)) leftSidebarToggle.current?.focus();
          setAgentsSidebarExpanded((expanded) => !expanded);
          return;
        }
        return toggleLeftSidebar();
      case "toggle-right": return toggleRightInspector();
      case "fit": window.dispatchEvent(new Event("nodalstudio:fit-canvas")); return;
      case "view-all": window.dispatchEvent(new Event("nodalstudio:view-all-tables")); return;
      case "focus-selected": window.dispatchEvent(new Event("nodalstudio:focus-selected-table")); return;
      case "relayout": window.dispatchEvent(new Event("nodalstudio:relayout-canvas")); return;
      case "ddl-preview":
        leaveSettings(() => setDdlPreviewOpen(true, commandPaletteTrigger.current));
        return;
      case "refresh":
        if (mode === "code") { window.dispatchEvent(new Event("nodalstudio:code-refresh")); return; }
        void refreshActive(); return;
      case "preflight": return setPreflightOpen(true);
      case "review": return openChangeReview();
      case "settings": return openSettings();
      case "settings-git": return openSettings("git");
      case "settings-ai": return openSettings("ai");
      case "capabilities": return openSettings("capabilities");
    }
  }
  const codeChord = useRef(0);
  function closeCodeTabs() {
    const all = codeChord.current > performance.now();
    codeChord.current = 0;
    dispatchCodeShortcut(all ? "close-all-tabs" : "close-tab");
  }
  function createWorkspaceTab() {
    if (ddlPreviewOpen || commandPaletteOpen || document.querySelector("dialog[open], [aria-modal='true']")
      || hasActiveKeyboardComposition(document.activeElement)) return;
    if (mode === "docs") { window.dispatchEvent(new Event("nodalstudio:docs-new")); return; }
    if (mode === "terminal" && hasTerminalWorkspace) {
      window.dispatchEvent(new Event("nodalstudio:terminal-new-tab"));
      return;
    }
    if (mode === "database" && desktopShortcuts && querySupported && !historyPreview && snapshot) {
      window.dispatchEvent(new Event("nodalstudio:database-new-sql-tab"));
    }
  }
  const receiveDocsReply = useEffectEvent((event: Event) => {
    if (!desktopShortcuts) return;
    setDocsReply({ text: (event as CustomEvent<string>).detail });
    switchWorkspace("docs");
  });
  useEffect(() => {
    window.addEventListener("nodalstudio:save-reply", receiveDocsReply);
    return () => window.removeEventListener("nodalstudio:save-reply", receiveDocsReply);
  }, []);
  const nativeNewTab = useEffectEvent(createWorkspaceTab);
  const nativeCodeView = useEffectEvent((action: CodeViewAction) => {
    if (!codeViewMenu || document.querySelector("dialog[open], [aria-modal='true']") || hasActiveKeyboardComposition(document.activeElement)) {
      // macOS checks the item before delivery. Undo that change when a modal owns input.
      if (action === "word-wrap") void platform.syncCodeViewMenu?.(codeViewMenu).catch(() => {});
      return;
    }
    if (action === "command-palette") openCommandPalette();
    else runWorkspaceCommand(action);
  });
  const nativeToggleInspector = useEffectEvent(() => {
    if (!rightSidebarAvailable || settingsOpen || ddlPreviewOpen || commandPaletteOpen
      || document.querySelector("dialog[open], [aria-modal='true']")
      || hasActiveKeyboardComposition(document.activeElement)) return;
    toggleRightInspector();
  });
  const nativeCloseShortcut = useEffectEvent((closeWindow: () => void) => {
    if (hasActiveKeyboardComposition(document.activeElement)) return;
    if (mode === "docs" && !document.activeElement?.closest(".global-note-panel")) { window.dispatchEvent(new Event("nodalstudio:docs-close")); return; }
    if (document.activeElement?.closest(".global-note-panel")) {
      globalNote.dismiss();
      return;
    }
    if (mode === "terminal") {
      if (!ddlPreviewOpen && !commandPaletteOpen && !document.querySelector("dialog[open], [aria-modal='true']")) {
        window.dispatchEvent(new Event("nodalstudio:terminal-close"));
      }
      return;
    }
    if (mode === "database") {
      if (!ddlPreviewOpen && !commandPaletteOpen && !document.querySelector("dialog[open], [aria-modal='true']")) {
        const stack = snapshot ? workbenchStore.getState().stacksBySource[snapshot.sourceId] : undefined;
        if (stack?.activeTabId) {
          window.dispatchEvent(new Event("nodalstudio:database-close-tab"));
          return;
        }
      }
      return;
    }
    if (mode !== "code") {
      closeWindow();
    } else if (!ddlPreviewOpen && !commandPaletteOpen && !document.querySelector("dialog[open], [aria-modal='true']")) {
      closeCodeTabs();
    }
  });
  useEffect(() => observeKeyboardComposition(document), []);
  useEffect(() => {
    const unlistenAudit = platform.onWriteAuditFailure?.((id) => {
      setAuditFailure(id);
      const message = translate("connectionSafety.auditFailed");
      setNotices((previous) => [{ id: `audit-${id}`, title: message, message: id, createdAt: new Date().toISOString() }, ...previous].slice(0, 50));
    });
    const unlisten = platform.onNativeCloseShortcut?.((closeWindow) => nativeCloseShortcut(closeWindow));
    const unlistenNewTab = platform.onNativeNewTabShortcut?.(() => nativeNewTab());
    const unlistenCodeView = platform.onNativeCodeView?.((action) => nativeCodeView(action));
    const unlistenToggleInspector = platform.onNativeToggleInspector?.(() => nativeToggleInspector());
    const unlistenSelectAll = platform.onNativeSelectAll?.(() => {
      performScopedSelectAll();
    });
    return () => {
      void unlisten?.then((dispose) => dispose(), () => {});
      void unlistenAudit?.then((dispose) => dispose(), () => {});
      void unlistenNewTab?.then((dispose) => dispose(), () => {});
      void unlistenCodeView?.then((dispose) => dispose(), () => {});
      void unlistenToggleInspector?.then((dispose) => dispose(), () => {});
      void unlistenSelectAll?.then((dispose) => dispose(), () => {});
    };
  }, [translate]);
  useEffect(() => { codeChord.current = 0; }, [mode]);

  const revealTerminalCommand = useRef<((paneId: string, commandId: string) => boolean) | null>(null);
  const terminalTabSelector = useRef<((index: number, lastIfFewer: boolean) => void) | null>(null);
  const numberBadges = useNumberShortcuts({
    enabled: desktopShortcuts && !ddlPreviewOpen && !commandPaletteOpen,
    apple: appleKeyboard,
    terminalVisible,
    switchWorkspace: (index) => {
      const option = orderedModes[index];
      if (option) runWorkspaceCommand(option.command);
    },
    selectTerminalTab: (index, lastIfFewer) => terminalTabSelector.current?.(index, lastIfFewer),
  });

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || isKeyboardComposing(event)) return;
      const target = event.target instanceof Element ? event.target : null;
      const modA = (appleKeyboard ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
        && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "a";
      if (modA) {
        if (performScopedSelectAll({ activeElement: target ?? document.activeElement, allowNativeInput: true })) {
          event.preventDefault();
          return;
        }
      }
      if (ddlPreviewOpen || commandPaletteOpen) return;
      if (target?.closest(".global-note-panel")) {
        if (!appleKeyboard && matchesCodeShortcut(event, CODE_SHORTCUTS["close-tab"], false)) {
          event.preventDefault();
          if (!event.repeat) globalNote.dismiss();
        }
        return;
      }
      if (target?.closest("dialog[open], [aria-modal='true']")) return;
      const inTerminal = (mode === "terminal" || mode === "agents") && Boolean(target?.closest(".xterm"));
      if (mode === "terminal" && matchesCodeShortcut(event, terminalNewTabShortcut(appleKeyboard), appleKeyboard)) {
        event.preventDefault();
        if (!event.repeat) createWorkspaceTab();
        return;
      }
      if (mode === "database" && desktopShortcuts && matchesDatabaseNewSqlShortcut(event, appleKeyboard)) {
        if (querySupported && !historyPreview && snapshot) {
          event.preventDefault();
          if (!event.repeat) createWorkspaceTab();
        }
        return;
      }
      if (mode === "database" && desktopShortcuts && matchesCodeShortcut(event, CODE_SHORTCUTS["close-tab"], appleKeyboard)) {
        const stack = snapshot ? workbenchStore.getState().stacksBySource[snapshot.sourceId] : undefined;
        if (stack?.activeTabId) {
          event.preventDefault();
          if (!event.repeat) window.dispatchEvent(new Event("nodalstudio:database-close-tab"));
        }
        return;
      }
      if (mode === "database" && desktopShortcuts && matchesCodeShortcut(event, CODE_SHORTCUTS["reopen-tab"], appleKeyboard)) {
        event.preventDefault();
        if (!event.repeat) window.dispatchEvent(new Event("nodalstudio:database-reopen-tab"));
        return;
      }
      if (mode === "code" && matchesCodeShortcut(event, CODE_SHORTCUTS["close-tab"], appleKeyboard)) {
        event.preventDefault();
        if (!event.repeat) closeCodeTabs();
        return;
      }
      if (mode === "code" && !["Meta", "Control", "Shift", "Alt"].includes(event.key)) codeChord.current = 0;
      if (!event.metaKey && !event.ctrlKey) {
        if (inTerminal) return;
        const codeWhileEditing = (mode === "code" && (
          /^F\d+$/.test(event.key)
          || matchesCodeShortcut(event, CODE_SHORTCUTS["word-wrap"], appleKeyboard)
          || (!appleKeyboard && tabIndexShortcutDigit(event, false) !== null)
        )) || (mode === "database" && desktopShortcuts && !appleKeyboard && tabIndexShortcutDigit(event, false) !== null);
        if (!codeWhileEditing
          && target?.closest("input, textarea, select, [contenteditable='true']")) return;
        if (event.key === "Enter" && target?.closest("button, a[href], summary, [role='button'], [role='tab'], [role='option']")) return;
      }
      if (mode === "code" && platform.codeReview?.paths && matchesCodeShortcut(event, "Mod+P", appleKeyboard)) {
        event.preventDefault();
        if (!event.repeat) window.dispatchEvent(new Event("nodalstudio:code-quick-open"));
        return;
      }
      if (matchesShortcut(event, COMMAND_PALETTE_SHORTCUT) || (mode === "code" && matchesCodeShortcut(event, "F1", appleKeyboard))) {
        event.preventDefault();
        if (!event.repeat) openCommandPalette();
        return;
      }
      const platformModifier = appleKeyboard ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const workspaceAction = platformModifier && !(appleKeyboard && terminalVisible && desktopShortcuts)
        && workspaceBindings.find(([, binding]) => binding && matchesShortcut(event, binding));
      if (workspaceAction) {
        event.preventDefault();
        if (!event.repeat) runWorkspaceCommand(workspaceAction[0]);
        return;
      }
      if (inTerminal) {
        if (matchesCodeShortcut(event, "Mod+B", appleKeyboard)) {
          event.preventDefault();
          if (!event.repeat) runWorkspaceCommand("toggle-left");
          return;
        }
        const settingsBinding = appShortcut(bindings.openSettings);
        if (settingsBinding && matchesShortcut(event, settingsBinding)) {
          event.preventDefault();
          if (!event.repeat) runWorkspaceCommand("settings");
        } else if (rightInspectorShortcut && matchesCodeShortcut(event, rightInspectorShortcut, appleKeyboard)) {
          event.preventDefault();
          if (!event.repeat) runWorkspaceCommand("toggle-right");
        }
        return;
      }
      const bindingsByCommand: [WorkspaceCommandId, string | undefined][] = [
        ["settings", bindings.openSettings],
        ["search", mode !== "docs" && (mode === "code" || snapshot) ? bindings.focusSearch : undefined],
        ["refresh", mode !== "docs" && (mode === "code" || refreshAvailable) ? bindings.refreshSchema : undefined],
        ["toggle-left", bindings.toggleLeftSidebar],
        ["toggle-right", rightSidebarAvailable ? bindings.toggleRightInspector : undefined],
        ["fit", canvasAvailable ? bindings.fitCanvas : undefined],
        ["focus-selected", focusCanvasAvailable ? bindings.focusSelectedTable : undefined],
        ["relayout", canvasAvailable ? bindings.relayoutCanvas : undefined],
      ];
      const action = bindingsByCommand.find(([, binding]) => {
        const shortcut = appShortcut(binding);
        return shortcut && matchesShortcut(event, shortcut);
      });
      if (action) {
        event.preventDefault();
        if (!event.repeat) runWorkspaceCommand(action[0]);
        return;
      }
      if ((mode === "code" || mode === "terminal") && matchesCodeShortcut(event, "Mod+B", appleKeyboard)) {
        event.preventDefault();
        if (!event.repeat) runWorkspaceCommand("toggle-left");
        return;
      }
      if (mode === "database" && desktopShortcuts) {
        const dbTabDigit = tabIndexShortcutDigit(event, appleKeyboard);
        if (dbTabDigit !== null) {
          event.preventDefault();
          if (!event.repeat) window.dispatchEvent(new CustomEvent("nodalstudio:database-select-tab", {
            detail: { index: dbTabDigit - 1, last: dbTabDigit === 9 },
          }));
          return;
        }
        const cycleWithTab = event.key === "Tab" && event.ctrlKey && !event.metaKey && !event.altKey;
        const dbTabDirection = tabCycleBracketDirection(event, appleKeyboard)
          ?? (cycleWithTab ? (event.shiftKey ? -1 : 1) : null);
        if (dbTabDirection !== null) {
          event.preventDefault();
          if (!event.repeat) window.dispatchEvent(new CustomEvent("nodalstudio:database-cycle-tab", {
            detail: { delta: dbTabDirection },
          }));
          return;
        }
      }
      if (mode !== "code" || event.repeat) return;
      const codeTabDigit = tabIndexShortcutDigit(event, appleKeyboard);
      if (codeTabDigit !== null) {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent("nodalstudio:code-select-tab", {
          cancelable: true,
          detail: { index: codeTabDigit - 1, last: codeTabDigit === 9 },
        }));
        return;
      }
      const codeBracketDir = tabCycleBracketDirection(event, appleKeyboard);
      if (codeBracketDir !== null) {
        if (dispatchCodeShortcut(codeBracketDir < 0 ? "previous-tab" : "next-tab")) {
          event.preventDefault();
        }
        return;
      }
      if (matchesCodeShortcut(event, "Mod+K", appleKeyboard)) {
        codeChord.current = performance.now() + 1500;
        event.preventDefault();
        return;
      }
      const codeShortcut = (Object.keys(CODE_SHORTCUTS) as CodeShortcut[]).find((shortcut) => {
        if (shortcut === "definition-back" && !appleKeyboard) return matchesCodeShortcut(event, "Alt+ArrowLeft", false);
        return matchesCodeShortcut(event, CODE_SHORTCUTS[shortcut], appleKeyboard);
      });
      if (codeShortcut && dispatchCodeShortcut(codeShortcut)) {
        event.preventDefault();
      }
    }
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  });
  const openObjectDocument = useCallback((key: ObjectKey) => {
    if (!snapshot) return;
    setObjectDocument({ snapshot, key }); setModelSubView("er"); setMode("explore"); setPreflightOpen(false); clearRelationshipSearch("explore");
  }, [snapshot, clearRelationshipSearch, setPreflightOpen]);
  const closeObjectDocument = useCallback(() => setObjectDocument(undefined), []);
  const openDatabaseObject = useCallback((key: ObjectKey, definition = false, pin = false) => {
    if (!snapshot) return;
    if (key.kind === "table") {
      const target = snapshot.schemas.find((schema) => schema.name === key.schema)
        ?.tables.find((table) => table.key.name === key.name);
      if (target) rememberWorkingTable(target);
    }
    workbenchStore.getState().openObjectTab(snapshot.sourceId, key, { showDefinition: definition, pin });
    setMode("database");
  }, [rememberWorkingTable, snapshot, workbenchStore]);

  return (
    <I18nProvider value={i18n}>
    <LocalAdaptationEnabled.Provider value={adaptationEnabled}>
    <LocalSemanticEnabled.Provider value={semanticSearchEnabled}>
    <WorkingSetBridgeContext.Provider value={workingSetBridge}>
    <SearchAliasesContext.Provider value={aliasContext}>
    <DocsContext.Provider value={desktopShortcuts ? {
      repo: managedRepoKey ?? undefined, project: activeCodeProject.data?.name, library: platform.codeReview?.projects,
      projectRoot: managedWorktreePath ?? undefined, savedProjectId: activeCodeProject.data?.savedProjectId,
      canTask: runtime.data?.distribution === "community" && activeCodeProject.data?.git !== "folder",
      session: docsSession, register: registerDocs, offer: docOffer, locate: locateDoc,
      located: () => setLocateDoc(undefined),
      clear: id => setDocOffer(current => current?.source.id === id ? undefined : current),
      openCode: openCodeReview,
      updateDocument: input => {
        setDocsReply({ text: input.text, update: input.evidence ? {
          ...input, returnToTask: () => {
            setDocsReply(undefined);
            if (input.returnToTask) input.returnToTask();
            else switchWorkspace(mode);
          },
        } : input });
        switchWorkspace("docs");
      },
      openDocs: (source, returnTo) => {
        setLocateDoc(source);
        setDocsReturnTask(returnTo && returnTo.repo === managedRepoKey ? returnTo : undefined);
        switchWorkspace("docs");
      },
      returnTask: docsReturnTask,
      returnToTask: target => {
        if (!managedRepoKey || target.repo !== managedRepoKey) return;
        setDocsReturnTask(undefined);
        openAgentTaskNonce.current += 1;
        setOpenAgentTaskRequest({
          repoKey: target.repo,
          taskId: target.taskId,
          revision: target.revision,
          title: target.title,
          nonce: openAgentTaskNonce.current,
        });
        switchWorkspace("agents");
      },
      forward: offer => {
        if (!managedRepoKey || offer.source.repo !== managedRepoKey) return false;
        if (offer.kind === "chat" && !sendPromptToAgent({source:"docs", docsId:offer.source.id,
          originRepoKey:offer.source.repo, prompt:"", deliveryMode:"attach"})) return false;
        setDocOffer(offer);
        if (offer.kind === "task") switchWorkspace("agents");
        return true;
      }
    } : null}>
    <ActiveTaskProvider
      repoKey={resolveCodeProjectRepoKey(activeCodeProject.data) ?? undefined}
      onOpenTaskBrief={(task) => requestExternalTaskModal("brief", task)}
      onOpenCodeChanges={handleOpenActiveTaskChanges}
      onOpenDraftPr={(task, proof) => requestExternalTaskModal("draftPr", task, proof)}
      onOpenReviewSummary={(task) => requestExternalTaskModal("reviewSummary", task)}
      onCleanWorktree={(task) => requestExternalTaskModal("cleanWorktree", task)}
      onOpenExternalUrl={openExternalUrl}
    >
    <GitHubSyncCoordinator
      repoKey={resolveCodeProjectRepoKey(activeCodeProject.data) ?? undefined}
      offlineMode={Boolean(settings.app.privacy.offlineMode)}
      isCodeMode={mode === "code"}
    />
    <main inert={ddlPreviewOpen || globalNote.fullscreen || undefined} aria-hidden={ddlPreviewOpen || globalNote.fullscreen || undefined}
      className="app-shell" onContextMenu={globalNote.contextMenu}>
      {auditFailure || receipt || resetWarning ? <aside className="workspace-receipts">
        {resetWarning && <div className="workspace-receipt-item" role="alert" data-tone="error">
          <ActionIcon name="error" />
          <span className="workspace-receipt-text">{resetWarning}</span>
          <IconButton icon="close" className="workspace-receipt-close" label={t("business.dismiss")}
            floatingTooltip={t("business.dismiss")} onClick={() => setResetWarning(undefined)} />
        </div>}
        {auditFailure && <div className="workspace-receipt-item" role="alert" data-tone="error">
          <ActionIcon name="error" />
          <span className="workspace-receipt-text">
            {t("connectionSafety.auditFailed")} · {auditFailure.slice(0, 8)}
          </span>
          <IconButton icon="close" className="workspace-receipt-close" label={t("business.dismiss")}
            floatingTooltip={t("business.dismiss")} onClick={() => setAuditFailure(undefined)} />
        </div>}
        {receipt && (() => {
          const tone = receipt.state === "rejected" || receipt.state === "failed" || receipt.state === "uncertain" ? "error"
            : receipt.state === "attached" || receipt.state === "started" || receipt.state === "completed" ? "success" : "info";
          const icon = tone === "success" ? "check" : tone;
          return <div className="workspace-receipt-item" role={tone === "error" ? "alert" : "status"} data-tone={tone}>
            <ActionIcon name={icon} />
            <span className="workspace-receipt-text">
              <span className="workspace-receipt-id">#{receipt.id}</span>
              <span className="workspace-receipt-sep" aria-hidden="true">·</span>
              <span>{t(`handoff.${receipt.state}`)}</span>
              {receipt.detail && <span className="workspace-receipt-detail">{receipt.detail}</span>}
            </span>
            <IconButton icon="close" className="workspace-receipt-close" label={t("business.dismiss")}
              floatingTooltip={t("business.dismiss")} onClick={() => setReceipt(undefined)} />
          </div>;
        })()}
      </aside> : null}
      <header
        className="topbar"
        data-code-workspace={mode === "code" || mode === "terminal" || mode === "agents" || mode === "docs" || undefined}
        data-connection-environment={mode !== "code" && mode !== "terminal" && mode !== "agents" && mode !== "docs" ? headerEnvironment : undefined}
        data-glass={runtime.data?.kind === "desktop" && appleKeyboard || undefined}
        data-macos-titlebar={macosTitlebarOverlay ? "overlay" : undefined}
        data-tauri-drag-region={macosTitlebarOverlay ? "" : undefined}
      >
        {(mode !== "terminal" || terminalOps) && (
          <HeaderSidebarToggle
            side="left"
            buttonRef={leftSidebarToggle}
            expanded={docsVisible ? docsSidebar : mode === "code" ? codeSidebarExpanded : mode === "terminal" ? terminalSidebarExpanded : mode === "agents" ? agentsSidebarExpanded : leftPanel.expanded}
            controls={docsVisible ? docsSidebarId : mode === "code" ? codeSidebarId : mode === "terminal" ? terminalSidebarId : mode === "agents" ? agentsSidebarId : undefined}
            label={
              mode === "code"
                ? t(codeSidebarExpanded ? "codeReview.hideSidebar" : "codeReview.showSidebar")
                : mode === "terminal"
                  ? t(terminalSidebarExpanded ? "ops.hideSidebar" : "ops.showSidebar")
                  : mode === "agents"
                    ? t("agentsWorkspace.projectsTitle")
                    : undefined
            }
            onToggle={() => {
              if (mode === "code") setCodeSidebarExpanded((expanded) => !expanded);
              else if (mode === "terminal") setTerminalSidebarExpanded((expanded) => !expanded);
              else if (docsVisible) setDocsSidebar((open) => !open);
              else if (mode === "agents") setAgentsSidebarExpanded((expanded) => !expanded);
              else setLeftPanel((current) => ({ ...current, expanded: !current.expanded }));
            }}
          />
        )}
        <span className="visually-hidden" data-testid="runtime-badge"
          title={runtime.isPending ? t("navigation.detectingRuntime") : runtime.data?.label}>
          {runtime.isPending ? t("navigation.detectingRuntime") : runtime.data?.label}
        </span>
        <div className="topbar-mode-dock" data-tauri-drag-region={macosTitlebarOverlay ? "" : undefined}>
          <Segmented
            label={t("navigation.viewMode")}
            value={viewMode}
            reorderProps={modeNavigation.reorderProps}
            showShortcutBadges={numberBadges === "workspace"}
            onChange={selectWorkspace}
            onOptionContextMenu={(option, event) => {
              event.preventDefault();
              const rect = event.currentTarget.getBoundingClientRect();
              const x = event.clientX || rect.left;
              const y = event.clientY || rect.bottom + 4;
              setModeContextMenu({
                value: option.value,
                label: option.label,
                x,
                y,
              });
            }}
            options={orderedModes.map(({ value, label, icon, shortcutLabel, shortcut }) => {
              const hint = workspaceShortcutHint(t(shortcutLabel), shortcut);
              return { value, label: t(label), icon, ...hint, title: hint && `${hint.title} · ${t("navigation.reorderHelp", {
                shortcut: `${formatCommandShortcut("Alt+Shift+ArrowLeft")} / ${formatCommandShortcut("Alt+Shift+ArrowRight")}`,
              })}` };
            })}
          />
          <TopbarModeStash
            items={stashedOrderedModes.map(({ value, label, icon }) => ({ value, label: t(label), icon }))}
            activeValue={viewMode}
            dragState={stashDragState}
            dropTargetRef={stashDropRef}
            onSelect={selectWorkspace}
            onRestore={restoreMode}
            onRestoreAll={restoreAllModes}
          />
        </div>
        {mode === "docs" || mode === "terminal" || mode === "agents" ? null : mode === "code" ? platform.codeReview?.paths && <div className="global-search" data-mode="code">
          <ActionIcon name="search" />
          <button ref={codeSearchAnchor} type="button" className="code-toolbar-search" aria-haspopup="dialog"
            aria-keyshortcuts={`${appleKeyboard ? "Meta" : "Control"}+P`}
            onClick={() => window.dispatchEvent(new Event("nodalstudio:code-quick-open"))}>
            <span>{t(platform.codeReview.searchContent ? "codeReview.searchProject" : "codeReview.searchFiles")}</span>
            <kbd aria-hidden="true">{formatCommandShortcut("Mod+P", appleKeyboard)}</kbd>
          </button>
        </div> : <LocalAdaptationEnabled.Provider value={liveAdaptation}><GlobalSearch store={searchStore} inputRef={searchInputRef} snapshot={snapshot} context={searchContext} t={t}
          showActions={runtime.data?.kind === "desktop" && !historyPreview}
          canOpenInQuery={Boolean(querySupported && snapshot && recentSnapshots.data?.[0] === snapshot.id)}
          onPreviewTable={databaseVisible && desktopShortcuts && querySupported ? (result) => {
            closeSchemaSearch();
            databaseSearchStore.getState().setQuery("");
            openTable(result.table);
          } : undefined}
          onLocate={locateSearchResult} onShowRelated={showRelatedTables} onOpenInQuery={openSearchResultInQuery}
          onOpenGitHubUrl={hasCodeWorkspace ? handleOpenGitHubUrl : undefined}
          onSaveAlias={aliasesLatest ? saveAlias : undefined} onUndoAlias={aliasesLatest ? removeAlias : undefined}
          onChooseAliasTable={aliasesLatest && snapshot ? (term) => {
            closeSchemaSearch();
            setAliasDialog({ snapshot, term });
          } : undefined} /></LocalAdaptationEnabled.Provider>}
        <div className="runtime-actions" role="group" aria-label={t("navigation.applicationTools")} data-tauri-drag-region={macosTitlebarOverlay ? "" : undefined}>
          {mode !== "code" && mode !== "terminal" && mode !== "agents" && mode !== "docs" && hasGlobalReadOnlyApi ? (
            <GlobalReadOnlyControl
              status={globalReadOnlyStatus}
              busy={globalReadOnlyBusy}
              onRequestUnlock={() => {
                setGlobalReadOnlyError(undefined);
                setGlobalUnlockOpen(true);
              }}
              onLockNow={() => { void applyGlobalReadOnly(true); }}
              onUnlockExpired={handleGlobalUnlockExpired}
            />
          ) : null}
          {mode !== "code" && mode !== "terminal" && mode !== "agents" && mode !== "docs" && ((headerEnvironment === "production" && !(inSqlEditor && activeEnvironment === "production")) || showHeaderReadOnlyLock) ? (
            <div className="topbar-connection-safety" data-testid="topbar-connection-safety">
              <ConnectionEnvironmentBadge
                environment={headerEnvironment}
                readOnlyLock={showHeaderReadOnlyLock}
              />
            </div>
          ) : null}
          {mode !== "code" && mode !== "terminal" && mode !== "agents" && mode !== "docs" && snapshot && runtime.data?.kind === "desktop" ? (
            <div className="refresh-tool">
              <IconButton
                icon="refresh"
                className="refresh-button"
                onClick={() => void refreshActive()}
                disabled={refreshState === "refreshing" || historyPreview || networkOffline}
                aria-busy={refreshState === "refreshing"}
                description={refreshState === "error" ? t("navigation.lastRefreshFailedTryRefreshingTheSchemaAgain") : t("navigation.refreshSchemaNow")}
                label={refreshState === "refreshing"
                  ? t("navigation.refreshingDetail")
                  : refreshState === "error"
                    ? t("navigation.retrySchemaRefresh")
                    : t("navigation.refreshSchema")}
              />
              {refreshOperation.state?.phase === "error" ? <div className="refresh-operation-result">
                <OperationFeedback label={t("navigation.snapshotRefresh")} state={refreshOperation.state} onRetry={() => void refreshActive()}
                  retryLabel={t("navigation.retrySnapshotRefresh")} onDismiss={refreshOperation.dismiss} />
              </div> : showRefreshReview ? <div className="refresh-operation-result">
                <OperationFeedback label={t("navigation.snapshotRefresh")}
                  state={{ phase: "success", summary: t("navigation.refreshPendingReview", { count: pendingReviewCount }) }}
                  action={{ label: t("navigation.viewChangesAfterRefresh"), onClick: () => openChangeReview("structure") }}
                  onDismiss={() => setRefreshReviewTarget(undefined)} />
              </div> : !livePaused && connectedSource === snapshot.sourceId && refreshOperation.state?.phase === "success" ? (
                <div className="refresh-operation-result">
                  <OperationFeedback label={t("navigation.snapshotRefresh")} autoDismissMs={3500}
                    state={{ phase: "success", summary: t("dbContext.connected", { name: snapshot.database.name }) }}
                    onDismiss={refreshOperation.dismiss} />
                </div>
              ) : null}
            </div>
          ) : null}
          {runtime.data?.kind === "desktop" ? (
            <TopbarAgentHub
              key={agentResetVersion}
              store={agentPresenceStore}
              inAgentsMode={mode === "agents"}
              projectRepoKey={managedRepoKey}
              compact={mode !== "code" && mode !== "terminal" && mode !== "agents" && mode !== "docs"}
              contextChips={((): TopbarAgentContextChip[] => {
                const chips: TopbarAgentContextChip[] = [];
                const contextTable = databaseVisible ? activeDatabaseTable : mode === "explore" ? selectedTable : undefined;
                if (contextTable) {
                  const tableRef = formatTableId(contextTable.key.schema, contextTable.key.name);
                  chips.push({
                    id: `table:${tableRef}`,
                    label: t("agentsWorkspace.topbarHub.quickDispatchContextTable", { name: tableRef }),
                    promptPrefix: `[Context Table: ${tableRef}]`,
                  });
                }
                return chips;
              })()}
              onOpenAgentsWorkspace={() => switchWorkspace("agents")}
              managedWorktrees={projectManagedWorktrees}
              onInspectWorktrees={inspectManagedWorktree}
              onRefreshWorktrees={managedWorktreePath ? () => void managedWorktrees.refetch() : undefined}
              onBeginDispatch={(detail) => {
                const id = agentInbox.beginDispatch();
                setReceipt(undefined);
                return (state) => {
                  if (agentInbox.isLatest(id)) setReceipt({ id, state, detail });
                };
              }}
              onDispatchFallback={({ prompt, switchToAgents, roleId, onRejected }) => {
                const source = mode === "database"
                  ? "database"
                  : mode === "code"
                    ? "code-comments"
                    : mode === "terminal"
                      ? "terminal-output"
                      : "model";
                return sendPromptToAgent({ source, prompt, switchToWorkspace: Boolean(switchToAgents), quickDispatch: { roleId, onRejected } });
              }}
            />
          ) : null}
          <div className="app-tools">
            {runtime.data?.kind === "desktop" ? (
              <>
                <GlobalNote note={globalNote} />
                <ConnectionFolderToolbarButton
                  status={connectionFolder.data}
                  statusFailed={connectionFolder.isError}
                  mergeFailed={Boolean(connectionFolderMergeError)}
                  offline={settings.app.privacy.offlineMode}
                  onOpen={() => openSettings("cloud")}
                />
              </>
            ) : null}
            {availableUpdateLabel && !showUpdateBanner && <IconButton icon="upgrade" label={availableUpdateLabel}
              floatingTooltip={availableUpdateLabel} className="app-update-trigger" onClick={() => openSettings("updates")} />}
            <IconButton ref={notificationsButton} icon="bell" label={t("navigation.openNotifications")} description={notices.length ? t("navigation.notifications", { value0: notices.length }) : t("navigation.noNotifications")} className="notification-button" aria-expanded={noticesOpen} onClick={() => setNoticesOpen((value) => !value)}>{notices.length ? <b aria-hidden="true">{notices.length > 99 ? "99+" : notices.length}</b> : null}</IconButton>
            <IconButton
              icon="settings"
              label={t("navigation.openSettings")}
              description={settingsShortcut ? formatCommandShortcut(settingsShortcut) : undefined}
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                openSettings();
              }}
            />
          </div>
          {runtime.data?.kind === "desktop" && <UpgradeCelebrationNotice celebration={celebration} onDismiss={dismissCelebration}
            obscured={celebrationObscured} reduceMotion={settings.app.appearance.reduceMotion}
            onRestoreFocus={() => notificationsButton.current?.focus({ preventScroll: true })} />}
          {noticesOpen ? <section className="notification-popover" aria-label={t("settings.notifications")}><header><strong>{t("settings.notifications")}</strong><button type="button" onClick={() => setNotices([])}>{t("navigation.clear")}</button></header>{notices.length ? notices.map((notice) => <article key={notice.id}><strong>{notice.title}</strong><p>{notice.message}</p><small>{i18n.formatDate(notice.createdAt, "local", { timeStyle: "medium" })}</small>{notice.settingsCategory ? <button type="button" className="notification-update-action" onClick={() => openSettings(notice.settingsCategory)}>{t("navigation.viewUpdate")}</button> : null}</article>) : <p>{t("navigation.noNotificationsDetail")}</p>}</section> : null}
        </div>
        {rightSidebarAvailable && <HeaderSidebarToggle
          side="right"
          buttonRef={rightSidebarToggle}
          expanded={workspaceInspector?.expanded ?? inspectorExpanded}
          controls={workspaceInspector?.expanded ? workspaceInspector.id : undefined}
          label={workspaceInspector?.label}
          onToggle={toggleRightInspector}
        />}
      </header>

      <div className="app-shell-banners">
        {showUpdateBanner && availableUpdate ? <UpdateBanner version={availableUpdate}
          onOpen={() => openSettings("updates")} onDismiss={() => setDismissedUpdate(availableUpdate)} /> : null}
        {databaseVisible && historyPreview && snapshot ? (
          <div className="workspace-history-banner" role="status">
            <span>{t("dbContext.history", { time: i18n.formatDate(snapshot.capturedAt) })}</span>
            <button type="button" onClick={() => { void returnToLatestModel().catch((reason: unknown) => publishNotice({
              id: "return-latest-failed", title: t("navigation.unableToOpenLatestModel"), message: noticeReason(reason), createdAt: new Date().toISOString(),
            })); }}>{t("dbContext.latest")}</button>
          </div>
        ) : (databaseVisible || modelVisible) && !historyPreview && localOnly && snapshot ? (
          <div className="workspace-history-banner" role="status">
            <span>{t(networkOffline ? "dbContext.offline" : "dbContext.local", { time: i18n.formatDate(snapshot.capturedAt) })}</span>
            {!networkOffline ? <button type="button" disabled={refreshState === "refreshing"} onClick={() => void refreshActive()}>
              {t(refreshState === "refreshing" ? "dbContext.connecting" : "dbContext.connect")}
            </button> : null}
          </div>
        ) : null}
        <ActiveTaskBar />
      </div>

      <section
        className="workspace"
        data-compact-inspector={compact && inspectorExpanded || undefined}
        data-code-workspace={mode === "code" || mode === "terminal" || mode === "agents" || mode === "docs" || undefined}
        aria-label={t("navigation.nodalStudioWorkspace")}
        style={
          {
            "--left-sidebar-width": `${mode !== "code" && mode !== "terminal" && mode !== "agents" && mode !== "docs" && leftPanel.expanded ? leftPanel.width : 0}px`,
            "--right-sidebar-width": `${inspectorExpanded ? inspectorWidth : 0}px`,
          } as CSSProperties
        }
      >
        <aside className="sidebar" hidden={!leftPanel.expanded || mode === "code" || mode === "terminal" || mode === "agents" || mode === "docs"}>
          <WorkspaceVisibleContext.Provider value={modelVisible || databaseVisible}>
          <ConnectionPanel
            key={`${settings.app.connectionDefaults.databaseEngine}:${settings.app.connectionDefaults.sslMode}`}
            enabled={runtime.data?.kind === "desktop"}
            platform={platform}
            sourcesRevision={sourcesRevision}
            createRequest={agentConnectionRequest ?? modelConnectionRequest ?? (databaseCreate ? finishDatabaseCreate : null)}
            onSnapshot={(result) => handleCapture(result, mode === "database")}
            onOpenDatabase={(result) => {
              if (result.snapshot.sourceId !== domainWorkspace.current.snapshot?.sourceId) setInitializingDatabaseSnapshot(result.snapshot);
              handleCapture(result, domainWorkspace.current.mode !== "changes");
            }}
            onDatabaseCleared={clearOpenDatabase}
            onActiveConnectionChange={setActiveConnectionId}
            onSourceSaved={(profile) => {
              void queryClient.resetQueries({ queryKey: ontologyDefinitionsKey({ sourceId: profile.id }) });
              void queryClient.invalidateQueries({ queryKey: ["agents-database-context", profile.id] });
              setDataSources((current) =>
                propagateServerSafetyToChildren(
                  [...current.filter((source) => source.id !== profile.id), profile],
                  profile,
                ),
              );
            }}
            onSourceOpenStart={beginSourceOpen}
            onRefresh={snapshot && !historyPreview ? () => void refreshActive() : undefined}
            refreshDisabled={refreshState === "refreshing" || networkOffline}
            onSourceDeleted={(sourceId) => {
              queryClient.removeQueries({ queryKey: ontologyDefinitionsKey({ sourceId }) });
              queryClient.removeQueries({ queryKey: ["agents-database-context", sourceId] });
              clearSavedQueries(sourceId);
              clearWorkingSet({ type: "database", sourceId });
              resetSemanticSyncState(sourceId);
              notifySemanticStatusChanged();
              clearQuerySessionsForSource(sourceId);
              workbenchStore.getState().removeSource(sourceId);
              setSavedQueryCatalog((catalog) => catalog?.sourceId === sourceId ? undefined : catalog);
              setDataSources((current) => current.filter((source) => source.id !== sourceId));
              if (snapshot?.sourceId === sourceId) clearOpenDatabase();
            }}
            defaultDatabaseType={databaseCreate === "sqlite" ? "sqlite" : settings.app.connectionDefaults.databaseEngine}
            defaultSslMode={settings.app.connectionDefaults.sslMode}
            globalReadOnly={globalReadOnlyEnabled}
            activeSourceId={snapshot?.sourceId}
            initializingDatabase={Boolean(initializingDatabaseSnapshot && initializingDatabaseSnapshot === snapshot && semanticsSettledSnapshot !== snapshot)}
          >
            {snapshot ? (
              <SchemaTree
                navigation={runtime.data?.kind === "desktop" && mode === "explore" ? <ModelViewNavigation key={snapshot.id} sourceId={snapshot.sourceId} views={semantics.savedViews} activeView={savedView}
                  disabled={historyPreview || semanticsSnapshot !== snapshot}
                  onApply={(view) => { setObjectDocument(undefined); setModelSubView("er"); setMode("explore"); setPreflightOpen(false); clearRelationshipSearch("explore"); closeSchemaSearch(); applyView(view); }}
                  onDelete={deleteModelView} /> : undefined}
                snapshot={snapshot}
                databaseMode={mode === "database"}
                queriesBeforeObjects={mode === "database"}
                savedQueries={mode === "database" && querySupported && !historyPreview ? savedQueries : undefined}
                onOpenSavedQuery={openSavedQuery}
                onNewQuery={() => openSavedQuery()}
                onDeleteSavedQuery={deleteSavedQuery}
                rowCounts={tableRowCounts}
                selectedTable={mode === "database" ? activeDatabaseTable : selectedTable}
                selectedObject={mode === "database" ? activeDatabaseObjectKey : documentVisible ? documentObject?.key : undefined}
                onOpenObject={mode === "database" ? (key) => openDatabaseObject(key, false, false) : openObjectDocument}
                onPinObject={mode === "database" ? (key) => openDatabaseObject(key, false, true) : undefined}
                onCloseObject={mode === "database" ? undefined : closeObjectDocument}
                onOpenView={mode === "database" && querySupported && !historyPreview ? (view) => openDatabaseObject(view.key, false, false) : undefined}
                onPinView={mode === "database" && querySupported && !historyPreview ? (view) => openDatabaseObject(view.key, false, true) : undefined}
                onShowDefinition={mode === "database" ? (key) => openDatabaseObject(key, true, false) : undefined}
                onSelectTable={mode === "database" && (!desktopShortcuts || (querySupported && !historyPreview)) ? (table) => openTable(table, false) : locateTable}
                onPinTable={mode === "database" && (!desktopShortcuts || (querySupported && !historyPreview)) ? (table) => openTable(table, true) : undefined}
                onOpenTable={querySupported && !historyPreview ? (table) => openTable(table, false) : undefined}
                onAddPersonalAlias={aliasesLatest ? (table) => setAliasDialog({ snapshot, table }) : undefined}
                onExportTable={postgresExport ? (table) => setDatabaseExport({ snapshot, workspace: databaseVisible ? "database" : "explore", target: { kind: "tableData", table } }) : undefined}
                onDumpSchema={postgresDump ? (schema, dumpMode) => setDatabaseExport({ snapshot, workspace: databaseVisible ? "database" : "explore", target: { kind: "sqlDump", schema, mode: dumpMode } }) : undefined}
                onOpenQuery={querySupported ? openTableInQuery : undefined}
                onAskAgent={desktopShortcuts && !historyPreview ? (table) => askAgentAboutTables([table.key], mode === "database" ? "database" : "model") : undefined}
                runtimeKind={runtime.data?.kind}
                readOnlyLock={activeReadOnlyLock}
                eventSchedulerStatus={mysqlEventSchedulerQuery.data?.status}
                onNewMySqlEvent={mode === "database" && snapshot.database.databaseType === "mySql" && ddlTarget?.databaseType === "mySql"
                  ? (schema) => {
                      workbenchStore.getState().openNewMySqlEventTab(snapshot.sourceId, schema, {
                        title: t("mysqlEvent.newEventTab"),
                      });
                    }
                  : undefined}
                onToggleMySqlEventStatus={ddlTarget?.databaseType === "mySql"
                  ? (event, status) => {
                      setTreeEventError(undefined);
                      setPendingTreeEventAction({
                        sourceId: snapshot.sourceId,
                        action: { kind: "setStatus", schema: event.key.schema, name: event.key.name, status },
                      });
                    }
                  : undefined}
                onDropMySqlEvent={ddlTarget?.databaseType === "mySql"
                  ? (event) => {
                      setTreeEventError(undefined);
                      setPendingTreeEventAction({
                        sourceId: snapshot.sourceId,
                        action: { kind: "drop", schema: event.key.schema, name: event.key.name },
                      });
                    }
                  : undefined}
                onNewView={mode === "database" && ddlTarget && ddlTarget.databaseType === snapshot.database.databaseType
                  ? (schema, materialized) => {
                      workbenchStore.getState().openNewViewTab(snapshot.sourceId, schema, {
                        title: t(materialized ? "viewDesigner.newMaterializedView" : "viewDesigner.newViewTab"),
                        materialized,
                      });
                    }
                  : undefined}
                onRefreshMaterializedView={ddlTarget?.databaseType === "postgreSql"
                  ? (view) => {
                      setTreeViewError(undefined);
                      setPendingTreeViewAction({
                        sourceId: snapshot.sourceId,
                        action: { kind: "refreshMaterialized", schema: view.key.schema, name: view.key.name, concurrently: false },
                      });
                    }
                  : undefined}
                hasViewDraft={hasViewDraft}
                onDropView={ddlTarget && ddlTarget.databaseType === snapshot.database.databaseType
                  ? (view) => {
                      setTreeViewError(undefined);
                      setPendingTreeViewAction({
                        sourceId: snapshot.sourceId,
                        action: { kind: "drop", schema: view.key.schema, name: view.key.name, materialized: view.materialized },
                      });
                    }
                  : undefined}
                onNewRoutine={mode === "database" && ddlTarget && ddlTarget.databaseType !== "sqlite" && ddlTarget.databaseType === snapshot.database.databaseType
                  ? (schema, routineKind) => {
                      workbenchStore.getState().openNewRoutineTab(snapshot.sourceId, schema, routineKind, {
                        title: t(routineKind === "procedure" ? "routineDesigner.newProcedureTab" : "routineDesigner.newFunctionTab"),
                      });
                    }
                  : undefined}
                onDropRoutine={ddlTarget && ddlTarget.databaseType !== "sqlite" && ddlTarget.databaseType === snapshot.database.databaseType
                  ? (program) => {
                      const routineKind = program.key.kind === "procedure" ? "procedure" : "function";
                      setTreeRoutineError(undefined);
                      setPendingTreeRoutineAction({
                        sourceId: snapshot.sourceId,
                        action: {
                          kind: "drop",
                          routineKind,
                          schema: program.key.schema,
                          name: program.key.name,
                          identityArguments: ddlTarget.databaseType === "postgreSql" ? deriveRoutineIdentityArguments(program) : null,
                        },
                      });
                    }
                  : undefined}
              />
            ) : null}
          </ConnectionPanel>
          </WorkspaceVisibleContext.Provider>

        </aside>
        {databaseExport ? <WorkspaceVisibleContext.Provider value={databaseExport.workspace === viewMode}>
          <DatabaseExportDialog platform={platform} snapshot={databaseExport.snapshot} target={databaseExport.target}
            onClose={() => setDatabaseExport(undefined)} />
        </WorkspaceVisibleContext.Provider> : null}
        {tableDdlTarget && tableDdlTarget.sourceId === sourceId && countProfile && (
          <WorkspaceVisibleContext.Provider value={databaseVisible}>
            <TableDdlDialog platform={platform} profile={countProfile} table={tableDdlTarget.table} onClose={() => setTableDdlTarget(undefined)} />
          </WorkspaceVisibleContext.Provider>
        )}
        <WorkspaceVisibleContext.Provider value={modelVisible || databaseVisible}>
        {pendingTreeEventAction && pendingTreeEventAction.sourceId === sourceId && ddlTarget?.databaseType === "mySql" && ddlTarget.sourceId === sourceId && (
          <MySqlEventConfirmDialog
            action={pendingTreeEventAction.action}
            connectionLabel={activeProfile?.displayName || `${ddlTarget.username}@${ddlTarget.host}:${ddlTarget.port}/${ddlTarget.database}`}
            environment={activeEnvironment}
            readOnlyLock={activeReadOnlyLock}
            busy={treeEventBusy}
            error={treeEventError}
            onCancel={() => {
              setPendingTreeEventAction(undefined);
              setTreeEventError(undefined);
            }}
            onConfirm={() => {
              const target = ddlTarget;
              const pending = pendingTreeEventAction;
              if (target.databaseType !== "mySql" || pending.sourceId !== sourceId || target.sourceId !== pending.sourceId) return;
              const { action } = pending;
              const closeDroppedEventTab = () => {
                if (action.kind !== "drop") return;
                const stack = workbenchStore.getState().stacksBySource[pending.sourceId];
                const matchingTab = stack?.tabs.find(
                  (tab) => tab.kind === "object" && !tab.createEvent
                    && tab.key.kind === "event" && tab.key.schema === action.schema && tab.key.name === action.name,
                );
                if (matchingTab) {
                  workbenchStore.getState().closeTab(pending.sourceId, matchingTab.id, { recordHistory: false });
                }
              };
              setTreeEventBusy(true);
              setTreeEventError(undefined);
              void platform.executeMySqlEventDdl(buildMySqlEventDdlInput(target, action)).then((receipt) => {
                if (receipt.kind === "refreshed") {
                  acceptSchemaDdl(target, receipt.capture);
                  closeDroppedEventTab();
                  setPendingTreeEventAction(undefined);
                } else if (receipt.kind === "refreshFailed") {
                  closeDroppedEventTab();
                  publishNotice({
                    id: "mysql-event-refresh-failed",
                    title: action.kind === "drop" ? t("mysqlEvent.confirm.dropTitle") : t("mysqlEvent.confirm.setStatusTitle"),
                    message: t("mysqlEvent.feedback.refreshFailed", { value0: receipt.message }),
                    createdAt: new Date().toISOString(),
                  });
                  setPendingTreeEventAction(undefined);
                } else {
                  publishNotice({
                    id: "mysql-event-outcome-unknown",
                    title: action.kind === "drop" ? t("mysqlEvent.confirm.dropTitle") : t("mysqlEvent.confirm.setStatusTitle"),
                    message: t("mysqlEvent.feedback.outcomeUnknown"),
                    createdAt: new Date().toISOString(),
                  });
                  setPendingTreeEventAction(undefined);
                }
              }, (reason: unknown) => {
                setTreeEventError(noticeReason(reason));
              }).finally(() => {
                setTreeEventBusy(false);
              });
            }}
          />
        )}
        {pendingTreeViewAction && pendingTreeViewAction.sourceId === sourceId && ddlTarget && ddlTarget.sourceId === sourceId && (
          <ViewConfirmDialog
            dialect={ddlTarget.databaseType}
            action={pendingTreeViewAction.action}
            connectionLabel={activeProfile?.displayName || (ddlTarget.databaseType === "sqlite" ? ddlTarget.filePath : `${ddlTarget.username}@${ddlTarget.host}:${ddlTarget.port}/${ddlTarget.database}`)}
            environment={activeEnvironment}
            readOnlyLock={activeReadOnlyLock}
            busy={treeViewBusy}
            error={treeViewError}
            onCancel={() => {
              setPendingTreeViewAction(undefined);
              setTreeViewError(undefined);
            }}
            onConfirm={(effectiveAction) => {
              const target = ddlTarget;
              const pending = pendingTreeViewAction;
              if (pending.sourceId !== sourceId || target.sourceId !== pending.sourceId) return;
              if (effectiveAction.kind === "drop" && hasViewDraft(effectiveAction.schema, effectiveAction.name,
                workbenchStore.getState().stacksBySource[pending.sourceId]?.tabs)) {
                setTreeViewError(t("viewDesigner.resolveBeforeDrop"));
                return;
              }
              const closeDroppedViewTab = () => {
                if (effectiveAction.kind !== "drop") return;
                const stack = workbenchStore.getState().stacksBySource[pending.sourceId];
                const matchingTab = stack?.tabs.find(
                  (tab) => tab.kind === "object" && !tab.createView
                    && tab.key.kind === "view" && tab.key.schema === effectiveAction.schema && tab.key.name === effectiveAction.name,
                );
                if (matchingTab?.kind === "object" && !matchingTab.dirty) {
                  workbenchStore.getState().closeTab(pending.sourceId, matchingTab.id, { recordHistory: false });
                }
              };
              setTreeViewBusy(true);
              setTreeViewError(undefined);
              void platform.executeViewDdl(buildViewDdlInput(target, effectiveAction)).then((receipt) => {
                if (receipt.kind === "refreshed") {
                  acceptSchemaDdl(target, receipt.capture);
                  closeDroppedViewTab();
                  setPendingTreeViewAction(undefined);
                } else if (receipt.kind === "refreshFailed") {
                  closeDroppedViewTab();
                  publishNotice({
                    id: "view-ddl-refresh-failed",
                    title: effectiveAction.kind === "drop" ? t("viewDesigner.confirm.dropTitle") : t("viewDesigner.confirm.refreshTitle"),
                    message: t("viewDesigner.feedback.refreshFailed", { value0: receipt.message }),
                    createdAt: new Date().toISOString(),
                  });
                  setPendingTreeViewAction(undefined);
                } else {
                  publishNotice({
                    id: "view-ddl-outcome-unknown",
                    title: effectiveAction.kind === "drop" ? t("viewDesigner.confirm.dropTitle") : t("viewDesigner.confirm.refreshTitle"),
                    message: t("viewDesigner.feedback.outcomeUnknown"),
                    createdAt: new Date().toISOString(),
                  });
                  setPendingTreeViewAction(undefined);
                }
              }, (reason: unknown) => {
                setTreeViewError(noticeReason(reason));
              }).finally(() => {
                setTreeViewBusy(false);
              });
            }}
          />
        )}
        {pendingTreeRoutineAction && pendingTreeRoutineAction.sourceId === sourceId && ddlTarget && ddlTarget.databaseType !== "sqlite" && ddlTarget.sourceId === sourceId && (
          <RoutineConfirmDialog
            dialect={ddlTarget.databaseType}
            action={pendingTreeRoutineAction.action}
            connectionLabel={activeProfile?.displayName || `${ddlTarget.username}@${ddlTarget.host}:${ddlTarget.port}/${ddlTarget.database}`}
            environment={activeEnvironment}
            readOnlyLock={activeReadOnlyLock}
            busy={treeRoutineBusy}
            error={treeRoutineError}
            onCancel={() => {
              setPendingTreeRoutineAction(undefined);
              setTreeRoutineError(undefined);
            }}
            onConfirm={(effectiveAction) => {
              const target = ddlTarget;
              const pending = pendingTreeRoutineAction;
              if (pending.sourceId !== sourceId || target.sourceId !== pending.sourceId) return;
              const closeDroppedRoutineTab = () => {
                if (effectiveAction.kind !== "drop") return;
                const stack = workbenchStore.getState().stacksBySource[pending.sourceId];
                const matchingTab = stack?.tabs.find(
                  (tab) => tab.kind === "object" && !tab.createRoutine
                    && tab.key.kind === effectiveAction.routineKind
                    && tab.key.schema === effectiveAction.schema
                    && tab.key.name === effectiveAction.name,
                );
                if (matchingTab) {
                  workbenchStore.getState().closeTab(pending.sourceId, matchingTab.id, { recordHistory: false });
                }
              };
              setTreeRoutineBusy(true);
              setTreeRoutineError(undefined);
              void platform.executeRoutineDdl(buildRoutineDdlInput(target, effectiveAction)).then((receipt) => {
                if (receipt.kind === "refreshed") {
                  acceptSchemaDdl(target, receipt.capture);
                  closeDroppedRoutineTab();
                  setPendingTreeRoutineAction(undefined);
                } else if (receipt.kind === "refreshFailed") {
                  closeDroppedRoutineTab();
                  publishNotice({
                    id: "routine-ddl-refresh-failed",
                    title: t(effectiveAction.routineKind === "procedure" ? "routineDesigner.confirm.dropProcedureTitle" : "routineDesigner.confirm.dropFunctionTitle"),
                    message: t("routineDesigner.feedback.refreshFailed", { value0: receipt.message }),
                    createdAt: new Date().toISOString(),
                  });
                  setPendingTreeRoutineAction(undefined);
                } else {
                  publishNotice({
                    id: "routine-ddl-outcome-unknown",
                    title: t(effectiveAction.routineKind === "procedure" ? "routineDesigner.confirm.dropProcedureTitle" : "routineDesigner.confirm.dropFunctionTitle"),
                    message: t("routineDesigner.feedback.outcomeUnknown"),
                    createdAt: new Date().toISOString(),
                  });
                  setPendingTreeRoutineAction(undefined);
                }
              }, (reason: unknown) => {
                setTreeRoutineError(noticeReason(reason));
              }).finally(() => {
                setTreeRoutineBusy(false);
              });
            }}
          />
        )}

        </WorkspaceVisibleContext.Provider>
        {mode !== "code" && mode !== "terminal" && mode !== "agents" && mode !== "docs" && <SidebarRail
          side="left"
          expanded={leftPanel.expanded}
          width={leftPanel.width}
          minWidth={LEFT_PANEL_LIMITS.min}
          maxWidth={LEFT_PANEL_LIMITS.max}
          onResize={(width) => setLeftPanel((current) => ({ ...current, width }))}
          onToggle={() =>
            setLeftPanel((current) => ({ ...current, expanded: !current.expanded }))
          }
        />}

        <section className={`canvas-placeholder${(snapshot && mode === "explore") || mode === "database" ? " database-workspace" : ""}${mode === "changes" ? " changes-workspace" : ""}`}>
          <div className="canvas-workspace-content" inert={Boolean(activeRelationshipSearch)}>
          {docsMounted && desktopShortcuts && <WorkspaceVisibleContext.Provider value={docsVisible}>
            <div className="workspace-mode-content" hidden={!docsVisible}>
              <Suspense fallback={<div className="workspace-loading" role="status">{t("navigation.loadingWorkspace")}</div>}>
                <DocsWorkspace sidebarId={docsSidebarId} sidebar={docsSidebar} setSidebar={setDocsSidebar}
                  treeDrop={systemFiles.treeDrop}
                  allowFinder={runtime.data?.codeFinderActions === true}
                  allowFinderReveal={runtime.data?.codeFinderReveal === true || runtime.data?.codeFinderActions === true}
                  onOpenInTerminal={canOpenProjectTerminal ? openTerminalAt : undefined}
                  showDocs={() => switchWorkspace("docs")} quitRef={docsQuit} reply={docsReply} consumeReply={() => setDocsReply(undefined)}
                  openExternal={openExternalUrl} onReview={(project, path) => {
                    queryClient.setQueryData(codeReviewKeys.current, project);
                    void queryClient.invalidateQueries({ queryKey: codeReviewKeys.projects });
                    setDocsReview({ projectId: project.id });
                    setCodeFileOpenRequest(path ? { projectId: project.id, path } : undefined);
                    openCodeReview();
                  }} />
              </Suspense>
            </div>
          </WorkspaceVisibleContext.Provider>}
          {terminalMounted && platform.terminal ? (
            <Suspense fallback={terminalVisible ? <div className="workspace-loading" role="status">{t("navigation.loadingWorkspace")}</div> : null}>
              <TerminalWorkspace
                tabSelectorRef={terminalTabSelector}
                revealCommandRef={revealTerminalCommand}
                showShortcutBadges={numberBadges === "terminal"}
                api={platform.terminal}
                opsApi={terminalOps}
                opsMode={runtime.data?.opsSsh}
                sidebarId={terminalSidebarId}
                sidebarOpen={terminalSidebarExpanded}
                setSidebarOpen={setTerminalSidebarExpanded}
                onSidebarModeChange={changeTerminalSidebarMode}
                onOpenDetails={() => setTerminalDetailsExpanded(true)}
                detailsId={terminalDetailsId}
                detailsOpen={terminalDetailsExpanded}
                onCloseDetails={() => setTerminalDetailsExpanded(false)}
                onOpenTerminalSettings={() => openSettings("terminal")}
                inlineAiOffline={settings.app.privacy.offlineMode}
                onOpenAiSettings={() => openSettings("ai")}
                visible={terminalVisible}
                settings={settings.app.terminal}
                browserBridgeSettings={settings.app.browserBridge}
                activeProjectName={activeCodeProject.data?.name}
                codeReview={platform.codeReview}
                codeNavigation={terminalCodeNavigation}
                onSendToAgent={desktopShortcuts ? (prompt, notice) => sendPromptToAgent({ source: "terminal-output", prompt, notice }) : undefined}
                onSendAttachmentToAgent={desktopShortcuts ? sendTerminalDraft : undefined}
                openRequest={terminalOpenRequest}
                onConsumeOpenRequest={(id) =>
                  setTerminalOpenRequest((current) => (current?.id === id ? undefined : current))
                }
              />
            </Suspense>
          ) : null}
          {quickTerminalDrawerMounted && platform.terminal && hasTerminalWorkspace ? (
            <Suspense fallback={null}>
              <TerminalQuickDrawer
                api={platform.terminal}
                settings={settings.app.terminal}
                inlineAiOffline={settings.app.privacy.offlineMode}
                onOpenAiSettings={() => openSettings("ai")}
                onSendToAgent={desktopShortcuts ? (prompt, notice) => {
                  setQuickTerminalDrawerOpen(false);
                  return sendPromptToAgent({ source: "terminal-output", prompt, notice });
                } : undefined}
                onSendAttachmentToAgent={desktopShortcuts ? (payload) => {
                  if (payload.switchToWorkspace !== false) setQuickTerminalDrawerOpen(false);
                  return sendTerminalDraft(payload);
                } : undefined}
                visible={quickTerminalDrawerOpen && !terminalVisible}
                onExpandToTerminalMode={() => {
                  setQuickTerminalDrawerOpen(false);
                  switchWorkspace("terminal");
                }}
                onClose={() => setQuickTerminalDrawerOpen(false)}
              />
            </Suspense>
          ) : null}
          {agentsMounted ? (
            <LocalAdaptationEnabled.Provider value={liveAdaptation}>
            <Suspense fallback={agentsVisible ? <div className="workspace-loading" role="status">{t("navigation.loadingWorkspace")}</div> : null}>
              <AgentsWorkspace
                key={agentResetVersion}
                nativeSessionsEnabled={runtime.data?.kind === "desktop" && runtime.data.distribution !== "macAppStore"}
                codeReview={platform.codeReview}
                terminal={hasTerminalWorkspace ? platform.terminal : undefined}
                onRevealTerminalCommand={hasTerminalWorkspace ? (paneId, commandId) => {
                  if (!revealTerminalCommand.current?.(paneId, commandId)) return false;
                  openTerminal();
                  return true;
                } : undefined}
                terminalSettings={settings.app.terminal}
                browserBridgeSettings={settings.app.browserBridge}
                codeNavigation={terminalCodeNavigation}
                offlineMode={settings.app.privacy.offlineMode}
                remoteAiAllowed={!settings.app.privacy.offlineMode && settings.remoteAiAllowed !== false}
                databaseProjectRemoteAiAllowed={
                  !settings.app.privacy.offlineMode
                  && settings.remoteAiAllowed !== false
                  && settings.project?.allowRemoteAi !== false
                }
                databaseRemoteAiAllowed={
                  !settings.app.privacy.offlineMode
                  && settings.remoteAiAllowed !== false
                  && settings.project?.allowRemoteAi !== false
                  && (!settings.source || (settings.source.ai.enabled && settings.source.ai.provider !== "offline"))
                }
                allowFinder={runtime.data?.codeFinderActions === true}
                allowFinderReveal={runtime.data?.codeFinderReveal === true || runtime.data?.codeFinderActions === true}
                visible={agentsVisible}
                databaseChoices={runtime.data?.kind === "desktop" ? agentDatabaseChoices : undefined}
                loadDatabaseContext={runtime.data?.kind === "desktop" ? loadAgentDatabaseContext : undefined}
                onCreateDatabaseConnection={runtime.data?.kind === "desktop" ? () => {
                  setAgentConnectionRequest(() => (createdSourceId?: string) => {
                    setAgentConnectionRequest(null);
                    if (createdSourceId) {
                      createdAgentDatabaseNonce.current += 1;
                      setCreatedAgentDatabase({ sourceId: createdSourceId, nonce: createdAgentDatabaseNonce.current });
                    }
                    switchWorkspace("agents");
                  });
                  openDatabaseFromAgents();
                } : undefined}
                createdDatabaseRequest={createdAgentDatabase}
                onConsumeCreatedDatabase={(nonce) => setCreatedAgentDatabase((current) => current?.nonce === nonce ? null : current)}
                openConversationRequest={openAgentConversation}
                onConsumeOpenConversation={(nonce) => setOpenAgentConversation((current) => current?.nonce === nonce ? null : current)}
                openTaskRequest={openAgentTaskRequest}
                onConsumeOpenTask={(nonce) => setOpenAgentTaskRequest((current) => current?.nonce === nonce ? null : current)}
                snapshot={snapshot}
                isLatestSnapshot={Boolean(snapshot && recentSnapshots.data?.[0] === snapshot.id)}
                historyPreview={historyPreview}
                semantics={semantics}
                ontologyDefinitions={queryOntology.data ?? []}
                sidebarId={agentsSidebarId}
                sidebarOpen={agentsSidebarExpanded}
                setSidebarOpen={setAgentsSidebarExpanded}
                workflowDrawerId={agentsWorkflowDrawerId}
                workflowDrawerOpen={agentsWorkflowDrawerOpen}
                managedWorktrees={projectManagedWorktrees}
                failedCheck={failedCheck}
                onDismissCheck={() => setFailedCheck(undefined)}
                worktreeInspectRequest={worktreeInspectRequest}
                onConsumeWorktreeInspect={(nonce) => setWorktreeInspectRequest((request) => request?.nonce === nonce ? null : request)}
                onOpenWorktreeChanges={platform.codeReview?.switchWorktree ? openManagedWorktreeChanges : undefined}
                onOpenModelComparison={runtime.data?.kind === "desktop" ? handleComparison : undefined}
                onOpenModelSettings={() => openSettings("model-connections")}
                onOpenInTerminal={canOpenProjectTerminal ? openTerminalAt : undefined}
                onOpenSqlInQuery={runtime.data?.kind === "desktop" ? openAgentSqlInQuery : undefined}
                onRunInTerminal={hasTerminalWorkspace ? ({ command, cwd }) => openTerminalAt({ command, cwd }) : undefined}
                onOpenDatabaseMode={openDatabaseFromAgents}
                onOpenCodeMode={hasCodeWorkspace ? openCodeReview : undefined}
                onLocateTable={locateTableFromAgents}
                onOpenTableInDatabase={runtime.data?.kind === "desktop" ? openTableInDatabaseFromAgents : undefined}
                promptRequest={agentPromptRequest}
                onPromptReceipt={(next) => { if (agentInbox.isLatest(next.id)) setReceipt(next); }}
                onConsumePromptRequest={(id) => setAgentPromptRequest(agentInbox.consume(id))}
                presenceStore={agentPresenceStore}
                onSwitchToAgentsMode={() => switchWorkspace("agents")}
              />
            </Suspense>
            </LocalAdaptationEnabled.Provider>
          ) : null}
          {codeDatabase.surface}
          <LocalAdaptationEnabled.Provider value={liveAdaptation}>
          <DatabaseWorkbench
            store={workbenchStore}
            onAddConnection={(engine) => {
              setLeftPanel((current) => ({ ...current, expanded: true }));
              setDatabaseCreate(engine);
            }}
            visible={mode === "database" && !codeDatabase.checking}
            platform={platform}
            snapshot={snapshot}
            runtimeKind={runtime.data?.kind}
            historyPreview={historyPreview}
            querySupported={querySupported}
            liveSqlite={liveSqlite}
            sqliteBinding={sqliteBinding}
            activeProfile={activeProfile}
            countProfile={countProfile}
            connectionEnvironment={activeEnvironment}
            connectionReadOnlyLock={activeConnectionReadOnlyLock}
            inheritedLock={activeProfile?.serverSourceId && !activeParentServer ? "missing" : activeParentServer?.readOnlyLock ? "parent" : undefined}
            globalReadOnlyStatus={globalReadOnlyEnabled ? globalReadOnlyStatus : undefined}
            settings={settings}
            semantics={semantics}
            savedQueries={savedQueries}
            ddlTarget={ddlTarget}
            ontology={queryOntologyScope ? {
              entries: queryOntology.data ?? [],
              loading: queryOntology.isPending,
              reload: () => { void queryOntology.refetch(); },
              review: (id) => {
                setOntologyReviewSelection({ sourceId: queryOntologyScope.sourceId, id });
                setReviewView("review");
                setMode("changes");
              },
            } : undefined}
            draftSeed={queryDraftSeed}
            rowPanelWidth={rowPanelWidth}
            onRowPanelWidthChange={resizeRowPanel}
            onTableRowCountComplete={countProfile?.databaseType === "postgreSql" ? tableRowCounts?.recordPreview : undefined}
            onOpenTableDdl={sourceId && countProfile ? (table) => setTableDdlTarget({ sourceId, table }) : undefined}
            onSchemaDdlCommitted={acceptSchemaDdl}
            onSaveQuery={sourceId && querySupported && !historyPreview ? (name, sql, id) => {
              const outcome = saveNamedQuery(sourceId, name, sql, id);
              if ("query" in outcome) setSavedQueryCatalog({ sourceId, queries: listSavedQueries(sourceId) });
              return outcome;
            } : undefined}
            onOpenAiSettings={() => openSettings("ai")}
            onLocateTable={locateTable}
            onLocateColumn={locateColumn}
            onCreateRelationship={openRelationshipCreate}
            onSendToAgent={desktopShortcuts ? ({ kind, prompt, notice }) => sendPromptToAgent({ source: kind, prompt, notice }) : undefined}
          />
          </LocalAdaptationEnabled.Provider>
          {codeMounted && hasCodeWorkspace && platform.codeReview ? (
            <CodeDatabaseContext.Provider value={codeDatabase.bridge}>
            <WorkspaceVisibleContext.Provider value={codeVisible}>
            <div className="workspace-mode-content" hidden={!codeVisible}>
            <Suspense fallback={<div className="workspace-loading" role="status">{t("navigation.loadingWorkspace")}</div>}>
              <CodeReviewWorkspace docsReview={docsReview} api={platform.codeReview} layoutStore={codeLayoutStore} sidebarId={codeSidebarId} searchAnchor={codeSearchAnchor}
                sidebarOpen={codeSidebarExpanded} setSidebarOpen={setCodeSidebarExpanded}
                outlineId={codeOutlineId} outlineOpen={codeHasInspector && codeOutlineExpanded}
                eslintAvailability={!runtime.data?.localEslint ? "eslintUnavailable"
                  : settings.app.privacy.offlineMode ? "eslintOffline" : "enabled"}
                extensionsMode={runtime.data?.codeExtensions}
                allowFinder={runtime.data?.codeFinderActions === true}
                allowFinderReveal={runtime.data?.codeFinderReveal === true || runtime.data?.codeFinderActions === true}
                extensionsOffline={settings.app.privacy.offlineMode}
                allowDefinitions={runtime.data?.distribution !== "macAppStore"}
                activeDatabaseSourceId={liveAdaptation ? snapshot?.sourceId : undefined}
                activeDatabaseSnapshotId={liveAdaptation ? snapshot?.id : undefined}
                codeGraphSourceId={snapshot?.sourceId}
                codeGraphSnapshotId={snapshot?.id}
                codeGraph={platform.codeGraph}
                codeTableLinks={liveAdaptation ? codeTableLinks : undefined}
                {...systemFiles} fileOpenRequest={codeFileOpenRequest}
                onConsumeFileOpenRequest={(request) => setCodeFileOpenRequest((current) => current === request ? undefined : current)}
                onOpenInTerminal={canOpenProjectTerminal ? openTerminalAt : undefined}
                onSendToAgent={desktopShortcuts ? (prompt, notice) => sendPromptToAgent({ source: "code-comments", prompt, notice }) : undefined}
                onSendAttachmentToAgent={desktopShortcuts ? (payload) => sendPromptToAgent({
                  source: "code-comments",
                  deliveryMode: "attach",
                  prompt: payload.prompt,
                  notice: payload.notice,
                  switchToWorkspace: payload.switchToWorkspace,
                  worktreePath: payload.worktreePath ?? null,
                  attachments: [payload.attachment],
                }) : undefined}
                offlineMode={Boolean(settings.app.privacy.offlineMode)}
                gitNetworkCliAvailable={runtime.data?.gitNetworkCliAvailable}
                onReviewFailure={desktopShortcuts && runtime.data?.distribution === "community" && !settings.app.privacy.offlineMode && settings.remoteAiAllowed !== false
                  ? check => { setFailedCheck(check); switchWorkspace("agents"); } : undefined}
                pendingTaskUrl={pendingGitHubTaskUrl}
                onConsumePendingTaskUrl={() => setPendingGitHubTaskUrl(null)}
                onOpenGitHubSettings={() => openSettings("integrations")}
                onSendGitHubTaskToAgent={desktopShortcuts ? (payload) => sendPromptToAgent({ source: "github-task", ...payload }) : undefined}
                externalModalRequest={externalTaskModalRequest}
                onConsumeExternalModalRequest={() => setExternalTaskModalRequest(null)}
                onOpenExternalUrl={openExternalUrl} />
            </Suspense>
            </div>
            </WorkspaceVisibleContext.Provider>
            </CodeDatabaseContext.Provider>
          ) : null}
          {modelMounted || modelVisible ? (
            <WorkspaceVisibleContext.Provider value={modelVisible}>
            <div className="workspace-mode-content" hidden={!modelVisible}>
              {historyPreview && snapshot ? <div className="workspace-history-banner" role="status"><span>{t("navigation.historicalWorkspaceLayoutChangesAreTemporary")}</span><button type="button" onClick={() => { void returnToLatestModel().catch((reason: unknown) => publishNotice({ id: "return-latest-failed", title: t("navigation.unableToOpenLatestModel"), message: noticeReason(reason), createdAt: new Date().toISOString() })); }}>{t("navigation.returnToLatestModel")}</button></div> : null}
              {snapshot && !preflightOpen && !documentVisible ? (
                <div className="model-subview-toolbar" role="group" aria-label={t("navigation.workspaceActions")}>
                  {ontologySnapshot ? (
                    <Segmented<"er" | "ontology" | "changes">
                      label={t("navigation.modelView")}
                      value={modelMode === "changes" ? "changes" : modelSubView}
                      onChange={(next) => {
                        if (next === "changes") { if (!reviewing) openChangeReview(); return; }
                        if (next === "ontology") setOntologySelection(undefined);
                        setModelSubView(next);
                        if (modelMode !== "explore") setMode("explore");
                      }}
                      options={[
                        { value: "er", label: i18n.locale === "zh-CN" ? "关系图" : t("navigation.erModel") },
                        { value: "changes", label: pendingReviewCount
                          ? t("navigation.reviewChangesWithCount", { count: pendingReviewCount }) : t("navigation.reviewChanges"),
                          title: t("navigation.reviewChangesHelp") },
                        { value: "ontology", label: i18n.locale === "zh-CN" ? "业务口径" : t("ontology.title"),
                          title: i18n.locale === "zh-CN" ? "业务口径 · 订单付款模板" : "Ontology · Order payment template" },
                      ]}
                    />
                  ) : <div />}
                  {returning && !reviewing && <div className="ds-surface"><Button size="small" onClick={() => openChangeReview()}>
                    {i18n.locale === "zh-CN" ? "返回复核" : "Back to review"}
                  </Button></div>}
                  {modelMode === "changes" ? <div className="review-mode-switch">
                    <Segmented label={t("navigation.reviewView")} value={reviewView} onChange={setReviewView}
                      options={[{ value: "review", label: t("navigation.currentReview") }, { value: "history", label: t("navigation.historyComparison") }]} />
                  </div> : null}
                  <div className="workspace-tools">
                    <StructureTools snapshot={snapshot} visibleTableCount={modelMode === "explore" && modelSubView === "er" ? visibleTableCount : undefined}
                      semantics={semanticsSnapshot === snapshot ? semantics : undefined} platform={platform}
                      open={toolsOpen} onOpenChange={setToolsOpen} onPreviewDdl={(trigger) => setDdlPreviewOpen(true, trigger)} onPreflight={() => setPreflightOpen(true)} />
                  </div>
                </div>
              ) : null}
              {!preflightOpen && modelMode === "changes" && reviewView === "history" && changeSet ? (
                <div className="changes-view-toolbar">
                  <Segmented
                    label={t("navigation.changesView")}
                    value={changesView}
                    options={[{ value: "list", label: t("navigation.changeList") }, { value: "diagram", label: t("navigation.diagram") }]}
                    onChange={setChangesView}
                  />
                  {snapshot ? <ComparisonSnapshotSummary changeSet={changeSet} currentSnapshot={snapshot} platform={platform} runtimeKind={runtime.data?.kind} /> : null}
                </div>
              ) : null}
              {preflightMounted && snapshot ? <SchemaPreflightPanel key={JSON.stringify([snapshot.sourceId, snapshot.id, snapshot.fingerprint])} snapshot={snapshot} active={preflightOpen} detailHost={preflightDetailHost}
                onShowDetail={() => compact ? revealCompact() : setPreflightDetailsExpanded(true)}
                onClose={() => setPreflightOpen(false)} onLocate={(key) => {
                  const table = snapshot.schemas.flatMap((schema) => schema.tables).find((item) => item.key.schema === key.schema && item.key.name === key.name);
                  if (table) locateSearchResult({ schema: key.schema, table, matchingColumns: [] });
                }} /> : null}
              {snapshot && (reviewing || returning) && <WorkspaceVisibleContext.Provider value={modelVisible && reviewing}>
                <div className="workspace-mode-content" hidden={!reviewing}>
                {runtime.data?.kind === "desktop" && !historyPreview ? <Suspense fallback={<div className="workspace-loading" role="status">{t("navigation.loadingWorkspace")}</div>}><ChangeReviewWorkspace platform={platform} sourceId={snapshot.sourceId} revision={JSON.stringify([snapshot.id, activeProfile?.updatedAt, reviewRefresh, semantics])} onChanged={refreshSemantics} onRefresh={refreshAvailable ? () => void refreshActive() : undefined}
                  codeProjectId={codeProjectId}
                  onOpenCodeLocation={hasCodeWorkspace ? handleOpenCodeLocation : undefined}
                  onOntologyClosed={() => void queryClient.resetQueries({ queryKey: ontologyDefinitionsKey({ sourceId: snapshot.sourceId }) })}
                  snapshot={ontologySnapshot} initialView={reviewEntryView} autoSelectStructure
                  initialItemKey={ontologyReviewSelection?.sourceId === snapshot.sourceId ? `ontology:${ontologyReviewSelection.id}` : undefined}
                  onOpenOntology={ontologySnapshot ? (id) => {
                    setOntologySelection({ sourceId: ontologySnapshot.sourceId, id });
                    setObjectDocument(undefined);
                    setModelSubView("ontology");
                    setMode("explore");
                  } : undefined} onLocate={(key) => {
                    if (findDocumentObject(snapshot, key)) {
                      setReviewReturn({ snapshot, view: savedView, expanded: rightPanel.expanded });
                      openObjectDocument(key);
                      return true;
                    }
                    const tables = snapshot.schemas.flatMap(schema => schema.tables);
                    const table = key.kind === "table"
                      ? tables.find(t => t.key.schema === key.schema && t.key.name === key.name)
                      : ["column", "primaryKey", "foreignKey", "constraint", "index"].includes(key.kind)
                        ? tableForChild(snapshot, key) : undefined;
                    if (!table || (key.kind === "column" && !table.columns.some(c => c.name === key.name))) return false;
                    setReviewReturn({ snapshot, view: savedView, expanded: rightPanel.expanded });
                    if (key.kind === "column") locateColumn(table, key.name);
                    else locateTable(table);
                    return true;
                }} /></Suspense> : <p>{i18n.locale === "zh-CN" ? "请返回桌面应用中的最新数据库模型进行复核。" : "Return to the latest connected desktop model to review changes."}</p>}
                </div>
              </WorkspaceVisibleContext.Provider>}
              {reviewing && snapshot ? null : showingModelOntology && ontologySnapshot && !preflightOpen && !documentVisible ? (
                <div className="model-ontology-host">
                  {!ontologyRequiresNewerMySql ? (
                    <Suspense fallback={<div className="workspace-loading" role="status">{t("navigation.loadingWorkspace")}</div>}>
                      <OntologyWorkspace
                        key={ontologySnapshot.sourceId}
                        platform={platform}
                        snapshot={ontologySnapshot}
                        initialDefinitionId={ontologyDefinitionId}
                        refreshing={refreshState === "refreshing"}
                        onRefresh={() => void refreshActive()}
                        onViewChanges={(id) => {
                          setOntologyReviewSelection({ sourceId: ontologySnapshot.sourceId, id });
                          setReviewView("review");
                          setMode("changes");
                        }}
                        onOpenQuery={(draft, target) => {
                          if (!querySupported || draft.sourceId !== ontologySnapshot.sourceId || draft.snapshotId !== ontologySnapshot.id) return;
                          setQueryDraftSeed(undefined);
                          const cachedOntology = queryClient.getQueryData<ConfirmedDefinition[]>(
                            ontologyDefinitionsKey({ sourceId: ontologySnapshot.sourceId, snapshotId: ontologySnapshot.id }),
                          );
                          const definitionName = draft.definitionName
                            || (cachedOntology ?? queryOntology.data)?.find((entry) => entry.id === target.id)?.definition.name;
                          workbenchStore.getState().openSqlTab(draft.sourceId, {
                            title: definitionName ?? t("ontology.title"),
                            sql: draft.sql,
                            origin: { kind: "ontology", target, sql: draft.sql },
                          });
                          setMode("database");
                        }}
                      />
                    </Suspense>
                  ) : (
                    <EmptyState title={t("ontology.mysqlVersionRequired")} />
                  )}
                </div>
              ) : modelMode === "changes" && !changeSet ? (
                <ChangesEmptyState snapshot={snapshot} desktop={runtime.data?.kind === "desktop"}
                  hasPreviousSnapshot={Boolean(recentSnapshots.data?.[1])} loading={recentSnapshots.isPending} error={recentSnapshots.isError}
                  refreshing={refreshState === "refreshing"}
                  onHistory={() => { revealInspector(); window.dispatchEvent(new Event("nodalstudio:inspect-history")); }}
                  onRefresh={snapshot && !historyPreview ? () => { void refreshActive(); } : undefined}
                  onRetry={() => { void recentSnapshots.refetch(); }} />
              ) : modelMode === "changes" && changeSet && snapshot && changesView === "list" ? (
                <SchemaChangesPanel
                  key={changeSet.id}
                  changeSet={changeSet}
                  currentSnapshot={snapshot}
                  platform={platform}
                  runtimeKind={runtime.data?.kind}
                />
              ) : snapshot ? (
                <div className="object-canvas-host" style={documentVisible || preflightOpen ? { visibility: "hidden" } : undefined} inert={documentVisible || preflightOpen || modelRelationshipSearchOpen}>
                <LocalAdaptationEnabled.Provider value={liveAdaptation}>
                <DeferredSearchQuery store={modelSearchStore}>{(query) => (
                  <WorkspaceCanvas
                    onOpenHistory={modelMode === "explore" ? () => {
                      revealInspector();
                      window.dispatchEvent(new Event("nodalstudio:inspect-history"));
                    } : undefined}
                    latestSnapshotId={recentSnapshots.data?.[0]}
                    refreshState={refreshState}
                    interactionPaused={preflightOpen || ddlPreviewOpen || documentVisible || modelRelationshipSearchOpen}
                    platform={platform}
                    runtimeKind={runtime.data?.kind}
                    snapshot={snapshot}
                    query={query}
                    changeSet={modelMode === "changes" ? changeSet : undefined}
                    modelTableChanges={modelTableChanges}
                    ambiguousChanges={ambiguousChanges}
                    onSelectTable={inspectTable}
                    selectedTable={selectedTable}
                    onVisibleTableCount={modelMode === "explore" ? setVisibleTableCount : undefined}
                    focusedColumn={columnFocus?.snapshot === snapshot && columnFocus?.table === selectedTable ? columnFocus?.name : undefined}
                    locateRequest={modelMode === "explore" ? locateRequest : undefined}
                    onLocateComplete={finishLocate}
                    navigationReady={semanticsSettledSnapshot === snapshot}
                    semantics={semantics}
                    onAddTablesToDomain={writableModel && semanticsSnapshot === snapshot ? addTablesToDomain : undefined}
                    savedView={savedView}
                    temporaryViewKind={historyPreview ? "historical" : undefined}
                    temporaryViewLabel={historyPreview ? t("navigation.historicalSnapshot") : undefined}
                    onApplyView={writableModel ? applyView : undefined}
                    onSaveView={writableModel ? saveModelView : undefined}
                    onDeleteView={writableModel ? deleteModelView : undefined}
                    onSaveLayout={saveCanvasLayout}
                    layoutLoaded={semanticsSnapshot === snapshot}
                    canvasSettings={settings.app.canvas}
                    layoutWorkerTimeoutMs={settings.app.advanced.layoutWorkerTimeoutMs}
                    highContrastRelations={settings.app.appearance.highContrastRelations}
                    colorBlindPalette={settings.app.appearance.colorBlindPalette}
                    renderDegradeThreshold={settings.app.advanced.renderDegradeThreshold}
                    onPreviewRows={desktopShortcuts && querySupported && !historyPreview ? openTable : undefined}
                    onOpenQuery={querySupported ? openTableInQuery : undefined}
                    onOpenSqlQuery={querySupported ? openSqlInQuery : undefined}
                    onAskAgent={desktopShortcuts && !historyPreview ? (keys) => askAgentAboutTables(keys, "model") : undefined}
                    onValidateLogicalRelationship={writableModel ? async (input) => { requireCurrentModel(input.sourceId); return platform.validateLogicalRelationship(input); } : undefined}
                    onCreateLogicalRelationship={writableModel ? createLogicalRelationship : undefined}
                    onUpdateLogicalRelationship={writableModel ? updateLogicalRelationship : undefined}
                    onDeleteLogicalRelationship={writableModel ? deleteLogicalRelationship : undefined}
                    onIgnoreRelationshipInference={writableModel ? ignoreRelationshipInference : undefined}
                    onRestoreRelationshipInference={writableModel ? restoreRelationshipInference : undefined}
                    relationshipBatchApi={writableModel ? relationshipBatchApi : undefined}
                    onClearSearch={() => setModelQuery("")}
                  />
                )}</DeferredSearchQuery>
                </LocalAdaptationEnabled.Provider>
                </div>
              ) : exampleOpen ? (
                <Suspense fallback={<div className="workspace-loading" role="status">{t("navigation.loadingWorkspace")}</div>}>
                  <ModelReviewExample onClose={() => setExampleOpen(false)} />
                </Suspense>
              ) : (
                <>
                  <div className="canvas-grid" />
                  <div className="hero-card">
                    <p className="eyebrow">{t("navigation.eXPLORECHANGESHISTORY")}</p>
                    <h2>{hasSavedConnections ? t("navigation.selectADatabaseToExplore") : t("navigation.yourDatabaseModelKeptVisible")}</h2>
                    <p>
                      {hasSavedConnections
                        ? t("navigation.chooseASavedConnectionFromTheDatabasePicker")
                        : t("navigation.connectADatabaseToGenerateAnERMap")}
                    </p>
                    <div className="model-hero-actions ds-surface">
                      {runtime.data?.kind === "desktop" && <Button variant="primary" onClick={() => {
                        setLeftPanel(current => ({ ...current, expanded: true }));
                        setModelConnectionRequest(() => () => setModelConnectionRequest(null));
                      }}>{i18n.locale === "zh-CN" ? "连接数据库" : "Connect database"}</Button>}
                      <Button onClick={() => setExampleOpen(true)}>{i18n.locale === "zh-CN" ? "试用订单示例" : "Try order example"}</Button>
                    </div>
                  </div>
                </>
              )}
              {preflightMounted && !preflightOpen && snapshot && modelMode === "explore" ? <div className="preflight-resume ds-surface"><button onClick={() => setPreflightOpen(true)}>{t("preflight.resume")}</button></div> : null}
              {documentVisible && snapshot && documentObject ? <ObjectDocument key={JSON.stringify([snapshot.id, documentObject.key])} snapshot={snapshot} object={documentObject} onClose={returning ? () => openChangeReview() : closeObjectDocument} onSelect={openObjectDocument} onSelectTable={locateTable} /> : null}
            </div>
            </WorkspaceVisibleContext.Provider>
          ) : null}
          </div>
          {snapshot && !historyPreview && runtime.data?.kind === "desktop" ? (["explore", "database"] as const).map((workspace) => {
            const search = relationshipSearches[workspace];
            if (!search || search.snapshot !== snapshot) return null;
            const visible = search.mode === mode;
            return <WorkspaceVisibleContext.Provider key={workspace} value={visible}>
              <LocalAdaptationEnabled.Provider value={liveAdaptation}>
              <div className="workspace-mode-content" hidden={!visible}>
                <BusinessExplorer
                  key={JSON.stringify([snapshot.id, search.table.key, search.question])}
                  snapshot={snapshot} semantics={semantics} settings={settings} platform={platform} desktop
                  initialTable={search.table} initialQuestion={search.question}
                  initialPrivateAliases={search.privateAliases}
                  sourceLabel={dataSources.find((source) => source.id === snapshot.sourceId)?.displayName}
                  onDraftQuery={querySupported && snapshot.database.databaseType !== "sqlite" ? draftFromContext : undefined}
                  onClose={() => {
                    clearRelationshipSearch(workspace);
                    searchInputRef.current?.focus({ preventScroll: true });
                    closeSchemaSearch();
                  }}
                  onLocate={(table) => { clearRelationshipSearch(workspace); locateTable(table); }}
                  onExplain={(table) => { clearRelationshipSearch(workspace); locateTable(table); revealInspector(); setExplainRequest((value) => value + 1); }}
                  onOpenSettings={() => openSettings("ai")}
                />
              </div>
              </LocalAdaptationEnabled.Provider>
            </WorkspaceVisibleContext.Provider>;
          }) : null}
        </section>

        {!compact && (modelInspectorVisible || mode === "database") && <SidebarRail
          side="right"
          expanded={inspectorExpanded}
          width={inspectorWidth}
          minWidth={RIGHT_PANEL_LIMITS.min}
          maxWidth={RIGHT_PANEL_LIMITS.max}
          onResize={(width) => {
            if (mode === "database") setDatabaseIdentifiersPanel((current) => ({ ...current, width }));
            else setRightPanel((current) => ({ ...current, width }));
          }}
          onToggle={toggleRightInspector}
        />}

        <aside className="inspector" id={databaseIdentifiersId} aria-label={t("databaseWorkbench.identifiers.title")}
          hidden={!databaseVisible || !inspectorExpanded}>
          {inspectorExpanded && <DatabaseIdentifiers
            key={snapshot?.sourceId}
            snapshot={snapshot}
            canDrag={activeDatabaseTab?.kind === "sql" && querySupported && !historyPreview}
          />}
        </aside>
        <aside className="inspector" aria-label={t("business.inspector")} hidden={!modelInspectorVisible || !inspectorExpanded}>
          {documentVisible && documentObject ? <ObjectDocumentProperties key={JSON.stringify(documentObject.key)} object={documentObject} /> : null}
          <div className="inspector-page" ref={setPreflightDetailHost} hidden={!preflightOpen} />
          <div className="inspector-page" hidden={showingModelOntology || documentVisible || preflightOpen}>
          <WorkspaceVisibleContext.Provider value={modelInspectorVisible && inspectorExpanded && !documentVisible && !preflightOpen}>
          <LocalAdaptationEnabled.Provider value={liveAdaptation}>
          <InspectorPanel
            onOpenObject={openObjectDocument}
            columnFocus={columnFocus?.snapshot === snapshot && columnFocus?.table === selectedTable ? columnFocus : undefined}
            explainRequest={explainRequest}
            snapshot={snapshot}
            selectedTable={selectedTable}
            historicalSelection={historicalSelection}
            changeSet={changeSet}
            modelChangeSet={modelChangeSet}
            modelTableChange={currentTable ? modelTableChanges?.get(modelTableKey(currentTable.key)) : undefined}
            modelChangeRequest={modelChangeRequest}
            semantics={semanticsSnapshot === snapshot ? semantics : emptySemantics}
            settings={settings}
            runtime={runtime.data}
            platform={platform}
            historyRevision={snapshot?.id ?? ""}
            onSaveAnnotation={saveAnnotation}
            onSemanticsChange={changeSemantics}
            onRefreshSemantics={refreshSemantics}
            onApplyView={(view) => {
              setObjectDocument(undefined);
              clearRelationshipSearch("explore");
              setPreflightOpen(false);
              closeSchemaSearch();
              setMode("explore");
              applyView(view);
            }}
            historyPreview={inspectingHistory}
            onOpenQuery={querySupported && !inspectingHistory && !historicalSelection ? openTableInQuery : undefined}
            onAskAgent={desktopShortcuts && !inspectingHistory && !historicalSelection ? (table) => askAgentAboutTables([table.key], "model") : undefined}
            codeProjectId={codeProjectId}
            onOpenCodeLocation={hasCodeWorkspace ? handleOpenCodeLocation : undefined}
            onOpenSettings={openSettings}
            onSelectSnapshot={handleHistorySnapshot}
            onCompareSnapshots={handleComparison}
            onReviewChanges={() => { setReviewView("history"); setMode("changes"); setChangesView("list"); }}
          />
          </LocalAdaptationEnabled.Provider>
          </WorkspaceVisibleContext.Provider>
          </div>
        </aside>
      </section>
      {globalUnlockOpen && !globalReadOnlyStatus.enforcedByPolicy ? (
        <GlobalReadOnlyUnlockDialog
          environment={headerEnvironment}
          busy={globalReadOnlyBusy}
          error={globalReadOnlyError}
          onCancel={() => {
            setGlobalUnlockOpen(false);
            setGlobalReadOnlyError(undefined);
          }}
          onConfirm={(durationMinutes) => { void applyGlobalReadOnly(false, durationMinutes); }}
        />
      ) : null}
      {settingsOpen ? (
        <Suspense fallback={<div className="page-loading-overlay" role="status">{t("navigation.loadingWorkspace")}</div>}><SettingsPage
          platform={platform}
          settings={settings}
          runtime={runtime.data}
          desktopShortcutRows={desktopShortcutRows}
          personalAliasesAvailable={runtime.data?.kind === "desktop" && !historyPreview}
          connectionFolderStatus={connectionFolder.data}
          onConnectionFolderStatus={(status) => { queryClient.setQueryData(["connection-folder-status"], status); }}
          connectionFolderMergeError={connectionFolderMergeError}
          onConnectionFolderMergeError={setConnectionFolderMergeError}
          dataSources={dataSources}
          activeConnectionId={activeConnectionId}
          activeSourceId={snapshot?.sourceId}
          activeDatabase={snapshot?.database}
          activeProjectId={activeCodeProject.data?.id}
          activeSavedProjectId={activeCodeProject.data?.savedProjectId ?? undefined}
          activeRepoKey={activeCodeProject.data?.key}
          activeRepoName={activeCodeProject.data?.name}
          onOpenExternalUrl={openExternalUrl}
          initialCategory={settingsCategory}
          onCategoryChange={setSettingsCategory}
          leaveRef={settingsLeave}
          onClose={closeSettings}
          onUpdateApp={updateAppSettings}
          onCheckForUpdates={checkForUpdates}
          onUpdateSource={updateSourceSettings}
          onResetApp={async () => {
            await platform.resetAppSettings();
            resetSemanticSyncState();
            notifySemanticStatusChanged();
            resizeRowPanel(DEFAULT_ROW_PANEL_WIDTH);
            setSettings(await platform.getSettings(snapshot?.sourceId));
          }}
          onResetSource={async () => {
            if (!snapshot) return;
            setSettings(await platform.resetDataSourceSettings(snapshot.sourceId));
            void queryClient.invalidateQueries({ queryKey: ["agents-database-context", snapshot.sourceId] });
          }}
          onReload={async () => {
            // Settings failure must not leave imported or deleted knowledge eligible.
            await Promise.all([
              platform.getSettings(snapshot?.sourceId).then((next) => {
                if (activeSemanticSession.current === semanticSession) setSettings(next);
              }),
              hasGlobalReadOnlyApi ? globalReadOnlyQuery.refetch() : Promise.resolve(),
              refreshSemantics(),
              snapshot ? recentSnapshots.refetch() : Promise.resolve(),
            ]);
          }}
          globalReadOnlyStatus={hasGlobalReadOnlyApi ? globalReadOnlyStatus : undefined}
          onLockGlobalReadOnly={() => { void applyGlobalReadOnly(true); }}
          onRequestUnlockGlobalReadOnly={() => {
            setGlobalReadOnlyError(undefined);
            setGlobalUnlockOpen(true);
          }}
          onDataSourcesChanged={refreshDataSources}
          onFactoryReset={(reset) => {
            const workspaceCleared = resetWorkspaceStorage(reset.workspaceResetGeneration);
            globalNote.reset();
            queryClient.removeQueries({
              predicate: ({ queryKey: [name] }) => typeof name === "string" && (
                name.startsWith("local-agent-") || name.startsWith("native-agent-")
                || name === "native-history-bookmark" || name === "agent-discussion"
                || name === "command-palette-agent-sessions" || name === "docs-conversations"
                || name === "compare-worktrees-diff"
              ),
            });
            let cacheCleanupFailed = reset.cacheCleanupFailed || !workspaceCleared;
            // Ignore startup captures and saved snapshots requested before the reset.
            beginSourceOpen();
            clearOpenDatabase();
            setGlobalUnlockOpen(false);
            setGlobalReadOnlyError(undefined);
            void queryClient.cancelQueries({ queryKey: ["global-database-read-only"] });
            queryClient.setQueryData(["global-database-read-only"], { enabled: true, enforcedByPolicy: false });
            setActiveConnectionId(undefined);
            queryClient.removeQueries({ queryKey: codeReviewKeys.all });
            queryClient.setQueryData(codeReviewKeys.current, null);
            setCodeMounted(false);
            setCodeFileOpenRequest(undefined);
            setPendingGitHubTaskUrl(null);
            setExternalTaskModalRequest(null);
            setDocsReview(undefined);
            saveStoredOrchestrationByRepo({});
            agentInbox.reset();
            setAgentPromptRequest(undefined);
            setOpenAgentConversation(null);
            setDocOffer(current => current?.draft?.conversation ? undefined : current);
            setReceipt(undefined);
            setAgentsMounted(false);
            setAgentPresenceStore(createAgentPresenceStore());
            setAgentResetVersion((version) => version + 1);
            discardPendingAdaptation();
            resetSemanticSyncState();
            notifySemanticStatusChanged();
            clearWorkingSet();
            queryClient.removeQueries({ queryKey: ["personal-search-aliases"] });
            if (!clearQuerySessions()) cacheCleanupFailed = true;
            clearSavedQueries();
            workbenchStore.getState().clearAll();
            setSavedQueryCatalog(undefined);
            clearTableDataPreferences();
            resizeRowPanel(DEFAULT_ROW_PANEL_WIDTH);
            setMode("explore");
            setPreflightMounted(false);
            setRelationshipSearches({});
            setDataSources([]);
            setSettings(defaultEffectiveSettings());
            const warnings = [];
            if (reset.pendingCredentialCleanup) warnings.push(t("settings.factoryResetCredentialsPending"));
            if (reset.pendingGithubCleanup) warnings.push(t("settings.factoryResetGithubPending"));
            if (reset.pendingMcpCleanup) warnings.push(t("settings.factoryResetMcpPending"));
            if (warnings.length) warnings.push(t("settings.factoryResetRetry"));
            if (cacheCleanupFailed) warnings.push(t("settings.factoryResetCacheWarning"));
            setResetWarning(warnings.length ? [t("settings.factoryResetCommitted"), ...warnings].join(" ") : undefined);
            closeSettings();
            return Promise.resolve();
          }}
        /></Suspense>
      ) : null}
      {commandPaletteOpen ? <CommandPalette commands={commands} onRun={runWorkspaceCommand} onClose={() => setCommandPaletteOpen(false)} /> : null}
      {desktopShortcuts && appleKeyboard && platform.quitFromKeyboard &&
        <ConfirmQuitShortcut confirm={settings.app.general.confirmBeforeQuit} onNativeQuit={platform.onNativeQuit} onQuit={quitFromKeyboard} />}
      <TopbarModeContextMenu
        menu={modeContextMenu}
        canStash={orderedModes.length > 1}
        stashedCount={stashedOrderedModes.length}
        onStash={stashMode}
        onRestoreAll={restoreAllModes}
        onClose={() => setModeContextMenu(null)}
      />
      <NavigationReorderToast />
    </main>
    </ActiveTaskProvider>
    </DocsContext.Provider>
    {ddlMounted ? <div ref={ddlHost} className="ddl-session-host" hidden={!ddlPreviewOpen}><Suspense fallback={<div role="status">{t("navigation.loadingWorkspace")}</div>}><DdlImportPanel active={ddlPreviewOpen} canvasSettings={settings.app.canvas} runtimeKind={runtime.data?.kind} onReturn={() => setDdlPreviewOpen(false)} onClose={() => { setDdlPreviewOpen(false); setDdlMounted(false); }} /></Suspense></div> : null}
    {aliasesLatest && aliasDialog && aliasDialog.snapshot === snapshot && <PersonalAliasDialog
      snapshot={aliasDialog.snapshot} term={aliasDialog.term} table={aliasDialog.table}
      includeComments={Boolean(settings.source?.ai.includeComments)} onSave={saveAlias} onClose={() => setAliasDialog(undefined)} />}
    </SearchAliasesContext.Provider>
    </WorkingSetBridgeContext.Provider>
    </LocalSemanticEnabled.Provider>
    </LocalAdaptationEnabled.Provider>
    </I18nProvider>
  );
}

type WorkspaceCommandId = Exclude<CodeViewAction, "command-palette"> | "open-model" | "open-ontology" | "open-database" | "open-note" | "new-sql-tab" | "open-code" | "open-terminal" | "open-docs" | "open-agents" | "search" | "toggle-left" | "toggle-right" | "fit" | "view-all" | "focus-selected"
  | "relayout" | "ddl-preview" | "refresh" | "preflight" | "review" | "settings" | "settings-git" | "settings-ai" | "capabilities"
  | `agent-session:${string}`;

const COMMAND_PALETTE_SHORTCUT = "Mod+Shift+P";

function dispatchCodeShortcut(shortcut: CodeShortcut) {
  return !window.dispatchEvent(new Event(codeShortcutEvent(shortcut), { cancelable: true }));
}

function workspaceShortcutHint(label: string, shortcut?: string) {
  return shortcut ? {
    title: `${label} (${formatCommandShortcut(shortcut)})`,
    ariaKeyShortcuts: shortcut.replace("Mod", usesAppleKeyboard() ? "Meta" : "Control"),
    shortcutBadge: formatCommandShortcut(shortcut),
  } : undefined;
}

function activeAppShortcut(binding: string | undefined, inQuery: boolean, workspaceShortcuts: string[]) {
  if (!binding) return undefined;
  const normalized = binding.trim().toLowerCase();
  if (workspaceShortcuts.some((shortcut) => shortcutBindingId(shortcut) === shortcutBindingId(binding))) return undefined;
  if (inQuery && normalized === QUERY_SAVE_SHORTCUT.toLowerCase()) return undefined;
  const parts = normalized.split("+");
  const key = parts.pop();
  const mod = parts.includes("mod");
  const shift = parts.includes("shift");
  const alt = parts.includes("alt");
  if ((mod && shift && !alt && key === "p") || (inQuery && mod && !alt && ["r", "enter", "."].includes(key ?? ""))) {
    return undefined;
  }
  return binding;
}

function matchesShortcut(event: KeyboardEvent, binding: string) {
  const parts = binding.trim().toLowerCase().split("+");
  const key = parts.at(-1);
  const modifier = event.metaKey || event.ctrlKey;
  return (
    event.key.toLowerCase() === key &&
    modifier === parts.includes("mod") &&
    event.shiftKey === parts.includes("shift") &&
    event.altKey === parts.includes("alt")
  );
}

function formatAppBytes(bytes: number) {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
