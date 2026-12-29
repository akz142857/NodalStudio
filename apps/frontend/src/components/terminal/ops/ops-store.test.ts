import { describe, expect, it, vi } from "vitest";
import type { HostTunnelRuntime, OpsTag, SshHostProfile } from "../../../platform/ops";
import { createOpsStore, filterOpsHosts, isTunnelActive, resolveHostColor, stopTunnelRule } from "./ops-store";

const prodTag: OpsTag = {
  id: "tag-prod",
  name: "Prod",
  icon: "shield",
  color: "red",
};

const testTag: OpsTag = {
  id: "tag-test",
  name: "Test",
  icon: "flask",
  color: "teal",
};

const devTag: OpsTag = {
  id: "tag-dev",
  name: "Dev",
  icon: "code",
  color: "blue",
};

const makeHost = (overrides: Partial<SshHostProfile> = {}): SshHostProfile => ({
  id: "host-1",
  name: "Dragonfly Prod",
  host: "64.23.157.26",
  port: 22,
  username: "root",
  auth: "agent",
  privateKeyPath: null,
  proxyJumpHostId: null,
  proxyJumpRaw: null,
  tagIds: ["tag-prod"],
  pinned: false,
  autoConnectTunnels: false,
  autoReconnect: true,
  notifyOnStatusChange: false,
  tunnels: [
    {
      id: "rule-1",
      name: "Dashboard",
      kind: "local",
      bindHost: "127.0.0.1",
      bindPort: 6002,
      targetHost: "127.0.0.1",
      targetPort: 6001,
      enabled: true,
    },
  ],
  hasSavedSecret: false,
  ...overrides,
});

