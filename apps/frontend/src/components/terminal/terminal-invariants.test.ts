import { expect, it, vi } from "vitest";
import { createTerminalStore } from "./terminal-store";
import { collectPaneIds, getSplitLayout } from "./terminal-tree";
import { hydrateTerminalWorkspaceLayout, serializeTerminalWorkspaceLayout } from "./terminal-persistence";

it("ignores a stale close and stale focus after only part of a tab moved to a grid", () => {
  const store = createTerminalStore();
  const actions = store.getState();
  for (let index = 0; index < 15; index++) actions.createTab();
  const { tabId, paneId } = actions.createTab();
  const moved = actions.splitPane(tabId, paneId, "right")!;
  actions.updatePane(moved, { status: "running", sessionId: "live" });
  actions.tileOpenTerminals();
  const before = store.getState();
  expect(actions.closePane(tabId, moved)).toEqual([]);
  actions.setActivePane(tabId, moved);
  actions.toggleZoomPane(tabId, moved);
  expect(store.getState()).toBe(before);
  expect(store.getState().panes[moved]?.sessionId).toBe("live");
});

it("notifies once per OSC progress transition, including state-only, clear and mixed patches", () => {
  const store = createTerminalStore();
  const { createTab, updatePane } = store.getState();
  const { paneId } = createTab();
  const notify = vi.fn();
  store.subscribe(notify);
  const states = [undefined, { state: "normal", value: 0 }, { state: "normal", value: 1 },
    { state: "error", value: 1 }, { state: "warning", value: 1 }, { state: "indeterminate" }] as const;
  for (const from of states) {
    for (const to of states) {
      updatePane(paneId, { progress: from });
      notify.mockClear();
      updatePane(paneId, { progress: to && { ...to } });
      expect(notify).toHaveBeenCalledTimes(from === to ? 0 : 1);
      expect(store.getState().panes[paneId].progress).toEqual(to);
    }
  }
  notify.mockClear();
  updatePane(paneId, { progress: { state: "indeterminate" }, cwd: "/next" });
  expect(notify).toHaveBeenCalledOnce();
  expect(store.getState().panes[paneId].cwd).toBe("/next");
});

it("does not notify subscribers when the current pane receives focus again", () => {
  const store = createTerminalStore();
  const { tabId, paneId } = store.getState().createTab();
  const notify = vi.fn();
  store.subscribe(notify);
  store.getState().setActivePane(tabId, paneId);
  store.getState().setTabAttention(tabId, false);
  expect(notify).not.toHaveBeenCalled();
});

it("keeps a pinned shell protected after tiling with an unpinned shell", () => {
  const store = createTerminalStore();
  const actions = store.getState();
  const first = actions.createTab();
  actions.togglePinTab(first.tabId);
  actions.createTab();
  const id = actions.tileOpenTerminals()!;
  actions.closeTab(id);
  expect(store.getState().tabs[0]).toMatchObject({ id, pinned: true });
});

it("reserves the focused terminal in deep splits while preserving area, identities and preferred ratios", () => {
  for (const side of ["right", "down", "mixed"] as const) {
    const store = createTerminalStore();
    const actions = store.getState();
    const { tabId, paneId } = actions.createTab();
    let target = paneId;
    for (let depth = 1; depth <= 24; ++depth) {
      target = actions.splitPane(tabId, target, side === "mixed" ? depth % 2 ? "right" : "down" : side)!;
      const tab = store.getState().tabs[0];
      if (tab.kind !== "terminal") throw Error("Missing terminal");
      const original = getSplitLayout(tab.root);
      const before = JSON.stringify(tab.root);
      for (const active of [paneId, target]) {
        const { panes, dividers } = getSplitLayout(tab.root, { width: 640, height: 604 }, active);
        expect(panes.map(p => p.paneId)).toEqual(collectPaneIds(tab.root));
        expect(dividers).toHaveLength(depth);
        expect(panes.reduce((area, p) => area + p.width * p.height, 0)).toBeCloseTo(1, 10);
        const focused = panes.find(p => p.paneId === active)!;
        expect(focused.width * 640).toBeGreaterThanOrEqual(127.99);
        expect(focused.height * 604).toBeGreaterThanOrEqual(95.99);
        expect(panes.every((a, i) => a.width > 0 && a.height > 0 && panes.slice(i + 1).every(b =>
          a.x + a.width <= b.x + 1e-9 || b.x + b.width <= a.x + 1e-9 ||
          a.y + a.height <= b.y + 1e-9 || b.y + b.height <= a.y + 1e-9))).toBe(true);
      }
      expect(JSON.stringify(tab.root)).toBe(before);
      expect(getSplitLayout(tab.root)).toBe(original);
    }
  }
});

it("restores every leaf in a legal deep split and keeps the keyboard target visible", () => {
  const store = createTerminalStore();
  const actions = store.getState();
  const { tabId, paneId } = actions.createTab();
  let target = paneId;
  for (let index = 0; index < 24; index++) target = actions.splitPane(tabId, target, "right")!;
  const snapshot = serializeTerminalWorkspaceLayout(store.getState())!;
  const restored = hydrateTerminalWorkspaceLayout(snapshot)!;
  expect(collectPaneIds(restored.tabs[0].root)).toHaveLength(25);
  expect(restored.tabs[0].activePaneId).toBe(target);
});

