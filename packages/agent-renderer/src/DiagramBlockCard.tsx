import { useId, useMemo, useState } from "react";
import "./agent-renderer.css";
import { CodeBlockCard } from "./CodeBlockCard";
import { ModalSurface } from "./ModalSurface";
import { useAgentRendererHost } from "./host-adapter";
import {
  estimateTextWidth,
  isFlowchartEdgeObstructed,
  parseMermaidDiagram,
  splitLabelLines,
  truncateSvgLabel,
  type ErDiagramModel,
  type ErEntity,
  type FlowchartDiagramModel,
  type LayoutNode,
  type ParsedMermaidDiagram,
  type SequenceDiagramModel,
} from "./mermaid-parser";

function renderCenteredLabel(label: string, cx: number, cy: number, budget: number) {
  const lines = splitLabelLines(label);
  if (lines.length <= 1) {
    const displayLabel = truncateSvgLabel(lines[0] ?? label, budget);
    return (
      <>
        <text x={cx} y={cy} dominantBaseline="central" textAnchor="middle">
          {displayLabel}
        </text>
        {displayLabel !== label && <title>{label}</title>}
      </>
    );
  }
  const lineHeight = 16;
  const startY = cy - ((lines.length - 1) * lineHeight) / 2;
  const displayLines = lines.map((line) => truncateSvgLabel(line, budget));
  const truncated = displayLines.some((line, idx) => line !== lines[idx]);
  return (
    <>
      <text x={cx} y={startY} dominantBaseline="central" textAnchor="middle">
        {displayLines.map((line, idx) => (
          <tspan key={idx} x={cx} dy={idx === 0 ? 0 : lineHeight}>
            {line}
          </tspan>
        ))}
      </text>
      {truncated && <title>{label}</title>}
    </>
  );
}

function renderFlowchartNode(node: LayoutNode) {
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;

  if (node.shape === "circle" && node.label === "") {
    return (
      <g key={node.id} className="agent-diagram-node agent-diagram-node--terminal">
        <circle cx={cx} cy={cy} r={8} />
      </g>
    );
  }

  const labelBudget = node.shape === "diamond"
    ? Math.max(40, node.width * 0.68 - 12)
    : Math.max(44, node.width - 20);

  if (node.shape === "diamond") {
    const pts = `${cx},${node.y} ${node.x + node.width},${cy} ${cx},${node.y + node.height} ${node.x},${cy}`;
    return (
      <g key={node.id} className="agent-diagram-node agent-diagram-node--decision">
        <polygon points={pts} />
        {renderCenteredLabel(node.label, cx, cy, labelBudget)}
      </g>
    );
  }

  if (node.shape === "cylinder") {
    const ry = 5;
    const topY = node.y + ry + 1;
    const bottomY = node.y + node.height - ry;
    const bodyPath =
      `M ${node.x} ${topY} `
      + `L ${node.x} ${bottomY} `
      + `A ${node.width / 2} ${ry} 0 0 0 ${node.x + node.width} ${bottomY} `
      + `L ${node.x + node.width} ${topY}`;
    return (
      <g key={node.id} className="agent-diagram-node agent-diagram-node--db">
        <path d={bodyPath} />
        <ellipse cx={cx} cy={topY} rx={node.width / 2} ry={ry} />
        {renderCenteredLabel(node.label, cx, cy + 3, labelBudget)}
      </g>
    );
  }

  const rx = node.shape === "pill" || node.shape === "circle"
    ? node.height / 2
    : node.shape === "round"
      ? 10
      : 6;

  return (
    <g key={node.id} className="agent-diagram-node">
      <rect x={node.x} y={node.y} width={node.width} height={node.height} rx={rx} />
      {renderCenteredLabel(node.label, cx, cy, labelBudget)}
    </g>
  );
}

