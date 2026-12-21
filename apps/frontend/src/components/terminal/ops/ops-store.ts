import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import type {
  HostTunnelRuntime,
  OpsCatalogSnapshot,
  OpsPlatform,
  OpsTag,
  SshHostProfile,
  TunnelProbeResult,
} from "../../../platform/ops";
import type { TerminalTabColor } from "../terminal-types";
import { readPanelWidth, WORKSPACE_DETAIL_WIDTH, writePanelWidth } from "../../../design-system/workspace-layout";

export type OpsFilter =
  | { kind: "all" }
  | { kind: "active" }
  | { kind: "tag"; tagId: string };

const SIDEBAR_WIDTH_KEY = "nodalstudio:terminal:ops-sidebar-width";
export const OPS_SIDEBAR_DEFAULT_WIDTH = WORKSPACE_DETAIL_WIDTH;
export const OPS_SIDEBAR_MIN_WIDTH = 216;
export const OPS_SIDEBAR_MAX_WIDTH = 420;

export type ProbeOutcome = TunnelProbeResult | "busy" | "offline" | "failed";

export interface TunnelProbe {
  hostId: string;
  sessionId: string;
  ruleId: string;
  tls: boolean;
  completed?: { result: ProbeOutcome; at: number };
}

type Probes = Record<string, TunnelProbe | undefined>;

export function probeKey(hostId: string, sessionId: string, ruleId: string) {
  return `${hostId}\0${sessionId}\0${ruleId}`;
}

function isCurrentProbe(runtime: HostTunnelRuntime | undefined, probe: TunnelProbe) {
  return runtime?.sessions?.some((session) =>
    session.id === probe.sessionId && session.state === "connected" && session.ruleIds.includes(probe.ruleId));
}

function activeProbes(probes: Probes, runtimes: Record<string, HostTunnelRuntime>): Probes {
  const entries = Object.entries(probes);
  const kept = entries.filter(([, probe]) => probe && isCurrentProbe(runtimes[probe.hostId], probe));
  return kept.length === entries.length ? probes : Object.fromEntries(kept);
}

export interface OpsStoreState {
  loaded: boolean;
  tags: OpsTag[];
  hosts: SshHostProfile[];
  runtimes: Record<string, HostTunnelRuntime>;
  probes: Probes;
  filter: OpsFilter;
  search: string;
  sidebarWidth: number;
  expandedHostIds: Record<string, boolean>;
  hydrate: (snapshot: OpsCatalogSnapshot) => void;
  upsertHost: (host: SshHostProfile) => void;
  removeHost: (hostId: string) => void;
  upsertTag: (tag: OpsTag) => void;
  removeTag: (tagId: string) => void;
  setRuntime: (runtime: HostTunnelRuntime) => void;
  setProbe: (probe: TunnelProbe) => void;
  finishProbe: (
    pending: TunnelProbe,
    completed?: { result: ProbeOutcome; at: number },
    fallback?: TunnelProbe,
  ) => void;
  setFilter: (filter: OpsFilter) => void;
  setSearch: (search: string) => void;
  setSidebarWidth: (width: number) => void;
  setHostExpanded: (hostId: string, expanded: boolean) => void;
}

export function createOpsStore() {
  return createStore<OpsStoreState>((set) => ({
    loaded: false,
    tags: [],
    hosts: [],
    runtimes: {},
    probes: {},
    filter: { kind: "all" },
    search: "",
    sidebarWidth: readPanelWidth(SIDEBAR_WIDTH_KEY, OPS_SIDEBAR_DEFAULT_WIDTH, OPS_SIDEBAR_MIN_WIDTH, OPS_SIDEBAR_MAX_WIDTH),
    expandedHostIds: {},

    hydrate(snapshot) {
      const runtimeMap: Record<string, HostTunnelRuntime> = {};
      for (const runtime of snapshot.runtimes) {
        runtimeMap[runtime.hostId] = runtime;
      }
      set((state) => ({
        loaded: true,
        tags: snapshot.tags,
        hosts: snapshot.hosts,
        runtimes: runtimeMap,
        probes: activeProbes(state.probes, runtimeMap),
      }));
    },

    upsertHost(host) {
      set((state) => {
        const exists = state.hosts.some((item) => item.id === host.id);
        return {
          hosts: exists
            ? state.hosts.map((item) => (item.id === host.id ? host : item))
            : [...state.hosts, host],
        };
      });
    },

    removeHost(hostId) {
      set((state) => {
        const nextRuntimes = { ...state.runtimes };
        delete nextRuntimes[hostId];
        return {
          hosts: state.hosts
            .filter((item) => item.id !== hostId)
            .map((item) =>
              item.proxyJumpHostId === hostId ? { ...item, proxyJumpHostId: null } : item,
            ),
          runtimes: nextRuntimes,
          probes: activeProbes(state.probes, nextRuntimes),
        };
      });
    },

    upsertTag(tag) {
      set((state) => {
        const exists = state.tags.some((item) => item.id === tag.id);
        return {
          tags: exists
            ? state.tags.map((item) => (item.id === tag.id ? tag : item))
            : [...state.tags, tag],
        };
      });
    },

    removeTag(tagId) {
      set((state) => ({
        tags: state.tags.filter((item) => item.id !== tagId),
        hosts: state.hosts.map((host) => ({
          ...host,
          tagIds: host.tagIds.filter((id) => id !== tagId),
        })),
        filter:
          state.filter.kind === "tag" && state.filter.tagId === tagId
            ? { kind: "all" }
            : state.filter,
      }));
    },

    setRuntime(runtime) {
      set((state) => {
        const runtimes = { ...state.runtimes, [runtime.hostId]: runtime };
        return { runtimes, probes: activeProbes(state.probes, runtimes) };
      });
    },

    setProbe(probe) {
      set((state) => {
        // A probe may finish after its dialog closes or its SSH process is replaced.
        if (!isCurrentProbe(state.runtimes[probe.hostId], probe)) return state;
        return { probes: { ...state.probes, [probeKey(probe.hostId, probe.sessionId, probe.ruleId)]: probe } };
      });
    },

    finishProbe(pending, completed, fallback) {
      set((state) => {
        const key = probeKey(pending.hostId, pending.sessionId, pending.ruleId);
        // Ignore replies from probes that were cleared on reconnect or superseded.
        if (state.probes[key] !== pending || !isCurrentProbe(state.runtimes[pending.hostId], pending)) {
          return state;
        }
        if (completed) {
          return { probes: { ...state.probes, [key]: { ...pending, completed } } };
        }
        if (fallback && isCurrentProbe(state.runtimes[fallback.hostId], fallback)) {
          return { probes: { ...state.probes, [key]: fallback } };
        }
        const nextProbes = { ...state.probes };
        delete nextProbes[key];
        return { probes: nextProbes };
      });
    },

    setFilter(filter) {
      set({ filter });
    },

    setSearch(search) {
      set({ search });
    },

    setSidebarWidth(width) {
      const clamped = Math.min(
        OPS_SIDEBAR_MAX_WIDTH,
        Math.max(OPS_SIDEBAR_MIN_WIDTH, Math.round(width)),
      );
      writePanelWidth(SIDEBAR_WIDTH_KEY, clamped);
      set({ sidebarWidth: clamped });
    },

    setHostExpanded(hostId, expanded) {
      set((state) => ({
        expandedHostIds: {
          ...state.expandedHostIds,
          [hostId]: expanded,
        },
      }));
    },
  }));
}

