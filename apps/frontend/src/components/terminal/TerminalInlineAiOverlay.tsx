import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type {
  TerminalInlineAiInput,
  TerminalInlineAiSuggestion,
} from "../../platform/terminal";
import { ActionIcon } from "../ActionIcon";

export interface TerminalInlineAiOverlayProps {
  shell?: string;
  cwd?: string;
  isRemote: boolean;
  isProduction: boolean;
  recentError?: string;
  selection?: string;
  onSuggest?: (input: TerminalInlineAiInput) => Promise<TerminalInlineAiSuggestion>;
  onInsertCommand: (command: string, execute: boolean) => void;
  onCopyCommand: (command: string) => void;
  onSendToAgent?: (prompt: string) => void;
  onClose: () => void;
}

export function TerminalInlineAiOverlay({
  shell,
  cwd,
  isRemote,
  isProduction,
  recentError,
  selection,
  onSuggest,
  onInsertCommand,
  onCopyCommand,
  onSendToAgent,
  onClose,
}: TerminalInlineAiOverlayProps) {
  const { t } = useI18n();
  const [prompt, setPrompt] = useState("");
  const [includeError, setIncludeError] = useState(Boolean(recentError));
  const [includeSelection, setIncludeSelection] = useState(Boolean(selection));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<TerminalInlineAiSuggestion | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const runSuggest = async () => {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    if (!onSuggest) {
      setError(t("terminal.inlineAi.unavailable"));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const result = await onSuggest({
        prompt: trimmed,
        shell,
        cwd,
        isRemote,
        isProduction,
        recentError: includeError ? recentError : undefined,
        selection: includeSelection ? selection : undefined,
      });
      setSuggestion(result);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (raw.includes("NO_AI_PROVIDER")) {
        setError(t("terminal.inlineAi.noProvider"));
      } else if (raw.includes("OFFLINE")) {
        setError(t("terminal.inlineAi.offline"));
      } else {
        setError(raw);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (suggestion && !loading) {
      if (event.key === "Tab" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        onInsertCommand(suggestion.command, false);
        onClose();
        return;
      }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopPropagation();
        if (suggestion.risk.level !== "highRisk") {
          onInsertCommand(suggestion.command, true);
          onClose();
        }
      }
    }
  };

  return (
    <div
      className="terminal-inline-ai-overlay"
      role="dialog"
      aria-label={t("terminal.inlineAi.title")}
      onKeyDown={handleKeyDown}
    >
      <div className="terminal-inline-ai-header">
        <span className="terminal-inline-ai-title">
          <ActionIcon name="ai" />
          <strong>{t("terminal.inlineAi.title")}</strong>
          {isProduction && (
            <span className="terminal-inline-ai-prod-badge">{t("terminal.inlineAi.productionBadge")}</span>
          )}
        </span>
        <button
          type="button"
          className="terminal-find-btn"
          aria-label={t("terminal.findClose")}
          onClick={onClose}
        >
          <ActionIcon name="close" />
        </button>
      </div>

      <form
        className="terminal-inline-ai-form"
        onSubmit={(event) => {
          event.preventDefault();
          void runSuggest();
        }}
      >
        <input
          ref={inputRef}
          type="text"
          className="terminal-inline-ai-input"
          placeholder={t("terminal.inlineAi.placeholder")}
          value={prompt}
          disabled={loading}
          onChange={(event) => setPrompt(event.target.value)}
        />
        <Button type="submit" size="small" variant="primary" disabled={loading || !prompt.trim()}>
          {loading ? t("terminal.inlineAi.generating") : t("terminal.inlineAi.generate")}
        </Button>
      </form>

      {(recentError || selection) && (
        <div className="terminal-inline-ai-chips">
          {recentError && (
            <button
              type="button"
              className="terminal-inline-ai-chip"
              aria-pressed={includeError}
              onClick={() => setIncludeError((prev) => !prev)}
            >
              #error
            </button>
          )}
          {selection && (
            <button
              type="button"
              className="terminal-inline-ai-chip"
              aria-pressed={includeSelection}
              onClick={() => setIncludeSelection((prev) => !prev)}
            >
              #selection
            </button>
          )}
        </div>
      )}

      {error && (
        <div className="terminal-inline-ai-error" role="alert">
          <span>{error}</span>
          {onSendToAgent && prompt.trim() && (
            <Button
              type="button"
              size="small"
              variant="secondary"
              onClick={() => {
                onSendToAgent(prompt.trim());
                onClose();
              }}
            >
              {t("terminal.inlineAi.handoffToAgent")}
            </Button>
          )}
        </div>
      )}

      {suggestion && (
        <div className="terminal-inline-ai-result">
          <pre className="terminal-inline-ai-code">{suggestion.command}</pre>
          {suggestion.explanation && (
            <p className="terminal-inline-ai-explanation">{suggestion.explanation}</p>
          )}
          {suggestion.risk.level === "highRisk" && (
            <div className="terminal-risk-callout" role="alert">
              <strong>{t("terminal.risk.highRiskTitle")}</strong>
              {suggestion.risk.reasons.length > 0 && <p>{suggestion.risk.reasons[0]}</p>}
            </div>
          )}
          <div className="terminal-inline-ai-actions">
            <Button
              type="button"
              size="small"
              variant="primary"
              onClick={() => {
                onInsertCommand(suggestion.command, false);
                onClose();
              }}
            >
              {t("terminal.inlineAi.insert")}
            </Button>
            <Button
              type="button"
              size="small"
              variant={suggestion.risk.level === "highRisk" ? "danger" : "secondary"}
              onClick={() => {
                onInsertCommand(suggestion.command, true);
                onClose();
              }}
            >
              {t("terminal.inlineAi.run")}
            </Button>
            <Button
              type="button"
              size="small"
              variant="ghost"
              onClick={() => onCopyCommand(suggestion.command)}
            >
              {t("terminal.paneMenu.copy")}
            </Button>
            <Button
              type="button"
              size="small"
              variant="ghost"
              disabled={loading}
              onClick={() => void runSuggest()}
            >
              {t("terminal.inlineAi.regenerate")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
