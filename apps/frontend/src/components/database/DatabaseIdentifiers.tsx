import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { DatabaseSnapshot, TableDefinition } from "../../platform";
import { ActionIcon } from "../ActionIcon";
import { ColumnComment } from "../ColumnComment";
import { startSqlIdentifierDrag, startSqlIdentifierPointerDrag } from "../query/sql-identifier-drag";
import "./database-identifiers.css";

function IdentifierTable({ table, snapshot, canDrag }: {
  table: TableDefinition;
  snapshot: DatabaseSnapshot;
  canDrag: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [draggedColumn, setDraggedColumn] = useState<string>();
  const [hoveredComment, setHoveredComment] = useState<{ anchor: HTMLElement; name: string; text: string }>();
  const commentId = useId();
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancelPointerDrag = useRef<(() => void) | undefined>(undefined);
  const qualifiedName = `${table.key.schema}.${table.key.name}`;
  const closeComment = useCallback(() => {
    clearTimeout(hoverTimer.current);
    setHoveredComment(undefined);
  }, []);
  useEffect(() => () => {
    clearTimeout(hoverTimer.current);
    cancelPointerDrag.current?.();
  }, []);

  return <li>
    <button className="database-identifier-table" type="button" aria-expanded={expanded}
      aria-label={qualifiedName} title={table.comment ? `${qualifiedName} · ${table.comment}` : qualifiedName}
      onClick={() => { closeComment(); setExpanded((value) => !value); }}>
      <ActionIcon name={expanded ? "chevronDown" : "chevronRight"} />
      <ActionIcon name="table" />
      <span className="database-identifier-table-text">
        <strong>{table.key.name}</strong>
        {table.comment && <span> · {table.comment}</span>}
      </span>
    </button>
    {expanded && (table.columns.length > 0
      ? <ul className="database-identifier-columns">
        {table.columns.map((column) => {
          const comment = column.comment?.trim();
          return <li key={column.name} className="database-identifier-column"
            data-draggable={canDrag || undefined} data-dragging={draggedColumn === column.name || undefined}
            title={comment ? undefined : `${column.name} · ${column.formattedType}`}
            aria-describedby={hoveredComment?.name === column.name ? commentId : undefined}
            onPointerEnter={comment ? (event) => {
              if (draggedColumn || event.pointerType === "touch") return;
              const anchor = event.currentTarget;
              clearTimeout(hoverTimer.current);
              hoverTimer.current = setTimeout(() => setHoveredComment({ anchor, name: column.name, text: comment }), 400);
            } : undefined}
            onPointerLeave={comment ? closeComment : undefined}
            onPointerDown={canDrag ? (event) => {
              cancelPointerDrag.current?.();
              cancelPointerDrag.current = startSqlIdentifierPointerDrag(event.nativeEvent, snapshot.sourceId, column.name, (active) => {
                if (active) closeComment();
                setDraggedColumn(active ? column.name : undefined);
              });
            } : undefined}
            onDragStart={canDrag ? (event) => {
              closeComment();
              startSqlIdentifierDrag(event.nativeEvent, snapshot.sourceId, column.name);
              setDraggedColumn(column.name);
            } : undefined}
            onDragEnd={() => setDraggedColumn(undefined)}>
            <ActionIcon name="list" />
            <span className="database-identifier-name">{column.name}</span>
            <span className="database-identifier-type">{column.formattedType}</span>
            {comment && <span className="database-identifier-comment">{comment}</span>}
          </li>;
        })}
      </ul>
      : <p className="database-identifiers-empty">{t("databaseWorkbench.identifiers.noColumns")}</p>)}
    {hoveredComment && <ColumnComment id={commentId} anchor={hoveredComment.anchor} text={hoveredComment.text} onDismiss={closeComment} />}
  </li>;
}

export function DatabaseIdentifiers({ snapshot, canDrag }: { snapshot?: DatabaseSnapshot; canDrag: boolean }) {
  const { t } = useI18n();
  const schemas = snapshot?.schemas.filter((schema) => schema.tables.length > 0);

  return <div className="database-identifiers ds-surface">
    <header className="database-identifiers-header">
      <h2>{t("databaseWorkbench.identifiers.title")}</h2>
      {snapshot && <span title={snapshot.database.name}>{snapshot.database.name}</span>}
    </header>
    {snapshot && schemas?.length ? <>
      {schemas.map((schema) => <section className="database-identifier-group" key={schema.name}>
        {schemas.length > 1 && <h3>{schema.name}</h3>}
        <ul className="database-identifier-tables">
          {schema.tables.map((table) => <IdentifierTable key={table.key.name} table={table} snapshot={snapshot} canDrag={canDrag} />)}
        </ul>
      </section>)}
    </> : <p className="database-identifiers-empty">
      {t(snapshot ? "databaseWorkbench.identifiers.noTables" : "databaseWorkbench.identifiers.noDatabase")}
    </p>}
  </div>;
}
