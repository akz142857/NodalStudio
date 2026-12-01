import type { LanguageSupport } from "@codemirror/language";
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../../i18n";
import { ActionIcon } from "../../ActionIcon";
import {
  formatCodeLanguageLabel,
  getCachedLanguageSupport,
  highlightCodeToLines,
  isShellLanguage,
  isSqlLanguage,
  loadLanguageSupport,
  sanitizeShellSnippet,
} from "./syntax-highlighter";

const COLLAPSE_LINE_THRESHOLD = 28;

export interface CodeBlockCardProps {
  language: string;
  code: string;
  unclosed?: boolean;
  isDiff?: boolean;
  onCopy: (text: string) => void;
  onOpenSqlInQuery?: (sql: string) => void;
  onRunInTerminal?: (command: string) => void;
}

function classifyDiffLine(line: string): "add" | "del" | "hunk" | "meta" | "ctx" {
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("diff --git ") || line.startsWith("index ")) {
    return "meta";
  }
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

export function CodeBlockCard({
  language,
  code,
  unclosed = false,
  isDiff = false,
  onCopy,
  onOpenSqlInQuery,
  onRunInTerminal,
}: CodeBlockCardProps) {
  const { t } = useI18n();
  const normalizedLang = language.trim().toLowerCase();
  const [loadedSupport, setLoadedSupport] = useState<{ lang: string; support: LanguageSupport | null }>({
    lang: normalizedLang,
    support: isDiff ? null : getCachedLanguageSupport(normalizedLang),
  });
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const [prevCodeKey, setPrevCodeKey] = useState(`${normalizedLang}:${code.length}`);
  const codeKey = `${normalizedLang}:${code.length}`;
  if (codeKey !== prevCodeKey) {
    setPrevCodeKey(codeKey);
    if (expanded) setExpanded(false);
  }

  useEffect(() => () => {
    window.clearTimeout(copyTimerRef.current);
  }, []);

  const support = isDiff
    ? null
    : loadedSupport.lang === normalizedLang
      ? loadedSupport.support
      : getCachedLanguageSupport(normalizedLang);

  useEffect(() => {
    if (isDiff || !normalizedLang || getCachedLanguageSupport(normalizedLang)) return;
    let active = true;
    void loadLanguageSupport(normalizedLang).then((next) => {
      if (active) {
        setLoadedSupport({ lang: normalizedLang, support: next });
      }
    });
    return () => {
      active = false;
    };
  }, [isDiff, normalizedLang]);

  const rawLines = useMemo(() => code.split("\n"), [code]);
  const highlightedLines = useMemo(
    () => (isDiff ? null : highlightCodeToLines(code, unclosed ? null : support)),
    [code, isDiff, support, unclosed],
  );
  const trimmedSql = useMemo(() => (isSqlLanguage(normalizedLang) ? code.trim() : ""), [code, normalizedLang]);
  const sanitizedShell = useMemo(
    () => (isShellLanguage(normalizedLang) ? sanitizeShellSnippet(code) : ""),
    [code, normalizedLang],
  );

  const lineCount = rawLines.length;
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
            {isDiff ? t("codeReview.diff") : formatCodeLanguageLabel(language)}
          </span>
          <span className="agent-code-card-lines">{lineCount}L</span>
          {unclosed && (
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
              <ActionIcon name="database" />
              <span>{t("agentsWorkspace.renderer.openInQuery")}</span>
            </button>
          )}
          {!isDiff && !unclosed && sanitizedShell && onRunInTerminal && (
            <button
              type="button"
              className="agent-code-card-btn agent-code-card-btn--accent"
              onClick={() => onRunInTerminal(sanitizedShell)}
            >
              <ActionIcon name="terminal" />
              <span>{t("agentsWorkspace.renderer.sendToTerminal")}</span>
            </button>
          )}
          <button
            type="button"
            className="agent-code-card-btn"
            aria-pressed={wrapped}
            onClick={() => setWrapped((v) => !v)}
          >
            {t("agentsWorkspace.renderer.wrap")}
          </button>
          <button
            type="button"
            className="agent-code-card-btn"
            onClick={handleCopyClick}
          >
            <ActionIcon name={copied ? "check" : "copy"} />
            <span>{copied ? t("agentsWorkspace.renderer.copied") : t("codeReview.copy")}</span>
          </button>
        </div>
      </header>

      <div className="agent-code-card-body">
        {isDiff ? (
          <div className="agent-diff-lines" role="region" aria-label={t("codeReview.diff")}>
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
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded
              ? t("agentsWorkspace.renderer.collapseCode")
              : t("agentsWorkspace.renderer.expandCode", { count: lineCount - COLLAPSE_LINE_THRESHOLD })}
          </button>
        </footer>
      )}
    </div>
  );
}
