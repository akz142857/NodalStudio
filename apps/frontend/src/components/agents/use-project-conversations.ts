import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { createTranslator } from "../../i18n";
import {
  claimLegacyAgentSessions, listLocalAgentSessions, listLocalSessionRunLinks, listLocalSessionRuns,
  migrateLocalAgentRuns, readLocalSessionCursor, saveLocalSessionCursor, type LocalAgentSession,
} from "../../platform/local-agent-sessions";
import type { AgentRunRecord } from "../code-view/agents/agent-types";
import { discoverCodexSessions, readCodexSessionPage } from "./native-codex-reader";

const emptyConversationTitles = (["en", "zh-CN"] as const).map(locale =>
  createTranslator(locale)("agentsWorkspace.sessions.new"));

export function isUntitledConversation(session: LocalAgentSession) {
  return !session.title || (session.source === "nodal" && !session.providerSessionId && emptyConversationTitles.includes(session.title));
}

export const sessionListKey = (root: string) => ["local-agent-sessions", root] as const;
export const sessionLinksKey = (root: string) => ["local-agent-run-links", root] as const;
export const sessionRunsKey = (root: string, id?: string) => ["local-agent-transcript", root, id] as const;
export const sessionHistoryKey = (session: LocalAgentSession | null) =>
  ["native-agent-history", session?.profile, session?.providerSessionId] as const;

export function useProjectConversations(options: {
  root: string; repoKey: string; enabled: boolean; canReadCodex: boolean; archiveOpen?: boolean;
  scope: string | null; roleIds: string[]; paths: string[]; runs: AgentRunRecord[]; ready: boolean;
}) {
  const { root, repoKey, enabled, canReadCodex, archiveOpen = false, scope, roleIds, paths, runs, ready } = options;
  const client = useQueryClient();
  async function reloadLocal() {
    await Promise.all([
      client.invalidateQueries({ queryKey: sessionListKey(root) }),
      client.invalidateQueries({ queryKey: sessionLinksKey(root) }),
    ]);
  }
  const local = useInfiniteQuery({
    queryKey: [...sessionListKey(root), scope],
    queryFn: ({ pageParam }) => listLocalAgentSessions(root, scope, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last, _pages, offset) => last.length === 50 ? offset + 50 : undefined,
    enabled, retry: false,
  });
  const links = useQuery({
    queryKey: sessionLinksKey(root), queryFn: () => listLocalSessionRunLinks(root), enabled, retry: false,
  });
  const migration = useQuery({
    queryKey: ["local-agent-migration", root, repoKey, roleIds, paths, runs.length, runs.at(0)?.id, runs.at(-1)?.id],
    enabled: enabled && ready, retry: false, staleTime: Infinity,
    queryFn: async () => {
      await claimLegacyAgentSessions(root, repoKey, roleIds, paths);
      await migrateLocalAgentRuns(root, repoKey, runs.filter(run => run.status !== "running"));
      await reloadLocal();
      return true;
    },
  });
  const discoveryKey = ["native-codex-discovery", root];
  const discoveryEnabled = enabled && canReadCodex;
  const discovery = useInfiniteQuery({
    queryKey: [...discoveryKey, "active"], initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const page = await discoverCodexSessions(root, pageParam, 50);
      if (page.sessions.length) await reloadLocal();
      // Summaries already traversed on previous launches are in SQLite. Refresh starts a new scan.
      const saved = !pageParam && page.nextCursor ? await readLocalSessionCursor(root, null) : null;
      const next = saved ?? page.nextCursor;
      if (pageParam || next) await saveLocalSessionCursor(root, null, next);
      return next;
    },
    getNextPageParam: cursor => cursor ?? undefined, enabled: discoveryEnabled,
    retry: false, staleTime: 60_000, refetchOnWindowFocus: true,
  });
  const archivedDiscovery = useInfiniteQuery({
    queryKey: [...discoveryKey, "archived"], initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const page = await discoverCodexSessions(root, pageParam, 50, true);
      if (page.sessions.length || pageParam === null) await reloadLocal();
      return page.nextCursor;
    },
    getNextPageParam: cursor => cursor ?? undefined, enabled: discoveryEnabled && archiveOpen,
    retry: false, staleTime: 60_000, refetchOnWindowFocus: true,
  });

  async function refreshDiscovery() {
    await client.cancelQueries({ queryKey: discoveryKey });
    await saveLocalSessionCursor(root, null, null);
    await client.resetQueries({ queryKey: discoveryKey });
  }
  return { local, links, discovery, archivedDiscovery, migration, reloadLocal, refreshDiscovery };
}

export function useLinkedRunHistory(root: string, id?: string) {
  return useInfiniteQuery({
    queryKey: sessionRunsKey(root, id), initialPageParam: 0, enabled: Boolean(root && id), retry: false,
    queryFn: ({ pageParam }) => listLocalSessionRuns(root, id!, pageParam),
    getNextPageParam: (last, _pages, offset) => last.length === 50 ? offset + 50 : undefined,
  });
}

export function useConversationHistory(root: string, session: LocalAgentSession | null, enabled: boolean) {
  const readable = Boolean(enabled && session?.engine === "codex" && session.providerSessionId);
  const client = useQueryClient();
  const [position, setPosition] = useState<{ id: string; cursor: string } | null>(null);
  const start = position && session?.localSessionId === position.id ? position.cursor : null;
  const bookmarkKey = ["native-history-bookmark", root, session?.localSessionId];
  const bookmark = useQuery({ queryKey: bookmarkKey, enabled: readable, retry: false,
    queryFn: () => readLocalSessionCursor(root, session!.localSessionId, session!.profile) });
  const history = useInfiniteQuery({
    queryKey: [...sessionHistoryKey(session), start], initialPageParam: start,
    enabled: readable,
    queryFn: async ({ pageParam }) => {
      const page = await readCodexSessionPage(root, session!.providerSessionId!, session!.profile, pageParam);
      if (pageParam) {
        await saveLocalSessionCursor(root, session!.localSessionId, pageParam, session!.profile);
        client.setQueryData(bookmarkKey, pageParam);
      }
      return page;
    },
    getNextPageParam: page => page.nextCursor ?? undefined,
    retry: false, refetchOnWindowFocus: false, staleTime: 15_000,
  });
  const resumeBookmark = bookmark.data && !history.data?.pageParams.includes(bookmark.data) && session
    ? () => setPosition({ id: session.localSessionId, cursor: bookmark.data! }) : undefined;
  return { ...history, resumeBookmark, refreshLatest: () => {
    if (!start) return history.refetch();
    setPosition(null);
    return client.invalidateQueries({ queryKey: [...sessionHistoryKey(session), null], exact: true });
  } };
}
