import type { CodeQueryHandoff } from "../../platform/code-view";
import { ProjectSqlSave } from "../code-view/ProjectSqlSave";
import { normalizeQueryError, queryErrorMessages } from "../../i18n/query-errors";
import { useI18n, type Translate } from "../../i18n";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type { CaptureSnapshotResult, ConnectionEnvironment, DatabaseSnapshot, QueryExecutionResult, QueryHistoryEntry, NodalStudioPlatform, SqlClassificationReport, WriteSqlExecutionResult } from "../../platform";
import { matchingOntologyDefinitions, type ConfirmedDefinition, type DefinitionRevision, type OntologyQueryDraft } from "../../platform/ontology-types";
import { ddlEngineNames, schemaDdlTargetKey, type SchemaDdlInput, type SchemaDdlReceipt, type SchemaDdlTarget } from "../../platform/schema-ddl";
import { QueryRunControls } from "./QueryRunControls";
import { QueryDraftPanel, type QueryDraftSeed } from "./QueryDraftPanel";
import type { EffectiveSettings, SemanticBundle, TableDefinition } from "../../platform";
import { ActionIcon } from "../ActionIcon";
import { ConnectionEnvironmentBadge } from "../ConnectionEnvironmentBadge";
import { sanitizeLogicalDatabaseName } from "../agents/agent-db-context";
import "./query-workspace.css";
import { QueryHistory } from "./QueryHistory";
import { QueryResultGrid } from "./QueryResultGrid";
import { legacyQueryWorkspaceKey, loadQuerySession, queryWorkspaceKey, recoverQueryDraft, resizedQueryResultHeight, saveQuerySession, unboundQueryWorkspaceKey, type DraftOrigin, type QuerySession, type QueryTab } from "./query-state";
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

export interface OpenQueryRequest {
  id: number;
  sql: string;
  sourceId?: string;
  kind?: "saved" | "new" | "ontology" | "project";
  projectHandoff?: CodeQueryHandoff;
  savedQuery?: SavedQuery;
  ontology?: { draft: OntologyQueryDraft; target: DefinitionRevision };
}

function resetQueryOutput(session: QuerySession, sourceId: string, message: string): QuerySession {
  return { ...session, outputSourceId: sourceId, output: undefined, writeExecution: undefined, outcome: undefined, message, activeTab: "message" };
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
  target: NetworkWriteTarget;
  targetKey: string;
  sql: string;
  report: SqlClassificationReport;
}

interface ActiveQueryRun {
  queryId?: string;
  stopped: boolean;
}

interface QueryPageProps {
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
  readOnlyLock?: boolean;
  connectionReadOnlyLock?: boolean;
  globalReadOnlyLocked?: boolean;
  writeMode?: boolean;
  onWriteModeChange?: (writeMode: boolean) => void;
  onSchemaDdlCommitted?: (target: SchemaDdlTarget, capture?: CaptureSnapshotResult) => void;
  savedQueries?: readonly SavedQuery[];
  onOpenProjectFile?: (path: string) => void;
  onSaveQuery?: (name: string, sql: string, id?: string) => SaveQueryOutcome;
  onSendToAgent?: (payload: { kind: "query-sql" | "query-error"; prompt: string; notice?: string }) => void;
  sessionKeyOverride?: string;
  workbenchTabMode?: "sql" | "ai-canvas";
  onDirtyChange?: (dirty: boolean) => void;
  onSavedQueryChange?: (saved?: Pick<SavedQuery, "id" | "name">) => void;
  onOpenAiCanvas?: () => void;
  onOpenSqlFromCanvas?: (sql: string, options?: { title?: string; origin?: DraftOrigin; turnId?: string }) => void;
}

