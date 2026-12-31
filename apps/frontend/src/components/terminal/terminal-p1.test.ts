import { describe, expect, it, vi } from "vitest";
import {
  expandQuickCommand,
  isQuickCommandAvailable,
  matchWildcard,
  type QuickCommand,
} from "./terminal-quick-commands";
import {
  filterPaletteItems,
  type TerminalPaletteItem,
} from "./terminal-command-palette";
import {
  createTerminalSyncGroupsStore,
  looksLikePrivilegePrompt,
} from "./terminal-sync-groups";

describe("P1 terminal modules", () => {
  describe("Quick Commands template engine & scoping", () => {
    const cmd: QuickCommand = {
      id: "qc-test",
      name: "Inspect DB",
      command: "PGPASSWORD={{param.pass|sh}} psql -h {{ctx.host|sh}} -c \"docker ps --format '{{.Names}}'\" {{param.db|sh}}",
      category: "DB",
      sendEnter: false,
      parameters: [
        { name: "pass", label: "Password", kind: "secret", required: true },
        { name: "db", label: "Database", kind: "text", defaultValue: "app_db", required: true },
      ],
      availability: {
        protocols: ["ssh"],
        tagIds: ["tag-prod"],
        hostPatterns: ["*.prod.internal"],
      },
    };

    it("expands params & context with |sh, preserves foreign Go templates, and redacts secrets in preview", () => {
      const result = expandQuickCommand(
        cmd,
        { pass: "s3cr'et", db: "my db" },
        { protocol: "ssh", host: "db-1.prod.internal", tagIds: ["tag-prod"] },
      );
      expect(result.missingParams).toEqual([]);
      expect(result.hasSecrets).toBe(true);
      expect(result.command).toContain("PGPASSWORD='s3cr'\\''et'");
      expect(result.command).toContain("{{.Names}}");
      expect(result.command).toContain("'my db'");
      expect(result.preview).not.toContain("s3cr");
      expect(result.preview).toContain("••••••");
    });

    it("enforces protocol, tag, and wildcard host scoping", () => {
      expect(matchWildcard("*.prod.internal", "db-1.prod.internal")).toBe(true);
      expect(matchWildcard("*.prod.internal", "db-1.dev.internal")).toBe(false);
      expect(isQuickCommandAvailable(cmd, { protocol: "local" })).toBe(false);
      expect(isQuickCommandAvailable(cmd, { protocol: "ssh", host: "db-1.prod.internal", tagIds: ["tag-dev"] })).toBe(false);
      expect(isQuickCommandAvailable(cmd, { protocol: "ssh", host: "db-1.prod.internal", tagIds: ["tag-prod"] })).toBe(true);
    });
  });

  describe("Terminal Command Palette", () => {
    const items: TerminalPaletteItem[] = [
      { id: "1", category: "action", title: "Split Right", icon: "splitRight", run: vi.fn() },
      { id: "2", category: "session", title: "api-server", subtitle: "/srv/api", icon: "server", run: vi.fn() },
      { id: "3", category: "host", title: "Dragonfly Prod", subtitle: "root@10.0.0.1:22", icon: "server", run: vi.fn() },
      { id: "4", category: "quickCommand", title: "Docker Logs", subtitle: "Docker · docker logs", icon: "terminal", run: vi.fn() },
    ];

    it("routes prefixes >, @, #, ! and scores multi-keyword queries", () => {
      expect(filterPaletteItems(items, ">split").map((r) => r.item.id)).toEqual(["1"]);
      expect(filterPaletteItems(items, "@api").map((r) => r.item.id)).toEqual(["2"]);
      expect(filterPaletteItems(items, "#prod 10.0").map((r) => r.item.id)).toEqual(["3"]);
      expect(filterPaletteItems(items, "!docker").map((r) => r.item.id)).toEqual(["4"]);
    });
  });

  describe("Sync Groups & Privilege Prompt Guard", () => {
    it("enforces single group per pane, broadcast targets, and auto-isolate on reconnect", () => {
      const store = createTerminalSyncGroupsStore();
      const g1 = store.getState().createGroup("Cluster", ["p1", "p2", "p3"]);
      expect(store.getState().getBroadcastTargets("p1")).toEqual(["p2", "p3"]);

      // Reconnecting p2 auto-isolates it
      store.getState().isolateOnReconnect("p2");
      expect(store.getState().getBroadcastTargets("p1")).toEqual(["p3"]);
      expect(store.getState().getBroadcastTargets("p2")).toEqual([]);

      // Resuming restores p2
      store.getState().setPaneIsolated("p2", false);
      expect(store.getState().getBroadcastTargets("p1")).toEqual(["p2", "p3"]);

      // Single-group invariant
      const g2 = store.getState().createGroup("Other", ["p4"]);
      expect(store.getState().addPaneToGroup(g2, "p1")).toBe(false);
      store.getState().disbandGroup(g1);
      expect(store.getState().addPaneToGroup(g2, "p1")).toBe(true);
    });

    it("detects sudo/password/OTP prompts and rejects auth failure notices", () => {
      expect(looksLikePrivilegePrompt("[sudo] password for deploy: ")).toBe(true);
      expect(looksLikePrivilegePrompt("Enter passphrase for key '/root/.ssh/id_ed25519': ")).toBe(true);
      expect(looksLikePrivilegePrompt("Verification code: ")).toBe(true);
      expect(looksLikePrivilegePrompt("请输入密码：")).toBe(true);
      expect(looksLikePrivilegePrompt("Sorry, try again.")).toBe(false);
      expect(looksLikePrivilegePrompt("Authentication failure")).toBe(false);
      expect(looksLikePrivilegePrompt("deploy@prod:~$ ls -la")).toBe(false);
    });
  });
});

