import { lazy, Suspense, useEffect, useEffectEvent, useId, useMemo, useState } from "react";
import { Button } from "../../design-system/Button";
import { EmptyState } from "../../design-system/EmptyState";
import { ModalSurface } from "../../design-system/ModalSurface";
import { WorkspaceVisibleContext } from "../../design-system/workspace-visibility";
import { useI18n } from "../../i18n";
import type {
  CaptureSnapshotResult,
  ConnectionEnvironment,
  DataSourceProfile,
  DatabaseSnapshot,
  EffectiveSettings,
  GlobalReadOnlyStatus,
  NodalStudioPlatform,
  SemanticBundle,
  TableDefinition,
} from "../../platform";
import type { ObjectKey, ProgramDefinition, RoutineKind } from "../../platform/types";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import { schemaDdlTargetKey, type SchemaDdlTarget } from "../../platform/schema-ddl";
import type { TableRowCountTarget } from "../../platform/table-row-counts";
import { ActionIcon } from "../ActionIcon";
import { ObjectDocument } from "../ObjectDocument";
import { findDocumentObject } from "../object-document-model";
import { SqliteTableWorkspace } from "../SqliteTableWorkspace";
import { TableDataPreview, type NetworkTableEditTarget } from "../TableDataPreview";
import type { QueryDraftSeed } from "../query/QueryDraftPanel";
import type { QueryActivity } from "../query/QueryPage";
import { queryWorkspaceKey } from "../query/query-state";
import type { SavedQuery, SaveQueryOutcome } from "../query/saved-queries";
import { DatabaseTabBar } from "./DatabaseTabBar";
import { WriteAuditDialog } from "./WriteAuditDialog";
import { MySqlEventDesigner } from "./MySqlEventDesigner";
import { RoutineDesigner } from "./RoutineDesigner";
import { ViewDesigner } from "./ViewDesigner";
import type { ViewDraft } from "./view-edit-session";
import {
  formatDatabaseTabTitle,
  tabIsDirty,
  tabIsSaving,
  useDatabaseWorkbenchStore,
  type DatabaseObjectTab,
  type DatabaseSqlTab,
  type DatabaseTabLabels,
  type DatabaseTableTab,
  type DatabaseWorkbenchStore,
  type DatabaseWorkbenchTab,
} from "./database-workbench-store";
import "./database-workbench.css";

const QueryPage = lazy(() => import("../query/QueryPage").then((module) => ({ default: module.QueryPage })));

export interface DatabaseWorkbenchProps {
  store: DatabaseWorkbenchStore;
  visible: boolean;
  platform: NodalStudioPlatform;
  snapshot?: DatabaseSnapshot;
  runtimeKind?: "desktop" | "web";
  historyPreview: boolean;
  querySupported: boolean;
  onAddConnection?: (engine: "default" | "sqlite") => void;
  liveSqlite: boolean;
  sqliteBinding?: string;
  activeProfile?: DataSourceProfile;
  countProfile?: DataSourceProfile;
  connectionEnvironment?: ConnectionEnvironment;
  connectionReadOnlyLock: boolean;
  inheritedLock?: "parent" | "missing";
  globalReadOnlyStatus?: GlobalReadOnlyStatus;
  settings: EffectiveSettings;
  semantics: SemanticBundle;
  savedQueries: readonly SavedQuery[];
  ddlTarget?: SchemaDdlTarget;
  ontology?: { entries: ConfirmedDefinition[]; loading: boolean; reload: () => void; review: (id: string) => void };
  draftSeed?: QueryDraftSeed;
  rowPanelWidth: number;
  onRowPanelWidthChange: (width: number) => void;
  onTableRowCountComplete?: (target: TableRowCountTarget, count: number) => void;
  onOpenTableDdl?: (table: TableDefinition) => void;
  onSchemaDdlCommitted?: (target: SchemaDdlTarget, capture?: CaptureSnapshotResult) => void;
  onSaveQuery?: (name: string, sql: string, id?: string) => SaveQueryOutcome;
  onOpenAiSettings: () => void;
  onLocateTable: (table: TableDefinition) => void;
  onLocateColumn: (table: TableDefinition, columnName: string) => void;
  onCreateRelationship: (source: TableDefinition, target?: TableDefinition) => void;
  onSendToAgent?: (payload: { kind: "query-sql" | "query-error"; prompt: string; notice?: string }) => void;
}

interface PendingCloseAction {
  kind: "single" | "others" | "right";
  sourceId: string;
  tabId: string;
  dirtyTabs: { id: string; title: string; viewDraft?: ViewDraft }[];
  runningWrite?: string;
  savingTable?: string;
}

const EMPTY_TABS: readonly DatabaseWorkbenchTab[] = [];

function findTable(snapshot: DatabaseSnapshot | undefined, schemaName: string, tableName: string): TableDefinition | undefined {
  return snapshot?.schemas.find((schema) => schema.name === schemaName)?.tables.find((table) => table.key.name === tableName);
}

function isEditableSqliteTable(table: TableDefinition | undefined, liveSqlite: boolean, sqliteBinding: string | undefined): table is TableDefinition {
  return Boolean(
    liveSqlite
    && sqliteBinding
    && table
    && table.key.schema === "main"
    && !table.sqlite?.virtualTable
    && !table.sqlite?.columnsUnavailable,
  );
}

