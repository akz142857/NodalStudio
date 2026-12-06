import { useEffect } from "react";
import { QueryClient, useQuery } from "@tanstack/react-query";
import {
  githubKeys,
  invalidateAllGitHubSync,
  useGitHubTaskListSync,
  useOptionalQueryClient,
} from "../../lib/github-sync";
import {
  GITHUB_ACCOUNTS_CHANGED_EVENT,
  githubGetRepoBinding,
  isGitHubDesktopAvailable,
} from "../../platform/github";

const FALLBACK_INERT_QUERY_CLIENT = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      enabled: false,
    },
  },
});

export interface GitHubSyncCoordinatorProps {
  repoKey?: string;
  offlineMode: boolean;
  isCodeMode: boolean;
}

export function GitHubSyncCoordinator({
  repoKey,
  offlineMode,
  isCodeMode,
}: GitHubSyncCoordinatorProps) {
  const queryClient = useOptionalQueryClient();
  const effectiveClient = queryClient ?? FALLBACK_INERT_QUERY_CLIENT;
  const desktopAvailable = isGitHubDesktopAvailable();

  const bindingQuery = useQuery(
    {
      queryKey: githubKeys.repoBinding(repoKey ?? ""),
      queryFn: () => githubGetRepoBinding(repoKey!),
      enabled: Boolean(repoKey && desktopAvailable && !offlineMode && queryClient),
      refetchOnWindowFocus: false,
      staleTime: 60_000,
    },
    effectiveClient,
  );

  const binding = bindingQuery.data ?? null;

  useGitHubTaskListSync({
    host: binding?.host,
    owner: binding?.owner,
    repo: binding?.repo,
    accountId: binding?.accountId ?? null,
    filter: binding?.lastFilter ?? "needs_action",
    state: "open",
    enabled: Boolean(binding && !offlineMode && desktopAvailable && queryClient),
    visible: isCodeMode,
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleAccountsChanged = () => {
      void invalidateAllGitHubSync(queryClient);
    };
    window.addEventListener(GITHUB_ACCOUNTS_CHANGED_EVENT, handleAccountsChanged);
    return () => {
      window.removeEventListener(GITHUB_ACCOUNTS_CHANGED_EVENT, handleAccountsChanged);
    };
  }, [queryClient]);

  return null;
}
