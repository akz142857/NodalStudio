import type { GitHubTaskKind } from "../../platform/github";

export interface ParsedGitHubUrl {
  host: string;
  owner: string;
  repo: string;
  kind: GitHubTaskKind;
  number: number;
  url: string;
}

const VALID_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Parses a GitHub or GitHub Enterprise Server issue/PR URL such as:
 * - https://github.com/owner/repo/issues/123
 * - https://github.com/owner/repo/pull/456/files#diff-...
 * - https://ghes.company.com/owner/repo/pulls/456
 */
export function parseGitHubUrl(raw: string): ParsedGitHubUrl | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname
    || hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname.startsWith("[")
    || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)
  ) {
    return null;
  }
  const port = parsed.port && parsed.port !== "443" && parsed.port !== "80" ? `:${parsed.port}` : "";
  const host = `${hostname}${port}`;

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length < 4) return null;
  const [owner, rawRepo, segmentKind, rawNumber] = segments;
  const repo = rawRepo.replace(/\.git$/i, "");
  if (!owner || !repo || !VALID_SEGMENT.test(owner) || !VALID_SEGMENT.test(repo)) return null;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;

  let kind: GitHubTaskKind;
  if (segmentKind === "issues") kind = "issue";
  else if (segmentKind === "pull" || segmentKind === "pulls") kind = "pr";
  else return null;

  if (!/^\d{1,9}$/.test(rawNumber)) return null;
  const number = Number.parseInt(rawNumber, 10);
  if (!Number.isSafeInteger(number) || number <= 0) return null;

  const canonicalKind = kind === "issue" ? "issues" : "pull";
  const url = `https://${host}/${owner}/${repo}/${canonicalKind}/${number}`;
  return { host, owner, repo, kind, number, url };
}

export function githubExternalKey(host: string, owner: string, repo: string, kind: GitHubTaskKind, number: number): string {
  return `${host.toLowerCase()}/${owner.toLowerCase()}/${repo.toLowerCase()}#${kind}:${number}`;
}
