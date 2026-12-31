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

export function getSplitLayout(root: SplitNode) {
  const existing = layouts.get(root);
  if (existing) return existing;
  const layout = computeSplitLayout(root);
  layouts.set(root, layout);
  return layout;
}

export function computeSplitLayout(
  node: SplitNode,
  x = 0,
  y = 0,
  width = 1,
  height = 1,
): { panes: PaneRect[]; dividers: SplitDividerRect[] } {
  if (node.kind === "pane") {
    return {
      panes: [{ paneId: node.paneId, x, y, width, height }],
      dividers: [],
    };
  }
  if (node.direction === "horizontal") {
    const firstW = width * node.ratio;
    const left = computeSplitLayout(node.first, x, y, firstW, height);
    const right = computeSplitLayout(node.second, x + firstW, y, width - firstW, height);
    return {
      panes: [...left.panes, ...right.panes],
      dividers: [
        {
          splitId: node.splitId,
          direction: node.direction,
          ratio: node.ratio,
          branchX: x,
          branchY: y,
          branchWidth: width,
          branchHeight: height,
          x: x + firstW,
          y,
          width: 0,
          height,
        },
        ...left.dividers,
        ...right.dividers,
      ],
    };
  }
  const firstH = height * node.ratio;
  const top = computeSplitLayout(node.first, x, y, width, firstH);
  const bottom = computeSplitLayout(node.second, x, y + firstH, width, height - firstH);
  return {
    panes: [...top.panes, ...bottom.panes],
    dividers: [
      {
        splitId: node.splitId,
        direction: node.direction,
        ratio: node.ratio,
        branchX: x,
        branchY: y,
        branchWidth: width,
        branchHeight: height,
        x,
        y: y + firstH,
        width,
        height: 0,
      },
      ...top.dividers,
      ...bottom.dividers,
    ],
  };
}

function layoutPaneRects(node: SplitNode): PaneRect[] {
  return computeSplitLayout(node).panes;
}

export function findAdjacentPane(
  root: SplitNode,
  activePaneId: string,
  direction: FocusDirection,
): string | undefined {
  const rects = layoutPaneRects(root);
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
