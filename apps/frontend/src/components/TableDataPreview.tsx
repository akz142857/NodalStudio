import { codeColumnKey } from "../platform/code-view";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { normalizeQueryError } from "../i18n/query-errors";
import type {
  ConnectionEnvironment,
  DatabaseSnapshot,
  NetworkCellValue,
  NetworkColumnMeta,
  NetworkKeyPredicate,
  NetworkTableChangesInput,
  NetworkTableChangesPreview,
  NodalStudioPlatform,
  QueryCell,
  QueryExecutionResult,
  TableDefinition,
  ViewDefinition,
} from "../platform/types";
import { DEFAULT_ROW_PANEL_WIDTH, type TableSort } from "../platform/table-data-preferences";
import type { TableRowCountTarget } from "../platform/table-row-counts";
import { TABLE_PREVIEW_ROW_LIMIT, tableCountSql, tablePreviewSql } from "./query/query-format";
import { readTableUniqueKeys, tableOffsetOrder, tablePagePlan, tablePageResult, tablePrimaryKeyApplies, tableUniqueKeysSql, type TableCursor } from "./query/table-page";
import { executeTableQuery } from "./query/table-query";
import { QueryResultGrid, type QueryRowChangeState } from "./query/QueryResultGrid";
import { CellValueInspector } from "./query/CellValueInspector";
import { resultCellText } from "./query/result-profile";
import { TableFilterEditor } from "./TableFilterEditor";
import { TableDataPagination } from "./TableDataPagination";
import { TableDataFooter } from "./TableDataFooter";
import { TableDataSplit } from "./TableDataSplit";
import { IconButton } from "./IconButton";
import { ConnectionEnvironmentBadge } from "./ConnectionEnvironmentBadge";
import { NetworkSaveReviewStatements } from "./database/NetworkSaveReviewStatements";
import { NetworkTableEditDialog } from "./database/NetworkTableEditDialog";
import { createTableEditSession, useTableEdits, type NetworkSaveReview, type TableEditSession, type TableEditScope } from "./database/table-edit-session";
import { TableTargetChanged } from "./database/TableTargetChanged";
import {
  assessNetworkTableEditability,
  buildNetworkColumnMetas,
  buildNetworkTableChanges,
  buildRowKeyPredicates,
  CHANGE_LIMIT,
  countNetworkDraftChanges,
  defaultValueKindForType,
  getCellEditBlockReason,
  isBooleanDatabaseType,
  isCellEligibleForFullFetch,
  isCellTruncated,
  isJsonDatabaseType,
  isNumericDatabaseType,
  networkCellValueToDisplayQueryCell,
  networkRowDraftId,
  networkValuesEqual,
  queryCellToNetworkValue,
  reviewRowKey,
  rowHasTruncatedCells,
  type NetworkRowDraft,
  type NetworkTableEditDisabledReason,
} from "./database/network-table-draft";
import { useTableColumnWidths } from "./use-table-column-widths";
import { useTableFilter } from "./use-table-filter";
import { useTableSort } from "./use-table-sort";
import { useTablePagination } from "./use-table-pagination";
import "./sqlite-table-workspace.css";

export interface NetworkTableEditTarget {
  host: string;
  port: number;
  database: string;
  username: string;
  profileUpdatedAt: string;
  connectionName: string;
  environment?: ConnectionEnvironment;
  readOnlyLock?: boolean;
  lockSource?: "global" | "parent" | "missing";
}

type GridRowItem =
  | {
    kind: "existing";
    id: string;
    rowNumber: number;
    key?: NetworkKeyPredicate[];
    originalCells: QueryCell[];
    displayCells: QueryCell[];
    draft?: NetworkRowDraft;
  }
  | {
    kind: "insert";
    id: string;
    insertIndex: number;
    displayCells: QueryCell[];
    draft: Extract<NetworkRowDraft, { kind: "insert" }>;
  };

const readOnlyReasonKey: Record<
  NetworkTableEditDisabledReason,
  | "networkTableEdit.reason.readOnlyLock"
  | "networkTableEdit.reason.webViewer"
  | "networkTableEdit.reason.historyPreview"
  | "networkTableEdit.reason.view"
  | "networkTableEdit.reason.foreignTable"
  | "networkTableEdit.reason.inheritedTable"
  | "networkTableEdit.reason.noUniqueKey"
> = {
  readOnlyLock: "networkTableEdit.reason.readOnlyLock",
  webViewer: "networkTableEdit.reason.webViewer",
  historyPreview: "networkTableEdit.reason.historyPreview",
  view: "networkTableEdit.reason.view",
  foreignTable: "networkTableEdit.reason.foreignTable",
  inheritedTable: "networkTableEdit.reason.inheritedTable",
  noUniqueKey: "networkTableEdit.reason.noUniqueKey",
};

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

function defaultCellForInsert(): QueryCell {
  return { kind: "text", value: "DEFAULT", truncated: false };
}

interface TableDataPreviewProps {
  platform: NodalStudioPlatform;
  editSession?: TableEditSession;
  snapshot: DatabaseSnapshot;
  table: TableDefinition | ViewDefinition;
  onShowDefinition?: () => void;
  onOpenWriteAudit?: (operationId: string) => void;
  hasDefinitionDraft?: boolean;
  onShowDdl?: () => void;
  onOpenCode?: (key: import("../platform").ObjectKey) => void;
  connectionRevision?: string;
  onCompleteTableRead?: (target: TableRowCountTarget, count: number) => void;
  editTarget?: NetworkTableEditTarget;
  runtimeKind?: "desktop" | "web";
  historyPreview?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  panelWidth?: number;
  onPanelWidthChange?: (width: number) => void;
}

export function TableDataPreview(props: TableDataPreviewProps) {
  const { snapshot, table, editTarget: target, connectionRevision } = props;
  const [local] = useState(createTableEditSession);
  const scope = {
    key: JSON.stringify([
      "network", snapshot.sourceId, snapshot.database.databaseType, table.key.schema, table.key.name,
      target?.host, target?.port, target?.database, target?.username, target?.profileUpdatedAt, connectionRevision,
    ]),
    label: target ? `${target.host}:${target.port}/${target.database}` : snapshot.database.name,
  };
  // Remount transient queries, dialogs and row caches on a new target. Only the
  // tab's in-memory batch can outlive this editor, and only its owner may edit it.
  return <TableDataEditor key={scope.key} {...props} editSession={props.editSession ?? local} scope={scope} />;
}