it("never restores a broken SSH intent as a local shell", () => {
  const store = createTerminalStore();
  const { paneId } = store.getState().createTab({ sshHostId: "host" });
  const layout = serializeTerminalWorkspaceLayout(store.getState())!;
  delete layout.panes[paneId].sshHostId;
  expect(hydrateTerminalWorkspaceLayout(layout)).toBeNull();
});

it("retains the current shell at both snapshot caps and never restores an invisible zoom target", () => {
  const store = createTerminalStore();
  const actions = store.getState();
  for (let index = 0; index < 32; index++) actions.createTab();
  const { tabId, paneId } = actions.createTab();
  let last = paneId;
  for (let i = 0; i < 70; i++) last = actions.splitPane(tabId, last, "down")!;
  const snapshot = serializeTerminalWorkspaceLayout(store.getState())!;
  expect(snapshot.tabs).toHaveLength(32);
  expect(Object.keys(snapshot.panes)).toHaveLength(64);
  snapshot.tabs.at(-1)!.zoomedPaneId = paneId;
  const restored = hydrateTerminalWorkspaceLayout(snapshot)!;
  expect(restored.activeTabId).toBe(tabId);
  expect(restored.tabs.at(-1)).toMatchObject({ activePaneId: last, zoomedPaneId: undefined });
  expect(restored.panes[last]).toMatchObject({ status: "disconnected", restored: true });
});

it("rejects a descendant reusing its ancestor's split ID", () => {
  const store = createTerminalStore();
  const actions = store.getState();
  const { tabId, paneId } = actions.createTab();
  actions.splitPane(tabId, paneId, "right");
  actions.splitPane(tabId, paneId, "down");
  const snapshot = structuredClone(serializeTerminalWorkspaceLayout(store.getState())!);
  const { root } = snapshot.tabs[0];
  if (root.kind !== "split" || root.first.kind !== "split") throw Error("Expected nested split");
  root.first.splitId = root.splitId;
  expect(hydrateTerminalWorkspaceLayout(snapshot)?.tabs[0].root).toEqual(root.second);
});

function checkGrid(sizes: number[], pins: number, focus: number) {
  const store = createTerminalStore();
  const actions = store.getState();
  const locations: { tabId: string; paneId: string }[] = [];
  for (const [index, size] of sizes.entries()) {
    const tab = actions.createTab();
    locations.push(tab);
    if (pins & (1 << index)) actions.togglePinTab(tab.tabId);
    for (let i = 1; i < size; i++) {
      const paneId = actions.splitPane(tab.tabId, tab.paneId, i % 2 ? "right" : "down")!;
      locations.push({ tabId: tab.tabId, paneId });
    }
  }
  for (const { paneId } of locations) actions.updatePane(paneId, { status: "running", sessionId: paneId });
  const { tabId, paneId } = locations[focus];
  actions.selectTab(tabId);
  actions.toggleZoomPane(tabId, paneId);
  const before = store.getState();
  const pinned = new Set(before.tabs.flatMap(tab => tab.kind === "terminal" && tab.pinned ? collectPaneIds(tab.root) : []));
  const grid = actions.tileOpenTerminals()!;
  const after = store.getState();
  expect(after.activeTabId).toBe(grid);
  expect(after.panes).toBe(before.panes);
  const leaves = after.tabs.flatMap(tab => {
    if (tab.kind !== "terminal") throw Error("Unexpected preview");
    const ids = collectPaneIds(tab.root);
    expect(ids).toContain(tab.activePaneId);
    if (tab.zoomedPaneId) expect(tab.zoomedPaneId).toBe(tab.activePaneId);
    if (ids.some(id => pinned.has(id))) expect(tab.pinned).toBe(true);
    if (tab.id === grid) {
      expect(ids).toHaveLength(Math.min(16, locations.length));
      expect(tab.activePaneId).toBe(paneId);
    }
    return ids;
  });
  expect(leaves.sort()).toEqual(Object.keys(before.panes).sort());
  const restored = hydrateTerminalWorkspaceLayout(serializeTerminalWorkspaceLayout(after))!;
  expect(Object.keys(restored.panes).sort()).toEqual(leaves);
  expect(restored.tabs.find(tab => tab.id === grid)?.activePaneId).toBe(paneId);
}

it("checks every ordered partition of 2–5 panes, pin mask and active leaf plus grid boundaries", () => {
  let models = 0;
  for (let n = 2; n <= 5; n++) {
    for (let cuts = 0; cuts < 2 ** (n - 1); cuts++) {
      const sizes = [1];
      for (let i = 0; i < n - 1; i++) {
        if (cuts & (1 << i)) sizes.push(1);
        else sizes[sizes.length - 1]++;
      }
      for (let mask = 0; mask < 2 ** sizes.length; mask++) {
        for (let index = 0; index < n; index++) {
          checkGrid(sizes, mask, index);
          models++;
        }
      }
    }
  }
  expect(models).toBe(1092);
  for (const sizes of [[15, 3], [16, 1], [17], [16, 16], [32, 32]]) {
    for (const focus of [0, 15, 16, sizes.reduce((sum, n) => sum + n) - 1]) checkGrid(sizes, 1, focus);
  }
}, 15000);
