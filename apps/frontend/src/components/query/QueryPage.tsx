import { DialogGrip } from "../../design-system/DialogGrip";
import { useContext } from "react";
import { WorkspaceVisibleContext } from "../../design-system/workspace-visibility";
import { LocalAdaptationEnabled } from "../../platform/local-adaptation";
import type { CodeQueryHandoff } from "../../platform/code-view";
import { ProjectSqlSave } from "../code-view/ProjectSqlSave";
import { normalizeQueryError, queryErrorMessages } from "../../i18n/query-errors";
import { useI18n, type Translate } from "../../i18n";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode, type SetStateAction } from "react";
import type { CaptureSnapshotResult, ConnectionEnvironment, DatabaseSnapshot, GlobalReadOnlyStatus, QueryExecutionResult, QueryHistoryEntry, NodalStudioPlatform, SqlClassificationReport, WriteSqlExecutionResult } from "../../platform";
import { matchingOntologyDefinitions, type ConfirmedDefinition, type DefinitionRevision, type OntologyQueryDraft } from "../../platform/ontology-types";
import { ddlEngineNames, schemaDdlTargetKey, type SchemaDdlInput, type SchemaDdlReceipt, type SchemaDdlTarget } from "../../platform/schema-ddl";
import { QueryRunControls } from "./QueryRunControls";
import { QueryDraftPanel, type QueryDraftSeed } from "./QueryDraftPanel";
import type { EffectiveSettings, SemanticBundle, TableDefinition } from "../../platform";
import { ActionIcon } from "../ActionIcon";
import { WorkspaceNotification, type WorkspaceNotificationMessage } from "../WorkspaceNotification";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";
import { sanitizeLogicalDatabaseName } from "../agents/agent-db-context";
import "./query-workspace.css";
import { QueryHistory } from "./QueryHistory";
import { EmptyState } from "../../design-system/EmptyState";
import { QueryResultGrid } from "./QueryResultGrid";
import { ExecutedSql } from "./ExecutedSql";
import { ExplainPlanView } from "./ExplainPlanView";
import { buildExplainStatement, parseExplainResult } from "./explain-plan";
import { cachedQueryOutput, flushQueryDraft, legacyQueryWorkspaceKey, loadQuerySession, openQuerySession, queryOutputIds, queryWorkspaceKey, recoverQueryDraft, resizedQueryResultHeight, stageQuerySession, unboundQueryWorkspaceKey, type DraftOrigin, type QueryResultOrigin, type QuerySession, type QueryTab } from "./query-state";
import { SqlEditor, type SqlEditorHandle } from "./SqlEditor";
import { planSqlExecution } from "./sql-validation";
import { resolveCapability } from "../../platform/capabilities";
import { SchemaDdlDialog } from "./SchemaDdlDialog";
import { WriteSqlConfirmDialog, type WriteSqlConfirmOptions } from "./WriteSqlConfirmDialog";
import type { SavedQuery, SaveQueryOutcome } from "./saved-queries";
import { ModalSurface } from "../../design-system/ModalSurface";
import { QueryOntologySheet } from "./QueryOntologySheet";
import { formatCommandShortcut, QUERY_SAVE_SHORTCUT, usesAppleKeyboard } from "../command-shortcuts";
import { queryAgentStore } from "./query-agent-store";
import { queryResultStore, type ExecutionResultRef } from "./query-result-store";
import { hasActiveKeyboardComposition, isKeyboardComposing } from "../keyboard-composition";

const INLINE_SQL_PLAN_LIMIT = 12_000;
const LARGE_SQL_PLAN_DELAY_MS = 200;

export type QueryActivity = "running" | "cancelling" | "writing" | NonNullable<QuerySession["outcome"]>;

export interface OpenQueryRequest {
  id: number;
  sql: string;
  sourceId?: string;
  kind?: "saved" | "new" | "ontology" | "project";
  projectHandoff?: CodeQueryHandoff;
  savedQuery?: SavedQuery;
  ontology?: { draft: OntologyQueryDraft; target: DefinitionRevision };
}

function updateSession(current: QuerySession, action: SetStateAction<QuerySession>): QuerySession {
  const next = typeof action === "function" ? action(current) : action;
  // Cover typing, programmatic replacements and undo. Moving the cursor or
  // changing the selection alone does not edit the document.
  const output = next.output;
  if (output?.origin && !output.origin.edited && output === current.output && current.draft !== next.draft) {
    return { ...next, output: { ...output, origin: { ...output.origin, edited: true } } };
  }
  return next;
}

function resetQueryOutput(session: QuerySession, sourceId: string, message: string, reason: "connection" | "draft" = "connection"): QuerySession {
  return {
    ...session, outputSourceId: sourceId, outputConnectionRevision: undefined, outputSnapshotId: undefined,
    output: undefined, writeExecution: undefined, executedAt: undefined, outcome: undefined, message,
    activeTab: reason === "draft" ? "results" : "message",
    // Keep the receipt link after editing the same connection, never across documents.
    writeOperationId: reason === "connection" && session.outputSourceId === sourceId ? session.writeOperationId : undefined,
  };
}

