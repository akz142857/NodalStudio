import { shareableModel } from "../../github/publication-evidence";
import type { GitHubTaskItem } from "../../../platform/github";
import type { ReviewCommentExcerpt } from "../../github/github-evidence";
import type { AgentTaskRecord } from "../agents/agent-types";
import { isLineCommentOpen, listProjectLineComments } from "../code-review-line-comments";
import { isReviewNoteOpen, listProjectReviewNotes } from "../code-review-notes";
import { prReviewKey } from "../code-review-scope";

export function collectPrSummaryInput(
  projectKey: string,
  item: GitHubTaskItem,
  task?: AgentTaskRecord | Pick<AgentTaskRecord, "externalRef" | "attachedEvidence"> | null,
) {
  const ext = task?.externalRef;
  const complete = Boolean(item.baseSha && item.headSha && item.kind === "pr");
  const key = prReviewKey(projectKey, item);
  const matches = complete && ext?.kind === "pr" && prReviewKey(projectKey, ext) === key;
  const bound = matches && task && "id" in task ? task : null;
  const model = bound && shareableModel(bound, bound.attachedEvidence?.schemaComparison?.headCommit === item.headSha);
  function comments(scope: string): ReviewCommentExcerpt[] {
    return Object.entries(listProjectLineComments(scope)).flatMap(([path, entries]) =>
      entries.filter((comment) => isLineCommentOpen(comment) && (scope !== key || comment.scope === "pr")).map(({ line, text }) => ({ path, line, text })),
    );
  }
  const overview = listProjectReviewNotes(projectKey)
    .filter((entry) => isReviewNoteOpen(entry.latest) && entry.latest.note.trim())
    .map((entry) => "- " + entry.path + ": " + entry.latest.note.trim())
    .join("\n");
  return {
    localComments: complete ? comments(key) : [],
    additionalComments: comments(projectKey).map(({ path, text }) => ({ path, text })),
    initialOverviewNote: overview,
    initialOverviewSelected: false,
    // The task can be rebound to a newer revision while retaining its old evidence.
    // Schema snapshots have no PR base attestation. Always require explicit review.
    initialModelSelected: false,
    modelEvidenceMarkdown: model?.markdown ?? null,
    modelEvidenceTask: bound,
    initialTestSummary: matches && task?.attachedEvidence?.testedCommitSha === item.headSha
      ? task?.attachedEvidence?.testSummary : null,
  };
}