export function QueryPage({ platform, snapshot, runtimeKind, openRequest, onConsumeOpenRequest, settings, semantics, selectedTable, draftSeed, connectionName, connectionRevision, onOpenAiSettings, onLocateTable, onLocateColumn, onCreateRelationship, ontology, ontologyPanel, ontologyActive = false, onOntologyActiveChange, ddlTarget, connectionEnvironment, readOnlyLock = false, connectionReadOnlyLock, globalReadOnlyLocked = false, writeMode, onWriteModeChange, onSchemaDdlCommitted, savedQueries, onSaveQuery, onOpenProjectFile, onSendToAgent, sessionKeyOverride, workbenchTabMode, onDirtyChange, onSavedQueryChange, onOpenAiCanvas, onOpenSqlFromCanvas }: QueryPageProps) {
  const { t: bt } = useI18n();
  const seedId = draftSeed?.sourceId === snapshot?.sourceId && draftSeed?.snapshotId === snapshot?.id
    ? draftSeed?.id : undefined;
  const [draftRequested, setDrafting] = useState(seedId !== undefined);
  const [previousSeedId, setPreviousSeedId] = useState(seedId);
  if (previousSeedId !== seedId) {
    setPreviousSeedId(seedId);
    if (seedId !== undefined) setDrafting(true);
  }
  const draftBinding = JSON.stringify([settings?.source, settings?.app.privacy, semantics?.logicalRelationships, semantics?.domainGroups, semantics?.knowledge]);
  const [generatedRequest, setGeneratedRequest] = useState<{ sourceId: string; snapshotId: string; sql: string; binding: string; turnId?: string }>();
  const [appliedDraft, setAppliedDraft] = useState<{ sourceId: string; snapshotId: string; previous: string; previousOrigin?: DraftOrigin; sql: string; turnId?: string }>();
  const [draftExecution, setDraftExecution] = useState<{ sourceId: string; snapshotId: string; sql: string; result: QueryExecutionResult }>();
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
  const pendingGenerated = generatedRequest?.sourceId === snapshot?.sourceId && generatedRequest?.snapshotId === snapshot?.id && generatedRequest?.binding === draftBinding ? generatedRequest : undefined;
  const currentOpen = openRequest && (!openRequest.sourceId || openRequest.sourceId === snapshot?.sourceId)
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
  const desktopReady = Boolean(snapshot) && capability.status === "supported";
  const canExploreLocally = Boolean(snapshot && runtimeKind === "desktop" && settings && semantics);
  const canDraftSql = snapshot?.database.databaseType !== "sqlite" && desktopReady && Boolean(settings && semantics);
  const canOpenCanvas = canExploreLocally;
  const showingOntology = workbenchTabMode ? false : Boolean(ontologyPanel && ontologyActive);
  const drafting = workbenchTabMode === "ai-canvas"
    ? canOpenCanvas
    : workbenchTabMode === "sql"
      ? false
      : canOpenCanvas && draftRequested && !showingOntology;
  const nonSqlTab = drafting || showingOntology;
  const sessionKey = sessionKeyOverride ?? queryWorkspaceKey(sourceId);
  const sourceChangedMessage = bt("savedQueries.databaseChanged");
  const [session, setSession] = useState<QuerySession>(() => {
    const saved = loadQuerySession(sessionKey);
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
  const [saveFeedback, setSaveFeedback] = useState<"saved" | "nameTaken" | "storageError">();
  const [historyRecord, setHistoryRecord] = useState<{ sourceId: string; entries: QueryHistoryEntry[] }>({ sourceId, entries: [] });
  const history = desktopReady && historyRecord.sourceId === sourceId ? historyRecord.entries : [];
  const [executing, setExecuting] = useState(false);
  const [classifyingWrite, setClassifyingWrite] = useState(false);
  const [localWriteMode, setLocalWriteMode] = useState(false);
  const [pendingWriteConfirm, setPendingWriteConfirm] = useState<PendingWriteConfirmation>();
  const [executionSelection, setExecutionSelection] = useState<{ sessionKey: string; document: string; sql: string }>();
  const [ddlPreview, setDdlPreview] = useState<SchemaDdlInput>();
  const [applyingDdl, setApplyingDdl] = useState(false);
  const ddlInFlight = useRef(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const editorRef = useRef<SqlEditorHandle>(null);
  const activeQuery = useRef<ActiveQueryRun | undefined>(undefined);
  const [previousSession, setPreviousSession] = useState({ sourceId, sessionKey });
  const sourceRevision = useRef(0);
  const stopResizeRef = useRef<(() => void) | undefined>(undefined);
  const projectHandoff = session.origin?.kind === "project" ? session.origin.handoff : undefined;
  const isNetworkDesktop = Boolean(
    desktopReady
    && snapshot
    && (snapshot.database.databaseType === "postgreSql" || snapshot.database.databaseType === "mySql")
    && !projectHandoff
    && session.origin?.kind !== "unavailable",
  );
  const liveDdlTarget = !readOnlyLock && !projectHandoff && session.origin?.kind !== "unavailable" && desktopReady && ddlTarget?.sourceId === sourceId && ddlTarget.databaseType === snapshot?.database.databaseType
    ? ddlTarget : undefined;
  const liveWriteTarget: NetworkWriteTarget | undefined = !readOnlyLock
    && isNetworkDesktop
    && ddlTarget?.sourceId === sourceId
    && (ddlTarget.databaseType === "postgreSql" || ddlTarget.databaseType === "mySql")
    && ddlTarget.databaseType === snapshot?.database.databaseType
    ? ddlTarget
    : undefined;
  const requestedWriteMode = writeMode ?? localWriteMode;
  const effectiveWriteMode = Boolean(requestedWriteMode && !readOnlyLock && liveWriteTarget && !nonSqlTab);
  const showExecutionModeSwitch = isNetworkDesktop && !nonSqlTab;
  const ddlEngine = liveDdlTarget && ddlEngineNames[liveDdlTarget.databaseType];
  const dialect = snapshot?.database.databaseType ?? "postgreSql";
  const primarySql = executionSelection?.sessionKey === sessionKey && executionSelection.document === session.draft.replace(/\r\n?/g, "\n")
    ? executionSelection.sql : session.draft;
  const executionKind = useMemo(() => planSqlExecution(primarySql, dialect).kind, [primarySql, dialect]);
  const ddlBlockedByLock = !effectiveWriteMode && !drafting && !executing && executionKind === "ddl" && Boolean(readOnlyLock);
  const action = effectiveWriteMode ? "write"
    : drafting || executing || executionKind === "query" || executionKind === "empty" ? "query"
    : executionKind === "ddl" && liveDdlTarget ? "ddl" : "hint";
  const targetKey = liveDdlTarget && schemaDdlTargetKey(liveDdlTarget);
  const writeTargetKey = liveWriteTarget && schemaDdlTargetKey(liveWriteTarget);
  const activeDdlPreview = ddlPreview && schemaDdlTargetKey(ddlPreview) === targetKey ? ddlPreview : undefined;
  const activeWriteConfirm = pendingWriteConfirm && !readOnlyLock && pendingWriteConfirm.targetKey === writeTargetKey
    ? pendingWriteConfirm : undefined;
  const editorBlocked = Boolean(pendingOpen || choice || activeDdlPreview || applyingDdl || classifyingWrite || activeWriteConfirm);
  const canSave = Boolean(onSaveQuery && desktopReady && session.draft.trim() && !drafting && !editorBlocked);
  const appleKeyboard = usesAppleKeyboard();
  const saveShortcut = formatCommandShortcut(QUERY_SAVE_SHORTCUT, appleKeyboard);
  const currentDdlTargetKey = useRef(targetKey);
  useLayoutEffect(() => {
    currentDdlTargetKey.current = targetKey;
    return () => { currentDdlTargetKey.current = undefined; };
  }, [targetKey]);
  if (ddlPreview && !activeDdlPreview) setDdlPreview(undefined);
  if (pendingWriteConfirm && !activeWriteConfirm) setPendingWriteConfirm(undefined);

  function setExecutionWriteMode(next: boolean) {
    if (next && (readOnlyLock || !liveWriteTarget)) return;
    if (onWriteModeChange) onWriteModeChange(next);
    else setLocalWriteMode(next);
  }

  if (previousSession.sourceId !== sourceId || previousSession.sessionKey !== sessionKey) {
    const sourceChanged = previousSession.sourceId !== sourceId;
    setPreviousSession({ sourceId, sessionKey });
    setDrafting(seedId !== undefined);
    setSaveName(undefined);
    setSaveFeedback(undefined);
    setExecuting(false);
    setClassifyingWrite(false);
    setLocalWriteMode(false);
    setPendingWriteConfirm(undefined);
    setRunningCanvasTurnId(undefined);
    setFocusOutput(false);
    setAppliedDraft(undefined);
    setDraftExecution(undefined);
    setLastExecutionRefs(undefined);
    setGeneratedRequest(undefined);
    setOntologyChoice(undefined);
    const loaded = loadQuerySession(sessionKey);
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
  useEffect(() => { saveQuerySession(sessionKey, session); }, [sessionKey, session]);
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
    const ids = lastExecutionRefs?.sourceId === sourceId ? lastExecutionRefs.refs.map((r) => r.resultId) : [];
    queryResultStore.pinResults(resultPinOwner, ids);
    return () => { queryResultStore.unpinOwner(resultPinOwner); };
  }, [lastExecutionRefs, resultPinOwner, sourceId]);
  useEffect(() => {
    if (!snapshot || !desktopReady) return;
    let active = true;
    void platform.listQueryHistory(sourceId).then((entries) => { if (active) setHistoryRecord({ sourceId, entries }); }).catch(() => { if (active) setHistoryRecord({ sourceId, entries: [] }); });
    return () => { active = false; };
  }, [platform, desktopReady, snapshot, sourceId]);
  useEffect(() => {
    if (!executing) return;
    const started = performance.now();
    const timer = window.setInterval(() => setElapsedMs(performance.now() - started), 100);
    return () => window.clearInterval(timer);
  }, [executing]);
  useLayoutEffect(() => () => {
    stopResizeRef.current?.();
    sourceRevision.current += 1;
    const run = activeQuery.current;
    if (run) run.stopped = true;
    if (run?.queryId) void platform.cancelQuery(run.queryId).catch(() => {});
    activeQuery.current = undefined;
  }, [platform, sourceId]);

  async function executeWriteSqlBatch(
    target: NetworkWriteTarget,
    sqlText: string,
    report: SqlClassificationReport,
    options: WriteSqlConfirmOptions,
  ) {
    if (!snapshot || !desktopReady || executing || activeQuery.current || ddlInFlight.current) return;
    if (readOnlyLock) {
      setPendingWriteConfirm(undefined);
      setSession((current) => ({ ...current, outcome: "failed", writeExecution: undefined, message: bt("connectionSafety.readOnlyLockWriteSqlBlocked"), activeTab: "message", outputCollapsed: false }));
      return;
    }
    const revision = sourceRevision.current;
    const queryId = crypto.randomUUID();
    const execution: ActiveQueryRun = { queryId, stopped: false };
    activeQuery.current = execution;
    setPendingWriteConfirm(undefined);
    setDraftExecution(undefined);
    setLastExecutionRefs(undefined);
    setExecuting(true);
    setElapsedMs(0);
    setSession((current) => ({
      ...current,
      output: undefined,
      writeExecution: undefined,
      outcome: undefined,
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
        if (execution.stopped && execution.queryId === queryId) void platform.cancelQuery(queryId).catch(() => {});
      });
      if (sourceRevision.current !== revision) return;
      const writeContainsDdl = Boolean(writeResult.containsDdl ?? writeResult.classification?.containsDdl);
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
    } finally {
      execution.queryId = undefined;
      if (sourceRevision.current === revision) {
        activeQuery.current = undefined;
        setExecuting(false);
        const entries = await platform.listQueryHistory(sourceId).catch(() => []);
        if (sourceRevision.current === revision && !activeQuery.current) setHistoryRecord({ sourceId, entries });
      }
    }
  }

  async function runWriteSql(sqlText: string) {
    if (!snapshot || !desktopReady || executing || classifyingWrite || activeQuery.current || ddlInFlight.current || activeDdlPreview || activeWriteConfirm || drafting || pendingOpen || choice) return;
    if (readOnlyLock) {
      setSession((current) => ({ ...current, outcome: undefined, writeExecution: undefined, message: bt("connectionSafety.readOnlyLockWriteSqlBlocked"), activeTab: "message", outputCollapsed: false }));
      return;
    }
    if (!liveWriteTarget) {
      setSession((current) => ({ ...current, outcome: undefined, writeExecution: undefined, message: bt("writeSql.targetUnavailable"), activeTab: "message", outputCollapsed: false }));
      return;
    }
    if (!sqlText.trim()) {
      setSession((current) => ({ ...current, outcome: undefined, writeExecution: undefined, message: bt("writeSql.enterSql"), activeTab: "message", outputCollapsed: false }));
      editorRef.current?.focus();
      return;
    }
    const revision = sourceRevision.current;
    const target = liveWriteTarget;
    setClassifyingWrite(true);
    try {
      const report = await platform.classifySqlStatement(target.sourceId, sqlText);
      if (sourceRevision.current !== revision) return;
      setClassifyingWrite(false);
      if (report.statementCount === 0) {
        setSession((current) => ({ ...current, outcome: undefined, writeExecution: undefined, message: bt("writeSql.enterSql"), activeTab: "message", outputCollapsed: false }));
        editorRef.current?.focus();
        return;
      }
      if (report.highestRisk === "safe") {
        await executeWriteSqlBatch(target, sqlText, report, { rollbackOnError: false });
        return;
      }
      setPendingWriteConfirm({
        target,
        targetKey: schemaDdlTargetKey(target),
        sql: sqlText,
        report,
      });
    } catch (error) {
      if (sourceRevision.current !== revision) return;
      setClassifyingWrite(false);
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

  async function run(sqlText: string) {
    if (effectiveWriteMode) {
      await runWriteSql(sqlText);
      return;
    }
    if (!snapshot || !desktopReady || executing || classifyingWrite || activeQuery.current || ddlInFlight.current || activeDdlPreview || activeWriteConfirm || drafting || pendingOpen || choice) return;
    if (session.origin?.kind === "unavailable" || (projectHandoff && (projectHandoff.sourceId !== sourceId || projectHandoff.snapshotId !== snapshot.id))) {
      setSession((current) => ({ ...current, outcome: "failed", message: bt("codeView.queryTargetError"), activeTab: "message", outputCollapsed: false }));
      return;
    }
    const plan = planSqlExecution(sqlText, dialect);
    const { kind } = plan;
    if (kind === "ddl" && readOnlyLock) {
      setSession((current) => ({ ...current, outcome: undefined, message: bt("connectionSafety.readOnlyLockDdlBlocked"), activeTab: "message", outputCollapsed: false }));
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
        : bt(liveDdlTarget ? "queryExecution.enterStatement" : "queryExecution.enterQuery");
      setSession((current) => ({ ...current, outcome: undefined, message, activeTab: "message", outputCollapsed: false }));
      if (kind === "empty" || kind === "multiple") editorRef.current?.focus();
      return;
    }
    const currentApplied = appliedDraft && appliedDraft.sourceId === sourceId && appliedDraft.snapshotId === snapshot.id ? appliedDraft : undefined;
    const isUneditedDraft = Boolean(currentApplied && sqlText.trim() === currentApplied.sql.trim());
    const resultOrigin = currentApplied
      ? (isUneditedDraft ? "agentDraft" as const : "agentDraftEdited" as const)
      : session.origin?.kind === "ontology" ? "ontologyRecipe" as const : "manual" as const;
    if (!isUneditedDraft) setAppliedDraft(undefined);
    setDraftExecution(undefined);
    setLastExecutionRefs(undefined);
    const execution: ActiveQueryRun = { stopped: false };
    const revision = sourceRevision.current;
    activeQuery.current = execution;
    const rowLimit = session.rowLimit;
    const { statements } = plan;
    const numbered = statements.length > 1;
    setExecuting(true);
    setElapsedMs(0);
    setSession((current) => ({
      ...current,
      output: undefined,
      writeExecution: undefined,
      outcome: undefined,
      message: numbered ? bt("queryExecution.runningBatch", { count: statements.length }) : bt("business.executingReadOnlyQuery"),
      activeTab: "message",
      outputCollapsed: false,
    }));
    const results: QueryExecutionResult[] = [];
    const storedRefs: ExecutionResultRef[] = [];
    const messages: string[] = [];
    let failed = false;
    let statementNumber = 0;
    try {
      for (const sql of statements) {
        statementNumber += 1;
        if (execution.stopped) {
          failed = true;
          messages.push(bt("queryExecution.stoppedBeforeStatement", { number: statementNumber }));
          break;
        }
        const queryId = crypto.randomUUID();
        execution.queryId = queryId;
        const input = { queryId, sourceId, sql, rowLimit, timeoutMs: 30_000, ...(projectHandoff && { projectHandoff }) };
        const result = await platform.executeReadonlyQuery(input, () => {
          // Stop may be pressed while the native command is still registering.
          if (execution.stopped && execution.queryId === queryId) void platform.cancelQuery(queryId).catch(() => {});
        });
        execution.queryId = undefined;
        if (sourceRevision.current !== revision) return;
        results.push(result);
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
      failed = true;
      const normalized = normalizeQueryError(bt, error);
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
        setSession((current) => ({
          ...current,
          output: results.length ? { results, numbered } : undefined,
          outcome: failed ? "failed" : "succeeded",
          message: messages.join("\n"),
          activeTab: failed ? "message" : numbered ? 0 : "results",
          outputCollapsed: false,
        }));
        activeQuery.current = undefined;
        setExecuting(false);
        const entries = await platform.listQueryHistory(sourceId).catch(() => []);
        if (sourceRevision.current === revision && !activeQuery.current) setHistoryRecord({ sourceId, entries });
      }
    }
  }

  async function runCanvasSql(sqlText: string, turnId: string) {
    if (!snapshot || !desktopReady || executing || activeQuery.current || ddlInFlight.current || activeDdlPreview || pendingOpen || choice) return;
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
    const execution: ActiveQueryRun = { stopped: false };
    const revision = sourceRevision.current;
    activeQuery.current = execution;
    const rowLimit = session.rowLimit;
    const { statements } = plan;
    setExecuting(true);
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
        const input = { queryId, sourceId, sql, rowLimit, timeoutMs: 30_000 };
        const result = await platform.executeReadonlyQuery(input, () => {
          if (execution.stopped && execution.queryId === queryId) void platform.cancelQuery(queryId).catch(() => {});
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
        setExecuting(false);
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
    if (request !== activeDdlPreview || activeQuery.current || ddlInFlight.current) return;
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
    if (!execution) return;
    execution.stopped = true;
    const { queryId } = execution;
    if (!queryId) return;
    void platform.cancelQuery(queryId).catch((error: unknown) => {
      if (activeQuery.current !== execution || execution.queryId !== queryId) return;
      setSession((current) => ({ ...current, message: bt("business.unableToStopQuery", { value0: normalizeQueryError(bt, error).message }), activeTab: "message" }));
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
  function loadRequestedQuery(sql: string, append: boolean, origin?: DraftOrigin) {
    const fromOntology = origin?.kind === "ontology";
    const namedRequest = fromOntology || (!pendingGenerated && Boolean(currentOpen?.kind));
    const opened = append || pendingGenerated || fromOntology ? undefined : currentOpen?.savedQuery;
    setSaveName(undefined);
    setSaveFeedback(undefined);
    if (namedRequest) setDraftExecution(undefined);
    showEditor();
    setSession((current) => ({
      ...current,
      draft: append ? `${current.draft.trimEnd()}\n\n${sql}` : sql,
      savedQuery: opened && { id: opened.id, name: opened.name },
      origin: append ? current.origin : origin,
      previousDraft: namedRequest && !append && current.draft.trim() && current.draft !== sql
        ? { sql: current.draft, rowLimit: current.rowLimit, origin: current.origin } : current.previousDraft,
      ...(namedRequest ? { output: undefined, outcome: undefined, activeTab: "results", message: bt("business.ready") } as const : {}),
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
      setSaveFeedback(outcome.error);
      return;
    }
    setSession((current) => ({ ...current, savedQuery: { id: outcome.query.id, name: outcome.query.name } }));
    setSaveName(undefined);
    setSaveFeedback("saved");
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
    if (!modifier || event.key.toLowerCase() !== "s" || event.shiftKey || event.altKey || event.isComposing || event.defaultPrevented) return;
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
      ...current, draft: current.previousDraft.sql, rowLimit: current.previousDraft.rowLimit,
      previousDraft: undefined, origin: current.previousDraft.origin, savedQuery: undefined, output: undefined, outcome: undefined, activeTab: "results",
    } : current);
    setSaveFeedback(undefined);
    setDraftExecution(undefined);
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
  const outputHeight = session.outputCollapsed ? "46px" : session.outputResized ? `${session.resultHeight}px` : "45%";
  const { output, activeTab, writeExecution } = session;
  const activeResult = output?.results[typeof activeTab === "number" ? activeTab : 0];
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
  const summaryResult = showingResult || !output?.numbered ? activeResult : undefined;
  const outputSummary = applyingDdl ? bt("schemaDdl.applying")
    : classifyingWrite ? bt("writeSql.classifying")
    : executing ? bt("business.runningS", { value0: (elapsedMs / 1000).toFixed(1) })
    : writeExecution ? bt("writeSql.result.summaryBar", { value0: writeRowsAffectedLabel, value1: writeStmtCountLabel, value2: writeDurationLabel })
    : session.outcome === "failed" && !showingResult ? bt("business.queryFailedSeeMessage")
    : summaryResult ? bt("business.msDetail", {
      value0: summaryResult.rowCount, value1: summaryResult.rowCount === 1 ? bt("businessExtra.row") : bt("business.rows"),
      value2: summaryResult.durationMs, value3: summaryResult.truncated ? bt("businessExtra.limitReached") : "",
    }) : output?.numbered ? bt("queryExecution.completedBatch", { count: output.results.length }) : bt("business.ready");
  const openTitle = pendingGenerated ? bt("business.useThisSQLDraft")
    : currentOpen?.kind === "saved" ? bt("savedQueries.open", { value0: currentOpen.savedQuery?.name ?? "" })
    : currentOpen?.kind === "project" ? bt("codeView.openQueryTitle")
    : currentOpen?.kind === "new" ? bt("savedQueries.new")
    : session.draft.trim() ? bt("business.editorAlreadyContainsSQL") : bt("business.previewTableRows");
  const openMessage = pendingGenerated ? bt("business.thisReplacesTheEditorDraftYouCanUndoThe")
    : currentOpen?.projectHandoff ? `${bt("codeView.openQueryHelp", { database: currentOpen.projectHandoff.database })}${session.draft.trim() ? ` ${bt("savedQueries.draftPreserved")}` : ""}`
    : currentOpen?.kind ? bt(session.draft.trim() ? "savedQueries.draftPreserved" : "savedQueries.openEditor")
    : bt(session.draft.trim() ? "business.replaceItAppendTheGeneratedTableQueryOrKeep" : "business.openTheGeneratedReadOnlyQueryInTheEditor");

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
    const errorText = isDebug ? (session.message ?? "").trim() : "";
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

  return <section ref={pageRef} className="query-page" aria-label={bt("business.queryWorkspace")} data-focus-output={focusOutput || undefined} style={{ "--query-output-height": outputHeight } as CSSProperties} onKeyDownCapture={(event) => {
    if (event.target instanceof Element && event.target.closest("dialog")) return;
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.nativeEvent.isComposing) return;
    const key = event.key.toLowerCase();
    if (key !== "r" && key !== "enter" && key !== ".") return;
    if (drafting && key === "enter") return; // The chat composer owns its send shortcut.
    // Own query shortcuts inside this workspace, including disabled states, so ⌘R cannot refresh the schema.
    event.preventDefault(); event.stopPropagation();
    if (event.repeat || pendingOpen || activeDdlPreview || applyingDdl || classifyingWrite || activeWriteConfirm) return;
    if (key === ".") { if (!event.shiftKey) stopQuery(); return; }
    if (drafting || (key === "enter" && event.shiftKey)) return;
    void run(key === "r" && event.shiftKey ? editorRef.current?.getCurrentStatementSql() ?? "" : editorRef.current?.getExecutableSql() ?? "");
  }}>
    <header className="query-toolbar">
      <div className="query-source"><ActionIcon name="database" /><div><div className="query-source-title-row"><strong>{snapshot?.database.name ?? bt("business.queryDetail")}</strong><ConnectionEnvironmentBadge environment={connectionEnvironment} readOnlyLock={connectionReadOnlyLock ?? (readOnlyLock && !globalReadOnlyLocked)} compact /></div><span>{snapshot ? `${snapshot.database.databaseType === "sqlite" ? "SQLite" : snapshot.database.databaseType === "postgreSql" ? "PostgreSQL" : "MySQL"} · ${snapshot.schemas.length === 1 ? bt("businessExtra.oneSchema") : bt("businessExtra.countSchemas", { count: snapshot.schemas.length })}` : bt("business.selectDatabase")}</span></div></div>
      <div className="query-toolbar-actions">
        {showExecutionModeSwitch ? (
          <div className="query-mode-switch" role="group" aria-label={bt("writeSql.modeLabel")} data-write-mode={effectiveWriteMode || undefined}>
            <button
              type="button"
              className="query-mode-btn"
              aria-pressed={!effectiveWriteMode}
              disabled={executing || classifyingWrite}
              title={bt("writeSql.modeReadOnlyTitle")}
              onClick={() => setExecutionWriteMode(false)}
            >
              <ActionIcon name="shield" />
              <span>{bt("writeSql.modeReadOnly")}</span>
            </button>
            <button
              type="button"
              className="query-mode-btn"
              data-mode="write"
              aria-pressed={effectiveWriteMode}
              disabled={executing || classifyingWrite || readOnlyLock || !liveWriteTarget}
              title={
                globalReadOnlyLocked && !(connectionReadOnlyLock ?? false)
                  ? bt("globalReadOnly.writeSqlTabTooltip")
                  : readOnlyLock
                    ? bt("connectionSafety.readOnlyLockWriteSqlBlocked")
                    : !liveWriteTarget
                      ? bt("writeSql.targetUnavailable")
                      : bt("writeSql.modeWriteTitle")
              }
              onClick={() => setExecutionWriteMode(true)}
            >
              <ActionIcon name={readOnlyLock ? "lock" : "edit"} />
              <span>{bt("writeSql.modeWrite")}</span>
            </button>
          </div>
        ) : null}
        {ddlBlockedByLock ? <span className="query-readonly-lock" title={bt("connectionSafety.readOnlyLockDdlBlocked")}><ActionIcon name="lock" />{bt("connectionSafety.readOnlyLocked")}</span>
          : !effectiveWriteMode && (action === "ddl" || applyingDdl) ? <span className="query-schema-change"><ActionIcon name="warning" />{bt("queryExecution.schemaChange")}</span>
          : (effectiveWriteMode || action === "query") && <>
            {!showExecutionModeSwitch ? <span className="query-readonly" title={bt("business.queriesRunInAReadOnlyTransaction")}><ActionIcon name="shield" />{bt("business.readOnly")}</span> : null}
            <label className="query-limit">{bt("business.rowLimit")}<select value={[100, 500, 1000].includes(session.rowLimit) ? session.rowLimit : "custom"} onChange={(event) => setSession((current) => ({ ...current, rowLimit: event.target.value === "custom" ? 5000 : Number(event.target.value) }))}><option value={100}>100</option><option value={500}>500</option><option value={1000}>1,000</option><option value="custom">{bt("business.custom")}</option></select></label>
            {![100, 500, 1000].includes(session.rowLimit) ? <label className="query-custom-limit"><input aria-label={bt("business.customRowLimit")} type="number" min={1} max={5000} value={session.rowLimit} onChange={(event) => setSession((current) => ({ ...current, rowLimit: Math.min(5000, Math.max(1, Number(event.target.value) || 1)) }))} /></label> : null}
          </>}
        <QueryRunControls action={action} writeMode={effectiveWriteMode} executing={executing} disabled={!desktopReady || nonSqlTab || editorBlocked || ddlBlockedByLock}
          disabledReason={ddlBlockedByLock ? bt("connectionSafety.readOnlyLockDdlBlocked") : undefined}
          onRun={() => void run(editorRef.current?.getExecutableSql() ?? "")} onRunCurrent={() => void run(editorRef.current?.getCurrentStatementSql() ?? "")} onStop={stopQuery} />
      </div>
    </header>
    {!desktopReady && (snapshot || runtimeKind !== "desktop") ? <div className="query-runtime-notice">{runtimeKind === "web" ? bt("business.queryIsAvailableOnlyInTheDesktopAppThe") : capability.scope}</div> : null}
    {!nonSqlTab && session.previousDraft ? <div className="query-draft-notice">
      <button type="button" disabled={executing} onClick={restorePreviousDraft}>{bt("databaseExport.restorePreviousDraft")}</button>
    </div> : null}
    {!nonSqlTab && snapshot && desktopReady && recoverableWorkspace && <div className="query-draft-notice">
      <button type="button" disabled={editorBlocked || executing} onClick={() => {
        setSession(recoverQueryDraft(recoverableWorkspace, sessionKey, session));
        editorRef.current?.focus();
      }}>{bt("savedQueries.recoverUnboundDraft", { database: snapshot.database.name })}</button>
    </div>}
    {!nonSqlTab && appliedDraft && appliedDraft.sourceId === sourceId && appliedDraft.snapshotId === snapshot?.id && session.draft === appliedDraft.sql ? <div className="query-draft-notice" role="status"><span>{bt("business.aIDraftReviewTheSQLThenChooseRunWhen")}</span><button type="button" onClick={() => { setSession((current) => ({ ...current, draft: appliedDraft.previous, origin: appliedDraft.previousOrigin })); setAppliedDraft(undefined); editorRef.current?.focus(); }}>{bt("business.undoReplacement")}</button></div> : null}
    {(!workbenchTabMode || drafting || (!nonSqlTab && savedQuery && onSaveQuery) || (!showingOntology && (Boolean(ontologyScopeKey && ontology?.entries.length) || (!drafting && (onSaveQuery || onOpenProjectFile || onSendToAgent))))) && <div className="query-editor-heading">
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
      {!nonSqlTab && savedQuery && onSaveQuery && <button type="button" className="query-document-name" disabled={!canSave}
        title={bt("savedQueries.renameNamed", { value0: savedQuery.name })} aria-label={bt("savedQueries.renameNamed", { value0: savedQuery.name })} onClick={openNameDialog}>
        <span>{savedQuery.name}</span><ActionIcon name="edit" />
      </button>}
      {!showingOntology && (Boolean(ontologyScopeKey && ontology?.entries.length) || (!drafting && (onSaveQuery || onOpenProjectFile || onSendToAgent))) && <div className="query-editor-actions">
        {ontologyScopeKey && ontology?.entries.length ? <button type="button" className="query-editor-action"
          disabled={executing || editorBlocked} onClick={() => setOntologyChoice({ scopeKey: ontologyScopeKey })}>{bt("ontology.useDefinition")}</button> : null}
        {onSendToAgent && !drafting && session.draft.trim() ? <button type="button" className="query-editor-action"
          onClick={() => sendSqlToAgent("ask")}>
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
      </div>}
    </div>}
    {!nonSqlTab && saveName === undefined && saveFeedback && <div className="query-save-feedback" role={saveFeedback === "saved" ? "status" : "alert"}>
      <ActionIcon name={saveFeedback === "saved" ? "check" : "warning"} />{bt(`savedQueries.${saveFeedback}`)}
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
          onRun={(sqlText) => void run(sqlText)} executing={executing} disabled={!desktopReady || editorBlocked} ddlEngine={ddlEngine} onStop={stopQuery} />
      </div> : null}
      {workbenchTabMode !== "sql" && canOpenCanvas && snapshot && settings && semantics ? <div className="query-draft-pane" role={workbenchTabMode ? undefined : "tabpanel"} id={workbenchTabMode ? undefined : `${editorId}-draft-panel`} aria-labelledby={workbenchTabMode ? undefined : `${editorId}-draft`} hidden={!drafting}><QueryDraftPanel platform={platform} snapshot={snapshot} settings={settings} semantics={semantics} seed={draftSeed} initialTable={selectedTable} canDraftSql={canDraftSql} execution={draftExecution?.sourceId === sourceId && draftExecution.snapshotId === snapshot.id ? draftExecution : undefined} onOpenSettings={() => onOpenAiSettings?.()} onLocateTable={onLocateTable} onLocateColumn={onLocateColumn} onCreateRelationship={onCreateRelationship} ontologyEntries={ontology?.entries} onOpenOntology={(id) => { if (ontologyScopeKey) setOntologyChoice({ scopeKey: ontologyScopeKey, matches: [id] }); }} onReviewOntology={(id) => ontology?.review(id)} onResolveOntology={openMatchingOntology} ontologyLoading={ontology?.loading} onUseSql={(sql, turnId) => { if (onOpenSqlFromCanvas) onOpenSqlFromCanvas(sql, { turnId }); else setGeneratedRequest({ sourceId, snapshotId: snapshot.id, sql, binding: draftBinding, turnId }); }} onRunSql={desktopReady ? (sql, turnId) => void runCanvasSql(sql, turnId) : undefined} runningTurnId={runningCanvasTurnId} onStopRun={stopQuery} /></div> : null}
      {ontologyPanel ? <div className="query-ontology-pane" role="tabpanel" id={`${editorId}-ontology-panel`} aria-labelledby={`${editorId}-ontology`} hidden={!showingOntology}>{ontologyPanel}</div> : null}
    </div>
    <div className="query-result-resizer" hidden={nonSqlTab} role="separator" aria-label={bt("business.resizeQueryResults")} aria-orientation="horizontal" aria-valuemin={120} aria-valuemax={650} aria-valuenow={session.resultHeight} tabIndex={0} onMouseDown={beginResultResize} onKeyDown={(event) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      setSession((current) => ({ ...current, outputCollapsed: false, outputResized: true, resultHeight: resizedQueryResultHeight(outputRef.current?.getBoundingClientRect().height || current.resultHeight, 0, event.key === "ArrowUp" ? -20 : 20) }));
    }}><span /></div>
    <section ref={outputRef} hidden={nonSqlTab} className="query-output" aria-label={bt("business.queryOutputPane")} data-collapsed={session.outputCollapsed || undefined}>
      <header className="query-output-toolbar">
        <div className="query-output-tabs" role="tablist" aria-label={bt("business.queryOutput")}>{tabs.map((tab, index) => <button key={tab.id} type="button" role="tab" aria-label={`${tab.label}${tab.count !== undefined ? ` ${tab.count}` : ""}`} id={`${outputId}-${tab.id}`} aria-controls={`${outputId}-panel`} aria-selected={session.activeTab === tab.id} tabIndex={session.activeTab === tab.id ? 0 : -1} onClick={() => selectTab(tab.id)} onKeyDown={(event) => {
          const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : undefined;
          if (next === undefined) return;
          event.preventDefault(); selectTab(tabs[next].id);
          document.getElementById(`${outputId}-${tabs[next].id}`)?.focus();
        }}>{tab.label}{tab.count !== undefined ? <span className="query-tab-count">{tab.count}</span> : null}</button>)}</div>
        <span className="query-result-summary" role="status">{outputSummary}</span>
        <div className="query-pane-actions">
          {onSendToAgent && session.outcome === "failed" && !showingResult ? (
            <button type="button" className="query-add-to-canvas" onClick={() => sendSqlToAgent("debug")}>
              <ActionIcon name="ai" />
              <span>{bt("queryExecution.debugWithAgent")}</span>
            </button>
          ) : null}
          {canOpenCanvas && snapshot && lastExecutionRefs?.sourceId === sourceId && lastExecutionRefs.refs.length > 0 && !lastExecutionRefs.refs[0]?.turnId && showingResult ? (
            <button type="button" className="query-add-to-canvas" onClick={() => {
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
          {showingResult ? (
            <QueryResultGrid key={activeResult?.queryId} result={activeResult} platform={platform} />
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
              <pre className="query-message">{session.message ?? bt("business.ready")}</pre>
            )
          ) : (
            <QueryHistory entries={history} onRestore={(draft) => { showEditor(); setSession((current) => ({ ...current, draft, savedQuery: undefined })); requestAnimationFrame(() => editorRef.current?.focus()); }} onDelete={(id) => updateHistory(platform.deleteQueryHistory(sourceId, id))} onClear={() => { if (window.confirm(bt("business.clearAllLocalQueryHistoryForThisDataSource"))) updateHistory(platform.clearQueryHistory(sourceId)); }} />
          )}
        </div>
      </div> : null}
    </section>

    {activeDdlPreview && <SchemaDdlDialog request={activeDdlPreview} environment={connectionEnvironment} onCancel={() => setDdlPreview(undefined)} onConfirm={() => void applyDdl(activeDdlPreview)} />}
    {activeWriteConfirm ? (
      <WriteSqlConfirmDialog
        report={activeWriteConfirm.report}
        databaseName={activeWriteConfirm.target.database}
        connectionName={connectionName}
        databaseType={activeWriteConfirm.target.databaseType}
        environment={connectionEnvironment}
        onCancel={() => setPendingWriteConfirm(undefined)}
        onConfirm={(options) => void executeWriteSqlBatch(activeWriteConfirm.target, activeWriteConfirm.sql, activeWriteConfirm.report, options)}
      />
    ) : null}
    {(choice || ontologyRequest) && ontology && snapshot && <QueryOntologySheet key={ontologyRequest ? `request:${currentOpen?.id}` : ontologyScopeKey}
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
    {saveName !== undefined && onSaveQuery && !pendingOpen ? <ModalSurface label={bt(savedQuery ? "savedQueries.rename" : "savedQueries.save")} onDismiss={closeSaveQuery}><div className="query-dialog-backdrop" role="presentation"><form className="query-dialog query-name-dialog ds-surface" onSubmit={(event) => { event.preventDefault(); persistQuery(saveName); }}>
      <h3>{bt(savedQuery ? "savedQueries.rename" : "savedQueries.save")}</h3>
      <label className="saved-query-name">{bt("savedQueries.name")}<input data-modal-focus value={saveName} maxLength={120} onChange={(event) => { setSaveName(event.target.value); setSaveFeedback(undefined); }} /></label>
      {saveFeedback && <p role="alert">{bt(`savedQueries.${saveFeedback}`)}</p>}
      <div><button type="button" onClick={closeSaveQuery}>{bt("business.cancel")}</button>
        <button className="ds-primary" type="submit" disabled={!saveName.trim()}>{bt("savedQueries.saveAction")}</button></div>
    </form></div></ModalSurface> : null}
    {pendingOpen && !ontologyRequest ? <ModalSurface label={currentOpen?.kind && !pendingGenerated ? openTitle : bt("business.openGeneratedQuery")} onDismiss={closeOpen}><div className="query-dialog-backdrop" role="presentation"><section className="query-dialog ds-surface"><h3>{openTitle}</h3><p>{openMessage}</p>{pendingGenerated ? <pre aria-label={bt("business.sQLToInsert")}>{pendingGenerated.sql}</pre> : null}
      <div><button type="button" className="ds-primary" onClick={() => {
      if (pendingGenerated) { setAppliedDraft({ ...pendingGenerated, previous: session.draft, previousOrigin: session.origin }); setDrafting(false); }
      loadRequestedQuery(pendingOpen.sql, false, currentOpen?.projectHandoff && !pendingGenerated ? { kind: "project", sql: pendingOpen.sql, handoff: currentOpen.projectHandoff } : undefined);
    }}>{bt(currentOpen?.kind && !pendingGenerated ? "savedQueries.openAction" : "business.replace")}</button>{session.draft.trim() && !pendingGenerated && !currentOpen?.kind ? <button type="button" onClick={() => loadRequestedQuery(pendingOpen.sql, true)}>{bt("business.append")}</button> : null}<button type="button" data-modal-focus onClick={closeOpen}>{bt("business.cancel")}</button></div></section></div></ModalSurface> : null}
  </section>;
}
