// project.key identifies the checkout. A named branch keeps its notes as HEAD advances.
export function branchScopeKey(projectKey: string, target: string, branch: string | null | undefined, head: string) {
  return JSON.stringify([projectKey, "branch", target, branch ? ["ref", branch] : ["detached", head]]);
}

export function prReviewKey(projectKey: string, pr: {
  host: string; owner: string; repo: string; number: number; baseSha?: string | null; headSha?: string | null;
}): string {
  return JSON.stringify([projectKey, "pr", pr.host.toLowerCase(), pr.owner.toLowerCase(),
    pr.repo.toLowerCase(), pr.number, pr.baseSha ?? null, pr.headSha ?? null]);
}
