import { describe, expect, it, vi } from "vitest";
import { filterPaletteItems, type TerminalPaletteItem } from "./terminal-command-palette";
import { buildTiledSplitTree, collectPaneIds } from "./terminal-tree";
import { createTerminalStore } from "./terminal-store";
import { detectPrivilegePromptKind } from "./terminal-sync-groups";
import {
  createRemoteTransferStore,
  togglePauseRemoteTransfer,
} from "./terminal-remote-transfer-store";
import type { TerminalRemoteTransferPlatform } from "../../platform/terminal";

describe("P2 terminal modules", () => {
  describe("buildTiledSplitTree & tileOpenTerminals (zero-reconnect grid tiling)", () => {
    it("arranges 4 panes into a balanced 2x2 grid preserving all pane IDs", () => {
      let seq = 0;
      const tree = buildTiledSplitTree(["p1", "p2", "p3", "p4"], () => `s${++seq}`);
      expect(tree).toBeDefined();
      expect(collectPaneIds(tree!)).toEqual(["p1", "p2", "p3", "p4"]);
    });

    it("keeps the current input target even beyond the 16-pane cap", () => {
      const store = createTerminalStore();
      const opened = Array.from({ length: 18 }, () => store.getState().createTab());
      const tiledId = store.getState().tileOpenTerminals();
      const { tabs } = store.getState();
      const tiled = tabs.find(tab => tab.id === tiledId);
      expect(tiled).toMatchObject({ activePaneId: opened.at(-1)!.paneId });
      expect(tabs).toHaveLength(3);
      const ids = tabs.flatMap(tab => tab.kind === "terminal" ? collectPaneIds(tab.root) : []);
      expect(ids.sort()).toEqual(opened.map(result => result.paneId).sort());
    });

    it("tiles 3 separate open terminal tabs into one tab without changing pane IDs or session IDs", () => {
      const store = createTerminalStore();
      const t1 = store.getState().createTab({ sshHostId: "h1", sshHostName: "web-1" });
      const t2 = store.getState().createTab({ sshHostId: "h2", sshHostName: "web-2" });
      const t3 = store.getState().createTab({ cwd: "/tmp" });
      store.getState().updatePane(t1.paneId, { sessionId: "sess-1", status: "running" });
      store.getState().updatePane(t2.paneId, { sessionId: "sess-2", status: "running" });
      store.getState().updatePane(t3.paneId, { sessionId: "sess-3", status: "running" });

      const tiledId = store.getState().tileOpenTerminals();
      expect(tiledId).toBeDefined();
      const state = store.getState();
      expect(state.tabs).toHaveLength(1);
      expect(state.activeTabId).toBe(tiledId);
      const tiledTab = state.tabs[0];
      expect(tiledTab.kind).toBe("terminal");
      if (tiledTab.kind === "terminal") {
        expect(collectPaneIds(tiledTab.root)).toEqual([t1.paneId, t2.paneId, t3.paneId]);
      }
      // Live session IDs remain completely intact (zero reconnect)
      expect(state.panes[t1.paneId]?.sessionId).toBe("sess-1");
      expect(state.panes[t2.paneId]?.sessionId).toBe("sess-2");
      expect(state.panes[t3.paneId]?.sessionId).toBe("sess-3");
    });
  });

  describe("detectPrivilegePromptKind", () => {
    it("distinguishes TOTP/OTP prompts from sudo/su password prompts", () => {
      expect(detectPrivilegePromptKind("Verification code: ")).toBe("totp");
      expect(detectPrivilegePromptKind("请输入动态验证码：")).toBe("totp");
      expect(detectPrivilegePromptKind("[sudo] password for ops: ")).toBe("sudo");
      expect(detectPrivilegePromptKind("Password: ")).toBe("sudo");
      expect(detectPrivilegePromptKind("Authentication failure")).toBeNull();
    });
  });

  describe("SFTP pause/resume transfer control", () => {
    it("toggles paused state when platform.pause succeeds", async () => {
      const store = createRemoteTransferStore();
      store.setState({
        "sess-1": {
          id: "job-1",
          request: { kind: "uploadFiles", directory: "/srv" },
        },
      });
      const pause = vi.fn().mockResolvedValue(true);
      const platform: TerminalRemoteTransferPlatform = {
        listenForDrop: vi.fn(),
        start: vi.fn(),
        cancel: vi.fn(),
        pause,
      };

      await togglePauseRemoteTransfer(store, platform, "sess-1");
      expect(pause).toHaveBeenCalledWith("sess-1", "job-1", true);
      expect(store.getState()["sess-1"]?.paused).toBe(true);

      await togglePauseRemoteTransfer(store, platform, "sess-1");
      expect(pause).toHaveBeenCalledWith("sess-1", "job-1", false);
      expect(store.getState()["sess-1"]?.paused).toBe(false);
    });
  });

  describe("Zero-RegExp command palette scoring & deterministic profile startup", () => {
    it("handles regex metacharacters safely and ranks word-boundary matches above substrings", () => {
      const items: TerminalPaletteItem[] = [
        { id: "1", category: "action", title: "Split Right", icon: "splitRight", run: () => {} },
        { id: "2", category: "action", title: "Bright Mode", icon: "terminal", run: () => {} },
        { id: "3", category: "host", title: "prod-[us]+(1)", icon: "server", run: () => {} },
      ];
      const ranked = filterPaletteItems(items, "right");
      expect(ranked.map((r) => r.item.id)).toEqual(["1", "2"]);

      const meta = filterPaletteItems(items, "#[us]+(1)");
      expect(meta.map((r) => r.item.id)).toEqual(["3"]);
    });

    it("stores pendingStartupCommand on pane creation for deterministic post-spawn delivery", () => {
      const store = createTerminalStore();
      const created = store.getState().createTab({
        customTitle: "Dev",
        pendingStartupCommand: "  pnpm dev  ",
      });
      expect(store.getState().panes[created.paneId]?.pendingStartupCommand).toBe("pnpm dev");
    });
  });
});
