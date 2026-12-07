import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { DatabaseType, QueryCell } from "../../platform/types";
import { ActionIcon } from "../ActionIcon";
import {
  collectExpandablePaths,
  formatDialectJsonExpression,
  formatJsonNodeCopyValue,
  formatJsonPath,
  inspectCellValue,
  isRawJsonNumber,
  nodeMatchesFilter,
  type JsonSegment,
} from "./cell-value-inspector";
import "./cell-value-inspector.css";

const MAX_RENDERED_CHILDREN = 500;

function buildDefaultExpandedPaths(isJson: boolean, jsonValue: unknown): Set<string> {
  const initial = new Set<string>(["$"]);
  if (isJson && jsonValue && typeof jsonValue === "object" && !isRawJsonNumber(jsonValue)) {
    if (Array.isArray(jsonValue)) {
      jsonValue.slice(0, 20).forEach((_, i) => initial.add(`$[${i}]`));
    } else {
      Object.keys(jsonValue).slice(0, 30).forEach((k) => {
        initial.add(formatJsonPath([k]));
      });
    }
  }
  return initial;
}

interface SelectedJsonNode {
  pathKey: string;
  segments: JsonSegment[];
  value: unknown;
}

export interface CellValueInspectorProps {
  columnName: string;
  databaseType: string;
  cell: QueryCell;
  dialect?: DatabaseType;
  onLoadFullValue?: () => void;
  loadingFullValue?: boolean;
  onClose: () => void;
}

function triggerTextDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function JsonTreeNode({
  label,
  value,
  segments,
  depth,
  expandedPaths,
  selectedPathKey,
  filter,
  onToggle,
  onSelect,
}: {
  label: string;
  value: unknown;
  segments: JsonSegment[];
  depth: number;
  expandedPaths: ReadonlySet<string>;
  selectedPathKey?: string;
  filter: string;
  onToggle: (pathKey: string) => void;
  onSelect: (node: SelectedJsonNode) => void;
}) {
  const pathKey = formatJsonPath(segments);
  const isRawNum = isRawJsonNumber(value);
  const isArray = Array.isArray(value);
  const isObject = !isRawNum && value !== null && typeof value === "object" && !isArray;
  const isContainer = isArray || isObject;

  if (filter.trim() && !nodeMatchesFilter(segments.at(-1), value, filter)) {
    return null;
  }

  const expanded = isContainer && (Boolean(filter.trim()) || expandedPaths.has(pathKey));
  const selected = selectedPathKey === pathKey;
  const allChildEntries: Array<[JsonSegment, string, unknown]> = isArray
    ? value.map((item, idx) => [idx, String(idx), item])
    : isObject
      ? Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, k, v])
      : [];
  const childEntries = allChildEntries.slice(0, MAX_RENDERED_CHILDREN);
  const omittedChildren = allChildEntries.length - childEntries.length;

  let valueToken: React.ReactNode = null;
  if (isArray) {
    valueToken = <span className="cell-json-meta">[{value.length}]</span>;
  } else if (isObject) {
    valueToken = <span className="cell-json-meta">{`{${allChildEntries.length}}`}</span>;
  } else if (isRawNum) {
    valueToken = <span className="cell-json-number">{value.raw}</span>;
  } else if (value === null) {
    valueToken = <span className="cell-json-null">null</span>;
  } else if (typeof value === "string") {
    valueToken = <span className="cell-json-string">{JSON.stringify(value)}</span>;
  } else if (typeof value === "number") {
    valueToken = <span className="cell-json-number">{String(value)}</span>;
  } else if (typeof value === "boolean") {
    valueToken = <span className="cell-json-boolean">{String(value)}</span>;
  }

  return (
    <div className="cell-json-branch" role="treeitem" aria-expanded={isContainer ? expanded : undefined} aria-selected={selected}>
      <div
        className="cell-json-row"
        tabIndex={0}
        data-selected={selected || undefined}
        style={{ paddingLeft: `${depth * 16 + 8}px` }}
        onClick={() => onSelect({ pathKey, segments, value })}
        onDoubleClick={() => {
          if (isContainer) onToggle(pathKey);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect({ pathKey, segments, value });
          } else if (event.key === "ArrowRight" && isContainer && !expanded) {
            event.preventDefault();
            onToggle(pathKey);
          } else if (event.key === "ArrowLeft" && isContainer && expanded) {
            event.preventDefault();
            onToggle(pathKey);
          }
        }}
      >
        {isContainer ? (
          <button
            type="button"
            className="cell-json-toggle"
            aria-label={expanded ? "Collapse" : "Expand"}
            onClick={(event) => {
              event.stopPropagation();
              onToggle(pathKey);
            }}
          >
            <ActionIcon name={expanded ? "chevronDown" : "chevronRight"} />
          </button>
        ) : (
          <span className="cell-json-spacer" aria-hidden="true" />
        )}
        <span className="cell-json-key">{label}</span>
        {!isContainer ? <span className="cell-json-colon">:</span> : label !== "$" ? <span className="cell-json-colon">:</span> : null}
        {valueToken}
      </div>
      {isContainer && expanded ? (
        <div role="group">
          {childEntries.map(([seg, childLabel, childVal]) => (
            <JsonTreeNode
              key={`${pathKey}:${String(seg)}`}
              label={childLabel}
              value={childVal}
              segments={[...segments, seg]}
              depth={depth + 1}
              expandedPaths={expandedPaths}
              selectedPathKey={selectedPathKey}
              filter={filter}
              onToggle={onToggle}
              onSelect={onSelect}
            />
          ))}
          {omittedChildren > 0 ? (
            <div className="cell-json-row" style={{ paddingLeft: `${(depth + 1) * 16 + 8}px` }}>
              <span className="cell-json-meta">… +{omittedChildren}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function CellValueInspector({
  columnName,
  databaseType,
  cell,
  dialect = "postgreSql",
  onLoadFullValue,
  loadingFullValue = false,
  onClose,
}: CellValueInspectorProps) {
  const { t, formatNumber } = useI18n();
  const titleId = useId();
  const inspected = useMemo(() => inspectCellValue(cell, columnName, databaseType), [cell, columnName, databaseType]);
  const [mode, setMode] = useState<"text" | "json">(inspected.isJson ? "json" : "text");
  const effectiveMode = mode === "json" && inspected.isJson ? "json" : "text";
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() =>
    buildDefaultExpandedPaths(inspected.isJson, inspected.jsonValue),
  );
  const prevIsJsonRef = useRef(inspected.isJson);
  useEffect(() => {
    if (!prevIsJsonRef.current && inspected.isJson) {
      setMode("json");
      setExpandedPaths(buildDefaultExpandedPaths(true, inspected.jsonValue));
    }
    prevIsJsonRef.current = inspected.isJson;
  }, [inspected.isJson, inspected.jsonValue]);
  const [selectedNode, setSelectedNode] = useState<SelectedJsonNode>();
  const [filter, setFilter] = useState("");
  const [feedback, setFeedback] = useState("");
  const feedbackTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(feedbackTimerRef.current), []);

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(label);
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = window.setTimeout(
        () => setFeedback((current) => (current === label ? "" : current)),
        1800,
      );
    } catch {
      setFeedback(t("business.unableToCopyCheckClipboardAccessAndRetry"));
    }
  }

  function handleToggle(pathKey: string) {
    setExpandedPaths((current) => {
      const next = new Set(current);
      if (next.has(pathKey)) next.delete(pathKey);
      else next.add(pathKey);
      return next;
    });
  }

  function handleSaveAs() {
    const safeName = columnName.replace(/[^A-Za-z0-9_.-]+/g, "_") || "value";
    const ext = inspected.isJson ? "json" : "txt";
    const mime = inspected.isJson ? "application/json;charset=utf-8" : "text/plain;charset=utf-8";
    triggerTextDownload(`${safeName}.${ext}`, inspected.formattedText, mime);
  }

  const sqlExpr = selectedNode
    ? formatDialectJsonExpression(columnName, selectedNode.segments, selectedNode.value, dialect)
    : undefined;

  return (
    <ModalSurface label={t("cellInspector.title", { value0: columnName })} labelledBy={titleId} onDismiss={onClose}>
      <div className="cell-inspector-backdrop" role="presentation" onClick={onClose}>
        <section
          className="cell-inspector-dialog ds-surface"
          aria-labelledby={titleId}
          onClick={(event) => event.stopPropagation()}
        >
          <header className="cell-inspector-header">
            <div className="cell-inspector-heading">
              <h3 id={titleId}>{t("cellInspector.title", { value0: columnName })}</h3>
              <span className="cell-inspector-type">{databaseType}</span>
              {inspected.truncated ? (
                <span className="cell-inspector-badge" data-tone="warning">{t("cellInspector.truncatedBadge")}</span>
              ) : null}
            </div>
            <button
              type="button"
              className="cell-inspector-close"
              aria-label={t("business.close")}
              onClick={onClose}
            >
              <ActionIcon name="close" />
            </button>
          </header>

          <div className="cell-inspector-toolbar">
            <div className="cell-inspector-modes" role="tablist" aria-label={t("cellInspector.viewMode")}>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === "text"}
                onClick={() => setMode("text")}
              >
                {t("cellInspector.modeText")}
              </button>
              {inspected.isJson ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveMode === "json"}
                  onClick={() => setMode("json")}
                >
                  {t("cellInspector.modeJson")}
                </button>
              ) : null}
            </div>

            <div className="cell-inspector-actions">
              {inspected.truncated && onLoadFullValue ? (
                <button type="button" disabled={loadingFullValue} onClick={onLoadFullValue}>
                  {loadingFullValue ? t("cellInspector.loadingFull") : t("cellInspector.loadFullValue")}
                </button>
              ) : null}
              <button
                type="button"
                data-modal-focus
                onClick={() => void copyText(inspected.isJson ? inspected.formattedText : inspected.rawText, t("cellInspector.copied"))}
              >
                <ActionIcon name="copy" />
                {t("cellInspector.copy")}
              </button>
              {!inspected.isBinary && !inspected.isNull ? (
                <button type="button" onClick={handleSaveAs}>
                  <ActionIcon name="export" />
                  {t("cellInspector.saveAs")}
                </button>
              ) : null}
            </div>
          </div>

          {effectiveMode === "json" ? (
            <div className="cell-inspector-json-bar">
              <div className="cell-inspector-json-left">
                <button type="button" onClick={() => setExpandedPaths(collectExpandablePaths(inspected.jsonValue))}>
                  {t("cellInspector.expandAll")}
                </button>
                <button type="button" onClick={() => setExpandedPaths(new Set(["$"]))}>
                  {t("cellInspector.collapseAll")}
                </button>
                <input
                  type="search"
                  className="cell-inspector-search"
                  placeholder={t("cellInspector.filterJsonPlaceholder")}
                  aria-label={t("cellInspector.filterJsonPlaceholder")}
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                />
              </div>
              <div className="cell-inspector-json-right">
                <button
                  type="button"
                  disabled={!selectedNode}
                  onClick={() => selectedNode && void copyText(selectedNode.pathKey, t("cellInspector.copiedPath"))}
                >
                  {t("cellInspector.copyPath")}
                </button>
                <button
                  type="button"
                  disabled={!sqlExpr}
                  title={sqlExpr}
                  onClick={() => sqlExpr && void copyText(sqlExpr, t("cellInspector.copiedSqlExpr"))}
                >
                  {t("cellInspector.copySqlExpr")}
                </button>
                <button
                  type="button"
                  disabled={!selectedNode}
                  onClick={() => selectedNode && void copyText(formatJsonNodeCopyValue(selectedNode.value), t("cellInspector.copiedValue"))}
                >
                  {t("cellInspector.copyValue")}
                </button>
              </div>
            </div>
          ) : null}

          <div className="cell-inspector-body">
            {effectiveMode === "json" ? (
              <div className="cell-json-tree" role="tree" aria-label={t("cellInspector.jsonTreeAria")}>
                <JsonTreeNode
                  label="$"
                  value={inspected.jsonValue}
                  segments={[]}
                  depth={0}
                  expandedPaths={expandedPaths}
                  selectedPathKey={selectedNode?.pathKey}
                  filter={filter}
                  onToggle={handleToggle}
                  onSelect={setSelectedNode}
                />
              </div>
            ) : (
              <pre className="cell-text-view" tabIndex={0}>
                {inspected.isJson ? inspected.formattedText : inspected.rawText}
              </pre>
            )}
          </div>

          <footer className="cell-inspector-footer">
            <div className="cell-inspector-path-row">
              {effectiveMode === "json" ? (
                selectedNode ? (
                  <code className="cell-inspector-path" title={selectedNode.pathKey}>{selectedNode.pathKey}</code>
                ) : (
                  <span className="cell-inspector-hint">{t("cellInspector.selectNodeHint")}</span>
                )
              ) : null}
              {feedback ? <span className="cell-inspector-feedback" role="status">{feedback}</span> : null}
            </div>
            <div className="cell-inspector-meta">
              <span>{t("cellInspector.metaChars", { value0: formatNumber(inspected.charCount) })}</span>
              <span aria-hidden="true">·</span>
              <span>{t("cellInspector.metaLines", { value0: formatNumber(inspected.lineCount) })}</span>
              <span aria-hidden="true">·</span>
              <span>UTF-8</span>
              {inspected.isFormatted ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{t("cellInspector.metaFormatted")}</span>
                </>
              ) : null}
            </div>
          </footer>
        </section>
      </div>
    </ModalSurface>
  );
}
