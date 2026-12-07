import { useState } from "react";
import { useI18n } from "../../i18n";
import {
  formatSharePercent,
  type ExplainPlanNode,
  type ParsedExplainPlan,
} from "./explain-plan";
import "./explain-plan.css";

interface ExplainPlanViewProps {
  plan: ParsedExplainPlan;
  sql?: string;
  onShowRaw?: () => void;
}

function formatRows(node: ExplainPlanNode): string | undefined {
  const loopSuffix = node.loops !== undefined && node.loops > 1 ? ` × ${Math.round(node.loops)}` : "";
  if (node.actualRows !== undefined && node.estimatedRows !== undefined) {
    return `${Math.round(node.actualRows)}${loopSuffix} / ~${Math.round(node.estimatedRows)} rows`;
  }
  if (node.actualRows !== undefined) return `${Math.round(node.actualRows)}${loopSuffix} rows`;
  if (node.estimatedRows !== undefined) return `~${Math.round(node.estimatedRows)} rows`;
  return undefined;
}

function PlanTreeRow({
  node,
  depth,
  selectedId,
  metricKind,
  onSelect,
}: {
  node: ExplainPlanNode;
  depth: number;
  selectedId?: string;
  metricKind: ParsedExplainPlan["metricKind"];
  onSelect: (node: ExplainPlanNode) => void;
}) {
  const title = node.joinType ? `${node.nodeType} (${node.joinType})` : node.nodeType;
  const rowsText = formatRows(node);
  const shareText = metricKind !== "structural" ? formatSharePercent(node.sharePercent) : "";
  const barWidth = Math.max(node.sharePercent ?? 0, (node.sharePercent ?? 0) > 0 ? 1.5 : 0);
  const selected = selectedId === node.id;

  const metricTooltip = metricKind === "actualTime" && node.exclusiveTimeMs !== undefined
    ? `${node.exclusiveTimeMs.toFixed(2)} ms`
    : node.exclusiveCost !== undefined
      ? `cost ${node.exclusiveCost.toFixed(2)}`
      : undefined;

  return (
    <>
      <div
        className="explain-plan-row"
        role="treeitem"
        tabIndex={0}
        aria-selected={selected}
        data-selected={selected || undefined}
        data-warning={node.warning}
        onClick={() => onSelect(node)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect(node);
          }
        }}
      >
        <div className="explain-plan-main" style={{ paddingLeft: `${depth * 20 + 8}px` }}>
          <span className="explain-plan-elbow" aria-hidden="true">└</span>
          <span className="explain-plan-op" data-warning={node.warning}>{title}</span>
          {rowsText ? <span className="explain-plan-rows">{rowsText}</span> : null}
          {node.details.length > 0 ? (
            <span className="explain-plan-details" title={node.details.join(" · ")}>
              {node.details.join("  ·  ")}
            </span>
          ) : null}
        </div>
        {metricKind !== "structural" ? (
          <div className="explain-plan-metric" title={metricTooltip}>
            <div className="explain-plan-bar-track" aria-hidden="true">
              <div
                className="explain-plan-bar-fill"
                data-warning={node.warning}
                style={{ width: `${Math.min(100, barWidth)}%` }}
              />
            </div>
            <span className="explain-plan-share">{shareText}</span>
          </div>
        ) : null}
      </div>
      {depth < 64 && node.children.map((child) => (
        <PlanTreeRow
          key={child.id}
          node={child}
          depth={depth + 1}
          selectedId={selectedId}
          metricKind={metricKind}
          onSelect={onSelect}
        />
      ))}
    </>
  );
}

export function ExplainPlanView({ plan, sql, onShowRaw }: ExplainPlanViewProps) {
  const { t } = useI18n();
  const [selectedNode, setSelectedNode] = useState<ExplainPlanNode>();

  return (
    <div className="explain-plan-frame">
      <div className="explain-plan-header">
        <div className="explain-plan-summary">
          <span className="explain-plan-badge">
            {plan.metricKind === "actualTime"
              ? t("explainPlan.modeActualTime")
              : plan.metricKind === "cost"
                ? t("explainPlan.modeEstimatedCost")
                : t("explainPlan.modeStructural")}
          </span>
          {plan.planningTimeMs !== undefined ? (
            <span className="explain-plan-stat">
              {t("explainPlan.planningTime", { value0: plan.planningTimeMs.toFixed(2) })}
            </span>
          ) : null}
          {plan.executionTimeMs !== undefined ? (
            <span className="explain-plan-stat">
              {t("explainPlan.executionTime", { value0: plan.executionTimeMs.toFixed(2) })}
            </span>
          ) : null}
          {plan.totalCost !== undefined && plan.executionTimeMs === undefined ? (
            <span className="explain-plan-stat">
              {t("explainPlan.totalCost", { value0: plan.totalCost.toFixed(2) })}
            </span>
          ) : null}
        </div>
        {onShowRaw ? (
          <button type="button" className="explain-plan-raw-toggle" onClick={onShowRaw}>
            {t("explainPlan.viewRawTable")}
          </button>
        ) : null}
      </div>

      {sql ? <pre className="explain-plan-sql">{sql}</pre> : null}

      <div className="explain-plan-content">
        <div className="explain-plan-tree" role="tree" aria-label={t("explainPlan.treeAria")}>
          {plan.roots.map((root) => (
            <PlanTreeRow
              key={root.id}
              node={root}
              depth={0}
              selectedId={selectedNode?.id}
              metricKind={plan.metricKind}
              onSelect={(node) => setSelectedNode((current) => (current?.id === node.id ? undefined : node))}
            />
          ))}
        </div>

        {selectedNode ? (
          <aside className="explain-plan-inspector" aria-label={t("explainPlan.nodeDetails")}>
            <header className="explain-plan-inspector-head">
              <strong>{selectedNode.joinType ? `${selectedNode.nodeType} (${selectedNode.joinType})` : selectedNode.nodeType}</strong>
              <button type="button" onClick={() => setSelectedNode(undefined)}>
                {t("business.close")}
              </button>
            </header>
            <dl className="explain-plan-props">
              {Object.entries(selectedNode.rawProperties).map(([key, value]) => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>
                    {value === null
                      ? "null"
                      : typeof value === "string" || typeof value === "number" || typeof value === "boolean"
                        ? String(value)
                        : JSON.stringify(value)}
                  </dd>
                </div>
              ))}
            </dl>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
