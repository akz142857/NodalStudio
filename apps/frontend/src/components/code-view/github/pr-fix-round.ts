import type { GitHubTaskItem } from "../../../platform/github";
import { workspaceGeneration } from "../../../platform/workspace-storage";
import type { CodeReviewAgentHandoffPayload } from "../../agents/agent-draft-attachments";
import { hasPendingCodeEdits } from "../code-edit-store";
import { newRecoveryId } from "../code-recovery";
import { contentDigest } from "../code-review-checks";
import { reviewFingerprint, type RoundContext } from "../code-review-rounds";
import { roundRevision, saveRound, type ReviewRound } from "../code-round-store";
import type { PrFeedback } from "./pr-feedback";
import { assertFixBinding, evidenceVersion, feedbackExcerpt, verifyFixEvidence } from "./pr-fix-evidence";

export interface FixRequest {
  item: GitHubTaskItem;
  feedback: PrFeedback[];
  accountId: string | null;
}

function validPath(path: string) {
  return path.length <= 512 && !/[\\:]/.test(path) && !Array.from(path).some(c => c.charCodeAt(0) < 32)
    && !path.split("/").some(p => !p || p === "." || p === ".." || p.toLowerCase() === ".git");
}

function originUrl(item: GitHubTaskItem, entry: PrFeedback) {
  const base = `https://${item.host}/${item.owner}/${item.repo}/pull/${item.number}`;
  const hash = entry.url?.match(/#discussion_r\d+$/)?.[0];
  return base + (entry.kind === "ci" ? "/checks" : hash ?? "");
}

export async function preparePrFix(ctx: RoundContext, request: FixRequest, labels: { title: string; lead: string },
  valid: () => boolean): Promise<CodeReviewAgentHandoffPayload> {
  const { api, projectId, path, branch, projectKey, repoKey, taskId, taskRevision } = ctx;
  const { item, feedback } = request;
  const generation = workspaceGeneration();
  const version = roundRevision();
  const head = item.headSha;
  if (ctx.historical || !api.reviewRound || !head || !branch || branch === "HEAD" || branch !== item.headRef
    || branch === item.baseRef || !path || hasPendingCodeEdits(api)) throw new Error("scope");
  const { host, owner, repo, number, baseSha, headRef } = item;
  if (item.kind !== "pr" || item.isFork || item.state !== "open" || !request.accountId || !baseSha
    || !feedback.length || feedback.length > 20 || feedbackExcerpt(feedback).length > 20000
    || feedback.some(f => !f.text.trim() || (f.path && !validPath(f.path)))) throw new Error("scope");
  const pull = { host, owner, repo, number, headSha: head, baseSha, headRef, accountId: request.accountId };
  const items = await Promise.all(feedback.map(async f => ({
    path: f.path ?? "", line: f.line, version: await evidenceVersion(pull, f),
    external: { id: f.id, number, kind: f.kind, diagnosed: f.diagnosed, url: originUrl(item, f) },
  })));
  await verifyFixEvidence(pull, items);
  const paths = [...new Set(feedback.flatMap(f => f.path ? [f.path] : []))];
  const baseline = await api.reviewRound(projectId, { paths });
  if (baseline.head !== head || baseline.branch !== branch || baseline.indexRevision !== ctx.indexRevision
    || baseline.limited || baseline.diverged || baseline.files.some(f => f.dirty)
    || paths.some(p => !baseline.files.some(f => f.path === p && f.digest))) throw new Error("stale");
  await assertFixBinding(ctx, pull, taskId);

  const id = newRecoveryId();
  const excerpt = feedbackExcerpt(feedback);
  const label = `${labels.title} · ${item.owner}/${item.repo} #${item.number}`;
  const round: ReviewRound = {
    id, repoKey, projectKey, branch, head, path, taskId, taskRevision, label, createdAt: Date.now(),
    source: "local", reviewKey: projectKey, revision: baseline.revision, fingerprint: await reviewFingerprint(path, head),
    excerptHash: await contentDigest(excerpt),
    files: baseline.files.map(({ path, digest, dirty }) => ({ path, digest, dirty })),
    items, pull,
  };
  const after = await api.reviewRound(projectId, { paths: [], metadataOnly: true });
  if (!valid() || generation !== workspaceGeneration() || version !== roundRevision() || hasPendingCodeEdits(api)
    || after.limited || after.diverged || after.revision !== baseline.revision || after.head !== head
    || after.branch !== branch || after.indexRevision !== ctx.indexRevision) throw new Error("stale");
  saveRound(round, baseline, new Map(items.map((i, index) => [i.version, feedback[index].text])));
  return {
    attachment: { id: "code_review_batch:" + id, kind: "code_review_batch", title: label, excerpt,
      truncated: false, redactedCount: 0, meta: { roundId: id, reviewKey: projectKey, changesView: "local",
        comparisonLabel: label, worktreePath: path, headSha: head, diffFingerprint: round.fingerprint,
        commentIds: [], filePaths: paths, staleCount: 0 } },
    prompt: labels.lead + "\n\n" + excerpt, switchToWorkspace: true, worktreePath: path,
  };
}
