export type MermaidDiagramKind = "flowchart" | "sequence" | "er" | "state";

export type FlowchartNodeShape = "rect" | "round" | "diamond" | "cylinder" | "pill" | "circle";

export interface LayoutNode {
  id: string;
  label: string;
  shape: FlowchartNodeShape;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutEdge {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
  thick?: boolean;
  arrowless?: boolean;
  isBackEdge?: boolean;
}

export interface LayoutSubgraph {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FlowchartDiagramModel {
  kind: "flowchart" | "state";
  direction: "TD" | "LR";
  width: number;
  height: number;
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  subgraphs?: LayoutSubgraph[];
}

export interface SequenceParticipant {
  id: string;
  label: string;
  x: number;
  width: number;
}

export interface SequenceMessage {
  kind?: "message" | "divider";
  from: string;
  to: string;
  label: string;
  dashed: boolean;
  y: number;
}

export interface SequenceDiagramModel {
  kind: "sequence";
  width: number;
  height: number;
  participants: SequenceParticipant[];
  messages: SequenceMessage[];
}

export interface ErEntity {
  name: string;
  attributes: Array<{ type: string; name: string; key?: string }>;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ErRelation {
  from: string;
  to: string;
  cardinalityFrom: string;
  cardinalityTo: string;
  label: string;
  dashed: boolean;
}

export interface ErDiagramModel {
  kind: "er";
  width: number;
  height: number;
  entities: ErEntity[];
  relations: ErRelation[];
}

export type ParsedMermaidDiagram =
  | FlowchartDiagramModel
  | SequenceDiagramModel
  | ErDiagramModel;

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function splitLabelLines(label: string): string[] {
  if (!label) return [];
  const lines = label
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 ? lines : [label.trim()];
}

function normalizeMermaidLabel(raw: string, multiline = true): string {
  const unquoted = stripQuotes(raw);
  if (!unquoted) return "";
  const withNewlines = unquoted
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/\\n/g, "\n");
  const lines = withNewlines
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  return multiline ? lines.join("\n") : lines.join(" ");
}

export function estimateTextWidth(text: string, mono = false): number {
  let units = 0;
  const asciiWidth = mono ? 7.6 : 7.4;
  const cjkWidth = mono ? 13.5 : 13;
  for (const ch of text) {
    units += ch.charCodeAt(0) > 0x2e7f ? cjkWidth : asciiWidth;
  }
  return Math.ceil(units);
}

export function truncateSvgLabel(text: string, maxWidthPx: number, mono = false): string {
  if (estimateTextWidth(text, mono) <= maxWidthPx) return text;
  const ellipsisW = estimateTextWidth("…", mono);
  const budget = Math.max(16, maxWidthPx - ellipsisW);
  const asciiWidth = mono ? 7.6 : 7.4;
  const cjkWidth = mono ? 13.5 : 13;
  let used = 0;
  let out = "";
  for (const ch of text) {
    const w = ch.charCodeAt(0) > 0x2e7f ? cjkWidth : asciiWidth;
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return out ? `${out.trimEnd()}…` : "…";
}

function parseNodeToken(raw: string): { id: string; label: string; shape: FlowchartNodeShape } | null {
  const token = raw.trim().replace(/:::[A-Za-z0-9_-]+$/, "").trim();
  if (!token) return null;
  const idMatch = /^([A-Za-z0-9_.-]+)\s*(.*)$/.exec(token);
  if (!idMatch) return null;
  const id = idMatch[1];
  const rest = idMatch[2].trim();
  if (!rest) return { id, label: id, shape: "rect" };
  // Cylinder: id[(label)]
  if (rest.startsWith("[(") && rest.endsWith(")]") && rest.length > 4) {
    return { id, label: normalizeMermaidLabel(rest.slice(2, -2)), shape: "cylinder" };
  }
  // Subroutine: id[[label]]
  if (rest.startsWith("[[") && rest.endsWith("]]") && rest.length > 4) {
    return { id, label: normalizeMermaidLabel(rest.slice(2, -2)), shape: "rect" };
  }
  // Hexagon: id{{label}}
  if (rest.startsWith("{{") && rest.endsWith("}}") && rest.length > 4) {
    return { id, label: normalizeMermaidLabel(rest.slice(2, -2)), shape: "diamond" };
  }
  // Pill: id([label])
  if (rest.startsWith("([") && rest.endsWith("])") && rest.length > 4) {
    return { id, label: normalizeMermaidLabel(rest.slice(2, -2)), shape: "pill" };
  }
  // Circle: id((label))
  if (rest.startsWith("((") && rest.endsWith("))") && rest.length > 4) {
    return { id, label: normalizeMermaidLabel(rest.slice(2, -2)), shape: "circle" };
  }
  // Parallelogram / trapezoid: id[/label/] or id[\label\]
  if (
    ((rest.startsWith("[/") && rest.endsWith("/]")) || (rest.startsWith("[\\") && rest.endsWith("\\]")))
    && rest.length > 4
  ) {
    return { id, label: normalizeMermaidLabel(rest.slice(2, -2)), shape: "rect" };
  }
  // Diamond: id{label}
  if (rest.startsWith("{") && rest.endsWith("}") && rest.length > 2) {
    return { id, label: normalizeMermaidLabel(rest.slice(1, -1)), shape: "diamond" };
  }
  // Rounded: id(label)
  if (rest.startsWith("(") && rest.endsWith(")") && rest.length > 2) {
    return { id, label: normalizeMermaidLabel(rest.slice(1, -1)), shape: "round" };
  }
  // Rect: id[label]
  if (rest.startsWith("[") && rest.endsWith("]") && rest.length > 2) {
    return { id, label: normalizeMermaidLabel(rest.slice(1, -1)), shape: "rect" };
  }
  return null;
}

function splitTopLevelStatements(line: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  let bracketDepth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      current += ch;
      if (ch === quote && line[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") bracketDepth += 1;
    else if ((ch === "]" || ch === ")" || ch === "}") && bracketDepth > 0) bracketDepth -= 1;
    if (ch === ";" && bracketDepth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

interface ParsedArrowSegment {
  label?: string;
  dashed: boolean;
  thick: boolean;
  arrowless: boolean;
  nextIndex: number;
}

function readNextFlowchartArrow(stmt: string, start: number): ParsedArrowSegment | null {
  const slice = stmt.slice(start);
  // Inline text arrow: -- text --> / -. text .-> / == text ==>
  const inlineTextMatch = /^\s*(--|-\.|==)\s+(.+?)\s+(--+>|-\.+->|\.+->|==+>)\s*/.exec(slice);
  if (inlineTextMatch) {
    const arrow = inlineTextMatch[3];
    return {
      label: normalizeMermaidLabel(inlineTextMatch[2], false),
      dashed: arrow.includes("."),
      thick: arrow.startsWith("=="),
      arrowless: false,
      nextIndex: start + inlineTextMatch[0].length,
    };
  }
  // Standard / pipe-labeled arrow: -->, --->, <--> , -.->, ==>, ---, -.-
  const stdMatch = /^\s*(<--+>|--+>|-\.+->|==+>|---+|-\.-+)\s*(?:\|([^|]+)\|\s*)?/.exec(slice);
  if (stdMatch) {
    const arrow = stdMatch[1];
    return {
      label: stdMatch[2] ? normalizeMermaidLabel(stdMatch[2], false) : undefined,
      dashed: arrow.includes("."),
      thick: arrow.startsWith("=="),
      arrowless: /^---+$/.test(arrow) || /^-\.-+$/.test(arrow),
      nextIndex: start + stdMatch[0].length,
    };
  }
  return null;
}

function readFlowchartNodeGroup(stmt: string, start: number): { tokens: string[]; nextIndex: number } | null {
  let cursor = start;
  while (cursor < stmt.length && /\s/.test(stmt[cursor])) cursor += 1;
  if (cursor >= stmt.length) return null;

  const tokens: string[] = [];
  while (cursor < stmt.length) {
    let i = cursor;
    let quote: string | null = null;
    let bracketDepth = 0;
    while (i < stmt.length) {
      const ch = stmt[i];
      if (quote) {
        if (ch === quote && stmt[i - 1] !== "\\") quote = null;
        i += 1;
        continue;
      }
      if (ch === "\"" || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === "[" || ch === "(" || ch === "{") {
        bracketDepth += 1;
        i += 1;
        continue;
      }
      if ((ch === "]" || ch === ")" || ch === "}") && bracketDepth > 0) {
        bracketDepth -= 1;
        i += 1;
        continue;
      }
      if (bracketDepth === 0) {
        if (ch === "&") break;
        // Stop before arrow operators
        if (
          (ch === "-" || ch === "=" || ch === "<")
          && readNextFlowchartArrow(stmt, i) !== null
        ) {
          break;
        }
      }
      i += 1;
    }
    const piece = stmt.slice(cursor, i).trim();
    if (!piece) break;
    tokens.push(piece);
    cursor = i;
    while (cursor < stmt.length && /\s/.test(stmt[cursor])) cursor += 1;
    if (stmt[cursor] === "&") {
      cursor += 1;
      while (cursor < stmt.length && /\s/.test(stmt[cursor])) cursor += 1;
      continue;
    }
    break;
  }

  return tokens.length > 0 ? { tokens, nextIndex: cursor } : null;
}

interface SubgraphSpec {
  id: string;
  label: string;
  nodeIds: string[];
}

function parseSubgraphHeader(stmt: string, fallbackIndex: number): { id: string; label: string } | null {
  const rest = stmt.replace(/^subgraph\b/i, "").trim();
  if (!rest) {
    const id = `subgraph_${fallbackIndex}`;
    return { id, label: id };
  }
  const idBracketMatch = /^([A-Za-z0-9_.-]+)\s*\[(.+)\]$/.exec(rest);
  if (idBracketMatch) {
    const id = idBracketMatch[1];
    const label = normalizeMermaidLabel(idBracketMatch[2], false) || id;
    return { id, label };
  }
  const label = normalizeMermaidLabel(rest, false);
  const id = /^[A-Za-z0-9_.-]+$/.test(rest) ? rest : `subgraph_${fallbackIndex}`;
  return { id, label: label || id };
}

function assignTopologicalLayers(
  itemIds: string[],
  edges: Array<{ from: string; to: string }>,
): { layerById: Map<string, number>; backEdgeIndices: Set<number> } {
  const outgoing = new Map<string, number[]>();
  const inDegree = new Map<string, number>();
  for (const id of itemIds) {
    outgoing.set(id, []);
    inDegree.set(id, 0);
  }
  edges.forEach((edge, idx) => {
    if (edge.from === edge.to) return;
    if (!outgoing.has(edge.from) || !inDegree.has(edge.to)) return;
    outgoing.get(edge.from)?.push(idx);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  });

  const backEdgeIndices = new Set<number>();
  const state = new Map<string, 0 | 1 | 2>();
  const dfs = (u: string) => {
    state.set(u, 1);
    for (const edgeIdx of outgoing.get(u) ?? []) {
      const v = edges[edgeIdx].to;
      const st = state.get(v) ?? 0;
      if (st === 1) {
        backEdgeIndices.add(edgeIdx);
      } else if (st === 0) {
        dfs(v);
      }
    }
    state.set(u, 2);
  };
  for (const id of itemIds) {
    if ((inDegree.get(id) ?? 0) === 0 && (state.get(id) ?? 0) === 0) dfs(id);
  }
  for (const id of itemIds) {
    if ((state.get(id) ?? 0) === 0) dfs(id);
  }

  const layerById = new Map<string, number>();
  for (const id of itemIds) layerById.set(id, 0);
  const maxPasses = Math.min(itemIds.length + 2, 48);
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let changed = false;
    edges.forEach((edge, idx) => {
      if (edge.from === edge.to || backEdgeIndices.has(idx)) return;
      const fromL = layerById.get(edge.from) ?? 0;
      const toL = layerById.get(edge.to) ?? 0;
      if (toL <= fromL) {
        layerById.set(edge.to, fromL + 1);
        changed = true;
      }
    });
    if (!changed) break;
  }

  return { layerById, backEdgeIndices };
}

export function isFlowchartEdgeObstructed(
  from: LayoutNode,
  to: LayoutNode,
  allNodes: LayoutNode[],
  direction: "TD" | "LR",
): boolean {
  if (direction === "TD") {
    const x1 = from.x + from.width / 2;
    const x2 = to.x + to.width / 2;
    const minX = Math.min(x1, x2) - 8;
    const maxX = Math.max(x1, x2) + 8;
    const yTop = from.y + from.height;
    const yBottom = to.y;
    if (yBottom <= yTop + 4) return false;
    return allNodes.some((other) =>
      other.id !== from.id
      && other.id !== to.id
      && other.y + other.height > yTop + 2
      && other.y < yBottom - 2
      && other.x + other.width > minX
      && other.x < maxX,
    );
  }
  const y1 = from.y + from.height / 2;
  const y2 = to.y + to.height / 2;
  const minY = Math.min(y1, y2) - 8;
  const maxY = Math.max(y1, y2) + 8;
  const xLeft = from.x + from.width;
  const xRight = to.x;
  if (xRight <= xLeft + 4) return false;
  return allNodes.some((other) =>
    other.id !== from.id
    && other.id !== to.id
    && other.x + other.width > xLeft + 2
    && other.x < xRight - 2
    && other.y + other.height > minY
    && other.y < maxY,
  );
}

function layoutLayeredGraph(
  kind: "flowchart" | "state",
  direction: "TD" | "LR",
  nodeOrder: string[],
  nodeMap: Map<string, { id: string; label: string; shape: FlowchartNodeShape }>,
  edges: LayoutEdge[],
  subgraphSpecs: SubgraphSpec[] = [],
): FlowchartDiagramModel | null {
  if (nodeOrder.length === 0) return null;

  const { layerById, backEdgeIndices } = assignTopologicalLayers(nodeOrder, edges);
  const annotatedEdges: LayoutEdge[] = edges.map((edge, idx) =>
    backEdgeIndices.has(idx) ? { ...edge, isBackEdge: true } : edge,
  );

  const pad = 24;
  const gapMain = direction === "LR" ? 68 : 54;
  const gapCross = direction === "LR" ? 24 : 32;

  const sized = new Map<string, { w: number; h: number }>();
  for (const id of nodeOrder) {
    const spec = nodeMap.get(id)!;
    if (spec.shape === "circle" && spec.label === "") {
      sized.set(id, { w: 20, h: 20 });
    } else {
      const lines = splitLabelLines(spec.label);
      const maxLineW = lines.length > 0 ? Math.max(...lines.map((line) => estimateTextWidth(line))) : 0;
      const padW = spec.shape === "diamond" ? 58 : 32;
      const lineHeight = 16;
      const w = Math.min(320, Math.max(92, maxLineW + padW));
      const h = spec.shape === "diamond"
        ? Math.max(50, lines.length * lineHeight + 24)
        : Math.max(38, lines.length * lineHeight + 18);
      sized.set(id, { w, h });
    }
  }

  const positioned = new Map<string, LayoutNode>();
  const layoutSubgraphs: LayoutSubgraph[] = [];
  let contentRight = 0;
  let contentBottom = 0;

  const activeSubgraphs = subgraphSpecs.filter((sg) => sg.nodeIds.length > 0);

  if (activeSubgraphs.length === 0) {
    const layers = new Map<number, string[]>();
    for (const id of nodeOrder) {
      const lvl = layerById.get(id) ?? 0;
      const bucket = layers.get(lvl) ?? [];
      bucket.push(id);
      layers.set(lvl, bucket);
    }
    const sortedLevels = Array.from(layers.keys()).sort((a, b) => a - b);

    if (direction === "TD") {
      const levelWidths = sortedLevels.map((lvl) => {
        const ids = layers.get(lvl) ?? [];
        return ids.reduce((acc, id, idx) => acc + (sized.get(id)?.w ?? 100) + (idx > 0 ? gapCross : 0), 0);
      });
      const maxRowWidth = Math.max(220, ...levelWidths);
      let cursorY = pad;
      sortedLevels.forEach((lvl, lIdx) => {
        const ids = layers.get(lvl) ?? [];
        const rowW = levelWidths[lIdx];
        const rowH = Math.max(...ids.map((id) => sized.get(id)?.h ?? 38));
        let cursorX = pad + (maxRowWidth - rowW) / 2;
        for (const id of ids) {
          const spec = nodeMap.get(id)!;
          const dim = sized.get(id)!;
          positioned.set(id, {
            ...spec,
            x: cursorX,
            y: cursorY + (rowH - dim.h) / 2,
            width: dim.w,
            height: dim.h,
          });
          cursorX += dim.w + gapCross;
        }
        cursorY += rowH + (lIdx < sortedLevels.length - 1 ? gapMain : 0);
      });
      contentRight = pad + maxRowWidth;
      contentBottom = cursorY;
    } else {
      const levelHeights = sortedLevels.map((lvl) => {
        const ids = layers.get(lvl) ?? [];
        return ids.reduce((acc, id, idx) => acc + (sized.get(id)?.h ?? 38) + (idx > 0 ? gapCross : 0), 0);
      });
      const maxColHeight = Math.max(120, ...levelHeights);
      let cursorX = pad;
      sortedLevels.forEach((lvl, lIdx) => {
        const ids = layers.get(lvl) ?? [];
        const colH = levelHeights[lIdx];
        const colW = Math.max(...ids.map((id) => sized.get(id)?.w ?? 100));
        let cursorY = pad + (maxColHeight - colH) / 2;
        for (const id of ids) {
          const spec = nodeMap.get(id)!;
          const dim = sized.get(id)!;
          positioned.set(id, {
            ...spec,
            x: cursorX + (colW - dim.w) / 2,
            y: cursorY,
            width: dim.w,
            height: dim.h,
          });
          cursorY += dim.h + gapCross;
        }
        cursorX += colW + (lIdx < sortedLevels.length - 1 ? gapMain : 0);
      });
      contentRight = cursorX;
      contentBottom = pad + maxColHeight;
    }
  } else {
    // Cluster-aware layout: lay out each subgraph's members cleanly inside its box,
    // then layer subgraphs & standalone nodes as non-overlapping macro clusters.
    const nodeToCluster = new Map<string, string>();
    const clusterOrder: string[] = [];
    const clusterSpecs = new Map<string, {
      id: string;
      subgraph?: SubgraphSpec;
      width: number;
      height: number;
      localNodes: Array<{ id: string; x: number; y: number; width: number; height: number }>;
    }>();

    const clusterPadX = 16;
    const clusterPadBottom = 16;
    const clusterHeaderH = 30;
    const innerGapMain = direction === "LR" ? 44 : 28;
    const innerGapCross = 20;

    for (const sg of activeSubgraphs) {
      const clusterId = `sg:${sg.id}`;
      clusterOrder.push(clusterId);
      for (const nodeId of sg.nodeIds) nodeToCluster.set(nodeId, clusterId);

      const innerLayers = new Map<number, string[]>();
      for (const nodeId of sg.nodeIds) {
        const lvl = layerById.get(nodeId) ?? 0;
        const bucket = innerLayers.get(lvl) ?? [];
        bucket.push(nodeId);
        innerLayers.set(lvl, bucket);
      }
      const sortedInner = Array.from(innerLayers.keys()).sort((a, b) => a - b);
      const localNodes: Array<{ id: string; x: number; y: number; width: number; height: number }> = [];
      const titleMinW = estimateTextWidth(sg.label) + 32;

      if (direction === "TD") {
        const rowWidths = sortedInner.map((lvl) => {
          const ids = innerLayers.get(lvl) ?? [];
          return ids.reduce((acc, id, idx) => acc + (sized.get(id)?.w ?? 100) + (idx > 0 ? innerGapCross : 0), 0);
        });
        const innerMaxW = Math.max(titleMinW - clusterPadX * 2, ...rowWidths);
        const clusterW = Math.max(titleMinW, innerMaxW + clusterPadX * 2);
        let cy = clusterHeaderH + 8;
        sortedInner.forEach((lvl, rIdx) => {
          const ids = innerLayers.get(lvl) ?? [];
          const rowW = rowWidths[rIdx];
          const rowH = Math.max(...ids.map((id) => sized.get(id)?.h ?? 38));
          let cx = (clusterW - rowW) / 2;
          for (const id of ids) {
            const dim = sized.get(id)!;
            localNodes.push({ id, x: cx, y: cy + (rowH - dim.h) / 2, width: dim.w, height: dim.h });
            cx += dim.w + innerGapCross;
          }
          cy += rowH + (rIdx < sortedInner.length - 1 ? innerGapMain : 0);
        });
        clusterSpecs.set(clusterId, {
          id: clusterId,
          subgraph: sg,
          width: clusterW,
          height: cy + clusterPadBottom,
          localNodes,
        });
      } else {
        const colHeights = sortedInner.map((lvl) => {
          const ids = innerLayers.get(lvl) ?? [];
          return ids.reduce((acc, id, idx) => acc + (sized.get(id)?.h ?? 38) + (idx > 0 ? innerGapCross : 0), 0);
        });
        const innerMaxH = Math.max(48, ...colHeights);
        let cx = clusterPadX;
        sortedInner.forEach((lvl, cIdx) => {
          const ids = innerLayers.get(lvl) ?? [];
          const colH = colHeights[cIdx];
          const colW = Math.max(...ids.map((id) => sized.get(id)?.w ?? 100));
          let cy = clusterHeaderH + 8 + (innerMaxH - colH) / 2;
          for (const id of ids) {
            const dim = sized.get(id)!;
            localNodes.push({ id, x: cx + (colW - dim.w) / 2, y: cy, width: dim.w, height: dim.h });
            cy += dim.h + innerGapCross;
          }
          cx += colW + (cIdx < sortedInner.length - 1 ? innerGapMain : 0);
        });
        const clusterW = Math.max(titleMinW, cx + clusterPadX);
        clusterSpecs.set(clusterId, {
          id: clusterId,
          subgraph: sg,
          width: clusterW,
          height: clusterHeaderH + 8 + innerMaxH + clusterPadBottom,
          localNodes,
        });
      }
    }

    for (const id of nodeOrder) {
      if (nodeToCluster.has(id)) continue;
      const clusterId = `node:${id}`;
      nodeToCluster.set(id, clusterId);
      clusterOrder.push(clusterId);
      const dim = sized.get(id)!;
      clusterSpecs.set(clusterId, {
        id: clusterId,
        width: dim.w,
        height: dim.h,
        localNodes: [{ id, x: 0, y: 0, width: dim.w, height: dim.h }],
      });
    }

    const macroEdgeSet = new Set<string>();
    const macroEdges: Array<{ from: string; to: string }> = [];
    for (const edge of edges) {
      const fromC = nodeToCluster.get(edge.from);
      const toC = nodeToCluster.get(edge.to);
      if (!fromC || !toC || fromC === toC) continue;
      const key = `${fromC}\0${toC}`;
      if (macroEdgeSet.has(key)) continue;
      macroEdgeSet.add(key);
      macroEdges.push({ from: fromC, to: toC });
    }

    const { layerById: macroLayerById } = assignTopologicalLayers(clusterOrder, macroEdges);
    const macroLayers = new Map<number, string[]>();
    for (const cid of clusterOrder) {
      const lvl = macroLayerById.get(cid) ?? 0;
      const bucket = macroLayers.get(lvl) ?? [];
      bucket.push(cid);
      macroLayers.set(lvl, bucket);
    }
    const sortedMacroLevels = Array.from(macroLayers.keys()).sort((a, b) => a - b);
    const macroGapMain = direction === "LR" ? 56 : 42;
    const macroGapCross = 32;

    if (direction === "TD") {
      const levelWidths = sortedMacroLevels.map((lvl) => {
        const ids = macroLayers.get(lvl) ?? [];
        return ids.reduce((acc, cid, idx) => acc + (clusterSpecs.get(cid)?.width ?? 120) + (idx > 0 ? macroGapCross : 0), 0);
      });
      const maxRowWidth = Math.max(240, ...levelWidths);
      let cursorY = pad;
      sortedMacroLevels.forEach((lvl, lIdx) => {
        const ids = macroLayers.get(lvl) ?? [];
        const rowW = levelWidths[lIdx];
        const rowH = Math.max(...ids.map((cid) => clusterSpecs.get(cid)?.height ?? 48));
        let cursorX = pad + (maxRowWidth - rowW) / 2;
        for (const cid of ids) {
          const cSpec = clusterSpecs.get(cid)!;
          const cy = cursorY + (rowH - cSpec.height) / 2;
          if (cSpec.subgraph) {
            layoutSubgraphs.push({
              id: cSpec.subgraph.id,
              label: cSpec.subgraph.label,
              x: cursorX,
              y: cy,
              width: cSpec.width,
              height: cSpec.height,
            });
          }
          for (const ln of cSpec.localNodes) {
            const spec = nodeMap.get(ln.id)!;
            positioned.set(ln.id, {
              ...spec,
              x: cursorX + ln.x,
              y: cy + ln.y,
              width: ln.width,
              height: ln.height,
            });
          }
          cursorX += cSpec.width + macroGapCross;
        }
        cursorY += rowH + (lIdx < sortedMacroLevels.length - 1 ? macroGapMain : 0);
      });
      contentRight = pad + maxRowWidth;
      contentBottom = cursorY;
    } else {
      const levelHeights = sortedMacroLevels.map((lvl) => {
        const ids = macroLayers.get(lvl) ?? [];
        return ids.reduce((acc, cid, idx) => acc + (clusterSpecs.get(cid)?.height ?? 48) + (idx > 0 ? macroGapCross : 0), 0);
      });
      const maxColHeight = Math.max(140, ...levelHeights);
      let cursorX = pad;
      sortedMacroLevels.forEach((lvl, lIdx) => {
        const ids = macroLayers.get(lvl) ?? [];
        const colH = levelHeights[lIdx];
        const colW = Math.max(...ids.map((cid) => clusterSpecs.get(cid)?.width ?? 120));
        let cursorY = pad + (maxColHeight - colH) / 2;
        for (const cid of ids) {
          const cSpec = clusterSpecs.get(cid)!;
          const cx = cursorX + (colW - cSpec.width) / 2;
          if (cSpec.subgraph) {
            layoutSubgraphs.push({
              id: cSpec.subgraph.id,
              label: cSpec.subgraph.label,
              x: cx,
              y: cursorY,
              width: cSpec.width,
              height: cSpec.height,
            });
          }
          for (const ln of cSpec.localNodes) {
            const spec = nodeMap.get(ln.id)!;
            positioned.set(ln.id, {
              ...spec,
              x: cx + ln.x,
              y: cursorY + ln.y,
              width: ln.width,
              height: ln.height,
            });
          }
          cursorY += cSpec.height + macroGapCross;
        }
        cursorX += colW + (lIdx < sortedMacroLevels.length - 1 ? macroGapMain : 0);
      });
      contentRight = cursorX;
      contentBottom = pad + maxColHeight;
    }
  }

  // Reserve side channels for backward/self-loop edges and obstructed long-span forward edges
  const positionedNodes = nodeOrder.map((id) => positioned.get(id)!);
  let backwardCount = 0;
  let obstructedForwardCount = 0;
  for (const edge of annotatedEdges) {
    const from = positioned.get(edge.from);
    const to = positioned.get(edge.to);
    if (!from || !to) continue;
    if (edge.from === edge.to) {
      backwardCount += 1;
      continue;
    }
    const geomBack = Boolean(edge.isBackEdge)
      || (direction === "TD"
        ? to.y + to.height / 2 <= from.y + from.height / 2
        : to.x + to.width / 2 <= from.x + from.width / 2);
    if (geomBack) {
      backwardCount += 1;
    } else if (isFlowchartEdgeObstructed(from, to, positionedNodes, direction)) {
      obstructedForwardCount += 1;
    }
  }

  const extraLeftPad = direction === "TD" && obstructedForwardCount > 0
    ? Math.min(104, 48 + (obstructedForwardCount - 1) * 14)
    : 0;
  const extraTopPad = direction === "LR" && obstructedForwardCount > 0
    ? Math.min(88, 44 + (obstructedForwardCount - 1) * 14)
    : 0;
  const extraRightPad = direction === "TD" && backwardCount > 0
    ? Math.min(112, 64 + (backwardCount - 1) * 14)
    : (backwardCount > 0 ? 52 : 0);
  const extraBottomPad = direction === "LR" && backwardCount > 0
    ? Math.min(104, 52 + (backwardCount - 1) * 14)
    : 0;

  if (extraLeftPad > 0 || extraTopPad > 0) {
    for (const node of positionedNodes) {
      node.x += extraLeftPad;
      node.y += extraTopPad;
    }
    for (const sg of layoutSubgraphs) {
      sg.x += extraLeftPad;
      sg.y += extraTopPad;
    }
  }

  return {
    kind,
    direction,
    width: Math.ceil(contentRight + extraLeftPad + pad + extraRightPad),
    height: Math.ceil(contentBottom + extraTopPad + pad + extraBottomPad),
    nodes: positionedNodes,
    edges: annotatedEdges,
    ...(layoutSubgraphs.length > 0 ? { subgraphs: layoutSubgraphs } : {}),
  };
}

function parseFlowchart(lines: string[], header: string): FlowchartDiagramModel | null {
  const dirMatch = /\b(TD|TB|BT|LR|RL)\b/i.exec(header);
  const rawDir = (dirMatch?.[1] ?? "TD").toUpperCase();
  const direction: "TD" | "LR" = rawDir === "LR" || rawDir === "RL" ? "LR" : "TD";

  const nodeMap = new Map<string, { id: string; label: string; shape: FlowchartNodeShape }>();
  const nodeOrder: string[] = [];
  const rawEdges: LayoutEdge[] = [];

  const subgraphOrder: string[] = [];
  const subgraphMap = new Map<string, SubgraphSpec>();
  const subgraphStack: string[] = [];
  const nodeSubgraph = new Map<string, string>();
  let subgraphCounter = 0;

  const registerNode = (parsed: { id: string; label: string; shape: FlowchartNodeShape }) => {
    const existing = nodeMap.get(parsed.id);
    if (!existing) {
      nodeOrder.push(parsed.id);
      nodeMap.set(parsed.id, parsed);
    } else if (existing.label === existing.id && parsed.label !== parsed.id) {
      nodeMap.set(parsed.id, parsed);
    }
    if (subgraphStack.length > 0 && !nodeSubgraph.has(parsed.id)) {
      const topSgId = subgraphStack[0];
      nodeSubgraph.set(parsed.id, topSgId);
      subgraphMap.get(topSgId)?.nodeIds.push(parsed.id);
    }
  };

  for (const rawLine of lines) {
    const stripped = rawLine.replace(/%%.*$/, "").trim();
    if (!stripped) continue;

    for (const stmt of splitTopLevelStatements(stripped)) {
      if (!stmt) continue;

      if (/^subgraph\b/i.test(stmt)) {
        subgraphCounter += 1;
        const parsedSg = parseSubgraphHeader(stmt, subgraphCounter);
        if (parsedSg) {
          if (subgraphStack.length === 0) {
            if (!subgraphMap.has(parsedSg.id)) {
              subgraphOrder.push(parsedSg.id);
              subgraphMap.set(parsedSg.id, { id: parsedSg.id, label: parsedSg.label, nodeIds: [] });
            }
            subgraphStack.push(parsedSg.id);
          } else {
            // Nested subgraph shares the top-level cluster container to guarantee non-overlapping boxes
            subgraphStack.push(subgraphStack[0]);
          }
        }
        continue;
      }

      if (/^end$/i.test(stmt)) {
        if (subgraphStack.length > 0) subgraphStack.pop();
        continue;
      }

      if (/^(?:classDef|class|style|linkStyle|click|direction)\b/i.test(stmt)) {
        continue;
      }

      // Parse chained edge statements: A[Start] --> B[Mid] -->|ok| C & D
      const firstGroup = readFlowchartNodeGroup(stmt, 0);
      if (!firstGroup) continue;
      const firstArrow = readNextFlowchartArrow(stmt, firstGroup.nextIndex);
      if (!firstArrow) {
        if (firstGroup.tokens.length === 1) {
          const standalone = parseNodeToken(firstGroup.tokens[0]);
          if (standalone) registerNode(standalone);
        }
        continue;
      }

      let currentTokens = firstGroup.tokens;
      let arrow: ParsedArrowSegment | null = firstArrow;
      while (arrow) {
        const nextGroup = readFlowchartNodeGroup(stmt, arrow.nextIndex);
        if (!nextGroup) break;
        const parsedFrom = currentTokens
          .map((tok) => parseNodeToken(tok))
          .filter((n): n is NonNullable<typeof n> => n !== null);
        const parsedTo = nextGroup.tokens
          .map((tok) => parseNodeToken(tok))
          .filter((n): n is NonNullable<typeof n> => n !== null);
        for (const fromNode of parsedFrom) {
          if (!subgraphMap.has(fromNode.id)) registerNode(fromNode);
        }
        for (const toNode of parsedTo) {
          if (!subgraphMap.has(toNode.id)) registerNode(toNode);
        }
        for (const fromNode of parsedFrom) {
          for (const toNode of parsedTo) {
            rawEdges.push({
              from: fromNode.id,
              to: toNode.id,
              label: arrow.label,
              dashed: arrow.dashed,
              thick: arrow.thick,
              arrowless: arrow.arrowless,
            });
          }
        }
        currentTokens = nextGroup.tokens;
        arrow = readNextFlowchartArrow(stmt, nextGroup.nextIndex);
      }
    }
  }

  // Resolve any edge that targets a subgraph ID directly to its boundary member node
  const edges: LayoutEdge[] = [];
  for (const edge of rawEdges) {
    const fromSg = subgraphMap.get(edge.from);
    const toSg = subgraphMap.get(edge.to);
    const fromId = fromSg && fromSg.nodeIds.length > 0 && !nodeMap.has(edge.from)
      ? fromSg.nodeIds[fromSg.nodeIds.length - 1]
      : edge.from;
    const toId = toSg && toSg.nodeIds.length > 0 && !nodeMap.has(edge.to)
      ? toSg.nodeIds[0]
      : edge.to;
    if (nodeMap.has(fromId) && nodeMap.has(toId)) {
      edges.push({ ...edge, from: fromId, to: toId });
    }
  }

  const subgraphs = subgraphOrder
    .map((id) => subgraphMap.get(id)!)
    .filter((sg) => sg.nodeIds.length > 0);

  return layoutLayeredGraph("flowchart", direction, nodeOrder, nodeMap, edges, subgraphs);
}

function parseStateDiagram(lines: string[]): FlowchartDiagramModel | null {
  const nodeMap = new Map<string, { id: string; label: string; shape: FlowchartNodeShape }>();
  const nodeOrder: string[] = [];
  const edges: LayoutEdge[] = [];
  let direction: "TD" | "LR" = "TD";
  let endCounter = 0;

  const ensureState = (rawId: string, isTarget: boolean): string => {
    if (rawId === "[*]") {
      const id = isTarget ? `__end_${(endCounter += 1)}` : "__start";
      if (!nodeMap.has(id)) {
        nodeOrder.push(id);
        nodeMap.set(id, { id, label: "", shape: "circle" });
      }
      return id;
    }
    if (!nodeMap.has(rawId)) {
      nodeOrder.push(rawId);
      nodeMap.set(rawId, { id: rawId, label: rawId, shape: "round" });
    }
    return rawId;
  };

  for (const rawLine of lines) {
    const clean = rawLine.replace(/%%.*$/, "").trim();
    if (!clean || clean === "{" || clean === "}") continue;
    const dirMatch = /^direction\s+(TD|TB|BT|LR|RL)\b/i.exec(clean);
    if (dirMatch) {
      const d = dirMatch[1].toUpperCase();
      direction = d === "LR" || d === "RL" ? "LR" : "TD";
      continue;
    }
    const trans = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(clean);
    if (trans) {
      const from = ensureState(trans[1], false);
      const to = ensureState(trans[2], true);
      edges.push({ from, to, label: trans[3]?.trim() });
      continue;
    }
    const desc = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(clean);
    if (desc) {
      if (!nodeMap.has(desc[2])) nodeOrder.push(desc[2]);
      nodeMap.set(desc[2], { id: desc[2], label: desc[1], shape: "round" });
    }
  }

  return layoutLayeredGraph("state", direction, nodeOrder, nodeMap, edges);
}

function parseSequenceDiagram(lines: string[]): SequenceDiagramModel | null {
  const participantOrder: string[] = [];
  const participantLabels = new Map<string, string>();
  const rawMessages: Array<{ kind?: "message" | "divider"; from: string; to: string; label: string; dashed: boolean }> = [];

  const ensureParticipant = (id: string, label?: string) => {
    if (!participantLabels.has(id)) {
      participantOrder.push(id);
      participantLabels.set(id, label ?? id);
    } else if (label) {
      participantLabels.set(id, label);
    }
  };

  const declRe = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i;
  const msgRe = /^([A-Za-z0-9_.-]+)\s*(-->>|->>|-->|->|--x|-x)[+-]?\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/;
  const controlRe = /^(alt|else|opt|loop|par|and|critical|break)\b\s*(.*)$/i;
  const noteRe = /^note\s+(?:left of|right of|over)\s+[^:]+:\s*(.+)$/i;

  for (const rawLine of lines) {
    const clean = rawLine.replace(/%%.*$/, "").trim();
    if (!clean || /^end$/i.test(clean) || /^(?:activate|deactivate|autonumber)\b/i.test(clean)) {
      continue;
    }
    const decl = declRe.exec(clean);
    if (decl) {
      ensureParticipant(decl[1], decl[2] ? normalizeMermaidLabel(decl[2], false) : decl[1]);
      continue;
    }
    const msg = msgRe.exec(clean);
    if (msg) {
      ensureParticipant(msg[1]);
      ensureParticipant(msg[3]);
      rawMessages.push({
        kind: "message",
        from: msg[1],
        to: msg[3],
        label: normalizeMermaidLabel(msg[4], false),
        dashed: msg[2].startsWith("--"),
      });
      continue;
    }
    const ctrl = controlRe.exec(clean);
    if (ctrl) {
      const label = ctrl[2].trim() ? `${ctrl[1].toLowerCase()}: ${ctrl[2].trim()}` : ctrl[1].toLowerCase();
      rawMessages.push({
        kind: "divider",
        from: "",
        to: "",
        label,
        dashed: true,
      });
      continue;
    }
    const note = noteRe.exec(clean);
    if (note) {
      rawMessages.push({
        kind: "divider",
        from: "",
        to: "",
        label: note[1].trim(),
        dashed: false,
      });
    }
  }

  if (participantOrder.length === 0) return null;

  const padX = 24;
  const indexById = new Map<string, number>();
  participantOrder.forEach((id, idx) => indexById.set(id, idx));

  const widths = participantOrder.map((id) => {
    const label = participantLabels.get(id) ?? id;
    return Math.min(180, Math.max(96, estimateTextWidth(label) + 28));
  });

  // Compute dynamic gap between adjacent columns so message labels fit cleanly without colliding
  const gaps = new Array<number>(Math.max(0, participantOrder.length - 1)).fill(44);
  let extraRightMargin = 0;
  for (const msg of rawMessages) {
    if (msg.kind === "divider") continue;
    const i1 = indexById.get(msg.from);
    const i2 = indexById.get(msg.to);
    if (i1 === undefined || i2 === undefined) continue;
    const labelW = estimateTextWidth(msg.label);
    if (i1 === i2) {
      if (i1 === participantOrder.length - 1) {
        extraRightMargin = Math.max(extraRightMargin, 54 + Math.min(200, labelW));
      } else {
        gaps[i1] = Math.max(gaps[i1], Math.min(180, 56 + labelW - widths[i1] / 2));
      }
      continue;
    }
    const leftIdx = Math.min(i1, i2);
    const rightIdx = Math.max(i1, i2);
    if (rightIdx === leftIdx + 1) {
      const neededCenterDist = Math.min(280, labelW + 32);
      const baseHalfWidths = (widths[leftIdx] + widths[rightIdx]) / 2;
      gaps[leftIdx] = Math.max(gaps[leftIdx], neededCenterDist - baseHalfWidths);
    }
  }

  let cursorX = padX;
  const participants: SequenceParticipant[] = participantOrder.map((id, idx) => {
    const label = participantLabels.get(id) ?? id;
    const width = widths[idx];
    const entry: SequenceParticipant = { id, label, x: cursorX, width };
    cursorX += width + (gaps[idx] ?? 0);
    return entry;
  });

  const startY = 74;
  const stepY = 44;
  const messages: SequenceMessage[] = rawMessages.map((msg, idx) => ({
    ...msg,
    y: startY + idx * stepY,
  }));

  return {
    kind: "sequence",
    width: Math.ceil(Math.max(280, cursorX + padX + extraRightMargin)),
    height: Math.ceil(startY + Math.max(1, messages.length) * stepY + 34),
    participants,
    messages,
  };
}

function parseErDiagram(lines: string[]): ErDiagramModel | null {
  const entityOrder: string[] = [];
  const entityAttrs = new Map<string, Array<{ type: string; name: string; key?: string }>>();
  const relations: ErRelation[] = [];

  const ensureEntity = (name: string) => {
    if (!entityAttrs.has(name)) {
      entityOrder.push(name);
      entityAttrs.set(name, []);
    }
  };

  let currentEntity: string | null = null;
  const relRe = /^([A-Za-z0-9_-]+)\s+([|}o]{2})(--|\.\.)([|{o]{2})\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/;
  const entityStartRe = /^([A-Za-z0-9_-]+)\s*\{$/;

  for (const rawLine of lines) {
    const clean = rawLine.replace(/%%.*$/, "").trim();
    if (!clean) continue;

    if (currentEntity) {
      if (clean === "}") {
        currentEntity = null;
        continue;
      }
      const parts = clean.split(/\s+/);
      if (parts.length >= 2) {
        const keyToken = parts[2] && /^(PK|FK|UK)$/i.test(parts[2]) ? parts[2].toUpperCase() : undefined;
        entityAttrs.get(currentEntity)?.push({
          type: parts[0],
          name: parts[1],
          key: keyToken,
        });
      }
      continue;
    }

    const entityStart = entityStartRe.exec(clean);
    if (entityStart) {
      ensureEntity(entityStart[1]);
      currentEntity = entityStart[1];
      continue;
    }

    const rel = relRe.exec(clean);
    if (rel) {
      ensureEntity(rel[1]);
      ensureEntity(rel[5]);
      relations.push({
        from: rel[1],
        to: rel[5],
        cardinalityFrom: rel[2],
        cardinalityTo: rel[4],
        dashed: rel[3] === "..",
        label: stripQuotes(rel[6]),
      });
    }
  }

  if (entityOrder.length === 0) return null;

  const pad = 24;
  const colCount = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(entityOrder.length))));
  const gapX = 64;
  const gapY = 48;

  const boxDims = entityOrder.map((name) => {
    const attrs = entityAttrs.get(name) ?? [];
    const maxLineW = Math.max(
      estimateTextWidth(name) + 28,
      ...attrs.map((a) =>
        estimateTextWidth(`${a.key ? `${a.key} · ` : ""}${a.name}: ${a.type}`, true) + 28,
      ),
    );
    const width = Math.min(280, Math.max(152, maxLineW));
    const height = 34 + Math.max(1, attrs.length) * 22 + 10;
    return { name, attrs, width, height };
  });

  const entities: ErEntity[] = [];
  const colWidths = new Array<number>(colCount).fill(0);
  const rowCount = Math.ceil(boxDims.length / colCount);
  const rowHeights = new Array<number>(rowCount).fill(0);

  boxDims.forEach((dim, idx) => {
    const c = idx % colCount;
    const r = Math.floor(idx / colCount);
    colWidths[c] = Math.max(colWidths[c], dim.width);
    rowHeights[r] = Math.max(rowHeights[r], dim.height);
  });

  boxDims.forEach((dim, idx) => {
    const c = idx % colCount;
    const r = Math.floor(idx / colCount);
    const x = pad + colWidths.slice(0, c).reduce((a, b) => a + b + gapX, 0);
    const y = pad + rowHeights.slice(0, r).reduce((a, b) => a + b + gapY, 0);
    entities.push({
      name: dim.name,
      attributes: dim.attrs,
      x,
      y,
      width: dim.width,
      height: dim.height,
    });
  });

  const totalWidth = pad * 2 + colWidths.reduce((a, b) => a + b, 0) + gapX * Math.max(0, colCount - 1);
  const totalHeight = pad * 2 + rowHeights.reduce((a, b) => a + b, 0) + gapY * Math.max(0, rowCount - 1);

  return {
    kind: "er",
    width: Math.ceil(totalWidth),
    height: Math.ceil(totalHeight),
    entities,
    relations,
  };
}

/**
 * Offline, zero-dependency Mermaid parser supporting Flowchart, Sequence, ER, and State diagrams.
 * Returns null for unsupported diagram types so the renderer falls back cleanly to syntax-highlighted source.
 */
export function parseMermaidDiagram(raw: string): ParsedMermaidDiagram | null {
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd());
  const firstIdx = lines.findIndex((line) => {
    const t = line.trim();
    return t.length > 0 && !t.startsWith("%%");
  });
  if (firstIdx === -1) return null;

  const header = lines[firstIdx].trim();
  const body = lines.slice(firstIdx + 1);

  if (/^(?:flowchart|graph)\b/i.test(header)) {
    return parseFlowchart(body, header);
  }
  if (/^sequenceDiagram\b/i.test(header)) {
    return parseSequenceDiagram(body);
  }
  if (/^erDiagram\b/i.test(header)) {
    return parseErDiagram(body);
  }
  if (/^stateDiagram(?:-v2)?\b/i.test(header)) {
    return parseStateDiagram(body);
  }
  return null;
}
