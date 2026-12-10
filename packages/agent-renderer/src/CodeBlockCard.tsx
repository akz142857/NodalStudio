import { useEffect, useMemo, useRef, useState } from "react";
import { useAgentRendererHost } from "./host-adapter";
import {
  formatCodeLanguageLabel,
  isShellLanguage,
  isSqlLanguage,
  sanitizeShellSnippet,
  type HighlightedSegment,
} from "./shell-utils";

const COLLAPSE_LINE_THRESHOLD = 28;

export interface CodeBlockCardProps {
  language: string;
  code: string;
  unclosed?: boolean;
  isStreaming?: boolean;
  isDiff?: boolean;
  onCopy: (text: string) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string) => void;
}

function classifyDiffLine(line: string): "add" | "del" | "hunk" | "meta" | "ctx" {
  if (line.startsWith("@@")) return "hunk";
  if (
    line.startsWith("+++ ")
    || line.startsWith("--- ")
    || line.startsWith("diff --git ")
    || line.startsWith("index ")
  ) {
    return "meta";
  }
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

function plainCodeToLines(code: string): HighlightedSegment[][] {
  return code.split("\n").map((line) => (line ? [{ text: line }] : []));
}

export function CodeBlockCard({
  language,
  code,
  unclosed = false,
  isStreaming = unclosed,
  isDiff = false,
  onCopy,
  onOpenSqlInQuery,
  onRunInTerminal,
}: CodeBlockCardProps) {
  const { messages, renderIcon, highlighter } = useAgentRendererHost();
  const normalizedLang = language.trim().toLowerCase();
  const highlightKey = `${normalizedLang}\0${code}`;

  const [asyncHighlight, setAsyncHighlight] = useState<{
    key: string;
    lines: HighlightedSegment[][] | null;
  }>({ key: "", lines: null });

  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    window.clearTimeout(copyTimerRef.current);
  }, []);

  const syncHighlightedLines = useMemo(() => {
    if (isDiff || unclosed || !normalizedLang || !highlighter?.highlightSync) {
      return null;
    }
    return highlighter.highlightSync(code, normalizedLang);
  }, [code, highlighter, isDiff, normalizedLang, unclosed]);

  useEffect(() => {
    if (isDiff || unclosed || !normalizedLang || syncHighlightedLines || !highlighter?.highlightAsync) {
      return;
    }
    let active = true;
    void highlighter.highlightAsync(code, normalizedLang).then((lines) => {
      if (active) {
        setAsyncHighlight({ key: highlightKey, lines });
      }
    });
    return () => {
      active = false;
    };
  }, [code, highlightKey, highlighter, isDiff, normalizedLang, syncHighlightedLines, unclosed]);

  const rawLines = useMemo(() => code.split("\n"), [code]);
  const highlightedLines = useMemo(() => {
    if (isDiff) return null;
    if (syncHighlightedLines) return syncHighlightedLines;
    if (asyncHighlight.key === highlightKey && asyncHighlight.lines) {
      return asyncHighlight.lines;
    }
    return plainCodeToLines(code);
  }, [asyncHighlight, code, highlightKey, isDiff, syncHighlightedLines]);

  const trimmedSql = useMemo(() => (isSqlLanguage(normalizedLang) ? code.trim() : ""), [code, normalizedLang]);
  const sanitizedShell = useMemo(
    () => (isShellLanguage(normalizedLang) ? sanitizeShellSnippet(code) : ""),
    [code, normalizedLang],
  );

  const lineCount = rawLines.length;
  const codeScopeKey = `${normalizedLang}:${code.length}`;
  const expanded = expandedKey === codeScopeKey;
  const collapsible = !unclosed && lineCount > COLLAPSE_LINE_THRESHOLD;
  const visibleLimit = collapsible && !expanded ? COLLAPSE_LINE_THRESHOLD : lineCount;

  function handleCopyClick() {
    onCopy(code);
    setCopied(true);
    window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <div className="agent-code-card" data-diff={isDiff ? "true" : "false"} data-wrapped={wrapped ? "true" : "false"}>
      <header className="agent-code-card-header">
        <div className="agent-code-card-meta">
          <span className="agent-code-card-lang">
            {isDiff ? messages.diff : formatCodeLanguageLabel(language)}
          </span>
          <span className="agent-code-card-lines">{lineCount}L</span>
          {unclosed && isStreaming && (
            <span className="agent-code-card-live" aria-hidden="true" />
          )}
        </div>
        <div className="agent-code-card-actions">
          {!isDiff && !unclosed && trimmedSql && onOpenSqlInQuery && (
            <button
              type="button"
              className="agent-code-card-btn agent-code-card-btn--accent"
              onClick={() => onOpenSqlInQuery(trimmedSql)}
            >
              {renderIcon("database")}
              <span>{messages.openInQuery}</span>
            </button>
          )}
          {!isDiff && !unclosed && sanitizedShell && onRunInTerminal && (
            <button
              type="button"
              className="agent-code-card-btn agent-code-card-btn--accent"
              onClick={() => onRunInTerminal(sanitizedShell)}
            >
              {renderIcon("terminal")}
              <span>{messages.sendToTerminal}</span>
            </button>
          )}
          <button
            type="button"
            className="agent-code-card-btn"
            aria-pressed={wrapped}
            onClick={() => setWrapped((v) => !v)}
          >
            {messages.wrap}
          </button>
          <button
            type="button"
            className="agent-code-card-btn"
            onClick={handleCopyClick}
          >
            {renderIcon(copied ? "check" : "copy")}
            <span>{copied ? messages.copied : messages.copy}</span>
          </button>
        </div>
      </header>

      <div className="agent-code-card-body">
        {isDiff ? (
          <div className="agent-diff-lines" role="region" aria-label={messages.diff}>
            {rawLines.slice(0, visibleLimit).map((line, index) => (
              <div key={index} className="agent-diff-line" data-kind={classifyDiffLine(line)}>
                <span className="agent-code-gutter" aria-hidden="true">{index + 1}</span>
                <span className="agent-code-line-text">{line || " "}</span>
              </div>
            ))}
          </div>
        ) : (
          <pre className="agent-code-pre">
            <code>
              {(highlightedLines ?? []).slice(0, visibleLimit).map((segments, index) => (
                <span key={index} className="agent-code-row">
                  <span className="agent-code-gutter" aria-hidden="true">{index + 1}</span>
                  <span className="agent-code-line-text">
                    {segments.length === 0 ? " " : segments.map((seg, segIdx) => (
                      seg.className
                        ? <span key={segIdx} className={seg.className}>{seg.text}</span>
                        : seg.text
                    ))}
                  </span>
                </span>
              ))}
            </code>
          </pre>
        )}
      </div>

      {collapsible && (
        <footer className="agent-code-card-footer">
          <button
            type="button"
            className="agent-code-card-expand"
            onClick={() => setExpandedKey((prev) => (prev === codeScopeKey ? null : codeScopeKey))}
          >
            {expanded
              ? messages.collapseCode
              : messages.expandCode(lineCount - COLLAPSE_LINE_THRESHOLD)}
          </button>
        </footer>
      )}
    </div>
  );
}