function FlowchartSvg({
  model,
  markerId,
  ariaLabel,
  fullscreen,
}: {
  model: FlowchartDiagramModel;
  markerId: string;
  ariaLabel: string;
  fullscreen?: boolean;
}) {
  const byId = useMemo(() => new Map(model.nodes.map((n) => [n.id, n])), [model.nodes]);

  // Pre-group unordered pairs so parallel/bidirectional edges separate cleanly
  const pairTotals = new Map<string, number>();
  const pairSeen = new Map<string, number>();
  for (const edge of model.edges) {
    if (edge.from === edge.to) continue;
    const pairKey = edge.from < edge.to ? `${edge.from}\0${edge.to}` : `${edge.to}\0${edge.from}`;
    pairTotals.set(pairKey, (pairTotals.get(pairKey) ?? 0) + 1);
  }

  const edgeLabels: Array<{ x: number; y: number; text: string; key: string }> = [];
  const subgraphs = model.subgraphs ?? [];
  let backChannelCount = 0;
  let jumpChannelCount = 0;

  return (
    <svg
      className="agent-diagram-svg"
      viewBox={`0 0 ${model.width} ${model.height}`}
      style={fullscreen ? { minWidth: Math.min(model.width, 640), width: "100%", maxWidth: Math.max(model.width * 1.4, 960) } : { maxWidth: model.width }}
      role="img"
      aria-label={ariaLabel}
    >
      <defs>
        <marker
          id={markerId}
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6.5"
          markerHeight="6.5"
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" className="agent-diagram-arrow" />
        </marker>
      </defs>

      {subgraphs.map((sg) => {
        const displayTitle = truncateSvgLabel(sg.label, sg.width - 24);
        return (
          <g key={`sg-${sg.id}`} className="agent-diagram-subgraph">
            <rect x={sg.x} y={sg.y} width={sg.width} height={sg.height} rx={10} />
            <text x={sg.x + 12} y={sg.y + 17} dominantBaseline="central">
              {displayTitle}
              {displayTitle !== sg.label && <title>{sg.label}</title>}
            </text>
          </g>
        );
      })}

      {model.edges.map((edge, idx) => {
        const from = byId.get(edge.from);
        const to = byId.get(edge.to);
        if (!from || !to) return null;

        let pathD: string;
        let labelX: number;
        let labelY: number;

        const geomBack = Boolean(edge.isBackEdge)
          || (model.direction === "TD"
            ? to.y + to.height / 2 <= from.y + from.height / 2
            : to.x + to.width / 2 <= from.x + from.width / 2);

        if (edge.from === edge.to) {
          // Explicit self-loop arc extending outside the right side of the node
          const sx = from.x + from.width;
          const sy1 = from.y + from.height * 0.3;
          const sy2 = from.y + from.height * 0.72;
          const loopOut = 34;
          pathD = `M ${sx} ${sy1} C ${sx + loopOut} ${sy1 - 12}, ${sx + loopOut} ${sy2 + 12}, ${sx + 2} ${sy2}`;
          labelX = sx + loopOut + 14;
          labelY = from.y + from.height / 2;
        } else if (geomBack) {
          // Route cycle / upward return edges outside the node & subgraph channel so they never cut through boxes
          const channelOffset = backChannelCount * 14;
          backChannelCount += 1;
          if (model.direction === "TD") {
            const x1 = from.x + from.width;
            const y1 = from.y + from.height / 2;
            const x2 = to.x + to.width;
            const y2 = to.y + to.height / 2;
            const spanMinY = Math.min(y1, y2);
            const spanMaxY = Math.max(y1, y2);
            let maxRight = Math.max(x1, x2);
            for (const n of model.nodes) {
              if (n.y + n.height >= spanMinY && n.y <= spanMaxY) maxRight = Math.max(maxRight, n.x + n.width);
            }
            for (const sg of subgraphs) {
              if (sg.y + sg.height >= spanMinY && sg.y <= spanMaxY) maxRight = Math.max(maxRight, sg.x + sg.width);
            }
            const outerX = Math.min(model.width - 10, maxRight + 24 + channelOffset);
            pathD = `M ${x1} ${y1} C ${outerX} ${y1}, ${outerX} ${y2}, ${x2 + 2} ${y2}`;
            labelX = outerX - 4;
            labelY = (y1 + y2) / 2;
          } else {
            const x1 = from.x + from.width / 2;
            const y1 = from.y + from.height;
            const x2 = to.x + to.width / 2;
            const y2 = to.y + to.height;
            const spanMinX = Math.min(x1, x2);
            const spanMaxX = Math.max(x1, x2);
            let maxBottom = Math.max(y1, y2);
            for (const n of model.nodes) {
              if (n.x + n.width >= spanMinX && n.x <= spanMaxX) maxBottom = Math.max(maxBottom, n.y + n.height);
            }
            for (const sg of subgraphs) {
              if (sg.x + sg.width >= spanMinX && sg.x <= spanMaxX) maxBottom = Math.max(maxBottom, sg.y + sg.height);
            }
            const outerY = Math.min(model.height - 10, maxBottom + 24 + channelOffset);
            pathD = `M ${x1} ${y1} C ${x1} ${outerY}, ${x2} ${outerY}, ${x2} ${y2 + 2}`;
            labelX = (x1 + x2) / 2;
            labelY = outerY - 4;
          }
        } else if (isFlowchartEdgeObstructed(from, to, model.nodes, model.direction)) {
          // Route long-span forward jumps cleanly along the opposite outer channel so they skip intermediate boxes
          const channelOffset = jumpChannelCount * 14;
          jumpChannelCount += 1;
          if (model.direction === "TD") {
            const x1 = from.x;
            const y1 = from.y + from.height / 2;
            const x2 = to.x;
            const y2 = to.y + to.height / 2;
            const spanMinY = Math.min(y1, y2);
            const spanMaxY = Math.max(y1, y2);
            let minLeft = Math.min(x1, x2);
            for (const n of model.nodes) {
              if (n.y + n.height >= spanMinY && n.y <= spanMaxY) minLeft = Math.min(minLeft, n.x);
            }
            for (const sg of subgraphs) {
              if (sg.y + sg.height >= spanMinY && sg.y <= spanMaxY) minLeft = Math.min(minLeft, sg.x);
            }
            const outerX = Math.max(10, minLeft - 24 - channelOffset);
            pathD = `M ${x1} ${y1} C ${outerX} ${y1}, ${outerX} ${y2}, ${x2 - 2} ${y2}`;
            labelX = outerX + 4;
            labelY = (y1 + y2) / 2;
          } else {
            const x1 = from.x + from.width / 2;
            const y1 = from.y;
            const x2 = to.x + to.width / 2;
            const y2 = to.y;
            const spanMinX = Math.min(x1, x2);
            const spanMaxX = Math.max(x1, x2);
            let minTop = Math.min(y1, y2);
            for (const n of model.nodes) {
              if (n.x + n.width >= spanMinX && n.x <= spanMaxX) minTop = Math.min(minTop, n.y);
            }
            for (const sg of subgraphs) {
              if (sg.x + sg.width >= spanMinX && sg.x <= spanMaxX) minTop = Math.min(minTop, sg.y);
            }
            const outerY = Math.max(10, minTop - 24 - channelOffset);
            pathD = `M ${x1} ${y1} C ${x1} ${outerY}, ${x2} ${outerY}, ${x2} ${y2 - 2}`;
            labelX = (x1 + x2) / 2;
            labelY = outerY + 4;
          }
        } else {
          const pairKey = edge.from < edge.to ? `${edge.from}\0${edge.to}` : `${edge.to}\0${edge.from}`;
          const total = pairTotals.get(pairKey) ?? 1;
          const occ = pairSeen.get(pairKey) ?? 0;
          pairSeen.set(pairKey, occ + 1);
          const offset = total > 1 ? (occ - (total - 1) / 2) * 24 : 0;

          if (model.direction === "TD") {
            const x1 = from.x + from.width / 2 + offset * 0.4;
            const y1 = from.y + from.height;
            const x2 = to.x + to.width / 2 + offset * 0.4;
            const y2 = to.y;
            const midY = (y1 + y2) / 2;
            pathD = `M ${x1} ${y1} C ${x1 + offset} ${midY}, ${x2 + offset} ${midY}, ${x2} ${y2}`;
            labelX = (x1 + x2) / 2 + offset * 0.75;
            labelY = midY;
          } else {
            const x1 = from.x + from.width;
            const y1 = from.y + from.height / 2 + offset * 0.4;
            const x2 = to.x;
            const y2 = to.y + to.height / 2 + offset * 0.4;
            const midX = (x1 + x2) / 2;
            pathD = `M ${x1} ${y1} C ${midX} ${y1 + offset}, ${midX} ${y2 + offset}, ${x2} ${y2}`;
            labelX = midX;
            labelY = (y1 + y2) / 2 + offset * 0.75;
          }
        }

        if (edge.label) {
          edgeLabels.push({ x: labelX, y: labelY, text: edge.label, key: `el-${idx}` });
        }

        return (
          <g key={`e-${idx}`} className="agent-diagram-edge">
            <path
              d={pathD}
              strokeDasharray={edge.dashed ? "5 4" : undefined}
              strokeWidth={edge.thick ? 2.2 : 1.5}
              markerEnd={edge.arrowless ? undefined : `url(#${markerId})`}
            />
          </g>
        );
      })}

      {model.nodes.map((node) => renderFlowchartNode(node))}

      {edgeLabels.map((lbl) => {
        const display = truncateSvgLabel(lbl.text, 160);
        const pillW = Math.max(44, estimateTextWidth(display) + 18);
        return (
          <g key={lbl.key} className="agent-diagram-edge-label">
            <rect
              x={lbl.x - pillW / 2}
              y={lbl.y - 10}
              width={pillW}
              height={20}
              rx={5}
            />
            <text x={lbl.x} y={lbl.y} dominantBaseline="central" textAnchor="middle">
              {display}
            </text>
            {display !== lbl.text && <title>{lbl.text}</title>}
          </g>
        );
      })}
    </svg>
  );
}

