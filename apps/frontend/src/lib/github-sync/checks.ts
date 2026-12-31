import type { GitHubCheckItem, GitHubTaskStatusSnapshot } from "../../platform/github";

export type CheckTone = "success" | "failure" | "pending" | "unknown" | "cancelled" | "neutral" | "skipped";
export function normalizeGitHubCheckTone(value: string | null): CheckTone | null {
  switch (value?.trim().toLowerCase()) {
    case undefined: case "": return null;
    case "success": case "passed": return "success";
    case "failure": case "error": case "failed": case "timed_out": case "action_required":
    case "startup_failure": case "stale": return "failure";
    case "cancelled": return "cancelled";
    case "skipped": return "skipped";
    case "neutral": return "neutral";
    case "pending": case "in_progress": case "waiting": case "requested": case "queued": return "pending";
    default: return "unknown";
  }
}

export function checkTone(check: GitHubCheckItem): CheckTone {
  const tone = normalizeGitHubCheckTone(check.conclusion ?? check.status);
  if (tone === "failure" || tone === "cancelled") return tone;
  if (check.status !== "completed") return normalizeGitHubCheckTone(check.status) === "pending" ? "pending" : "unknown";
  return tone ?? "unknown";
}

// A 304 can reuse cached content only after the native client revalidated
// the PR and every page of both status sources. Offline snapshots never do.
export function checkResult(status: GitHubTaskStatusSnapshot, number: number, head: string) {
  if (status.kind !== "pr" || status.number !== number || !head || status.headSha !== head) return "mismatch";
  if ((status.checksVerified ?? status.fromCache === false) !== true || status.checksError != null
    || !status.checksSyncedAt || !Number.isFinite(Date.parse(status.checksSyncedAt))) return "unknown";
  if (!status.checks.length) return "empty";
  const tones = new Set(status.checks.map(checkTone));
  if (tones.has("failure") || status.checkState === "failure") return "failed";
  if (tones.has("cancelled")) return "cancelled";
  if (tones.has("pending")) return "pending";
  if (tones.has("unknown")) return "unknown";
  if (tones.has("skipped")) return "skipped";
  if (tones.has("neutral")) return "neutral";
  return status.checkState === "success" ? "passed" : "unknown";
}
