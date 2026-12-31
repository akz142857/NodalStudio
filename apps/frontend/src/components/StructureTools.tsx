import { Button } from "../design-system/Button";
import { ModalSurface } from "../design-system/ModalSurface";
import { WorkspaceVisibleContext } from "../design-system/workspace-visibility";
import "./model-export-dialog.css";
import { useI18n } from "../i18n";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { DatabaseSnapshot, NodalStudioPlatform, SemanticBundle } from "../platform";
import { createSchemaReport, schemaReportFileName } from "../reports/schema-report";
import { OperationFeedback } from "./OperationFeedback";
import { ActionIcon } from "./ActionIcon";
import { focusMenuItem, handleMenuNavigation } from "./popup-layout";
import { useOperation } from "./use-operation";

interface StructureToolsProps {
  snapshot?: DatabaseSnapshot;
  semantics?: SemanticBundle;
  visibleTableCount?: number;
  platform: NodalStudioPlatform;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPreviewDdl: (trigger: HTMLButtonElement | null) => void;
  onPreflight: () => void;
}

function focusMenuBoundary(menu: HTMLDivElement | null, end: boolean) {
  const enabled = menu?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
  if (enabled?.length) focusMenuItem(menu, enabled[end ? enabled.length - 1 : 0]);
}

