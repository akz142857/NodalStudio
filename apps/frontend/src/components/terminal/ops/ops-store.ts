import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import type {
  HostTunnelRuntime,
  OpsCatalogSnapshot,
  OpsTag,
  SshHostProfile,
} from "../../../platform/ops";
import type { TerminalTabColor } from "../terminal-types";

export type OpsFilter =
  | { kind: "all" }
  | { kind: "active" }
  | { kind: "tag"; tagId: string };

const SIDEBAR_WIDTH_KEY = "nodalstudio:terminal:ops-sidebar-width";
export const OPS_SIDEBAR_DEFAULT_WIDTH = 264;
export const OPS_SIDEBAR_MIN_WIDTH = 216;
export const OPS_SIDEBAR_MAX_WIDTH = 420;

function loadSidebarWidth(): number {
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed)) {
      return Math.min(OPS_SIDEBAR_MAX_WIDTH, Math.max(OPS_SIDEBAR_MIN_WIDTH, Math.round(parsed)));
    }
  } catch {
    // ignore storage errors
  }
  return OPS_SIDEBAR_DEFAULT_WIDTH;
}

function saveSidebarWidth(width: number): void {
  try {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // ignore storage errors
  }
}

export interface OpsStoreState {
  loaded: boolean;
  tags: OpsTag[];
  hosts: SshHostProfile[];
  runtimes: Record<string, HostTunnelRuntime>;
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
  setFilter: (filter: OpsFilter) => void;
  setSearch: (search: string) => void;
  setSidebarWidth: (width: number) => void;
  toggleHostExpanded: (hostId: string) => void;
}

export function createOpsStore() {
  return createStore<OpsStoreState>((set) => ({
    loaded: false,
    tags: [],
    hosts: [],
    runtimes: {},
    filter: { kind: "all" },
    search: "",
    sidebarWidth: loadSidebarWidth(),
    expandedHostIds: {},

    hydrate(snapshot) {
      const runtimeMap: Record<string, HostTunnelRuntime> = {};
      for (const runtime of snapshot.runtimes) {
        runtimeMap[runtime.hostId] = runtime;
      }
      set({
        loaded: true,
        tags: snapshot.tags,
        hosts: snapshot.hosts,
        runtimes: runtimeMap,
      });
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
      set((state) => ({
        runtimes: { ...state.runtimes, [runtime.hostId]: runtime },
      }));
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
      saveSidebarWidth(clamped);
      set({ sidebarWidth: clamped });
    },

    toggleHostExpanded(hostId) {
      set((state) => ({
        expandedHostIds: {
          ...state.expandedHostIds,
          [hostId]: !state.expandedHostIds[hostId],
        },
      }));
    },
  }));
}

export type OpsStore = ReturnType<typeof createOpsStore>;

export function useOpsStore<T>(store: OpsStore, selector: (state: OpsStoreState) => T): T {
  return useStore(store, selector);
}

export function isTunnelActive(runtime?: HostTunnelRuntime): boolean {
  return (
    runtime?.state === "connected" ||
    runtime?.state === "connecting" ||
    runtime?.state === "reconnecting"
  );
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
