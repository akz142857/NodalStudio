import { invoke } from "../../../platform/desktop-invoke";
import type { GitHubTaskItem } from "../../../platform/github";
import type { PrFeedback } from "./pr-feedback";

interface Connection<T> { totalCount: number; nodes: T[] }

export interface ReviewThread {
  id: string;
  path: string;
  diffSide: string;
  line: number | null;
  originalLine: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  viewerCanReply: boolean;
  viewerCanResolve: boolean;
  comments: Connection<{
    id: string;
    author: { login: string } | null;
    body: string;
    updatedAt: string;
    url: string;
    originalCommit: { oid: string } | null;
  }>;
}

interface ReviewCheck {
  name: string;
  isRequired: boolean;
  status: string | null;
  conclusion: string | null;
  state: string | null;
}

export interface ReviewSnapshot {
  accountId: string;
  viewer: string;
  version: string;
  pull: {
    number: number;
    headSha: string;
    baseSha: string;
    state: string;
    isDraft: boolean;
    locked: boolean;
    mergeable: string;
    mergeStateStatus: string;
    reviewDecision: string | null;
    baseRef: { branchProtectionRule: {
      requiresApprovingReviews: boolean;
      requiredApprovingReviewCount: number | null;
      requiresStatusChecks: boolean;
      requiredStatusCheckContexts: string[] | null;
    } | null } | null;
    statusCheckRollup: { contexts: Connection<ReviewCheck> } | null;
    reviewThreads: Connection<ReviewThread>;
  };
}

export type ReviewAction = { kind: "resolve" | "review" | "reply"; threadId?: string; body?: string };

function target(item: GitHubTaskItem, accountId: string | null) {
  const { host, owner, repo, number, baseSha, headSha } = item;
  return { host, owner, repo, number, baseSha, headSha, accountId };
}

export async function readReview(item: GitHubTaskItem, accountId: string | null) {
  const snapshot = await invoke<ReviewSnapshot>("github_review_snapshot", { input: target(item, accountId) });
  const { pull } = snapshot;
  if (item.kind !== "pr" || pull.number !== item.number || pull.headSha !== item.headSha || pull.baseSha !== item.baseSha
    || !snapshot.accountId || !snapshot.version || (accountId && accountId !== snapshot.accountId)) throw new Error("validation::stale");
  return snapshot;
}

export function sendReview(item: GitHubTaskItem, snapshot: ReviewSnapshot, action: ReviewAction) {
  return invoke<void>("github_submit_review_action", {
    input: target(item, snapshot.accountId),
    action: { ...action, version: snapshot.version },
  });
}

export function reviewCheckPassed(check: ReviewCheck) {
  return check.state === "SUCCESS" || (check.status === "COMPLETED" && check.conclusion === "SUCCESS");
}

export function requiredChecks(pull: ReviewSnapshot["pull"]) {
  const rule = pull.baseRef?.branchProtectionRule;
  const contexts = pull.statusCheckRollup?.contexts;
  const required = contexts?.nodes.filter(check => check.isRequired) ?? [];
  const missing = rule?.requiredStatusCheckContexts?.filter(name => !required.some(check => check.name === name)) ?? [];
  const passed = required.filter(reviewCheckPassed).length;
  const incomplete = !contexts || contexts.totalCount !== contexts.nodes.length
    || Boolean(rule?.requiresStatusChecks && !rule.requiredStatusCheckContexts?.length) || missing.length > 0;
  return { required, missing, passed, incomplete };
}

// A left-hand deletion cannot be located using the current file's line number.
export function originalUrl(item: GitHubTaskItem, thread: ReviewThread) {
  const sha = thread.comments.nodes[0]?.originalCommit?.oid;
  if (!sha || !/^[0-9a-f]{40}$/i.test(sha) || thread.diffSide !== "RIGHT"
    || thread.path.split("/").some(s => !s || s === "." || s === "..")) return null;
  const path = thread.path.split("/").map(encodeURIComponent).join("/");
  return `https://${item.host}/${item.owner}/${item.repo}/blob/${sha}/${path}${thread.originalLine ? "#L" + thread.originalLine : ""}`;
}

export function threadFeedback(thread: ReviewThread): PrFeedback | null {
  const comments = thread.comments.nodes;
  if (thread.isOutdated || thread.isResolved || !comments.length || comments.length !== thread.comments.totalCount
    || comments.some(c => c.body.includes("<!--"))) return null;
  const text = comments.map(c => `@${c.author?.login ?? "ghost"} · ${c.body}`).join("\n\n");
  if (!text.trim() || text.length > 6000) return null;
  return {
    kind: "thread", id: thread.id, text, path: thread.path,
    line: thread.diffSide === "RIGHT" ? thread.line ?? undefined : undefined,
    url: comments[0].url,
  };
}
