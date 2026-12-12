import { useMemo, useState } from "react";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import type { CodeReviewAgentHandoffPayload } from "../agents/agent-draft-attachments";
import { CodeFileIcon } from "./CodeFileIcon";
import {
  deleteLineComment,
  isLineCommentOpen,
  lineCommentStatus,
  setLineCommentStatus,
  type LineComment,
} from "./code-review-line-comments";
import {
  isReviewNoteOpen,
  reviewNoteLifecycle,
  setReviewNoteLifecycle,
  type ProjectReviewNoteEntry,
} from "./code-review-notes";

type CommentsFilter = "all" | "inline" | "notes" | "needsChanges" | "archived";

export interface FileReviewGroup {
  path: string;
  reviewNote?: ProjectReviewNoteEntry;
  comments: LineComment[];
}

const basename = (path: string) => path.split("/").at(-1) ?? path;
const folderName = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

export function CodeReviewCommentsPanel({
  reviewKey,
  reviewNotes,
  lineCommentsByPath,
  worktreePath,
  changesView = "local",
  headSha,
  onOpenLineComment,
  onOpenReviewNote,
  onOpenFile,
  onCopy,
  onSendToAgent,
  onSendAttachmentToAgent,
}: {
  reviewKey: string;
  reviewNotes: readonly ProjectReviewNoteEntry[];
  lineCommentsByPath: Record<string, LineComment[]>;
  worktreePath?: string | null;
  changesView?: "local" | "branch";
  headSha?: string | null;
  onOpenLineComment: (path: string, line: number) => void;
  onOpenReviewNote: (path: string) => void;
  onOpenFile: (path: string) => void;
  onCopy: (text: string, notice?: string) => void;
  onSendToAgent?: (prompt: string, notice?: string) => void;
  onSendAttachmentToAgent?: (payload: CodeReviewAgentHandoffPayload) => void;
}) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<CommentsFilter>("all");
  const [query, setQuery] = useState("");

  const allGroups = useMemo<FileReviewGroup[]>(() => {
    const byPath = new Map<string, FileReviewGroup>();
    for (const entry of reviewNotes) {
      byPath.set(entry.path, { path: entry.path, reviewNote: entry, comments: [] });
    }
    for (const [path, comments] of Object.entries(lineCommentsByPath)) {
      if (!comments.length) continue;
      const existing = byPath.get(path);
      if (existing) existing.comments = comments;
      else byPath.set(path, { path, comments });
    }
    return [...byPath.values()].sort((a, b) => {
      const aNeeds = a.reviewNote?.latest.status === "needsChanges" ? 0 : 1;
      const bNeeds = b.reviewNote?.latest.status === "needsChanges" ? 0 : 1;
      if (aNeeds !== bNeeds) return aNeeds - bNeeds;
      return a.path.localeCompare(b.path);
    });
  }, [lineCommentsByPath, reviewNotes]);

  const archivedCount = useMemo(() => {
    let count = 0;
    for (const group of allGroups) {
      if (group.reviewNote && !isReviewNoteOpen(group.reviewNote.latest)) count += 1;
      for (const comment of group.comments) {
        if (!isLineCommentOpen(comment)) count += 1;
      }
    }
    return count;
  }, [allGroups]);

  const term = query.trim().toLowerCase();
  const visibleGroups = useMemo<FileReviewGroup[]>(() => {
    const results: FileReviewGroup[] = [];
    for (const group of allGroups) {
      const pathMatches = !term || group.path.toLowerCase().includes(term);
      const noteMatchesLifecycle = group.reviewNote
        ? (filter === "archived" ? !isReviewNoteOpen(group.reviewNote.latest) : isReviewNoteOpen(group.reviewNote.latest))
        : false;
      const includeNote = Boolean(
        group.reviewNote
        && noteMatchesLifecycle
        && (filter === "all" || filter === "notes" || filter === "archived" || (filter === "needsChanges" && group.reviewNote.latest.status === "needsChanges"))
        && (pathMatches || group.reviewNote.latest.note.toLowerCase().includes(term)),
      );
      const includeComments = filter === "all" || filter === "inline" || filter === "archived"
        || (filter === "needsChanges" && group.reviewNote?.latest.status === "needsChanges" && isReviewNoteOpen(group.reviewNote.latest))
        ? group.comments.filter((item) => {
          const matchesLifecycle = filter === "archived" ? !isLineCommentOpen(item) : isLineCommentOpen(item);
          return matchesLifecycle && (pathMatches || item.text.toLowerCase().includes(term));
        })
        : [];
      if (includeNote || includeComments.length > 0) {
        results.push({
          path: group.path,
          reviewNote: includeNote ? group.reviewNote : undefined,
          comments: includeComments,
        });
      }
    }
    return results;
  }, [allGroups, filter, term]);

  const visibleCount = useMemo(
    () => visibleGroups.reduce((sum, group) => sum + (group.reviewNote ? 1 : 0) + group.comments.length, 0),
    [visibleGroups],
  );

  function buildCommentsMarkdown(): string {
    const sections: string[] = [];
    for (const group of visibleGroups) {
      const lines: string[] = [`### \`${group.path}\``];
      if (group.reviewNote) {
        const statusLabel = t(`codeReview.${group.reviewNote.latest.status}`);
        const noteText = group.reviewNote.latest.note.trim();
        lines.push(`- [${statusLabel}] ${noteText || t("codeReview.commentsPanel.noNoteText")}`);
      }
      for (const comment of group.comments) {
        lines.push(`- \`${group.path}:${comment.line}\`: ${comment.text}`);
      }
      sections.push(lines.join("\n"));
    }
    return sections.join("\n\n");
  }

  function copyAllAsMarkdown() {
    if (!visibleGroups.length) return;
    onCopy(
      buildCommentsMarkdown(),
      t("codeReview.commentsPanel.copiedAll", { count: visibleCount }),
    );
  }

  function sendAllToAgent() {
    if (!visibleGroups.length || (!onSendAttachmentToAgent && !onSendToAgent)) return;
    const markdown = buildCommentsMarkdown();
    const prompt = `${t("codeReview.commentsPanel.agentPromptLead", { count: visibleCount })}\n\n${markdown}`;
    const notice = t("codeReview.commentsPanel.sentToAgent", { count: visibleCount });
    if (onSendAttachmentToAgent) {
      const commentIds = visibleGroups.flatMap((group) => group.comments.map((comment) => comment.id));
      const filePaths = visibleGroups.map((group) => group.path);
      onSendAttachmentToAgent({
        attachment: {
          id: `code_review_batch:${reviewKey}:${commentIds.join(",") || filePaths.join(",")}`,
          kind: "code_review_batch",
          title: t("codeReview.commentsPanel.attachmentTitle", {
            count: visibleCount,
            files: filePaths.length,
          }),
          excerpt: markdown,
          truncated: false,
          redactedCount: 0,
          meta: {
            reviewKey,
            worktreePath: worktreePath ?? null,
            changesView,
            headSha: headSha ?? null,
            commentIds,
            filePaths,
            staleCount: 0,
          },
        },
        prompt,
        notice,
        switchToWorkspace: true,
        worktreePath: worktreePath ?? null,
      });
      return;
    }
    onSendToAgent?.(prompt, notice);
  }

  const filterOptions: { value: CommentsFilter; label: string }[] = [
    { value: "all", label: t("codeReview.commentsPanel.filterAll") },
    { value: "inline", label: t("codeReview.commentsPanel.filterInline") },
    { value: "notes", label: t("codeReview.commentsPanel.filterNotes") },
    { value: "needsChanges", label: t("codeReview.commentsPanel.filterNeedsChanges") },
    ...(archivedCount > 0 || filter === "archived"
      ? [{ value: "archived" as const, label: `${t("codeReview.commentsPanel.filterArchived")} (${archivedCount})` }]
      : []),
  ];

  const title = t("codeReview.commentsPanel.title");

  return (
    <section className="code-comments-panel" aria-label={title}>
      <header className="code-review-header">
        {(worktreePath || headSha) && <code className="code-comments-origin" title={[worktreePath, headSha].filter(Boolean).join(" · ")}>
          {worktreePath?.split(/[\\/]/).filter(Boolean).at(-1)}{headSha ? ` @ ${headSha.slice(0, 8)}` : ""}
        </code>}
        <div className="code-review-header-actions" role="group" aria-label={t("codeReview.panelActions", { name: title })}>
          {(onSendAttachmentToAgent || onSendToAgent) && (
            <IconButton
              icon="ai"
              className="code-review-tool"
              label={t("codeReview.commentsPanel.sendToAgent")}
              disabled={visibleCount === 0}
              onClick={sendAllToAgent}
            />
          )}
          <IconButton
            icon="copy"
            className="code-review-tool"
            label={t("codeReview.commentsPanel.copyAll")}
            disabled={visibleCount === 0}
            onClick={copyAllAsMarkdown}
          />
        </div>
      </header>
      {allGroups.length > 0 && (
        <div className="code-comments-controls">
          <div className="code-comments-filters" role="group" aria-label={title}>
            {filterOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                className="code-comments-filter-chip"
                aria-pressed={filter === option.value}
                onClick={() => setFilter(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className="code-review-filter">
            <ActionIcon name="search" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder={t("codeReview.commentsPanel.filterPlaceholder")}
              aria-label={t("codeReview.commentsPanel.filterPlaceholder")}
            />
          </div>
        </div>
      )}
      <div className="code-comments-body">
        {allGroups.length === 0 ? (
          <div className="code-comments-empty">
            <p className="code-comments-empty-title">{t("codeReview.commentsPanel.empty")}</p>
            <p className="code-comments-empty-help">{t("codeReview.commentsPanel.emptyHelp")}</p>
          </div>
        ) : visibleGroups.length === 0 ? (
          <div className="code-comments-empty">
            <p className="code-comments-empty-title">{t("codeReview.commentsPanel.noMatches")}</p>
          </div>
        ) : (
          <ul className="code-comments-groups">
            {visibleGroups.map((group) => {
              const name = basename(group.path);
              const folder = folderName(group.path);
              const status = group.reviewNote?.latest.status;
              const groupCount = (group.reviewNote ? 1 : 0) + group.comments.length;
              const noteLifecycle = group.reviewNote ? reviewNoteLifecycle(group.reviewNote.latest) : "open";
              return (
                <li key={group.path} className="code-comments-group">
                  <button
                    type="button"
                    className="code-comments-file-header"
                    title={group.path}
                    onClick={() => onOpenFile(group.path)}
                  >
                    <CodeFileIcon path={group.path} />
                    <span className="code-comments-file-label">
                      <strong className="code-comments-file-name">{name}</strong>
                      {folder && <span className="code-comments-file-dir">{folder}</span>}
                    </span>
                    {status && (
                      <span className="code-review-note-status" data-status={status}>
                        {t(`codeReview.${status}`)}
                      </span>
                    )}
                    <span className="code-comments-group-count">{groupCount}</span>
                  </button>
                  <ul className="code-comments-items">
                    {group.reviewNote && (
                      <li className="code-comments-item">
                        <button
                          type="button"
                          className="code-comments-item-button"
                          onClick={() => onOpenReviewNote(group.path)}
                        >
                          <span className="code-comments-kind-tag" data-kind="note">
                            {t("codeReview.commentsPanel.fileNote")}
                          </span>
                          {noteLifecycle !== "open" && (
                            <span className="code-comments-lifecycle-tag" data-lifecycle={noteLifecycle}>
                              {t(noteLifecycle === "committed" ? "codeReview.commentsPanel.statusCommitted" : "codeReview.commentsPanel.statusResolved")}
                            </span>
                          )}
                          <span className="code-comments-item-text">
                            {group.reviewNote.latest.note.trim() || t("codeReview.commentsPanel.noNoteText")}
                          </span>
                        </button>
                        <div className="code-comments-item-actions">
                          <IconButton
                            icon={noteLifecycle === "open" ? "check" : "refresh"}
                            className="code-review-tool"
                            label={t(noteLifecycle === "open" ? "codeReview.commentsPanel.resolve" : "codeReview.commentsPanel.reopen")}
                            onClick={() => {
                              setReviewNoteLifecycle(reviewKey, group.path, noteLifecycle === "open" ? "resolved" : "open");
                            }}
                          />
                        </div>
                      </li>
                    )}
                    {group.comments.map((comment) => {
                      const commentLifecycle = lineCommentStatus(comment);
                      return (
                        <li key={comment.id} className="code-comments-item">
                          <button
                            type="button"
                            className="code-comments-item-button"
                            onClick={() => onOpenLineComment(group.path, comment.line)}
                          >
                            <span className="code-comments-line-tag">{`L${comment.line}`}</span>
                            {commentLifecycle !== "open" && (
                              <span className="code-comments-lifecycle-tag" data-lifecycle={commentLifecycle}>
                                {t(commentLifecycle === "committed" ? "codeReview.commentsPanel.statusCommitted" : "codeReview.commentsPanel.statusResolved")}
                              </span>
                            )}
                            <span className="code-comments-item-text">{comment.text}</span>
                          </button>
                          <div className="code-comments-item-actions">
                            <IconButton
                              icon={commentLifecycle === "open" ? "check" : "refresh"}
                              className="code-review-tool"
                              label={t(commentLifecycle === "open" ? "codeReview.commentsPanel.resolve" : "codeReview.commentsPanel.reopen")}
                              onClick={() => {
                                setLineCommentStatus(reviewKey, group.path, comment.id, commentLifecycle === "open" ? "resolved" : "open");
                              }}
                            />
                            <IconButton
                              icon="copy"
                              className="code-review-tool"
                              label={t("codeReview.copy")}
                              onClick={() => onCopy(`${group.path}:${comment.line} — ${comment.text}`)}
                            />
                            <IconButton
                              icon="trash"
                              className="code-review-tool"
                              label={t("codeReview.lineComment.delete")}
                              onClick={() => {
                                deleteLineComment(reviewKey, group.path, comment.id);
                              }}
                            />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