describe("ops-store helpers", () => {
  it.each([[true, true], [false, false], [true, false], [false, true]])("retains the connected sibling and its probe after a late stop reply (event: %s, reply: %s)", async (versioned, versionedReply) => {
    const store = createOpsStore();
    const { hydrate, setRuntime, setProbe } = store.getState();
    const host = makeHost();
    const pending: HostTunnelRuntime = {
      hostId: host.id, state: "connecting", activeRuleIds: ["c"], connectedRuleIds: [], recentLogs: [],
      sessions: [{ id: "session-c", state: "connecting", ruleIds: ["c"] }],
      revision: versionedReply ? 2 : undefined,
    };
    const connected: HostTunnelRuntime = {
      ...pending, state: "connected", activeRuleIds: ["c", "d"], connectedRuleIds: ["c"],
      sessions: [{ id: "session-c", state: "connected", ruleIds: ["c"] }],
      revision: versioned ? 3 : undefined,
    };
    const probe = {
      hostId: host.id, sessionId: "session-c", ruleId: "c", tls: true,
      completed: { result: "tlsVerified" as const, at: 12345 },
    };
    hydrate({ hosts: [host], tags: [], runtimes: [{
      ...pending, state: "connected", activeRuleIds: ["a", "c"], connectedRuleIds: ["a"],
      revision: versioned ? 1 : undefined,
    }] });
    const api = { disconnectTunnel: vi.fn(), disconnectTunnelRule: vi.fn().mockResolvedValue(pending) };
    const stopping = stopTunnelRule(store, api, host.id, "a");
    setRuntime(connected);
    setProbe(probe);
    await stopping;
    expect(api.disconnectTunnelRule).toHaveBeenCalledExactlyOnceWith(host.id, "a");
    expect(api.disconnectTunnel).not.toHaveBeenCalled();
    expect(store.getState().runtimes[host.id]).toBe(connected);
    expect(Object.values(store.getState().probes)).toEqual([probe]);
    if (versioned) {
      setRuntime(pending);
      hydrate({ hosts: [host], tags: [], runtimes: [pending] });
      hydrate({ hosts: [host], tags: [], runtimes: [] });
      expect(store.getState().runtimes[host.id]).toBe(connected);
      expect(Object.values(store.getState().probes)).toEqual([probe]);
      setRuntime({ ...pending, revision: 4 });
      expect(store.getState().runtimes[host.id].state).toBe("connecting");
      expect(store.getState().probes).toEqual({});
    }
  });

  it("retains checks on refresh but rejects late results from a previous connection", () => {
    const store = createOpsStore();
    const runtime: HostTunnelRuntime = {
      hostId: "host-1", state: "connected", activeRuleIds: ["rule-1"], recentLogs: [],
      sessions: [{ id: "before", state: "connected", ruleIds: ["rule-1"] }],
    };
    const probe = {
      hostId: "host-1", sessionId: "before", ruleId: "rule-1", tls: true,
      completed: { result: "tlsFailed" as const, at: 12345 },
    };
    const { hydrate, setRuntime, setProbe, removeHost } = store.getState();
    setRuntime(runtime);
    setProbe(probe);
    hydrate({ hosts: [makeHost()], tags: [], runtimes: [{ ...runtime }] });
    expect(Object.values(store.getState().probes)).toEqual([probe]);
    setRuntime({ ...runtime, sessions: [{ id: "after", state: "connected", ruleIds: ["rule-1"] }] });
    expect(store.getState().probes).toEqual({});
    const next = { ...probe, sessionId: "after" };
    setProbe(next);
    setProbe(probe);
    expect(Object.values(store.getState().probes)).toEqual([next]);
    removeHost("host-1");
    expect(store.getState().probes).toEqual({});
  });

  it("isolates probes across hosts and ignores completions for superseded or cleared requests", () => {
    const store = createOpsStore();
    const { setRuntime, setProbe, finishProbe } = store.getState();
    const host1: HostTunnelRuntime = {
      hostId: "host-1", state: "connected", activeRuleIds: ["rule-1"], recentLogs: [],
      sessions: [{ id: "shared", state: "connected", ruleIds: ["rule-1"] }],
    };
    const host2: HostTunnelRuntime = {
      hostId: "host-2", state: "connected", activeRuleIds: ["rule-1"], recentLogs: [],
      sessions: [{ id: "shared", state: "connected", ruleIds: ["rule-1"] }],
    };
    setRuntime(host1);
    setRuntime(host2);
    const req1 = { hostId: "host-1", sessionId: "shared", ruleId: "rule-1", tls: false };
    const req2 = { hostId: "host-2", sessionId: "shared", ruleId: "rule-1", tls: true };
    setProbe(req1);
    setProbe(req2);
    expect(Object.values(store.getState().probes)).toHaveLength(2);

    // Clearing via disconnect then reconnecting with the same session id still rejects the old pending request.
    setRuntime({ ...host1, state: "disconnected", sessions: [] });
    setRuntime(host1);
    finishProbe(req1, { result: "greeting", at: 100 });
    expect(Object.values(store.getState().probes)).toEqual([req2]);

    // A transient cancel restores the previous completed check when provided.
    const completed = { ...req2, completed: { result: "tlsVerified" as const, at: 200 } };
    finishProbe(req2, completed.completed);
    const retry = { ...req2, tls: false };
    setProbe(retry);
    finishProbe(retry, undefined, completed);
    expect(Object.values(store.getState().probes)).toEqual([completed]);
  });

  it("resolves host color from the first colored tag", () => {
    const tags = [prodTag, testTag, devTag];
    expect(resolveHostColor(makeHost({ tagIds: ["tag-prod"] }), tags)).toBe("red");
    expect(resolveHostColor(makeHost({ tagIds: ["tag-test", "tag-prod"] }), tags)).toBe("teal");
    expect(resolveHostColor(makeHost({ tagIds: [] }), tags)).toBe("none");
  });

  it("identifies active tunnel states", () => {
    expect(isTunnelActive(undefined)).toBe(false);
    expect(isTunnelActive({ hostId: "h", state: "disconnected", activeRuleIds: [], recentLogs: [] })).toBe(
      false,
    );
    expect(isTunnelActive({ hostId: "h", state: "error", activeRuleIds: [], recentLogs: [] })).toBe(
      false,
    );
    expect(isTunnelActive({ hostId: "h", state: "connecting", activeRuleIds: ["r1"], recentLogs: [] })).toBe(
      true,
    );
    expect(
      isTunnelActive({ hostId: "h", state: "reconnecting", activeRuleIds: ["r1"], recentLogs: [] }),
    ).toBe(true);
    expect(isTunnelActive({ hostId: "h", state: "connected", activeRuleIds: ["r1"], recentLogs: [] })).toBe(
      true,
    );
  });

  it("filters hosts by all, active tunnel, tag, and multi-term search (name/IP/tag/ports)", () => {
    const prodHost = makeHost();
    const testHost = makeHost({
      id: "host-2",
      name: "Staging API",
      host: "100.100.15.20",
      username: "deploy",
      tagIds: ["tag-test"],
      tunnels: [
        {
          id: "rule-2",
          name: "Postgres",
          kind: "local",
          bindHost: "127.0.0.1",
          bindPort: 15432,
          targetHost: "10.0.0.5",
          targetPort: 5432,
          enabled: true,
        },
      ],
    });
    const tags = [prodTag, testTag, devTag];
    const runtimes: Record<string, HostTunnelRuntime> = {
      "host-1": { hostId: "host-1", state: "connected", activeRuleIds: ["rule-1"], recentLogs: [] },
      "host-2": { hostId: "host-2", state: "disconnected", activeRuleIds: [], recentLogs: [] },
    };

    expect(filterOpsHosts([prodHost, testHost], tags, runtimes, { kind: "all" }, "")).toHaveLength(
      2,
    );
    expect(
      filterOpsHosts([prodHost, testHost], tags, runtimes, { kind: "active" }, "").map(
        (h) => h.id,
      ),
    ).toEqual(["host-1"]);
    expect(
      filterOpsHosts([prodHost, testHost], tags, runtimes, { kind: "tag", tagId: "tag-test" }, "")
        .map((h) => h.id),
    ).toEqual(["host-2"]);
    // Search by forwarded port number
    expect(
      filterOpsHosts([prodHost, testHost], tags, runtimes, { kind: "all" }, "6002").map(
        (h) => h.id,
      ),
    ).toEqual(["host-1"]);
    // Multi-term search combining tag name and target port
    expect(
      filterOpsHosts([prodHost, testHost], tags, runtimes, { kind: "all" }, "test 5432").map(
        (h) => h.id,
      ),
    ).toEqual(["host-2"]);
  });
});

