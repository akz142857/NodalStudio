import type {
  FocusDirection,
  SplitDirection,
  SplitNode,
  SplitSide,
  TerminalPaneModel,
  TerminalTabModel,
} from "./terminal-types";

export const MIN_SPLIT_RATIO = 0.15;
export const MAX_SPLIT_RATIO = 0.85;

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
}

export function collectPaneIds(node: SplitNode): string[] {
  const ids: string[] = [];
  function visit(current: SplitNode) {
    if (current.kind === "pane") ids.push(current.paneId);
    else {
      visit(current.first);
      visit(current.second);
    }
  }
  visit(node);
  return ids;
}

/** Filter a tree in one pass. Keep unchanged branches and collapse unary splits. */
export function excludePanes(node: SplitNode, moved: ReadonlySet<string>): SplitNode | null {
  if (node.kind === "pane") return moved.has(node.paneId) ? null : node;
  const first = excludePanes(node.first, moved);
  const second = excludePanes(node.second, moved);
  if (!first || !second) return first ?? second;
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

export function containsPane(node: SplitNode, paneId: string): boolean {
  if (node.kind === "pane") return node.paneId === paneId;
  return containsPane(node.first, paneId) || containsPane(node.second, paneId);
}

export function splitPaneInTree(
  root: SplitNode,
  targetPaneId: string,
  newPaneId: string,
  side: SplitSide,
  splitId: string,
): SplitNode {
  if (root.kind === "pane") {
    if (root.paneId !== targetPaneId) return root;
    const direction: SplitDirection = side === "left" || side === "right" ? "horizontal" : "vertical";
    const newLeaf: SplitNode = { kind: "pane", paneId: newPaneId };
    const placeFirst = side === "left" || side === "up";
    return {
      kind: "split",
      splitId,
      direction,
      ratio: 0.5,
      first: placeFirst ? newLeaf : root,
      second: placeFirst ? root : newLeaf,
    };
  }
  const nextFirst = splitPaneInTree(root.first, targetPaneId, newPaneId, side, splitId);
  if (nextFirst !== root.first) {
    return { ...root, first: nextFirst };
  }
  const nextSecond = splitPaneInTree(root.second, targetPaneId, newPaneId, side, splitId);
  if (nextSecond !== root.second) {
    return { ...root, second: nextSecond };
  }
  return root;
}

export function removePaneFromTree(
  root: SplitNode,
  targetPaneId: string,
): { nextRoot: SplitNode | null; fallbackPaneId?: string } {
  if (root.kind === "pane") {
    return root.paneId === targetPaneId
      ? { nextRoot: null }
      : { nextRoot: root, fallbackPaneId: root.paneId };
  }

  if (root.first.kind === "pane" && root.first.paneId === targetPaneId) {
    const remaining = collectPaneIds(root.second);
    return { nextRoot: root.second, fallbackPaneId: remaining[0] };
  }
  if (root.second.kind === "pane" && root.second.paneId === targetPaneId) {
    const remaining = collectPaneIds(root.first);
    return { nextRoot: root.first, fallbackPaneId: remaining[remaining.length - 1] };
  }

  if (containsPane(root.first, targetPaneId)) {
    const removed = removePaneFromTree(root.first, targetPaneId);
    if (!removed.nextRoot) {
      const remaining = collectPaneIds(root.second);
      return { nextRoot: root.second, fallbackPaneId: remaining[0] };
    }
    return {
      nextRoot: { ...root, first: removed.nextRoot },
      fallbackPaneId: removed.fallbackPaneId,
    };
  }

  if (containsPane(root.second, targetPaneId)) {
    const removed = removePaneFromTree(root.second, targetPaneId);
    if (!removed.nextRoot) {
      const remaining = collectPaneIds(root.first);
      return { nextRoot: root.first, fallbackPaneId: remaining[remaining.length - 1] };
    }
    return {
      nextRoot: { ...root, second: removed.nextRoot },
      fallbackPaneId: removed.fallbackPaneId,
    };
  }

  return { nextRoot: root };
}

export function updateSplitRatioInTree(
  root: SplitNode,
  splitId: string,
  ratio: number,
): SplitNode {
  if (root.kind === "pane") return root;
  if (root.splitId === splitId) {
    const clamped = clampSplitRatio(ratio);
    return clamped === root.ratio ? root : { ...root, ratio: clamped };
  }
  const nextFirst = updateSplitRatioInTree(root.first, splitId, ratio);
  if (nextFirst !== root.first) return { ...root, first: nextFirst };
  const nextSecond = updateSplitRatioInTree(root.second, splitId, ratio);
  if (nextSecond !== root.second) return { ...root, second: nextSecond };
  return root;
}

export interface PaneRect {
  paneId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SplitDividerRect {
  splitId: string;
  direction: SplitDirection;
  ratio: number;
  branchX: number;
  branchY: number;
  branchWidth: number;
  branchHeight: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

// Roots are immutable. Focus, title and activity changes reuse geometry without
// retaining closed tabs. Ratio or structure changes replace the root.
const layouts = new WeakMap<SplitNode, ReturnType<typeof computeSplitLayout>>();

export interface SplitViewport {
  width: number;
  height: number;
}

// Budget a header and several terminal cells. These are display constraints;
// never overwrite a user's saved ratio just because the window got smaller.
const MIN_PANE_WIDTH = 128;
const MIN_PANE_HEIGHT = 96;

export function getSplitLayout(root: SplitNode, viewport?: SplitViewport, activePaneId?: string) {
  let layout = layouts.get(root);
  if (!layout) {
    layout = computeSplitLayout(root);
    layouts.set(root, layout);
  }
  if (!viewport || !viewport.width || !viewport.height || root.kind === "pane"
    || layout.panes.every(p => p.width * viewport.width >= MIN_PANE_WIDTH && p.height * viewport.height >= MIN_PANE_HEIGHT)) {
    return layout;
  }
  return computeSplitLayout(root, viewport, activePaneId);
}

interface SplitBudget extends SplitViewport {
  active: boolean;
}

function splitBudgets(root: SplitNode, viewport: SplitViewport, activePaneId?: string) {
  const budgets = new Map<SplitNode, SplitBudget>();
  function count(node: SplitNode): SplitBudget {
    let units: SplitBudget;
    if (node.kind === "pane") {
      units = { width: 1, height: 1, active: node.paneId === activePaneId };
    } else {
      const a = count(node.first);
      const b = count(node.second);
      units = {
        width: node.direction === "horizontal" ? a.width + b.width : Math.max(a.width, b.width),
        height: node.direction === "vertical" ? a.height + b.height : Math.max(a.height, b.height),
        active: a.active || b.active,
      };
    }
    budgets.set(node, units);
    return units;
  }
  const total = count(root);
  // If the whole tree cannot fit, reserve one full unit for the input
  // target and distribute the rest evenly, avoiding exponential shrinkage.
  const minimum = (pixels: number, extent: number, units: number) => {
    const focused = Math.min(0.5, pixels / extent);
    const other = units <= 1 ? focused : Math.min(focused, (1 - focused) / (units - 1));
    return (n: number, active: boolean) => n * other + (active ? focused - other : 0);
  };
  const width = minimum(MIN_PANE_WIDTH, viewport.width, total.width);
  const height = minimum(MIN_PANE_HEIGHT, viewport.height, total.height);
  for (const budget of budgets.values()) {
    budget.width = width(budget.width, budget.active);
    budget.height = height(budget.height, budget.active);
  }
  return budgets;
}

export function computeSplitLayout(root: SplitNode, viewport?: SplitViewport, activePaneId?: string) {
  const panes: PaneRect[] = [];
  const dividers: SplitDividerRect[] = [];
  const budgets = viewport && splitBudgets(root, viewport, activePaneId);
  function visit(node: SplitNode, x: number, y: number, width: number, height: number) {
    if (node.kind === "pane") {
      panes.push({ paneId: node.paneId, x, y, width, height });
      return;
    }
    const horizontal = node.direction === "horizontal";
    const axis = horizontal ? "width" : "height";
    const span = horizontal ? width : height;
    const first = budgets?.get(node.first)?.[axis] ?? 0;
    const second = budgets?.get(node.second)?.[axis] ?? 0;
    const cut = Math.max(first, Math.min(span - second, span * node.ratio));
    const dx = horizontal ? cut : 0;
    const dy = horizontal ? 0 : cut;
    dividers.push({
      splitId: node.splitId, direction: node.direction, ratio: span ? cut / span : node.ratio,
      branchX: x, branchY: y, branchWidth: width, branchHeight: height,
      x: x + dx, y: y + dy, width: horizontal ? 0 : width, height: horizontal ? height : 0,
    });
    visit(node.first, x, y, horizontal ? cut : width, horizontal ? height : cut);
    visit(node.second, x + dx, y + dy, width - dx, height - dy);
  }
  visit(root, 0, 0, 1, 1);
  return { panes, dividers };
}

export function findAdjacentPane(
  root: SplitNode,
  activePaneId: string,
  direction: FocusDirection,
  viewport?: SplitViewport,
): string | undefined {
  const rects = getSplitLayout(root, viewport, activePaneId).panes;
  const current = rects.find((rect) => rect.paneId === activePaneId);
  if (!current || rects.length <= 1) return undefined;

  const cx = current.x + current.width / 2;
  const cy = current.y + current.height / 2;
  const epsilon = 1e-4;

  let bestId: string | undefined;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const candidate of rects) {
    if (candidate.paneId === activePaneId) continue;
    const candCx = candidate.x + candidate.width / 2;
    const candCy = candidate.y + candidate.height / 2;

    let primaryGap: number;
    let secondaryDist: number;

    if (direction === "right") {
      if (candidate.x < current.x + current.width - epsilon) continue;
      primaryGap = Math.max(0, candidate.x - (current.x + current.width));
      secondaryDist = Math.abs(candCy - cy);
    } else if (direction === "left") {
      if (candidate.x + candidate.width > current.x + epsilon) continue;
      primaryGap = Math.max(0, current.x - (candidate.x + candidate.width));
      secondaryDist = Math.abs(candCy - cy);
    } else if (direction === "down") {
      if (candidate.y < current.y + current.height - epsilon) continue;
      primaryGap = Math.max(0, candidate.y - (current.y + current.height));
      secondaryDist = Math.abs(candCx - cx);
    } else {
      if (candidate.y + candidate.height > current.y + epsilon) continue;
      primaryGap = Math.max(0, current.y - (candidate.y + candidate.height));
      secondaryDist = Math.abs(candCx - cx);
    }

    const score = primaryGap * 10 + secondaryDist;
    if (score < bestScore) {
      bestScore = score;
      bestId = candidate.paneId;
    }
  }

  return bestId;
}

export function shortenPathLabel(rawPath?: string): string | undefined {
  if (!rawPath) return undefined;
  const normalized = rawPath.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!normalized) return "/";
  const homeMatch = /^\/(?:Users|home)\/[^/]+$/.test(normalized) || /^[A-Za-z]:\/Users\/[^/]+$/i.test(normalized);
  if (homeMatch) return "~";
  const segments = normalized.split("/").filter(Boolean);
  return segments.at(-1) ?? normalized;
}

export function parseOsc7Path(payload: string, localOnly = false): string | undefined {
  const trimmed = payload.trim();
  if (!trimmed.toLowerCase().startsWith("file://")) return undefined;
  try {
    const url = new URL(trimmed);
    if (localOnly && ((url.hostname !== "localhost" && url.hostname !== "") || url.username || url.password || url.port || url.search || url.hash)) return;
    const decoded = decodeURIComponent(url.pathname);
    if (!decoded || (localOnly && decoded.includes("\0"))) return undefined;
    // Normalize Windows `/C:/foo` pathnames from file URLs
    if (/^\/[A-Za-z]:\//.test(decoded)) {
      return decoded.slice(1);
    }
    return decoded;
  } catch {
    return undefined;
  }
}

export function formatSshSessionTitle(pane: TerminalPaneModel): string {
  const name = pane.sshHostName || pane.shellName || "SSH";
  const number = pane.sshSessionNumber ?? 1;
  return number > 1 ? `${name} ${number}` : name;
}

export function formatTabTitle(
  tab: TerminalTabModel,
  panes: Record<string, TerminalPaneModel>,
): string {
  const custom = tab.customTitle?.trim();
  if (custom) return custom;
  if (tab.kind === "markdown") return tab.document.path.split("/").at(-1) ?? tab.document.path;
  const active = panes[tab.activePaneId];
  if (!active) return "~";
  if (active.sshHostId) return formatSshSessionTitle(active);
  const osc = active.oscTitle?.trim();
  if (osc) return osc;
  const cwdLabel = shortenPathLabel(active.cwd ?? active.requestedCwd);
  if (cwdLabel) return cwdLabel;
  return active.shellName || "~";
}

function chainSplitNodes(
  nodes: readonly SplitNode[],
  direction: "horizontal" | "vertical",
  makeSplitId: () => string,
): SplitNode {
  if (nodes.length === 1) return nodes[0];
  const first = nodes[0];
  const rest = chainSplitNodes(nodes.slice(1), direction, makeSplitId);
  const ratio = clampSplitRatio(1 / nodes.length);
  return {
    kind: "split",
    splitId: makeSplitId(),
    direction,
    ratio,
    first,
    second: rest,
  };
}

/**
 * Builds a balanced ceil(sqrt(N)) tiled grid SplitNode from 1..16 live paneIds
 * without unmounting or reconnecting any underlying PTY/SSH sessions.
 */
export function buildTiledSplitTree(
  paneIds: readonly string[],
  makeSplitId: () => string,
): SplitNode | undefined {
  const limited = paneIds.slice(0, 16);
  if (limited.length === 0) return undefined;
  if (limited.length === 1) return { kind: "pane", paneId: limited[0] };
  const cols = Math.ceil(Math.sqrt(limited.length));
  const rowNodes: SplitNode[] = [];
  for (let i = 0; i < limited.length; i += cols) {
    const slice = limited.slice(i, i + cols).map<SplitNode>((paneId) => ({ kind: "pane", paneId }));
    rowNodes.push(chainSplitNodes(slice, "horizontal", makeSplitId));
  }
  return chainSplitNodes(rowNodes, "vertical", makeSplitId);
}
