import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { createTranslator } from "../../i18n";
import {
  claimLegacyAgentSessions, listLocalAgentSessions, listLocalSessionRunLinks, listLocalSessionRuns,
  migrateLocalAgentRuns, readLocalSessionCursor, saveLocalSessionCursor, type LocalAgentSession, type LocalSessionEngine,
} from "../../platform/local-agent-sessions";
import type { AgentRunRecord } from "../code-view/agents/agent-types";
import { withNativePromptDigests } from "./conversation-timeline";
import { discoverCodexSessions, readCodexSessionPage } from "./native-codex-reader";
import {
  discoverExternalAgentSessions, readExternalAgentSessionPage, type NativeHistoryEngine,
} from "./native-session-reader";

const emptyConversationTitles = (["en", "zh-CN"] as const).map(locale =>
  createTranslator(locale)("agentsWorkspace.sessions.new"));

export function isUntitledConversation(session: LocalAgentSession) {
  return !session.title || (session.source === "nodal" && !session.providerSessionId && emptyConversationTitles.includes(session.title));
}

export const sessionListKey = (root: string) => ["local-agent-sessions", root] as const;
export const sessionLinksKey = (root: string) => ["local-agent-run-links", root] as const;
export const sessionRunsKey = (root: string, id?: string) => ["local-agent-transcript", root, id] as const;
export const sessionHistoryKey = (root: string, session: LocalAgentSession | null) =>
  ["native-agent-history", root, session?.engine, session?.profile, session?.providerSessionId] as const;

const discoveryKey = (root: string, engine: NativeHistoryEngine) => ["native-agent-discovery", root, engine] as const;

function useDiscovery(root: string, engine: NativeHistoryEngine, enabled: boolean, reloadLocal: () => Promise<void>, archived = false) {
  return useInfiniteQuery({
    queryKey: [...discoveryKey(root, engine), archived ? "archived" : "active"],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      if (engine !== "codex") {
        const page = await discoverExternalAgentSessions(root, engine, pageParam);
        if (page.count) await reloadLocal();
        return page.nextCursor;
      }
      const page = await discoverCodexSessions(root, pageParam, 50, archived);
      if (page.sessions.length || (archived && pageParam === null)) await reloadLocal();
      if (archived) return page.nextCursor;
      // The Codex index persists its scan position alongside the locally cached summaries.
      const saved = !pageParam && page.nextCursor ? await readLocalSessionCursor(root, null) : null;
      const next = saved ?? page.nextCursor;
      if (pageParam || next) await saveLocalSessionCursor(root, null, next);
      return next;
    },
    getNextPageParam: cursor => cursor ?? undefined,
    enabled, retry: false, staleTime: 60_000, refetchOnWindowFocus: true,
  });
}

export function useProjectConversations(options: {
  root: string; repoKey: string; enabled: boolean; readers: ReadonlySet<LocalSessionEngine>; archiveOpen?: boolean;
  scope: string | null; roleIds: string[]; paths: string[]; runs: AgentRunRecord[]; ready: boolean;
}) {
  const { root, repoKey, enabled, readers, archiveOpen = false, scope, roleIds, paths, runs, ready } = options;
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
  const codex = useDiscovery(root, "codex", enabled && readers.has("codex"), reloadLocal);
  const claude = useDiscovery(root, "claude_code", enabled && readers.has("claude_code"), reloadLocal);
  const antigravity = useDiscovery(root, "antigravity", enabled && readers.has("antigravity"), reloadLocal);
  const archivedDiscovery = useDiscovery(root, "codex", enabled && readers.has("codex") && archiveOpen, reloadLocal, true);
  const discoveryQueries = ([
    ["codex", codex], ["claude_code", claude], ["antigravity", antigravity],
  ] as const).filter(([engine]) => readers.has(engine));
  const discovery = {
    hasNextPage: discoveryQueries.some(([, query]) => query.hasNextPage),
    isFetching: discoveryQueries.some(([, query]) => query.isFetching),
    isError: discoveryQueries.some(([, query]) => query.isError),
    fetchNextPage: () => Promise.all(discoveryQueries
      .filter(([, query]) => query.hasNextPage && !query.isFetching)
      .map(([, query]) => query.fetchNextPage())),
  };

  async function refreshDiscovery() {
    await Promise.all(discoveryQueries.map(async ([engine]) => {
      const queryKey = discoveryKey(root, engine);
      await client.cancelQueries({ queryKey });
      if (engine === "codex") await saveLocalSessionCursor(root, null, null);
      await client.resetQueries({ queryKey });
    }));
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
  const readable = Boolean(enabled && session?.providerSessionId);
  const client = useQueryClient();
  const [position, setPosition] = useState<{ id: string; cursor: string } | null>(null);
  const start = position && session?.localSessionId === position.id ? position.cursor : null;
  const bookmarkKey = ["native-history-bookmark", root, session?.localSessionId];
  const bookmark = useQuery({ queryKey: bookmarkKey, enabled: readable, retry: false,
    queryFn: () => readLocalSessionCursor(root, session!.localSessionId, session!.profile) });
  const history = useInfiniteQuery({
    queryKey: [...sessionHistoryKey(root, session), start], initialPageParam: start,
    enabled: readable,
    queryFn: async ({ pageParam }) => {
      const page = session!.engine === "codex"
        ? await readCodexSessionPage(root, session!.providerSessionId!, session!.profile, pageParam,
          import.meta.env.DEV && session!.source === "nodal")
        : await readExternalAgentSessionPage(root, session!.localSessionId, pageParam);
      if (pageParam) {
        await saveLocalSessionCursor(root, session!.localSessionId, pageParam, session!.profile);
        client.setQueryData(bookmarkKey, pageParam);
      }
      return withNativePromptDigests(page);
    },
    getNextPageParam: page => page.nextCursor ?? undefined,
    retry: false, refetchOnWindowFocus: false, staleTime: 15_000,
  });
  const resumeBookmark = bookmark.data && !history.data?.pageParams.includes(bookmark.data) && session
    ? () => setPosition({ id: session.localSessionId, cursor: bookmark.data! }) : undefined;
  return { ...history, resumeBookmark, refreshLatest: () => {
    if (!start) return history.refetch();
    setPosition(null);
    return client.invalidateQueries({ queryKey: [...sessionHistoryKey(root, session), null], exact: true });
  } };
}
