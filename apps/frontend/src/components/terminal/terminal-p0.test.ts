import { describe, expect, it, vi } from "vitest";
import { formatDroppedLocalPaths, quotePosixShellWord, subscribeTerminalDrop } from "./terminal-drop";
import type { TerminalRemoteDrop, TerminalRemoteTransferPlatform } from "../../platform/terminal";
import { findUnixTimestampAtColumn } from "./terminal-timestamp-hover";
import { stripSingleMarkdownCodeFence } from "./terminal-clipboard";
import { createTerminalStore } from "./terminal-store";
import { isProductionSshHost, PRESET_PROD_TAG_ID } from "./ops/ops-store";
import type { OpsTag, SshHostProfile } from "../../platform/ops";

function makeHost(tagIds: string[]): SshHostProfile {
  return {
    id: "host-1",
    name: "app-01",
    host: "10.0.0.1",
    port: 22,
    username: "deploy",
    auth: "agent",
    privateKeyPath: null,
    proxyJumpHostId: null,
    proxyJumpRaw: null,
    tagIds,
    pinned: false,
    autoConnectTunnels: false,
    autoReconnect: true,
    notifyOnStatusChange: false,
    tunnels: [],
    hasSavedSecret: false,
  };
}

describe("P0 terminal helpers", () => {
  describe("isProductionSshHost", () => {
    const tags: OpsTag[] = [
      { id: PRESET_PROD_TAG_ID, name: "Prod", icon: "shield", color: "red" },
      { id: "tag-cn-prod", name: "线上核心", icon: "flame", color: "red" },
      { id: "tag-dev", name: "Dev", icon: "code", color: "blue" },
    ];

    it("detects preset Prod UUID and custom production tags", () => {
      expect(isProductionSshHost(makeHost([PRESET_PROD_TAG_ID]), [])).toBe(true);
      expect(isProductionSshHost(makeHost(["tag-cn-prod"]), tags)).toBe(true);
      expect(isProductionSshHost(makeHost(["tag-dev"]), tags)).toBe(false);
      expect(isProductionSshHost(undefined, tags)).toBe(false);
    });
  });

  describe("stripSingleMarkdownCodeFence", () => {
    it("strips a single complete backtick or tilde fence", () => {
      expect(stripSingleMarkdownCodeFence("```bash\necho hi\nls -la\n```")).toBe("echo hi\nls -la");
      expect(stripSingleMarkdownCodeFence("~~~sh\r\nwhoami\r\n~~~")).toBe("whoami");
      expect(stripSingleMarkdownCodeFence("````\n```\ninner\n````")).toBe("```\ninner");
    });

    it("returns null for multiple blocks or trailing prose", () => {
      expect(stripSingleMarkdownCodeFence("```sh\necho 1\n```\ntext\n```sh\necho 2\n```")).toBeNull();
      expect(stripSingleMarkdownCodeFence("```sh\necho 1\n```\nmore text")).toBeNull();
      expect(stripSingleMarkdownCodeFence("echo plain")).toBeNull();
    });
  });

  describe("POSIX local drop quoting & O(1) drop hub multiplexing", () => {
    it("quotes paths with spaces and single quotes safely", () => {
      expect(quotePosixShellWord("/tmp/plain.txt")).toBe("/tmp/plain.txt");
      expect(quotePosixShellWord("/Users/me/My File's.txt")).toBe("'/Users/me/My File'\\''s.txt'");
      expect(quotePosixShellWord("/bad\npath")).toBeUndefined();
      expect(formatDroppedLocalPaths(["/tmp/a.txt", "/tmp/b c.txt"])).toBe("/tmp/a.txt '/tmp/b c.txt' ");
      expect(formatDroppedLocalPaths([])).toBeUndefined();
    });

    it("multiplexes 16 mounted panes onto a single platform listenForDrop IPC subscription", async () => {
      let emit: ((event: TerminalRemoteDrop) => void) | undefined;
      const unlisten = vi.fn();
      const listenForDrop = vi.fn((cb: (event: TerminalRemoteDrop) => void) => {
        emit = cb;
        return Promise.resolve(unlisten);
      });
      const platform: TerminalRemoteTransferPlatform = {
        listenForDrop,
        start: vi.fn(),
        cancel: vi.fn(),
      };

      const received = vi.fn();
      const unsubs = Array.from({ length: 16 }, () => subscribeTerminalDrop(platform, received));
      await Promise.resolve();

      expect(listenForDrop).toHaveBeenCalledTimes(1);
      emit?.({ type: "over", x: 10, y: 20 });
      expect(received).toHaveBeenCalledTimes(16);

      for (const unsub of unsubs.slice(0, 15)) unsub();
      expect(unlisten).not.toHaveBeenCalled();

      unsubs[15]();
      expect(unlisten).toHaveBeenCalledTimes(1);
    });
  });

  describe("findUnixTimestampAtColumn", () => {
    it("parses standalone 10-digit seconds and 13-digit milliseconds", () => {
      const line = "ts=1700000000 ms=1700000000123 id=abc1700000000";
      const sec = findUnixTimestampAtColumn(line, 5);
      expect(sec?.unit).toBe("seconds");
      expect(sec?.epochMs).toBe(1700000000 * 1000);

      const ms = findUnixTimestampAtColumn(line, 20);
      expect(ms?.unit).toBe("milliseconds");
      expect(ms?.epochMs).toBe(1700000000123);

      // Embedded in identifier -> ignored
      expect(findUnixTimestampAtColumn(line, 40)).toBeUndefined();
    });
  });

  describe("terminal store unreadOutput tiering", () => {
    it("marks background tabs unread and clears on selectTab", () => {
      const store = createTerminalStore();
      const first = store.getState().createTab();
      const second = store.getState().createTab();
      // second is active; marking second unread is a no-op
      store.getState().setTabUnreadOutput(second.tabId, true);
      expect(store.getState().tabs.find((t) => t.id === second.tabId)?.unreadOutput).toBeFalsy();

      // marking background first tab unread works
      store.getState().setTabUnreadOutput(first.tabId, true);
      expect(store.getState().tabs.find((t) => t.id === first.tabId)?.unreadOutput).toBe(true);

      // selecting first clears unreadOutput
      store.getState().selectTab(first.tabId);
      expect(store.getState().tabs.find((t) => t.id === first.tabId)?.unreadOutput).toBe(false);
    });
  });
});
