import { describe, expect, it } from "vitest";
import { createTerminalStore } from "./terminal-store";
import {
  collectPaneIds,
  findAdjacentPane,
  formatTabTitle,
  parseOsc7Path,
  removePaneFromTree,
  shortenPathLabel,
  splitPaneInTree,
  updateSplitRatioInTree,
} from "./terminal-tree";
import type { SplitNode } from "./terminal-types";

describe("terminal-tree", () => {
  it("splits panes in all four directions and removes cleanly", () => {
    const initial: SplitNode = { kind: "pane", paneId: "p1" };
    const splitRight = splitPaneInTree(initial, "p1", "p2", "right", "s1");
    expect(splitRight.kind).toBe("split");
    if (splitRight.kind === "split") {
      expect(splitRight.direction).toBe("horizontal");
      expect(collectPaneIds(splitRight)).toEqual(["p1", "p2"]);
    }

    const splitDown = splitPaneInTree(splitRight, "p2", "p3", "down", "s2");
    expect(collectPaneIds(splitDown)).toEqual(["p1", "p2", "p3"]);
    expect(findAdjacentPane(splitDown, "p1", "right")).toBe("p2");
    expect(findAdjacentPane(splitDown, "p2", "down")).toBe("p3");
    expect(findAdjacentPane(splitDown, "p3", "up")).toBe("p2");
    expect(findAdjacentPane(splitDown, "p3", "left")).toBe("p1");

    const resized = updateSplitRatioInTree(splitDown, "s1", 0.99);
    if (resized.kind === "split") {
      expect(resized.ratio).toBe(0.85);
    }

    const afterRemoveP2 = removePaneFromTree(splitDown, "p2");
    expect(afterRemoveP2.nextRoot).not.toBeNull();
    expect(collectPaneIds(afterRemoveP2.nextRoot!)).toEqual(["p1", "p3"]);

    const splitLeft = splitPaneInTree(initial, "p1", "p0", "left", "s3");
    expect(collectPaneIds(splitLeft)).toEqual(["p0", "p1"]);

    const splitUp = splitPaneInTree(initial, "p1", "pTop", "up", "s4");
    expect(collectPaneIds(splitUp)).toEqual(["pTop", "p1"]);
  });

  it("parses OSC 7 paths and formats titles with custom > OSC > CWD > shell priority", () => {
    expect(parseOsc7Path("file://localhost/Users/ziy/Code/NodalStudio")).toBe("/Users/ziy/Code/NodalStudio");
    expect(parseOsc7Path("file://host/Users/ziy/My%20Docs")).toBe("/Users/ziy/My Docs");
    expect(parseOsc7Path("file:///C:/Projects/App")).toBe("C:/Projects/App");
    expect(parseOsc7Path("not-a-file-url")).toBeUndefined();

    expect(shortenPathLabel("/Users/ziy")).toBe("~");
    expect(shortenPathLabel("/Users/ziy/Code/NodalStudio")).toBe("NodalStudio");
    expect(shortenPathLabel("/")).toBe("/");

    const store = createTerminalStore();
    const { tabId, paneId } = store.getState().createTab({ cwd: "/Users/ziy/Code/NodalStudio" });
    store.getState().updatePane(paneId, { cwd: "/Users/ziy/Code/NodalStudio", shellName: "zsh" });
    expect(formatTabTitle(store.getState().tabs[0], store.getState().panes)).toBe("NodalStudio");

    store.getState().updatePane(paneId, { oscTitle: "npm run dev" });
    expect(formatTabTitle(store.getState().tabs[0], store.getState().panes)).toBe("npm run dev");

    store.getState().setTabCustomTitle(tabId, "API Server");
    expect(formatTabTitle(store.getState().tabs[0], store.getState().panes)).toBe("API Server");

    store.getState().setTabCustomTitle(tabId, "   ");
    expect(formatTabTitle(store.getState().tabs[0], store.getState().panes)).toBe("npm run dev");
  });
});

describe("terminal-store", () => {
  it("handles pinning, close others preserving pinned tabs, colors, and zoom", () => {
    const store = createTerminalStore();
    const first = store.getState().createTab();
    const second = store.getState().createTab();
    const third = store.getState().createTab();

    store.getState().updatePane(first.paneId, { sessionId: "sess-1" });
    store.getState().updatePane(second.paneId, { sessionId: "sess-2" });
    store.getState().updatePane(third.paneId, { sessionId: "sess-3" });

    store.getState().togglePinTab(third.tabId);
    // Pinned tab moves to front
    expect(store.getState().tabs[0].id).toBe(third.tabId);
    expect(store.getState().tabs[0].pinned).toBe(true);

    // Close Others on second keeps second + pinned third, kills first
    const killed = store.getState().closeOtherTabs(second.tabId);
    expect(killed).toEqual(["sess-1"]);
    expect(store.getState().tabs.map((tab) => tab.id)).toEqual([third.tabId, second.tabId]);

    // Color assignment
    store.getState().setTabColor(second.tabId, "teal");
    expect(store.getState().tabs.find((t) => t.id === second.tabId)?.color).toBe("teal");

    // Split + Zoom
    const splitPaneId = store.getState().splitPane(second.tabId, second.paneId, "right", { cwd: "/tmp" });
    expect(splitPaneId).toBeDefined();
    store.getState().toggleZoomPane(second.tabId, splitPaneId!);
    expect(store.getState().tabs.find((t) => t.id === second.tabId)).toMatchObject({ zoomedPaneId: splitPaneId });
    store.getState().toggleZoomPane(second.tabId, splitPaneId!);
    expect(store.getState().tabs.find((t) => t.id === second.tabId)).toMatchObject({ zoomedPaneId: undefined });
  });

  it("reuses a Markdown tab and closes it back to the terminal that opened it", () => {
    const store = createTerminalStore();
    const first = store.getState().createTab();
    const second = store.getState().createTab();
    const document = { projectId: "project", path: "docs/plan.md" };
    store.getState().updatePane(first.paneId, { sessionId: "live" });
    store.getState().openMarkdownTab(second.tabId, second.paneId, document);
    const previewId = store.getState().activeTabId!;
    store.getState().selectTab(first.tabId);
    store.getState().openMarkdownTab(first.tabId, first.paneId, document);
    expect(store.getState().activeTabId).toBe(previewId);
    expect(store.getState().tabs).toHaveLength(3);
    expect(Object.keys(store.getState().panes)).toHaveLength(2);
    expect(store.getState().closeTab(previewId)).toEqual([]);
    expect(store.getState().activeTabId).toBe(first.tabId);
    expect(store.getState().panes[first.paneId].sessionId).toBe("live");
  });
});
