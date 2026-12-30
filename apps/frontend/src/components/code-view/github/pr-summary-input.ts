import type { GitHubTaskItem } from "../../../platform/github";
import type { ReviewCommentExcerpt } from "../../github/github-evidence";
import type { AgentTaskRecord } from "../agents/agent-types";
import { isLineCommentOpen, listProjectLineComments } from "../code-review-line-comments";
import { isReviewNoteOpen, listProjectReviewNotes } from "../code-review-notes";
import { prReviewKey } from "../code-review-scope";

export function collectPrSummaryInput(
  projectKey: string,
  item: GitHubTaskItem,
  task?: Pick<AgentTaskRecord, "externalRef" | "attachedEvidence"> | null,
) {
  const ext = task?.externalRef;
  const complete = Boolean(item.baseSha && item.headSha && item.kind === "pr");
  const key = prReviewKey(projectKey, item);
  const matches = complete && ext?.kind === "pr" && prReviewKey(projectKey, ext) === key;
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
    modelEvidenceMarkdown: matches ? task?.attachedEvidence?.modelMigrationMarkdown : null,
    initialTestSummary: matches && task?.attachedEvidence?.testedCommitSha === item.headSha
      ? task?.attachedEvidence?.testSummary : null,
  };
}