export function StructureTools({ snapshot, semantics, visibleTableCount, platform, open, onOpenChange, onPreviewDdl, onPreflight }: StructureToolsProps) {
  const { t: bt, formatNumber, formatDate } = useI18n();
  const visible = useContext(WorkspaceVisibleContext);
  const [pending, setPending] = useState<{ kind: "report" | "viewer"; snapshot: DatabaseSnapshot; semantics: SemanticBundle }>();
  if (pending && (!visible || pending.snapshot !== snapshot || pending.semantics !== semantics)) setPending(undefined);
  const tableCount = pending?.snapshot.schemas.reduce((count, schema) => count + schema.tables.length, 0) ?? 0;
  function requestExport(kind: "report" | "viewer") {
    if (snapshot && semantics && !operation.busy && !pending) setPending({ kind, snapshot, semantics });
  }
  const operation = useOperation(JSON.stringify([snapshot?.sourceId, snapshot?.id, snapshot?.fingerprint]));
  const [format, setFormat] = useState<"report" | "viewer">("report");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const openAtEnd = useRef(false);
  const id = useId();
  const label = bt("navigation.structureTools");

  useLayoutEffect(() => {
    if (open) focusMenuBoundary(menu.current, openAtEnd.current);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) onOpenChange(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, onOpenChange]);

  function perform(action?: () => void) {
    onOpenChange(false);
    trigger.current?.focus({ preventScroll: true });
    action?.();
  }

  const exportReport = async (kind: "report" | "viewer") => {
    if (!snapshot || !semantics || operation.busy) return;
    setFormat(kind);
    await operation.run(async (isCurrent) => {
      // Paint the pending state before generating a potentially large dictionary.
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())));
      if (!isCurrent()) return "";
      const viewer = kind === "viewer" ? await import("../reports/offline-viewer") : undefined;
      const report = viewer ? await viewer.createOfflineViewer(snapshot, semantics) : createSchemaReport(snapshot, semantics);
      const fileName = viewer ? viewer.offlineViewerFileName(snapshot) : schemaReportFileName(snapshot);
      if (!isCurrent()) return "";
      const receipt = await platform.saveSchemaReport({ fileName, html: report.html });
      const destination = receipt.path ? bt("business.exportSavedTo", { destination: receipt.path }) : bt("business.exportDownloadStarted", { fileName });
      return bt("business.tablesColumns", { value0: destination, value1: report.tableCount, value2: report.columnCount });
    }, { running: kind === "viewer" ? bt("business.exportingOfflineViewer") : bt("business.exportingReport"), success: (message) => message, failure: kind === "viewer" ? bt("business.unableToExportOfflineViewer") : bt("business.unableToExportHTMLReport") });
  };

  return <div className="structure-tools" ref={root}
    onBlur={(event) => { if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) onOpenChange(false); }}
    onKeyDown={(event) => {
      if (event.key !== "Escape" || !open || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      perform();
    }}>
    <button type="button" ref={trigger} className="icon-button structure-tools-trigger" title={label} aria-label={label}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => {
        openAtEnd.current = false;
        onOpenChange(!open);
      }} onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
        event.preventDefault();
        openAtEnd.current = event.key === "ArrowUp";
        if (open) focusMenuBoundary(menu.current, openAtEnd.current);
        else onOpenChange(true);
      }}>
      <span className="structure-tools-label" aria-hidden="true">{label}</span><ActionIcon name="more" className="structure-tools-compact-icon" /><ActionIcon name="chevronDown" className="structure-tools-chevron" />
    </button>
    {open && <div ref={menu} id={id} className="structure-tools-menu" role="menu" aria-label={label} onKeyDown={handleMenuNavigation}>
      <button type="button" role="menuitem" tabIndex={-1} title={bt("navigation.openATemporaryPostgreSQLMySQLFileOrClipboard")}
        onClick={() => perform(() => onPreviewDdl(trigger.current))}>
        <ActionIcon name="import" />{bt("navigation.previewDdlMenu")}
      </button>
      {snapshot && <>
        <button type="button" role="menuitem" tabIndex={-1} title={bt("navigation.checkTheEntireLoadedSnapshotWithDialectAware")} onClick={() => perform(onPreflight)}>
          <ActionIcon name="preflight" />{bt("navigation.structurePreflight")}
        </button>
        <div role="separator" />
        <button type="button" role="menuitem" tabIndex={-1} aria-busy={operation.busy && format === "report"}
          disabled={!semantics || operation.busy} onClick={() => perform(() => requestExport("report"))}
          title={!semantics ? bt("business.theSemanticModelMustFinishLoadingBeforeExportingA") : bt("business.exportAStandaloneHTMLDataDictionaryForTheEntire")}>
          <ActionIcon name="report" />{operation.busy && format === "report" ? bt("business.exportingReport") : bt("navigation.exportStructureDocumentMenu")}
        </button>
        <button type="button" role="menuitem" tabIndex={-1} aria-busy={operation.busy && format === "viewer"}
          disabled={!semantics || operation.busy} onClick={() => perform(() => requestExport("viewer"))}
          title={!semantics ? bt("business.theCurrentSemanticModelMustFinishLoadingBeforeExport") : bt("business.exportOneEntireLoadedSnapshotAndCurrentSavedSemantics")}>
          <ActionIcon name="viewer" />{operation.busy && format === "viewer" ? bt("business.exportingOfflineViewer") : bt("navigation.exportInteractiveViewerMenu")}
        </button>
      </>}
    </div>}
    {pending && <ModalSurface label={bt(pending.kind === "viewer" ? "modelExport.viewer" : "modelExport.report")}
      onDismiss={() => setPending(undefined)}>
      <section className="model-export-dialog ds-surface">
        <h2>{bt(pending.kind === "viewer" ? "modelExport.viewer" : "modelExport.report")}</h2>
        <p>{pending.snapshot.database.name} · {formatDate(pending.snapshot.capturedAt)}</p>
        {visibleTableCount !== undefined && Number.isInteger(visibleTableCount) && visibleTableCount >= 0 && visibleTableCount < tableCount &&
          <p>{bt("modelExport.visible", { visible: formatNumber(visibleTableCount), total: formatNumber(tableCount) })}</p>}
        <strong>{tableCount === 1 ? bt("modelExport.one") : bt("modelExport.count", { count: formatNumber(tableCount) })}</strong>
        <p>{bt("modelExport.notes")}</p>
        <div className="model-export-actions">
          <Button data-modal-focus onClick={() => setPending(undefined)}>{bt("business.cancel")}</Button>
          <Button variant="primary" onClick={() => {
            setPending(undefined);
            void exportReport(pending.kind);
          }}>{bt("modelExport.confirm")}</Button>
        </div>
      </section>
    </ModalSurface>}
    {operation.state ? <div className="schema-report-result">
      <OperationFeedback label={bt("business.hTMLExport")} state={operation.state} onRetry={() => requestExport(format)} retryLabel={format === "viewer" ? bt("business.retryViewerExport") : bt("business.retryReportExport")} retryDisabled={!semantics} onDismiss={operation.dismiss} dismissLabel="Dismiss report export result" />
    </div> : null}
  </div>;
}
