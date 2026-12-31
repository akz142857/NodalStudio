import type { GitHubTaskKind } from "../../platform/github";

export interface GitHubTaskListKeyParams {
  host: string;
  owner: string;
  repo: string;
  accountId?: string | null;
  filter: string;
  state: string;
  query?: string | null;
  page?: number;
  perPage?: number;
}

export interface GitHubTaskItemKeyParams {
  host: string;
  owner: string;
  repo: string;
  accountId?: string | null;
  kind: GitHubTaskKind;
  number: number;
}

export function makeGitHubRepoKey(host: string, owner: string, repo: string): string {
  return `${host.trim().toLowerCase()}/${owner.trim().toLowerCase()}/${repo.trim().toLowerCase()}`;
}

export function makeGitHubItemKey(
  host: string,
  owner: string,
  repo: string,
  kind: GitHubTaskKind,
  number: number,
): string {
  return `${makeGitHubRepoKey(host, owner, repo)}#${kind}:${number}`;
}

/** Keep row IDs stable for list deltas while partitioning the live status cache. */
export function liveStatusKey(itemKey: string, accountId?: string | null): string {
  return accountId ? JSON.stringify([itemKey, accountId]) : itemKey;
}

export function makeGitHubListScopeKey(params: GitHubTaskListKeyParams): string {
  const repoKey = makeGitHubRepoKey(params.host, params.owner, params.repo);
  const accountPart = (params.accountId ?? "auto").trim() || "auto";
  const filterPart = params.filter.trim().toLowerCase();
  const statePart = params.state.trim().toLowerCase();
  const queryPart = (params.query ?? "").trim();
  const pagePart = params.page ?? 1;
  const perPagePart = params.perPage ?? 30;
  return `${repoKey}|acct=${accountPart}|filter=${filterPart}|state=${statePart}|q=${queryPart}|p=${pagePart}|pp=${perPagePart}`;
}

export const githubKeys = {
  all: ["github"] as const,
  accounts: () => ["github", "accounts"] as const,
  repoBinding: (repoKey: string) => ["github", "repo-binding", repoKey] as const,
  repo: (host: string, owner: string, repo: string) =>
    ["github", "repo", host.trim().toLowerCase(), owner.trim().toLowerCase(), repo.trim().toLowerCase()] as const,
  taskLists: (host: string, owner: string, repo: string) =>
    [...githubKeys.repo(host, owner, repo), "lists"] as const,
  taskList: (params: GitHubTaskListKeyParams) =>
    [
      ...githubKeys.taskLists(params.host, params.owner, params.repo),
      {
        accountId: params.accountId ?? null,
        filter: params.filter,
        state: params.state,
        query: (params.query ?? "").trim(),
        page: params.page ?? 1,
        perPage: params.perPage ?? 30,
      },
    ] as const,
  taskDetail: (params: GitHubTaskItemKeyParams) =>
    [
      ...githubKeys.repo(params.host, params.owner, params.repo),
      "detail",
      params.kind,
      params.number,
      params.accountId ?? null,
    ] as const,
  taskStatus: (params: GitHubTaskItemKeyParams) =>
    [
      ...githubKeys.repo(params.host, params.owner, params.repo),
      "status",
      params.kind,
      params.number,
      params.accountId ?? null,
    ] as const,
};
