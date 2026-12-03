import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useId, useMemo, useState } from "react";
import { EmptyState } from "../../design-system/EmptyState";
import { ModalSurface } from "../../design-system/ModalSurface";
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
import type { ObjectKey, ProgramDefinition, RoutineKind, ViewDefinition } from "../../platform/types";
import type { ConfirmedDefinition } from "../../platform/ontology-types";
import type { SchemaDdlTarget } from "../../platform/schema-ddl";
import type { TableRowCountTarget } from "../../platform/table-row-counts";
import { ActionIcon } from "../ActionIcon";
import { ObjectDocument } from "../ObjectDocument";
import { findDocumentObject } from "../object-document-model";
import { SqliteTableWorkspace } from "../SqliteTableWorkspace";
import { TableDataPreview, type NetworkTableEditTarget } from "../TableDataPreview";
import type { QueryDraftSeed } from "../query/QueryDraftPanel";
import { queryWorkspaceKey } from "../query/query-state";
import type { SavedQuery, SaveQueryOutcome } from "../query/saved-queries";
import { DatabaseTabBar } from "./DatabaseTabBar";
import { MySqlEventDesigner } from "./MySqlEventDesigner";
import { RoutineDesigner } from "./RoutineDesigner";
import { ViewDesigner } from "./ViewDesigner";
import {
  formatDatabaseTabTitle,
  tabIsDirty,
  useDatabaseWorkbenchStore,
  type DatabaseObjectTab,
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
  liveSqlite: boolean;
  sqliteBinding?: string;
  activeProfile?: DataSourceProfile;
  countProfile?: DataSourceProfile;
  connectionEnvironment?: ConnectionEnvironment;
  readOnlyLock: boolean;
  globalReadOnlyStatus?: GlobalReadOnlyStatus;
  onRequestUnlockGlobalReadOnly?: () => void;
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

type PendingCloseAction =
  | { kind: "single"; sourceId: string; tabId: string; dirtyTitles: string[] }
  | { kind: "others"; sourceId: string; keepTabId: string; dirtyTitles: string[] }
  | { kind: "right"; sourceId: string; tabId: string; dirtyTitles: string[] };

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
  liveSqlite,
  sqliteBinding,
  activeProfile,
  countProfile,
  connectionEnvironment,
  readOnlyLock,
  globalReadOnlyStatus,
  onRequestUnlockGlobalReadOnly,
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
  const tabIdPrefix = useId();
  const panelId = useId();
  const dirtyCloseTitleId = useId();
  const dirtyCloseDescId = useId();
  const sourceId = snapshot?.sourceId;
  const stack = useDatabaseWorkbenchStore(store, (state) => (sourceId ? state.stacksBySource[sourceId] : undefined));
  const [pendingClose, setPendingClose] = useState<PendingCloseAction>();
  const [pendingCreatedEvents, setPendingCreatedEvents] = useState<Record<string, { key: ObjectKey; event?: ProgramDefinition }>>({});
  const [pendingCreatedViews, setPendingCreatedViews] = useState<Record<string, { key: ObjectKey; view?: ViewDefinition }>>({});
  const [pendingCreatedRoutines, setPendingCreatedRoutines] = useState<Record<string, { key: ObjectKey; program?: ProgramDefinition }>>({});

  useEffect(() => {
    if (sourceId) store.getState().ensureSource(sourceId);
  }, [sourceId, store]);

  const tabs = stack?.tabs ?? EMPTY_TABS;
  const activeTab = stack?.activeTabId ? tabs.find((tab) => tab.id === stack.activeTabId) : undefined;
  const canReopenClosed = Boolean(stack && stack.recentlyClosed.length > 0);
  const isDesktop = runtimeKind === "desktop";
  const canRunSql = Boolean(isDesktop && snapshot && querySupported && !historyPreview);
  const canOpenAiCanvas = Boolean(isDesktop && snapshot && !historyPreview);
  const aiCanvasLabel = t("databaseWorkbench.aiCanvas");
  const tabLabels = useMemo<DatabaseTabLabels>(() => ({
    newEvent: t("mysqlEvent.newEventTab"),
    newView: t("viewDesigner.newViewTab"),
    newMaterializedView: t("viewDesigner.newMaterializedView"),
    newFunction: t("routineDesigner.newFunctionTab"),
    newProcedure: t("routineDesigner.newProcedureTab"),
  }), [t]);

  const activePendingClose = pendingClose && pendingClose.sourceId === sourceId ? pendingClose : undefined;

  const requestCloseTab = useCallback((tabId: string) => {
    if (!sourceId) return;
    const currentStack = store.getState().stacksBySource[sourceId];
    const target = currentStack?.tabs.find((tab) => tab.id === tabId);
    if (!target) return;
    if (tabIsDirty(target)) {
      setPendingClose({
        kind: "single",
        sourceId,
        tabId,
        dirtyTitles: [formatDatabaseTabTitle(target, aiCanvasLabel, tabLabels)],
      });
      return;
    }
    store.getState().closeTab(sourceId, tabId);
  }, [aiCanvasLabel, sourceId, store, tabLabels]);

  const requestCloseOtherTabs = useCallback((keepTabId: string) => {
    if (!sourceId) return;
    const currentStack = store.getState().stacksBySource[sourceId];
    if (!currentStack) return;
    const dirtyTargets = currentStack.tabs.filter((tab) => tab.id !== keepTabId && tabIsDirty(tab));
    if (dirtyTargets.length > 0) {
      setPendingClose({
        kind: "others",
        sourceId,
        keepTabId,
        dirtyTitles: dirtyTargets.map((tab) => formatDatabaseTabTitle(tab, aiCanvasLabel, tabLabels)),
      });
      return;
    }
    store.getState().closeOtherTabs(sourceId, keepTabId);
  }, [aiCanvasLabel, sourceId, store, tabLabels]);

  const requestCloseTabsToRight = useCallback((tabId: string) => {
    if (!sourceId) return;
    const currentStack = store.getState().stacksBySource[sourceId];
    if (!currentStack) return;
    const index = currentStack.tabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    const dirtyTargets = currentStack.tabs.slice(index + 1).filter(tabIsDirty);
    if (dirtyTargets.length > 0) {
      setPendingClose({
        kind: "right",
        sourceId,
        tabId,
        dirtyTitles: dirtyTargets.map((tab) => formatDatabaseTabTitle(tab, aiCanvasLabel, tabLabels)),
      });
      return;
    }
    store.getState().closeTabsToRight(sourceId, tabId);
  }, [aiCanvasLabel, sourceId, store, tabLabels]);

  function confirmPendingClose() {
    if (!activePendingClose) return;
    if (activePendingClose.kind === "single") {
      store.getState().closeTab(activePendingClose.sourceId, activePendingClose.tabId);
    } else if (activePendingClose.kind === "others") {
      store.getState().closeOtherTabs(activePendingClose.sourceId, activePendingClose.keepTabId);
    } else {
      store.getState().closeTabsToRight(activePendingClose.sourceId, activePendingClose.tabId);
    }
    setPendingClose(undefined);
  }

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
    };
  }, [activeProfile, connectionEnvironment, readOnlyLock, snapshot]);

  // Keep visible active and dirty SQLite table editors mounted so uncommitted row changes survive tab/mode switches
  // without firing live table reads while Database mode is hidden.
  const retainedSqliteTabs = useMemo(() => {
    if (!sourceId || !snapshot || !liveSqlite || !sqliteBinding) return [];
    return tabs
      .filter((tab): tab is DatabaseTableTab => tab.kind === "table" && ((visible && tab.id === activeTab?.id) || Boolean(tab.dirty)))
      .map((tab) => ({ tab, table: findTable(snapshot, tab.schema, tab.name) }))
      .filter((entry): entry is { tab: DatabaseTableTab; table: TableDefinition } => isEditableSqliteTable(entry.table, liveSqlite, sqliteBinding));
  }, [activeTab?.id, liveSqlite, snapshot, sourceId, sqliteBinding, tabs, visible]);

  // Keep visible active and dirty network table editors mounted so uncommitted row edits survive tab/mode switches.
  const retainedNetworkTabs = useMemo(() => {
    if (!sourceId || !snapshot || !isDesktop || !querySupported || historyPreview || snapshot.database.databaseType === "sqlite") {
      return [];
    }
    return tabs
      .filter((tab): tab is DatabaseTableTab => tab.kind === "table" && ((visible && tab.id === activeTab?.id) || Boolean(tab.dirty)))
      .map((tab) => ({ tab, table: findTable(snapshot, tab.schema, tab.name) }))
      .filter((entry): entry is { tab: DatabaseTableTab; table: TableDefinition } => Boolean(entry.table));
  }, [activeTab?.id, historyPreview, isDesktop, querySupported, snapshot, sourceId, tabs, visible]);

  // Keep visible active and dirty MySQL Event designer tabs mounted (keyed by stable tab.id)
  // so unsaved event edits survive tab/mode switches and create->edit preserves post-create feedback.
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
      if (tab.kind !== "object" || !((visible && tab.id === activeTab?.id) || Boolean(tab.dirty))) continue;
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
  }, [activeTab?.id, pendingCreatedEvents, snapshot, sourceId, tabs, visible]);

  // Keep visible active and dirty View designer tabs mounted so unsaved view edits survive tab/mode switches.
  const retainedViewTabs = useMemo<Array<{
    tab: DatabaseObjectTab;
    mode: "create" | "edit";
    schema: string;
    view?: ViewDefinition;
    defaultMaterialized?: boolean;
  }>>(() => {
    if (!sourceId || !snapshot) return [];
    const entries: Array<{
      tab: DatabaseObjectTab;
      mode: "create" | "edit";
      schema: string;
      view?: ViewDefinition;
      defaultMaterialized?: boolean;
    }> = [];
    for (const tab of tabs) {
      if (tab.kind !== "object" || !((visible && tab.id === activeTab?.id) || Boolean(tab.dirty))) continue;
      if (tab.createView) {
        entries.push({
          tab,
          mode: "create",
          schema: tab.key.schema,
          defaultMaterialized: Boolean(tab.createViewMaterialized),
        });
        continue;
      }
      if (tab.key.kind !== "view") continue;
      const shouldShowDesigner = Boolean(tab.showDefinition) || !(isDesktop && querySupported && !historyPreview);
      if (!shouldShowDesigner) continue;
      const docObject = findDocumentObject(snapshot, tab.key);
      if (docObject && "materialized" in docObject) {
        entries.push({ tab, mode: "edit", schema: docObject.key.schema, view: docObject });
        continue;
      }
      const pending = pendingCreatedViews[`${sourceId}:${tab.id}`];
      if (
        pending
        && pending.key.schema === tab.key.schema
        && pending.key.name === tab.key.name
      ) {
        entries.push({ tab, mode: "edit", schema: tab.key.schema, view: pending.view });
      }
    }
    return entries;
  }, [activeTab?.id, historyPreview, isDesktop, pendingCreatedViews, querySupported, snapshot, sourceId, tabs, visible]);

  // Keep visible active and dirty Routine (Function / Procedure) designer tabs mounted.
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
      if (tab.kind !== "object" || !((visible && tab.id === activeTab?.id) || Boolean(tab.dirty))) continue;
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
  }, [activeTab?.id, pendingCreatedRoutines, snapshot, sourceId, tabs, visible]);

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

  const activeHandledByView = Boolean(
    activeTab?.kind === "object"
    && retainedViewTabs.some((entry) => entry.tab.id === activeTab.id),
  );

  const activeHandledByRoutine = Boolean(
    activeTab?.kind === "object"
    && retainedRoutineTabs.some((entry) => entry.tab.id === activeTab.id),
  );

  function renderActiveTabBody() {
    if (!visible) return null;
    if (!snapshot || !sourceId) {
      return (
        <EmptyState
          className="table-data-empty"
          icon={<ActionIcon name="grid" />}
          title={t(runtimeKind === "web" ? "tableData.desktopOnly" : "tableData.openDatabase")}
        />
      );
    }
    if (!activeTab) {
      return (
        <EmptyState
          className="table-data-empty ds-surface"
          icon={<ActionIcon name="database" />}
          title={t(
            runtimeKind === "web"
              ? "objects.chooseDatabaseObject"
              : historyPreview
                ? "tableData.latestModel"
                : "objects.chooseDatabaseObject",
          )}
          description={t(
            runtimeKind === "web"
              ? "databaseWorkbench.webReadOnlyHint"
              : historyPreview
                ? "tableData.latestModel"
                : "databaseWorkbench.emptyHint",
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
            title={t(runtimeKind === "web" ? "tableData.desktopOnly" : "tableData.latestModel")}
            description={runtimeKind === "web" ? t("databaseWorkbench.tableReadOnlyWeb") : undefined}
          />
        );
      }
      return (
        <TableDataPreview
          key={`${sourceId}:${table.key.schema}:${table.key.name}`}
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
      if (activeHandledByEvent || activeHandledByView || activeHandledByRoutine) return null;

      const docObject = findDocumentObject(snapshot, activeTab.key);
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
        return (
          <TableDataPreview
            key={`${sourceId}:view:${docObject.key.schema}:${docObject.key.name}`}
            platform={platform}
            snapshot={snapshot}
            table={docObject}
            connectionRevision={activeProfile?.updatedAt}
            editTarget={networkEditTarget}
            runtimeKind={runtimeKind}
            historyPreview={historyPreview}
            panelWidth={rowPanelWidth}
            onPanelWidthChange={onRowPanelWidthChange}
            onShowDefinition={() => store.getState().updateObjectTab(sourceId, activeTab.id, { showDefinition: true })}
          />
        );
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
      return (
        <Suspense fallback={<div className="workspace-loading" role="status">{t("navigation.loadingWorkspace")}</div>}>
          <QueryPage
            key={activeTab.sessionId}
            sessionKeyOverride={activeTab.sessionId}
            workbenchTabMode="sql"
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
            readOnlyLock={readOnlyLock}
            connectionReadOnlyLock={Boolean(activeProfile?.readOnlyLock)}
            globalReadOnlyLocked={Boolean(globalReadOnlyStatus?.enabled)}
            writeMode={activeTab.writeMode}
            onWriteModeChange={(writeMode) => store.getState().updateSqlTab(sourceId, activeTab.id, { writeMode })}
            onSchemaDdlCommitted={onSchemaDdlCommitted}
            savedQueries={savedQueries}
            onSaveQuery={onSaveQuery}
            onSendToAgent={onSendToAgent}
            onDirtyChange={(dirty) => store.getState().setTabDirty(sourceId, activeTab.id, dirty)}
            onSavedQueryChange={(saved) => {
              store.getState().updateSqlTab(sourceId, activeTab.id, {
                savedQuery: saved,
                ...(saved ? { title: saved.name } : {}),
              });
            }}
            onOpenAiCanvas={() => store.getState().openAiCanvasTab(sourceId, { title: aiCanvasLabel })}
          />
        </Suspense>
      );
    }

    // ai-canvas tab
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
          readOnlyLock={readOnlyLock}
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

  return (
    <section
      className="database-workbench"
      aria-label={t("navigation.database")}
      hidden={!visible}
    >
      {visible && snapshot && sourceId ? (
        <DatabaseTabBar
          tabs={tabs}
          activeTabId={activeTab?.id}
          tabIdPrefix={tabIdPrefix}
          panelId={panelId}
          canReopenClosed={canReopenClosed}
          canRunSql={canRunSql}
          canOpenAiCanvas={canOpenAiCanvas}
          environment={connectionEnvironment}
          readOnlyLock={readOnlyLock}
          onActivateTab={(tabId) => store.getState().activateTab(sourceId, tabId)}
          onPinTab={(tabId) => store.getState().pinTab(sourceId, tabId)}
          onRequestCloseTab={requestCloseTab}
          onRequestCloseOtherTabs={requestCloseOtherTabs}
          onRequestCloseTabsToRight={requestCloseTabsToRight}
          onReopenClosedTab={() => { store.getState().reopenLastClosedTab(sourceId); }}
          onNewSqlTab={() => { store.getState().openSqlTab(sourceId); }}
          onOpenAiCanvas={() => { store.getState().openAiCanvasTab(sourceId, { title: aiCanvasLabel }); }}
        />
      ) : null}
      {isDesktop && !historyPreview && globalReadOnlyStatus?.enabled ? (
        <div
          className="db-global-readonly-strip"
          role="note"
          data-policy={globalReadOnlyStatus.enforcedByPolicy ? "true" : undefined}
        >
          <span className="db-global-readonly-strip-text">
            <ActionIcon name="lock" />
            <span>
              {globalReadOnlyStatus.enforcedByPolicy
                ? t("globalReadOnly.bannerPolicy", { value0: globalReadOnlyStatus.policySource || "Organization Policy" })
                : t("globalReadOnly.bannerLocked")}
            </span>
          </span>
          {!globalReadOnlyStatus.enforcedByPolicy && onRequestUnlockGlobalReadOnly ? (
            <button
              type="button"
              className="db-global-readonly-unlock-btn"
              onClick={onRequestUnlockGlobalReadOnly}
            >
              <ActionIcon name="unlock" />
              <span>{t("globalReadOnly.unlockAction")}</span>
            </button>
          ) : null}
        </div>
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
              key={`${sourceId}:${sqliteBinding}:${table.key.name}`}
              className="table-data-host"
              hidden={!isTabActive}
            >
              <SqliteTableWorkspace
                platform={platform}
                target={{ sourceId: snapshot!.sourceId, table: table.key.name }}
                binding={sqliteBinding!}
                activeTable={isTabActive}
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
              key={`${sourceId}:${table.key.schema}:${table.key.name}`}
              className="table-data-host"
              hidden={!isTabActive}
            >
              <TableDataPreview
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
        {retainedViewTabs.map(({ tab, mode, schema, view, defaultMaterialized }) => {
          const isTabActive = visible && activeTab?.id === tab.id;
          const canBrowseData = mode === "edit" && isDesktop && querySupported && !historyPreview;
          return (
            <div
              key={`${sourceId}:${tab.id}`}
              className="table-data-host"
              hidden={!isTabActive}
            >
              <ViewDesigner
                mode={mode}
                platform={platform}
                snapshot={snapshot!}
                schema={schema}
                view={view}
                defaultMaterialized={defaultMaterialized}
                ddlTarget={ddlTarget}
                connectionName={activeProfile?.displayName}
                connectionEnvironment={connectionEnvironment}
                readOnlyLock={readOnlyLock}
                historyPreview={historyPreview}
                runtimeKind={runtimeKind}
                onDirtyChange={(dirty) => {
                  if (sourceId) store.getState().setTabDirty(sourceId, tab.id, dirty);
                }}
                onOpenViewData={canBrowseData ? () => {
                  if (sourceId) store.getState().updateObjectTab(sourceId, tab.id, { showDefinition: false });
                } : undefined}
                onOpenSqlTab={(sql, title) => {
                  if (sourceId) store.getState().openSqlTab(sourceId, { sql, title });
                }}
                onDdlCommitted={onSchemaDdlCommitted}
                onViewCreated={mode === "create" ? (key, createdView) => {
                  if (!sourceId) return;
                  setPendingCreatedViews((current) => ({
                    ...current,
                    [`${sourceId}:${tab.id}`]: { key, view: createdView },
                  }));
                  store.getState().updateObjectTab(sourceId, tab.id, {
                    key,
                    createView: false,
                    createViewMaterialized: false,
                    showDefinition: true,
                    dirty: false,
                    preview: false,
                  });
                } : undefined}
                onViewDropped={mode === "edit" ? () => {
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
        {renderActiveTabBody()}
      </div>
      {activePendingClose ? (
        <ModalSurface
          labelledBy={dirtyCloseTitleId}
          describedBy={dirtyCloseDescId}
          onDismiss={() => setPendingClose(undefined)}
        >
          <div className="db-workbench-dialog-backdrop" role="presentation">
            <section className="db-workbench-dialog ds-surface">
              <h3 id={dirtyCloseTitleId}>{t("databaseWorkbench.dirtyCloseTitle")}</h3>
              <p id={dirtyCloseDescId}>
                {activePendingClose.dirtyTitles.length === 1
                  ? t("databaseWorkbench.dirtyCloseSingle", { value0: activePendingClose.dirtyTitles[0] })
                  : t("databaseWorkbench.dirtyCloseMultiple", {
                    value0: activePendingClose.dirtyTitles.length,
                    value1: activePendingClose.dirtyTitles.join(", "),
                  })}
              </p>
              <div className="db-workbench-dialog-actions">
                <button
                  type="button"
                  data-modal-focus
                  onClick={() => setPendingClose(undefined)}
                >
                  {t("databaseWorkbench.dirtyCloseCancel")}
                </button>
                <button
                  type="button"
                  className="ds-danger"
                  onClick={confirmPendingClose}
                >
                  {t("databaseWorkbench.dirtyCloseConfirm")}
                </button>
              </div>
            </section>
          </div>
        </ModalSurface>
      ) : null}
    </section>
  );
}