function SequenceSvg({
  model,
  markerId,
  ariaLabel,
  fullscreen,
}: {
  model: SequenceDiagramModel;
  markerId: string;
  ariaLabel: string;
  fullscreen?: boolean;
}) {
  const byId = useMemo(() => new Map(model.participants.map((p) => [p.id, p])), [model.participants]);

  return (
    <svg
      className="agent-diagram-svg"
      viewBox={`0 0 ${model.width} ${model.height}`}
      style={fullscreen ? { minWidth: Math.min(model.width, 640), width: "100%", maxWidth: Math.max(model.width * 1.4, 960) } : { maxWidth: model.width }}
      role="img"
      aria-label={ariaLabel}
    >
      <defs>
        <marker
          id={markerId}
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6.5"
          markerHeight="6.5"
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" className="agent-diagram-arrow" />
        </marker>
      </defs>

      {model.participants.map((p) => {
        const cx = p.x + p.width / 2;
        const display = truncateSvgLabel(p.label, p.width - 18);
        return (
          <g key={p.id}>
            <line
              x1={cx}
              y1={46}
              x2={cx}
              y2={model.height - 16}
              className="agent-diagram-lifeline"
            />
            <g className="agent-diagram-node">
              <rect x={p.x} y={12} width={p.width} height={34} rx={7} />
              <text x={cx} y={29} dominantBaseline="central" textAnchor="middle">
                {display}
              </text>
              {display !== p.label && <title>{p.label}</title>}
            </g>
          </g>
        );
      })}

      {model.messages.map((msg, idx) => {
        if (msg.kind === "divider") {
          const pillW = Math.min(model.width - 40, Math.max(72, estimateTextWidth(msg.label) + 20));
          const cx = model.width / 2;
          const display = truncateSvgLabel(msg.label, pillW - 16);
          return (
            <g key={`d-${idx}`} className="agent-diagram-edge-label">
              <line
                x1={20}
                y1={msg.y}
                x2={model.width - 20}
                y2={msg.y}
                className="agent-diagram-lifeline"
              />
              <rect x={cx - pillW / 2} y={msg.y - 10} width={pillW} height={20} rx={5} />
              <text x={cx} y={msg.y} dominantBaseline="central" textAnchor="middle">
                {display}
              </text>
            </g>
          );
        }

        const from = byId.get(msg.from);
        const to = byId.get(msg.to);
        if (!from || !to) return null;
        const x1 = from.x + from.width / 2;
        const x2 = to.x + to.width / 2;
        const midX = (x1 + x2) / 2;
        const selfLoop = msg.from === msg.to;
        const pathD = selfLoop
          ? `M ${x1} ${msg.y} C ${x1 + 42} ${msg.y}, ${x1 + 42} ${msg.y + 20}, ${x1 + 2} ${msg.y + 20}`
          : `M ${x1} ${msg.y} L ${x2} ${msg.y}`;
        const labelBudget = selfLoop ? 190 : Math.max(96, Math.abs(x2 - x1) - 16);
        const displayLabel = truncateSvgLabel(msg.label, labelBudget);
        return (
          <g key={`m-${idx}`} className="agent-diagram-edge">
            <path
              d={pathD}
              strokeDasharray={msg.dashed ? "5 4" : undefined}
              strokeWidth={1.5}
              markerEnd={`url(#${markerId})`}
            />
            {msg.label && (
              <text
                x={selfLoop ? x1 + 46 : midX}
                y={msg.y - 7}
                textAnchor={selfLoop ? "start" : "middle"}
                className="agent-diagram-seq-label"
              >
                {displayLabel}
                {displayLabel !== msg.label && <title>{msg.label}</title>}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function formatCardinalityBadge(raw: string): string {
  const hasMany = raw.includes("{") || raw.includes("}");
  const hasZero = raw.includes("o");
  if (hasMany && hasZero) return "0..*";
  if (hasMany) return "1..*";
  if (hasZero) return "0..1";
  return "1";
}

function boxBorderPoint(entity: ErEntity, targetX: number, targetY: number): { x: number; y: number } {
  const cx = entity.x + entity.width / 2;
  const cy = entity.y + entity.height / 2;
  const dx = targetX - cx;
  const dy = targetY - cy;
  if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return { x: cx, y: cy };
  const halfW = entity.width / 2;
  const halfH = entity.height / 2;
  const scaleX = Math.abs(dx) > 0.01 ? halfW / Math.abs(dx) : Number.POSITIVE_INFINITY;
  const scaleY = Math.abs(dy) > 0.01 ? halfH / Math.abs(dy) : Number.POSITIVE_INFINITY;
  const scale = Math.min(scaleX, scaleY);
  return { x: cx + dx * scale, y: cy + dy * scale };
}

function ErSvg({
  model,
  ariaLabel,
  fullscreen,
}: {
  model: ErDiagramModel;
  ariaLabel: string;
  fullscreen?: boolean;
}) {
  const byName = useMemo(() => new Map(model.entities.map((e) => [e.name, e])), [model.entities]);

  const pairTotals = new Map<string, number>();
  const pairSeen = new Map<string, number>();
  for (const rel of model.relations) {
    if (rel.from === rel.to) continue;
    const key = rel.from < rel.to ? `${rel.from}\0${rel.to}` : `${rel.to}\0${rel.from}`;
    pairTotals.set(key, (pairTotals.get(key) ?? 0) + 1);
  }

  const labelOverlays: Array<{
    key: string;
    x: number;
    y: number;
    label: string;
    cardFrom?: { x: number; y: number; text: string };
    cardTo?: { x: number; y: number; text: string };
  }> = [];

  return (
    <svg
      className="agent-diagram-svg"
      viewBox={`0 0 ${model.width} ${model.height}`}
      style={fullscreen ? { minWidth: Math.min(model.width, 640), width: "100%", maxWidth: Math.max(model.width * 1.4, 960) } : { maxWidth: model.width }}
      role="img"
      aria-label={ariaLabel}
    >
      {model.relations.map((rel, idx) => {
        const from = byName.get(rel.from);
        const to = byName.get(rel.to);
        if (!from || !to) return null;

        if (rel.from === rel.to) {
          const sx = from.x + from.width;
          const sy1 = from.y + 18;
          const sy2 = from.y + Math.min(from.height - 12, 46);
          const loopOut = 32;
          const pathD = `M ${sx} ${sy1} C ${sx + loopOut} ${sy1 - 12}, ${sx + loopOut} ${sy2 + 12}, ${sx} ${sy2}`;
          if (rel.label) {
            labelOverlays.push({
              key: `er-lbl-${idx}`,
              x: sx + loopOut + 10,
              y: (sy1 + sy2) / 2,
              label: rel.label,
            });
          }
          return (
            <g key={`er-${idx}`} className="agent-diagram-edge">
              <path d={pathD} strokeDasharray={rel.dashed ? "5 4" : undefined} strokeWidth={1.5} />
            </g>
          );
        }

        const c1x = from.x + from.width / 2;
        const c1y = from.y + from.height / 2;
        const c2x = to.x + to.width / 2;
        const c2y = to.y + to.height / 2;
        const p1 = boxBorderPoint(from, c2x, c2y);
        const p2 = boxBorderPoint(to, c1x, c1y);

        const pairKey = rel.from < rel.to ? `${rel.from}\0${rel.to}` : `${rel.to}\0${rel.from}`;
        const total = pairTotals.get(pairKey) ?? 1;
        const occ = pairSeen.get(pairKey) ?? 0;
        pairSeen.set(pairKey, occ + 1);

        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const nx = -dy / dist;
        const ny = dx / dist;

        // Curve long cross-entity lines or parallel lines so they avoid passing under intermediate boxes
        const sameRowSkip = Math.abs(c1y - c2y) < 16 && dist > 140;
        const curveMag = total > 1
          ? (occ - (total - 1) / 2) * 32
          : sameRowSkip
            ? -44
            : 0;
        const ctrlX = (p1.x + p2.x) / 2 + nx * curveMag;
        const ctrlY = (p1.y + p2.y) / 2 + ny * curveMag;
        const pathD = `M ${p1.x} ${p1.y} Q ${ctrlX} ${ctrlY} ${p2.x} ${p2.y}`;
        const midX = 0.25 * p1.x + 0.5 * ctrlX + 0.25 * p2.x;
        const midY = 0.25 * p1.y + 0.5 * ctrlY + 0.25 * p2.y;

        const ux = dx / dist;
        const uy = dy / dist;
        labelOverlays.push({
          key: `er-lbl-${idx}`,
          x: midX,
          y: midY,
          label: rel.label,
          cardFrom: {
            x: p1.x + ux * 16 + nx * 10,
            y: p1.y + uy * 16 + ny * 10,
            text: formatCardinalityBadge(rel.cardinalityFrom),
          },
          cardTo: {
            x: p2.x - ux * 16 + nx * 10,
            y: p2.y - uy * 16 + ny * 10,
            text: formatCardinalityBadge(rel.cardinalityTo),
          },
        });

        return (
          <g key={`er-${idx}`} className="agent-diagram-edge">
            <path d={pathD} strokeDasharray={rel.dashed ? "5 4" : undefined} strokeWidth={1.5} />
          </g>
        );
      })}

      {model.entities.map((entity) => {
        const r = 8;
        const headerPath =
          `M ${entity.x + r} ${entity.y} `
          + `H ${entity.x + entity.width - r} `
          + `A ${r} ${r} 0 0 1 ${entity.x + entity.width} ${entity.y + r} `
          + `V ${entity.y + 30} `
          + `H ${entity.x} `
          + `V ${entity.y + r} `
          + `A ${r} ${r} 0 0 1 ${entity.x + r} ${entity.y} Z`;
        const titleDisplay = truncateSvgLabel(entity.name, entity.width - 24);
        return (
          <g key={entity.name} className="agent-diagram-er-entity">
            <rect
              x={entity.x}
              y={entity.y}
              width={entity.width}
              height={entity.height}
              rx={r}
              className="agent-diagram-er-box"
            />
            <path d={headerPath} className="agent-diagram-er-head" />
            <line
              x1={entity.x}
              y1={entity.y + 30}
              x2={entity.x + entity.width}
              y2={entity.y + 30}
              className="agent-diagram-er-sep"
            />
            <rect
              x={entity.x}
              y={entity.y}
              width={entity.width}
              height={entity.height}
              rx={r}
              className="agent-diagram-er-frame"
            />
            <text
              x={entity.x + 12}
              y={entity.y + 15}
              dominantBaseline="central"
              className="agent-diagram-er-title"
            >
              {titleDisplay}
              {titleDisplay !== entity.name && <title>{entity.name}</title>}
            </text>
            {entity.attributes.map((attr, aIdx) => {
              const fullAttr = `${attr.key ? `${attr.key} · ` : ""}${attr.name}: ${attr.type}`;
              const displayAttr = truncateSvgLabel(fullAttr, entity.width - 24, true);
              return (
                <text
                  key={`${entity.name}-${attr.name}-${aIdx}`}
                  x={entity.x + 12}
                  y={entity.y + 46 + aIdx * 22}
                  dominantBaseline="central"
                  className="agent-diagram-er-attr"
                >
                  {displayAttr}
                  {displayAttr !== fullAttr && <title>{fullAttr}</title>}
                </text>
              );
            })}
          </g>
        );
      })}

      {/* Render relation labels & cardinalities above entity boxes so they are never occluded */}
      {labelOverlays.map((ov) => {
        const display = ov.label ? truncateSvgLabel(ov.label, 140) : "";
        const pillW = display ? Math.max(44, estimateTextWidth(display) + 18) : 0;
        return (
          <g key={ov.key}>
            {ov.cardFrom && (
              <text
                x={ov.cardFrom.x}
                y={ov.cardFrom.y}
                dominantBaseline="central"
                textAnchor="middle"
                className="agent-diagram-seq-label"
              >
                {ov.cardFrom.text}
              </text>
            )}
            {ov.cardTo && (
              <text
                x={ov.cardTo.x}
                y={ov.cardTo.y}
                dominantBaseline="central"
                textAnchor="middle"
                className="agent-diagram-seq-label"
              >
                {ov.cardTo.text}
              </text>
            )}
            {display && (
              <g className="agent-diagram-edge-label">
                <rect x={ov.x - pillW / 2} y={ov.y - 10} width={pillW} height={20} rx={5} />
                <text x={ov.x} y={ov.y} dominantBaseline="central" textAnchor="middle">
                  {display}
                </text>
                {display !== ov.label && <title>{ov.label}</title>}
              </g>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function DiagramCanvas({
  model,
  markerId,
  ariaLabel,
  fullscreen,
}: {
  model: ParsedMermaidDiagram;
  markerId: string;
  ariaLabel: string;
  fullscreen?: boolean;
}) {
  if (model.kind === "sequence") {
    return <SequenceSvg model={model} markerId={markerId} ariaLabel={ariaLabel} fullscreen={fullscreen} />;
  }
  if (model.kind === "er") {
    return <ErSvg model={model} ariaLabel={ariaLabel} fullscreen={fullscreen} />;
  }
  return <FlowchartSvg model={model} markerId={markerId} ariaLabel={ariaLabel} fullscreen={fullscreen} />;
}

export function DiagramBlockCard({
  code,
  unclosed = false,
  onCopy,
}: {
  code: string;
  unclosed?: boolean;
  onCopy: (text: string) => void;
}) {
  const { messages, renderIcon } = useAgentRendererHost();
  const markerId = useId();
  // Scope interactive state to the active `code` string so switching artifacts/blocks never leaks stale mode or fullscreen
  const [uiState, setUiState] = useState<{ code: string; mode: "preview" | "source"; fullscreen: boolean }>({
    code,
    mode: "preview",
    fullscreen: false,
  });

  const model = useMemo(() => (unclosed ? null : parseMermaidDiagram(code)), [code, unclosed]);

  if (!model) {
    return (
      <CodeBlockCard
        language="mermaid"
        code={code}
        unclosed={unclosed}
        onCopy={onCopy}
      />
    );
  }

  const viewMode = uiState.code === code ? uiState.mode : "preview";
  const isFullscreen = uiState.code === code && uiState.fullscreen;

  const kindLabel = messages.diagramKind[model.kind];
  const diagramAriaLabel = `${messages.diagramTitle} (${kindLabel})`;

  return (
    <div className="agent-diagram-card">
      <div className="agent-code-card-header">
        <div className="agent-code-card-meta">
          <span className="agent-code-card-lang">Mermaid</span>
          <span className="agent-code-card-lines">{kindLabel}</span>
        </div>
        <div className="agent-code-card-actions">
          <button
            type="button"
            className="agent-code-card-btn"
            aria-pressed={viewMode === "preview"}
            onClick={() => setUiState({ code, mode: "preview", fullscreen: false })}
          >
            {messages.diagramPreview}
          </button>
          <button
            type="button"
            className="agent-code-card-btn"
            aria-pressed={viewMode === "source"}
            onClick={() => setUiState({ code, mode: "source", fullscreen: false })}
          >
            {messages.diagramSource}
          </button>
          {viewMode === "preview" && (
            <button
              type="button"
              className="agent-code-card-btn"
              title={messages.enterFullscreen}
              aria-label={messages.enterFullscreen}
              onClick={() => setUiState({ code, mode: "preview", fullscreen: true })}
            >
              {renderIcon("expand")}
            </button>
          )}
          <button
            type="button"
            className="agent-code-card-btn"
            onClick={() => onCopy(code)}
          >
            {renderIcon("copy")}
            <span>{messages.copy}</span>
          </button>
        </div>
      </div>

      {viewMode === "preview" ? (
        <div className="agent-diagram-stage">
          <DiagramCanvas model={model} markerId={`${markerId}-inline`} ariaLabel={diagramAriaLabel} />
        </div>
      ) : (
        <div className="agent-code-card-body">
          <pre className="agent-code-pre">
            <code>
              {code.split("\n").map((line, idx) => (
                <div key={`src-${idx}`} className="agent-code-row">
                  <span className="agent-code-gutter" aria-hidden="true">{idx + 1}</span>
                  <span className="agent-code-line-text">{line || " "}</span>
                </div>
              ))}
            </code>
          </pre>
        </div>
      )}

      {isFullscreen && (
        <ModalSurface
          label={diagramAriaLabel}
          onDismiss={() => setUiState((prev) => ({ ...prev, code, fullscreen: false }))}
        >
          <div
            className="agent-lightbox-backdrop ds-surface"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) {
                setUiState((prev) => ({ ...prev, code, fullscreen: false }));
              }
            }}
          >
            <div className="agent-lightbox-sheet">
              <header className="agent-lightbox-head">
                <strong>{diagramAriaLabel}</strong>
                <div className="agent-lightbox-actions">
                  <button
                    type="button"
                    className="agent-code-card-btn"
                    onClick={() => onCopy(code)}
                  >
                    {renderIcon("copy")}
                    <span>{messages.copy}</span>
                  </button>
                  <button
                    type="button"
                    className="agent-lightbox-close"
                    data-modal-focus=""
                    aria-label={messages.close}
                    onClick={() => setUiState((prev) => ({ ...prev, code, fullscreen: false }))}
                  >
                    {renderIcon("close")}
                  </button>
                </div>
              </header>
              <div className="agent-lightbox-body">
                <DiagramCanvas model={model} markerId={`${markerId}-full`} ariaLabel={diagramAriaLabel} fullscreen />
              </div>
            </div>
          </div>
        </ModalSurface>
      )}
    </div>
  );
}
