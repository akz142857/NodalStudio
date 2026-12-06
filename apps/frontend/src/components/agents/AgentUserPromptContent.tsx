import { useMemo } from "react";
import { useI18n } from "../../i18n";
import { openPlatformExternalUrl } from "../../platform/open-external-url";
import { ActionIcon } from "../ActionIcon";
import { extractRosterSnippet } from "./agent-presets";
import { AgentContentCanvas, type AgentTableRef } from "./renderer";
import {
  parseForwardedQuotePrompt,
  parseGitHubBriefPrompt,
  sanitizePromptMarkdownForDisplay,
} from "./user-prompt-parser";

export interface AgentUserPromptContentProps {
  prompt: string;
  onCopy: (text: string) => void;
  onOpenFilePath?: (target: { relativePath: string; line?: number; column?: number }) => void;
  onOpenExternalUrl?: (url: string) => void;
  knownTables?: readonly AgentTableRef[];
  onLocateTable?: (table: AgentTableRef) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string) => void;
  worktreePath?: string | null;
}

function formatBranchesForDisplay(raw: string): string {
  return raw.replace(/\s*<-\s*/g, " \u2190 ");
}

function formatCommentSourceLabel(source: string): string | null {
  const locMatch = /\(([^)]+)\)\s*$/.exec(source);
  return locMatch ? locMatch[1].trim() : null;
}

