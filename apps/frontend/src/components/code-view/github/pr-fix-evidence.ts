import { worktreePathKey } from "../../agents/worktree-path-key";
import { listAgentTasks } from "../agents/agent-storage";
import type { AgentTaskRecord } from "../agents/agent-types";
import { checkTone } from "../../../lib/github-sync/checks";
import { githubGetTaskDetail } from "../../../platform/github";
import { contentDigest } from "../code-review-checks";
import type { ReviewRound } from "../code-round-store";
import { ciFeedback, ciId, loadDiagnostics, type PrFeedback } from "./pr-feedback";
import { readReview, threadFeedback } from "./pr-review";

type Pull = NonNullable<ReviewRound["pull"]>;
export function matchesDevelopmentTask(task: AgentTaskRecord, item: Pick<Pull, "host" | "owner" | "repo" | "number">) {
  const ref = task.externalRef;
  return task.stage !== "done" && task.interactionMode !== "review" &&
    (!ref || (ref.kind === "issue" && ref.linkedPrNumber === item.number &&
      ref.host.toLowerCase() === item.host.toLowerCase() && ref.owner.toLowerCase() === item.owner.toLowerCase() &&
      ref.repo.toLowerCase() === item.repo.toLowerCase()));
}

export function feedbackExcerpt(feedback: PrFeedback[]) {
  return feedback.map(f => [f.kind === "thread" ? "GitHub" : "CI", f.path, f.line ? "L" + f.line : ""]
    .filter(Boolean).join(" · ") + "\n" + f.text).join("\n\n");
}

export async function assertFixBinding(
  ctx: Pick<ReviewRound, "repoKey" | "path" | "taskId" | "taskRevision">, pull: Pull, targetId?: string | null,
) {
  const tasks = (await listAgentTasks(ctx.repoKey)).filter(t => t.repoKey === ctx.repoKey && t.stage !== "done"
    && t.deviceWorktreePath && worktreePathKey(t.deviceWorktreePath) === worktreePathKey(ctx.path));
  if (!ctx.taskId) {
    if (tasks.length || targetId) throw new Error("scope");
  } else if ((targetId ? targetId !== ctx.taskId : tasks.length !== 1)
    || !tasks.some(task => task.id === ctx.taskId && task.revision === ctx.taskRevision && matchesDevelopmentTask(task, pull))) {
    throw new Error("scope");
  }
}

export function evidenceVersion(pull: Pull, f: PrFeedback) {
  return contentDigest(JSON.stringify([pull.host, pull.owner, pull.repo, pull.number,
    f.kind, f.id, f.path, f.line, f.text]));
}

// Only a handle and a digest survive a restart. Rebuild the feedback from
// the pinned account on explicit handoff, including a queued or returned fix.
export async function verifyFixEvidence(pull: Pull, items: ReviewRound["items"]) {
  const { host, owner, repo, number, accountId } = pull;
  const latest = await githubGetTaskDetail({ host, owner, repo, number, kind: "pr", accountId, forceRefresh: true });
  const now = latest.item;
  if (latest.fromCache || (latest.accountId && latest.accountId !== accountId)
    || now.kind !== "pr" || now.number !== number || now.host !== host || now.owner !== owner
    || now.repo !== repo || now.state !== "open" || now.isFork || now.headRef !== pull.headRef
    || now.headSha !== pull.headSha || now.baseSha !== pull.baseSha) throw new Error("stale");
  const review = items.some(i => i.external?.kind === "thread") ? await readReview(now, accountId) : null;
  if (review && review.pull.state !== "OPEN") throw new Error("stale");
  const verified = new Map<string, string>();
  for (const { external, version } of items) {
    if (!external || external.number !== number) throw new Error("stale");
    let current: PrFeedback | null | undefined;
    if (external.kind === "thread") {
      const thread = review?.pull.reviewThreads.nodes.find(t => t.id === external.id);
      current = thread && threadFeedback(thread);
    } else {
      const matches = latest.checks.filter(check => ciId(check) === external.id);
      if (!external.id || now.checkState !== "failure" || matches.length !== 1 || checkTone(matches[0]) !== "failure") {
        throw new Error("stale");
      }
      const check = matches[0];
      const report = check.runId && external.diagnosed ? await loadDiagnostics(now, accountId, check.runId) : undefined;
      current = ciFeedback(check, report);
    }
    if (!current || await evidenceVersion(pull, current) !== version) throw new Error("stale");
    verified.set(version, current.text);
  }
  return verified;
}
