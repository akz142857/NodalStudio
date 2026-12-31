import { canvasDuration, canvasFitPadding } from "./canvas-fit";
import { isKeyboardComposing } from "./keyboard-composition";
import { translateUiLabel } from "../i18n/business-labels";
import { useI18n, useEventTranslator } from "../i18n";
import { useResolvedTheme } from "../design-system/theme";
import {
  Background,
  ReactFlow,
  ReactFlowProvider,
  NodeToolbar,
  PanOnScrollMode,
  Position,
  SelectionMode,
  applyNodeChanges,
  useEdgesState,
  useKeyPress,
  useNodesState,
  useNodesInitialized,
  useReactFlow,
  useOnViewportChange,
  useStore,
  useStoreApi,
  type Connection,
  type NodeChange,
  type NodeTypes,
} from "@xyflow/react";
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { WorkspaceVisibleContext } from "../design-system/workspace-visibility";
import type {
  DatabaseSnapshot,
  AppSettings,
  SavedView,
  SchemaChangeSet,
  SemanticBundle,
  TableDefinition,
  LogicalRelationship,
  RelationshipEndpoint,
  RelationshipValidation,
  SaveLogicalRelationshipInput,
  NodalStudioPlatform,
  RuntimeInfo,
  DomainGroup,
  ObjectKey,
} from "../platform";
import { getPlatform } from "../platform";
import { captureDiagramSvg, createDiagramSvgCapture, diagramFileName } from "../graph/diagram-export";
import { CrowsFootMarkerDefs } from "../graph/crows-foot-markers";
import { muteCrowsFootMarkerId } from "../graph/crows-foot-notation";
import { captureExportBatches } from "../graph/export-batches";
import type { OperationFeedbackState } from "./OperationFeedback";
import { DiagramExportSurface, type DiagramExportSurfaceHandle } from "./DiagramExportSurface";
import { guardExportInput } from "./export-input-guard";
import { DiagramExportActions } from "./DiagramExportActions";
import { DiagramSelectionActions } from "./DiagramSelectionActions";
import { DatabaseSnapshotHeader } from "./DatabaseSnapshotHeader";
import { usesAppleKeyboard } from "./command-shortcuts";
import { SavedViewsToolbar, type SavedViewControls } from "./SavedViewsToolbar";
import { DiagramLayoutActions } from "./DiagramLayoutActions";
import { arrangeTables, tableArrangementLabels, type TableArrangement } from "../graph/arrange-tables";
import { captureLayoutFrame, DiagramLayoutHistory, type LayoutFrame } from "../graph/layout-history";
import { pinSelectedTables } from "../graph/table-position";
import { retainTableSelection, selectedCurrentTableKeys } from "../graph/table-selection";
import {
  applyStoredPositions,
  restoreOrExtendLayout,
  layoutSchemaGraph,
  layoutSelectedSchemaGraph,
  persistLayout,
  restoreLayout,
  serializeCanvasLayout,
} from "../graph/elk-layout";
import {
  buildSchemaGraph,
  tableNodeId,
  orientFieldEdges,
  type FieldEdge,
  type TableNode as TableNodeType,
  logicalRelationshipKey,
  inferredRelationshipRuleKey,
} from "../graph/schema-graph";
import { TableNode } from "./TableNode";
import { SchemaObjectMenu } from "./SchemaObjectMenu";
import { useFieldRowConnection } from "./use-field-row-connection";
import { CanvasNavigationControls, CanvasToolbar } from "./CanvasToolbar";
import { DiagramMiniMap } from "./DiagramMiniMap";
import { relationshipEndpointFromHandle, sameRelationshipEndpoint } from "../graph/relationship-interaction";
import { presentEdgesDuringDrag, prioritiseMovingEdges } from "../graph/drag-edge-presentation";
import { useProgressiveEdges } from "./use-progressive-edges";
import { CanvasInteractionProvider } from "./CanvasInteractionContext";
import { CanvasSettingsProvider } from "./CanvasSettingsContext";
import { modelTableKey, type ModelTableChange } from "../graph/model-table-changes";
import { RelationshipCreatePopover, type RelationshipDraft } from "./relationships/RelationshipCreatePopover";
import { RelationshipInspector } from "./relationships/RelationshipInspector";
import { RelationshipDeleteDialog } from "./relationships/RelationshipDeleteDialog";
import { RelationshipManager } from "./relationships/RelationshipManager";
import { RelationshipTargetPicker } from "./relationships/RelationshipTargetPicker";
import { ComparisonEdge } from "./relationships/ComparisonEdge";
import { SharedEdge, SharedEdgeLayer, type EdgeActivationEvent } from "./relationships/SharedEdgeLayer";
import "@xyflow/react/dist/style.css";

const nodeTypes = { table: TableNode } satisfies NodeTypes;
const edgeTypes = { comparison: ComparisonEdge };
const sharedEdgeTypes = { comparison: SharedEdge, default: SharedEdge, smoothstep: SharedEdge };
// Painting one SVG per relationship is expensive even for diagrams with relatively few tables.
const SHARED_EDGE_THRESHOLD = 400;
const multiSelectionKeys = ["Shift", "Meta", "Control"];
const emptyDomainGroups: DomainGroup[] = [];

function SelectionSaveToolbar({ nodeIds, children }: { nodeIds: string[]; children: ReactNode }) {
  const drawingSelection = useStore((state) => state.userSelectionActive);
  // Keep the action above the group outline even at maximum canvas zoom.
  return <NodeToolbar nodeId={nodeIds} position={Position.Top} align="end" offset={nodeIds.length > 1 ? 22 : 8}
    isVisible={!drawingSelection} className="nopan nodrag">{children}</NodeToolbar>;
}

export interface CanvasLocateRequest {
  sourceId: string;
  snapshotId: string;
  nodeId: string;
  revision: number;
}

export interface SchemaCanvasProps {
  platform?: NodalStudioPlatform;
  runtimeKind?: RuntimeInfo["kind"];
  readOnlyPreview?: boolean;
  temporaryViewLabel?: string;
  temporaryViewKind?: "historical" | "discovery";
  interactionPaused?: boolean;
  snapshot: DatabaseSnapshot;
  query: string;
  changeSet?: SchemaChangeSet;
  ambiguousChanges?: number;
  modelTableChanges?: ReadonlyMap<string, ModelTableChange>;
  beforeSnapshot?: DatabaseSnapshot;
  onSelectTable: (table: TableDefinition | undefined, columnName?: string) => void;
  selectedTable?: TableDefinition;
  focusedColumn?: string;
  onVisibleTableCount?: (count: number | undefined) => void;
  locateRequest?: CanvasLocateRequest;
  onLocateComplete?: (request: CanvasLocateRequest) => void;
  navigationReady?: boolean;
  semantics?: SemanticBundle;
  savedView?: SavedView;
  layoutLoaded?: boolean;
  onOpenHistory?: () => void;
  latestSnapshotId?: string;
  refreshState?: "idle" | "refreshing" | "error";
  onApplyView?: (view: SavedView | undefined) => void;
  onSaveView?: (input: import("../platform/types").SaveViewInput) => Promise<SavedView>;
  onDeleteView?: (id: string) => Promise<void>;
  onSaveLayout?: (positions: Record<string, import("../platform/types").CanvasNodeLayout>, viewport?: import("../platform/types").CanvasLayout["viewport"]) => void | Promise<void>;
  canvasSettings: AppSettings["canvas"];
  layoutWorkerTimeoutMs?: number;
  highContrastRelations?: boolean;
  colorBlindPalette?: boolean;
  renderDegradeThreshold?: number;
  onPreviewRows?: (table: TableDefinition) => void;
  onOpenQuery?: (table: TableDefinition) => void;
  onOpenSqlQuery?: (sql: string, title?: string) => void;
  onValidateLogicalRelationship?: (input: {
    sourceId: string;
    source: RelationshipEndpoint;
    target: RelationshipEndpoint;
    relationshipId?: string;
  }) => Promise<RelationshipValidation>;
  onCreateLogicalRelationship?: (input: SaveLogicalRelationshipInput) => Promise<LogicalRelationship>;
  onUpdateLogicalRelationship?: (input: SaveLogicalRelationshipInput) => Promise<LogicalRelationship>;
  onDeleteLogicalRelationship?: (relationshipId: string, expectedVersion: number) => Promise<void>;
  onIgnoreRelationshipInference?: (relationshipKey: string) => Promise<void>;
  onRestoreRelationshipInference?: (relationshipKey: string) => Promise<void>;
  relationshipBatchApi?: import("../platform/relationship-batches").RelationshipBatchApi;
  onClearSearch?: () => void;
  onAddTablesToDomain?: (domainId: string, tableKeys: ObjectKey[]) => Promise<DomainGroup>;
  onAskAgent?: (tableKeys: readonly ObjectKey[]) => void;
}

export function SchemaCanvas(props: SchemaCanvasProps) {
  return (
    <CanvasSettingsProvider value={props.canvasSettings}>
      <ReactFlowProvider>
        <SchemaCanvasInner {...props} />
      </ReactFlowProvider>
    </CanvasSettingsProvider>
  );
}

