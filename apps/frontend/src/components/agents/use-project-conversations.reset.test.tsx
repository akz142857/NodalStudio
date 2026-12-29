import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { selectWorkspaceGeneration } from "../../platform/workspace-storage";
import { saveLocalSessionCursor, type LocalAgentSession } from "../../platform/local-agent-sessions";
import { discoverCodexSessions } from "./native-codex-reader";
import { discoverExternalAgentSessions, type NativeHistoryEngine } from "./native-session-reader";
import { useConversationHistory, useProjectConversations } from "./use-project-conversations";

const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("../../platform/desktop-invoke", () => ({ invoke }));

function open(client: QueryClient, engine: NativeHistoryEngine, archived = false) {
  const options = {
    root: "/repo", repoKey: "project", enabled: true, ready: false, scope: null,
    readers: new Set([engine]), archiveOpen: archived, roleIds: [], paths: [], runs: [],
  };
  return renderHook(() => useProjectConversations(options), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

function emptyReply(command: string) {
  if (command === "list_local_agent_sessions") return [];
  if (command === "list_local_session_run_links") return {};
  if (command === "discover_codex_sessions") return { sessions: [], nextCursor: null };
  if (command === "discover_external_agent_sessions") return { count: 0, nextCursor: null };
  return null;
}

afterEach(() => {
  cleanup();
  invoke.mockReset();
  selectWorkspaceGeneration(null);
  vi.restoreAllMocks();
});

it.each(["codex", "claude_code", "antigravity"] as const)(
  "discards a late %s discovery before refreshing local rows and scans again on reopen",
  async engine => {
    selectWorkspaceGeneration("old");
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const command = engine === "codex" ? "discover_codex_sessions" : "discover_external_agent_sessions";
    let release!: (value: unknown) => void;
    const pending = new Promise(resolve => { release = resolve; });
    invoke.mockImplementation(name => name === command ? pending : Promise.resolve(emptyReply(name)));
    const first = open(client, engine);
    await waitFor(() => expect(invoke.mock.calls.some(([name]) => name === command)).toBe(true));
    selectWorkspaceGeneration("new");
    await act(async () => {
      release({ sessions: [{ title: "retired" }], count: 1, nextCursor: "stale" });
      await pending;
    });
    await waitFor(() => expect(first.result.current.discovery.isFetching).toBe(false));
    expect(invalidate).not.toHaveBeenCalled();
    expect(first.result.current.discovery.hasNextPage).toBe(false);
    expect(invoke.mock.calls.map(([name]) => name)).not.toContain("save_local_session_cursor");
    first.unmount();
    invoke.mockImplementation(name => Promise.resolve(emptyReply(name)));
    const second = open(client, engine);
    await waitFor(() => expect(second.result.current.discovery.isFetching).toBe(false));
    const attempts = invoke.mock.calls.filter(([name]) => name === command);
    expect(attempts.map(([, args]) => args?.workspaceResetGeneration)).toEqual(["old", "new"]);
    expect(attempts[1][1]?.cursor).toBeNull();
  },
);

it("keeps a pre-reset cursor read from overwriting the replacement workspace bookmark", async () => {
  const client = new QueryClient();
  let resolveCursor!: (value: string) => void;
  const cursor = new Promise<string>(resolve => { resolveCursor = resolve; });
  invoke.mockImplementation(command => {
    if (command === "read_local_session_cursor") return cursor;
    if (command === "discover_codex_sessions") return Promise.resolve({ sessions: [], nextCursor: "page-2" });
    return Promise.resolve(emptyReply(command));
  });
  const view = open(client, "codex");
  await waitFor(() => expect(invoke.mock.calls.some(([name]) => name === "read_local_session_cursor")).toBe(true));
  selectWorkspaceGeneration("next");
  await act(async () => { resolveCursor("old"); await cursor; });
  await waitFor(() => expect(view.result.current.discovery.isFetching).toBe(false));
  await view.result.current.refreshDiscovery();
  expect(invoke.mock.calls.map(([name]) => name)).not.toContain("save_local_session_cursor");
});

it("binds archive discovery, pagination and bookmark clearing to the current generation", async () => {
  selectWorkspaceGeneration("live");
  const client = new QueryClient();
  invoke.mockImplementation((command, args) => {
    if (command === "discover_codex_sessions" && !args?.archived && !args?.cursor) {
      return Promise.resolve({ sessions: [], nextCursor: "page-2" });
    }
    return Promise.resolve(emptyReply(command));
  });
  const view = open(client, "codex", true);
  await waitFor(() => expect(view.result.current.discovery.hasNextPage).toBe(true));
  await act(async () => { await view.result.current.discovery.fetchNextPage(); });
  const pages = invoke.mock.calls.filter(([name]) => name === "discover_codex_sessions").map(([, args]) => args);
  expect(pages).toContainEqual({ projectPath: "/repo", archived: true, limit: 50, cursor: null, workspaceResetGeneration: "live" });
  expect(pages).toContainEqual({ projectPath: "/repo", archived: false, limit: 50, cursor: "page-2", workspaceResetGeneration: "live" });
  const saves = invoke.mock.calls.filter(([name]) => name === "save_local_session_cursor").map(([, args]) => args);
  expect(saves.map(args => [args?.cursor, args?.workspaceResetGeneration])).toEqual([["page-2", "live"], [null, "live"]]);
});

it("does not scan or change a bookmark when reset state is unavailable", async () => {
  selectWorkspaceGeneration(undefined);
  await expect(discoverCodexSessions("/repo")).rejects.toThrow("unavailable");
  await expect(discoverExternalAgentSessions("/repo", "claude_code", null)).rejects.toThrow("unavailable");
  await expect(saveLocalSessionCursor("/repo", null, "stale")).rejects.toThrow("unavailable");
  expect(invoke).not.toHaveBeenCalled();
});

it.each(["read_codex_session_page", "save_local_session_cursor"])(
  "does not restore a conversation bookmark when %s finishes after reset",
  async pendingCommand => {
    selectWorkspaceGeneration("before");
    const client = new QueryClient();
    const session: LocalAgentSession = {
      localSessionId: "local", providerSessionId: "provider", profile: "default",
      repositoryId: "repo", source: "codex", engine: "codex", title: "session",
      branch: null, cwd: "/repo", worktreePath: "/repo", updatedAt: 10,
      roleId: null, taskId: null, compareRunId: null,
    };
    const key = ["native-history-bookmark", "/repo", "local"];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    invoke.mockImplementation(async (command, args) => {
      if (command === "read_local_session_cursor") return null;
      if (command === pendingCommand && args?.cursor === "older") await pending;
      return { turns: [], nextCursor: args?.cursor ? null : "older" };
    });
    const view = renderHook(() => useConversationHistory("/repo", session, true), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    await waitFor(() => expect(view.result.current.hasNextPage).toBe(true));
    const next = view.result.current.fetchNextPage();
    await waitFor(() => expect(invoke.mock.calls.some(([name, args]) =>
      name === pendingCommand && args?.cursor === "older")).toBe(true));
    selectWorkspaceGeneration("after");
    client.setQueryData(key, "fresh");
    await act(async () => { release(); await next; });
    expect(client.getQueryData(key)).toBe("fresh");
    const saves = invoke.mock.calls.filter(([name]) => name === "save_local_session_cursor");
    expect(saves.map(([, args]) => args?.workspaceResetGeneration))
      .toEqual(pendingCommand === "save_local_session_cursor" ? ["before"] : []);
  },
);