function TableDataEditor({
  platform, snapshot, table, onShowDefinition, hasDefinitionDraft, onOpenWriteAudit, onShowDdl, onOpenCode, onCompleteTableRead,
  editTarget, runtimeKind, historyPreview, onDirtyChange, panelWidth, onPanelWidthChange, editSession, scope,
}: TableDataPreviewProps & { editSession: TableEditSession; scope: TableEditScope }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { sourceId } = snapshot;
  const { databaseType } = snapshot.database;
  const { schema, name } = table.key;
  const qualifiedName = `${schema}.${name}`;
  const columnWidths = useTableColumnWidths(sourceId, schema, name);
  const columns = "columns" in table ? table.columns : undefined;
  const columnComments = useMemo(() => new Map(columns?.map(({ name: colName, comment }) => [colName, comment])), [columns]);
  const filterId = useId();
  const rowPanelId = useId();
  const [filterOpen, setFilterOpen] = useState(false);
  const { filter, settings: filterSettings, changeFilter } = useTableFilter(sourceId, schema, name);
  const [sort, setSort] = useTableSort(sourceId, schema, name);
  const pagination = useTablePagination<TableCursor>(sourceId, schema, name);
  const { page: pageNumber, pageSize, start: cursor, confirm, scrollRef } = pagination;
  const pagedTable = "columns" in table && databaseType !== "sqlite" ? { table, dialect: databaseType } : undefined;
  const [localPanelWidth, setLocalPanelWidth] = useState(DEFAULT_ROW_PANEL_WIDTH);
  const effectivePanelWidth = panelWidth ?? localPanelWidth;
  const handlePanelWidthChange = onPanelWidthChange ?? setLocalPanelWidth;

  const [lastResult, setLastResult] = useState<{
    data: QueryExecutionResult;
    sql: string;
    sort?: TableSort;
    page: number;
    pageSize: number;
    nextCursor?: TableCursor;
    hasMore: boolean;
    offsetPaging: boolean;
    primaryKeyApplies: boolean;
    verifiedUniqueKeys: string[][];
  }>();

  // Staged network table edit state
  const fullRowRequest = useRef(0);
  const previewRequest = useRef(0);
  const [fullRowCache, setFullRowCache] = useState<Map<string, Record<string, QueryCell>>>(() => new Map());
  const [loadingFullRowId, setLoadingFullRowId] = useState<string>();
  const [fullRowError, setFullRowError] = useState<{ rowId: string; message: string }>();
  const [changedRows, setChangedRows] = useState<Set<string>>(() => new Set());
  const [selectedRowId, setSelectedRowId] = useState<string>();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const editRowButtonRef = useRef<HTMLButtonElement>(null);
  const [expandedFields, setExpandedFields] = useState<Set<string>>(() => new Set());
  const [inspectedField, setInspectedField] = useState<{ columnName: string; databaseType: string; cell: QueryCell }>();
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string>();
  const [previewDialog, setPreviewDialog] = useState<{
    input: NetworkTableChangesInput;
    preview: NetworkTableChangesPreview;
  }>();
  const [savedSummary, setSavedSummary] = useState<{ inserted: number; updated: number; deleted: number }>();

  const filterColumns = columns ?? lastResult?.data.columns.map(({ name: colName, databaseType: colType }) => ({ name: colName, typeName: colType }));
  const preview = useQuery({
    queryKey: ["table-data-preview", sourceId, scope.key, snapshot.id, sort, filter, pageSize, pageNumber, cursor],
    queryFn: async ({ signal }) => {
      let typedColumns = filterColumns;
      const limit = pagedTable ? pageSize + 1 : TABLE_PREVIEW_ROW_LIMIT;
      const execute = (sql: string) => executeTableQuery(platform, { sourceId, sql, rowLimit: limit, timeoutMs: 30_000, tableBrowse: true }, signal);
      let plan: ReturnType<typeof tablePagePlan>;
      let primaryKeyApplies = false;
      let keys: string[][] = [];
      if (pagedTable) {
        const { table: targetTable, dialect } = pagedTable;
        plan = tablePagePlan(targetTable, dialect, sort, cursor);
        if (!plan && targetTable.tableKind !== "foreign" && !(dialect === "postgreSql" && targetTable.includesInheritedRows) && !tablePagePlan(targetTable, dialect)) {
          keys = await queryClient.fetchQuery({
            queryKey: ["table-browse-unique-keys", sourceId, scope.key, snapshot.id],
            staleTime: Infinity,
            retry: false,
            queryFn: async ({ signal: catalogSignal }) => {
              try {
                const result = await executeTableQuery(platform, {
                  sourceId, sql: tableUniqueKeysSql(targetTable.key, dialect), rowLimit: 5_000, timeoutMs: 10_000, tableBrowse: true,
                }, catalogSignal);
                return readTableUniqueKeys(result);
              } catch (error) {
                if (catalogSignal.aborted) throw error;
                return [];
              }
            },
          });
          signal.throwIfAborted();
          plan = tablePagePlan(targetTable, dialect, sort, cursor, keys);
        }
        primaryKeyApplies = tablePrimaryKeyApplies(targetTable, dialect, keys);
      }
      // A restored MySQL view filter needs column types before comparing numbers.
      if (filter && !typedColumns && databaseType === "mySql") {
        const metadata = await execute(tablePreviewSql(table, 0, databaseType));
        typedColumns = metadata.columns.map(({ name: colName, databaseType: colType }) => ({ name: colName, typeName: colType }));
      }
      const useCursor = plan?.usable && (pageNumber === 1 || cursor !== undefined);
      const offsetPaging = Boolean(pagedTable && !useCursor);
      const pageOptions = useCursor ? plan : pagedTable && {
        columns: plan?.columns,
        order: plan?.order ?? tableOffsetOrder(pagedTable.table, pagedTable.dialect, sort),
        offset: (pageNumber - 1) * pageSize,
      };
      const sql = tablePreviewSql({ key: table.key, columns: typedColumns }, pagedTable ? limit : limit + 1, databaseType, sort, filter, pageOptions);
      const result = await execute(sql);
      const page = pagedTable ? tablePageResult(result, plan?.aliases, pageSize)
        : { data: result, nextCursor: undefined, hasMore: false };
      return { ...page, sql, page: pageNumber, pageSize, sort, offsetPaging, primaryKeyApplies, verifiedUniqueKeys: keys };
    },
    networkMode: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    gcTime: 0,
  });

  // A rapid history round trip can remount before the query cache is collected.
  // Wait for this visit's columns before restoring the staged cells.
  const currentPage = preview.isFetching && !preview.isFetchedAfterMount ? undefined : preview.data;
  if (currentPage && currentPage !== lastResult) setLastResult(currentPage);
  const shownPage = currentPage ?? lastResult;
  const shownPageNumber = shownPage?.page ?? pageNumber;
  const showPager = Boolean(pagedTable);
  const sql = shownPage?.sql;

  // A read-only lock removes permission to edit, but it must not erase the
  // row key needed to verify a previous write on this same connection.
  const editability = useMemo(
    () => assessNetworkTableEditability({
      runtimeKind: runtimeKind ?? (editTarget ? "desktop" : "web"),
      historyPreview,
      databaseType,
      table,
      verifiedUniqueKeys: shownPage?.verifiedUniqueKeys,
    }),
    [databaseType, editTarget, historyPreview, runtimeKind, shownPage?.verifiedUniqueKeys, table],
  );
  const editableTarget = Boolean(
    editTarget
    && !editTarget.readOnlyLock
    && editability.editable
    && (databaseType === "postgreSql" || databaseType === "mySql"),
  );
  const showExplicitReadOnlyReason = Boolean(
    !editableTarget && (editTarget || runtimeKind !== undefined || !("columns" in table)),
  );

  // Original cells are positional. Only a real SELECT result can establish the
  // layout, since a snapshot can stay unchanged across a live schema change.
  const resultColumns = currentPage?.data.columns;
  const layout = useMemo(() => {
    if (!resultColumns) return undefined;
    return JSON.stringify([
      resultColumns.map((column) => [column.name, column.databaseType]),
      columns?.map((column) => [column.name, column.typeSchema, column.typeName, column.formattedType, column.nullable, column.generated]),
      editability.editable ? editability.keyColumns : [],
    ]);
  }, [resultColumns, columns, editability]);
  const { edits, update, blocked, retained, saving, saveReview, discardBlocked } = useTableEdits(editSession, { ...scope, layout });
  const [verification, setVerification] = useState<{ review: NetworkSaveReview; ready: boolean }>();
  // A changed layout hides the review. Returning to it requires a fresh read,
  // even if the previous request was still in flight when the layout changed.
  if (verification && verification.review !== saveReview) setVerification(undefined);
  const reviewOperationId = saveReview?.operationId;
  const canEdit = editableTarget && !saveReview;
  const readyToReconcile = Boolean(verification?.ready && verification.review === saveReview && layout && preview.isSuccess && !preview.isFetching);
  const { drafts, discardedDrafts, saveError } = edits;
  // Never revive a pending edit or confirmation after a lock/unlock round trip.
  const editableLayout = editableTarget ? layout : undefined;
  const [cachedLayout, setCachedLayout] = useState(editableLayout);
  if (cachedLayout !== editableLayout) {
    setCachedLayout(editableLayout);
    setFullRowCache(new Map());
    setChangedRows(new Set());
    setFullRowError(undefined);
    setLoadingFullRowId(undefined);
    setInspectedField(undefined);
    setPreviewDialog(undefined);
    setPreviewing(false);
    setPreviewError(undefined);
  }
  useLayoutEffect(() => () => {
    fullRowRequest.current += 1;
    previewRequest.current += 1;
  }, [editableLayout]);

  useLayoutEffect(() => {
    onDirtyChange?.(retained);
  }, [retained, onDirtyChange]);

  const activePreviewDialog = canEdit
    && layout
    && !blocked
    && previewDialog
    && editTarget?.profileUpdatedAt === previewDialog.input.profileUpdatedAt
    ? previewDialog
    : undefined;
  if (previewDialog && !activePreviewDialog) {
    setPreviewDialog(undefined);
  }

  useLayoutEffect(() => {
    if (showPager && preview.isSuccess && !preview.isFetching) {
      return confirm(preview.data.page, preview.data.data.rowCount > 0);
    }
  }, [confirm, preview.data, preview.isFetching, preview.isSuccess, showPager]);

  useEffect(() => {
    const firstPage = preview.data;
    if (showPager && !filter && preview.isSuccess && !preview.isFetching && firstPage?.page === 1 && !firstPage.hasMore) {
      onCompleteTableRead?.({ schema, name }, firstPage.data.rowCount);
    }
  }, [filter, name, onCompleteTableRead, preview.data, preview.isFetching, preview.isSuccess, schema, showPager]);

  const shownData = shownPage?.data;
  const shownDataColumns = shownData?.columns;

  const columnMetas = useMemo<NetworkColumnMeta[]>(() => {
    if (shownDataColumns?.length) {
      return buildNetworkColumnMetas(shownDataColumns, columns);
    }
    if (columns?.length) {
      return columns.map((column) => ({
        name: column.name,
        databaseType: column.formattedType || column.typeName || "text",
        nullable: column.nullable,
        generated: column.generated,
      }));
    }
    return [];
  }, [columns, shownDataColumns]);

  const keyColumnSet = useMemo(
    () => new Set(editability.editable ? editability.keyColumns : []),
    [editability],
  );

  const gridRows = useMemo<GridRowItem[]>(() => {
    const items: GridRowItem[] = [];
    const baseOffset = showPager && shownPage ? (shownPage.page - 1) * shownPage.pageSize : 0;
    const rawRows = shownPage?.data.rows ?? [];

    rawRows.forEach((cells, index) => {
      const key = editability.editable
        ? buildRowKeyPredicates(editability.keyColumns, columnMetas, cells)
        : undefined;
      const id = key ? networkRowDraftId(key) : `readonly:${shownPageNumber}:${index}`;
      const draft = drafts.get(id);
      const original = draft && draft.kind !== "insert" ? draft.original : undefined;
      const fullCells = original ? original.fullCells : fullRowCache.get(id);
      const baseCells = original?.cells ?? cells;
      const displayCells = columnMetas.map((meta, colIdx) => {
        if (draft?.kind === "update" && draft.fields.has(meta.name)) {
          return networkCellValueToDisplayQueryCell(draft.fields.get(meta.name)!);
        }
        if (draft?.kind === "delete" && draft.previousFields?.has(meta.name)) {
          return networkCellValueToDisplayQueryCell(draft.previousFields.get(meta.name)!);
        }
        return fullCells?.[meta.name] ?? baseCells[colIdx] ?? { kind: "null" as const };
      });
      items.push({
        kind: "existing",
        id,
        rowNumber: baseOffset + index + 1,
        key,
        originalCells: baseCells,
        displayCells,
        draft,
      });
    });

    if (canEdit) {
      let insertIndex = 0;
      for (const [id, draft] of drafts) {
        if (draft.kind !== "insert") continue;
        insertIndex += 1;
        const displayCells = columnMetas.map((meta) => (
          draft.fields.has(meta.name)
            ? networkCellValueToDisplayQueryCell(draft.fields.get(meta.name)!)
            : defaultCellForInsert()
        ));
        items.push({
          kind: "insert",
          id,
          insertIndex,
          displayCells,
          draft,
        });
      }
    }

    return items;
  }, [canEdit, columnMetas, drafts, editability, fullRowCache, showPager, shownPage, shownPageNumber]);

  const displayedResult = useMemo<QueryExecutionResult | undefined>(() => {
    if (!shownData) return undefined;
    if (!canEdit || (!drafts.size && !fullRowCache.size)) {
      return shownData;
    }
    return {
      ...shownData,
      rows: gridRows.map((row) => row.displayCells),
      rowCount: gridRows.length,
    };
  }, [canEdit, drafts.size, fullRowCache.size, gridRows, shownData]);

  const rowStates = useMemo<(QueryRowChangeState | undefined)[] | undefined>(() => {
    if (!canEdit || drafts.size === 0) return undefined;
    return gridRows.map((row) => (row.kind === "insert" ? "insert" : row.draft?.kind));
  }, [canEdit, drafts.size, gridRows]);

  const rowStatusLabels = useMemo<(string | undefined)[] | undefined>(() => {
    if (!canEdit || drafts.size === 0) return undefined;
    return gridRows.map((row) => {
      const kind = row.kind === "insert" ? "insert" : row.draft?.kind;
      if (!kind) return undefined;
      return t(`networkTableEdit.rowState.${kind}`);
    });
  }, [canEdit, drafts.size, gridRows, t]);

  const counts = useMemo(() => countNetworkDraftChanges(drafts), [drafts]);
  const pendingCount = counts.total;
  const atLimit = pendingCount >= CHANGE_LIMIT;
  const queryBusy = saving || previewing;
  const busy = Boolean(blocked || saveReview) || queryBusy || !layout || preview.isFetching || preview.isError;

  const activeRow = useMemo(() => {
    if (selectedRowId) {
      const found = gridRows.find((row) => row.id === selectedRowId);
      if (found) return found;
    }
    return drawerOpen ? gridRows[0] : undefined;
  }, [drawerOpen, gridRows, selectedRowId]);

  const activeRowIndex = activeRow ? gridRows.indexOf(activeRow) : -1;
  const canDeleteActiveRow = Boolean(
    canEdit
    && !busy
    && activeRow
    && (
      activeRow.kind === "insert"
      || (activeRow.key && (!atLimit || Boolean(activeRow.draft)))
    ),
  );

  function cancelFullRowRequest() {
    fullRowRequest.current += 1;
    setLoadingFullRowId(undefined);
  }

  function reload() {
    cancelFullRowRequest();
    setFullRowCache(new Map());
    setFullRowError(undefined);
    setChangedRows(new Set());
    pagination.reset({ keepScroll: true });
    if (pageNumber === 1) void preview.refetch();
  }

  function closeRowDrawer(restoreFocus = false) {
    setDrawerOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => editRowButtonRef.current?.focus({ preventScroll: true }));
    }
  }

  function changeSort(next?: TableSort) {
    pagination.reset();
    setSort(next);
  }

  async function countRows(signal: AbortSignal) {
    const countSql = tableCountSql({ key: table.key, columns }, databaseType, filter);
    const count = await executeTableQuery(platform, { sourceId, sql: countSql, rowLimit: 1, timeoutMs: 15_000, tableBrowse: true }, signal);
    const cell = count.rows[0]?.[0];
    if (cell?.kind !== "text" || cell.truncated) throw new Error(t("tableData.invalidRowCount"));
    return cell.value;
  }

  function setDrafts(change: (current: Map<string, NetworkRowDraft>) => Map<string, NetworkRowDraft>) {
    update((state) => ({ drafts: change(state.drafts), discardedDrafts: undefined, saveError: undefined }));
  }

  function handleAddRow() {
    if (!canEdit || busy || atLimit || !columnMetas.length) return;
    const id = `new:${typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`}`;
    setSavedSummary(undefined);
    setPreviewError(undefined);
    setDrafts((current) => {
      const next = new Map(current);
      next.set(id, { kind: "insert", fields: new Map() });
      return next;
    });
    setSelectedRowId(id);
    setDrawerOpen(true);
  }

  function handleToggleDelete(row: GridRowItem) {
    if (!canEdit || busy) return;
    setSavedSummary(undefined);
    setPreviewError(undefined);

    if (row.kind === "insert") {
      setDrafts((current) => {
        const next = new Map(current);
        next.delete(row.id);
        return next;
      });
      return;
    }

    if (!row.key) return;
    const rowKey = row.key;
    setDrafts((current) => {
      const existingDraft = current.get(row.id);
      if (!existingDraft && current.size >= CHANGE_LIMIT) return current;
      const next = new Map(current);
      if (existingDraft?.kind === "delete") {
        if (existingDraft.previousFields && existingDraft.previousFields.size > 0) {
          next.set(row.id, {
            kind: "update",
            original: existingDraft.original,
            fields: new Map(existingDraft.previousFields),
          });
        } else {
          next.delete(row.id);
        }
      } else {
        const preservedOriginal = existingDraft && existingDraft.kind !== "insert"
          ? existingDraft.original
          : {
            key: rowKey,
            cells: row.originalCells,
            fullCells: fullRowCache.get(row.id),
          };
        next.set(row.id, {
          kind: "delete",
          original: preservedOriginal,
          previousFields: existingDraft?.kind === "update" ? new Map(existingDraft.fields) : undefined,
        });
      }
      return next;
    });
  }

  function handleSetFieldValue(
    row: GridRowItem,
    columnMeta: NetworkColumnMeta,
    columnIndex: number,
    nextValue: NetworkCellValue | undefined,
  ) {
    if (!canEdit || busy || columnMeta.generated) return;
    setSavedSummary(undefined);
    setPreviewError(undefined);

    if (row.kind === "insert") {
      setDrafts((current) => {
        const existingDraft = current.get(row.id);
        if (!existingDraft || existingDraft.kind !== "insert") return current;
        const fields = new Map(existingDraft.fields);
        if (nextValue === undefined) fields.delete(columnMeta.name);
        else fields.set(columnMeta.name, nextValue);
        const next = new Map(current);
        next.set(row.id, { kind: "insert", fields });
        return next;
      });
      return;
    }

    if (!row.key) return;
    const rowKey = row.key;
    const cachedFullCells = fullRowCache.get(row.id);

    setDrafts((current) => {
      const existingDraft = current.get(row.id);
      if (existingDraft?.kind === "delete") return current;
      if (!existingDraft && current.size >= CHANGE_LIMIT) return current;
      const baseOriginal = existingDraft?.kind === "update"
        ? existingDraft.original
        : {
          key: rowKey,
          cells: row.originalCells,
          fullCells: cachedFullCells,
        };
      const originalCell = baseOriginal.fullCells?.[columnMeta.name] ?? baseOriginal.cells[columnIndex];
      const originalValue = queryCellToNetworkValue(originalCell, columnMeta.databaseType);
      const fields = new Map(existingDraft?.kind === "update" ? existingDraft.fields : undefined);
      if (nextValue === undefined || networkValuesEqual(nextValue, originalValue)) {
        fields.delete(columnMeta.name);
      } else {
        fields.set(columnMeta.name, nextValue);
      }
      const next = new Map(current);
      if (fields.size === 0) {
        next.delete(row.id);
      } else {
        next.set(row.id, {
          kind: "update",
          original: baseOriginal,
          fields,
        });
      }
      return next;
    });
  }

  function handleDiscardRow(rowId: string) {
    cancelFullRowRequest();
    setDrafts((current) => {
      const next = new Map(current);
      next.delete(rowId);
      return next;
    });
  }

  function handleDiscardAll() {
    if (drafts.size === 0) return;
    cancelFullRowRequest();
    update({ discardedDrafts: drafts, drafts: new Map(), saveError: undefined });
    setPreviewError(undefined);
    setSavedSummary(undefined);
  }

  function handleUndoDiscard() {
    if (!discardedDrafts) return;
    cancelFullRowRequest();
    update({ drafts: discardedDrafts, discardedDrafts: undefined });
  }

  async function handleLoadFullRow(row: Extract<GridRowItem, { kind: "existing" }>) {
    if (!row.key || busy || (databaseType !== "postgreSql" && databaseType !== "mySql")) return;
    const request = ++fullRowRequest.current;
    setLoadingFullRowId(row.id);
    setFullRowError((current) => (current?.rowId === row.id ? undefined : current));
    try {
      const fullRow = await platform.fetchNetworkTableRow({
        sourceId,
        schema,
        table: name,
        profileUpdatedAt: editTarget?.profileUpdatedAt,
        key: row.key,
      });
      if (request !== fullRowRequest.current) return;
      const current = editSession.getState().drafts.get(row.id);
      const original = current && current.kind !== "insert" ? current.original : undefined;
      const incoming = new Map(fullRow.columns.map(({ name }, index) => [name, fullRow.cells[index]]));
      const mapped = Object.assign(
        Object.create(null) as Record<string, QueryCell>,
        original ? original.fullCells : fullRowCache.get(row.id),
      );
      let changed = false;
      // Loading one truncated field must never rebase the optimistic predicates
      // of the other fields, even if an edit started while this request ran.
      columnMetas.forEach((column, index) => {
        const before = mapped[column.name] ?? (original?.cells ?? row.originalCells)[index];
        const after = incoming.get(column.name);
        if (!after || column.generated) return;
        if (isCellEligibleForFullFetch(before, column)) {
          mapped[column.name] = after;
        } else {
          const value = queryCellToNetworkValue(before, column.databaseType);
          if (value && !networkValuesEqual(value, queryCellToNetworkValue(after, column.databaseType))) changed = true;
        }
      });
      if (changed) setChangedRows((rows) => new Set(rows).add(row.id));
      setFullRowCache((cache) => new Map(cache).set(row.id, mapped));
      if (current && current.kind !== "insert") {
        const next = new Map(editSession.getState().drafts);
        next.set(row.id, { ...current, original: { ...current.original, fullCells: mapped } });
        update({ drafts: next });
      }
    } catch (error) {
      if (request === fullRowRequest.current) setFullRowError({ rowId: row.id, message: errorMessage(error) });
    } finally {
      if (request === fullRowRequest.current) setLoadingFullRowId(undefined);
    }
  }

  async function handlePreviewAndSave() {
    if (!canEdit || !editTarget || !editability.editable || pendingCount === 0 || pendingCount > CHANGE_LIMIT || busy) return;
    if (databaseType !== "postgreSql" && databaseType !== "mySql") return;
    const owner = editSession.getState().owner;
    if (editSession.getState().saveReview || owner?.key !== scope.key || owner.layout !== layout) return;
    cancelFullRowRequest();
    const request = ++previewRequest.current;
    setPreviewing(true);
    setPreviewError(undefined);
    update({ saveError: undefined });
    try {
      const changes = buildNetworkTableChanges(drafts, columnMetas);
      const input: NetworkTableChangesInput = {
        sourceId,
        databaseType,
        host: editTarget.host,
        port: editTarget.port,
        database: editTarget.database,
        username: editTarget.username,
        profileUpdatedAt: editTarget.profileUpdatedAt,
        schema,
        table: name,
        keyColumns: editability.keyColumns,
        columns: columnMetas,
        changes,
      };
      const previewResult = await platform.previewNetworkTableChanges(input);
      if (request === previewRequest.current) setPreviewDialog({ input, preview: previewResult });
    } catch (error) {
      if (request === previewRequest.current) setPreviewError(errorMessage(error));
    } finally {
      if (request === previewRequest.current) setPreviewing(false);
    }
  }

  async function handleConfirmSave() {
    const state = editSession.getState();
    if (!activePreviewDialog || busy || state.saving || state.saveReview || state.owner?.key !== scope.key || state.owner.layout !== layout) return;
    update({ saving: true, saveError: undefined });
    try {
      const result = await platform.saveNetworkTableChanges(activePreviewDialog.input);
      setPreviewDialog(undefined);
      update({ drafts: new Map(), discardedDrafts: undefined, saving: false });
      setFullRowCache(new Map());
      setFullRowError(undefined);
      setChangedRows(new Set());
      setSavedSummary({
        inserted: result.inserted,
        updated: result.updated,
        deleted: result.deleted,
      });
      void queryClient.invalidateQueries({ queryKey: ["table-data-preview", sourceId, scope.key] });
    } catch (error) {
      if (error && typeof error === "object" && "kind" in error
        && (error.kind === "outcomeUnknown" || error.kind === "partialWritePossible")) {
        // Keep the draft in the tab, but remove its overlay so the user can compare real rows.
        setPreviewDialog(undefined);
        setDrawerOpen(false);
        setSelectedRowId(undefined);
        setFullRowCache(new Map());
        setChangedRows(new Set());
        const { input } = activePreviewDialog;
        update({ saving: false, saveReview: {
          kind: error.kind,
          operationId: "operationId" in error && typeof error.operationId === "string" ? error.operationId.trim() : undefined,
          statements: activePreviewDialog.preview.statements,
          keys: input.changes.map((change) => reviewRowKey(change, input.keyColumns)),
        } });
        return;
      }
      const message = error && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message : errorMessage(error);
      const rolledBack = error && typeof error === "object" && "kind" in error && error.kind === "rolledBack";
      update({ saving: false, saveError: rolledBack ? t("networkReview.rolledBack", { message }) : message });
    }
  }

  async function refreshForReview() {
    if (!saveReview || preview.isFetching) return;
    const pending = { review: saveReview, ready: false };
    setVerification(pending);
    const refreshed = await preview.refetch();
    setVerification((current) => current === pending ? { review: saveReview, ready: refreshed.isSuccess } : current);
  }

  function finishReview(clearDraft: boolean) {
    if (!readyToReconcile || editSession.getState().saveReview !== saveReview) return;
    update({ saveReview: undefined, ...(clearDraft && { drafts: new Map(), discardedDrafts: undefined }) });
  }

  function toggleFieldExpand(columnName: string) {
    setExpandedFields((current) => {
      const next = new Set(current);
      if (next.has(columnName)) next.delete(columnName);
      else next.add(columnName);
      return next;
    });
  }

  const showRowDrawer = Boolean(canEdit && drawerOpen && activeRow && columnMetas.length > 0 && !preview.isError);
  const activeFullCells = activeRow?.kind === "existing"
    ? (activeRow.draft && activeRow.draft.kind !== "insert"
      ? activeRow.draft.original.fullCells
      : fullRowCache.get(activeRow.id))
    : undefined;
  const activeBaseCells = activeRow?.kind === "existing" ? activeRow.originalCells : undefined;
  const activeHasTruncated = Boolean(
    activeRow?.kind === "existing"
    && activeBaseCells
    && rowHasTruncatedCells(activeBaseCells, columnMetas, activeFullCells),
  );
  const activeAlreadyFetched = Boolean(activeFullCells && columnMetas.every((column, index) =>
    !isCellEligibleForFullFetch(activeBaseCells?.[index], column) || activeFullCells[column.name] !== undefined,
  ));
  const activeFullRowError = activeRow && fullRowError?.rowId === activeRow.id ? fullRowError.message : undefined;

  const rowInspector = showRowDrawer && activeRow ? (
    <section
      id={rowPanelId}
      className="table-data-fields inspector-surface"
      aria-label={t("networkTableEdit.drawer.title")}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          closeRowDrawer(true);
        }
      }}
    >
      <header>
        <h3>
          {activeRow.kind === "insert"
            ? t("networkTableEdit.drawer.newRowTitle", { value0: activeRow.insertIndex })
            : t("networkTableEdit.drawer.rowTitle", { value0: activeRow.rowNumber })}
        </h3>
        <div className="network-drawer-header-actions">
          {activeRow.kind === "existing" && activeRow.draft?.kind === "update" ? (
            <button type="button" disabled={busy} onClick={() => handleDiscardRow(activeRow.id)}>
              {t("networkTableEdit.drawer.discardRow")}
            </button>
          ) : null}
          <button type="button" onClick={() => closeRowDrawer(true)}>
            {t("networkTableEdit.toolbar.closeDrawer")}
          </button>
        </div>
      </header>
      <div className="table-data-field-list" key={activeRow.id}>
        {activeRow.kind === "existing" && !activeRow.key ? (
          <div className="network-drawer-banner" data-tone="warning" role="status">
            <span>{t("networkTableEdit.drawer.unidentifiableKey")}</span>
          </div>
        ) : null}

        {activeRow.kind === "existing" && activeRow.draft?.kind === "delete" ? (
          <div className="network-drawer-banner" data-tone="danger" role="status">
            <span>{t("networkTableEdit.drawer.markedForDeletion")}</span>
            <div className="network-drawer-banner-actions">
              <button type="button" disabled={busy} onClick={() => handleToggleDelete(activeRow)}>
                {t("networkTableEdit.toolbar.undoDelete")}
              </button>
            </div>
          </div>
        ) : null}

        {activeRow.kind === "existing" && activeRow.key && activeHasTruncated ? (
          <div className="network-drawer-banner" data-tone="warning" role="status">
            <span>
              {t(
                activeAlreadyFetched
                  ? "networkTableEdit.drawer.truncatedStillTooLarge"
                  : "networkTableEdit.drawer.truncatedRowNotice",
              )}
            </span>
            {!activeAlreadyFetched ? (
              <div className="network-drawer-banner-actions">
                <button
                  type="button"
                  disabled={loadingFullRowId === activeRow.id || busy}
                  onClick={() => void handleLoadFullRow(activeRow)}
                >
                  {loadingFullRowId === activeRow.id
                    ? t("networkTableEdit.drawer.loadingFullRow")
                    : t("networkTableEdit.drawer.loadFullRow")}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {changedRows.has(activeRow.id) && (
          <div className="network-drawer-banner" data-tone="warning" role="alert">{t("tableData.rowChanged")}</div>
        )}
        {activeFullRowError ? (
          <div className="network-drawer-banner" data-tone="danger" role="alert">
            <span>{t("networkTableEdit.drawer.loadFullRowFailed")} {activeFullRowError}</span>
          </div>
        ) : null}

        {columnMetas.map((columnMeta, colIndex) => {
          const fieldId = `${rowPanelId}-field-${colIndex}`;
          const isKey = keyColumnSet.has(columnMeta.name);
          const originalCell = activeRow.kind === "existing"
            ? (activeFullCells?.[columnMeta.name] ?? activeBaseCells?.[colIndex])
            : undefined;
          const stagedValue = activeRow.kind === "insert"
            ? activeRow.draft.fields.get(columnMeta.name)
            : activeRow.draft?.kind === "update"
              ? activeRow.draft.fields.get(columnMeta.name)
              : undefined;
          const originalValue = activeRow.kind === "existing"
            ? queryCellToNetworkValue(originalCell, columnMeta.databaseType)
            : undefined;
          const currentValue: NetworkCellValue | undefined = activeRow.kind === "insert"
            ? stagedValue
            : (stagedValue ?? originalValue);
          const isModified = activeRow.kind === "existing" && stagedValue !== undefined;

          const blockReason = activeRow.kind === "insert"
            ? (columnMeta.generated ? "generated" : getCellEditBlockReason(undefined, columnMeta))
            : getCellEditBlockReason(originalCell, columnMeta);
          const rowLocked = (activeRow.kind === "existing" && (!activeRow.key || activeRow.draft?.kind === "delete"))
            || (atLimit && !activeRow.draft);

          if (blockReason || rowLocked) {
            const readOnlyDisplay = originalCell?.kind === "binary"
              ? t("networkTableEdit.drawer.binaryLength", { value0: originalCell.byteLength })
              : originalCell
                ? resultCellText(originalCell)
                : currentValue
                  ? resultCellText(networkCellValueToDisplayQueryCell(currentValue))
                  : "DEFAULT";
            return (
              <div className="table-data-field" key={columnMeta.name}>
                <div className="network-field-header">
                  <strong>{columnMeta.name}</strong>
                  <small>{columnMeta.databaseType}</small>
                  {isKey ? <span className="network-field-badge" data-tone="accent">{t("networkTableEdit.drawer.keyBadge")}</span> : null}
                  {blockReason === "generated" ? <span className="network-field-badge">{t("networkTableEdit.drawer.generatedBadge")}</span> : null}
                  {blockReason === "binary" ? <span className="network-field-badge">{t("networkTableEdit.drawer.binaryBadge")}</span> : null}
                  {blockReason === "truncated" ? <span className="network-field-badge" data-tone="warning">{t("networkTableEdit.drawer.truncatedBadge")}</span> : null}
                </div>
                <div className="network-field-readonly-box">{readOnlyDisplay}</div>
                {blockReason === "generated" ? (
                  <p className="network-field-hint">{t("networkTableEdit.drawer.generatedHint")}</p>
                ) : null}
                {blockReason === "binary" ? (
                  <p className="network-field-hint">{t("networkTableEdit.drawer.binaryHint")}</p>
                ) : null}
                {blockReason === "truncated" ? (
                  <>
                    <p className="network-field-hint">
                      {t(
                        activeFullCells?.[columnMeta.name] && isCellTruncated(originalCell)
                          ? "networkTableEdit.drawer.truncatedStillTooLarge"
                          : "networkTableEdit.drawer.truncatedHint",
                      )}
                    </p>
                    {activeRow.kind === "existing" && activeRow.key && !activeFullCells?.[columnMeta.name] ? (
                      <div className="network-field-actions">
                        <button
                          type="button"
                          disabled={loadingFullRowId === activeRow.id || busy}
                          onClick={() => void handleLoadFullRow(activeRow)}
                        >
                          {loadingFullRowId === activeRow.id
                            ? t("networkTableEdit.drawer.loadingFullRow")
                            : t("networkTableEdit.drawer.loadFullValue")}
                        </button>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            );
          }

          const isBool = isBooleanDatabaseType(columnMeta.databaseType);
          const isNum = isNumericDatabaseType(columnMeta.databaseType);
          const isJson = isJsonDatabaseType(columnMeta.databaseType);
          const valueKind = defaultValueKindForType(columnMeta.databaseType);
          const isNull = currentValue?.kind === "null";
          const isDefault = currentValue === undefined || currentValue.kind === "default";
          const isEmptyText = currentValue?.kind === "text" && currentValue.value === "";
          const expanded = expandedFields.has(columnMeta.name);
          const textValue = currentValue && "value" in currentValue ? String(currentValue.value) : "";

          return (
            <div className="table-data-field" key={columnMeta.name}>
              <div className="network-field-header">
                <label htmlFor={fieldId}>{columnMeta.name}</label>
                <small>{columnMeta.databaseType}</small>
                {isKey ? <span className="network-field-badge" data-tone="accent">{t("networkTableEdit.drawer.keyBadge")}</span> : null}
                {!columnMeta.nullable ? <span className="network-field-badge">{t("networkTableEdit.drawer.notNullBadge")}</span> : null}
                {isModified ? <span className="network-field-badge" data-tone="warning">{t("networkTableEdit.drawer.modifiedBadge")}</span> : null}
                {isNull ? <span className="network-field-badge" data-tone="muted">{t("networkTableEdit.drawer.nullBadge")}</span> : null}
                {activeRow.kind === "insert" && isDefault ? <span className="network-field-badge" data-tone="muted">{t("networkTableEdit.drawer.defaultBadge")}</span> : null}
                {isEmptyText ? <span className="network-field-badge" data-tone="muted">{t("networkTableEdit.drawer.emptyStringBadge")}</span> : null}
              </div>

              <div className="network-field-input-stack">
                {isBool ? (
                  <select
                    id={fieldId}
                    className="ds-select"
                    disabled={busy}
                    value={
                      isNull
                        ? "null"
                        : isDefault
                          ? "default"
                          : currentValue?.kind === "boolean" && currentValue.value
                            ? "true"
                            : "false"
                    }
                    onChange={(event) => {
                      const next = event.target.value;
                      if (next === "default") handleSetFieldValue(activeRow, columnMeta, colIndex, undefined);
                      else if (next === "null") handleSetFieldValue(activeRow, columnMeta, colIndex, { kind: "null" });
                      else handleSetFieldValue(activeRow, columnMeta, colIndex, { kind: "boolean", value: next === "true" });
                    }}
                  >
                    {activeRow.kind === "insert" ? <option value="default">{t("networkTableEdit.drawer.defaultBadge")}</option> : null}
                    {columnMeta.nullable ? <option value="null">NULL</option> : null}
                    <option value="true">{t("networkTableEdit.drawer.booleanTrue")}</option>
                    <option value="false">{t("networkTableEdit.drawer.booleanFalse")}</option>
                  </select>
                ) : isNum ? (
                  <input
                    id={fieldId}
                    type="text"
                    inputMode="decimal"
                    disabled={busy}
                    value={textValue}
                    placeholder={isNull ? "NULL" : isDefault ? "DEFAULT" : undefined}
                    onChange={(event) => {
                      handleSetFieldValue(activeRow, columnMeta, colIndex, { kind: "number", value: event.target.value });
                    }}
                  />
                ) : (
                  <textarea
                    id={fieldId}
                    rows={expanded ? 8 : isJson ? 3 : 2}
                    disabled={busy}
                    value={textValue}
                    placeholder={isNull ? "NULL" : isDefault ? "DEFAULT" : undefined}
                    onChange={(event) => {
                      handleSetFieldValue(
                        activeRow,
                        columnMeta,
                        colIndex,
                        valueKind === "json"
                          ? { kind: "json", value: event.target.value }
                          : { kind: "text", value: event.target.value },
                      );
                    }}
                  />
                )}

                <div className="network-field-actions">
                  {columnMeta.nullable ? (
                    <button
                      type="button"
                      disabled={busy || isNull}
                      onClick={() => handleSetFieldValue(activeRow, columnMeta, colIndex, { kind: "null" })}
                    >
                      {t("networkTableEdit.drawer.setNull")}
                    </button>
                  ) : null}
                  {!isBool && !isNum && !isJson ? (
                    <button
                      type="button"
                      disabled={busy || isEmptyText}
                      onClick={() => handleSetFieldValue(activeRow, columnMeta, colIndex, { kind: "text", value: "" })}
                    >
                      {t("networkTableEdit.drawer.setEmpty")}
                    </button>
                  ) : null}
                  {activeRow.kind === "insert" ? (
                    <button
                      type="button"
                      disabled={busy || isDefault}
                      onClick={() => handleSetFieldValue(activeRow, columnMeta, colIndex, { kind: "default" })}
                    >
                      {t("networkTableEdit.drawer.useDefault")}
                    </button>
                  ) : null}
                  {!isBool && !isNum ? (
                    <button type="button" onClick={() => toggleFieldExpand(columnMeta.name)}>
                      {t(expanded ? "networkTableEdit.drawer.collapse" : "networkTableEdit.drawer.expand")}
                    </button>
                  ) : null}
                  {!isBool && !isNum && !isNull && !isDefault ? (
                    <button
                      type="button"
                      onClick={() => {
                        const displayCell: QueryCell = isJson
                          ? { kind: "json", value: textValue, raw: textValue, truncated: false }
                          : { kind: "text", value: textValue, truncated: false };
                        setInspectedField({
                          columnName: columnMeta.name,
                          databaseType: columnMeta.databaseType,
                          cell: displayCell,
                        });
                      }}
                    >
                      {t("cellInspector.inspectCell")}
                    </button>
                  ) : null}
                  {isModified ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleSetFieldValue(activeRow, columnMeta, colIndex, originalValue)}
                    >
                      {t("networkTableEdit.drawer.resetField")}
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  ) : undefined;

  return (
    <section className="table-data-workspace ds-surface" aria-label={t("tableData.workspace")}>
      <header className="table-data-toolbar">
        <div className="table-data-heading">
          <h2 title={qualifiedName}>{qualifiedName}</h2>
          {canEdit ? (
            <span className="table-data-mode" data-mode={drawerOpen || pendingCount > 0 ? "write" : "editable"}>
              {t(drawerOpen || pendingCount > 0 ? "networkTableEdit.badge.editing" : "networkTableEdit.badge.editable")}
            </span>
          ) : editTarget?.readOnlyLock ? null : (
            <span className="table-data-mode" data-mode="read">{t("networkTableEdit.badge.readOnly")}</span>
          )}
          {editTarget?.environment ? (
            <ConnectionEnvironmentBadge
              environment={editTarget?.environment}
              compact
            />
          ) : null}
          {!canEdit && !editTarget?.readOnlyLock && showExplicitReadOnlyReason && !editability.editable ? (
            <span
              className="table-data-readonly-reason"
              data-readonly-reason={editability.reason}
              title={t(readOnlyReasonKey[editability.reason])}
            >
              {t(readOnlyReasonKey[editability.reason])}
            </span>
          ) : null}
        </div>

        <div className="table-data-actions">
          {canEdit ? (
            <div className="table-data-edit-actions">
              <button
                type="button"
                disabled={busy || atLimit || !columnMetas.length}
                onClick={handleAddRow}
              >
                {t("networkTableEdit.toolbar.addRow")}
              </button>
              <button
                type="button"
                disabled={!canDeleteActiveRow}
                onClick={() => { if (activeRow) handleToggleDelete(activeRow); }}
              >
                {activeRow?.kind === "insert"
                  ? t("networkTableEdit.toolbar.removeNewRow")
                  : activeRow?.draft?.kind === "delete"
                    ? t("networkTableEdit.toolbar.undoDelete")
                    : t("networkTableEdit.toolbar.deleteRow")}
              </button>
              <button
                ref={editRowButtonRef}
                type="button"
                aria-expanded={showRowDrawer}
                aria-controls={showRowDrawer ? rowPanelId : undefined}
                disabled={gridRows.length === 0 || preview.isError}
                onClick={() => {
                  if (!drawerOpen && !selectedRowId && gridRows[0]) setSelectedRowId(gridRows[0].id);
                  setDrawerOpen((open) => !open);
                }}
              >
                {t(showRowDrawer ? "networkTableEdit.toolbar.closeDrawer" : "networkTableEdit.toolbar.editRow")}
              </button>
              {pendingCount > 0 ? (
                <>
                  <span className="table-data-pending-counter" role="status">
                    {t("networkTableEdit.toolbar.pendingCounts", {
                      inserted: counts.insertCount,
                      updated: counts.updateCount,
                      deleted: counts.deleteCount,
                    })}
                  </span>
                  <button type="button" disabled={busy} onClick={handleDiscardAll}>
                    {t("networkTableEdit.toolbar.discard")}
                  </button>
                  <button
                    type="button"
                    className="ds-primary"
                    disabled={busy || pendingCount === 0 || pendingCount > CHANGE_LIMIT}
                    onClick={() => void handlePreviewAndSave()}
                  >
                    {previewing ? t("networkTableEdit.toolbar.previewing") : t("networkTableEdit.toolbar.previewAndSave")}
                  </button>
                </>
              ) : discardedDrafts ? (
                <button type="button" disabled={busy} onClick={handleUndoDiscard}>
                  {t("networkTableEdit.toolbar.undoDiscard")}
                </button>
              ) : (
                <button
                  type="button"
                  className="ds-primary"
                  disabled
                >
                  {t("networkTableEdit.toolbar.previewAndSave")}
                </button>
              )}
            </div>
          ) : null}

          <div className="table-data-actions table-data-controls">
            {onOpenCode && <button type="button" onClick={() => onOpenCode(table.key)}>{t("codeView.related")}</button>}
            {onOpenCode && "columns" in table && <select aria-label={t("codeView.references")} value="" onChange={(event) => {
              if (event.target.value) onOpenCode(codeColumnKey(table.key, event.target.value));
            }}><option value="">{t("business.columnsDetail")}</option>
              {table.columns.map((column) => <option key={column.name} value={column.name}>{column.name}</option>)}
            </select>}
            {onShowDefinition && <button type="button" onClick={onShowDefinition}>{t(hasDefinitionDraft ? "viewDesigner.returnToDraft"
              : editTarget && !editTarget.readOnlyLock ? "businessMeta.definition" : "document.definition")}</button>}
            <button type="button" aria-expanded={filterOpen} aria-controls={filterId} data-filter-active={Boolean(filter)}
              onClick={() => setFilterOpen(!filterOpen)}>
              {filter ? t("tableData.filterCount", { value0: filter.rules.length }) : t("tableData.filters")}
            </button>
            {onShowDdl && <button type="button" onClick={onShowDdl}>{t("tableDdl.view")}</button>}
          </div>
        </div>
      </header>

      {blocked && <TableTargetChanged previous={blocked.label} layoutChanged={blocked.key === scope.key}
        saving={saving} onDiscard={discardBlocked} />}
      {saveReview && <section className="network-table-review">
        <div className="network-table-edit-banner" data-tone="danger" role="alert">
          <strong>{t(saveReview.kind === "outcomeUnknown" ? "networkReview.unknown" : "networkReview.partial")}</strong>
          <span>{t(readyToReconcile ? "networkReview.check" : "networkReview.refreshHint")}</span>
        </div>
        <div className="network-table-review-actions">
          <button type="button" className={readyToReconcile ? undefined : "ds-primary"}
            disabled={preview.isFetching} onClick={() => void refreshForReview()}>{t("networkReview.refresh")}</button>
          {reviewOperationId && onOpenWriteAudit &&
            <button type="button" onClick={() => onOpenWriteAudit(reviewOperationId)}>{t("databaseAudit.title")}</button>}
          <button type="button" disabled={!readyToReconcile} onClick={() => finishReview(false)}>{t("networkReview.resume")}</button>
          <button type="button" disabled={!readyToReconcile} onClick={() => finishReview(true)}>{t("networkReview.clear")}</button>
        </div>
        <NetworkSaveReviewStatements key={preview.isFetching ? "refreshing" : `${preview.dataUpdatedAt}:${preview.errorUpdatedAt}`}
          review={saveReview} disabled={!layout || preview.isFetching}
          readRow={(key) => platform.fetchNetworkTableRow({ sourceId, schema, table: name, key, profileUpdatedAt: editTarget?.profileUpdatedAt })} />
      </section>}
      {saveError && !activePreviewDialog && <p role="alert">{t("tableData.saveFailed")} {saveError}</p>}
      {editTarget?.readOnlyLock ? (
        <p role="status" className="table-data-readonly-lock-note">
          {t(editTarget.lockSource === "global" ? "connectionSafety.globalTableLock"
            : editTarget.lockSource === "missing" ? "connectionSafety.missingParentLock"
            : editTarget.lockSource === "parent" ? "connectionSafety.parentTableLock" : "connectionSafety.readOnlyLockTableHint")}
        </p>
      ) : null}

      {savedSummary ? (
        <p role="status" className="table-data-save-status">
          {t("networkTableEdit.status.saved", {
            inserted: savedSummary.inserted,
            updated: savedSummary.updated,
            deleted: savedSummary.deleted,
          })}
        </p>
      ) : null}

      {atLimit ? <p role="status">{t("networkTableEdit.status.changeLimit")}</p> : null}

      {previewError ? (
        <p role="alert">{t("networkTableEdit.status.previewFailed")} {previewError}</p>
      ) : null}

      <TableFilterEditor id={filterId} sourceId={sourceId} tableKey={JSON.stringify([schema, name])} columns={(filterColumns ?? []).map(({ name: colName }) => colName)} hidden={!filterOpen}
        applied={filterSettings} busy={preview.isFetching} failed={preview.isError} disabled={queryBusy} onChange={(next) => {
          if (!queryBusy && changeFilter(next)) pagination.reset();
        }} />
      {preview.isFetching && displayedResult && <p role="status">{t("tableData.updating")}</p>}
      {preview.isError && <div className="table-data-feedback">
        <p role="alert">{t(displayedResult ? "tableData.updateFailed" : "tableData.loadFailed")} {normalizeQueryError(t, preview.error).message}</p>
        {sort && <button type="button" disabled={queryBusy} onClick={() => changeSort()}>{t("tableData.clearSort")}</button>}
      </div>}
      {displayedResult && !preview.isFetching && !preview.isError && displayedResult.rowCount === 0 &&
        <p>{t(shownPageNumber > 1 ? "tableData.emptyPage" : filter ? "tableData.noMatches" : "tableData.empty")}</p>}

      <div className="table-data-preview-result" aria-busy={Boolean(displayedResult && preview.isFetching)}>
        <TableDataSplit
          inspectorId={rowPanelId}
          inspector={rowInspector}
          preferredWidth={effectivePanelWidth}
          onWidthChange={handlePanelWidthChange}
        >
          {displayedResult ? <QueryResultGrid
            key={saveReview ? "review" : "preview"}
            result={displayedResult}
            platform={platform}
            dialect={databaseType}
            scrollRef={showPager ? scrollRef : undefined}
            tableColumnWidths={columnWidths}
            columnComments={columnComments}
            statementTable={pagedTable && pagedTable.table.tableKind !== "foreign"
              ? { table: shownPage?.primaryKeyApplies ? pagedTable.table : { ...pagedTable.table, primaryKey: null }, dialect: pagedTable.dialect } : undefined}
            tablePage={showPager && shownPage ? { rowOffset: (shownPage.page - 1) * shownPage.pageSize } : undefined}
            columnSort={{ applied: shownPage?.sort, requested: sort, disabled: queryBusy, onChange: (next) => { if (!queryBusy) changeSort(next); } }}
            focusRowIndex={activeRowIndex >= 0 ? activeRowIndex : undefined}
            rowStates={rowStates}
            rowStatusLabels={rowStatusLabels}
            onActiveRowChange={canEdit ? (index) => {
              const target = gridRows[index];
              if (target) setSelectedRowId(target.id);
            } : undefined}
            onRowDoubleClick={canEdit ? (index) => {
              const target = gridRows[index];
              if (target) {
                setSelectedRowId(target.id);
                setDrawerOpen(true);
              }
            } : undefined}
          />
            : preview.isFetching && <div className="table-data-preview-loading" role="status">
              <span aria-hidden="true" />
              {t("tableData.loading")}
            </div>}
        </TableDataSplit>
      </div>

      <TableDataFooter statement={sql ? { sql } : undefined} reserveStatementSpace={showPager}
        actions={<IconButton icon="refresh" label={t(preview.isError ? "tableData.retry" : "tableData.reload")}
          onClick={preview.isError ? () => void preview.refetch() : reload} disabled={preview.isFetching || queryBusy} />}>
        {showPager && <TableDataPagination page={shownPageNumber} pageSize={pageSize} busy={preview.isFetching || queryBusy}
          canNext={!preview.isError && Boolean(shownPage?.hasMore)} offsetPaging={shownPage?.offsetPaging}
          lastPage={{ scope: JSON.stringify([snapshot.id, filter, sort, pageNumber, pageSize]),
            available: !preview.isError && Boolean(shownPage), count: countRows, goTo: pagination.goToCountedPage }}
          onPageSizeChange={pagination.changePageSize} onJump={pagination.goTo}
          onPrevious={() => pagination.goTo(shownPageNumber - 1)} onNext={() => pagination.next(shownPage?.nextCursor)} />}
      </TableDataFooter>

      {activePreviewDialog && editTarget && (databaseType === "postgreSql" || databaseType === "mySql") ? (
        <NetworkTableEditDialog
          connectionName={editTarget.connectionName}
          host={activePreviewDialog.input.host}
          port={activePreviewDialog.input.port}
          database={activePreviewDialog.input.database}
          schema={schema}
          table={name}
          databaseType={databaseType}
          environment={editTarget.environment}
          preview={activePreviewDialog.preview}
          busy={saving}
          error={saveError}
          onCancel={() => {
            if (!saving) {
              setPreviewDialog(undefined);
              update({ saveError: undefined });
            }
          }}
          onConfirm={() => void handleConfirmSave()}
        />
      ) : null}
      {inspectedField ? (
        <CellValueInspector
          key={`${schema}.${name}:${inspectedField.columnName}`}
          columnName={inspectedField.columnName}
          databaseType={inspectedField.databaseType}
          cell={inspectedField.cell}
          dialect={databaseType}
          onClose={() => setInspectedField(undefined)}
        />
      ) : null}
    </section>
  );
}
