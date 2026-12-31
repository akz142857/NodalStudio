import { useI18n } from "../i18n";
import {
  Handle,
  NodeResizer,
  Position,
  useStore,
  useStoreApi,
  type NodeProps,
} from "@xyflow/react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ComponentProps } from "react";
import type { TableNode as TableNodeType } from "../graph/schema-graph";
import { changeMarker } from "../graph/schema-graph";
import { startCanvasWork } from "../graph/canvas-work";
import { useCanvasInteraction, useExportTableDetail } from "./CanvasInteractionContext";
import { useBatchedNodeInternals } from "./use-batched-node-internals";
import { useCanvasSettings } from "./CanvasSettingsContext";
import { SchemaObjectMenu } from "./SchemaObjectMenu";

function TableNodeComponent({ id, data, selected, width, height, exportIndexesExpanded }: NodeProps<TableNodeType> & { exportIndexesExpanded?: boolean }) {
  const { t: bt, locale } = useI18n();
  const settings = useCanvasSettings();
  const { spacePanMode, canvasLocked, rowConnectionActive, layoutEditingDisabled, overviewEnabled, exportRendering, exportReplica } = useCanvasInteraction();
  const canConnect = data.relationshipsEditable && !canvasLocked;
  const exportDetail = useExportTableDetail(id);
  const measurementPaused = exportRendering || exportDetail !== undefined;
  const updateNodeInternals = useBatchedNodeInternals();
  const [indexesExpanded, setIndexesExpanded] = useState(exportIndexesExpanded ?? settings.indexes === "expanded");
  // The bounded export surface reuses card slots across different table ids.
  // Visible interactive cards retain their own local expansion state.
  const showIndexes = exportReplica ? exportIndexesExpanded ?? settings.indexes === "expanded" : indexesExpanded;
  const [actionsAnchor, setActionsAnchor] = useState<HTMLButtonElement>();
  const flow = useStoreApi();
  useEffect(() => {
    if (!actionsAnchor) return;
    return flow.subscribe((next, previous) => {
      if (next.transform.some((value, axis) => value !== previous.transform[axis])) setActionsAnchor(undefined);
    });
  }, [actionsAnchor, flow]);
  const [hoveredColumn, setHoveredColumn] = useState<string>();
  const [columnCenters, setColumnCenters] = useState<Record<string, number>>(data.initialColumnCenters ?? {});
  const [measuredLayout, setMeasuredLayout] = useState<string>();
  const tableNodeRef = useRef<HTMLElement>(null);
  const columnRefs = useRef(new Map<string, HTMLDivElement>());
  const hoverClearTimer = useRef<number | undefined>(undefined);
  const visibleColumns = useMemo(
    () => data.visibleColumnNames
      ? data.table.columns.filter((column) => data.visibleColumnNames?.includes(column.name))
      : data.table.columns.slice(0, settings.maxInitialColumns),
    [data.table.columns, data.visibleColumnNames, settings.maxInitialColumns],
  );
  const primaryColumns = new Set(data.table.primaryKey?.columns ?? []);
  const foreignColumns = new Set(data.table.foreignKeys.flatMap((key) => key.columns));
  const inferredColumns = new Set(data.inferredForeignKeyColumns ?? []);
  const logicalColumns = new Set(data.logicalForeignKeyColumns ?? []);
  const referencedColumns = new Set(data.referencedForeignKeyColumns ?? []);
  const uniqueColumns = new Set(data.table.indexes.filter((index) => index.unique).flatMap((index) => index.columns));
  const indexedColumns = new Set(data.table.indexes.flatMap((index) => index.columns));
  const tableChange = data.modelChangeStatus ?? data.changeStatus;
  const changeDescription = tableChange === "deleted" ? bt("business.deletedTableBeforeSnapshot")
    : tableChange ? bt(`modelChanges.${tableChange}`) : undefined;

  // Set on every node while a relationship connection is in flight, so a drop can
  // land on a column that has no relationship yet.
  const revealAllHandles = data.relationshipConnectTargets !== undefined && !rowConnectionActive;

  // At a distant zoom the field text is unreadable even in a smaller model.
  // Keep only the card summary and its existing relationship anchors there.
  const overviewZoom = useStore((state) => state.transform[2] < (overviewEnabled ? 0.35 : 0.2));
  const measurementKey = JSON.stringify([visibleColumns.map((column) => column.name), settings.showTableComments && data.table.comment, width, height]);
  const compact = exportDetail !== undefined ? !exportDetail : Boolean(overviewZoom && !exportRendering && !selected
    && !data.inspectorFocused && !data.relationshipHighlighted && !revealAllHandles && !rowConnectionActive
    && (measuredLayout === measurementKey || data.initialColumnCenters !== undefined));
  // Overview keeps measurable ports for React Flow's own ResizeObserver, but
  // needs no connection-state subscriptions. Selection / connecting restores
  // interactive Handles before a user can start or finish a relationship.
  const passivePorts = compact && !measurementPaused;

  useEffect(() => {
    if (!measurementPaused) updateNodeInternals(id);
  }, [height, id, updateNodeInternals, width, measurementPaused]);

  const measureColumnCenters = useCallback(() => {
    const tableNode = tableNodeRef.current;
    if (!tableNode) return;
    const end = startCanvasWork("column-centers", visibleColumns.length);
    try {
      const next = Object.fromEntries(visibleColumns.flatMap((column) => {
        const row = columnRefs.current.get(column.name);
        if (!row) return [];
        // React Flow applies zoom with a CSS transform. Bounding client rects are
        // therefore screen-scaled, while Handle positions are node-local CSS
        // coordinates. offsetTop/offsetHeight keep both values in the same,
        // unscaled coordinate system and prevent handles drifting as zoom changes.
        return [[column.name, row.offsetTop - tableNode.offsetTop + row.offsetHeight / 2]];
      }));
      setMeasuredLayout(measurementKey);
      setColumnCenters((current) => {
        const keys = Object.keys(next);
        const unchanged = keys.length === Object.keys(current).length
          && keys.every((key) => Math.abs((current[key] ?? -1) - next[key]) < 0.5);
        return unchanged ? current : next;
      });
    } finally { end(); }
  }, [measurementKey, visibleColumns]);

  useLayoutEffect(() => {
    if (compact || measurementPaused) return;
    measureColumnCenters();
    const tableNode = tableNodeRef.current;
    if (!tableNode || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureColumnCenters);
    observer.observe(tableNode);
    return () => observer.disconnect();
  }, [compact, height, measureColumnCenters, settings.showTableComments, width, measurementPaused]);

  useEffect(() => {
    if (!measurementPaused) updateNodeInternals(id);
  }, [columnCenters, hoveredColumn, id, revealAllHandles, updateNodeInternals, measurementPaused]);

  useEffect(() => () => {
    if (hoverClearTimer.current !== undefined) window.clearTimeout(hoverClearTimer.current);
  }, []);

  const showColumnHandles = useCallback((column: string) => {
    if (hoverClearTimer.current !== undefined) window.clearTimeout(hoverClearTimer.current);
    hoverClearTimer.current = undefined;
    setHoveredColumn(column);
  }, []);

  const hideColumnHandlesSoon = useCallback((column: string) => {
    if (hoverClearTimer.current !== undefined) window.clearTimeout(hoverClearTimer.current);
    hoverClearTimer.current = window.setTimeout(() => {
      setHoveredColumn((current) => current === column ? undefined : current);
      hoverClearTimer.current = undefined;
    }, 80);
  }, []);

  return (
    <>
      {!exportReplica ? <NodeResizer
        isVisible={selected && !data.layoutPinned && !spacePanMode && !layoutEditingDisabled}
        minWidth={240}
        minHeight={120}
        maxWidth={920}
        maxHeight={1_600}
        handleClassName="table-resize-handle"
        lineClassName="table-resize-line"
      /> : null}
      {/* The domain colour travels as a custom property rather than a concrete
          style: border and box-shadow already carry selection / change /
          relationship state, so it gets its own channels (header tint and left
          stripe) in CSS instead of fighting them. */}
      <article
        ref={tableNodeRef}
        className="table-node"
        aria-label={changeDescription ? `${data.schema}.${data.table.key.name} · ${changeDescription}` : undefined}
        data-overview={compact || undefined}
        data-selected={selected || undefined}
        data-inspector-focused={data.inspectorFocused || undefined}
        data-change={tableChange}
        data-core={data.isCore || undefined}
        data-pinned={data.layoutPinned || undefined}
        data-relationship-highlighted={data.relationshipHighlighted || undefined}
        data-domain={data.domainColor ? "true" : undefined}
        data-indexes-expanded={showIndexes}
        style={data.domainColor ? ({ "--domain-color": data.domainColor } as CSSProperties) : undefined}
      >
      {!exportReplica && !settings.fieldLevelEdges ? <><Port passive={passivePorts} nodeId={id} id="table-target-left" type="target" position={Position.Left} isConnectable={false} /><Port passive={passivePorts} nodeId={id} id="table-target-right" type="target" position={Position.Right} isConnectable={false} /><Port passive={passivePorts} nodeId={id} id="table-source-left" type="source" position={Position.Left} isConnectable={false} /><Port passive={passivePorts} nodeId={id} id="table-source-right" type="source" position={Position.Right} isConnectable={false} /></> : null}
      <header title={changeDescription}>
        {tableChange && tableChange !== "deleted" && <b className="table-change-symbol" aria-hidden="true">{changeMarker(tableChange)}</b>}
        {settings.showSchema ? <span>{data.schema}</span> : null}
        <strong>{data.isCore ? "★ " : ""}{data.table.key.name}</strong>
        {data.layoutPinned ? <span className="table-pin-badge" title={bt("business.positionFixedUnlockToMoveOrResize")} aria-label={bt("business.tablePositionFixed")}>{bt("business.fixed")}</span> : null}
        {tableChange === "deleted" ? <em className="comparison-badge" data-change="deleted">
          {changeMarker(tableChange)} {bt("modelChanges.deleted")}
        </em> : null}
        {data.onOpenQuery ? <div className="table-node-actions nodrag nopan">
          <button type="button" aria-label={bt("business.query", { value0: data.table.key.name })} aria-haspopup="menu"
            aria-expanded={Boolean(actionsAnchor)} onClick={(event) => {
              event.stopPropagation();
              const anchor = event.currentTarget;
              setActionsAnchor((current) => current ? undefined : anchor);
            }}>•••</button>
          {actionsAnchor && <SchemaObjectMenu anchor={actionsAnchor} name={data.table.key.name} showName={false} actions={[
            ...(data.onPreviewRows ? [{ label: bt("business.previewRows"), run: () => data.onPreviewRows?.(data.table) }] : []),
            { label: bt("business.openInQuery"), run: () => data.onOpenQuery?.(data.table) },
          ]} onClose={(restoreFocus) => {
            setActionsAnchor(undefined);
            if (restoreFocus) actionsAnchor.focus({ preventScroll: true });
          }} />}
        </div> : null}
      </header>
      {compact ? <p className="table-overview-summary">
        {tableChange && <strong className="table-overview-change">{changeMarker(tableChange)} {bt(`modelChanges.${tableChange}`)}</strong>}
        {data.table.columns.length} {bt("business.fieldsZoomInForDetails")}{data.columnChanges ? bt("business.changed", { value0: Object.values(data.columnChanges).filter(Boolean).length }) : ""}</p> : null}
      {!compact && settings.showTableComments && data.table.comment ? (
        <p className="table-node-comment">{data.table.comment}</p>
      ) : null}
      {!compact ? <div className="table-columns">
        {visibleColumns.map((column) => {
          const changeStatus = data.columnChanges?.[column.name];
          return (
          <div
            className="table-column"
            key={column.name}
            ref={(element) => {
              if (element) columnRefs.current.set(column.name, element);
              else columnRefs.current.delete(column.name);
            }}
            data-column-name={column.name}
            data-column-focus={!exportRendering && data.focusedColumn === column.name || undefined}
            data-row-connectable={canConnect && !spacePanMode && !exportRendering || undefined}
            data-change={changeStatus}
            title={data.columnNotes?.[column.name] ?? (canConnect ? bt("business.dragThisFieldToAnotherFieldToCreateA") : undefined)}
            data-relationship-column={data.relationshipColumn === column.name || undefined}
            data-connect-target={data.relationshipConnectTargets?.[column.name]}
            onMouseEnter={() => showColumnHandles(column.name)}
            onMouseLeave={() => hideColumnHandlesSoon(column.name)}
          >
            <span className="column-name">
              {settings.showKeyBadges && primaryColumns.has(column.name) ? <b title={bt("business.primaryKey")}>{bt("business.pKDetail")}</b> : null}
              {settings.showKeyBadges && foreignColumns.has(column.name) ? <b className="fk-badge" title={bt("business.physicalForeignKey")}>{bt("business.fK")}</b> : null}
              {settings.showKeyBadges && !primaryColumns.has(column.name) && uniqueColumns.has(column.name) ? <b title={bt("business.uniqueIndexMember")}>UQ</b> : null}
              {settings.showKeyBadges && !primaryColumns.has(column.name) && !uniqueColumns.has(column.name) && indexedColumns.has(column.name) ? <b title={bt("business.indexMember")}>IX</b> : null}
              {settings.showKeyBadges && !foreignColumns.has(column.name) && !logicalColumns.has(column.name) && inferredColumns.has(column.name) ? (
                <b className="inferred-fk-badge" title={bt("business.inferredFromNamingNotADatabaseConstraint")}>?FK</b>
              ) : null}
              {settings.showKeyBadges && !foreignColumns.has(column.name) && logicalColumns.has(column.name) ? (
                <b className="logical-fk-badge" title={bt("business.logicalRelationshipNoDatabaseConstraint")}>LR</b>
              ) : null}
              {settings.showKeyBadges && column.generated ? <b title={bt("business.generatedColumn")}>GEN</b> : null}
              {settings.showKeyBadges && /(?:@deprecated|\bdeprecated\b)/i.test(column.comment ?? "") ? <b title={bt("business.deprecatedColumnMarker")}>DEP</b> : null}
              {column.name}
              {changeStatus ? <em className="comparison-badge" data-change={changeStatus}>{changeMarker(changeStatus)} {locale === "zh-CN" ? bt(`modelChanges.${changeStatus}`) : changeStatus}</em> : null}
            </span>
            <span className="column-type">
              {settings.showColumnTypes ? column.formattedType : ""}
              {settings.showColumnNullable && !column.nullable ? " · NN" : ""}
            </span>
            {settings.showColumnDefaults && column.defaultValue ? (
              <small className="column-default">{bt("business.defaultDetail")} {column.defaultValue}</small>
            ) : null}
            {settings.showColumnComments && column.comment ? (
              <small className="column-comment">{column.comment}</small>
            ) : null}
          </div>
          );
        })}
        {data.table.columns.length > visibleColumns.length ? (
          <p className="table-columns-more">+{data.table.columns.length - visibleColumns.length} {bt("business.more")} {data.columnChanges ? bt("business.unchanged") : ""}{bt("business.fields")}</p>
        ) : null}
      </div> : null}
      {!compact && data.table.indexes.length > 0 && settings.indexes !== "hidden" ? (
        <div className="table-indexes" aria-label={bt("business.indexes")}>
          {settings.indexes === "collapsed" ? (
            <button type="button" className="table-index-toggle" onClick={() => setIndexesExpanded((value) => !value)}>
              {showIndexes ? bt("business.hide") : bt("business.show")} {data.table.indexes.length} {bt("business.indexesDetail")}</button>
          ) : null}
          {showIndexes || settings.indexes === "expanded" ? data.table.indexes.slice(0, 5).map((index) => (
            <div key={index.name} title={`${index.name} (${index.columns.join(", ")})`}>
              <b>{index.primary ? "PK" : index.unique ? "UQ" : "IX"}</b>
              <span>{index.name}</span>
              <small>{index.columns.join(", ")}</small>
            </div>
          )) : null}
          {(showIndexes || settings.indexes === "expanded") && data.table.indexes.length > 5 ? (
            <p>+{data.table.indexes.length - 5} {bt("business.moreIndexes")}</p>
          ) : null}
        </div>
      ) : null}
      </article>
      {!exportReplica && visibleColumns.map((column) => {
        const top = compact && measuredLayout !== measurementKey ? data.initialColumnCenters?.[column.name] : columnCenters[column.name];
        if (top === undefined || !Number.isFinite(top)) return null;
        // Columns that carry an actual relationship need a mounted handle at all
        // times, otherwise their edge has nothing to attach to. Every other column
        // only needs one while it is hovered (to start a drag from it) or while a
        // relationship is being connected (to be droppable) — mounting all of them
        // costs four handles per column on every table.
        const participates = referencedColumns.has(column.name)
          || foreignColumns.has(column.name)
          || inferredColumns.has(column.name)
          || logicalColumns.has(column.name);
        if (!participates && !revealAllHandles && hoveredColumn !== column.name) return null;
        const targetEnabled = (settings.fieldLevelEdges || data.relationshipsEditable)
          && (referencedColumns.has(column.name) || data.relationshipsEditable);
        const sourceEnabled = (settings.fieldLevelEdges || data.relationshipsEditable)
          && (foreignColumns.has(column.name) || inferredColumns.has(column.name) || logicalColumns.has(column.name) || data.relationshipsEditable);
        return <div className="field-handle-row" data-column-name={column.name} key={column.name} style={{ top }}>
          {targetEnabled ? <>
            <Port passive={passivePorts} nodeId={id} id={`target:${column.name}:left`} className="field-handle field-handle-left field-handle-target" type="target" position={Position.Left} isConnectable={canConnect} />
            <Port passive={passivePorts} nodeId={id} id={`target:${column.name}:right`} className="field-handle field-handle-right field-handle-target" type="target" position={Position.Right} isConnectable={canConnect} />
          </> : null}
          {sourceEnabled ? <>
            <Port passive={passivePorts} nodeId={id} id={`source:${column.name}:left`} className={`field-handle field-handle-left field-handle-source${canConnect && hoveredColumn === column.name ? " field-handle-visible" : ""}`} type="source" position={Position.Left} isConnectable={canConnect} onMouseEnter={() => showColumnHandles(column.name)} onMouseLeave={() => hideColumnHandlesSoon(column.name)} />
            <Port passive={passivePorts} nodeId={id} id={`source:${column.name}:right`} className={`field-handle field-handle-right field-handle-source${canConnect && hoveredColumn === column.name ? " field-handle-visible" : ""}`} type="source" position={Position.Right} isConnectable={canConnect} onMouseEnter={() => showColumnHandles(column.name)} onMouseLeave={() => hideColumnHandlesSoon(column.name)} />
          </> : null}
        </div>;
      })}
    </>
  );
}

export const TableNode = memo(TableNodeComponent, (before, after) =>
  before.id === after.id && before.data === after.data && before.selected === after.selected
  && before.width === after.width && before.height === after.height && before.exportIndexesExpanded === after.exportIndexesExpanded);

/** The geometry contract matches Handle's measurable DOM. Overview ports cannot
 * initiate or accept connections; the interactive component is restored first. */
function Port({ passive, nodeId, id, type = "source", position = Position.Top, className, ...props }: ComponentProps<typeof Handle> & { passive: boolean; nodeId: string }) {
  return passive ? <div data-handleid={id} data-nodeid={nodeId} data-handlepos={position} data-passive-handle="true" aria-hidden="true"
    className={`react-flow__handle react-flow__handle-${position} nodrag nopan ${type}${className ? ` ${className}` : ""}`} />
    : <Handle id={id} type={type} position={position} className={className} {...props} />;
}