function SchemaCanvasInner({
  platform = getPlatform(),
  runtimeKind,
  readOnlyPreview = false,
  temporaryViewLabel,
  temporaryViewKind,
  interactionPaused: pausedByOverlay = false,
  snapshot,
  query,
  changeSet,
  modelTableChanges,
  ambiguousChanges = 0,
  beforeSnapshot,
  onSelectTable,
  selectedTable,
  focusedColumn,
  onVisibleTableCount,
  locateRequest,
  onLocateComplete,
  navigationReady = true,
  semantics,
  savedView,
  layoutLoaded = true,
  onOpenHistory,
  latestSnapshotId,
  refreshState,
  onApplyView,
  onSaveView,
  onDeleteView,
  onSaveLayout: saveCurrentLayout,
  canvasSettings,
  layoutWorkerTimeoutMs = 15_000,
  highContrastRelations = false,
  colorBlindPalette = false,
  renderDegradeThreshold = 500,
  onPreviewRows,
  onOpenQuery,
  onOpenSqlQuery,
  onValidateLogicalRelationship,
  onCreateLogicalRelationship,
  onUpdateLogicalRelationship,
  onDeleteLogicalRelationship,
  onIgnoreRelationshipInference,
  onRestoreRelationshipInference,
  relationshipBatchApi,
  onClearSearch,
  onAddTablesToDomain,
  onAskAgent,
}: SchemaCanvasProps) {
  const { t: bt, locale } = useI18n();
  const workspaceVisible = useContext(WorkspaceVisibleContext);
  const interactionPaused = pausedByOverlay || !workspaceVisible;
  const eventBt = useEventTranslator(bt);
  const canvasId = useId();
  const crowsFootIdPrefix = `nodal-cf-${canvasId.replace(/[^A-Za-z0-9_-]/g, "")}`;
  const persistentViewId = savedView && !savedView.id.startsWith("domain:") ? savedView.id : null;
  const layoutCacheKey = JSON.stringify([snapshot.sourceId, persistentViewId]);
  const storedLayout = persistentViewId ? semantics?.viewLayouts?.find((layout) => layout.sourceId === snapshot.sourceId && layout.viewId === persistentViewId) : semantics?.layout?.sourceId === snapshot.sourceId && semantics.layout.viewId === null ? semantics.layout : undefined;
  const layoutFingerprint = `${JSON.stringify(snapshot.sourceId)}:${changeSet
    ? `comparison:${changeSet.id}:${beforeSnapshot?.fingerprint ?? "partial"}:${snapshot.fingerprint}`
    : snapshot.fingerprint}`;
  const [focusNodeId, setFocusNodeId] = useState<string>();
  const [previousViewId, setPreviousViewId] = useState(savedView?.id);
  if (previousViewId !== savedView?.id) {
    setPreviousViewId(savedView?.id);
    setFocusNodeId(undefined);
  }
  const locateKey = locateRequest?.sourceId === snapshot.sourceId && locateRequest.snapshotId === snapshot.id ? JSON.stringify(locateRequest) : undefined;
  const changeScope = JSON.stringify([snapshot.sourceId, snapshot.id, changeSet?.id, savedView?.id, query, focusNodeId, temporaryViewKind]);
  const [neighborhoodScope, setNeighborhoodScope] = useState<string>();
  const showingNeighbors = neighborhoodScope === changeScope;
  if (neighborhoodScope && !showingNeighbors) setNeighborhoodScope(undefined);
  const [previousLocate, setPreviousLocate] = useState<string>();
  if (locateKey && previousLocate !== locateKey) { setPreviousLocate(locateKey); setFocusNodeId(undefined); setNeighborhoodScope(undefined); }
  const [boxSelectMode, setBoxSelectMode] = useState(false);
  const [canvasLocked, setCanvasLocked] = useState(false);
  const spacePanMode = useKeyPress(interactionPaused ? null : "Space") && !interactionPaused;
  const appleKeyboard = usesAppleKeyboard();
  const controlPressed = useKeyPress(appleKeyboard || interactionPaused ? null : "Control", { preventDefault: false }) && !interactionPaused;
  const theme = useResolvedTheme();
  const { fitView, getNodes, getViewport, setViewport, zoomIn, zoomOut } = useReactFlow<TableNodeType, FieldEdge>();
  const flowStore = useStoreApi<TableNodeType, FieldEdge>();
  const nodesInitialized = useNodesInitialized();
  const handledLocate = useRef<string | undefined>(undefined);
  const flowRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [readyGraph, setReadyGraph] = useState<ReturnType<typeof buildSchemaGraph>>();
  const [exportRendering, setExportRendering] = useState(false);
  const exportSurface = useRef<DiagramExportSurfaceHandle>(null);
  const [inferredRelationshipOverride, setInferredRelationshipOverride] = useState<boolean>();
  const [physicalRelationshipOverride, setPhysicalRelationshipOverride] = useState<boolean>();
  const [showLogicalRelationships, setShowLogicalRelationships] = useState(true);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string>();
  const [showInvalidRelationships, setShowInvalidRelationships] = useState(false);
  const [relationshipDraft, setRelationshipDraft] = useState<RelationshipDraft>();
  const [relationshipPickSource, setRelationshipPickSource] = useState<RelationshipEndpoint>();
  const [relationshipPickExisting, setRelationshipPickExisting] = useState<LogicalRelationship>();
  const [relationshipRebindSourceSelection, setRelationshipRebindSourceSelection] = useState<LogicalRelationship>();
  const [showMiniMap, setShowMiniMap] = useState(true);
  const [relationshipManagerOpen, setRelationshipManagerOpen] = useState(false);
  const [relationshipReviewRequest, setRelationshipReviewRequest] = useState<{ revision: number; candidateKey?: string }>();
  function openInferenceReview(candidateKey?: string) {
    setSelectedEdgeId(undefined);
    setRelationshipReviewRequest((current) => ({ revision: (current?.revision ?? 0) + 1, candidateKey }));
    setRelationshipManagerOpen(true);
  }
  const [relationshipToDelete, setRelationshipToDelete] = useState<LogicalRelationship>();
  const [relationshipActionError, setRelationshipActionError] = useState("");
  const [connectionDragSource, setConnectionDragSource] = useState<RelationshipEndpoint>();
  const [selectedEdgeAnchor, setSelectedEdgeAnchor] = useState<{ edgeId: string; x: number; y: number }>();
  const [columnContextMenu, setColumnContextMenu] = useState<{ x: number; y: number; origin: HTMLElement; source: RelationshipEndpoint }>();
  const relationshipsEditable = runtimeKind === "desktop" && !readOnlyPreview && !changeSet && temporaryViewKind !== "historical"
    && (!latestSnapshotId || latestSnapshotId === snapshot.id)
    && Boolean(onValidateLogicalRelationship && onCreateLogicalRelationship);
  // A history preview can reuse the current snapshot id. Never rebind an open
  // edit, deletion or inference review to a different snapshot or write scope.
  const editScope = JSON.stringify([snapshot.sourceId, snapshot.id, relationshipsEditable]);
  const [relationshipScope, setRelationshipScope] = useState(editScope);
  if (relationshipScope !== editScope) {
    setRelationshipScope(editScope);
    setRelationshipManagerOpen(false);
    setRelationshipReviewRequest(undefined);
    setRelationshipDraft(undefined);
    setRelationshipPickSource(undefined);
    setRelationshipPickExisting(undefined);
    setRelationshipRebindSourceSelection(undefined);
    setRelationshipToDelete(undefined);
    setRelationshipActionError("");
    setConnectionDragSource(undefined);
    setColumnContextMenu(undefined);
    setSelectedEdgeId(undefined);
    setSelectedEdgeAnchor(undefined);
  }
  const fieldConnection = useFieldRowConnection({
    enabled: relationshipsEditable && !canvasLocked && !spacePanMode && !boxSelectMode && !exportRendering && !interactionPaused && !relationshipDraft && !relationshipPickSource && !relationshipRebindSourceSelection,
    scope: `${layoutFingerprint}:${changeScope}:${showingNeighbors}`,
    onStart: setConnectionDragSource,
    onComplete: (source, target) => setRelationshipDraft({ source, target, origin: "manual" }),
  });
  const showInferredRelationships =
    !readOnlyPreview && (inferredRelationshipOverride ?? canvasSettings.showInferredRelationships);
  const showPhysicalRelationships =
    physicalRelationshipOverride ?? canvasSettings.showDeclaredRelationships;
  // Loading change indicators alone must not relayout an existing workspace.
  const neighborhoodChanges = showingNeighbors ? modelTableChanges : undefined;
  const graph = useMemo(
    () => {
      const built = buildSchemaGraph(snapshot, {
        query,
        focusNodeId,
        changeNeighborhood: showingNeighbors ? { liveChanges: neighborhoodChanges } : undefined,
        changeSet,
        beforeSnapshot,
        rootNodeIds: savedView?.rootTableKeys.map((key) => tableNodeId(key.schema, key.name)),
        relationshipDepth: savedView?.relationshipDepth,
        annotations: semantics?.annotations,
        domainGroups: semantics?.domainGroups,
        includeInferredRelationships: showInferredRelationships,
        includePhysicalRelationships: showPhysicalRelationships,
        includeLogicalRelationships: showLogicalRelationships,
        includeInvalidLogicalRelationships: showInvalidRelationships,
        logicalRelationships: semantics?.logicalRelationships,
        ignoredRelationshipKeys: semantics?.ignoredRelationshipInferences.map((item) => item.relationshipKey),
        relationshipsEditable,
        showRelationshipLabels: canvasSettings.showRelationNames,
        edgeStyle: canvasSettings.edgeStyle,
        edgeNotation: canvasSettings.edgeNotation,
        markerIdPrefix: crowsFootIdPrefix,
        fieldLevelEdges: canvasSettings.fieldLevelEdges,
        showCardinality: canvasSettings.showCardinality,
        showReferentialActions: canvasSettings.showReferentialActions,
        relationshipHighlightDepth: canvasSettings.relationshipHighlightDepth,
        highContrastRelations,
        colorBlindPalette,
        maxInitialColumns: canvasSettings.maxInitialColumns,
        indexes: canvasSettings.indexes,
        showTableComments: canvasSettings.showTableComments,
      });
      return onOpenQuery && !readOnlyPreview ? {
        ...built,
        nodes: built.nodes.map((node) => ({ ...node, data: { ...node.data,
          onPreviewRows: onPreviewRows && node.data.changeStatus !== "deleted"
            ? () => onPreviewRows(node.data.inspectionTable ?? node.data.table) : undefined,
          onOpenQuery: node.data.changeStatus === "deleted" ? undefined : () => onOpenQuery(node.data.inspectionTable ?? node.data.table),
        } })),
      } : built;
    },
    [showingNeighbors, neighborhoodChanges, beforeSnapshot, canvasSettings.edgeNotation, canvasSettings.edgeStyle, canvasSettings.fieldLevelEdges, canvasSettings.indexes, canvasSettings.maxInitialColumns, canvasSettings.relationshipHighlightDepth, canvasSettings.showCardinality, canvasSettings.showReferentialActions, canvasSettings.showRelationNames, canvasSettings.showTableComments, changeSet, colorBlindPalette, crowsFootIdPrefix, focusNodeId, highContrastRelations, onPreviewRows, onOpenQuery, query, readOnlyPreview, relationshipsEditable, savedView, semantics?.annotations, semantics?.domainGroups, semantics?.logicalRelationships, semantics?.ignoredRelationshipInferences, showInferredRelationships, showInvalidRelationships, showLogicalRelationships, showPhysicalRelationships, snapshot],
  );
  // Export confirmation reflects the filtered graph, including saved views and
  // temporary neighborhoods. Viewport culling must not affect this number.
  useLayoutEffect(() => {
    onVisibleTableCount?.(graph.nodes.length);
    return () => onVisibleTableCount?.(undefined);
  }, [onVisibleTableCount, graph.nodes.length]);
  const changedTableCount = useMemo(() => {
    if (!changeSet && !modelTableChanges?.size) return 0;
    return graph.nodes.filter(({ data }) => data.changeStatus || modelTableChanges?.has(modelTableKey(data.table.key))).length;
  }, [changeSet, graph.nodes, modelTableChanges]);
  if (showingNeighbors && !changedTableCount) setNeighborhoodScope(undefined);
  const [nodes, setNodes] = useNodesState<TableNodeType>(graph.nodes);
  const latestNodes = useRef(nodes);
  const selectedNodeIds = useRef(new Set<string>());
  useLayoutEffect(() => {
    latestNodes.current = nodes;
    selectedNodeIds.current = new Set(nodes.filter((node) => node.selected).map((node) => node.id));
  }, [nodes]);
  const layoutReady = readyGraph === graph;
  useEffect(() => {
    if (interactionPaused || !locateRequest || locateRequest.sourceId !== snapshot.sourceId || locateRequest.snapshotId !== snapshot.id) return;
    const key = JSON.stringify(locateRequest);
    if (handledLocate.current === key) return;
    // A sidebar jump leaves an isolated relationship view before waiting for
    // the full graph's layout and measured node sizes, rather than racing it.
    if (focusNodeId) return;
    if (!navigationReady || !layoutReady || !nodesInitialized || query || savedView) return;
    const frame = window.requestAnimationFrame(() => {
      const target = getNodes().find((node) => node.id === locateRequest.nodeId);
      if (!target) return;
      handledLocate.current = key;
      setSelectedEdgeId(undefined);
      setNodes((current) => current.map((node) => ({ ...node, selected: node.id === target.id })));
      void fitView({ nodes: [target], duration: canvasDuration(300), padding: 0.25, minZoom: 0.1, maxZoom: 1 });
      onLocateComplete?.(locateRequest);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [interactionPaused, locateRequest, snapshot.sourceId, snapshot.id, focusNodeId, navigationReady, layoutReady, nodesInitialized, query, savedView, getNodes, setNodes, fitView, onLocateComplete]);
  const [edges, setEdges, onEdgesChange] = useEdgesState(graph.edges);
  const pendingGeometryCommit = useRef(false);
  const draggingRef = useRef(false);
  const lastAutoFitFingerprint = useRef<string | undefined>(undefined);
  const selectionScope = `${snapshot.sourceId}:${snapshot.id}:${changeSet?.id ?? "current"}`;
  const lastSelectionScope = useRef<string | undefined>(undefined);
  // Scope identity must never contain translated display text.
  const temporaryMode = showingNeighbors ? "change-neighborhood" : temporaryViewKind ?? (temporaryViewLabel ? "custom" : readOnlyPreview ? "ddl" : changeSet ? "comparison" : runtimeKind === "web" ? "web"
    : savedView && !persistentViewId ? "domain" : query ? "search" : focusNodeId ? "focus" : undefined);
  const temporaryReason = showingNeighbors ? bt("modelChanges.neighborhood") : temporaryViewLabel || (temporaryViewKind === "historical" ? bt("business.historicalSnapshot") : temporaryViewKind === "discovery" ? bt("businessExtra.discoveryTemporaryView") : readOnlyPreview ? bt("business.readOnlyDDLPreviewNoSourceWorkspaceOrDatabase") : changeSet ? bt("business.comparisonDiagram") : runtimeKind === "web" ? bt("business.sharedWebDiagram")
    : savedView && !persistentViewId ? bt("business.businessDomain") : query ? bt("business.searchResults") : focusNodeId ? bt("business.focusedDiagram") : undefined);
  const shareEdgeRendering = graph.edges.length >= SHARED_EDGE_THRESHOLD;
  const batchedExport = nodes.length >= 100 || shareEdgeRendering;
  const inPlaceExport = exportRendering && !batchedExport;
  const largeModel = nodes.length >= Math.min(canvasSettings.largeModelThreshold, renderDegradeThreshold);
  const canvasInteraction = useMemo(() => ({
    spacePanMode, canvasLocked, rowConnectionActive: fieldConnection.active, overviewEnabled: largeModel,
    exportRendering: inPlaceExport, layoutEditingDisabled: canvasLocked || inPlaceExport || !layoutReady || (!temporaryMode && !layoutLoaded),
  }), [spacePanMode, canvasLocked, fieldConnection.active, layoutReady, temporaryMode, layoutLoaded, largeModel, inPlaceExport]);
  const layoutScope = JSON.stringify([selectionScope, query, focusNodeId, savedView?.id, runtimeKind, layoutLoaded, readOnlyPreview, temporaryMode]);
  const historyScope = useMemo(() => JSON.stringify([layoutScope, graph.nodes.map((node) => node.id).sort()]), [layoutScope, graph.nodes]);
  const layoutHistory = useRef(new DiagramLayoutHistory());
  const viewportGestureScope = useRef<string | undefined>(undefined);
  useEffect(() => {
    const flow = flowRef.current;
    if (!flow || exportRendering || interactionPaused) return;
    const zoomOnWheel = (event: WheelEvent) => {
      // Pinch can send a Control-modified wheel event without a physical key press.
      const shortcut = appleKeyboard ? event.metaKey : event.ctrlKey && controlPressed;
      if (!shortcut || event.deltaY === 0 || (event.target instanceof Element && event.target.closest(".nowheel"))) return;
      event.preventDefault();
      event.stopPropagation();
      const { minZoom, maxZoom, transform: [, , zoom], userSelectionActive } = flowStore.getState();
      const zoomingIn = event.deltaY < 0;
      if (userSelectionActive || (zoomingIn ? zoom >= maxZoom : zoom <= minZoom)) return;
      viewportGestureScope.current = layoutScope;
      void (zoomingIn ? zoomIn() : zoomOut());
    };
    flow.addEventListener("wheel", zoomOnWheel, { capture: true, passive: false });
    return () => flow.removeEventListener("wheel", zoomOnWheel, true);
  }, [appleKeyboard, controlPressed, exportRendering, flowStore, interactionPaused, layoutScope, zoomIn, zoomOut]);
  const gesture = useRef<{ scope: string; before: LayoutFrame; label: string } | undefined>(undefined);
  const [historyActions, setHistoryActions] = useState<{ scope: string; undo?: string; redo?: string }>({ scope: historyScope });
  if (historyActions.scope !== historyScope) setHistoryActions({ scope: historyScope });
  useLayoutEffect(() => {
    layoutHistory.current.clear();
    gesture.current = undefined;
    pendingGeometryCommit.current = false;
    draggingRef.current = false;
  }, [historyScope]);
  const geometryGestureActive = nodes.some((node) => node.dragging || node.resizing);
  const layoutActionsDisabled = canvasInteraction.layoutEditingDisabled || geometryGestureActive || exportRendering;
  const currentLayoutScope = useRef(layoutScope);
  const previousLayoutScope = useRef<string | undefined>(undefined);
  const fullLayouts = useRef(new Map<string, ReturnType<typeof serializeCanvasLayout>>());
  const viewports = useRef(new Map<string, NonNullable<import("../platform/types").CanvasLayout["viewport"]>>());
  const layoutRevision = useRef(0);
  const saveRevision = useRef(0);
  const saveQueue = useRef(Promise.resolve());
  const [initialLayoutRetry, setInitialLayoutRetry] = useState(0);
  const [layoutFeedback, setLayoutFeedback] = useState<{ scope: string; state: OperationFeedbackState; retry?: "save" | "restore" | "auto" | "selected" | TableArrangement }>();
  useLayoutEffect(() => {
    currentLayoutScope.current = layoutScope;
    layoutRevision.current += 1;
    return () => { layoutRevision.current += 1; };
  }, [graph, layoutScope]);

  const saveLayout = useCallback((next: TableNodeType[], viewport?: import("../platform/types").CanvasLayout["viewport"]) => {
    if (temporaryMode || !layoutLoaded) return;
    // Only the complete current graph is allowed to replace the source's full layout.
    const ids = new Set(next.map((node) => node.id));
    if (next.length !== graph.nodes.length || !graph.nodes.every((node) => ids.has(node.id))) return;
    const positions = serializeCanvasLayout(next, fullLayouts.current.get(layoutCacheKey) ?? storedLayout?.positions);
    fullLayouts.current.set(layoutCacheKey, positions);
    if (viewport) viewports.current.set(layoutCacheKey, viewport);
    const savedViewport = viewport ?? viewports.current.get(layoutCacheKey) ?? storedLayout?.viewport;
    const revision = ++saveRevision.current;
    let cacheError: unknown;
    try { if (!saveCurrentLayout) persistLayout(persistentViewId ? layoutCacheKey : layoutFingerprint, next); } catch (reason) { cacheError = reason; }
    setLayoutFeedback({ scope: layoutScope, state: { phase: "running", summary: eventBt("business.savingLayout") } });
    // Serialize writes so an older drag/resize cannot finish after a newer arrangement.
    const job = saveQueue.current.then(async () => {
      if (saveCurrentLayout) await saveCurrentLayout(positions, savedViewport);
      else if (cacheError) throw cacheError instanceof Error ? cacheError : new Error(eventBt("business.browserLayoutStorageIsUnavailable"));
    });
    saveQueue.current = job.catch(() => {});
    void job.then(() => {
      if (currentLayoutScope.current === layoutScope && saveRevision.current === revision) {
        setLayoutFeedback({ scope: layoutScope, state: { phase: "success", summaryKey: saveCurrentLayout ? "business.savedOnThisDevice" : "business.savedInThisBrowser", summary: eventBt("business.tablesDetailDetail", { value0: eventBt(saveCurrentLayout ? "business.layoutSavedOnThisDevice" : "business.layoutSavedInThisBrowser"), value1: Object.keys(positions).length }) } });
      }
    }, (reason: unknown) => {
      if (currentLayoutScope.current === layoutScope && saveRevision.current === revision) {
        setLayoutFeedback({ scope: layoutScope, state: { phase: "error", summary: eventBt("business.layoutSaveFailedCurrentPositionsRemainVisible"), details: reason instanceof Error ? reason.message : String(reason) }, retry: "save" });
      }
    });
  }, [graph.nodes, layoutCacheKey, layoutFingerprint, persistentViewId, storedLayout?.positions, storedLayout?.viewport, layoutLoaded, layoutScope, saveCurrentLayout, temporaryMode, eventBt]);

  const recordLayout = useCallback((before: LayoutFrame, next: TableNodeType[], label: string) => {
    layoutHistory.current.record(before, captureLayoutFrame(next), label);
    setHistoryActions({ scope: historyScope, undo: layoutHistory.current.undoLabel, redo: layoutHistory.current.redoLabel });
  }, [historyScope]);
  const beginGeometryGesture = (label: string) => {
    if (!gesture.current) gesture.current = { scope: historyScope, before: captureLayoutFrame(latestNodes.current), label };
    else if (label === "Resize table") gesture.current.label = label;
    layoutRevision.current += 1;
  };
  const restoreLayoutEdit = useCallback((direction: "undo" | "redo") => {
    if (layoutActionsDisabled || draggingRef.current || gesture.current) return false;
    const restored = layoutHistory.current[direction](getNodes());
    setHistoryActions({ scope: historyScope, undo: layoutHistory.current.undoLabel, redo: layoutHistory.current.redoLabel });
    if (!restored) return false;
    layoutRevision.current += 1;
    setNodes(restored.nodes);
    setEdges(orientFieldEdges(graph.edges, restored.nodes));
    // A disabled undo/redo button can drop focus to the page body. Keep subsequent
    // shortcuts in the diagram, without stealing focus from a selected node.
    if (document.activeElement?.tagName === "BUTTON" && workspaceRef.current?.contains(document.activeElement)) {
      flowRef.current?.focus({ preventScroll: true });
    }
    if (temporaryMode) setLayoutFeedback({ scope: layoutScope, state: { phase: "success", summary: eventBt("business.forThisViewOnly", { value0: eventBt(direction === "undo" ? "businessExtra.undid" : "businessExtra.redid"), value1: translateUiLabel(restored.label, eventBt) }) } });
    else saveLayout(restored.nodes);
    return true;
  }, [getNodes, graph.edges, historyScope, layoutActionsDisabled, layoutScope, saveLayout, setEdges, setNodes, temporaryMode, eventBt]);
  useEffect(() => {
    if (interactionPaused) return;
    const onLayoutHistoryKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isKeyboardComposing(event) || event.altKey || !(event.metaKey || event.ctrlKey)) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="dialog"]')) return;
      // Leave other editors and inspectors' shortcuts alone. Diagram controls and nodes are in this main area.
      if (!workspaceRef.current?.contains(target)) return;
      const key = event.key.toLowerCase();
      const direction = key === "z" ? (event.shiftKey ? "redo" : "undo") : key === "y" && event.ctrlKey && !event.metaKey && !event.shiftKey ? "redo" : undefined;
      if (direction && restoreLayoutEdit(direction)) event.preventDefault();
    };
    window.addEventListener("keydown", onLayoutHistoryKey);
    return () => window.removeEventListener("keydown", onLayoutHistoryKey);
  }, [restoreLayoutEdit, interactionPaused]);

  const selectedTableNodeId = selectedTable
    ? tableNodeId(selectedTable.key.schema, selectedTable.key.name)
    : undefined;
  const selectedEdge = edges.find((edge) => edge.id === selectedEdgeId);
  const anchorFrame = useRef<number | undefined>(undefined);
  const updateEdgeAnchor = useCallback(() => {
    if (!selectedEdge || draggingRef.current || anchorFrame.current !== undefined) return;
    anchorFrame.current = window.requestAnimationFrame(() => {
      anchorFrame.current = undefined;
      const edgeElement = Array.from(flowRef.current?.querySelectorAll<SVGGElement>(".react-flow__edge") ?? []).find((element) => element.dataset.id === selectedEdge.id && element.querySelector(".react-flow__edge-path"));
      const edgePath = edgeElement?.querySelector<SVGPathElement>(".react-flow__edge-path");
      if (!edgePath) return;
      const bounds = edgePath.getBoundingClientRect();
      const x = bounds.left + bounds.width / 2;
      const y = bounds.top + bounds.height / 2;
      setSelectedEdgeAnchor((current) => current?.edgeId === selectedEdge.id && current.x === x && current.y === y
        ? current : { edgeId: selectedEdge.id, x, y });
    });
  }, [selectedEdge]);
  // Panning must not subscribe the entire canvas (and its menus) to every frame.
  useOnViewportChange({ onChange: updateEdgeAnchor });
  useLayoutEffect(() => {
    updateEdgeAnchor();
    return () => {
      if (anchorFrame.current !== undefined) window.cancelAnimationFrame(anchorFrame.current);
      anchorFrame.current = undefined;
    };
  }, [nodes, updateEdgeAnchor]);
  const displayedEdges = useMemo(() => edges.map((edge) => {
    if (!selectedEdge) return edge;
    const highlighted = edge.id === selectedEdge.id;
    const originalStroke = typeof edge.style?.stroke === "string" ? edge.style.stroke : "var(--ds-relation-physical)";
    return {
      ...edge,
      zIndex: highlighted ? 30 : 0,
      style: {
        ...edge.style,
        stroke: highlighted ? originalStroke : "var(--ds-relation-muted)",
        strokeWidth: highlighted ? Math.max(Number(edge.style?.strokeWidth ?? 1.8), 3.4) : 1.15,
        opacity: highlighted ? 1 : 0.18,
      },
      markerStart: typeof edge.markerStart === "string" && !highlighted
        ? muteCrowsFootMarkerId(edge.markerStart)
        : edge.markerStart,
      markerEnd: typeof edge.markerEnd === "object" ? {
        ...edge.markerEnd,
        color: highlighted ? originalStroke : "var(--ds-relation-muted)",
      } : typeof edge.markerEnd === "string" && !highlighted
        ? muteCrowsFootMarkerId(edge.markerEnd)
        : edge.markerEnd,
      labelStyle: { ...edge.labelStyle, opacity: highlighted ? 1 : 0.12 },
      labelBgStyle: { ...edge.labelBgStyle, fillOpacity: highlighted ? 0.94 : 0.08 },
    };
  }), [edges, selectedEdge]);
  const movingNodeKey = JSON.stringify(nodes.filter((node) => node.dragging || node.resizing).map((node) => node.id).sort());
  const denseModel = graph.nodes.length >= 500 && graph.edges.length >= 1000;
  const denseGesture = denseModel && movingNodeKey !== "[]" && !exportRendering;
  const [lastGesture, setLastGesture] = useState({ graph, key: "[]" });
  if (lastGesture.graph !== graph || (denseGesture && lastGesture.key !== movingNodeKey)) setLastGesture({ graph, key: denseGesture ? movingNodeKey : "[]" });
  const gestureEdges = useMemo(() => {
    if (!denseModel) return displayedEdges;
    const ids = new Set(JSON.parse(denseGesture ? movingNodeKey : lastGesture.key) as string[]);
    return denseGesture ? presentEdgesDuringDrag(displayedEdges, ids) : prioritiseMovingEdges(displayedEdges, ids);
  }, [denseGesture, denseModel, displayedEdges, lastGesture.key, movingNodeKey]);
  const edgePresentation = useMemo(() => ({ graph, denseGesture }), [graph, denseGesture]);
  const { renderedEdges, pending: edgesRendering } = useProgressiveEdges(gestureEdges, edgePresentation, denseModel, layoutReady, denseGesture, !denseGesture && lastGesture.graph === graph && lastGesture.key !== "[]");
  const projectFlowEdges = useMemo(() => {
    const cache = new WeakMap<FieldEdge, FieldEdge>();
    return (edges: FieldEdge[]) => edges.map((edge) => {
      let projected = cache.get(edge);
      if (!projected) {
        projected = { ...edge, className: [edge.className, "diagram-edge-proxy"].filter(Boolean).join(" "), focusable: false, domAttributes: { ...edge.domAttributes, "aria-hidden": true as const } };
        cache.set(edge, projected);
      }
      return projected;
    });
  }, []);
  const localizeEdges = useMemo(() => {
    const cache = new WeakMap<FieldEdge, FieldEdge>();
    return (edges: FieldEdge[]) => edges.map((edge) => {
      if (edge.ariaLabel !== undefined) return edge;
      let localized = cache.get(edge);
      if (!localized) {
        localized = { ...edge, ariaLabel: bt("business.edgeFromTo", { value0: edge.source, value1: edge.target }) };
        cache.set(edge, localized);
      }
      return localized;
    });
  }, [bt]);
  const flowEdges = useMemo(() => shareEdgeRendering ? projectFlowEdges(renderedEdges) : localizeEdges(renderedEdges), [shareEdgeRendering, renderedEdges, projectFlowEdges, localizeEdges]);
  const activateSharedEdge = useCallback((event: EdgeActivationEvent, id: string, edit: boolean) => {
    const edge = edges.find((candidate) => candidate.id === id);
    if (!edge) return;
    event.preventDefault(); event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    onSelectTable(undefined);
    setNodes((current) => current.map((node) => node.selected ? { ...node, selected: false } : node));
    setEdges((current) => current.map((candidate) => Boolean(candidate.selected) === (candidate.id === id) ? candidate : { ...candidate, selected: candidate.id === id }));
    setSelectedEdgeId(id);
    setSelectedEdgeAnchor({ edgeId: id, x: "clientX" in event ? event.clientX : rect.left + rect.width / 2, y: "clientY" in event ? event.clientY : rect.top + rect.height / 2 });
    if (edit && relationshipsEditable && edge.data?.relationshipKind === "logical") {
      const relationship = semantics?.logicalRelationships.find((item) => item.id === edge.data?.relationshipId);
      if (relationship) setRelationshipDraft({ source: relationship.source, target: relationship.target, relationship });
    }
  }, [edges, onSelectTable, relationshipsEditable, semantics?.logicalRelationships, setEdges, setNodes]);
  const clearSharedEdge = useCallback(() => {
    setSelectedEdgeId(undefined);
    setEdges((current) => current.map((edge) => edge.selected ? { ...edge, selected: false } : edge));
  }, [setEdges]);

  const activeRelationshipSource = relationshipPickSource ?? connectionDragSource;
  const presentNodes = useMemo(() => {
    // Hoisted out of the map: this lookup does not vary per node.
    const sourceNode = activeRelationshipSource
      ? graph.nodes.find((candidate) => candidate.id === tableNodeId(activeRelationshipSource.schema, activeRelationshipSource.table))
      : undefined;
    const sourceColumn = sourceNode?.data.table.columns.find((column) => column.name === activeRelationshipSource?.columns[0]);
    const flags = new Map(graph.nodes.map((node) => {
      const isSource = node.id === selectedEdge?.source;
      const isTarget = node.id === selectedEdge?.target;
      const relationshipConnectTargets = sourceColumn && activeRelationshipSource
        ? Object.fromEntries(node.data.table.columns.map((column) => {
            const sameField = node.data.schema === activeRelationshipSource.schema
              && node.data.table.key.name === activeRelationshipSource.table
              && column.name === activeRelationshipSource.columns[0];
            const compatible = column.typeName === sourceColumn.typeName && column.typeSchema === sourceColumn.typeSchema;
            return [column.name, sameField ? "invalid" : compatible ? "valid" : "warning"];
          })) as Record<string, "valid" | "warning" | "invalid">
        : undefined;
      const inspectorFocused = node.id === selectedTableNodeId ? true : undefined;
      const relationshipHighlighted = selectedEdge && (isSource || isTarget) ? true : undefined;
      const relationshipColumn = selectedEdge
        ? isSource
          ? selectedEdge.data?.sourceColumn
          : isTarget
            ? selectedEdge.data?.targetColumn
            : undefined
        : undefined;
      const modelChangeStatus = modelTableChanges?.get(modelTableKey(node.data.table.key))?.status;
      return [node.id, { inspectorFocused, focusedColumn: inspectorFocused ? focusedColumn : undefined, relationshipHighlighted, relationshipColumn, relationshipConnectTargets, modelChangeStatus }] as const;
    }));
    const cache = new WeakMap<TableNodeType["data"], TableNodeType["data"]>();
    return (current: TableNodeType[]) => current.map((node) => {
      const overlay = flags.get(node.id);
      if (!overlay || Object.entries(overlay).every(([key, value]) => node.data[key] === value)) return node;
      let data = cache.get(node.data);
      if (!data) { data = { ...node.data, ...overlay }; cache.set(node.data, data); }
      return { ...node, data };
    });
  }, [activeRelationshipSource, graph.nodes, modelTableChanges, selectedEdge, selectedTableNodeId, focusedColumn]);
  const displayedNodes = useMemo(() => presentNodes(nodes), [presentNodes, nodes]);

  const endpointFromHandle = useCallback((nodeId: string | null | undefined, handleId: string | null | undefined): RelationshipEndpoint | undefined => {
    return relationshipEndpointFromHandle(graph.nodes, nodeId, handleId);
  }, [graph.nodes]);

  const connectionEndpoint = useCallback((connection: Connection | FieldEdge, side: "source" | "target") => endpointFromHandle(
    side === "source" ? connection.source : connection.target,
    side === "source" ? connection.sourceHandle : connection.targetHandle,
  ), [endpointFromHandle]);

  const isValidRelationshipConnection = useCallback((connection: Connection | FieldEdge) => {
    const source = connectionEndpoint(connection, "source");
    const target = connectionEndpoint(connection, "target");
    if (!source || !target) return false;
    return !sameRelationshipEndpoint(source, target);
  }, [connectionEndpoint]);

  const saveRelationshipDraft = useCallback(async (input: SaveLogicalRelationshipInput) => {
    if (input.id) {
      if (!onUpdateLogicalRelationship) throw new Error(eventBt("business.logicalRelationshipEditingIsUnavailable"));
      await onUpdateLogicalRelationship(input);
    } else {
      if (!onCreateLogicalRelationship) throw new Error(eventBt("business.logicalRelationshipCreationIsUnavailable"));
      await onCreateLogicalRelationship(input);
    }
    setRelationshipDraft(undefined);
    setRelationshipPickSource(undefined);
    setRelationshipPickExisting(undefined);
  }, [onCreateLogicalRelationship, onUpdateLogicalRelationship, eventBt]);

  const selectedLogicalRelationship = selectedEdge?.data?.relationshipKind === "logical"
    ? semantics?.logicalRelationships.find((relationship) => relationship.id === selectedEdge.data?.relationshipId)
    : undefined;

  const startEditingSelectedRelationship = useCallback(() => {
    if (!selectedLogicalRelationship) return;
    setRelationshipDraft({
      source: selectedLogicalRelationship.source,
      target: selectedLogicalRelationship.target,
      relationship: selectedLogicalRelationship,
    });
  }, [selectedLogicalRelationship]);

  const reportRelationshipError = useCallback((reason: unknown) => {
    setRelationshipActionError(reason instanceof Error ? reason.message : String(reason));
  }, []);

  const requestRelationshipDeletion = useCallback((relationship: LogicalRelationship) => {
    if (!relationshipsEditable || !onDeleteLogicalRelationship || relationship.sourceId !== snapshot.sourceId) return;
    setRelationshipActionError("");
    setRelationshipToDelete(relationship);
  }, [onDeleteLogicalRelationship, relationshipsEditable, snapshot.sourceId]);

  const deleteSelectedLogicalRelationship = useCallback(() => {
    if (selectedLogicalRelationship) requestRelationshipDeletion(selectedLogicalRelationship);
  }, [requestRelationshipDeletion, selectedLogicalRelationship]);

  const chooseRelationshipTarget = useCallback((target: RelationshipEndpoint) => {
    if (!relationshipPickSource) return;
    setRelationshipDraft({
      source: relationshipPickSource,
      target,
      relationship: relationshipPickExisting,
      origin: relationshipPickExisting ? undefined : "manual",
    });
    setRelationshipPickSource(undefined);
    setRelationshipPickExisting(undefined);
  }, [relationshipPickExisting, relationshipPickSource]);

  useEffect(() => {
    if (interactionPaused) return;
    const clearRelationship = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !isKeyboardComposing(event)) {
        setSelectedEdgeId(undefined);
        setRelationshipDraft(undefined);
        setRelationshipPickSource(undefined);
        setRelationshipPickExisting(undefined);
        setRelationshipRebindSourceSelection(undefined);
        setRelationshipManagerOpen(false);
        setColumnContextMenu(undefined);
      }
    };
    window.addEventListener("keydown", clearRelationship);
    return () => window.removeEventListener("keydown", clearRelationship);
  }, [interactionPaused]);

  useEffect(() => {
    if (interactionPaused) return;
    const deleteSelectedRelationship = (event: KeyboardEvent) => {
      if (event.defaultPrevented || relationshipToDelete || relationshipDraft || relationshipManagerOpen) return;
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      const target = event.target;
      if (isKeyboardComposing(event) || document.querySelector("dialog[open], [aria-modal='true']")) return;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="dialog"]')) return;
      if (!relationshipsEditable || !selectedLogicalRelationship) return;
      event.preventDefault();
      deleteSelectedLogicalRelationship();
    };
    window.addEventListener("keydown", deleteSelectedRelationship);
    return () => window.removeEventListener("keydown", deleteSelectedRelationship);
  }, [deleteSelectedLogicalRelationship, relationshipsEditable, selectedLogicalRelationship, interactionPaused, relationshipToDelete, relationshipDraft, relationshipManagerOpen]);

  useEffect(() => {
    if (!temporaryMode && !layoutLoaded) {
      if (lastSelectionScope.current !== selectionScope) setNodes(graph.nodes);
      lastSelectionScope.current = selectionScope;
      return;
    }
    let active = true;
    let firstFitFrame = 0;
    let secondFitFrame = 0;
    const shouldAutoFit = lastAutoFitFingerprint.current !== layoutFingerprint || previousLayoutScope.current !== layoutScope;
    const sameLayoutScope = previousLayoutScope.current === layoutScope;
    previousLayoutScope.current = layoutScope;
    const preserveSelection = lastSelectionScope.current === selectionScope;
    lastSelectionScope.current = selectionScope;
    const withSelection = (next: TableNodeType[]) => retainTableSelection(next, getNodes());
    const fitLayoutedGraph = () => {
      firstFitFrame = window.requestAnimationFrame(() => {
        secondFitFrame = window.requestAnimationFrame(() => {
          if (active) {
            setReadyGraph(graph);
            if (shouldAutoFit) {
              lastAutoFitFingerprint.current = layoutFingerprint;
              const viewport = !temporaryMode ? viewports.current.get(layoutCacheKey) ?? storedLayout?.viewport : undefined;
              if (viewport) void setViewport(viewport, { duration: 0 });
              else void fitView({ duration: graph.nodes.length >= 500 ? 0 : canvasDuration(300), padding: canvasFitPadding(workspaceRef.current), maxZoom: 1 });
            }
          }
        });
      });
    };
    const liveNodes = sameLayoutScope && !shouldAutoFit
      ? applyStoredPositions(graph.nodes, serializeCanvasLayout(getNodes()))
      : null;
    if (liveNodes) {
      setNodes(withSelection(liveNodes));
      setEdges(orientFieldEdges(graph.edges, liveNodes));
      fitLayoutedGraph();
      return () => {
        active = false;
        if (firstFitFrame) window.cancelAnimationFrame(firstFitFrame);
        if (secondFitFrame) window.cancelAnimationFrame(secondFitFrame);
      };
    }
    const positions = fullLayouts.current.get(layoutCacheKey) ?? storedLayout?.positions;
    const saved = !temporaryMode
      ? (applyStoredPositions(graph.nodes, positions) ?? (!saveCurrentLayout ? restoreLayout(persistentViewId ? layoutCacheKey : layoutFingerprint, graph.nodes) : null))
      : null;
    // Even an incomplete layout can still supply valid fixed positions when
    // new tables appear. Temporary views inherit fixed cards, then edit locally.
    const fullFingerprint = `${JSON.stringify(snapshot.sourceId)}:${snapshot.fingerprint}`;
    const fullPositions = fullLayouts.current.get(layoutCacheKey) ?? storedLayout?.positions ?? (semantics?.layout?.sourceId === snapshot.sourceId ? semantics.layout.positions : undefined);
    const positionedNodes = saved ?? graph.nodes.map((node) => {
      const stored = applyStoredPositions([node], fullPositions) ?? (!readOnlyPreview && runtimeKind !== "web" ? restoreLayout(fullFingerprint, [node]) : null);
      return stored && (!temporaryMode || stored[0].data.layoutPinned) ? stored[0] : node;
    });
    setNodes(preserveSelection ? withSelection(positionedNodes) : retainTableSelection(positionedNodes, []));
    setEdges(orientFieldEdges(graph.edges, positionedNodes));
    if (saved) {
      fitLayoutedGraph();
    } else {
      const layout = temporaryMode || !positions ? layoutSchemaGraph(positionedNodes, graph.edges, { direction: canvasSettings.layoutDirection, nodeSpacing: canvasSettings.nodeSpacing, layerSpacing: canvasSettings.layerSpacing, edgeSpacing: canvasSettings.edgeSpacing, timeoutMs: layoutWorkerTimeoutMs }) : restoreOrExtendLayout(graph.nodes, graph.edges, positions, { direction: canvasSettings.layoutDirection, nodeSpacing: canvasSettings.nodeSpacing, layerSpacing: canvasSettings.layerSpacing, edgeSpacing: canvasSettings.edgeSpacing, timeoutMs: layoutWorkerTimeoutMs });
      void layout.then((layoutedNodes) => {
          if (active) {
            setNodes(withSelection(layoutedNodes));
            setEdges(orientFieldEdges(graph.edges, layoutedNodes));
            saveLayout(layoutedNodes);
            fitLayoutedGraph();
          }
        })
        .catch((reason: unknown) => {
          // Keep restored positions even if arranging newly discovered nodes fails.
          if (active) {
            setLayoutFeedback({ scope: layoutScope, state: { phase: "error", summary: eventBt("business.unableToArrangeThisModelExistingPositionsArePreserved"), details: reason instanceof Error ? reason.message : String(reason) }, retry: "restore" });
            fitLayoutedGraph();
          }
        });
    }
    return () => {
      active = false;
      if (firstFitFrame) window.cancelAnimationFrame(firstFitFrame);
      if (secondFitFrame) window.cancelAnimationFrame(secondFitFrame);
    };
  }, [canvasSettings.edgeSpacing, canvasSettings.layerSpacing, canvasSettings.layoutDirection, canvasSettings.nodeSpacing, fitView, getNodes, graph, layoutWorkerTimeoutMs, semantics?.layout?.positions, semantics?.layout?.sourceId, snapshot.sourceId, snapshot.fingerprint, setEdges, setNodes, initialLayoutRetry, layoutFingerprint, layoutCacheKey, persistentViewId, storedLayout, setViewport, layoutLoaded, saveCurrentLayout, selectionScope, layoutScope, temporaryMode, saveLayout, runtimeKind, readOnlyPreview, eventBt]);

  useEffect(() => {
    if (!pendingGeometryCommit.current) return;
    pendingGeometryCommit.current = false;
    const edit = gesture.current;
    gesture.current = undefined;
    if (edit?.scope !== historyScope) return;
    recordLayout(edit.before, nodes, edit.label);
    setEdges((current) => orientFieldEdges(current, nodes));
    saveLayout(nodes, getViewport());
  }, [historyScope, nodes, recordLayout, saveLayout, setEdges, getViewport]);

  const autoLayoutTables = useCallback((selectedOnly: boolean) => {
    if (layoutActionsDisabled || draggingRef.current || gesture.current) return;
    const current = getNodes();
    if (!current.some((node) => !node.data.layoutPinned && (!selectedOnly || node.selected))) return;
    const revision = ++layoutRevision.current;
    const before = captureLayoutFrame(current);
    const label = selectedOnly ? "Auto layout selected" : "Auto layout";
    setLayoutFeedback({ scope: layoutScope, state: { phase: "running", summary: `${translateUiLabel(label, eventBt)}…` } });
    const runLayout = selectedOnly ? layoutSelectedSchemaGraph : layoutSchemaGraph;
    void runLayout(current, graph.edges, { direction: canvasSettings.layoutDirection, nodeSpacing: canvasSettings.nodeSpacing, layerSpacing: canvasSettings.layerSpacing, edgeSpacing: canvasSettings.edgeSpacing, timeoutMs: layoutWorkerTimeoutMs }).then((layoutedNodes) => {
      if (currentLayoutScope.current !== layoutScope || revision !== layoutRevision.current) return;
      // Selection may change while the worker is busy; retain current UI state.
      const positions = new Map(layoutedNodes.map((node) => [node.id, node.position]));
      const next = getNodes().map((node) => ({ ...node, position: positions.get(node.id) ?? node.position }));
      recordLayout(before, next, label);
      setNodes(next);
      setEdges(orientFieldEdges(graph.edges, next));
      if (temporaryMode) setLayoutFeedback({ scope: layoutScope, state: { phase: "success", summary: eventBt("business.appliedForThisViewOnlyTablesArranged", { value0: translateUiLabel(label, eventBt), value1: selectedOnly ? current.filter((node) => node.selected && !node.data.layoutPinned).length : current.filter((node) => !node.data.layoutPinned).length }) } });
      else saveLayout(next);
      if (!selectedOnly) window.requestAnimationFrame(() => {
        if (currentLayoutScope.current === layoutScope && revision === layoutRevision.current) void fitView({ duration: graph.nodes.length >= 500 ? 0 : canvasDuration(300), padding: canvasFitPadding(workspaceRef.current), maxZoom: 1 });
      });
    }).catch((reason: unknown) => {
      if (currentLayoutScope.current === layoutScope && revision === layoutRevision.current) setLayoutFeedback({ scope: layoutScope, state: { phase: "error", summary: eventBt("business.failedCurrentPositionsRemainVisible", { value0: label }), details: reason instanceof Error ? reason.message : String(reason) }, retry: selectedOnly ? "selected" : "auto" });
    });
  }, [canvasSettings, fitView, getNodes, graph.edges, graph.nodes.length, layoutActionsDisabled, layoutScope, layoutWorkerTimeoutMs, recordLayout, saveLayout, setEdges, setNodes, temporaryMode, eventBt]);

  useEffect(() => {
    if (interactionPaused) return;
    function fitCanvas() {
      void fitView({ duration: canvasDuration(250), padding: canvasFitPadding(workspaceRef.current) });
    }
    function relayoutCanvas() { autoLayoutTables(false); }
    function focusSelectedTable() {
      if (selectedTable) setFocusNodeId(tableNodeId(selectedTable.key.schema, selectedTable.key.name));
    }
    function viewAllTables() {
      setSelectedEdgeId(undefined);
      setNodes((current) => current.map((node) => node.selected ? { ...node, selected: false } : node));
      onSelectTable(undefined);
      if (focusNodeId || showingNeighbors) {
        setFocusNodeId(undefined);
        setNeighborhoodScope(undefined);
      } else {
        void fitView({ duration: graph.nodes.length >= 500 ? 0 : canvasDuration(300), padding: canvasFitPadding(workspaceRef.current), maxZoom: 1 });
      }
    }
    window.addEventListener("nodalstudio:fit-canvas", fitCanvas);
    window.addEventListener("nodalstudio:relayout-canvas", relayoutCanvas);
    window.addEventListener("nodalstudio:focus-selected-table", focusSelectedTable);
    window.addEventListener("nodalstudio:view-all-tables", viewAllTables);
    return () => {
      window.removeEventListener("nodalstudio:fit-canvas", fitCanvas);
      window.removeEventListener("nodalstudio:relayout-canvas", relayoutCanvas);
      window.removeEventListener("nodalstudio:focus-selected-table", focusSelectedTable);
      window.removeEventListener("nodalstudio:view-all-tables", viewAllTables);
    };
  }, [autoLayoutTables, fitView, focusNodeId, showingNeighbors, graph.nodes.length, nodes, onSelectTable, selectedTable, setNodes, interactionPaused]);

  const finishNodeDrag = useCallback(() => {
    draggingRef.current = false;
    // React Flow can still expose the previous dragging flag in its stop callback.
    const movedNodes = getNodes().map((node) => node.dragging ? { ...node, dragging: false } : node);
    setNodes(movedNodes);
    setEdges((current) => orientFieldEdges(current, movedNodes));
    layoutRevision.current += 1;
    const edit = gesture.current;
    gesture.current = undefined;
    pendingGeometryCommit.current = false;
    if (edit?.scope === historyScope) recordLayout(edit.before, movedNodes, edit.label);
    saveLayout(movedNodes);
  }, [getNodes, historyScope, recordLayout, saveLayout, setEdges, setNodes]);
  const arrangeSelectedTables = (action: TableArrangement) => {
    if (layoutActionsDisabled || draggingRef.current || gesture.current) return;
    try {
      const current = getNodes();
      const arranged = arrangeTables(current, action);
      if (arranged === current) return;
      layoutRevision.current += 1;
      recordLayout(captureLayoutFrame(current), arranged, tableArrangementLabels[action]);
      setNodes(arranged);
      setEdges(orientFieldEdges(graph.edges, arranged));
      if (temporaryMode) setLayoutFeedback({ scope: layoutScope, state: { phase: "success", summary: bt("business.layoutAdjustedForThisViewOnly") } });
      else saveLayout(arranged);
    } catch (reason) {
      saveRevision.current += 1;
      setLayoutFeedback({ scope: layoutScope, state: { phase: "error", summary: bt("business.unableToArrangeTables"), details: reason instanceof Error ? reason.message : String(reason) }, retry: action });
    }
  };
  const fixSelectedTables = (pinned: boolean) => {
    if (layoutActionsDisabled || draggingRef.current || gesture.current) return;
    const current = getNodes();
    const next = pinSelectedTables(current, pinned);
    if (next.every((node, index) => node === current[index])) return;
    layoutRevision.current += 1;
    recordLayout(captureLayoutFrame(current), next, pinned ? "Fix table positions" : "Unlock table positions");
    // Fix/unlock disables the button just used; keep layout shortcuts available.
    if (document.activeElement?.tagName === "BUTTON" && workspaceRef.current?.contains(document.activeElement)) flowRef.current?.focus({ preventScroll: true });
    setNodes(next);
    if (temporaryMode) setLayoutFeedback({ scope: layoutScope, state: { phase: "success", summary: bt("business.fixedStatesAdjustedForThisViewOnly") } });
    else saveLayout(next);
  };
  const visibleNodeIds = new Set(graph.nodes.map((node) => node.id));
  const selectedNodes = nodes.filter((node) => node.selected && visibleNodeIds.has(node.id));
  const selectedTableKeys = selectedCurrentTableKeys(selectedNodes, snapshot);

  const layoutActions = (part: "history" | "selection" | "status") => <DiagramLayoutActions part={part} selectedCount={selectedNodes.length}
          pinnedCount={selectedNodes.filter((node) => node.data.layoutPinned).length} movableCount={selectedNodes.filter((node) => !node.data.layoutPinned).length}
          onPin={() => fixSelectedTables(true)} onUnpin={() => fixSelectedTables(false)} onAutoLayoutSelected={() => autoLayoutTables(true)} disabled={layoutActionsDisabled} waitingForLayout={!temporaryMode && !layoutLoaded}
          undoLabel={historyActions.scope === historyScope ? historyActions.undo : undefined} redoLabel={historyActions.scope === historyScope ? historyActions.redo : undefined}
          onUndo={() => restoreLayoutEdit("undo")} onRedo={() => restoreLayoutEdit("redo")}
          temporaryReason={temporaryReason} feedback={layoutFeedback?.scope === layoutScope ? layoutFeedback.state : undefined}
          onArrange={arrangeSelectedTables} retryLabel={layoutFeedback?.retry === "save" ? bt("business.retryLayoutSave") : bt("business.retryArrangement")}
          onRetry={layoutFeedback?.scope === layoutScope && layoutFeedback.retry ? () => {
            if (layoutFeedback.retry === "save") saveLayout(getNodes(), getViewport());
            else if (layoutFeedback.retry === "restore") { previousLayoutScope.current = undefined; setLayoutFeedback(undefined); setInitialLayoutRetry((value) => value + 1); }
            else if (layoutFeedback.retry === "auto" || layoutFeedback.retry === "selected") autoLayoutTables(layoutFeedback.retry === "selected");
            else if (layoutFeedback.retry) arrangeSelectedTables(layoutFeedback.retry);
          } : undefined} />;
  const boxSelecting = boxSelectMode && !canvasLocked && !spacePanMode && !activeRelationshipSource && !relationshipRebindSourceSelection;
  const renderCanvasToolbar = () => <CanvasToolbar key={selectionScope}
        minimapVisible={showMiniMap} onToggleMinimap={() => setShowMiniMap((value) => !value)}
        selectedCount={selectedNodes.length}
        boxSelection={{ active: boxSelectMode && !canvasLocked, disabled: !layoutReady || canvasLocked, onToggle: () => setBoxSelectMode((value) => !value) }}
        selectionActions={selectedNodes.length ? <>
      <DiagramSelectionActions inline key={selectionScope} snapshot={snapshot} selectedCount={selectedNodes.length} selectedTableKeys={selectedTableKeys}
        domainGroups={semantics?.domainGroups ?? emptyDomainGroups} disabled={!layoutReady || exportRendering}
        readOnlyReason={readOnlyPreview ? bt("business.dDLPreviewsCannotEditBusinessSemanticsOrBecomeDatabase") : changeSet ? bt("business.comparisonDiagramsAreReadOnlyOpenDatabaseToEdit") : runtimeKind === "web" ? bt("business.sharedDiagramsAreReadOnly") : temporaryViewKind || temporaryViewLabel ? bt("business.temporaryDiagramsCannotEditBusinessDomains") : undefined}
        onAddTablesToDomain={readOnlyPreview || changeSet || runtimeKind === "web" || temporaryViewKind || temporaryViewLabel ? undefined : onAddTablesToDomain}
        layoutActions={layoutActions("selection")}
        onAskAgent={onAskAgent && selectedTableKeys.length > 0 ? () => onAskAgent(selectedTableKeys) : undefined}
        onClear={() => setNodes((current) => current.map((node) => node.selected ? { ...node, selected: false } : node))} />
    </> : undefined}
        navigationControls={<div inert={exportRendering}><CanvasNavigationControls locked={canvasLocked} onToggleLock={() => setCanvasLocked((value) => !value)} /></div>}
        tableCount={nodes.length}
        comparisonLabel={changeSet ? beforeSnapshot ? bt("business.beforeAfter") : bt("business.after") : undefined}
        disabled={exportRendering}
        layoutDisabled={layoutActionsDisabled || edgesRendering || nodes.every((node) => node.data.layoutPinned)}
        onViewAll={() => window.dispatchEvent(new Event("nodalstudio:view-all-tables"))}
        onAutoLayout={() => autoLayoutTables(false)}
        onManageRelationships={relationshipsEditable ? () => setRelationshipManagerOpen(true) : undefined}
        onReviewInferences={relationshipsEditable && onIgnoreRelationshipInference && onRestoreRelationshipInference ? () => openInferenceReview() : undefined}
        status={denseGesture ? bt("business.movingTablesShowingConnectedRelationships") : edgesRendering && layoutReady ? bt("business.drawingRelationships") : undefined}
        filters={[
          { id: "physical", label: readOnlyPreview ? bt("business.declaredForeignKeys") : bt("business.physicalRelationships"), count: graph.physicalRelationshipCount, description: changeSet ? bt("business.declaredConstraintsBeforeAndAfterVersions") : bt("business.foreignKeysDeclaredInTheDatabase"), checked: showPhysicalRelationships, onChange: () => setPhysicalRelationshipOverride(!showPhysicalRelationships) },
          { id: "logical", label: bt("business.logicalRelationships"), count: graph.logicalRelationshipCount, description: bt("business.relationshipsDefinedInYourModel"), checked: showLogicalRelationships, onChange: () => setShowLogicalRelationships((value) => !value) },
          ...(graph.inferredRelationshipCount > 0 ? [{ id: "inferred", label: bt("business.inferredRelationships"), count: graph.inferredRelationshipCount, description: bt("business.namingSuggestionsNotDatabaseConstraints"), checked: showInferredRelationships, onChange: () => setInferredRelationshipOverride(!showInferredRelationships) }] : []),
          ...(semantics?.logicalRelationships.some((relationship) => relationship.status !== "active") ? [{ id: "inactive", label: bt("business.includeInactive"), description: bt("business.disabledConflictedOrMissingEndpoints"), checked: showInvalidRelationships, onChange: () => setShowInvalidRelationships((value) => !value) }] : []),
        ]}
        context={selectedEdge || query || focusNodeId ? <>
          {selectedEdge ? <><span className="selected-relation-summary" title={`${selectedEdge.source}.${selectedEdge.data?.sourceColumn} → ${selectedEdge.target}.${selectedEdge.data?.targetColumn}`}>{selectedEdge.data?.constraintName ?? selectedEdge.data?.relationshipKind}: {selectedEdge.source}.{selectedEdge.data?.sourceColumn} → {selectedEdge.target}.{selectedEdge.data?.targetColumn}</span><button type="button" onClick={() => setSelectedEdgeId(undefined)}>{bt("business.clearRelation")}</button></> : null}
          {query ? <span title={bt("business.filteredBy", { value0: query })}>{bt("business.filteredByDetail")}{query}”</span> : null}
          {focusNodeId ? <button type="button" onClick={() => setFocusNodeId(undefined)}>{bt("business.showAllRelations")}</button> : null}
        </> : undefined}
      />;
  const renderWorkspaceTools = (controls?: SavedViewControls) => <>
    <DatabaseSnapshotHeader snapshot={snapshot} latestSnapshotId={latestSnapshotId} refreshState={refreshState} onOpenHistory={onOpenHistory}
      title={controls?.picker ?? <h2>{savedView?.name ?? (temporaryViewKind === "historical" ? bt("business.historicalModel") : changeSet ? bt("business.schemaComparison") : readOnlyPreview ? bt("business.dDLPreview") : bt("business.fullModel"))}</h2>}
      tableCount={graph.nodes.length} viewActions={controls?.menu}
      tools={<>
        {changedTableCount > 0 && <button type="button" className="workspace-change-neighborhood"
          aria-pressed={showingNeighbors} disabled={exportRendering}
          title={bt("modelChanges.neighborhoodHelp")}
          onClick={() => {
            setSelectedEdgeId(undefined);
            setNodes((current) => current.map((node) => node.selected ? { ...node, selected: false } : node));
            onSelectTable(undefined);
            setNeighborhoodScope(showingNeighbors ? undefined : changeScope);
          }}>
          {bt("modelChanges.neighborhoodCount", { count: changedTableCount })}
        </button>}
        {layoutActions("history")}
        {controls?.createAction && <div className="workspace-selection-tools">{controls.createAction}</div>}
      </>} />
    {controls?.notice}
    {controls?.selectionCreateAction && !geometryGestureActive && !exportRendering && !pausedByOverlay ?
      <SelectionSaveToolbar nodeIds={selectedNodes.map((node) => node.id)}>{controls.selectionCreateAction}</SelectionSaveToolbar> : null}
    {layoutActions("status")}
  </>;

  return (
    <div className="schema-canvas-workspace" data-color-blind={colorBlindPalette || undefined} ref={workspaceRef} aria-busy={exportRendering} inert={interactionPaused}>
      {onApplyView && onSaveView && onDeleteView && !readOnlyPreview && !changeSet && runtimeKind === "desktop" ? <SavedViewsToolbar key={`${snapshot.sourceId}:${snapshot.id}:${savedView?.id ?? "full"}`}
        snapshot={snapshot} views={semantics?.savedViews ?? []} activeView={savedView} selectedKeys={selectedTableKeys}
        positions={serializeCanvasLayout(nodes, storedLayout?.positions)} viewport={getViewport()} layouts={semantics?.viewLayouts}
        disabled={!layoutReady || !layoutLoaded || exportRendering} onApply={(view) => { setFocusNodeId(undefined); onClearSearch?.(); onApplyView(view); }} onSave={onSaveView} onDelete={onDeleteView}>{renderWorkspaceTools}</SavedViewsToolbar> : renderWorkspaceTools()}
      {(graph.ambiguousChangeCount || ambiguousChanges) > 0 && <div role="status" className="diagram-toolbar">
        {bt("business.ambiguousChanges", { count: graph.ambiguousChangeCount || ambiguousChanges })}
      </div>}
      <div className="schema-canvas-surface" data-exporting={exportRendering || undefined}
        onPointerDownCapture={(event) => { guardExportInput(event, exportRendering); }}
        onMouseDownCapture={(event) => { if (!exportRendering) fieldConnection.onMouseDown(event); guardExportInput(event, exportRendering); }}
        onClickCapture={(event) => {
          if (!exportRendering && event.target instanceof Element && event.target.closest(".react-flow__controls-zoomin, .react-flow__controls-zoomout, .react-flow__controls-fitview")) viewportGestureScope.current = layoutScope;
          fieldConnection.onClick(event); guardExportInput(event, exportRendering);
        }}
        onDoubleClickCapture={(event) => { guardExportInput(event, exportRendering); }}
        onKeyDownCapture={(event) => { guardExportInput(event, exportRendering); }}
        onWheelCapture={(event) => { guardExportInput(event, exportRendering); }}
        onTouchStartCapture={(event) => { guardExportInput(event, exportRendering); }}
        onContextMenuCapture={(event) => { guardExportInput(event, exportRendering); }}>
      <CanvasInteractionProvider value={canvasInteraction}>
      <SharedEdgeLayer enabled={shareEdgeRendering} activate={activateSharedEdge} clear={clearSharedEdge} graphScope={graph}>
      <ReactFlow<TableNodeType, FieldEdge>
        ariaLabelConfig={{
          "node.a11yDescription.default": bt("canvasAccessibility.node"),
          "node.a11yDescription.keyboardDisabled": bt("canvasAccessibility.nodeStatic"),
          "node.a11yDescription.ariaLiveMessage": ({ x, y }) => bt("canvasAccessibility.moved", { x, y }),
          "edge.a11yDescription.default": bt("canvasAccessibility.edge"),
          "controls.ariaLabel": bt("businessExtra.zoomControls"),
          "minimap.ariaLabel": bt("business.miniMap"),
          "handle.ariaLabel": bt("canvasAccessibility.handle"),
          "controls.zoomIn.ariaLabel": bt("businessExtra.zoomIn"), "controls.zoomOut.ariaLabel": bt("businessExtra.zoomOut"), "controls.fitView.ariaLabel": bt("businessExtra.fitView"), "controls.interactive.ariaLabel": bt("businessExtra.toggleInteractivity") }}
        id={canvasId}
        // React Flow measures ports in screen pixels. Keep its coordinate space
        // independent of application chrome zoom; its own viewport controls scale the diagram.
        style={{ zoom: "calc(1 / var(--ui-scale, 1))", width: "calc(100% * var(--ui-scale, 1))", height: "calc(100% * var(--ui-scale, 1))" }}
        ref={flowRef}
        tabIndex={0}
        inert={inPlaceExport}
        aria-hidden={inPlaceExport || undefined}
        aria-disabled={exportRendering || undefined}
        className={[
          "schema-canvas-flow",
          largeModel ? "large-model-mode" : "",
          spacePanMode ? "space-pan-mode" : "",
          boxSelecting ? "box-select-mode" : "",
          selectedNodes.length > 1 ? "multiple-tables-selected" : "",
          activeRelationshipSource || relationshipRebindSourceSelection ? "relationship-picking-mode" : "",
        ].filter(Boolean).join(" ")}
        nodes={displayedNodes}
        edges={graph.nodes.length >= 500 && !layoutReady ? [] : flowEdges}
        onlyRenderVisibleElements={nodes.length >= 100}
        nodeTypes={nodeTypes}
        edgeTypes={shareEdgeRendering ? sharedEdgeTypes : edgeTypes}
        onNodesChange={(incoming: NodeChange<TableNodeType>[]) => {
          const fixed = new Set(latestNodes.current.filter((node) => node.data.layoutPinned).map((node) => node.id));
          const changes = incoming.filter((change) => !("id" in change && fixed.has(change.id) && (change.type === "position" || (change.type === "dimensions" && change.resizing !== undefined))));
          const resize = changes.some((change) => change.type === "dimensions" && change.resizing !== undefined);
          const move = changes.some((change) => change.type === "position" && change.position);
          if (resize || move) beginGeometryGesture(resize ? "Resize table" : "Move tables");
          if (changes.some((change) => (change.type === "dimensions" && change.resizing === false) || (!resize && gesture.current?.label !== "Resize table" && !draggingRef.current && change.type === "position" && change.position && change.dragging !== true))) pendingGeometryCommit.current = true;
          setNodes((currentNodes) => {
            return applyNodeChanges(changes, currentNodes);
          });
        }}
        onEdgesChange={onEdgesChange}
        onConnectStart={(_event, params) => {
          if (!relationshipsEditable || params.handleType !== "source") return;
          setConnectionDragSource(endpointFromHandle(params.nodeId, params.handleId));
        }}
        onConnectEnd={() => setConnectionDragSource(undefined)}
        isValidConnection={isValidRelationshipConnection}
        connectionLineStyle={{ stroke: "var(--ds-logical)", strokeWidth: 2, strokeDasharray: "8 5" }}
        connectionDragThreshold={6}
        autoPanOnConnect
        onConnect={(connection) => {
          if (!relationshipsEditable) return;
          const source = connectionEndpoint(connection, "source");
          const target = connectionEndpoint(connection, "target");
          if (source && target) setRelationshipDraft({ source, target, origin: "manual" });
        }}
        nodesDraggable={!spacePanMode && !canvasInteraction.layoutEditingDisabled}
        nodesConnectable={relationshipsEditable && !canvasLocked}
        elementsSelectable={!canvasLocked && !spacePanMode && !activeRelationshipSource && !relationshipRebindSourceSelection}
        selectionKeyCode={interactionPaused ? null : "Shift"}
        multiSelectionKeyCode={interactionPaused ? null : multiSelectionKeys}
        selectionMode={SelectionMode.Partial}
        selectionOnDrag={boxSelecting}
        deleteKeyCode={null}
        selectNodesOnDrag={false}
        nodeDragThreshold={6}
        nodeClickDistance={6}
        paneClickDistance={6}
        panOnDrag={boxSelectMode && !canvasLocked ? [1, 2] : true}
        panActivationKeyCode={interactionPaused ? null : "Space"}
        panOnScroll
        panOnScrollMode={PanOnScrollMode.Free}
        panOnScrollSpeed={1}
        zoomOnScroll={false}
        zoomOnPinch
        zoomActivationKeyCode={null}
        zoomOnDoubleClick={false}
        edgesFocusable
        edgesReconnectable={false}
        onEdgeClick={(event, edge) => {
          event.preventDefault();
          event.stopPropagation();
          onSelectTable(undefined);
          setSelectedEdgeId(edge.id);
          setSelectedEdgeAnchor({ edgeId: edge.id, x: event.clientX, y: event.clientY });
        }}
        onEdgeDoubleClick={(event, edge) => {
          event.preventDefault();
          event.stopPropagation();
          onSelectTable(undefined);
          setSelectedEdgeId(edge.id);
          setSelectedEdgeAnchor({ edgeId: edge.id, x: event.clientX, y: event.clientY });
          if (!relationshipsEditable || edge.data?.relationshipKind !== "logical") return;
          const relationship = semantics?.logicalRelationships.find((item) => item.id === edge.data?.relationshipId);
          if (relationship) {
            setRelationshipDraft({
              source: relationship.source,
              target: relationship.target,
              relationship,
            });
          }
        }}
        onNodeClick={(event, node) => {
          event.stopPropagation();
          if (!spacePanMode) {
            const element = event.target instanceof Element
              ? event.target.closest<HTMLElement>("[data-column-name]")
              : null;
            if (relationshipRebindSourceSelection && element?.dataset.columnName) {
              setRelationshipPickSource({
                schema: node.data.schema,
                table: node.data.table.key.name,
                columns: [element.dataset.columnName],
              });
              setRelationshipPickExisting(relationshipRebindSourceSelection);
              setRelationshipRebindSourceSelection(undefined);
              return;
            }
            if (relationshipPickSource && element?.dataset.columnName) {
              chooseRelationshipTarget({
                schema: node.data.schema,
                table: node.data.table.key.name,
                columns: [element.dataset.columnName],
              });
              return;
            }
            setSelectedEdgeId(undefined);
            onSelectTable(node.data.inspectionTable ?? node.data.table, element?.dataset.columnName);
            if (canvasLocked) return;
            const additive = event.shiftKey || event.metaKey || event.ctrlKey;
            const nextSelection = additive ? new Set(selectedNodeIds.current) : new Set<string>();
            if (additive && nextSelection.has(node.id)) nextSelection.delete(node.id);
            else nextSelection.add(node.id);
            selectedNodeIds.current = nextSelection;
            setNodes((current) => current.map((candidate) => Boolean(candidate.selected) === nextSelection.has(candidate.id) ? candidate : { ...candidate, selected: nextSelection.has(candidate.id) }));
          }
        }}
        onNodeContextMenu={(event, node) => {
          if (!relationshipsEditable || spacePanMode || canvasLocked) return;
          const element = event.target instanceof Element
            ? event.target.closest<HTMLElement>("[data-column-name]")
            : null;
          const column = element?.dataset.columnName;
          if (!element || !column) return;
          event.preventDefault();
          event.stopPropagation();
          setColumnContextMenu({
            x: event.clientX,
            y: event.clientY,
            origin: element,
            source: { schema: node.data.schema, table: node.data.table.key.name, columns: [column] },
          });
        }}
        onNodeDoubleClick={(event, node) => {
          event.preventDefault();
          event.stopPropagation();
          if (spacePanMode || relationshipPickSource || relationshipRebindSourceSelection) return;
          onSelectTable(node.data.inspectionTable ?? node.data.table);
          setFocusNodeId((current) => current === node.id ? undefined : node.id);
        }}
        onPaneClick={() => {
          setNodes((current) => current.map((node) => node.selected ? { ...node, selected: false } : node));
          setSelectedEdgeId(undefined);
          setRelationshipPickSource(undefined);
          setRelationshipPickExisting(undefined);
          setRelationshipRebindSourceSelection(undefined);
          setColumnContextMenu(undefined);
          onSelectTable(undefined);
        }}
        onNodeDragStart={() => {
          beginGeometryGesture("Move tables");
          draggingRef.current = true;
        }}
        onNodeDragStop={finishNodeDrag}
        onSelectionDragStart={() => { beginGeometryGesture("Move tables"); draggingRef.current = true; }}
        onSelectionDragStop={finishNodeDrag}
        onMoveStart={(event) => {
          setColumnContextMenu(undefined);
          if (event) viewportGestureScope.current = layoutScope;
        }}
        onMoveEnd={(_event, viewport) => {
          if (viewportGestureScope.current === layoutScope && layoutReady && !exportRendering) saveLayout(getNodes(), viewport);
          viewportGestureScope.current = undefined;
        }}
        fitView
        minZoom={0.1}
        maxZoom={1.8}
        colorMode={theme}
      >
        <Background gap={20} size={1} />
        {canvasSettings.edgeNotation === "crowsFoot" ? <CrowsFootMarkerDefs idPrefix={crowsFootIdPrefix} /> : null}
        {showMiniMap ? <DiagramMiniMap dense={graph.nodes.length >= 500} /> : null}
      </ReactFlow>
      </SharedEdgeLayer>
      </CanvasInteractionProvider>
      {renderCanvasToolbar()}
      <DiagramExportSurface ref={exportSurface} />
      {columnContextMenu ? (
        <SchemaObjectMenu x={columnContextMenu.x} y={columnContextMenu.y} origin={columnContextMenu.origin}
          name={columnContextMenu.source.columns[0]} showName={false} onClose={() => setColumnContextMenu(undefined)} actions={[
          { label: bt("business.createLogicalRelationship"), run: () => {
            setRelationshipPickSource(columnContextMenu.source);
            setRelationshipPickExisting(undefined);
          } },
          { label: bt("business.showRelationships"), run: () => {
            const id = tableNodeId(columnContextMenu.source.schema, columnContextMenu.source.table);
            const related = edges.find((edge) =>
              (edge.source === id && edge.data?.sourceColumn === columnContextMenu.source.columns[0])
              || (edge.target === id && edge.data?.targetColumn === columnContextMenu.source.columns[0]));
            if (related) setSelectedEdgeId(related.id);
          } },
        ]} />
      ) : null}
      {relationshipRebindSourceSelection ? <div className="relationship-pick-hint">{bt("business.selectANewSourceFieldFor")} {relationshipRebindSourceSelection.name} <button type="button" onClick={() => setRelationshipRebindSourceSelection(undefined)}>{bt("business.cancel")}</button></div> : null}
      {relationshipPickSource ? <RelationshipTargetPicker snapshot={snapshot} source={relationshipPickSource} onSelect={chooseRelationshipTarget} onCancel={() => { setRelationshipPickSource(undefined); setRelationshipPickExisting(undefined); }} /> : null}
      {relationshipsEditable && relationshipDraft && onValidateLogicalRelationship ? (
        <RelationshipCreatePopover
          key={`${relationshipDraft.relationship?.id ?? "new"}:${relationshipDraft.source.schema}.${relationshipDraft.source.table}.${relationshipDraft.source.columns.join(",")}:${relationshipDraft.target.schema}.${relationshipDraft.target.table}.${relationshipDraft.target.columns.join(",")}`}
          sourceId={snapshot.sourceId}
          draft={relationshipDraft}
          onValidate={onValidateLogicalRelationship}
          onSave={saveRelationshipDraft}
          onCancel={() => setRelationshipDraft(undefined)}
        />
      ) : null}
      {selectedEdge && selectedEdgeAnchor?.edgeId === selectedEdge.id ? (
        <RelationshipInspector
          key={selectedEdge.id}
          edge={selectedEdge}
          logicalRelationship={selectedLogicalRelationship}
          dialect={snapshot.database.databaseType}
          readOnly={!relationshipsEditable}
          anchor={selectedEdgeAnchor}
          onOpenJoinSql={onOpenSqlQuery}
          onClose={() => setSelectedEdgeId(undefined)}
          onEditLogical={startEditingSelectedRelationship}
          onToggleLogical={() => {
            if (!selectedLogicalRelationship || !onUpdateLogicalRelationship) return;
            void onUpdateLogicalRelationship({
              id: selectedLogicalRelationship.id,
              expectedVersion: selectedLogicalRelationship.editVersion,
              sourceId: snapshot.sourceId,
              name: selectedLogicalRelationship.name,
              source: selectedLogicalRelationship.source,
              target: selectedLogicalRelationship.target,
              cardinality: selectedLogicalRelationship.cardinality,
              origin: selectedLogicalRelationship.origin,
              note: selectedLogicalRelationship.note,
              evidence: selectedLogicalRelationship.evidence,
              disabled: selectedLogicalRelationship.status !== "disabled",
              allowTypeMismatch: selectedLogicalRelationship.status === "conflicted",
            }).then(() => setSelectedEdgeId(undefined)).catch(reportRelationshipError);
          }}
          onDeleteLogical={() => {
            deleteSelectedLogicalRelationship();
          }}
          onConfirmInference={() => {
            if (selectedEdge.data?.relationshipKind !== "inferred") return;
            if (onIgnoreRelationshipInference && onRestoreRelationshipInference) {
              openInferenceReview(logicalRelationshipKey(selectedEdge.source, selectedEdge.data.sourceColumn, selectedEdge.target, selectedEdge.data.targetColumn));
              return;
            }
            const source = endpointFromHandle(selectedEdge.source, `source:${selectedEdge.data.sourceColumn}:right`);
            const target = endpointFromHandle(selectedEdge.target, `target:${selectedEdge.data.targetColumn}:left`);
            if (source && target) setRelationshipDraft({ source, target, origin: "confirmedInference", evidence: selectedEdge.data.evidence });
          }}
          onDismissInference={() => {
            if (selectedEdge.data?.relationshipKind !== "inferred" || !onIgnoreRelationshipInference) return;
            const key = logicalRelationshipKey(selectedEdge.source, selectedEdge.data.sourceColumn, selectedEdge.target, selectedEdge.data.targetColumn);
            void onIgnoreRelationshipInference(key).then(() => setSelectedEdgeId(undefined)).catch(reportRelationshipError);
          }}
          onIgnoreInferenceRule={() => {
            if (selectedEdge.data?.relationshipKind !== "inferred" || !onIgnoreRelationshipInference) return;
            const key = inferredRelationshipRuleKey({ sourceId: selectedEdge.source, column: selectedEdge.data.sourceColumn });
            void onIgnoreRelationshipInference(key).then(() => setSelectedEdgeId(undefined)).catch(reportRelationshipError);
          }}
        />
      ) : null}
      {relationshipsEditable && onValidateLogicalRelationship && onCreateLogicalRelationship ? <RelationshipManager
        key={editScope}
        open={relationshipManagerOpen}
        snapshot={snapshot}
        relationships={semantics?.logicalRelationships ?? []}
        ignoredInferences={semantics?.ignoredRelationshipInferences}
        reviewRequest={relationshipReviewRequest}
        visibleTableIds={graph.nodes.map((node) => node.id)}
        selectedTableId={selectedTable ? tableNodeId(selectedTable.key.schema, selectedTable.key.name) : undefined}
        onIgnore={onIgnoreRelationshipInference}
        onRestore={onRestoreRelationshipInference}
        batchApi={relationshipBatchApi}
        onValidate={onValidateLogicalRelationship}
        canEdit={Boolean(onUpdateLogicalRelationship)}
        onSave={async (input) => {
          if (input.id) {
            if (!onUpdateLogicalRelationship) throw new Error(bt("business.logicalRelationshipEditingIsUnavailable"));
            return onUpdateLogicalRelationship(input);
          }
          return onCreateLogicalRelationship(input);
        }}
        onClose={() => setRelationshipManagerOpen(false)}
        onSelect={(relationship) => {
          setRelationshipManagerOpen(false);
          onClearSearch?.();
          setFocusNodeId(undefined);
          setShowLogicalRelationships(true);
          if (relationship.status !== "active") setShowInvalidRelationships(true);
          setSelectedEdgeId(`logical.${relationship.id}.0`);
          const ids = [relationship.source, relationship.target].map((endpoint) => tableNodeId(endpoint.schema, endpoint.table));
          void fitView({ nodes: ids.map((id) => ({ id })), padding: 0.3, duration: canvasDuration(250), maxZoom: 1 });
        }}
        onDelete={onDeleteLogicalRelationship ? requestRelationshipDeletion : undefined}
        onToggle={onUpdateLogicalRelationship ? (relationship) => onUpdateLogicalRelationship({
          id: relationship.id,
          expectedVersion: relationship.editVersion,
          sourceId: snapshot.sourceId,
          name: relationship.name,
          source: relationship.source,
          target: relationship.target,
          cardinality: relationship.cardinality,
          origin: relationship.origin,
          note: relationship.note,
          evidence: relationship.evidence,
          disabled: relationship.status !== "disabled",
          allowTypeMismatch: relationship.status === "conflicted",
        }) : undefined}
      /> : null}
      {relationshipToDelete && relationshipsEditable && onDeleteLogicalRelationship ? <RelationshipDeleteDialog
        key={`${relationshipToDelete.sourceId}:${relationshipToDelete.id}`}
        relationship={relationshipToDelete}
        onCancel={() => setRelationshipToDelete(undefined)}
        onDelete={async () => {
          const { id, editVersion } = relationshipToDelete;
          if (editVersion === undefined) throw new Error(bt("business.logicalRelationshipEditingIsUnavailable"));
          await onDeleteLogicalRelationship(id, editVersion);
        }}
        onDeleted={() => {
          setSelectedEdgeId(undefined);
          setRelationshipToDelete(undefined);
        }}
      /> : null}
      {relationshipActionError ? <div className="relationship-action-error" role="alert">{relationshipActionError}<button type="button" onClick={() => setRelationshipActionError("")}>{bt("business.dismiss")}</button></div> : null}
      {!readOnlyPreview ? <DiagramExportActions scope={layoutScope}
        platform={platform}
        disabled={!layoutReady || !nodes.length || edgesRendering || geometryGestureActive}
        fileName={(format) => diagramFileName(snapshot.database.name, snapshot.fingerprint, format)}
        capture={async () => {
          const root = flowRef.current;
          if (!root) throw new Error(bt("business.theDiagramIsNoLongerOpen"));
          const settle = () => new Promise<void>((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())));
          const assertCurrent = () => {
            if (flowRef.current !== root || !root.isConnected || currentLayoutScope.current !== layoutScope) throw new Error(bt("business.theDiagramIsNoLongerOpen"));
          };
          const options = { root, viewport: getViewport(), snapshot, changeSet, beforeSnapshot, colorBlindPalette, locale,
            scope: [savedView?.name, showingNeighbors ? bt("modelChanges.neighborhood") : "", query ? bt("business.filteredBy", { value0: query }) : "", focusNodeId ? bt("business.focus", { value0: focusNodeId }) : ""].filter(Boolean).join(" · ") || bt("business.allTables") };
          setExportRendering(true);
          const mountStarted = performance.now();
          try {
            await settle(); assertCurrent();
            performance.measure("diagram-export:mount", { start: mountStarted, end: performance.now() });
            if (!batchedExport) return captureDiagramSvg(options);
            const surface = exportSurface.current;
            const exportRoot = surface?.root();
            if (!surface || !exportRoot) throw new Error(bt("business.theDiagramExportSurfaceIsUnavailable"));
            const exportNodes = displayedNodes.filter((node) => !node.hidden);
            const indexExpansion = new Map([...root.querySelectorAll<HTMLElement>(".table-node[data-indexes-expanded]")].map((table) =>
              [table.closest(".react-flow__node")!.getAttribute("data-id")!, table.dataset.indexesExpanded === "true"] as const));
            // Match the shared layer's inferred/normal/selected stacking groups.
            const exportEdges = displayedEdges.filter((edge) => !edge.hidden).sort((a, b) =>
              (a.selected ? 2 : a.data?.relationshipKind === "inferred" ? 0 : 1) - (b.selected ? 2 : b.data?.relationshipKind === "inferred" ? 0 : 1));
            const capture = createDiagramSvgCapture({ ...options, root: exportRoot, markerRoot: root,
              tableIds: new Set(exportNodes.map((node) => node.id)), edgeIds: new Set(exportEdges.map((edge) => edge.id)) });
            await captureExportBatches({ items: exportEdges, maxBatchSize: 64, kind: "edge", assertCurrent,
              render: (edges) => surface.render({ nodes: [], edges, viewport: options.viewport, className: root.className }),
              ready: () => ![...exportRoot.querySelectorAll('.react-flow__edge-textwrapper[visibility="hidden"]')].some((label) => label.textContent?.trim()),
              read: () => capture.appendEdges() });
            await captureExportBatches({ items: exportNodes, maxBatchSize: 16, kind: "table", assertCurrent,
              render: (nodes) => surface.render({ nodes, edges: [], viewport: options.viewport, indexExpansion, className: root.className }),
              read: () => capture.appendTables([...exportRoot.querySelectorAll<HTMLElement>(".table-node")]) });
            const serializationStarted = performance.now();
            const result = capture.finish();
            performance.measure("diagram-export:serialize", { start: serializationStarted, end: performance.now() });
            return result;
          } finally {
            const restoreStarted = performance.now();
            // Only the final bounded batch is removed; the interactive canvas
            // never left viewport culling or changed its node/edge identities.
            const cleanupStarted = performance.now();
            exportSurface.current?.render();
            performance.measure("diagram-export:restore-surface", { start: cleanupStarted, end: performance.now() });
            const interactionStarted = performance.now();
            setExportRendering(false);
            await settle();
            performance.measure("diagram-export:restore-interaction", { start: interactionStarted, end: performance.now() });
            performance.clearMeasures("diagram-export:restore");
            performance.measure("diagram-export:restore", { start: restoreStarted, end: performance.now() });
          }
        }}
      /> : null}
      </div>
    </div>
  );
}