export type OpsStore = ReturnType<typeof createOpsStore>;

export function useOpsStore<T>(store: OpsStore, selector: (state: OpsStoreState) => T): T {
  return useStore(store, selector);
}

export async function startHostTunnels(store: OpsStore, api: OpsPlatform, hostId: string, ruleIds?: string[]) {
  const before = store.getState().runtimes[hostId];
  const runtime = await api.connectTunnel(hostId, ruleIds);
  // A live event can already have advanced the session past the initial connecting reply.
  if (store.getState().runtimes[hostId] === before) store.getState().setRuntime(runtime);
}

export function isTunnelActive(runtime?: HostTunnelRuntime): boolean {
  return (
    runtime?.state === "connected" ||
    runtime?.state === "connecting" ||
    runtime?.state === "reconnecting"
  );
}

export const PRESET_PROD_TAG_ID = "00000000-0000-4000-8000-000000000001";

const PRODUCTION_TAG_NAME_RE = /(?:^|[\s/_-])(?:prod|production|prd|live)(?:$|[\s/_-])|生产|线上/iu;

export function isProductionSshHost(
  host: SshHostProfile | undefined,
  tags: readonly OpsTag[],
): boolean {
  if (!host) return false;
  if (host.tagIds.includes(PRESET_PROD_TAG_ID)) return true;
  for (const tagId of host.tagIds) {
    const tag = tags.find((item) => item.id === tagId);
    if (tag && PRODUCTION_TAG_NAME_RE.test(tag.name.trim())) {
      return true;
    }
  }
  return false;
}

export function resolveHostColor(host: SshHostProfile, tags: readonly OpsTag[]): TerminalTabColor {
  for (const tagId of host.tagIds) {
    const tag = tags.find((item) => item.id === tagId);
    if (tag && tag.color !== "none") {
      return tag.color;
    }
  }
  return "none";
}

export function filterOpsHosts(
  hosts: readonly SshHostProfile[],
  tags: readonly OpsTag[],
  runtimes: Record<string, HostTunnelRuntime>,
  filter: OpsFilter,
  search: string,
): SshHostProfile[] {
  const query = search.trim().toLocaleLowerCase();
  const tagById = new Map(tags.map((tag) => [tag.id, tag]));

  return hosts.filter((host) => {
    if (filter.kind === "active" && !isTunnelActive(runtimes[host.id])) {
      return false;
    }
    if (filter.kind === "tag" && !host.tagIds.includes(filter.tagId)) {
      return false;
    }
    if (!query) return true;

    const tagNames = host.tagIds
      .map((id) => tagById.get(id)?.name ?? "")
      .join(" ")
      .toLocaleLowerCase();
    const tunnelSummary = host.tunnels
      .map(
        (rule) =>
          `${rule.name} ${rule.bindHost}:${rule.bindPort} ${rule.targetHost ?? ""}:${rule.targetPort ?? ""}`,
      )
      .join(" ")
      .toLocaleLowerCase();
    const haystack = `${host.name} ${host.host} ${host.username} ${host.port} ${tagNames} ${tunnelSummary}`.toLocaleLowerCase();
    return query.split(/\s+/).every((term) => haystack.includes(term));
  });
}
