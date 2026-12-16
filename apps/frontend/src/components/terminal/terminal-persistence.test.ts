import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TERMINAL_WORKSPACE_LAYOUT_KEY,
  clearSavedTerminalWorkspaceLayout,
  hydrateTerminalWorkspaceLayout,
  loadTerminalWorkspaceLayout,
  saveTerminalWorkspaceLayout,
  serializeTerminalWorkspaceLayout,
} from "./terminal-persistence";
import { createTerminalStore } from "./terminal-store";

afterEach(() => {
  clearSavedTerminalWorkspaceLayout();
});

describe("terminal-persistence", () => {
  it("serializes tabs and splits while stripping runtime fields and markdown tabs", () => {
    const store = createTerminalStore();
    const { tabId, paneId } = store.getState().createTab({ cwd: "/repo/app", customTitle: "Dev" });
    store.getState().updatePane(paneId, {
      sessionId: "sess-secret-1",
      cwd: "/repo/app/src",
      status: "running",
      oscTitle: "vim",
      errorMessage: "transient",
    });
    const splitPaneId = store.getState().splitPane(tabId, paneId, "right", {
      sshHostId: "host-prod-1",
      sshHostName: "Prod API",
    });
    expect(splitPaneId).toBeTruthy();
    store.getState().openMarkdownTab(tabId, paneId, { projectId: "p1", path: "README.md" });

    const serialized = serializeTerminalWorkspaceLayout(store.getState());
    expect(serialized).not.toBeNull();
    expect(serialized?.tabs).toHaveLength(1);
    expect(serialized?.tabs[0]?.customTitle).toBe("Dev");
    expect(serialized?.panes[paneId]?.requestedCwd).toBe("/repo/app/src");
    expect(serialized?.panes[splitPaneId!]?.kind).toBe("ssh");
    expect(serialized?.panes[splitPaneId!]?.sshHostId).toBe("host-prod-1");
    expect(JSON.stringify(serialized)).not.toContain("sess-secret-1");
    expect(JSON.stringify(serialized)).not.toContain("README.md");
  });

  it("hydrates saved snapshots as disconnected placeholders with zero active sessions", () => {
    const store = createTerminalStore();
    const { tabId, paneId } = store.getState().createTab({ cwd: "/repo/app" });
    const sshPaneId = store.getState().splitPane(tabId, paneId, "down", {
      sshHostId: "host-1",
      sshHostName: "Staging",
    });
    saveTerminalWorkspaceLayout(store.getState());

    const loaded = loadTerminalWorkspaceLayout();
    expect(loaded).not.toBeNull();
    expect(loaded?.tabs).toHaveLength(1);
    expect(loaded?.panes[paneId]?.status).toBe("disconnected");
    expect(loaded?.panes[paneId]?.restored).toBe(true);
    expect(loaded?.panes[paneId]?.sessionId).toBeUndefined();
    expect(loaded?.panes[sshPaneId!]?.status).toBe("disconnected");
    expect(loaded?.panes[sshPaneId!]?.connectionState).toBe("disconnected");
    expect(loaded?.panes[sshPaneId!]?.disconnectReason).toBe("restored");

    const nextStore = createTerminalStore();
    expect(nextStore.getState().restoreLayout(loaded!)).toBe(true);
    nextStore.getState().restoreDisconnectedPanesInTab(tabId);
    expect(nextStore.getState().panes[paneId]?.status).toBe("starting");
    expect(nextStore.getState().panes[sshPaneId!]?.connectionState).toBe("connecting");
    expect(nextStore.getState().panes[sshPaneId!]?.restartNonce).toBe(1);
  });

  it("rejects corrupt or incompatible snapshots gracefully", () => {
    window.localStorage.setItem(TERMINAL_WORKSPACE_LAYOUT_KEY, "{not-json");
    expect(loadTerminalWorkspaceLayout()).toBeNull();
    expect(hydrateTerminalWorkspaceLayout({ version: 99, tabs: [], panes: {} })).toBeNull();
  });

  it("enforces global paneId and splitId uniqueness when hydrating corrupted trees", () => {
    const hydrated = hydrateTerminalWorkspaceLayout({
      version: 1,
      activeTabId: "t1",
      tabs: [
        {
          id: "t1",
          pinned: false,
          color: "none",
          activePaneId: "p1",
          root: {
            kind: "split",
            splitId: "s1",
            direction: "horizontal",
            ratio: 0.5,
            first: { kind: "pane", paneId: "p1" },
            second: { kind: "pane", paneId: "p1" }, // duplicate within same tab
          },
        },
        {
          id: "t2",
          pinned: false,
          color: "none",
          activePaneId: "p1",
          root: { kind: "pane", paneId: "p1" }, // duplicate across tabs
        },
      ],
      panes: {
        p1: { paneId: "p1", kind: "local", shellName: "zsh" },
      },
    });
    expect(hydrated).not.toBeNull();
    expect(hydrated?.tabs).toHaveLength(1);
    expect(hydrated?.tabs[0]?.root).toEqual({ kind: "pane", paneId: "p1" });
    expect(Object.keys(hydrated?.panes ?? {})).toEqual(["p1"]);
  });

  it("skips redundant localStorage writes when layout JSON has not changed", () => {
    const store = createTerminalStore();
    store.getState().createTab({ cwd: "/repo" });
    const firstJson = saveTerminalWorkspaceLayout(store.getState(), undefined);
    expect(firstJson).toBeTruthy();

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    try {
      const secondJson = saveTerminalWorkspaceLayout(store.getState(), firstJson);
      expect(secondJson).toBe(firstJson);
      expect(setItemSpy).not.toHaveBeenCalled();
    } finally {
      setItemSpy.mockRestore();
    }
  });
});