describe("createOpsStore", () => {
  it("hydrates snapshot, updates hosts/tags, clears stale proxyJump refs, and resets deleted tag filter", () => {
    const store = createOpsStore();
    const bastion = makeHost({ id: "bastion", name: "Bastion", tagIds: ["tag-prod"] });
    const app = makeHost({
      id: "app",
      name: "App",
      proxyJumpHostId: "bastion",
      tagIds: ["tag-prod"],
    });

    store.getState().hydrate({
      tags: [prodTag, testTag],
      hosts: [bastion, app],
      runtimes: [
        { hostId: "bastion", state: "connected", activeRuleIds: ["rule-1"], recentLogs: ["connected"] },
      ],
    });

    expect(store.getState().loaded).toBe(true);
    expect(store.getState().runtimes["bastion"]?.state).toBe("connected");

    // Removing bastion clears proxyJumpHostId on dependent host and removes runtime
    store.getState().removeHost("bastion");
    expect(store.getState().hosts.map((h) => h.id)).toEqual(["app"]);
    expect(store.getState().hosts[0]?.proxyJumpHostId).toBeNull();
    expect(store.getState().runtimes["bastion"]).toBeUndefined();

    // Selecting tag filter then deleting tag resets filter to "all" and strips tagId from hosts
    store.getState().setFilter({ kind: "tag", tagId: "tag-prod" });
    store.getState().removeTag("tag-prod");
    expect(store.getState().filter).toEqual({ kind: "all" });
    expect(store.getState().hosts[0]?.tagIds).toEqual([]);

    // Sidebar width clamps to [216, 420]
    store.getState().setSidebarWidth(100);
    expect(store.getState().sidebarWidth).toBe(216);
    store.getState().setSidebarWidth(999);
    expect(store.getState().sidebarWidth).toBe(420);

    // Store explicit expansion preferences
    store.getState().setHostExpanded("app", true);
    expect(store.getState().expandedHostIds["app"]).toBe(true);
    store.getState().setHostExpanded("app", false);
    expect(store.getState().expandedHostIds["app"]).toBe(false);
  });
});
