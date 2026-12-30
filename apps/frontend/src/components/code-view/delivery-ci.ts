import type { GitHubTaskStatusSnapshot } from "../../platform/github";

// The platform aggregate also treats skipped and neutral runs as successful.
// A delivery check must show the difference between those and actual passes.
export function checkResult(status: GitHubTaskStatusSnapshot, number: number, head: string) {
  if (status.kind !== "pr" || status.number !== number || !head || status.headSha !== head) return "mismatch";
  if (status.fromCache !== false || status.checksError != null || !status.checksSyncedAt
    || !Number.isFinite(Date.parse(status.checksSyncedAt)) || !status.checks.length) return "unknown";
  if (status.checkState === "failure" || status.checks.some(c =>
    ["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale", "error"].includes(c.conclusion ?? ""))) return "failed";
  if (status.checks.some(c => ["queued", "in_progress", "waiting", "requested", "pending"].includes(c.status))) return "pending";
  return status.checkState === "success" && status.checks.every(c => c.status === "completed" && c.conclusion === "success")
    ? "passed" : "unknown";
}
