import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { sqlLanguage } from "./query/sql-validation";
import { sqlHighlightStyle } from "../design-system/sql-highlight";
import { EmptyState } from "../design-system/EmptyState";
import { useI18n } from "../i18n";
import type { DatabaseSnapshot, ObjectKey, TableDefinition } from "../platform/types";
import { ActionIcon } from "./ActionIcon";
import { Segmented } from "./Segmented";
import { WorkspaceNotification, type WorkspaceNotificationMessage } from "./WorkspaceNotification";
import { ObjectDependencies } from "./SchemaProgramDetails";
import { SchemaIndexDetails } from "./SchemaIndexDetails";
import { splitRoutineKeyName } from "./database/routine-sql";
import "./object-document.css";

import {
  formatExtensionDdl,
  formatProgramStatus,
  formatSchemaIndexDdl,
  formatSequenceDdl,
  type DocumentObject,
} from "./object-document-model";

function resolveObjectDefinition(object: DocumentObject): string | null | undefined {
  if ("values" in object) return object.values.join("\n");
  if ("incrementBy" in object) return formatSequenceDdl(object);
  if ("relocatable" in object) return formatExtensionDdl(object);
  if ("index" in object) return formatSchemaIndexDdl(object);
  return object.definition;
}

export function ObjectDocument({ snapshot, object, onClose, onSelect, onSelectTable, backLabel }: {
  snapshot: DatabaseSnapshot; object: DocumentObject; onClose: () => void;
  onSelect: (key: ObjectKey) => void; onSelectTable: (table: TableDefinition) => void;
  backLabel?: string;
}) {
  const { t } = useI18n();
  const [section, setSection] = useState<"definition" | "properties" | "dependencies">("definition");
  const [wrap, setWrap] = useState(true);
  const [copyStatus, setCopyStatus] = useState<WorkspaceNotificationMessage>();
  const definition = resolveObjectDefinition(object);
  const kind = objectKind(object, t);
  const copyDefinition = async () => {
    try {
      await navigator.clipboard.writeText(definition ?? "");
      setCopyStatus({ text: t("document.copied"), tone: "success" });
    } catch {
      setCopyStatus({ text: t("document.copyFailed"), tone: "error" });
    }
  };
  return <section className="ds-surface object-document" aria-label={t("document.label")}>
    <header className="object-document-header">
      <button type="button" onClick={onClose}>← {backLabel ?? t("document.diagram")}</button>
      <div><small>{kind} · {object.key.schema}</small><h2>{object.key.name}</h2></div>
      <button type="button" aria-label={t("objects.close")} onClick={onClose}>×</button>
    </header>
    <div className="object-document-toolbar">
      <Segmented label={t("document.sections")} value={section} onChange={setSection} options={[{ value: "definition", label: t("document.definition") }, { value: "properties", label: t("document.properties") }, { value: "dependencies", label: t("objects.dependencies") }]} />
      {section === "definition" ? <div className="object-document-actions"><button type="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>{t("document.wrap")}</button><button type="button" disabled={!definition} onClick={() => void copyDefinition()}>{t("document.copy")}</button></div> : null}
    </div>
    {section === "definition" ? definition ? <DefinitionReader value={definition} wrap={wrap} dialect={snapshot.database.databaseType} /> : <EmptyState compact title={t("objects.unavailable")} icon={<ActionIcon name="document" />} /> : <div className="object-document-content">
      {section === "dependencies" ? <ObjectDependencies snapshot={snapshot} objectKey={object.key} onSelect={onSelect} onSelectTable={onSelectTable} /> : <>
        <ObjectDocumentProperties object={object} />
      </>}
    </div>}
    <WorkspaceNotification message={copyStatus} onDismiss={() => setCopyStatus(undefined)} />
  </section>;
}

export function DefinitionReader({
  value,
  wrap,
  dialect,
  selectedLine,
  trailingActions,
  compact = false,
}: {
  value: string;
  wrap: boolean;
  dialect: "postgreSql" | "mySql" | "sqlite";
  selectedLine?: number;
  trailingActions?: ReactNode;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const label = t("document.reader");
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(undefined);
  const [search, setSearch] = useState("");
  const [notFound, setNotFound] = useState(false);
  useEffect(() => {
    if (!host.current) return;
    const editor = new EditorView({ parent: host.current, state: EditorState.create({ doc: value, extensions: [
      EditorState.readOnly.of(true), EditorView.editable.of(false), lineNumbers(), sqlLanguage(dialect), syntaxHighlighting(sqlHighlightStyle), keymap.of(defaultKeymap),
      ...(wrap ? [EditorView.lineWrapping] : []),
      EditorView.contentAttributes.of({ "aria-label": label, tabindex: "0", role: "textbox", "aria-readonly": "true" }),
      EditorView.theme({
        "&": { height: "100%", color: "var(--ds-text)", backgroundColor: compact ? "var(--ds-field)" : "var(--ds-surface)" },
        ".cm-scroller": { overflow: "auto", fontFamily: "var(--ds-font-mono)" },
        ".cm-content": { padding: "10px 0" },
        ".cm-gutters": { backgroundColor: "var(--ds-window)", color: "var(--ds-secondary)", borderColor: "var(--ds-separator)" },
      }),
    ] }) });
    view.current = editor;
    return () => { editor.destroy(); view.current = undefined; };
  }, [value, wrap, dialect, label, compact]);
  useEffect(() => {
    const editor = view.current;
    if (editor && selectedLine && selectedLine <= editor.state.doc.lines) {
      const line = editor.state.doc.line(selectedLine);
      editor.dispatch({ selection: { anchor: line.from, head: line.to }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
    }
  }, [selectedLine, value, wrap, dialect, label]);
  const find = () => {
    const editor = view.current;
    if (!editor || !search) return;
    const text = value.toLocaleLowerCase(); const needle = search.toLocaleLowerCase();
    const start = editor.state.selection.main.to;
    const next = text.indexOf(needle, start); const from = next < 0 ? text.indexOf(needle) : next;
    setNotFound(from < 0);
    if (from >= 0) editor.dispatch({ selection: { anchor: from, head: from + search.length }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
  };
  return (
    <div className="object-definition-reader" data-compact={compact ? "true" : undefined}>
      <div className="object-definition-bar">
        <form className="object-definition-search" onSubmit={e => { e.preventDefault(); find(); }}>
          <div className="object-definition-search-box">
            <ActionIcon name="search" />
            <input type="search" aria-label={t("document.search")} placeholder={t("document.search")} value={search} onChange={e => { setSearch(e.target.value); setNotFound(false); }} />
          </div>
          <button type="submit" disabled={!search}>{t("document.findNext")}</button>
          {notFound ? <span className="object-definition-no-match" role="status">{t("document.noMatch")}</span> : null}
        </form>
        {trailingActions ? <div className="object-definition-trailing">{trailingActions}</div> : null}
      </div>
      <div className="object-definition-code ds-editor-frame" ref={host} />
    </div>
  );
}

export function ObjectDocumentProperties({ object }: { object: DocumentObject }) {
  const { t } = useI18n();
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const scroller = panel.current?.closest(".inspector");
    if (scroller) scroller.scrollTop = 0;
  }, [object.key]);
  const program = "arguments" in object ? object : undefined;
  const view = "materialized" in object ? object : undefined;
  const sequence = "incrementBy" in object ? object : undefined;
  const customType = "typeKind" in object ? object : undefined;
  const extension = "relocatable" in object ? object : undefined;
  const schemaIndex = "index" in object ? object : undefined;
  const kind = objectKind(object, t);
  const isEvent = program?.key.kind === "event";
  const isRoutine = program?.key.kind === "function" || program?.key.kind === "procedure";
  const eventMeta = isEvent ? program.eventMeta : undefined;
  const routineMeta = isRoutine ? program.routineMeta : undefined;
  const viewMeta = view?.viewMeta;

  const rawStatus = isEvent ? (eventMeta?.status ?? program.enabled) : program?.enabled;
  const status = formatProgramStatus(rawStatus, t);
  const statusLabel = isEvent ? t("objects.eventStatus") : t("objects.enabled");
  const ownerDisplay = (isEvent ? eventMeta?.definer : undefined) || program?.owner || "—";

  const routineSignature = program && isRoutine
    ? (splitRoutineKeyName(program.key.name).identityArgs !== undefined
      ? program.key.name
      : `${program.key.name}(${program.arguments ?? ""})`)
    : undefined;

  const hasViewOptions = Boolean(
    view
    && (
      viewMeta?.algorithm
      || viewMeta?.definer
      || viewMeta?.sqlSecurity
      || viewMeta?.securityInvoker != null
      || viewMeta?.securityBarrier != null
      || viewMeta?.checkOption
      || view.comment
    ),
  );

  const eventScheduleInterval = eventMeta?.intervalValue && eventMeta?.intervalField
    ? `EVERY ${eventMeta.intervalValue} ${eventMeta.intervalField}`
    : undefined;

  const eventOnCompletionLabel = eventMeta?.onCompletion === "PRESERVE"
    ? t("mysqlEvent.onCompletionPreserve")
    : eventMeta?.onCompletion === "NOT PRESERVE"
      ? t("mysqlEvent.onCompletionNotPreserve")
      : undefined;

  const checkOptionLabel = viewMeta?.checkOption === "NONE"
    ? t("viewDesigner.checkOptionNone")
    : viewMeta?.checkOption ?? undefined;

  return <section ref={panel} className="ds-surface inspector-surface inspector-view object-properties-panel" aria-label={t("document.properties")}>
      <header className="inspector-header">
        <span className="inspector-context">{t("document.properties")}</span>
        <h2 className="inspector-title">{object.key.name}</h2>
      </header>
      <div className="inspector-body">
        <div className="object-properties-section">
          <dl className="object-document-properties">
            <div><dt>{t("document.type")}</dt><dd>{kind}</dd></div>
            <div><dt>{t("document.name")}</dt><dd>{object.key.schema}.{object.key.name}</dd></div>
            {program ? <>
              <div><dt>{t("objects.language")}</dt><dd>{program.language || "—"}</dd></div>
              <div><dt>{t("objects.owner")}</dt><dd>{ownerDisplay}</dd></div>
              {program.table ? <div><dt>{t("objects.table")}</dt><dd>{program.table.schema}.{program.table.name}</dd></div> : null}
              {status ? (
                <div>
                  <dt>{statusLabel}</dt>
                  <dd>
                    {isEvent ? (
                      <span
                        className="object-property-status-pill"
                        data-tone={rawStatus === "ENABLED" ? "positive" : undefined}
                      >
                        <span className="object-property-status-dot" aria-hidden="true" />
                        <span>{status}</span>
                      </span>
                    ) : status}
                  </dd>
                </div>
              ) : null}
            </> : null}
          </dl>
        </div>

        {isEvent && eventMeta ? (
          <div className="object-properties-section">
            <h3 className="object-properties-section-label">{t("mysqlEvent.section.schedule")}</h3>
            <dl className="object-document-properties">
              <div>
                <dt>{t("mysqlEvent.scheduleType")}</dt>
                <dd>
                  {eventMeta.scheduleType === "ONE TIME"
                    ? t("mysqlEvent.scheduleOneTime")
                    : t("mysqlEvent.scheduleRecurring")}
                </dd>
              </div>
              {eventMeta.scheduleType === "ONE TIME" ? (
                <div>
                  <dt>{t("mysqlEvent.executeAt")}</dt>
                  <dd className="object-property-mono">{eventMeta.executeAt || "—"}</dd>
                </div>
              ) : (
                <>
                  <div>
                    <dt>{t("mysqlEvent.everyInterval")}</dt>
                    <dd className="object-property-mono">{eventScheduleInterval || "—"}</dd>
                  </div>
                  <div>
                    <dt>{t("mysqlEvent.starts")}</dt>
                    <dd className="object-property-mono">{eventMeta.starts || "—"}</dd>
                  </div>
                  <div>
                    <dt>{t("mysqlEvent.ends")}</dt>
                    <dd className="object-property-mono">{eventMeta.ends || "—"}</dd>
                  </div>
                </>
              )}
              <div>
                <dt>{t("mysqlEvent.timeZone")}</dt>
                <dd className="object-property-mono">{eventMeta.timeZone || "SYSTEM"}</dd>
              </div>
              {eventOnCompletionLabel ? (
                <div>
                  <dt>{t("mysqlEvent.onCompletion")}</dt>
                  <dd>{eventOnCompletionLabel}</dd>
                </div>
              ) : null}
              {eventMeta.comment ? (
                <div>
                  <dt>{t("mysqlEvent.comment")}</dt>
                  <dd>{eventMeta.comment}</dd>
                </div>
              ) : null}
            </dl>
          </div>
        ) : null}

        {isRoutine && program ? (
          <div className="object-properties-section">
            <h3 className="object-properties-section-label">{t("routineDesigner.section.properties")}</h3>
            <dl className="object-document-properties">
              {routineSignature ? (
                <div>
                  <dt>{t("routineDesigner.signature")}</dt>
                  <dd className="object-property-mono">{routineSignature}</dd>
                </div>
              ) : null}
              <div>
                <dt>{t("objects.arguments")}</dt>
                <dd className="object-property-mono">{program.arguments || "—"}</dd>
              </div>
              {program.key.kind === "function" || program.resultType ? (
                <div>
                  <dt>{t("objects.resultType")}</dt>
                  <dd className="object-property-mono">{program.resultType || "—"}</dd>
                </div>
              ) : null}
              {routineMeta?.securityType ? (
                <div>
                  <dt>{t("routineDesigner.sqlSecurity")}</dt>
                  <dd className="object-property-mono">{routineMeta.securityType}</dd>
                </div>
              ) : null}
              {routineMeta?.deterministic != null ? (
                <div>
                  <dt>{t("routineDesigner.deterministic")}</dt>
                  <dd>{routineMeta.deterministic ? t("viewDesigner.yes") : t("viewDesigner.no")}</dd>
                </div>
              ) : null}
              {routineMeta?.sqlDataAccess ? (
                <div>
                  <dt>{t("routineDesigner.dataAccess")}</dt>
                  <dd className="object-property-mono">{routineMeta.sqlDataAccess}</dd>
                </div>
              ) : null}
              {routineMeta?.comment ? (
                <div>
                  <dt>{t("routineDesigner.comment")}</dt>
                  <dd>{routineMeta.comment}</dd>
                </div>
              ) : null}
            </dl>
          </div>
        ) : null}

        {hasViewOptions && view ? (
          <div className="object-properties-section">
            <h3 className="object-properties-section-label">{t("viewDesigner.section.options")}</h3>
            <dl className="object-document-properties">
              {viewMeta?.algorithm ? (
                <div>
                  <dt>{t("viewDesigner.algorithm")}</dt>
                  <dd className="object-property-mono">{viewMeta.algorithm}</dd>
                </div>
              ) : null}
              {viewMeta?.definer ? (
                <div>
                  <dt>{t("viewDesigner.definer")}</dt>
                  <dd className="object-property-mono">{viewMeta.definer}</dd>
                </div>
              ) : null}
              {viewMeta?.sqlSecurity ? (
                <div>
                  <dt>{t("viewDesigner.sqlSecurity")}</dt>
                  <dd className="object-property-mono">{viewMeta.sqlSecurity}</dd>
                </div>
              ) : null}
              {viewMeta?.securityInvoker != null ? (
                <div>
                  <dt>{t("viewDesigner.securityInvoker")}</dt>
                  <dd>{viewMeta.securityInvoker ? t("viewDesigner.yes") : t("viewDesigner.no")}</dd>
                </div>
              ) : null}
              {viewMeta?.securityBarrier != null ? (
                <div>
                  <dt>{t("viewDesigner.securityBarrier")}</dt>
                  <dd>{viewMeta.securityBarrier ? t("viewDesigner.yes") : t("viewDesigner.no")}</dd>
                </div>
              ) : null}
              {checkOptionLabel ? (
                <div>
                  <dt>{t("viewDesigner.checkOption")}</dt>
                  <dd className="object-property-mono">{checkOptionLabel}</dd>
                </div>
              ) : null}
              {view.comment ? (
                <div>
                  <dt>{t("viewDesigner.comment")}</dt>
                  <dd>{view.comment}</dd>
                </div>
              ) : null}
            </dl>
          </div>
        ) : null}

        {view ? <SchemaIndexDetails indexes={view.indexes ?? []} /> : null}

        {sequence ? (
          <div className="object-properties-section">
            <h3 className="object-properties-section-label">{t("objects.sequenceDetails")}</h3>
            <dl className="object-document-properties">
              <div><dt>{t("objects.dataType")}</dt><dd className="object-property-mono">{sequence.dataType}</dd></div>
              <div><dt>{t("objects.startValue")}</dt><dd className="object-property-mono">{sequence.startValue}</dd></div>
              <div><dt>{t("objects.incrementBy")}</dt><dd className="object-property-mono">{sequence.incrementBy}</dd></div>
              <div><dt>{t("objects.minMaxValue")}</dt><dd className="object-property-mono">{sequence.minValue} .. {sequence.maxValue}</dd></div>
              <div><dt>{t("objects.cacheSize")}</dt><dd className="object-property-mono">{sequence.cacheSize}</dd></div>
              <div><dt>{t("objects.cycle")}</dt><dd>{sequence.cycle ? t("viewDesigner.yes") : t("viewDesigner.no")}</dd></div>
              {sequence.ownedBy ? <div><dt>{t("objects.ownedBy")}</dt><dd className="object-property-mono">{sequence.ownedBy}</dd></div> : null}
              {sequence.owner ? <div><dt>{t("objects.owner")}</dt><dd>{sequence.owner}</dd></div> : null}
              {sequence.comment ? <div><dt>{t("viewDesigner.comment")}</dt><dd>{sequence.comment}</dd></div> : null}
            </dl>
          </div>
        ) : null}

        {customType ? (
          <div className="object-properties-section">
            <h3 className="object-properties-section-label">{t("objects.customTypeDetails")}</h3>
            <dl className="object-document-properties">
              <div><dt>{t("objects.typeKind")}</dt><dd className="object-property-mono">{customType.typeKind}</dd></div>
              {customType.owner ? <div><dt>{t("objects.owner")}</dt><dd>{customType.owner}</dd></div> : null}
              {customType.comment ? <div><dt>{t("viewDesigner.comment")}</dt><dd>{customType.comment}</dd></div> : null}
            </dl>
          </div>
        ) : null}

        {extension ? (
          <div className="object-properties-section">
            <h3 className="object-properties-section-label">{t("objects.extensionDetails")}</h3>
            <dl className="object-document-properties">
              <div><dt>{t("objects.extensionVersion")}</dt><dd className="object-property-mono">{extension.version}</dd></div>
              {extension.installedSchema ? <div><dt>{t("objects.installedSchema")}</dt><dd className="object-property-mono">{extension.installedSchema}</dd></div> : null}
              <div><dt>{t("objects.relocatable")}</dt><dd>{extension.relocatable ? t("viewDesigner.yes") : t("viewDesigner.no")}</dd></div>
              {extension.comment ? <div><dt>{t("viewDesigner.comment")}</dt><dd>{extension.comment}</dd></div> : null}
            </dl>
          </div>
        ) : null}

        {schemaIndex ? (
          <div className="object-properties-section">
            <h3 className="object-properties-section-label">{t("objects.indexDetails")}</h3>
            <dl className="object-document-properties">
              <div><dt>{t("objects.onRelation")}</dt><dd className="object-property-mono">{schemaIndex.ownerName}</dd></div>
              <div><dt>{t("objects.indexMethod")}</dt><dd className="object-property-mono">{schemaIndex.index.method}</dd></div>
              <div><dt>{t("objects.indexColumns")}</dt><dd className="object-property-mono">{schemaIndex.index.columns.join(", ")}</dd></div>
              <div><dt>{t("objects.unique")}</dt><dd>{schemaIndex.index.unique ? t("viewDesigner.yes") : t("viewDesigner.no")}</dd></div>
              {schemaIndex.index.predicate ? <div><dt>{t("objects.predicate")}</dt><dd className="object-property-mono">{schemaIndex.index.predicate}</dd></div> : null}
            </dl>
          </div>
        ) : null}
      </div>
  </section>;
}

function objectKind(object: DocumentObject, t: ReturnType<typeof useI18n>["t"]) {
  switch (object.key.kind) {
    case "view": return "materialized" in object && object.materialized ? t("business.materializedView") : t("business.view");
    case "procedure": return t("objects.procedure");
    case "trigger": return t("objects.trigger");
    case "event": return t("objects.event");
    case "enum": return t("business.enums");
    case "sequence": return t("objects.sequence");
    case "customType": return t("objects.customType");
    case "extension": return t("objects.extension");
    case "index": return t("objects.index");
    default: return t("objects.function");
  }
}
