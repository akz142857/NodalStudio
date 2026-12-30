import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import type { CodeReviewAgentHandoffPayload } from "../agents/agent-draft-attachments";
import { prepareRound, roundError as reasonFor, type RoundContext } from "./code-review-rounds";
import { CodeFileIcon } from "./CodeFileIcon";
import type { CodeEditStore } from "./code-edit-store";
import {
  deleteLineComment,
  isLineCommentOpen,
  lineCommentStatus,
  relocateLineComment,
  setLineCommentStatus,
  unknownReviewSource,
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
  roundContext,
  reviewNotes,
  lineCommentsByPath,
  worktreePath,
  changesView = "local",
  headSha,
  legacyComments,
  originLabel,
  readLines,
  editStore,
  onOpenLineComment,
  onOpenReviewNote,
  onOpenFile,
  onCopy,
  onSendToAgent,
  onSendAttachmentToAgent,
}: {
  reviewKey: string;
  roundContext?: RoundContext;
  reviewNotes: readonly ProjectReviewNoteEntry[];
  lineCommentsByPath: Record<string, LineComment[]>;
  worktreePath?: string | null;
  changesView?: "local" | "branch" | "pr";
  headSha?: string | null;
  legacyComments: readonly string[];
  originLabel?: string;
  readLines: (path: string) => Promise<readonly string[] | undefined>;
  editStore?: CodeEditStore;
  onOpenLineComment: (path: string, line: number, comment: LineComment) => void;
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

  const sequence = useRef(0);
  const sending = useRef(false);
  const [preparing, setPreparing] = useState(false);
  const [roundError, setRoundError] = useState<ReturnType<typeof reasonFor>>();
  async function send() {
    if (sending.current) return;
    sending.current = true;
    setPreparing(true);
    setRoundError(undefined);
    try {
      await verify(visibleGroups, "agent");
    } catch (error) {
      setRoundError(reasonFor(error));
    } finally {
      sending.current = false;
      setPreparing(false);
    }
  }
  const [stale, setStale] = useState<string>();
  const [positions, setPositions] = useState<Map<string, number>>(new Map());
  useLayoutEffect(() => () => { sequence.current++; }, [visibleGroups, headSha, reviewKey, worktreePath]);

  // Re-read the exact comparison at action time. Never forward an incomplete batch.
  async function verify(groups: readonly FileReviewGroup[], action: "jump" | "copy" | "agent" | "copyOne") {
    const request = ++sequence.current;
    const verified = new Map<string, number>();
    const bufferAt = (path: string) => editStore?.snapshot().get(path);
    const snapshots = groups.map(({ path }) => ({ path, doc: bufferAt(path)?.state.doc }));
    setStale(undefined);
    for (const { path, comments } of groups) {
      if (!comments.length) continue;
      const buffer = bufferAt(path);
      const lines = buffer?.dirty ? buffer.state.doc : await readLines(path).catch(() => undefined);
      if (request !== sequence.current) return;
      for (const item of comments) {
        const match = lines && relocateLineComment(item, lines);
        if (!match || match.status === "stale" || (action !== "jump" && unknownReviewSource(item))) {
          setStale(`${path}:${item.line}`);
          return;
        }
        verified.set(item.id, match.line);
      }
    }
    // Earlier paths can change while later reads are pending, even during autosave.
    for (const { path, doc } of snapshots) {
      const current = bufferAt(path);
      if (current?.state.doc !== doc || (action === "agent" && (current?.dirty || current?.saving))) {
        setStale(path);
        return;
      }
    }
    setPositions(previous => new Map([...previous, ...verified]));
    const { path, comments } = groups[0];
    if (action === "jump" || action === "copyOne") {
      const item = comments[0];
      const line = verified.get(item.id)!;
      if (action === "jump") onOpenLineComment(path, line, item);
      else onCopy(`${path}:${line} — ${item.text}`);
      return;
    }
    const sections: string[] = [];
    for (const group of groups) {
      const lines: string[] = [`### \`${group.path}\``];
      if (group.reviewNote) {
        const statusLabel = t(`codeReview.${group.reviewNote.latest.status}`);
        const noteText = group.reviewNote.latest.note.trim();
        lines.push(`- [${statusLabel}] ${noteText || t("codeReview.commentsPanel.noNoteText")}`);
      }
      for (const comment of group.comments) {
        lines.push(`- \`${group.path}:${verified.get(comment.id)}\`: ${comment.text}`);
      }
      sections.push(lines.join("\n"));
    }
    const markdown = sections.join("\n\n");
    if (action === "copy") {
      onCopy(markdown, t("codeReview.commentsPanel.copiedAll", { count: visibleCount }));
      return;
    }
    const prompt = `${t("codeReview.commentsPanel.agentPromptLead", { count: visibleCount })}\n\n${markdown}`;
    const notice = t("codeReview.commentsPanel.sentToAgent", { count: visibleCount });
    if (onSendAttachmentToAgent) {
      const commentIds = visibleGroups.flatMap((group) => group.comments.map((comment) => comment.id));
      const filePaths = visibleGroups.map((group) => group.path);
      const payload: CodeReviewAgentHandoffPayload = {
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
            comparisonLabel: originLabel,
            headSha: headSha ?? null,
            commentIds,
            filePaths,
            staleCount: commentIds.length - verified.size,
          },
        },
        prompt,
        notice,
        switchToWorkspace: true,
        worktreePath: worktreePath ?? null,
      };
      const ready = roundContext
        ? await prepareRound(roundContext, payload, groups, verified, () => request === sequence.current)
        : payload;
      if (request === sequence.current) onSendAttachmentToAgent(ready);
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
        {(worktreePath || headSha || originLabel) && <code className="code-comments-origin" title={[originLabel, worktreePath, headSha].filter(Boolean).join(" · ")}>
          {originLabel ?? worktreePath?.split(/[\\/]/).filter(Boolean).at(-1)}{headSha ? ` @ ${headSha.slice(0, 8)}` : ""}
        </code>}
        <div className="code-review-header-actions" role="group" aria-label={t("codeReview.panelActions", { name: title })}>
          {(onSendAttachmentToAgent || onSendToAgent) && (
            <IconButton
              icon="ai"
              className="code-review-tool"
              label={t("codeReview.commentsPanel.sendToAgent")}
              disabled={visibleCount === 0 || preparing} busy={preparing}
              onClick={() => void send()}
            />
          )}
          <IconButton
            icon="copy"
            className="code-review-tool"
            label={t("codeReview.commentsPanel.copyAll")}
            disabled={visibleCount === 0}
            onClick={() => void verify(visibleGroups, "copy")}
          />
        </div>
      </header>
      {roundError && <p role="alert" className="code-review-status">{t(`codeReview.round.${roundError}`)}</p>}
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
        {stale && <p role="alert" className="code-review-status">{t("codeReview.commentsPanel.stale", { path: stale })}</p>}
        {legacyComments.length > 0 && <details className="code-review-status">
          <summary>{t("codeReview.commentsPanel.legacy", { count: legacyComments.length })}</summary>
          {legacyComments.map((text, index) => <p key={index}>{text}</p>)}
        </details>}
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
                            onClick={() => void verify([{ path: group.path, comments: [comment] }], "jump")}
                          >
                            <span className="code-comments-line-tag">{`L${positions.get(comment.id) ?? comment.line}`}</span>
                            {unknownReviewSource(comment)
                              ? <span className="code-comments-kind-tag">{t("codeReview.commentsPanel.unknownSource")}</span>
                              : !comment.lineText && <span className="code-comments-kind-tag">{t("codeReview.commentsPanel.unverified")}</span>}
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
                              onClick={() => void verify([{ path: group.path, comments: [comment] }], "copyOne")}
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