function formatWriteSqlError(bt: Translate, error: unknown): string {
  if (typeof error === "string") {
    try {
      const parsed: unknown = JSON.parse(error);
      if (typeof parsed === "object" && parsed && "kind" in parsed && "message" in parsed) {
        const normalized = normalizeQueryError(bt, parsed);
        return `${bt(queryErrorMessages[normalized.kind])}: ${normalized.message}`;
      }
    } catch {
      return error;
    }
    return error;
  }
  if (typeof error === "object" && error && "kind" in error && "message" in error) {
    const normalized = normalizeQueryError(bt, error);
    return `${bt(queryErrorMessages[normalized.kind])}: ${normalized.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  const normalized = normalizeQueryError(bt, error);
  return `${bt(queryErrorMessages[normalized.kind])}: ${normalized.message}`;
}

type NetworkWriteTarget = Extract<SchemaDdlTarget, { databaseType: "postgreSql" | "mySql" }>;

interface PendingWriteConfirmation {
  queryId: string;
  target: NetworkWriteTarget;
  targetKey: string;
  sql: string;
  draft: string;
  snapshotId?: string;
  report: SqlClassificationReport;
}

interface ActiveQueryRun {
  connectionRevision?: string;
  queryId?: string;
  stopped: boolean;
  write?: boolean;
  cancelAttempt?: number;
}

interface QueryPageProps {
  executionPaused?: boolean;
  onOpenWriteAudit?: (operationId?: string) => void;
  platform: NodalStudioPlatform;
  snapshot?: DatabaseSnapshot;
  runtimeKind?: "desktop" | "web";
  openRequest?: OpenQueryRequest;
  onConsumeOpenRequest?: () => void;
  settings?: EffectiveSettings;
  semantics?: SemanticBundle;
  selectedTable?: TableDefinition;
  draftSeed?: QueryDraftSeed;
  connectionName?: string;
  connectionRevision?: string;
  onOpenAiSettings?: () => void;
  onLocateTable?: (table: TableDefinition) => void;
  onLocateColumn?: (table: TableDefinition, columnName: string) => void;
  onCreateRelationship?: (source: TableDefinition, target?: TableDefinition) => void;
  ontology?: { entries: ConfirmedDefinition[]; loading: boolean; reload: () => void; review: (id: string) => void };
  ontologyPanel?: ReactNode;
  ontologyActive?: boolean;
  onOntologyActiveChange?: (active: boolean) => void;
  ddlTarget?: SchemaDdlTarget;
  connectionEnvironment?: ConnectionEnvironment;
  connectionReadOnlyLock?: boolean;
  globalReadOnlyStatus?: GlobalReadOnlyStatus;
  onSchemaDdlCommitted?: (target: SchemaDdlTarget, capture?: CaptureSnapshotResult) => void;
  savedQueries?: readonly SavedQuery[];
  onOpenProjectFile?: (path: string) => void;
  onSaveQuery?: (name: string, sql: string, id?: string) => SaveQueryOutcome;
  onSendToAgent?: (payload: { kind: "query-sql" | "query-error"; prompt: string; notice?: string }) => void;
  sessionKeyOverride?: string;
  workbenchTabMode?: "sql" | "ai-canvas";
  active?: boolean;
  onActivityChange?: (activity: QueryActivity | undefined) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSavedQueryChange?: (saved?: Pick<SavedQuery, "id" | "name">) => void;
  onOpenAiCanvas?: () => void;
  onOpenSqlFromCanvas?: (sql: string, options?: { title?: string; origin?: DraftOrigin; turnId?: string }) => void;
}

export function QueryPage({ platform, snapshot, executionPaused = false, onOpenWriteAudit, runtimeKind, openRequest, onConsumeOpenRequest, settings, semantics, selectedTable, draftSeed, connectionName, connectionRevision, onOpenAiSettings, onLocateTable, onLocateColumn, onCreateRelationship, ontology, ontologyPanel, ontologyActive = false, onOntologyActiveChange, ddlTarget, connectionEnvironment, connectionReadOnlyLock = false, globalReadOnlyStatus, onSchemaDdlCommitted, savedQueries, onSaveQuery, onOpenProjectFile, onSendToAgent, sessionKeyOverride, workbenchTabMode, active = true, onActivityChange, onDirtyChange, onSavedQueryChange, onOpenAiCanvas, onOpenSqlFromCanvas }: QueryPageProps) {
  const workspaceVisible = useContext(WorkspaceVisibleContext);
  const interactive = active && workspaceVisible;
  const { t: bt, formatDate } = useI18n();
  const globalReadOnlyLocked = Boolean(globalReadOnlyStatus?.enabled);
  const readOnlyLock = connectionReadOnlyLock || globalReadOnlyLocked;
  const writeBlockReason = globalReadOnlyLocked && globalReadOnlyStatus?.enforcedByPolicy
    ? bt("globalReadOnly.policyBlockedError")
    : connectionReadOnlyLock
      ? bt("connectionSafety.readOnlyLockBlocked")
      : globalReadOnlyLocked ? bt("globalReadOnly.sqlWriteBlocked") : undefined;
  const seedId = draftSeed?.sourceId === snapshot?.sourceId && draftSeed?.snapshotId === snapshot?.id
    ? draftSeed?.id : undefined;
  const [draftRequested, setDrafting] = useState(seedId !== undefined);
  const [previousSeedId, setPreviousSeedId] = useState(seedId);
  if (previousSeedId !== seedId) {
    setPreviousSeedId(seedId);
    if (seedId !== undefined) setDrafting(true);
  }
  const draftSourceSettings = settings?.source;
  const draftPrivacy = settings?.app.privacy;
  const draftRelationships = semantics?.logicalRelationships;
  const draftGroups = semantics?.domainGroups;
  const draftKnowledge = semantics?.knowledge;
  const draftBinding = useMemo(() => JSON.stringify([draftSourceSettings, draftPrivacy, draftRelationships, draftGroups, draftKnowledge]),
    [draftSourceSettings, draftPrivacy, draftRelationships, draftGroups, draftKnowledge]);
  const [generatedRequest, setGeneratedRequest] = useState<{ sourceId: string; snapshotId: string; sql: string; binding: string; turnId?: string }>();
  const [appliedDraft, setAppliedDraft] = useState<{ sourceId: string; snapshotId: string; previous: string; previousOrigin?: DraftOrigin; sql: string; turnId?: string }>();
  const [draftExecution, setDraftExecution] = useState<{ sourceId: string; snapshotId: string; sql: string; result: QueryExecutionResult }>();
  const [rawExplainQueryId, setRawExplainQueryId] = useState<string>();
  const [lastExplainedSql, setLastExplainedSql] = useState<string>();
  const [lastExecutionRefs, setLastExecutionRefs] = useState<{ sourceId: string; refs: ExecutionResultRef[] }>();
  const [runningCanvasTurnId, setRunningCanvasTurnId] = useState<string>();
  const [ontologyChoice, setOntologyChoice] = useState<{ scopeKey: string; matches?: string[] }>();
  const ontologyScopeKey = ontology && snapshot ? JSON.stringify([snapshot.sourceId, snapshot.id]) : undefined;
  const choice = ontologyChoice?.scopeKey === ontologyScopeKey ? ontologyChoice : undefined;
  const activeOntologyScope = useRef(ontologyScopeKey);
  useLayoutEffect(() => {
    activeOntologyScope.current = ontologyScopeKey;
    return () => { activeOntologyScope.current = undefined; };
  }, [ontologyScopeKey]);
  const editorTabRef = useRef<HTMLButtonElement>(null);
  const draftTabRef = useRef<HTMLButtonElement>(null);
  const ontologyTabRef = useRef<HTMLButtonElement>(null);
  const editorId = useId();
  const [runType, setRunType] = useState<"reading" | "writing">();
  const executing = runType !== undefined;
  const [classifyingWrite, setClassifyingWrite] = useState(false);
  const [applyingDdl, setApplyingDdl] = useState(false);
  const documentBusy = executing || classifyingWrite || applyingDdl;
  const pendingGenerated = generatedRequest?.sourceId === snapshot?.sourceId && generatedRequest?.snapshotId === snapshot?.id && generatedRequest?.binding === draftBinding ? generatedRequest : undefined;
  // Let the current execution finish before accepting a replacement document.
  const currentOpen = !documentBusy && openRequest && (!openRequest.sourceId || openRequest.sourceId === snapshot?.sourceId)
    && (!openRequest.ontology || (ontology && openRequest.ontology.draft.snapshotId === snapshot?.id)) ? openRequest : undefined;
  const pendingOpen = pendingGenerated ?? currentOpen;
  const ontologyRequest = pendingGenerated ? undefined : currentOpen?.ontology;
  const choiceEntries = (ontology?.entries ?? []).filter((entry) =>
    ontologyRequest ? entry.id === ontologyRequest.target.id : !choice?.matches || choice.matches.includes(entry.id));
  const closeOpen = () => { if (pendingGenerated) setGeneratedRequest(undefined); else onConsumeOpenRequest?.(); };
  const outputId = useId();
  const pageRef = useRef<HTMLElement>(null);
  const outputRef = useRef<HTMLElement>(null);
  const [focusOutput, setFocusOutput] = useState(false);
  const sourceId = snapshot?.sourceId ?? "no-source";
  const capability = resolveCapability("read-only-query", runtimeKind, snapshot?.database.databaseType);
  const localAdaptationEnabled = useContext(LocalAdaptationEnabled);
  const desktopReady = !executionPaused && Boolean(snapshot) && capability.status === "supported";
  const canExploreLocally = Boolean(snapshot && runtimeKind === "desktop" && settings && semantics);
  const canDraftSql = snapshot?.database.databaseType !== "sqlite" && desktopReady && Boolean(settings && semantics);
  const canOpenCanvas = canExploreLocally && !executionPaused;
  const showingOntology = workbenchTabMode ? false : Boolean(ontologyPanel && ontologyActive);
  const drafting = workbenchTabMode === "ai-canvas"
    ? canOpenCanvas
    : workbenchTabMode === "sql"
      ? false
      : canOpenCanvas && draftRequested && !showingOntology;
  const nonSqlTab = drafting || showingOntology;
  const sessionKey = sessionKeyOverride ?? queryWorkspaceKey(sourceId);
  const sourceChangedMessage = bt("savedQueries.databaseChanged");
  const [session, setSession] = useReducer(updateSession, undefined, () => {
    const saved = openQuerySession(sessionKey, sourceId);
    if (saved.outputSourceId === sourceId) return saved;
    return saved.outputSourceId || saved.output || saved.outcome
      ? resetQueryOutput(saved, sourceId, sourceChangedMessage)
      : { ...saved, outputSourceId: sourceId };
  });
  const savedQuery = session.savedQuery;
  const isDefaultSessionKey = !sessionKeyOverride || sessionKeyOverride === queryWorkspaceKey(sourceId);
  const recoverableWorkspace = isDefaultSessionKey && snapshot && !session.draft && !session.previousDraft
    ? [unboundQueryWorkspaceKey, legacyQueryWorkspaceKey].find((workspace) => {
      const stored = loadQuerySession(workspace);
      return stored.draft || stored.previousDraft;
    }) : undefined;
  const [saveName, setSaveName] = useState<string>();
  const [saveFeedback, setSaveFeedback] = useState<{ key: "saved" | "nameTaken" | "storageError" }>();
  const saveNotification = useMemo<WorkspaceNotificationMessage | undefined>(() => saveFeedback && ({
    text: bt(`savedQueries.${saveFeedback.key}`),
    tone: saveFeedback.key === "saved" ? "success" : "error",
  }), [bt, saveFeedback]);
  const [historyRecord, setHistoryRecord] = useState<{ sourceId: string; entries: QueryHistoryEntry[] }>({ sourceId, entries: [] });
  const history = desktopReady && historyRecord.sourceId === sourceId ? historyRecord.entries : [];
  const [cancelling, setCancelling] = useState(false);
  const startedAt = useRef(0);
  const [pendingWriteConfirm, setPendingWriteConfirm] = useState<PendingWriteConfirmation>();
  const [executionSelection, setExecutionSelection] = useState<{ sessionKey: string; document: string; sql: string }>();
  const [ddlPreview, setDdlPreview] = useState<SchemaDdlInput>();
  const ddlInFlight = useRef(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const editorRef = useRef<SqlEditorHandle>(null);
  const restoreEditorFocus = useRef(false);
  const activeQuery = useRef<ActiveQueryRun | undefined>(undefined);
  const [previousSession, setPreviousSession] = useState({ sourceId, sessionKey });
  const sourceRevision = useRef(0);
  const stopResizeRef = useRef<(() => void) | undefined>(undefined);
  const projectHandoff = session.origin?.kind === "project" ? session.origin.handoff : undefined;
  const liveDdlTarget = !readOnlyLock && !projectHandoff && session.origin?.kind !== "unavailable" && desktopReady && ddlTarget?.sourceId === sourceId && ddlTarget.databaseType === snapshot?.database.databaseType
    ? ddlTarget : undefined;
  const liveWriteTarget = liveDdlTarget?.databaseType !== "sqlite" ? liveDdlTarget : undefined;
  const editorPlaceholder = liveWriteTarget ? bt("writeSql.editorPlaceholder")
    : liveDdlTarget ? bt("schemaDdl.editorPlaceholder", { value0: ddlEngineNames[liveDdlTarget.databaseType] })
    : bt("business.writeAReadOnlySELECTQuery");
  const dialect = snapshot?.database.databaseType ?? "postgreSql";
  const selectedSql = executionSelection?.sessionKey === sessionKey && (executionSelection.document === session.draft
    || (session.draft.includes("\r") && executionSelection.document === session.draft.replace(/\r\n?/g, "\n"))) ? executionSelection.sql : undefined;
  const primarySql = selectedSql ?? session.draft;
  const inlinePlan = useMemo(() => primarySql.length <= INLINE_SQL_PLAN_LIMIT ? planSqlExecution(primarySql, dialect) : undefined, [primarySql, dialect]);
  const [settledPlan, setSettledPlan] = useState<{ sql: string; dialect: typeof dialect; plan: ReturnType<typeof planSqlExecution> }>();
  useEffect(() => {
    if (!active || inlinePlan) return;
    const timer = window.setTimeout(() => setSettledPlan({ sql: primarySql, dialect, plan: planSqlExecution(primarySql, dialect) }), LARGE_SQL_PLAN_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [active, inlinePlan, primarySql, dialect]);
  const executionPlan = inlinePlan ?? (settledPlan?.sql === primarySql && settledPlan.dialect === dialect ? settledPlan.plan : undefined);
  const executionKind = executionPlan?.kind;
  const requiresWrite = executionPlan && executionPlan.kind !== "query" && executionPlan.requiresWriteAccess;
  const blockedExecution = !nonSqlTab && !executing && requiresWrite
    ? writeBlockReason : undefined;
  const action = blockedExecution ? "blocked"
    : drafting || executing || executionKind === "query" || executionKind === "empty" ? "query"
    : (liveWriteTarget && requiresWrite) || (liveDdlTarget && executionKind === "ddl") ? "write" : "hint";
  const targetKey = liveDdlTarget && schemaDdlTargetKey(liveDdlTarget);
  const writeTargetKey = liveWriteTarget && schemaDdlTargetKey(liveWriteTarget);
  const activeDdlPreview = ddlPreview && schemaDdlTargetKey(ddlPreview) === targetKey ? ddlPreview : undefined;
  const activeWriteConfirm = pendingWriteConfirm && !readOnlyLock && pendingWriteConfirm.targetKey === writeTargetKey
    && pendingWriteConfirm.draft === session.draft && pendingWriteConfirm.snapshotId === snapshot?.id
    ? pendingWriteConfirm : undefined;
  const editorBlocked = Boolean(pendingOpen || choice || activeDdlPreview || applyingDdl || classifyingWrite || activeWriteConfirm);
  const canSave = Boolean(onSaveQuery && desktopReady && session.draft.trim() && !drafting && !editorBlocked);
  const appleKeyboard = usesAppleKeyboard();
  const saveShortcut = formatCommandShortcut(QUERY_SAVE_SHORTCUT, appleKeyboard);
  const currentDdlTargetKey = useRef(targetKey);
  const writeReviewRevision = useRef(0);
  useLayoutEffect(() => {
    currentDdlTargetKey.current = targetKey;
    writeReviewRevision.current += 1;
    return () => { currentDdlTargetKey.current = undefined; };
  }, [targetKey, snapshot?.id, session.draft, active]);
  if (ddlPreview && !activeDdlPreview) setDdlPreview(undefined);
  if (pendingWriteConfirm && !activeWriteConfirm) setPendingWriteConfirm(undefined);
  // Entering a snapshot-only context must not publish a late live result. A
  // write already dispatched still owns its receipt, even while reads pause.
  // A profile can be repointed without changing its source ID or snapshot.
  // Keep the draft but never bind rows or pending reads to the replacement.
  const replaced = session.outputConnectionRevision !== undefined && session.outputConnectionRevision !== connectionRevision;
  const olderSnapshot = Boolean(session.outputSnapshotId && session.outputSnapshotId !== snapshot?.id);
  if (replaced && runType !== "writing" && session.outputSourceId === sourceId) {
    setSession(resetQueryOutput(session, sourceId, session.writeOperationId ? bt("dbContext.changedWrite") : sourceChangedMessage));
    setDraftExecution(undefined);
    setLastExecutionRefs(undefined);
  }
  const [readContext, setReadContext] = useState({ executionPaused, connectionRevision });
  if (executionPaused !== readContext.executionPaused || connectionRevision !== readContext.connectionRevision) {
    setReadContext({ executionPaused, connectionRevision });
    if (runType === "reading") {
      setRunType(undefined);
      setRunningCanvasTurnId(undefined);
      setCancelling(false);
      if (!replaced) {
        setSession((current) => ({ ...current, outcome: "cancelled", message: bt("dbContext.readStopped"), activeTab: "message" }));
      }
    }
  }
  useLayoutEffect(() => {
    const read = activeQuery.current;
    if (!read || read.write || (!executionPaused && read.connectionRevision === connectionRevision)) return;
    sourceRevision.current += 1;
    activeQuery.current = undefined;
    read.stopped = true;
    if (read.queryId) void platform.cancelQuery(read.queryId).catch(() => {});
  }, [executionPaused, connectionRevision, platform]);
  const [previousActive, setPreviousActive] = useState(active);
  if (previousActive !== active) {
    setPreviousActive(active);
    if (!active) {
      setPendingWriteConfirm(undefined);
      setDdlPreview(undefined);
      setSaveName(undefined);
      setOntologyChoice(undefined);
    }
  }

  if (previousSession.sourceId !== sourceId || previousSession.sessionKey !== sessionKey) {
    const sourceChanged = previousSession.sourceId !== sourceId;
    setPreviousSession({ sourceId, sessionKey });
    setDrafting(seedId !== undefined);
    setSaveName(undefined);
    setSaveFeedback(undefined);
    setRunType(undefined);
    setCancelling(false);
    setClassifyingWrite(false);
    setPendingWriteConfirm(undefined);
    setRunningCanvasTurnId(undefined);
    setFocusOutput(false);
    setAppliedDraft(undefined);
    setDraftExecution(undefined);
    setRawExplainQueryId(undefined);
    setLastExplainedSql(undefined);
    setLastExecutionRefs(undefined);
    setGeneratedRequest(undefined);
    setOntologyChoice(undefined);
    const loaded = openQuerySession(sessionKey, sourceId);
    setSession(
      sourceChanged || loaded.outputSourceId !== sourceId
        ? resetQueryOutput(loaded, sourceId, sourceChangedMessage)
        : loaded,
    );
  } else if (savedQuery && savedQueries && !savedQueries.some((query) => query.id === savedQuery.id)) {
    setSession({ ...session, savedQuery: undefined });
    setSaveName(undefined);
    setSaveFeedback(undefined);
  }
  useLayoutEffect(() => { stageQuerySession(sessionKey, session); }, [sessionKey, session]);
  useLayoutEffect(() => {
    if (!interactive) flushQueryDraft(sessionKey);
  }, [interactive, sessionKey]);
  useEffect(() => {
    const flush = () => flushQueryDraft(sessionKey);
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [sessionKey]);
  useLayoutEffect(() => () => flushQueryDraft(sessionKey), [sessionKey]);
  useLayoutEffect(() => {
    if (!interactive || !restoreEditorFocus.current || document.activeElement !== document.body) return;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) editorRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [interactive]);
  const activity = applyingDdl || runType === "writing" ? "writing" : cancelling ? "cancelling" : executing ? "running"
    : session.output?.origin?.edited && session.outcome === "succeeded" ? undefined : session.outcome;
  const notifyActivity = useEffectEvent(() => onActivityChange?.(activity));
  useEffect(() => { notifyActivity(); }, [activity]);
  useEffect(() => {
    if (!interactive) stopResizeRef.current?.();
  }, [interactive]);
  const matchingSavedQuery = savedQuery ? savedQueries?.find((query) => query.id === savedQuery.id) : undefined;
  const isDirty = savedQuery
    ? (matchingSavedQuery ? session.draft !== matchingSavedQuery.sql : Boolean(session.draft.trim()))
    : Boolean(session.draft.trim());
  const notifyDirty = useEffectEvent((dirty: boolean) => { onDirtyChange?.(dirty); });
  useEffect(() => {
    if (workbenchTabMode === "ai-canvas") return;
    notifyDirty(isDirty);
  }, [isDirty, sessionKey, workbenchTabMode]);
  const notifySavedQuery = useEffectEvent((saved?: Pick<SavedQuery, "id" | "name">) => { onSavedQueryChange?.(saved); });
  const savedQueryId = savedQuery?.id;
  const savedQueryName = savedQuery?.name;
  useEffect(() => {
    if (workbenchTabMode === "ai-canvas") return;
    notifySavedQuery(savedQueryId && savedQueryName ? { id: savedQueryId, name: savedQueryName } : undefined);
  }, [savedQueryId, savedQueryName, sessionKey, workbenchTabMode]);
  const resultPinOwner = `sql-editor-output:${sessionKey}`;
  useEffect(() => {
    const ids = session.outputSourceId === sourceId ? queryOutputIds(session.output) : [];
    queryResultStore.pinResults(resultPinOwner, ids, sourceId);
    return () => { queryResultStore.unpinOwner(resultPinOwner); };
  }, [session.output, session.outputSourceId, resultPinOwner, sourceId]);
  const historySnapshotId = snapshot?.id;
  useEffect(() => {
    if (!active || !historySnapshotId || !desktopReady) return;
    let current = true;
    void platform.listQueryHistory(sourceId).then((entries) => { if (current) setHistoryRecord({ sourceId, entries }); }).catch(() => { if (current) setHistoryRecord({ sourceId, entries: [] }); });
    return () => { current = false; };
  }, [active, platform, desktopReady, historySnapshotId, sourceId]);
  useLayoutEffect(() => {
    if (executing) startedAt.current = performance.now();
  }, [executing]);
  useEffect(() => {
    if (!executing || !interactive) return;
    const timer = window.setInterval(() => setElapsedMs(performance.now() - startedAt.current), 100);
    return () => window.clearInterval(timer);
  }, [interactive, executing]);
  const detachedExecutionMessage = useEffectEvent((write: boolean) =>
    bt(write ? "queryExecution.writeDetached" : "queryExecution.executionDetached"));
  useLayoutEffect(() => () => {
    stopResizeRef.current?.();
    sourceRevision.current += 1;
    const run = activeQuery.current;
    if (run || ddlInFlight.current) {
      const closingSession = loadQuerySession(sessionKey);
      if (closingSession.outputSourceId === sourceId) {
        const message = detachedExecutionMessage(Boolean(run?.write || ddlInFlight.current));
        stageQuerySession(sessionKey, { ...closingSession, message, activeTab: "message" });
      }
    }
    if (run && !run.write) {
      run.stopped = true;
      if (run.queryId) void platform.cancelQuery(run.queryId).catch(() => {});
    }
    activeQuery.current = undefined;
  }, [platform, sourceId, sessionKey]);

  function showBlockedWrite(text: string) {
    setSession((current) => ({
      ...current, outcome: undefined, message: { kind: "writeBlocked", text }, activeTab: "message", outputCollapsed: false,
    }));
  }

  async function executeWriteSqlBatch(
    target: NetworkWriteTarget,
    sqlText: string,
    report: SqlClassificationReport,
    options: WriteSqlConfirmOptions,
  ) {
    if (!interactive || !activeWriteConfirm || !snapshot || !desktopReady || executing || activeQuery.current || ddlInFlight.current) return;
    if (writeBlockReason) {
      setPendingWriteConfirm(undefined);
      showBlockedWrite(writeBlockReason);
      return;
    }
    const revision = sourceRevision.current;
    const { queryId } = activeWriteConfirm;
    const execution: ActiveQueryRun = { queryId, stopped: false, write: true };
    activeQuery.current = execution;
    setPendingWriteConfirm(undefined);
    setDraftExecution(undefined);
    setLastExecutionRefs(undefined);
    setRunType("writing");
    setElapsedMs(0);
    setSession((current) => ({
      ...current,
      output: undefined,
      writeExecution: undefined,
      outcome: undefined,
      writeOperationId: queryId,
      outputConnectionRevision: connectionRevision,
      outputSnapshotId: snapshot.id,
      executedAt: new Date().toISOString(),
      message: bt("writeSql.executing"),
      activeTab: "message",
      outputCollapsed: false,
    }));
    try {
      const writeResult: WriteSqlExecutionResult = await platform.executeWriteSql({
        queryId,
        sourceId: target.sourceId,
        databaseType: target.databaseType,
        host: target.host,
        port: target.port,
        database: target.database,
        username: target.username,
        profileUpdatedAt: target.profileUpdatedAt,
        sql: sqlText,
        rowLimit: session.rowLimit,
        timeoutMs: 30_000,
        rollbackOnError: options.rollbackOnError,
        acknowledgedRisk: report.highestRisk,
        ...(options.confirmationInput !== undefined ? { confirmationInput: options.confirmationInput } : {}),
      }, () => {
        if (execution.stopped && execution.queryId === queryId) requestCancellation(execution, queryId);
      });
      const writeContainsDdl = Boolean(writeResult.containsDdl ?? writeResult.classification?.containsDdl);
      if (sourceRevision.current !== revision) {
        if (writeContainsDdl && writeResult.ddlRefreshed && writeResult.refreshedCapture) {
          onSchemaDdlCommitted?.(target, writeResult.refreshedCapture);
        }
        return;
      }
      const rowResults: QueryExecutionResult[] = writeResult.statements
        .filter((stmt) => stmt.columns.length > 0)
        .map((stmt) => ({
          queryId: `${writeResult.queryId}:${stmt.index}`,
          columns: stmt.columns,
          rows: stmt.rows,
          rowCount: stmt.rowCount ?? stmt.rows.length,
          durationMs: stmt.durationMs,
          truncated: stmt.truncated,
          notices: stmt.notices,
        }));
      // RETURNING grids share the bounded row cache. Do not create an agent
      // handoff or duplicate the SQL in result metadata.
      rowResults.forEach((result, index) => {
        queryResultStore.store({
          resultId: `${result.queryId}:${index}`, queryId: result.queryId, statementIndex: index,
          sourceId, snapshotId: snapshot.id, connectionRevision, origin: "manual",
          executedSql: "", executedAt: new Date().toISOString(),
        }, result);
      });
      const messages: string[] = [];
      for (const [idx, stmt] of writeResult.statements.entries()) {
        const stmtDetail = stmt.columns.length > 0
          ? bt("business.rowsInMs", { value0: stmt.rows.length, value1: stmt.durationMs, value2: stmt.truncated ? bt("businessExtra.limitReached") : "" })
          : `${stmt.rowsAffected === 1 ? bt("writeSql.result.oneRowAffected") : bt("writeSql.result.rowsAffected", { count: stmt.rowsAffected })} · ${bt("writeSql.result.durationMs", { value0: stmt.durationMs })}`;
        messages.push(
          writeResult.statements.length > 1
            ? bt("queryExecution.statementMessage", { number: idx + 1, message: stmtDetail })
            : stmtDetail,
          ...stmt.notices,
        );
      }
      if (writeResult.refreshError) {
        messages.push(bt("schemaDdl.refreshFailed", { value0: writeResult.refreshError }));
      }
      setSession((current) => ({
        ...current,
        output: rowResults.length > 0 ? { results: rowResults, numbered: rowResults.length > 1 } : undefined,
        writeExecution: writeResult,
        outcome: writeResult.rolledBack ? "failed" : "succeeded",
        message: messages.join("\n"),
        activeTab: writeResult.rolledBack
          ? "message"
          : rowResults.length > 1
            ? 0
            : rowResults.length === 1
              ? "results"
              : "message",
        outputCollapsed: false,
      }));
      if (writeContainsDdl && writeResult.ddlRefreshed && writeResult.refreshedCapture) {
        onSchemaDdlCommitted?.(target, writeResult.refreshedCapture);
      }
    } catch (error) {
      if (sourceRevision.current !== revision) return;
      const { kind } = normalizeQueryError(bt, error);
      const message = formatWriteSqlError(bt, error);
      setSession((current) => ({
        ...current,
        output: undefined,
        writeExecution: undefined,
        outcome: kind === "cancelled" ? "cancelled" : kind === "timeout" ? "timedOut" : "failed",
        message,
        activeTab: "message",
        outputCollapsed: false,
      }));
    } finally {
      execution.queryId = undefined;
      if (sourceRevision.current === revision) {
        activeQuery.current = undefined;
        setRunType(undefined);
        setCancelling(false);
        const entries = await platform.listQueryHistory(sourceId).catch(() => []);
        if (sourceRevision.current === revision && !activeQuery.current) setHistoryRecord({ sourceId, entries });
      }
    }
  }

  async function reviewSql(target: NetworkWriteTarget, sqlText: string, scope: QueryResultOrigin["scope"]) {
    const revision = sourceRevision.current;
    const targetRevision = writeReviewRevision.current;
    const reviewTargetKey = schemaDdlTargetKey(target);
    setClassifyingWrite(true);
    try {
      const report = await platform.classifySqlStatement(target.sourceId, sqlText);
      if (sourceRevision.current !== revision) return;
      setClassifyingWrite(false);
      if (targetRevision !== writeReviewRevision.current) return;
      if (report.statementCount === 0) {
        setSession((current) => ({ ...current, outcome: undefined, writeExecution: undefined, message: bt("writeSql.enterSql"), activeTab: "message", outputCollapsed: false }));
        editorRef.current?.focus();
        return;
      }
      if (report.highestRisk === "safe") {
        await executeReadonlySql(sqlText, report.statements.map((statement) => statement.sql), scope);
        return;
      }
      setPendingWriteConfirm({
        queryId: crypto.randomUUID(),
        target,
        targetKey: reviewTargetKey,
        sql: sqlText,
        draft: session.draft,
        snapshotId: snapshot?.id,
        report,
      });
    } catch (error) {
      if (sourceRevision.current !== revision) return;
      setClassifyingWrite(false);
      if (targetRevision !== writeReviewRevision.current) return;
      const message = formatWriteSqlError(bt, error);
      setSession((current) => ({
        ...current,
        output: undefined,
        writeExecution: undefined,
        outcome: "failed",
        message,
        activeTab: "message",
        outputCollapsed: false,
      }));
    }
  }

  async function runExplain(sqlText: string) {
    const plan = planSqlExecution(sqlText, dialect);
    const singleStatement = plan.kind === "query" && plan.statements.length > 0
      ? plan.statements[0]
      : sqlText;
    const explainSql = buildExplainStatement(singleStatement, dialect);
    if (!explainSql) {
      setSession((current) => ({ ...current, outcome: undefined, message: bt("queryExecution.enterQuery"), activeTab: "message", outputCollapsed: false }));
      editorRef.current?.focus();
      return;
    }
    setRawExplainQueryId(undefined);
    setLastExplainedSql(singleStatement.trim());
    await run(explainSql, "explain");
  }

  async function run(sqlText: string, mode?: "review" | "explain" | "statement" | "selection") {
    if (!interactive || !snapshot || !desktopReady || nonSqlTab || executing || activeQuery.current || ddlInFlight.current || editorBlocked) return;
    if (mode !== "explain") {
      setLastExplainedSql(undefined);
    }
    if (session.origin?.kind === "unavailable" || (projectHandoff && (projectHandoff.sourceId !== sourceId || projectHandoff.snapshotId !== snapshot.id))) {
      setSession((current) => ({ ...current, outcome: "failed", message: bt("codeView.queryTargetError"), activeTab: "message", outputCollapsed: false }));
      return;
    }
    const plan = planSqlExecution(sqlText, dialect);
    const { kind } = plan;
    if (writeBlockReason && plan.kind !== "query" && plan.requiresWriteAccess) {
      showBlockedWrite(writeBlockReason);
      return;
    }
    const scope = mode && mode !== "review" ? mode : selectedSql === sqlText ? "selection" : "document";
    if (liveWriteTarget && kind !== "empty" && (mode === "review" || kind !== "query")) {
      await reviewSql(liveWriteTarget, sqlText, scope);
      return;
    }
    if (kind === "ddl" && liveDdlTarget) {
      setDdlPreview({ ...liveDdlTarget, sql: sqlText });
      return;
    }
    if (kind !== "query") {
      const message = kind === "multiple" ? bt("queryExecution.multipleStatements")
        : kind === "ddl" ? bt("queryExecution.ddlUnavailable")
        : kind === "unsupported" ? bt(liveDdlTarget ? "queryExecution.unsupportedWithDdl" : "queryExecution.unsupported")
        : bt(liveWriteTarget ? "writeSql.enterSql" : liveDdlTarget ? "queryExecution.enterStatement" : "queryExecution.enterQuery");
      setSession((current) => ({ ...current, outcome: undefined, message, activeTab: "message", outputCollapsed: false }));
      if (kind === "empty" || kind === "multiple") editorRef.current?.focus();
      return;
    }
    await executeReadonlySql(sqlText, plan.statements, scope);
  }

  async function executeReadonlySql(sqlText: string, statements: string[], scope: QueryResultOrigin["scope"]) {
    if (!snapshot) return;
    const currentApplied = appliedDraft && appliedDraft.sourceId === sourceId && appliedDraft.snapshotId === snapshot.id ? appliedDraft : undefined;
    const isUneditedDraft = Boolean(currentApplied && sqlText.trim() === currentApplied.sql.trim());
    const resultOrigin = currentApplied
      ? (isUneditedDraft ? "agentDraft" as const : "agentDraftEdited" as const)
      : session.origin?.kind === "ontology" ? "ontologyRecipe" as const : "manual" as const;
    if (!isUneditedDraft) setAppliedDraft(undefined);
    setDraftExecution(undefined);
    setLastExecutionRefs(undefined);
    const execution: ActiveQueryRun = { stopped: false, connectionRevision };
    const revision = sourceRevision.current;
    activeQuery.current = execution;
    const rowLimit = session.rowLimit;
    const numbered = statements.length > 1;
    setRunType("reading");
    setElapsedMs(0);
    setSession((current) => ({
      ...current,
      output: undefined,
      writeExecution: undefined,
      outcome: undefined,
      writeOperationId: undefined,
      outputConnectionRevision: connectionRevision,
      outputSnapshotId: snapshot.id,
      executedAt: new Date().toISOString(),
      message: numbered ? bt("queryExecution.runningBatch", { count: statements.length }) : bt("business.executingReadOnlyQuery"),
      activeTab: "message",
      outputCollapsed: false,
    }));
    const storedRefs: ExecutionResultRef[] = [];
    const messages: string[] = [];
    let outcome: QuerySession["outcome"] = "succeeded";
    let statementNumber = 0;
    try {
      for (const sql of statements) {
        statementNumber += 1;
        if (execution.stopped) {
          outcome = "cancelled";
          messages.push(bt("queryExecution.stoppedBeforeStatement", { number: statementNumber }));
          break;
        }
        const queryId = crypto.randomUUID();
        execution.queryId = queryId;
        const input = { queryId, sourceId, sql, rowLimit, timeoutMs: 30_000, adaptationSnapshotId: localAdaptationEnabled ? snapshot.id : undefined, ...(projectHandoff && { projectHandoff }) };
        const result = await platform.executeReadonlyQuery(input, () => {
          // Stop may be pressed while the native command is still registering.
          if (execution.stopped && execution.queryId === queryId) requestCancellation(execution, queryId);
        });
        execution.queryId = undefined;
        if (sourceRevision.current !== revision) return;
        const ref: ExecutionResultRef = {
          resultId: `${result.queryId}:${statementNumber - 1}`,
          queryId: result.queryId,
          statementIndex: statementNumber - 1,
          sourceId,
          snapshotId: snapshot.id,
          connectionRevision,
          origin: resultOrigin,
          turnId: currentApplied?.turnId,
          executedSql: sql,
          executedAt: new Date().toISOString(),
        };
        queryResultStore.store(ref, result);
        storedRefs.push(ref);
        if (!numbered) setDraftExecution({ sourceId, snapshotId: snapshot.id, sql: sqlText, result });
        const summary = bt("business.rowsInMs", { value0: result.rowCount, value1: result.durationMs, value2: result.truncated ? bt("businessExtra.limitReached") : "" });
        messages.push(numbered ? bt("queryExecution.statementMessage", { number: statementNumber, message: summary }) : summary, ...result.notices);
      }
    } catch (error) {
      if (sourceRevision.current !== revision) return;
      const normalized = normalizeQueryError(bt, error);
      outcome = normalized.kind === "cancelled" ? "cancelled" : normalized.kind === "timeout" ? "timedOut" : "failed";
      const message = `${bt(queryErrorMessages[normalized.kind])}: ${normalized.message}`;
      messages.push(numbered ? bt("queryExecution.statementMessage", { number: statementNumber, message }) : message);
    } finally {
      execution.queryId = undefined;
      if (sourceRevision.current === revision) {
        if (storedRefs.length) {
          setLastExecutionRefs({ sourceId, refs: storedRefs });
          if (currentApplied?.turnId) {
            queryAgentStore.attachResultsToTurn(sourceId, currentApplied.turnId, storedRefs);
          }
        }
        const output = storedRefs.length
          ? cachedQueryOutput(sourceId, storedRefs.map((ref) => ref.resultId), numbered) : undefined;
        const firstAvailable = output?.results.findIndex((result) => result !== undefined) ?? -1;
        setSession((current) => ({
          ...current,
          output: output && { ...output, origin: { scope, edited: session.draft !== current.draft } },
          outcome,
          message: messages.join("\n"),
          activeTab: outcome !== "succeeded" ? "message" : numbered ? Math.max(0, firstAvailable) : "results",
          outputCollapsed: false,
        }));
        activeQuery.current = undefined;
        setRunType(undefined);
        setCancelling(false);
        const entries = await platform.listQueryHistory(sourceId).catch(() => []);
        if (sourceRevision.current === revision && !activeQuery.current) setHistoryRecord({ sourceId, entries });
      }
    }
  }

  async function runCanvasSql(sqlText: string, turnId: string) {
    if (!interactive || !snapshot || !desktopReady || executing || activeQuery.current || ddlInFlight.current || activeDdlPreview || pendingOpen || choice) return;
    const plan = planSqlExecution(sqlText, dialect);
    if (plan.kind !== "query") {
      const message = plan.kind === "multiple" ? bt("queryExecution.multipleStatements")
        : plan.kind === "ddl" ? bt("queryExecution.ddlUnavailable")
        : plan.kind === "unsupported" ? bt("queryExecution.unsupported")
        : bt("queryExecution.enterQuery");
      queryAgentStore.updateTurn(sourceId, turnId, (t) => ({ ...t, runError: message }));
      return;
    }
    queryAgentStore.updateTurn(sourceId, turnId, (t) => ({ ...t, runError: undefined }));
    const execution: ActiveQueryRun = { stopped: false, connectionRevision };
    const revision = sourceRevision.current;
    activeQuery.current = execution;
    const rowLimit = session.rowLimit;
    const { statements } = plan;
    setRunType("reading");
    setRunningCanvasTurnId(turnId);
    setElapsedMs(0);
    const storedRefs: ExecutionResultRef[] = [];
    let statementNumber = 0;
    let runError: string | undefined;
    try {
      for (const sql of statements) {
        statementNumber += 1;
        if (execution.stopped) {
          runError = bt("queryExecution.stoppedBeforeStatement", { number: statementNumber });
          break;
        }
        const queryId = crypto.randomUUID();
        execution.queryId = queryId;
        const input = { queryId, sourceId, sql, rowLimit, timeoutMs: 30_000, adaptationSnapshotId: localAdaptationEnabled ? snapshot.id : undefined };
        const result = await platform.executeReadonlyQuery(input, () => {
          if (execution.stopped && execution.queryId === queryId) requestCancellation(execution, queryId);
        });
        execution.queryId = undefined;
        if (sourceRevision.current !== revision) return;
        const ref: ExecutionResultRef = {
          resultId: `${result.queryId}:${statementNumber - 1}`,
          queryId: result.queryId,
          statementIndex: statementNumber - 1,
          sourceId,
          snapshotId: snapshot.id,
          connectionRevision,
          origin: "agentDraft",
          turnId,
          executedSql: sql,
          executedAt: new Date().toISOString(),
        };
        queryResultStore.store(ref, result);
        storedRefs.push(ref);
      }
    } catch (error) {
      if (sourceRevision.current !== revision) return;
      const normalized = normalizeQueryError(bt, error);
      runError = `${bt(queryErrorMessages[normalized.kind])}: ${normalized.message}`;
    } finally {
      execution.queryId = undefined;
      if (sourceRevision.current === revision) {
        if (storedRefs.length) {
          queryAgentStore.attachResultsToTurn(sourceId, turnId, storedRefs);
        }
        if (runError) {
          queryAgentStore.updateTurn(sourceId, turnId, (t) => ({ ...t, runError }));
        }
        activeQuery.current = undefined;
        setRunType(undefined);
        setCancelling(false);
        setRunningCanvasTurnId(undefined);
        const entries = await platform.listQueryHistory(sourceId).catch(() => []);
        if (sourceRevision.current === revision && !activeQuery.current) setHistoryRecord({ sourceId, entries });
      }
    }
  }

  function showDdlMessage(message: string, outcome?: QuerySession["outcome"]) {
    setSession((current) => ({ ...current, output: undefined, outcome, message, activeTab: "message", outputCollapsed: false }));
  }

  async function applyDdl(request: SchemaDdlInput) {
    if (!interactive || request !== activeDdlPreview || activeQuery.current || ddlInFlight.current) return;
    const revision = sourceRevision.current;
    const requestKey = schemaDdlTargetKey(request);
    const isCurrent = () => sourceRevision.current === revision && currentDdlTargetKey.current === requestKey;
    ddlInFlight.current = true;
    setApplyingDdl(true);
    setDdlPreview(undefined);
    setDraftExecution(undefined);
    showDdlMessage("");
    let receipt: SchemaDdlReceipt;
    try {
      receipt = await platform.executeSchemaDdl(request);
    } catch (error) {
      if (isCurrent()) showDdlMessage(bt("schemaDdl.failed", { value0: normalizeQueryError(bt, error).message }), "failed");
      return;
    } finally {
      ddlInFlight.current = false;
      setApplyingDdl(false);
    }
    if (receipt.kind === "outcomeUnknown") {
      if (isCurrent()) showDdlMessage(bt("schemaDdl.outcomeUnknown"));
      return;
    }
    onSchemaDdlCommitted?.(request, receipt.kind === "refreshed" ? receipt.capture : undefined);
    if (!isCurrent()) return;
    showDdlMessage(receipt.kind === "refreshed" ? bt("schemaDdl.committed")
      : bt("schemaDdl.refreshFailed", { value0: receipt.message }), "succeeded");
  }

  function stopQuery() {
    const execution = activeQuery.current;
    if (!execution || cancelling) return;
    execution.stopped = true;
    const { queryId } = execution;
    if (queryId) requestCancellation(execution, queryId);
    else setCancelling(true);
  }

  function requestCancellation(execution: ActiveQueryRun, queryId: string) {
    const attempt = (execution.cancelAttempt ?? 0) + 1;
    execution.cancelAttempt = attempt;
    const isCurrent = () => activeQuery.current === execution && execution.queryId === queryId && execution.cancelAttempt === attempt;
    if (isCurrent()) setCancelling(true);
    void platform.cancelQuery(queryId).then((accepted) => {
      if (!accepted && isCurrent()) setCancelling(false);
    }).catch((error: unknown) => {
      if (isCurrent()) {
        setCancelling(false);
        setSession((current) => ({ ...current, message: bt("business.unableToStopQuery", { value0: normalizeQueryError(bt, error).message }), activeTab: "message" }));
      }
    });
  }
  function updateHistory(mutation: Promise<unknown>) {
    const revision = sourceRevision.current;
    void mutation.then(async () => {
      if (sourceRevision.current !== revision) return;
      const entries = await platform.listQueryHistory(sourceId);
      if (sourceRevision.current === revision) setHistoryRecord({ sourceId, entries });
    }).catch((error: unknown) => {
      if (sourceRevision.current === revision) {
        setSession((current) => ({ ...current, message: bt("savedQueries.historyUpdateFailed", { reason: normalizeQueryError(bt, error).message }), activeTab: "message", outputCollapsed: false }));
      }
    });
  }
  function showEditor() { setDrafting(false); setFocusOutput(false); }
  function clearDocumentReferences() {
    setAppliedDraft(undefined);
    setDraftExecution(undefined);
    setLastExecutionRefs(undefined);
    setRawExplainQueryId(undefined);
    setLastExplainedSql(undefined);
  }
  function loadRequestedQuery(sql: string, append: boolean, origin?: DraftOrigin) {
    const fromOntology = origin?.kind === "ontology";
    const namedRequest = fromOntology || (!pendingGenerated && Boolean(currentOpen?.kind));
    const opened = append || pendingGenerated || fromOntology ? undefined : currentOpen?.savedQuery;
    setSaveName(undefined);
    setSaveFeedback(undefined);
    if (namedRequest) clearDocumentReferences();
    showEditor();
    setSession((current) => ({
      ...(namedRequest ? resetQueryOutput(current, sourceId, bt("business.ready"), "draft") : current),
      draft: append ? `${current.draft.trimEnd()}\n\n${sql}` : sql,
      savedQuery: opened && { id: opened.id, name: opened.name },
      origin: append ? current.origin : origin,
      previousDraft: namedRequest && !append && current.draft.trim() && current.draft !== sql
        ? { sql: current.draft, rowLimit: current.rowLimit, origin: current.origin } : current.previousDraft,
    }));
    closeOpen();
    requestAnimationFrame(() => editorRef.current?.focus());
  }
  function openMatchingOntology(question: string) {
    if (!ontologyScopeKey || !ontology || executing || applyingDdl || pendingOpen) return false;
    const matches = matchingOntologyDefinitions(ontology.entries, question);
    if (!matches.length) return false;
    setOntologyChoice({ scopeKey: ontologyScopeKey, matches: matches.map((entry) => entry.id) });
    return true;
  }
  function persistQuery(name: string) {
    if (!onSaveQuery || !canSave || !name.trim()) return;
    const outcome = onSaveQuery(name.trim(), session.draft, savedQuery?.id);
    if ("error" in outcome) {
      setSaveFeedback({ key: outcome.error });
      return;
    }
    setSession((current) => ({ ...current, savedQuery: { id: outcome.query.id, name: outcome.query.name } }));
    setSaveName(undefined);
    setSaveFeedback({ key: "saved" });
  }
  function openNameDialog() {
    setSaveName(savedQuery?.name ?? "");
    setSaveFeedback(undefined);
  }
  function requestSave() {
    if (!canSave || saveName !== undefined) return;
    if (savedQuery) persistQuery(savedQuery.name);
    else openNameDialog();
  }
  const handleSaveShortcut = useEffectEvent((event: KeyboardEvent) => {
    const modifier = appleKeyboard ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (!interactive || !modifier || event.key.toLowerCase() !== "s" || event.shiftKey || event.altKey || isKeyboardComposing(event) || event.defaultPrevented) return;
    if (!pageRef.current || pageRef.current.closest("[inert], [hidden], [aria-hidden='true']")
      || document.querySelector("dialog[open], [aria-modal='true']")) return;
    event.preventDefault();
    if (!event.repeat) requestSave();
  });
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => handleSaveShortcut(event);
    window.addEventListener("keydown", handleKey, true);
    return () => window.removeEventListener("keydown", handleKey, true);
  }, []);
  function closeSaveQuery() {
    setSaveName(undefined);
    setSaveFeedback(undefined);
  }
  function restorePreviousDraft() {
    setSession((current) => current.previousDraft ? {
      ...resetQueryOutput(current, sourceId, bt("business.ready"), "draft"),
      draft: current.previousDraft.sql, rowLimit: current.previousDraft.rowLimit,
      previousDraft: undefined, origin: current.previousDraft.origin, savedQuery: undefined,
    } : current);
    setSaveFeedback(undefined);
    clearDocumentReferences();
    editorRef.current?.focus();
  }
  function selectTab(tab: QueryTab) { setSession((current) => ({ ...current, activeTab: tab, outputCollapsed: false })); }
  function beginResultResize(event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = outputRef.current?.getBoundingClientRect().height || session.resultHeight;
    stopResizeRef.current?.();
    document.body.classList.add("is-resizing-query-output");
    setSession((current) => ({ ...current, outputCollapsed: false }));
    const move = (moveEvent: MouseEvent) => {
      moveEvent.preventDefault();
      const resultHeight = resizedQueryResultHeight(startHeight, startY, moveEvent.clientY);
      setSession((current) => current.resultHeight === resultHeight ? current : { ...current, resultHeight, outputResized: true });
    };
    const finish = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", finish);
      document.body.classList.remove("is-resizing-query-output");
      stopResizeRef.current = undefined;
    };
    stopResizeRef.current = finish;
    window.addEventListener("mousemove", move, { passive: false });
    window.addEventListener("mouseup", finish, { once: true });
  }
  const outputHeight = session.outputCollapsed ? "46px" : session.outputResized ? `${session.resultHeight}px`
    : workbenchTabMode === "sql" && session.output?.results.length ? "55%" : "45%";
  const { output, activeTab } = session;
  const messageText = typeof session.message === "object" ? session.message.text : session.message;
  const writeBlocked = typeof session.message === "object" && session.message.kind === "writeBlocked";
  // A validation message (e.g. an attempted write under a read-only lock)
  // is not a receipt for the last statement. Keep the previous result tab.
  const writeExecution = activeTab === "message" && !session.outcome ? undefined : session.writeExecution;
  const resultIndex = typeof activeTab === "number" ? activeTab : 0;
  const activeResult = output?.results[resultIndex];
  const resultId = output?.cachedIds?.[resultIndex];
  const resultOrigin = output?.origin;
  const resultScope = useMemo(() => {
    if (!resultOrigin || !resultId || !activeResult) return;
    const entry = queryResultStore.get(sourceId, resultId);
    if (entry?.result !== activeResult) return;
    return <ExecutedSql origin={resultOrigin} execution={entry.ref} />;
  }, [activeResult, resultId, resultOrigin, sourceId]);
  const showingResult = activeTab === "results" || typeof activeTab === "number";
  const resultTabs = output?.numbered
    ? output.results.map((_, index) => ({ id: index, label: bt("queryExecution.numberedResult", { number: index + 1 }) }))
    : [{ id: "results" as const, label: bt("business.results"), count: output?.results[0]?.rowCount }];
  const tabs: { id: QueryTab; label: string; count?: number }[] = [
    ...resultTabs,
    { id: "message", label: bt("business.message") },
    { id: "history", label: bt("business.history"), count: history.length },
  ];
  const writeNotices = useMemo(() => {
    if (!writeExecution) return [];
    const list: string[] = [];
    for (const stmt of writeExecution.statements) {
      list.push(...stmt.notices);
    }
    if (writeExecution.refreshError) {
      list.push(bt("schemaDdl.refreshFailed", { value0: writeExecution.refreshError }));
    }
    return list;
  }, [bt, writeExecution]);
  const writeRowsAffectedLabel = writeExecution
    ? (writeExecution.totalRowsAffected === 1
      ? bt("writeSql.result.oneRowAffected")
      : bt("writeSql.result.rowsAffected", { count: writeExecution.totalRowsAffected }))
    : "";
  const writeStmtCountLabel = writeExecution
    ? (writeExecution.statements.length === 1
      ? bt("writeSql.result.oneStatement")
      : bt("writeSql.result.statementCount", { count: writeExecution.statements.length }))
    : "";
  const writeDurationLabel = writeExecution ? bt("writeSql.result.durationMs", { value0: writeExecution.durationMs }) : "";
  const summaryResult = showingResult ? activeResult : undefined;
  const outcomeLabel = session.outcome === "cancelled" ? bt("queryExecution.cancelled")
    : session.outcome === "timedOut" ? bt("queryErrors.timeout")
    : session.outcome === "failed" ? bt("business.queryFailedSeeMessage") : undefined;
  const partialResultCount = output?.numbered && outcomeLabel ? output.results.length : 0;
  const outputSummary = applyingDdl ? bt("schemaDdl.applying")
    : classifyingWrite ? bt("writeSql.classifying")
    : cancelling ? bt("queryExecution.cancelling")
    : executing ? bt("business.runningS", { value0: (elapsedMs / 1000).toFixed(1) })
    : activeTab === "message" && writeBlocked ? bt("queryExecution.writeBlocked")
    : writeExecution ? bt("writeSql.result.summaryBar", { value0: writeRowsAffectedLabel, value1: writeStmtCountLabel, value2: writeDurationLabel })
    : outcomeLabel && !showingResult ? (partialResultCount ? bt("queryExecution.partialOutcome", { status: outcomeLabel, count: partialResultCount }) : outcomeLabel)
    : summaryResult ? bt("business.msDetail", {
      value0: summaryResult.rowCount, value1: summaryResult.rowCount === 1 ? bt("businessExtra.row") : bt("business.rows"),
      value2: summaryResult.durationMs, value3: summaryResult.truncated ? bt("businessExtra.limitReached") : "",
    }) : output?.numbered && session.outcome === "succeeded" ? bt("queryExecution.completedBatch", { count: output.results.length }) : bt("business.ready");
  const openTitle = pendingGenerated ? bt("business.useThisSQLDraft")
    : currentOpen?.kind === "saved" ? bt("savedQueries.open", { value0: currentOpen.savedQuery?.name ?? "" })
    : currentOpen?.kind === "project" ? bt("codeView.openQueryTitle")
    : currentOpen?.kind === "new" ? bt("savedQueries.new")
    : session.draft.trim() ? bt("business.editorAlreadyContainsSQL") : bt("business.previewTableRows");
  const openMessage = pendingGenerated ? bt("business.thisReplacesTheEditorDraftYouCanUndoThe")
    : currentOpen?.projectHandoff ? `${bt("codeView.openQueryHelp", { database: currentOpen.projectHandoff.database })}${session.draft.trim() ? ` ${bt("savedQueries.draftPreserved")}` : ""}`
    : currentOpen?.kind ? bt(session.draft.trim() ? "savedQueries.draftPreserved" : "savedQueries.openEditor")
    : bt(session.draft.trim() ? "business.replaceItAppendTheGeneratedTableQueryOrKeep" : "business.openTheGeneratedReadOnlyQueryInTheEditor");

  const activeExplainPlan = useMemo(() => parseExplainResult(activeResult, dialect), [activeResult, dialect]);
  const showingExplainPlan = Boolean(activeExplainPlan && activeResult && rawExplainQueryId !== activeResult.queryId);
  const dialectLabel = snapshot?.database.databaseType === "postgreSql"
    ? "PostgreSQL"
    : snapshot?.database.databaseType === "mySql"
      ? "MySQL"
      : snapshot?.database.databaseType === "sqlite"
        ? "SQLite"
        : "SQL";

  function sendSqlToAgent(intent: "ask" | "debug") {
    if (!onSendToAgent) return;
    const sqlText = (editorRef.current?.getExecutableSql() || session.draft).trim();
    const isDebug = intent === "debug" && session.outcome === "failed";
    const errorText = isDebug ? (messageText ?? "").trim() : "";
    if (!sqlText && !errorText) return;
    const safeDbName = snapshot
      ? sanitizeLogicalDatabaseName(snapshot.database.name, snapshot.database.databaseType)
      : "SQL";
    const parts: string[] = [
      bt(isDebug ? "queryExecution.agentDebugLead" : "queryExecution.agentAskLead", {
        dialect: dialectLabel,
        database: safeDbName,
      }),
    ];
    if (sqlText) {
      parts.push(`\`\`\`sql\n${sqlText}\n\`\`\``);
    }
    if (errorText) {
      parts.push(`${bt("queryExecution.agentErrorLabel")}\n\`\`\`text\n${errorText}\n\`\`\``);
    }
    onSendToAgent({
      kind: isDebug ? "query-error" : "query-sql",
      prompt: parts.join("\n\n"),
      notice: bt(isDebug ? "queryExecution.sentErrorToAgent" : "queryExecution.sentSqlToAgent"),
    });
  }

  const runLabel = action === "query" ? selectedSql ? bt("queryExecution.runSelection")
    : executionPlan?.kind === "query" && executionPlan.statements.length > 1 ? bt("queryExecution.runBatch", { count: executionPlan.statements.length })
    : undefined : undefined;
  const showEditorActions = !showingOntology && (Boolean(ontologyScopeKey && ontology?.entries.length)
    || (!drafting && Boolean(onSaveQuery || onOpenProjectFile || (onSendToAgent && session.draft.trim()))));
  const editorActions = showEditorActions ? <div className="query-editor-actions">
    {ontologyScopeKey && ontology?.entries.length ? <button type="button" className="query-editor-action"
      disabled={executing || editorBlocked} onClick={() => setOntologyChoice({ scopeKey: ontologyScopeKey })}>{bt("ontology.useDefinition")}</button> : null}
    {onSendToAgent && !drafting && session.draft.trim() ? <button type="button" className="query-editor-action query-assistant-action"
      aria-label={bt("queryExecution.askAgent")} title={bt("queryExecution.askAgent")} onClick={() => sendSqlToAgent("ask")}>
      <ActionIcon name="ai" /><span>{bt("queryExecution.askAgent")}</span>
    </button> : null}
    {onSaveQuery && !drafting && <button type="button" className="query-editor-action query-save-action" disabled={!canSave}
      aria-label={bt("savedQueries.save")} aria-keyshortcuts={appleKeyboard ? "Meta+S" : "Control+S"} title={`${bt("savedQueries.save")} (${saveShortcut})`} onClick={requestSave}>
      <ActionIcon name="save" /><span>{bt("savedQueries.save")}</span><kbd aria-hidden="true">{saveShortcut}</kbd>
    </button>}
    {onOpenProjectFile && platform.codeView && snapshot && !drafting &&
      <ProjectSqlSave key={sourceId} platform={platform} sourceId={sourceId} sql={session.draft} disabled={editorBlocked || executing}
        generatedFrom={session.origin?.kind === "ontology" && session.origin.sql === session.draft ? session.origin.target : undefined}
        onOpen={onOpenProjectFile} />}
  </div> : null;
  const documentName = !nonSqlTab && savedQuery && onSaveQuery ? <button type="button" className="query-document-name" disabled={!canSave}
    title={bt("savedQueries.renameNamed", { value0: savedQuery.name })} aria-label={bt("savedQueries.renameNamed", { value0: savedQuery.name })} onClick={openNameDialog}>
    <span>{savedQuery.name}</span><ActionIcon name="edit" />
  </button> : null;

  const schemaCount = snapshot?.schemas.length === 1 ? bt("businessExtra.oneSchema") : bt("businessExtra.countSchemas", { count: snapshot?.schemas.length ?? 0 });
  const targetLabel = snapshot ? [connectionName, snapshot.database.name, dialectLabel, schemaCount].filter(Boolean).join(" · ") : undefined;
  const lockLabel = connectionReadOnlyLock ? bt("connectionSafety.badge.connectionReadOnly")
    : globalReadOnlyStatus?.enforcedByPolicy ? bt("globalReadOnly.topbarPolicyLocked") : bt("globalReadOnly.topbarReadOnly");

  return <section ref={pageRef} className="query-page" aria-label={bt("business.queryWorkspace")} data-focus-output={focusOutput || undefined} style={{ "--query-output-height": outputHeight } as CSSProperties}
    onFocusCapture={(event) => { restoreEditorFocus.current = event.target instanceof Element && Boolean(event.target.closest(".cm-editor")); }}
    onKeyDownCapture={(event) => {
    if (!interactive || event.defaultPrevented || (event.target instanceof Element && event.target.closest("dialog, [aria-modal='true']"))) return;
    const modifier = workbenchTabMode ? (appleKeyboard ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) : event.metaKey !== event.ctrlKey;
    if (!modifier || event.altKey || isKeyboardComposing(event.nativeEvent, event.target)) return;
    const key = event.key.toLowerCase();
    if (key !== "r" && key !== "enter" && key !== "." && key !== "e") return;
    if (key === "e" && (event.shiftKey || (appleKeyboard && event.ctrlKey && !event.metaKey))) return;
    if (drafting && (key === "enter" || key === "e")) return; // The chat composer owns its send shortcut.
    // Own query shortcuts inside this workspace, including disabled states, so ⌘R cannot refresh the schema.
    event.preventDefault(); event.stopPropagation();
    if (event.repeat || pendingOpen || activeDdlPreview || applyingDdl || classifyingWrite || activeWriteConfirm) return;
    if (key === ".") { if (!event.shiftKey) stopQuery(); return; }
    if (key === "e") {
      void runExplain(editorRef.current?.getCurrentStatementSql() || editorRef.current?.getExecutableSql() || "");
      return;
    }
    if (drafting || (key === "enter" && event.shiftKey)) return;
    if (key === "r" && event.shiftKey) void run(editorRef.current?.getCurrentStatementSql() ?? "", "statement");
    else void run(editorRef.current?.getExecutableSql() ?? "");
  }}>
    {activity === "writing" && readOnlyLock && <div className="table-data-readonly-lock-note" role="alert">{bt("connectionSafety.relocked")}</div>}
    <header className="query-toolbar">
      <div className="query-source" title={targetLabel}>
        <ActionIcon name="database" />
        <div>
          <div className="query-source-title-row">
            <strong>{snapshot?.database.name ?? bt("business.queryDetail")}</strong>
            <ConnectionEnvironmentBadge environment={connectionEnvironment} compact />
          </div>
          <div className="query-source-details">
            <ConnectionEnvironmentBadge readOnlyLock={readOnlyLock} readOnlyLabel={lockLabel} compact />
            <span className="query-source-description">
              {snapshot ? <>
                <span className={connectionName ? "query-source-engine" : undefined}>{dialectLabel} · </span>
                {connectionName || schemaCount}
              </> : bt("business.selectDatabase")}
            </span>
          </div>
        </div>
      </div>
      <div className="query-toolbar-actions">
        {!applyingDdl && !nonSqlTab && action === "query" && <>
            <label className="query-limit">
              <span>{bt("business.rowLimit")}</span>
              <span className="query-limit-short">{bt("queryExecution.compactLimit")}</span>
              <select aria-label={bt("business.rowLimit")} title={bt("queryExecution.rowLimitHint")} value={[100, 500, 1000].includes(session.rowLimit) ? session.rowLimit : "custom"} onChange={(event) => setSession((current) => ({ ...current, rowLimit: event.target.value === "custom" ? 5000 : Number(event.target.value) }))}><option value={100}>100</option><option value={500}>500</option><option value={1000}>1,000</option><option value="custom">{bt("business.custom")}</option></select></label>
            {![100, 500, 1000].includes(session.rowLimit) ? <label className="query-custom-limit"><input aria-label={bt("business.customRowLimit")} type="number" min={1} max={5000} value={session.rowLimit} onChange={(event) => setSession((current) => ({ ...current, rowLimit: Math.min(5000, Math.max(1, Number(event.target.value) || 1)) }))} /></label> : null}
          </>}
        <QueryRunControls action={action} runLabel={runLabel} executing={executing} cancelling={cancelling} disabled={!desktopReady || nonSqlTab || editorBlocked}
          blockedReason={blockedExecution}
          onRun={() => void run(editorRef.current?.getExecutableSql() ?? "")}
          onRunCurrent={() => void run(editorRef.current?.getCurrentStatementSql() ?? "", "statement")}
          onExplain={() => void runExplain(editorRef.current?.getCurrentStatementSql() || editorRef.current?.getExecutableSql() || "")}
          onReview={liveWriteTarget && executionKind === "query" && !nonSqlTab
            ? () => void run(editorRef.current?.getExecutableSql() ?? "", "review") : undefined}
          onStop={stopQuery} />
        {workbenchTabMode === "sql" && <>{documentName}{editorActions}</>}
      </div>
    </header>
    {(executionPaused || olderSnapshot) && session.output && session.executedAt && <div className="query-runtime-notice" role="status">
      {bt("dbContext.previousResult", { time: formatDate(session.executedAt) })}
    </div>}
    {!executionPaused && !desktopReady && (snapshot || runtimeKind !== "desktop") ? <div className="query-runtime-notice">{runtimeKind === "web" ? bt("business.queryIsAvailableOnlyInTheDesktopAppThe") : capability.scope}</div> : null}
    {!nonSqlTab && session.previousDraft ? <div className="query-draft-notice">
      <button type="button" disabled={editorBlocked || executing} onClick={restorePreviousDraft}>{bt("databaseExport.restorePreviousDraft")}</button>
    </div> : null}
    {!nonSqlTab && snapshot && desktopReady && recoverableWorkspace && <div className="query-draft-notice">
      <button type="button" disabled={editorBlocked || executing} onClick={() => {
        clearDocumentReferences();
        setSession(recoverQueryDraft(recoverableWorkspace, sessionKey, resetQueryOutput(session, sourceId, bt("business.ready"), "draft")));
        editorRef.current?.focus();
      }}>{bt("savedQueries.recoverUnboundDraft", { database: snapshot.database.name })}</button>
    </div>}
    {!nonSqlTab && appliedDraft && appliedDraft.sourceId === sourceId && appliedDraft.snapshotId === snapshot?.id && session.draft === appliedDraft.sql ? <div className="query-draft-notice" role="status"><span>{bt("business.aIDraftReviewTheSQLThenChooseRunWhen")}</span><button type="button" onClick={() => { setSession((current) => ({ ...current, draft: appliedDraft.previous, origin: appliedDraft.previousOrigin })); setAppliedDraft(undefined); editorRef.current?.focus(); }}>{bt("business.undoReplacement")}</button></div> : null}
    {(workbenchTabMode !== "sql" && (!workbenchTabMode || drafting || documentName || editorActions)) && <div className="query-editor-heading">
      {!workbenchTabMode ? <div className="query-input-tabs" role="tablist" aria-label={bt("business.queryInput")} onKeyDown={(event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const inputTabs: Array<"sql" | "draft" | "ontology"> = ["sql"];
        if (canOpenCanvas) inputTabs.push("draft");
        if (ontologyPanel) inputTabs.push("ontology");
        const currentTab = showingOntology ? "ontology" : drafting ? "draft" : "sql";
        const currentIndex = Math.max(0, inputTabs.indexOf(currentTab));
        const nextIndex = event.key === "ArrowRight" ? (currentIndex + 1) % inputTabs.length
          : event.key === "ArrowLeft" ? (currentIndex + inputTabs.length - 1) % inputTabs.length
          : event.key === "Home" ? 0 : inputTabs.length - 1;
        const nextTab = inputTabs[nextIndex];
        if (nextTab === "ontology") {
          setDrafting(false); setFocusOutput(false); onOntologyActiveChange?.(true);
          ontologyTabRef.current?.focus();
        } else if (nextTab === "draft") {
          onOntologyActiveChange?.(false); setDrafting(true); setFocusOutput(false);
          draftTabRef.current?.focus();
        } else {
          onOntologyActiveChange?.(false); showEditor();
          editorTabRef.current?.focus();
        }
      }}>
        <button ref={editorTabRef} type="button" role="tab" id={`${editorId}-sql`} aria-controls={`${editorId}-sql-panel`} aria-selected={!nonSqlTab} tabIndex={nonSqlTab ? -1 : 0} onClick={() => { onOntologyActiveChange?.(false); showEditor(); }}>{bt("business.sQLEditor")}</button>
        {canOpenCanvas ? <button ref={draftTabRef} type="button" role="tab" id={`${editorId}-draft`} aria-controls={`${editorId}-draft-panel`} aria-selected={drafting} tabIndex={drafting ? 0 : -1} onClick={() => { onOntologyActiveChange?.(false); setDrafting(true); setFocusOutput(false); }}><ActionIcon name="ai" />{bt("agent.aiCanvasTab")}</button> : null}
        {ontologyPanel ? <button ref={ontologyTabRef} type="button" role="tab" id={`${editorId}-ontology`} aria-controls={`${editorId}-ontology-panel`} aria-selected={showingOntology} tabIndex={showingOntology ? 0 : -1} onClick={() => { setDrafting(false); setFocusOutput(false); onOntologyActiveChange?.(true); }}><ActionIcon name="relationships" />{bt("ontology.title")}</button> : null}
      </div> : null}
      {drafting && <span className="query-editor-hint">{bt("business.generateADraftThenReviewItInSQLEditor")}</span>}
      {documentName}{editorActions}
    </div>}
    {projectHandoff && !nonSqlTab && <small className="code-view-query-origin">
      {bt("codeView.queryOrigin", { path: projectHandoff.path, database: projectHandoff.database })}
      {session.origin?.kind === "project" && session.origin.sql !== session.draft ? ` · ${bt("codeView.edited")}` : ""}
    </small>}
    <div className="query-input-pane">
      {workbenchTabMode !== "ai-canvas" ? <div className="query-editor-pane" role={workbenchTabMode ? undefined : "tabpanel"} id={workbenchTabMode ? undefined : `${editorId}-sql-panel`} aria-labelledby={workbenchTabMode ? undefined : `${editorId}-sql`} hidden={nonSqlTab}>
        <SqlEditor key={sessionKey} ref={editorRef} value={session.draft} snapshot={snapshot}
          onChange={(draft) => { setSaveFeedback(undefined); setSession((current) => ({ ...current, draft })); }}
          onSelectionChange={(selection) => setExecutionSelection(selection ? { ...selection, sessionKey } : undefined)}
          onRun={(sqlText, scope) => void run(sqlText, scope)} executing={executing} disabled={!active || (!desktopReady && !executionPaused) || editorBlocked} placeholderText={editorPlaceholder} onStop={stopQuery} />
      </div> : null}
      {workbenchTabMode !== "sql" && canOpenCanvas && snapshot && settings && semantics ? <div className="query-draft-pane" role={workbenchTabMode ? undefined : "tabpanel"} id={workbenchTabMode ? undefined : `${editorId}-draft-panel`} aria-labelledby={workbenchTabMode ? undefined : `${editorId}-draft`} hidden={!drafting}><QueryDraftPanel platform={platform} snapshot={snapshot} settings={settings} semantics={semantics} seed={draftSeed} initialTable={selectedTable} canDraftSql={canDraftSql} execution={draftExecution?.sourceId === sourceId && draftExecution.snapshotId === snapshot.id ? draftExecution : undefined} onOpenSettings={() => onOpenAiSettings?.()} onLocateTable={onLocateTable} onLocateColumn={onLocateColumn} onCreateRelationship={onCreateRelationship} ontologyEntries={ontology?.entries} onOpenOntology={(id) => { if (ontologyScopeKey) setOntologyChoice({ scopeKey: ontologyScopeKey, matches: [id] }); }} onReviewOntology={(id) => ontology?.review(id)} onResolveOntology={openMatchingOntology} ontologyLoading={ontology?.loading} onUseSql={(sql, turnId) => { if (onOpenSqlFromCanvas) onOpenSqlFromCanvas(sql, { turnId }); else setGeneratedRequest({ sourceId, snapshotId: snapshot.id, sql, binding: draftBinding, turnId }); }} onRunSql={desktopReady ? (sql, turnId) => void runCanvasSql(sql, turnId) : undefined} runningTurnId={runningCanvasTurnId} onStopRun={stopQuery} /></div> : null}
      {ontologyPanel ? <div className="query-ontology-pane" role="tabpanel" id={`${editorId}-ontology-panel`} aria-labelledby={`${editorId}-ontology`} hidden={!showingOntology}>{ontologyPanel}</div> : null}
    </div>
    <div className="query-result-resizer" hidden={nonSqlTab} role="separator" aria-label={bt("business.resizeQueryResults")} aria-orientation="horizontal" aria-valuemin={120} aria-valuemax={650} aria-valuenow={session.resultHeight} tabIndex={0} onMouseDown={beginResultResize} onKeyDown={(event) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      setSession((current) => ({ ...current, outputCollapsed: false, outputResized: true, resultHeight: resizedQueryResultHeight(outputRef.current?.getBoundingClientRect().height || current.resultHeight, 0, event.key === "ArrowUp" ? -20 : 20) }));
    }}><span /></div>
    <section ref={outputRef} hidden={nonSqlTab} className="query-output" data-result-summary={Boolean(summaryResult && !writeExecution) || undefined} aria-label={bt("business.queryOutputPane")} data-collapsed={session.outputCollapsed || undefined}>
      <header className="query-output-toolbar">
        <div className="query-output-tabs" role="tablist" aria-label={bt("business.queryOutput")}>{tabs.map((tab, index) => <button key={tab.id} type="button" role="tab" aria-label={`${tab.label}${tab.count !== undefined ? ` ${tab.count}` : ""}`} id={`${outputId}-${tab.id}`} aria-controls={`${outputId}-panel`} aria-selected={session.activeTab === tab.id} tabIndex={session.activeTab === tab.id ? 0 : -1} onClick={() => selectTab(tab.id)} onKeyDown={(event) => {
          const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : undefined;
          if (next === undefined) return;
          event.preventDefault(); selectTab(tabs[next].id);
          document.getElementById(`${outputId}-${tabs[next].id}`)?.focus();
        }}>{tab.label}{tab.count !== undefined && tab.id !== "results" ? <span className="query-tab-count">{tab.count}</span> : null}</button>)}</div>
        <span className="query-result-summary" title={outputSummary} role="status">{outputSummary}</span>
        <div className="query-pane-actions">
          {onSendToAgent && session.outcome === "failed" && !showingResult ? (
            <button type="button" className="query-add-to-canvas" aria-label={bt("queryExecution.debugWithAgent")} title={bt("queryExecution.debugWithAgent")} onClick={() => sendSqlToAgent("debug")}>
              <ActionIcon name="ai" />
              <span>{bt("queryExecution.debugWithAgent")}</span>
            </button>
          ) : null}
          {onOpenWriteAudit && session.writeOperationId && !executing && (
            <button type="button" className="query-add-to-canvas" onClick={() => onOpenWriteAudit(session.writeOperationId)}>
              {bt("databaseAudit.title")}
            </button>
          )}
          {canOpenCanvas && snapshot && !olderSnapshot && showingResult && activeResult && resultId
            && lastExecutionRefs?.sourceId === sourceId && lastExecutionRefs.refs[resultIndex]?.resultId === resultId && !lastExecutionRefs.refs[0]?.turnId ? (
            <button type="button" className="query-add-to-canvas" aria-label={bt("agent.addResultToCanvas")} title={bt("agent.addResultToCanvas")} onClick={() => {
              const refs = lastExecutionRefs.refs;
              const created = queryAgentStore.appendTurn(sourceId, {
                sourceId,
                snapshotId: snapshot.id,
                snapshotFingerprint: snapshot.fingerprint,
                snapshotCapturedAt: snapshot.capturedAt,
                isHistoricalSnapshot: false,
                taskKind: "draft_sql",
                userText: bt("agent.manualSqlResultBadge"),
                boundTables: [],
                status: "answered",
                remote: { phase: "idle" },
                semanticBinding: draftBinding,
                resultRefs: refs,
                trace: [],
              });
              queryAgentStore.selectTurn(sourceId, created.turnId);
              if (onOpenAiCanvas) onOpenAiCanvas();
              else setDrafting(true);
            }}>
              <ActionIcon name="ai" />
              <span>{bt("agent.addResultToCanvas")}</span>
            </button>
          ) : null}
          <button type="button" aria-label={focusOutput ? bt("business.restoreSplitView") : bt("business.expandOutputPane")} title={focusOutput ? bt("business.restoreSplitView") : bt("business.expandOutputPane")} aria-pressed={focusOutput} onClick={() => { setFocusOutput(!focusOutput); setSession((current) => ({ ...current, outputCollapsed: false })); }}><ActionIcon name={focusOutput ? "split" : "expand"} /></button>
          <button type="button" aria-label={session.outputCollapsed ? bt("business.expandQueryOutput") : bt("business.collapseQueryOutput")} title={session.outputCollapsed ? bt("business.expandQueryOutput") : bt("business.collapseQueryOutput")} aria-expanded={!session.outputCollapsed} onClick={() => { setFocusOutput(false); setSession((current) => ({ ...current, outputCollapsed: !current.outputCollapsed })); }}><span className="query-collapse-icon" data-collapsed={session.outputCollapsed || undefined}><ActionIcon name="chevronUp" /></span></button>
        </div>
      </header>
      {!session.outputCollapsed ? <div className="query-output-body" role="tabpanel" id={`${outputId}-panel`} aria-labelledby={`${outputId}-${activeTab}`} tabIndex={0}>
        {writeExecution && activeTab !== "history" ? (
          <div className="query-write-summary" role="status">
            <div className="query-write-summary-metrics">
              <span className="query-write-metric">{writeRowsAffectedLabel}</span>
              <span className="query-write-metric">{writeStmtCountLabel}</span>
              <span className="query-write-metric">{writeDurationLabel}</span>
              {writeExecution.rolledBack ? (
                <span className="query-write-badge" data-tone="danger">{bt("writeSql.result.rolledBack")}</span>
              ) : null}
              {Boolean(writeExecution.containsDdl ?? writeExecution.classification?.containsDdl) && writeExecution.ddlRefreshed ? (
                <span className="query-write-badge" data-tone="positive">{bt("writeSql.result.ddlRefreshed")}</span>
              ) : null}
              {Boolean(writeExecution.containsDdl ?? writeExecution.classification?.containsDdl) && !writeExecution.ddlRefreshed && !writeExecution.rolledBack ? (
                <span className="query-write-badge" data-tone="warning">{bt("writeSql.result.ddlRefreshFailed")}</span>
              ) : null}
            </div>
            {writeNotices.length > 0 ? (
              <div className="query-write-notices" aria-label={bt("writeSql.result.noticesHeading", { count: writeNotices.length })}>
                {writeNotices.map((notice, idx) => (
                  <div key={idx} className="query-write-notice-item">
                    <ActionIcon name="info" />
                    <span>{notice}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="query-output-content">
          {showingResult && executionPaused && !activeResult && !output ? (
            <EmptyState className="query-empty-state" icon={<ActionIcon name="grid" />} title={bt("dbContext.pausedSql")} />
          ) : showingResult && output && !activeResult ? (
            <p className="query-message" role="status">
              {bt(writeExecution ? "queryExecution.releasedWrite" : "queryExecution.releasedRead")}
            </p>
          ) : showingResult ? (
            active ? (
              showingExplainPlan && activeExplainPlan ? (
                <ExplainPlanView
                  key={activeResult?.queryId}
                  plan={activeExplainPlan}
                  sql={lastExplainedSql}
                  onShowRaw={() => activeResult && setRawExplainQueryId(activeResult.queryId)}
                />
              ) : (
                <>
                  {activeExplainPlan && activeResult ? (
                    <div className="explain-plan-header">
                      <span className="explain-plan-badge">{bt("explainPlan.detectedBanner")}</span>
                      <button type="button" className="explain-plan-raw-toggle" onClick={() => setRawExplainQueryId(undefined)}>
                        {bt("explainPlan.viewVisualPlan")}
                      </button>
                    </div>
                  ) : null}
                  <QueryResultGrid key={activeResult?.queryId} result={activeResult} resultScope={resultScope} platform={platform} dialect={dialect} />
                </>
              )
            ) : null
          ) : activeTab === "message" ? (
            writeExecution ? (
              <div className="query-write-details">
                <ol className="query-write-statement-results">
                  {writeExecution.statements.map((stmt, idx) => {
                    const stmtIsDdl = Boolean(
                      stmt.isDdl
                      || stmt.category === "ddl"
                      || stmt.category === "dropOrTruncate"
                      || writeExecution.classification?.statements[stmt.index]?.isDdl,
                    );
                    return (
                    <li key={`${stmt.index}-${idx}`} className="query-write-statement-row">
                      <div className="query-write-statement-row-head">
                        <span className="query-write-stmt-index">#{idx + 1}</span>
                        {stmtIsDdl ? <span className="query-write-badge" data-tone="info">{bt("writeSql.result.ddlBadge")}</span> : null}
                        <span className="query-write-stmt-stat">
                          {stmt.columns.length > 0
                            ? bt("writeSql.result.rowsReturned", { count: stmt.rowCount ?? stmt.rows.length })
                            : stmt.rowsAffected === 1
                              ? bt("writeSql.result.oneRowAffected")
                              : bt("writeSql.result.rowsAffected", { count: stmt.rowsAffected })}
                        </span>
                        <span className="query-write-stmt-stat">{bt("writeSql.result.durationMs", { value0: stmt.durationMs })}</span>
                      </div>
                      <pre className="query-write-stmt-sql"><code>{stmt.sql}</code></pre>
                    </li>
                    );
                  })}
                </ol>
              </div>
            ) : (
              <pre className="query-message">{messageText ?? bt("business.ready")}</pre>
            )
          ) : (
            <QueryHistory entries={history} onRestore={(draft) => { showEditor(); setSession((current) => ({ ...current, draft, savedQuery: undefined })); requestAnimationFrame(() => editorRef.current?.focus()); }} onDelete={(id) => updateHistory(platform.deleteQueryHistory(sourceId, id))} onClear={() => { if (window.confirm(bt("business.clearAllLocalQueryHistoryForThisDataSource"))) updateHistory(platform.clearQueryHistory(sourceId)); }} />
          )}
        </div>
      </div> : null}
    </section>

    {interactive && activeDdlPreview && <SchemaDdlDialog request={activeDdlPreview} environment={connectionEnvironment} onCancel={() => setDdlPreview(undefined)} onConfirm={() => void applyDdl(activeDdlPreview)} />}
    {active && activeWriteConfirm ? (
      <WriteSqlConfirmDialog
        queryId={activeWriteConfirm.queryId}
        report={activeWriteConfirm.report}
        databaseName={activeWriteConfirm.target.database}
        connectionName={connectionName}
        databaseType={activeWriteConfirm.target.databaseType}
        environment={connectionEnvironment}
        onCancel={() => setPendingWriteConfirm(undefined)}
        onConfirm={(options) => void executeWriteSqlBatch(activeWriteConfirm.target, activeWriteConfirm.sql, activeWriteConfirm.report, options)}
      />
    ) : null}
    {active && (choice || ontologyRequest) && ontology && snapshot && <QueryOntologySheet key={ontologyRequest ? `request:${currentOpen?.id}` : ontologyScopeKey}
      platform={platform} entries={choiceEntries} loading={ontology.loading}
      initialPreview={ontologyRequest ? { id: ontologyRequest.target.id, draft: ontologyRequest.draft } : undefined}
      scope={{ sourceId: snapshot.sourceId, snapshotId: snapshot.id }}
      onDismiss={() => { setOntologyChoice(undefined); if (ontologyRequest) closeOpen(); }} onReload={ontology.reload}
      onReview={(id) => { setOntologyChoice(undefined); if (ontologyRequest) closeOpen(); ontology.review(id); }}
      onUse={(draft, target) => {
        if (activeOntologyScope.current !== ontologyScopeKey) return;
        setOntologyChoice(undefined);
        const origin: DraftOrigin = { kind: "ontology", sql: draft.sql, target };
        if (workbenchTabMode === "ai-canvas" && onOpenSqlFromCanvas) {
          const definitionName = draft.definitionName
            || ontology.entries.find((entry) => entry.id === target.id)?.definition.name;
          onOpenSqlFromCanvas(draft.sql, { title: definitionName, origin });
          closeOpen();
          return;
        }
        loadRequestedQuery(draft.sql, false, origin);
      }} />}
    {active && saveName !== undefined && onSaveQuery && !pendingOpen ? <ModalSurface label={bt(savedQuery ? "savedQueries.rename" : "savedQueries.save")} onDismiss={closeSaveQuery}><div className="query-dialog-backdrop" role="presentation"><form className="query-dialog query-name-dialog ds-surface" onSubmit={(event) => { event.preventDefault(); if (!hasActiveKeyboardComposition(document.activeElement)) persistQuery(saveName); }}>
      <h3>{bt(savedQuery ? "savedQueries.rename" : "savedQueries.save")}</h3>
      <label className="saved-query-name">{bt("savedQueries.name")}<input data-modal-focus value={saveName} maxLength={120} onChange={(event) => { setSaveName(event.target.value); setSaveFeedback(undefined); }} /></label>
      {saveNotification && <p role="alert">{saveNotification.text}</p>}
      <div><button type="button" onClick={closeSaveQuery}>{bt("business.cancel")}</button>
        <button className="ds-primary" type="submit" disabled={!saveName.trim()}>{bt("savedQueries.saveAction")}</button></div>
      <DialogGrip windowKey="query-name" />
    </form></div></ModalSurface> : null}
    {active && pendingOpen && !ontologyRequest ? <ModalSurface label={currentOpen?.kind && !pendingGenerated ? openTitle : bt("business.openGeneratedQuery")} onDismiss={closeOpen}><div className="query-dialog-backdrop" role="presentation"><section className="query-dialog ds-surface"><h3>{openTitle}</h3><p>{openMessage}</p>{pendingGenerated ? <pre aria-label={bt("business.sQLToInsert")}>{pendingGenerated.sql}</pre> : null}
      <div><button type="button" className="ds-primary" onClick={() => {
      if (pendingGenerated) { setAppliedDraft({ ...pendingGenerated, previous: session.draft, previousOrigin: session.origin }); setDrafting(false); }
      loadRequestedQuery(pendingOpen.sql, false, currentOpen?.projectHandoff && !pendingGenerated ? { kind: "project", sql: pendingOpen.sql, handoff: currentOpen.projectHandoff } : undefined);
    }}>{bt(currentOpen?.kind && !pendingGenerated ? "savedQueries.openAction" : "business.replace")}</button>{session.draft.trim() && !pendingGenerated && !currentOpen?.kind ? <button type="button" onClick={() => loadRequestedQuery(pendingOpen.sql, true)}>{bt("business.append")}</button> : null}<button type="button" data-modal-focus onClick={closeOpen}>{bt("business.cancel")}</button></div>{pendingGenerated && <DialogGrip windowKey="generated-query" />}</section></div></ModalSurface> : null}
    <WorkspaceNotification message={!nonSqlTab && saveName === undefined ? saveNotification : undefined}
      onDismiss={() => setSaveFeedback(undefined)} />
  </section>;
}