it("preserves a pending group's identity during unrelated membership edits", () => {
  const store = createTerminalSyncGroupsStore();
  const state = store.getState();
  state.createGroup("ab", ["a", "b"]);
  const group = store.getState().groups[0];
  state.createGroup("e", ["e"]);
  state.createGroup("cd", ["c", "d"]);
  state.removePane("c");
  expect(state.getPaneStatus("d")).toBeUndefined();
  expect(state.getPaneStatus("e")).toBeDefined();
  state.setPaneIsolated("a", false);
  expect(store.getState().groups[0]).toBe(group);
  expect(state.addPaneToGroup("missing", "x")).toBe(false);
  state.setPaneIsolated("b", true);
  expect(store.getState().groups[0]).not.toBe(group);
});

it("checks isolation, ownership and destination symmetry across short state traces", () => {
  const ids = ["a", "b", "c"];
  const actions = ["isolate", "resume", "toggle", "remove", "reassign", "reconnect", "join"];
  for (let trace = 0; trace < actions.length ** 4; trace++) {
    const store = createTerminalSyncGroupsStore();
    const s = store.getState();
    const id = s.createGroup("abc", [...ids, "a"]);
    for (let step = 0; step < 4; step++) {
      switch (actions[Math.floor(trace / actions.length ** step) % actions.length]) {
        case "isolate": s.setPaneIsolated("a", true); break;
        case "resume": s.setPaneIsolated("a", false); break;
        case "toggle": s.toggleGroupEnabled(id); break;
        case "remove": s.removePane("b"); break;
        case "reassign": s.createGroup("ac", ["a", "c"]); break;
        case "reconnect": s.isolateOnReconnect("c"); break;
        case "join": s.addPaneToGroup(id, "b"); break;
      }
    }
    const groups = store.getState().groups;
    const members = groups.flatMap(g => g.memberPaneIds);
    expect(new Set(members).size).toBe(members.length);
    for (const group of groups) expect(group.isolatedPaneIds.every(p => group.memberPaneIds.includes(p))).toBe(true);
    for (const source of ids) {
      const group = groups.find(g => g.memberPaneIds.includes(source));
      const expected = !group?.enabled || group.isolatedPaneIds.includes(source) ? []
        : group.memberPaneIds.filter(p => p !== source && !group.isolatedPaneIds.includes(p));
      expect(s.getBroadcastTargets(source)).toEqual(expected);
    }
  }
});