export function DatabaseWorkbench({
  store,
  visible,
  platform,
  snapshot,
  runtimeKind,
  historyPreview,
  querySupported,
  onAddConnection,
  liveSqlite,
  sqliteBinding,
  activeProfile,
  countProfile,
  connectionEnvironment,
  connectionReadOnlyLock,
  inheritedLock,
  globalReadOnlyStatus,
  settings,
  semantics,
  savedQueries,
  ddlTarget,
  ontology,
  draftSeed,
  rowPanelWidth,
  onRowPanelWidthChange,
  onTableRowCountComplete,
  onOpenTableDdl,
  onSchemaDdlCommitted,
  onSaveQuery,
  onOpenAiSettings,
  onLocateTable,
  onLocateColumn,
  onCreateRelationship,
  onSendToAgent,
}: DatabaseWorkbenchProps) {
  const { t } = useI18n();
  const readOnlyLock = connectionReadOnlyLock || Boolean(globalReadOnlyStatus?.enabled);
  const tabIdPrefix = useId();
  const panelId = useId();
  const dirtyCloseTitleId = useId();
  const dirtyCloseDescId = useId();
  const sourceId = snapshot?.sourceId;
  const stack = useDatabaseWorkbenchStore(store, (state) => (sourceId ? state.stacksBySource[sourceId] : undefined));
  const [pendingClose, setPendingClose] = useState<PendingCloseAction>();
  const [audit, setAudit] = useState<{ sourceId: string; operationId?: string }>();
  if (audit && (audit.sourceId !== sourceId || !visible || historyPreview || runtimeKind !== "desktop")) setAudit(undefined);
  const [pendingCreatedEvents, setPendingCreatedEvents] = useState<Record<string, { key: ObjectKey; event?: ProgramDefinition }>>({});
  const [pendingCreatedRoutines, setPendingCreatedRoutines] = useState<Record<string, { key: ObjectKey; program?: ProgramDefinition }>>({});

  useEffect(() => {
    if (sourceId) store.getState().ensureSource(sourceId);
  }, [sourceId, store]);

  const tabs = stack?.tabs ?? EMPTY_TABS;
  const activeTab = stack?.activeTabId ? tabs.find((tab) => tab.id === stack.activeTabId) : undefined;
  const [openedSourceId, setOpenedSourceId] = useState<string>();
  if (visible && openedSourceId !== sourceId) setOpenedSourceId(sourceId);
  const retainActiveTab = visible || (Boolean(sourceId) && openedSourceId === sourceId);
  const retainedActiveTabId = retainActiveTab ? activeTab?.id : undefined;
  const activeSqlTabId = retainedActiveTabId && activeTab?.kind === "sql" ? activeTab.id : undefined;
  const [sqlTabVisits, setSqlTabVisits] = useState(() => ({
    tabs,
    activeSqlTabId,
    visited: new Set(activeSqlTabId ? [activeSqlTabId] : []),
  }));
  const [queryActivities, setQueryActivities] = useState<Readonly<Record<string, QueryActivity | undefined>>>({});
  if (sqlTabVisits.tabs !== tabs || sqlTabVisits.activeSqlTabId !== activeSqlTabId) {
    const openIds = new Set(tabs.filter((tab) => tab.kind === "sql").map((tab) => tab.id));
    const visited = new Set([...sqlTabVisits.visited].filter((id) => openIds.has(id)));
    if (activeSqlTabId) visited.add(activeSqlTabId);
    setSqlTabVisits({ tabs, activeSqlTabId, visited });
    const entries = Object.entries(queryActivities);
    const openActivities = entries.filter(([id]) => openIds.has(id));
    if (openActivities.length !== entries.length) setQueryActivities(Object.fromEntries(openActivities));
  }
  const canReopenClosed = Boolean(stack && stack.recentlyClosed.length > 0);
  const isDesktop = runtimeKind === "desktop";
  const canRunSql = Boolean(isDesktop && snapshot && querySupported && !historyPreview);
  const canOpenAiCanvas = canRunSql;
  const openWriteAudit = isDesktop && sourceId && !historyPreview
    ? (operationId?: string) => setAudit({ sourceId, operationId }) : undefined;
  const aiCanvasLabel = t("databaseWorkbench.aiCanvas");
  const tabLabels = useMemo<DatabaseTabLabels>(() => ({
    newEvent: t("mysqlEvent.newEventTab"),
    newView: t("viewDesigner.newViewTab"),
    newMaterializedView: t("viewDesigner.newMaterializedView"),
    newFunction: t("routineDesigner.newFunctionTab"),
    newProcedure: t("routineDesigner.newProcedureTab"),
  }), [t]);

  const activePendingClose = visible && pendingClose?.sourceId === sourceId ? pendingClose : undefined;
  if (pendingClose && !activePendingClose) setPendingClose(undefined);

  function requestClose(kind: PendingCloseAction["kind"], tabId: string, confirmed?: PendingCloseAction) {
    if (!sourceId) return;
    // Re-read all targets on confirmation too. A save can begin while a
    // prompt is open, even if the table editor is no longer mounted.
    const state = store.getState();
    const currentTabs = state.stacksBySource[sourceId]?.tabs ?? EMPTY_TABS;
    const index = currentTabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) {
      setPendingClose(undefined);
      return;
    }
    const targets = kind === "single" ? [currentTabs[index]]
      : kind === "others" ? currentTabs.filter((tab) => tab.id !== tabId)
        : currentTabs.slice(index + 1);
    const saving = targets.find(tabIsSaving);
    if (saving) {
      setPendingClose({ kind, sourceId, tabId, dirtyTabs: [],
        savingTable: formatDatabaseTabTitle(saving, aiCanvasLabel, tabLabels) });
      return;
    }
    const writing = targets.find((tab) => tab.kind === "sql" && queryActivities[tab.id] === "writing");
    if (writing) {
      setPendingClose({ kind, sourceId, tabId, dirtyTabs: [],
        runningWrite: formatDatabaseTabTitle(writing, aiCanvasLabel, tabLabels) });
      return;
    }
    const dirtyTabs = targets.filter(tabIsDirty).map((tab) => ({
      id: tab.id,
      title: formatDatabaseTabTitle(tab, aiCanvasLabel, tabLabels),
      viewDraft: tab.kind === "object" ? tab.viewEdits?.getState().pending?.draft : undefined,
    }));
    const reviewedDrafts = confirmed && new Map(confirmed.dirtyTabs.map((tab) => [tab.id, tab.viewDraft]));
    if (dirtyTabs.some(({ id, viewDraft }) => !reviewedDrafts?.has(id) || reviewedDrafts.get(id) !== viewDraft)) {
      setPendingClose({ kind, sourceId, tabId, dirtyTabs });
      return;
    }
    if (kind === "single") state.closeTab(sourceId, tabId, { reviewedDrafts });
    else if (kind === "others") state.closeOtherTabs(sourceId, tabId, { reviewedDrafts });
    else state.closeTabsToRight(sourceId, tabId, { reviewedDrafts });
    setPendingClose(undefined);
  }

  const requestCloseTab = (tabId: string) => requestClose("single", tabId);

  const handleCloseActiveEvent = useEffectEvent(() => {
    if (!visible || !sourceId || !activeTab) return;
    requestCloseTab(activeTab.id);
  });
  const handleNewSqlEvent = useEffectEvent(() => {
    if (!visible || !sourceId || !canRunSql) return;
    store.getState().openSqlTab(sourceId);
  });
  const handleReopenEvent = useEffectEvent(() => {
    if (!visible || !sourceId) return;
    store.getState().reopenLastClosedTab(sourceId);
  });
  const handleSelectTabEvent = useEffectEvent((event: Event) => {
    if (!visible || !sourceId || !(event instanceof CustomEvent)) return;
    const detail = event.detail as { index?: number; last?: boolean } | undefined;
    if (typeof detail?.index !== "number") return;
    store.getState().activateTabByIndex(sourceId, detail.index, Boolean(detail.last));
  });
  const handleCycleTabEvent = useEffectEvent((event: Event) => {
    if (!visible || !sourceId || !(event instanceof CustomEvent)) return;
    const detail = event.detail as { delta?: 1 | -1 } | undefined;
    if (detail?.delta !== 1 && detail?.delta !== -1) return;
    store.getState().cycleTab(sourceId, detail.delta);
  });

  useEffect(() => {
    const onClose = () => handleCloseActiveEvent();
    const onNewSql = () => handleNewSqlEvent();
    const onReopen = () => handleReopenEvent();
    const onSelect = (event: Event) => handleSelectTabEvent(event);
    const onCycle = (event: Event) => handleCycleTabEvent(event);
    window.addEventListener("nodalstudio:database-close-tab", onClose);
    window.addEventListener("nodalstudio:database-new-sql-tab", onNewSql);
    window.addEventListener("nodalstudio:database-reopen-tab", onReopen);
    window.addEventListener("nodalstudio:database-select-tab", onSelect);
    window.addEventListener("nodalstudio:database-cycle-tab", onCycle);
    return () => {
      window.removeEventListener("nodalstudio:database-close-tab", onClose);
      window.removeEventListener("nodalstudio:database-new-sql-tab", onNewSql);
      window.removeEventListener("nodalstudio:database-reopen-tab", onReopen);
      window.removeEventListener("nodalstudio:database-select-tab", onSelect);
      window.removeEventListener("nodalstudio:database-cycle-tab", onCycle);
    };
  }, []);

  const networkEditTarget = useMemo<NetworkTableEditTarget | undefined>(() => {
    if (
      !snapshot
      || !activeProfile
      || (activeProfile.databaseType !== "postgreSql" && activeProfile.databaseType !== "mySql")
      || activeProfile.databaseType !== snapshot.database.databaseType
      || activeProfile.database !== snapshot.database.name
    ) {
      return undefined;
    }
    return {
      host: activeProfile.host,
      port: activeProfile.port,
      database: activeProfile.database,
      username: activeProfile.username,
      profileUpdatedAt: activeProfile.updatedAt,
      connectionName: activeProfile.displayName,
      environment: connectionEnvironment,
      readOnlyLock,
      lockSource: globalReadOnlyStatus?.enabled ? "global" as const : inheritedLock,
    };
  }, [activeProfile, connectionEnvironment, globalReadOnlyStatus?.enabled, inheritedLock, readOnlyLock, snapshot]);

  // Keep the active tab across mode switches and dirty editors across tab switches.
  const retainedSqliteTabs = useMemo(() => {
    if (!sourceId || !snapshot || historyPreview || !liveSqlite || !sqliteBinding) return [];
    return tabs
      .filter((tab): tab is DatabaseTableTab => tab.kind === "table" && (tab.id === retainedActiveTabId || Boolean(tab.dirty)))
      .map((tab) => ({ tab, table: findTable(snapshot, tab.schema, tab.name) }))
      .filter((entry): entry is { tab: DatabaseTableTab; table: TableDefinition } => isEditableSqliteTable(entry.table, liveSqlite, sqliteBinding));
  }, [retainedActiveTabId, historyPreview, liveSqlite, snapshot, sourceId, sqliteBinding, tabs]);

  const retainedNetworkTabs = useMemo(() => {
    if (!sourceId || !snapshot || !isDesktop || !querySupported || historyPreview || snapshot.database.databaseType === "sqlite") {
      return [];
    }
    return tabs
      .filter((tab): tab is DatabaseTableTab => tab.kind === "table" && (tab.id === retainedActiveTabId || Boolean(tab.dirty)))
      .map((tab) => ({ tab, table: findTable(snapshot, tab.schema, tab.name) }))
      .filter((entry): entry is { tab: DatabaseTableTab; table: TableDefinition } => Boolean(entry.table));
  }, [retainedActiveTabId, historyPreview, isDesktop, querySupported, snapshot, sourceId, tabs]);

  const retainedEventTabs = useMemo<Array<{
    tab: DatabaseObjectTab;
    mode: "create" | "edit";
    schema: string;
    event?: ProgramDefinition;
  }>>(() => {
    if (!sourceId || !snapshot || snapshot.database.databaseType !== "mySql") return [];
    const entries: Array<{
      tab: DatabaseObjectTab;
      mode: "create" | "edit";
      schema: string;
      event?: ProgramDefinition;
    }> = [];
    for (const tab of tabs) {
      if (tab.kind !== "object" || !(tab.id === retainedActiveTabId || Boolean(tab.dirty))) continue;
      if (tab.key.kind !== "event") continue;
      if (tab.createEvent) {
        entries.push({ tab, mode: "create", schema: tab.key.schema });
        continue;
      }
      const docObject = findDocumentObject(snapshot, tab.key);
      if (docObject && docObject.key.kind === "event" && "arguments" in docObject) {
        entries.push({ tab, mode: "edit", schema: docObject.key.schema, event: docObject });
        continue;
      }
      const pending = pendingCreatedEvents[`${sourceId}:${tab.id}`];
      if (
        pending
        && tab.key.kind === "event"
        && pending.key.schema === tab.key.schema
        && pending.key.name === tab.key.name
      ) {
        entries.push({ tab, mode: "edit", schema: tab.key.schema, event: pending.event });
      }
    }
    return entries;
  }, [retainedActiveTabId, pendingCreatedEvents, snapshot, sourceId, tabs]);

  const retainedRoutineTabs = useMemo<Array<{
    tab: DatabaseObjectTab;
    mode: "create" | "edit";
    routineKind: RoutineKind;
    schema: string;
    program?: ProgramDefinition;
  }>>(() => {
    if (!sourceId || !snapshot) return [];
    const entries: Array<{
      tab: DatabaseObjectTab;
      mode: "create" | "edit";
      routineKind: RoutineKind;
      schema: string;
      program?: ProgramDefinition;
    }> = [];
    for (const tab of tabs) {
      if (tab.kind !== "object" || !(tab.id === retainedActiveTabId || Boolean(tab.dirty))) continue;
      if (tab.createRoutine) {
        entries.push({ tab, mode: "create", routineKind: tab.createRoutine, schema: tab.key.schema });
        continue;
      }
      if (tab.key.kind !== "function" && tab.key.kind !== "procedure") continue;
      const docObject = findDocumentObject(snapshot, tab.key);
      if (docObject && "arguments" in docObject) {
        entries.push({
          tab,
          mode: "edit",
          routineKind: docObject.key.kind === "procedure" ? "procedure" : "function",
          schema: docObject.key.schema,
          program: docObject,
        });
        continue;
      }
      const pending = pendingCreatedRoutines[`${sourceId}:${tab.id}`];
      if (
        pending
        && pending.key.kind === tab.key.kind
        && pending.key.schema === tab.key.schema
        && pending.key.name === tab.key.name
      ) {
        entries.push({
          tab,
          mode: "edit",
          routineKind: tab.key.kind === "procedure" ? "procedure" : "function",
          schema: tab.key.schema,
          program: pending.program,
        });
      }
    }
    return entries;
  }, [retainedActiveTabId, pendingCreatedRoutines, snapshot, sourceId, tabs]);

  const activeHandledBySqlite = Boolean(
    activeTab?.kind === "table"
    && retainedSqliteTabs.some((entry) => entry.tab.id === activeTab.id),
  );

  const activeHandledByNetwork = Boolean(
    activeTab?.kind === "table"
    && retainedNetworkTabs.some((entry) => entry.tab.id === activeTab.id),
  );

  const activeHandledByEvent = Boolean(
    activeTab?.kind === "object"
    && retainedEventTabs.some((entry) => entry.tab.id === activeTab.id),
  );

  const activeHandledByRoutine = Boolean(
    activeTab?.kind === "object"
    && retainedRoutineTabs.some((entry) => entry.tab.id === activeTab.id),
  );

  function renderActiveTabBody() {
    if (!retainActiveTab) return null;
    if (!snapshot || !sourceId) {
      return (
        <EmptyState
          className="table-data-empty ds-surface"
          icon={<ActionIcon name="database" />}
          title={t(runtimeKind === "web" ? "tableData.desktopOnly" : "tableData.openDatabase")}
          actions={isDesktop && onAddConnection ? (
            <div className="db-workbench-empty-actions">
              <Button variant="primary" onClick={() => onAddConnection("default")}>
                <ActionIcon name="add" />{t("business.addDatabase")}
              </Button>
              <Button onClick={() => onAddConnection("sqlite")}>{t("dbContext.sqlite")}</Button>
            </div>
          ) : undefined}
        />
      );
    }
    if (!activeTab) {
      return (
        <EmptyState
          className="table-data-empty ds-surface"
          icon={<ActionIcon name="database" />}
          title={t("objects.chooseDatabaseObject")}
          description={t(
            runtimeKind === "web"
              ? "databaseWorkbench.webReadOnlyHint"
              : canRunSql ? "databaseWorkbench.emptyHint" : "objects.chooseDatabaseObjectHint",
          )}
          actions={canRunSql ? (
            <div className="db-workbench-empty-actions">
              <button
                type="button"
                className="ds-primary"
                onClick={() => store.getState().openSqlTab(sourceId)}
              >
                <ActionIcon name="add" />
                <span>{t("databaseWorkbench.newSql")}</span>
              </button>
            </div>
          ) : undefined}
        />
      );
    }

    if (activeTab.kind === "table") {
      if (activeHandledBySqlite || activeHandledByNetwork) return null;
      const table = findTable(snapshot, activeTab.schema, activeTab.name);
      if (!table) {
        return (
          <EmptyState
            className="table-data-empty"
            icon={<ActionIcon name="warning" />}
            title={t("databaseWorkbench.objectUnavailableTitle")}
            description={t("databaseWorkbench.objectUnavailableHint", { value0: `${activeTab.schema}.${activeTab.name}` })}
          />
        );
      }
      if (!isDesktop || !querySupported || historyPreview) {
        return (
          <EmptyState
            className="table-data-empty"
            icon={<ActionIcon name="grid" />}
            title={t(runtimeKind === "web" ? "tableData.desktopOnly" : historyPreview ? "tableData.latestModel" : "dbContext.paused")}
            description={runtimeKind === "web" ? t("databaseWorkbench.tableReadOnlyWeb") : undefined}
          />
        );
      }
      return (
        <TableDataPreview
          key={activeTab.id}
          editSession={activeTab.edits}
          onOpenWriteAudit={openWriteAudit}
          platform={platform}
          snapshot={snapshot}
          table={table}
          connectionRevision={activeProfile?.updatedAt}
          editTarget={networkEditTarget}
          runtimeKind={runtimeKind}
          historyPreview={historyPreview}
          onDirtyChange={(dirty) => store.getState().setTabDirty(sourceId, activeTab.id, dirty)}
          panelWidth={rowPanelWidth}
          onPanelWidthChange={onRowPanelWidthChange}
          onCompleteTableRead={countProfile?.databaseType === "postgreSql" ? onTableRowCountComplete : undefined}
          onShowDdl={countProfile && onOpenTableDdl ? () => onOpenTableDdl(table) : undefined}
        />
      );
    }

    if (activeTab.kind === "object") {
      if (activeHandledByEvent || activeHandledByRoutine) return null;

      const docObject = activeTab.createView ? undefined : findDocumentObject(snapshot, activeTab.key);
      if (activeTab.key.kind === "view") {
        const tab = activeTab;
        const mode = tab.createView ? "create" : "edit";
        const committed = tab.viewEdits?.getState().committed;
        const useReceipt = committed && !historyPreview && committed.snapshotId === snapshot.id && ddlTarget
          && committed.target === schemaDdlTargetKey(ddlTarget) && committed.view.key.schema === tab.key.schema
          && committed.view.key.name === tab.key.name;
        const view = useReceipt ? committed.view : docObject && "materialized" in docObject ? docObject : undefined;
        const canBrowseData = Boolean(view && docObject && canRunSql);
        // Only the active designer mounts. Draft, history and in-flight actions live in the tab.
        if (tab.createView || (view ? tab.showDefinition || !canBrowseData : tab.dirty && !historyPreview)) {
          return (
            <div
              key={`${sourceId}:${tab.id}`}
              className="table-data-host"
              hidden={!visible}
            >
              <ViewDesigner
                key={historyPreview ? "history" : "current"}
                editSession={historyPreview ? undefined : tab.viewEdits}
                mode={mode}
                platform={platform}
                snapshot={snapshot}
                schema={tab.key.schema}
                view={view}
                defaultMaterialized={tab.createViewMaterialized}
                ddlTarget={ddlTarget}
                connectionName={activeProfile?.displayName}
                connectionEnvironment={connectionEnvironment}
                readOnlyLock={readOnlyLock}
                historyPreview={historyPreview}
                runtimeKind={runtimeKind}
                onOpenViewData={canBrowseData ? () => {
                  store.getState().updateObjectTab(sourceId, tab.id, { showDefinition: false });
                } : undefined}
                onOpenSqlTab={(sql, title) => {
                  store.getState().openSqlTab(sourceId, { sql, title });
                }}
                onDdlCommitted={onSchemaDdlCommitted}
                onViewCreated={mode === "create" ? (key) => {
                  store.getState().updateObjectTab(sourceId, tab.id, {
                    key,
                    createView: false,
                    createViewMaterialized: false,
                    showDefinition: true,
                  });
                } : undefined}
                onViewDropped={mode === "edit" ? () => {
                  store.getState().closeTab(sourceId, tab.id, { recordHistory: false });
                } : undefined}
                onSelectObject={mode === "edit" ? (key) => {
                  store.getState().openObjectTab(sourceId, key);
                } : undefined}
                onSelectTable={mode === "edit" ? (table) => {
                  if (isDesktop && querySupported && !historyPreview) {
                    store.getState().openTableTab(sourceId, table.key.schema, table.key.name);
                  } else {
                    onLocateTable(table);
                  }
                } : undefined}
              />
            </div>
          );
        }
      }
      if (!docObject) {
        return (
          <EmptyState
            className="table-data-empty ds-surface"
            icon={<ActionIcon name="warning" />}
            title={t("databaseWorkbench.objectUnavailableTitle")}
            description={t("databaseWorkbench.objectUnavailableHint", { value0: `${activeTab.key.schema}.${activeTab.key.name}` })}
          />
        );
      }
      const canBrowseView = "materialized" in docObject && !activeTab.showDefinition && isDesktop && querySupported && !historyPreview;
      if (canBrowseView) {
        return <>
          {activeTab.dirty && (
            <div className="obj-designer-banners">
              <div className="obj-designer-banner" data-tone="info" role="status">
                <ActionIcon name="info" />
                <span>{t("viewDesigner.publishedNotice")}</span>
              </div>
            </div>
          )}
          <TableDataPreview
            key={activeTab.id}
            platform={platform}
            snapshot={snapshot}
            table={docObject}
            connectionRevision={activeProfile?.updatedAt}
            editTarget={networkEditTarget}
            runtimeKind={runtimeKind}
            historyPreview={historyPreview}
            panelWidth={rowPanelWidth}
            onPanelWidthChange={onRowPanelWidthChange}
            hasDefinitionDraft={activeTab.dirty}
            onShowDefinition={() => store.getState().updateObjectTab(sourceId, activeTab.id, { showDefinition: true })}
          />
        </>;
      }
      const isBrowsableViewDef = docObject.key.kind === "view" && isDesktop && querySupported && !historyPreview;
      return (
        <ObjectDocument
          key={JSON.stringify([snapshot.sourceId, docObject.key])}
          snapshot={snapshot}
          object={docObject}
          backLabel={t(isBrowsableViewDef ? "objects.openViewData" : "navigation.database")}
          onClose={() => {
            if (isBrowsableViewDef) {
              store.getState().updateObjectTab(sourceId, activeTab.id, { showDefinition: false });
            } else {
              requestCloseTab(activeTab.id);
            }
          }}
          onSelect={(key) => store.getState().openObjectTab(sourceId, key)}
          onSelectTable={(table) => {
            if (isDesktop && querySupported && !historyPreview) {
              store.getState().openTableTab(sourceId, table.key.schema, table.key.name);
            } else {
              onLocateTable(table);
            }
          }}
        />
      );
    }

    if (activeTab.kind === "sql") {
      if (!isDesktop) {
        return (
          <EmptyState
            className="table-data-empty"
            icon={<ActionIcon name="codeDocument" />}
            title={t("tableData.desktopOnly")}
            description={t("business.queryIsAvailableOnlyInTheDesktopAppThe")}
          />
        );
      }
      return null; // Mounted alongside the other visited SQL tabs below.
    }

    // ai-canvas tab
    if (isDesktop && (historyPreview || !querySupported)) return null;
    if (!isDesktop) {
      return (
        <EmptyState
          className="table-data-empty"
          icon={<ActionIcon name="ai" />}
          title={t("tableData.desktopOnly")}
        />
      );
    }
    return (
      <Suspense fallback={<div className="workspace-loading" role="status">{t("navigation.loadingWorkspace")}</div>}>
        <QueryPage
          key={`ai-canvas:${sourceId}`}
          sessionKeyOverride={`${queryWorkspaceKey(sourceId)}:ai-canvas`}
          workbenchTabMode="ai-canvas"
          platform={platform}
          snapshot={snapshot}
          runtimeKind={runtimeKind}
          settings={settings}
          semantics={semantics}
          draftSeed={draftSeed}
          connectionRevision={activeProfile?.updatedAt}
          onOpenAiSettings={onOpenAiSettings}
          onLocateTable={onLocateTable}
          onLocateColumn={onLocateColumn}
          onCreateRelationship={onCreateRelationship}
          ontology={ontology}
          connectionEnvironment={connectionEnvironment}
          connectionReadOnlyLock={connectionReadOnlyLock}
          globalReadOnlyStatus={globalReadOnlyStatus}
          savedQueries={savedQueries}
          onOpenSqlFromCanvas={(sql, options) => {
            store.getState().openSqlTab(sourceId, {
              sql,
              title: options?.title,
              origin: options?.origin,
            });
          }}
        />
      </Suspense>
    );
  }

  function renderSqlTab(tab: DatabaseSqlTab, sqlSourceId: string) {
    const active = activeSqlTabId === tab.id;
    return (
      <div key={`${sqlSourceId}:${tab.id}`} className="db-sql-tab-panel" hidden={!active} inert={!active}>
        <Suspense fallback={<div className="workspace-loading" role="status">{t("navigation.loadingWorkspace")}</div>}>
          <QueryPage
            active={active}
            sessionKeyOverride={tab.sessionId}
            workbenchTabMode="sql"
            executionPaused={historyPreview || !querySupported}
            platform={platform}
            snapshot={snapshot}
            runtimeKind={runtimeKind}
            settings={settings}
            semantics={semantics}
            connectionName={activeProfile?.displayName}
            connectionRevision={activeProfile?.updatedAt}
            onOpenAiSettings={onOpenAiSettings}
            onLocateTable={onLocateTable}
            onLocateColumn={onLocateColumn}
            onCreateRelationship={onCreateRelationship}
            ontology={ontology}
            ddlTarget={ddlTarget}
            connectionEnvironment={connectionEnvironment}
            connectionReadOnlyLock={connectionReadOnlyLock}
            globalReadOnlyStatus={globalReadOnlyStatus}
            onSchemaDdlCommitted={onSchemaDdlCommitted}
            savedQueries={savedQueries}
            onSaveQuery={onSaveQuery}
            onSendToAgent={onSendToAgent}
            onDirtyChange={(dirty) => store.getState().setTabDirty(sqlSourceId, tab.id, dirty)}
            onSavedQueryChange={(saved) => store.getState().updateSqlTab(sqlSourceId, tab.id, {
              savedQuery: saved,
              ...(saved ? { title: saved.name } : {}),
            })}
            onActivityChange={(activity) => setQueryActivities((current) => current[tab.id] === activity ? current : { ...current, [tab.id]: activity })}
            onOpenWriteAudit={openWriteAudit}
            onOpenAiCanvas={() => store.getState().openAiCanvasTab(sqlSourceId, { title: aiCanvasLabel })}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <WorkspaceVisibleContext.Provider value={visible}>
    <section
      className="database-workbench"
      aria-label={t("navigation.database")}
      hidden={!visible}
    >
      {retainActiveTab && snapshot && sourceId ? (
        <DatabaseTabBar
          tabs={tabs}
          activeTabId={activeTab?.id}
          tabIdPrefix={tabIdPrefix}
          panelId={panelId}
          canReopenClosed={canReopenClosed}
          canRunSql={canRunSql}
          canOpenAiCanvas={canOpenAiCanvas}
          environment={connectionEnvironment}
          queryActivities={queryActivities}
          onActivateTab={(tabId) => store.getState().activateTab(sourceId, tabId)}
          onPinTab={(tabId) => store.getState().pinTab(sourceId, tabId)}
          onRequestCloseTab={requestCloseTab}
          onRequestCloseOtherTabs={(id) => requestClose("others", id)}
          onRequestCloseTabsToRight={(id) => requestClose("right", id)}
          onReopenClosedTab={() => { store.getState().reopenLastClosedTab(sourceId); }}
          onNewSqlTab={() => { store.getState().openSqlTab(sourceId); }}
          onOpenWriteAudit={openWriteAudit}
          onOpenAiCanvas={() => { store.getState().openAiCanvasTab(sourceId, { title: aiCanvasLabel }); }}
        />
      ) : null}
      <div
        id={panelId}
        className="db-workbench-body"
        role={activeTab ? "tabpanel" : undefined}
        aria-labelledby={activeTab ? `${tabIdPrefix}-${activeTab.id}` : undefined}
      >
        {retainedSqliteTabs.map(({ tab, table }) => {
          const isTabActive = visible && activeTab?.id === tab.id;
          return (
            <div
              key={tab.id}
              className="table-data-host"
              hidden={!isTabActive}
            >
              <SqliteTableWorkspace
                editSession={tab.edits}
                platform={platform}
                target={{ sourceId: snapshot!.sourceId, table: table.key.name }}
                binding={sqliteBinding!}
                activeTable={tab.id === retainedActiveTabId}
                pageVisible={isTabActive}
                environment={connectionEnvironment}
                readOnlyLock={readOnlyLock}
                modelColumns={table.columns}
                onShowDdl={isTabActive && countProfile && onOpenTableDdl ? () => onOpenTableDdl(table) : undefined}
                onRetainChange={(_target, _binding, retain) => {
                  if (sourceId) store.getState().setTabDirty(sourceId, tab.id, retain);
                }}
                panelWidth={rowPanelWidth}
                onPanelWidthChange={onRowPanelWidthChange}
              />
            </div>
          );
        })}
        {retainedNetworkTabs.map(({ tab, table }) => {
          const isTabActive = visible && activeTab?.id === tab.id;
          return (
            <div
              key={tab.id}
              className="table-data-host"
              hidden={!isTabActive}
            >
              <TableDataPreview
                editSession={tab.edits}
                onOpenWriteAudit={openWriteAudit}
                platform={platform}
                snapshot={snapshot!}
                table={table}
                connectionRevision={activeProfile?.updatedAt}
                editTarget={networkEditTarget}
                runtimeKind={runtimeKind}
                historyPreview={historyPreview}
                onDirtyChange={(dirty) => {
                  if (sourceId) store.getState().setTabDirty(sourceId, tab.id, dirty);
                }}
                panelWidth={rowPanelWidth}
                onPanelWidthChange={onRowPanelWidthChange}
                onCompleteTableRead={countProfile?.databaseType === "postgreSql" ? onTableRowCountComplete : undefined}
                onShowDdl={isTabActive && countProfile && onOpenTableDdl ? () => onOpenTableDdl(table) : undefined}
              />
            </div>
          );
        })}
        {retainedEventTabs.map(({ tab, mode, schema, event }) => {
          const isTabActive = visible && activeTab?.id === tab.id;
          return (
            <div
              key={`${sourceId}:${tab.id}`}
              className="table-data-host"
              hidden={!isTabActive}
            >
              <MySqlEventDesigner
                mode={mode}
                platform={platform}
                snapshot={snapshot!}
                schema={schema}
                event={event}
                ddlTarget={ddlTarget}
                connectionName={activeProfile?.displayName}
                connectionEnvironment={connectionEnvironment}
                readOnlyLock={readOnlyLock}
                historyPreview={historyPreview}
                runtimeKind={runtimeKind}
                onDirtyChange={(dirty) => {
                  if (sourceId) store.getState().setTabDirty(sourceId, tab.id, dirty);
                }}
                onClose={() => requestCloseTab(tab.id)}
                onOpenSqlTab={(sql, title) => {
                  if (sourceId) store.getState().openSqlTab(sourceId, { sql, title });
                }}
                onDdlCommitted={onSchemaDdlCommitted}
                onEventCreated={mode === "create" ? (key, createdEvent) => {
                  if (!sourceId) return;
                  setPendingCreatedEvents((current) => ({
                    ...current,
                    [`${sourceId}:${tab.id}`]: { key, event: createdEvent },
                  }));
                  store.getState().updateObjectTab(sourceId, tab.id, {
                    key,
                    createEvent: false,
                    dirty: false,
                    preview: false,
                  });
                } : undefined}
                onEventDropped={mode === "edit" ? () => {
                  if (sourceId) store.getState().closeTab(sourceId, tab.id, { recordHistory: false });
                } : undefined}
                onSelectObject={mode === "edit" ? (key) => {
                  if (sourceId) store.getState().openObjectTab(sourceId, key);
                } : undefined}
                onSelectTable={mode === "edit" ? (table) => {
                  if (sourceId && isDesktop && querySupported && !historyPreview) {
                    store.getState().openTableTab(sourceId, table.key.schema, table.key.name);
                  } else {
                    onLocateTable(table);
                  }
                } : undefined}
              />
            </div>
          );
        })}
        {retainedRoutineTabs.map(({ tab, mode, routineKind, schema, program }) => {
          const isTabActive = visible && activeTab?.id === tab.id;
          return (
            <div
              key={`${sourceId}:${tab.id}`}
              className="table-data-host"
              hidden={!isTabActive}
            >
              <RoutineDesigner
                mode={mode}
                routineKind={routineKind}
                platform={platform}
                snapshot={snapshot!}
                schema={schema}
                program={program}
                ddlTarget={ddlTarget}
                connectionName={activeProfile?.displayName}
                connectionEnvironment={connectionEnvironment}
                readOnlyLock={readOnlyLock}
                historyPreview={historyPreview}
                runtimeKind={runtimeKind}
                onDirtyChange={(dirty) => {
                  if (sourceId) store.getState().setTabDirty(sourceId, tab.id, dirty);
                }}
                onOpenSqlTab={(sql, title) => {
                  if (sourceId) store.getState().openSqlTab(sourceId, { sql, title });
                }}
                onDdlCommitted={onSchemaDdlCommitted}
                onRoutineCreated={mode === "create" ? (key, createdProgram) => {
                  if (!sourceId) return;
                  setPendingCreatedRoutines((current) => ({
                    ...current,
                    [`${sourceId}:${tab.id}`]: { key, program: createdProgram },
                  }));
                  store.getState().updateObjectTab(sourceId, tab.id, {
                    key,
                    createRoutine: undefined,
                    dirty: false,
                    preview: false,
                  });
                } : undefined}
                onRoutineDropped={mode === "edit" ? () => {
                  if (sourceId) store.getState().closeTab(sourceId, tab.id, { recordHistory: false });
                } : undefined}
                onSelectObject={mode === "edit" ? (key) => {
                  if (sourceId) store.getState().openObjectTab(sourceId, key);
                } : undefined}
                onSelectTable={mode === "edit" ? (table) => {
                  if (sourceId && isDesktop && querySupported && !historyPreview) {
                    store.getState().openTableTab(sourceId, table.key.schema, table.key.name);
                  } else {
                    onLocateTable(table);
                  }
                } : undefined}
              />
            </div>
          );
        })}
        {isDesktop && sourceId ? tabs.map((tab) => tab.kind === "sql" && sqlTabVisits.visited.has(tab.id)
          ? renderSqlTab(tab, sourceId) : null) : null}
        {renderActiveTabBody()}
      </div>
      {audit && audit.sourceId === sourceId && openWriteAudit && snapshot && (
        <WriteAuditDialog key={audit.sourceId} platform={platform} sourceId={audit.sourceId}
          sourceLabel={activeProfile?.id === sourceId ? activeProfile.displayName : snapshot.database.name}
          parentId={activeProfile?.id === sourceId ? activeProfile.serverSourceId ?? undefined : undefined}
          operationId={audit.operationId} onDismiss={() => setAudit(undefined)} />
      )}
      {activePendingClose ? (
        <ModalSurface
          key={activePendingClose.savingTable === undefined && activePendingClose.runningWrite === undefined ? "confirm" : "saving"}
          labelledBy={dirtyCloseTitleId}
          describedBy={dirtyCloseDescId}
          onDismiss={() => setPendingClose(undefined)}
        >
          <div className="db-workbench-dialog-backdrop" role="presentation">
            <section className="db-workbench-dialog ds-surface">
              <h3 id={dirtyCloseTitleId}>{t(activePendingClose.savingTable !== undefined ? "queryExecution.tabActivity.writing"
                : activePendingClose.runningWrite !== undefined ? "queryExecution.closeDuringWrite" : "databaseWorkbench.dirtyCloseTitle")}</h3>
              <div id={dirtyCloseDescId}>
                {activePendingClose.savingTable !== undefined && <p>{t("databaseWorkbench.savingCloseBlocked", { value0: activePendingClose.savingTable })}</p>}
                {activePendingClose.runningWrite !== undefined && <p>{t("queryExecution.closeDuringWriteDetail", { tab: activePendingClose.runningWrite })}</p>}
                {activePendingClose.dirtyTabs.length > 0 && <p>{activePendingClose.dirtyTabs.length === 1
                  ? t("databaseWorkbench.dirtyCloseSingle", { value0: activePendingClose.dirtyTabs[0].title })
                  : t("databaseWorkbench.dirtyCloseMultiple", {
                    value0: activePendingClose.dirtyTabs.length,
                    value1: activePendingClose.dirtyTabs.map((tab) => tab.title).join(", "),
                  })}</p>}
              </div>
              <div className="db-workbench-dialog-actions">
                <button
                  type="button"
                  data-modal-focus
                  onClick={() => setPendingClose(undefined)}
                >
                  {t("databaseWorkbench.dirtyCloseCancel")}
                </button>
                {activePendingClose.savingTable === undefined && activePendingClose.runningWrite === undefined && <button
                  type="button"
                  className="ds-danger"
                  onClick={() => requestClose(activePendingClose.kind, activePendingClose.tabId, activePendingClose)}
                >
                  {t("databaseWorkbench.dirtyCloseConfirm")}
                </button>}
              </div>
            </section>
          </div>
        </ModalSurface>
      ) : null}
    </section>
    </WorkspaceVisibleContext.Provider>
  );
}
