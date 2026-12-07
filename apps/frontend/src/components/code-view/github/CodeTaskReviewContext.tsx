import { useMemo } from "react";
import { useI18n } from "../../../i18n";
import type { GitHubCommentItem } from "../../../platform/github";

function parseReviewHunk({
  diffHunk = "",
  line,
  startLine,
  originalLine,
  originalStartLine,
  side,
  startSide = side,
}: GitHubCommentItem) {
  let original = 0;
  let current = 0;
  const rows = [];
  for (const hunkLine of diffHunk.split(/\r?\n/)) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(hunkLine);
    if (header) {
      original = Number(header[1]);
      current = Number(header[2]);
    } else if (original || current) {
      const marker = hunkLine[0];
      if (marker !== " " && marker !== "+" && marker !== "-") continue;
      rows.push({
        marker,
        original: marker === "+" ? undefined : original++,
        current: marker === "-" ? undefined : current++,
        code: hunkLine.slice(1),
      });
    }
  }
  // GitHub diff_hunk is anchored to original_commit_id, so prefer originalLine/originalStartLine.
  const endLine = originalLine ?? line;
  const effectiveStartLine = originalLine !== undefined ? originalStartLine : startLine;
  if (!endLine || (side !== "LEFT" && side !== "RIGHT")) return rows;

  const start = rows.findIndex((row) => row[startSide === "LEFT" ? "original" : "current"] === (effectiveStartLine ?? endLine));
  const end = rows.findIndex((row) => row[side === "LEFT" ? "original" : "current"] === endLine);
  return start < 0 || end < start ? rows : rows.slice(start, end + 1);
}

export function CodeTaskReviewContext({ comment }: { comment: GitHubCommentItem }) {
  const { t } = useI18n();
  const rows = useMemo(() => parseReviewHunk(comment), [comment]);
  if (!rows.length) return null;

  const label = t("codeReview.tasks.reviewCodeContext");
  return <details className="code-task-review-context" open>
    <summary>{label}</summary>
    <div className="code-task-review-lines" role="region" aria-label={label} tabIndex={0}>
      {rows.map((row, index) => <div className="code-task-review-line" key={index}
        data-change={row.marker === "+" ? "added" : row.marker === "-" ? "removed" : undefined}>
        <span className="code-task-review-line-number" aria-hidden="true">{row.original}</span>
        <span className="code-task-review-line-number" aria-hidden="true">{row.current}</span>
        <span className="code-task-review-line-marker">{row.marker}</span>
        <code>{row.code}</code>
      </div>)}
    </div>
  </details>;
}