export function AgentUserPromptContent({
  prompt,
  onCopy,
  onOpenFilePath,
  onOpenExternalUrl,
  knownTables,
  onLocateTable,
  onOpenSqlInQuery,
  onRunInTerminal,
  worktreePath,
}: AgentUserPromptContentProps) {
  const { t } = useI18n();
  const handleOpenExternalUrl = onOpenExternalUrl ?? openPlatformExternalUrl;
  const parsedBrief = useMemo(() => parseGitHubBriefPrompt(prompt), [prompt]);
  const parsedForwarded = useMemo(
    () => (parsedBrief ? null : parseForwardedQuotePrompt(prompt)),
    [parsedBrief, prompt],
  );
  const fallbackMarkdown = useMemo(
    () => (parsedBrief || parsedForwarded ? "" : sanitizePromptMarkdownForDisplay(prompt)),
    [parsedBrief, parsedForwarded, prompt],
  );

  if (parsedForwarded) {
    const snippet = extractRosterSnippet(parsedForwarded.quotedMarkdown, 68);
    const defaultOpen = parsedForwarded.quotedMarkdown.length <= 360;
    return (
      <div className="agents-user-forwarded">
        {parsedForwarded.instructionMarkdown && (
          <AgentContentCanvas
            text={parsedForwarded.instructionMarkdown}
            onCopy={onCopy}
            onOpenFilePath={onOpenFilePath}
            onOpenExternalUrl={onOpenExternalUrl}
            knownTables={knownTables}
            onLocateTable={onLocateTable}
            onOpenSqlInQuery={onOpenSqlInQuery}
            onRunInTerminal={onRunInTerminal}
            worktreePath={worktreePath}
            className="agents-chat-markdown agents-chat-user-markdown"
          />
        )}
        <details className="agents-user-quote" open={defaultOpen || undefined}>
          <summary className="agents-user-quote-summary">
            <span className="agents-user-quote-source">{parsedForwarded.sourceLabel}</span>
            {parsedForwarded.branchNote && (
              <code className="agents-user-quote-branch">{parsedForwarded.branchNote}</code>
            )}
            {snippet && <span className="agents-user-quote-snippet">{snippet}</span>}
            <ActionIcon name="chevronDown" />
          </summary>
          {parsedForwarded.quotedMarkdown && (
            <div className="agents-user-quote-body">
              <AgentContentCanvas
                text={parsedForwarded.quotedMarkdown}
                onCopy={onCopy}
                onOpenFilePath={onOpenFilePath}
                onOpenExternalUrl={onOpenExternalUrl}
                knownTables={knownTables}
                onLocateTable={onLocateTable}
                onOpenSqlInQuery={onOpenSqlInQuery}
                onRunInTerminal={onRunInTerminal}
                worktreePath={worktreePath}
                className="agents-chat-markdown agents-chat-user-markdown"
              />
            </div>
          )}
        </details>
      </div>
    );
  }

  if (!parsedBrief) {
    return (
      <AgentContentCanvas
        text={fallbackMarkdown}
        onCopy={onCopy}
        onOpenFilePath={onOpenFilePath}
        onOpenExternalUrl={onOpenExternalUrl}
        knownTables={knownTables}
        onLocateTable={onLocateTable}
        onOpenSqlInQuery={onOpenSqlInQuery}
        onRunInTerminal={onRunInTerminal}
        worktreePath={worktreePath}
        className="agents-chat-markdown agents-chat-user-markdown"
      />
    );
  }

  const refLabel = parsedBrief.kind === "pr" ? `PR #${parsedBrief.number}` : `Issue #${parsedBrief.number}`;
  const modeLabel = parsedBrief.mode === "review"
    ? t("activeTask.reviewMode")
    : t("activeTask.developMode");

  const stateLabel = parsedBrief.isDraft
    ? t("codeReview.tasks.draftBadge")
    : parsedBrief.state === "merged"
      ? t("codeReview.tasks.mergedBadge")
      : parsedBrief.state === "closed"
        ? t("codeReview.tasks.closedBadge")
        : parsedBrief.state === "open"
          ? t("codeReview.tasks.openBadge")
          : parsedBrief.state;

  const stateTone = parsedBrief.isDraft
    ? "draft"
    : parsedBrief.state === "merged"
      ? "merged"
      : parsedBrief.state === "closed"
        ? "closed"
        : "open";

  return (
    <div className="agents-user-brief" data-kind={parsedBrief.kind} data-mode={parsedBrief.mode}>
      <div className="agents-user-brief-header">
        <div className="agents-user-brief-badges">
          {parsedBrief.url ? (
            <a
              href={parsedBrief.url}
              target="_blank"
              rel="noopener noreferrer"
              className="agents-user-brief-ref"
              title={t("codeReview.tasks.openOnGitHub")}
              onClick={(event) => {
                event.preventDefault();
                if (parsedBrief.url) {
                  handleOpenExternalUrl(parsedBrief.url);
                }
              }}
            >
              <span>{refLabel}</span>
              <ActionIcon name="externalLink" />
            </a>
          ) : (
            <span className="agents-user-brief-ref">{refLabel}</span>
          )}
          <span className="agents-user-brief-mode" data-mode={parsedBrief.mode}>
            {modeLabel}
          </span>
          {stateLabel && (
            <span className="agents-user-brief-state" data-state={stateTone}>
              {stateLabel}
            </span>
          )}
        </div>
        {parsedBrief.author && (
          <span className="agents-user-brief-author">{parsedBrief.author}</span>
        )}
      </div>

      {parsedBrief.title && (
        <div className="agents-user-brief-title">{parsedBrief.title}</div>
      )}

      {(parsedBrief.repository || parsedBrief.branches) && (
        <div className="agents-user-brief-meta">
          {parsedBrief.repository && (
            <span className="agents-user-brief-repo">{parsedBrief.repository}</span>
          )}
          {parsedBrief.repository && parsedBrief.branches && (
            <span className="agents-user-brief-sep" aria-hidden="true">&middot;</span>
          )}
          {parsedBrief.branches && (
            <code className="agents-user-brief-branches">
              {formatBranchesForDisplay(parsedBrief.branches)}
            </code>
          )}
        </div>
      )}

      {parsedBrief.descriptionMarkdown && (
        <div className="agents-user-brief-body">
          <AgentContentCanvas
            text={parsedBrief.descriptionMarkdown}
            onCopy={onCopy}
            onOpenFilePath={onOpenFilePath}
            onOpenExternalUrl={onOpenExternalUrl}
            knownTables={knownTables}
            onLocateTable={onLocateTable}
            onOpenSqlInQuery={onOpenSqlInQuery}
            onRunInTerminal={onRunInTerminal}
            worktreePath={worktreePath}
            className="agents-chat-markdown agents-chat-user-markdown"
          />
        </div>
      )}

      {parsedBrief.comments.length > 0 && (
        <div className="agents-user-brief-comments">
          <div className="agents-user-brief-section-label">
            {t("codeReview.tasks.comments", { count: parsedBrief.comments.length })}
          </div>
          {parsedBrief.comments.map((comment, index) => {
            const location = formatCommentSourceLabel(comment.source);
            return (
              <div key={`${comment.source || "comment"}-${index}`} className="agents-user-brief-comment">
                {(comment.author || location) && (
                  <div className="agents-user-brief-comment-meta">
                    {comment.author && <span className="agents-user-brief-comment-author">{comment.author}</span>}
                    {location && <code className="agents-user-brief-comment-loc">{location}</code>}
                  </div>
                )}
                {comment.bodyMarkdown && (
                  <AgentContentCanvas
                    text={comment.bodyMarkdown}
                    onCopy={onCopy}
                    onOpenFilePath={onOpenFilePath}
                    onOpenExternalUrl={onOpenExternalUrl}
                    knownTables={knownTables}
                    onLocateTable={onLocateTable}
                    onOpenSqlInQuery={onOpenSqlInQuery}
                    onRunInTerminal={onRunInTerminal}
                    worktreePath={worktreePath}
                    className="agents-chat-markdown agents-chat-user-markdown"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {parsedBrief.extraMarkdown && (
        <div className="agents-user-brief-extra">
          <AgentContentCanvas
            text={parsedBrief.extraMarkdown}
            onCopy={onCopy}
            onOpenFilePath={onOpenFilePath}
            onOpenExternalUrl={onOpenExternalUrl}
            knownTables={knownTables}
            onLocateTable={onLocateTable}
            onOpenSqlInQuery={onOpenSqlInQuery}
            onRunInTerminal={onRunInTerminal}
            worktreePath={worktreePath}
            className="agents-chat-markdown agents-chat-user-markdown"
          />
        </div>
      )}
    </div>
  );
}
