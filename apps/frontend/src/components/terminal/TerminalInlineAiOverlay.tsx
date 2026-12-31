import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import type {
  TerminalInlineAiInput,
  TerminalInlineAiPreview,
  TerminalInlineAiSuggestion,
} from "../../platform/terminal";
import { ActionIcon } from "../ActionIcon";
import { clipTerminalEvidence, redactSensitiveEvidence } from "../agents/agent-draft-attachments";
import { stripTerminalControlChars } from "../agents/renderer";
import { hasActiveKeyboardComposition, isKeyboardComposing } from "../keyboard-composition";
import "./terminal-inline-ai-preview.css";

type InlineEvidence = Pick<TerminalInlineAiInput, "recentError" | "selection">;

export interface TerminalInlineAiOverlayProps {
  shell?: string;
  cwd?: string;
  isRemote: boolean;
  isProduction: boolean;
  offline?: boolean;
  readRecentError?: () => string | undefined;
  recentErrorCwd?: string;
  selection?: string;
  selectionCwd?: string;
  onPreview?: (input: TerminalInlineAiInput) => Promise<TerminalInlineAiPreview>;
  onCancel?: (reviewKey: string) => Promise<void>;
  onSuggest?: (input: TerminalInlineAiInput, reviewKey: string) => Promise<TerminalInlineAiSuggestion>;
  onInsertCommand: (command: string, execute: boolean) => boolean;
  onCopyCommand: (command: string) => void;
  onSendToAgent?: (prompt: string, evidence: InlineEvidence) => boolean | void;
  onOpenSettings?: () => void;
  onClose: (restoreFocus?: boolean) => void;
}

function safeEvidence(text?: string) {
  return text ? clipTerminalEvidence(redactSensitiveEvidence(stripTerminalControlChars(text)).text).text : undefined;
}

function safeExcerpt(text?: string, sourceCwd?: string) {
  if (!text) return;
  // The execution target can differ from the directory where this output originated.
  const directory = safeEvidence(sourceCwd)?.replace(/[\r\n]+/gu, " ") || "unknown";
  return safeEvidence(`Source directory: ${directory}\n${text}`);
}

function hasUnsafeControlChar(character: string) {
  const code = character.charCodeAt(0);
  // C0/DEL/C1 controls, Unicode line/paragraph separators, and Trojan Source Bidi controls.
  return code < 0x20
    || (code >= 0x7f && code <= 0x9f)
    || code === 0x2028
    || code === 0x2029
    || code === 0x061c
    || code === 0x200e
    || code === 0x200f
    || (code >= 0x202a && code <= 0x202e)
    || (code >= 0x2066 && code <= 0x2069);
}

export function TerminalInlineAiOverlay({
  shell, cwd, isRemote, isProduction, offline, readRecentError, recentErrorCwd, selection, selectionCwd,
  onPreview, onCancel, onSuggest, onInsertCommand, onCopyCommand, onSendToAgent, onOpenSettings, onClose,
}: TerminalInlineAiOverlayProps) {
  const { t } = useI18n();
  const [prompt, setPrompt] = useState("");
  const [recentError, setRecentError] = useState<string>();
  const [includeSelection, setIncludeSelection] = useState(false);
  const [pending, setPending] = useState<TerminalInlineAiInput>();
  const [error, setError] = useState<string>();
  const [unconfigured, setUnconfigured] = useState(false);
  const [review, setReview] = useState<{
    input: TerminalInlineAiInput;
    preview: TerminalInlineAiPreview;
    suggestion?: TerminalInlineAiSuggestion;
  }>();
  const [copied, setCopied] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const requestInFlight = useRef<symbol | undefined>(undefined);
  const releaseReview = useRef<(() => void) | undefined>(undefined);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const locked = offline || !onSuggest || !onPreview;
  const availability = offline ? t("terminal.inlineAi.offline") : !onSuggest || !onPreview
    ? t("terminal.inlineAi.unavailable") : unconfigured ? t("terminal.inlineAi.noProvider") : undefined;
  // A previous preview or reply is unusable after any request or target change.
  const context = useMemo(() => locked ? undefined : ({
    shell: isRemote ? undefined : shell, cwd: safeEvidence(cwd), isRemote, isProduction,
    recentError: safeExcerpt(recentError, recentErrorCwd),
    selection: includeSelection ? safeExcerpt(selection, selectionCwd) : undefined,
  }), [locked, shell, cwd, isRemote, isProduction, recentError, recentErrorCwd, includeSelection, selection, selectionCwd]);
  const input = useMemo(() => context && { ...context, prompt: prompt.trim() }, [context, prompt]);
  const current = review?.input === input ? review : undefined;
  const loading = Boolean(input && pending === input);
  const suggestion = current?.suggestion;

  useLayoutEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  // An old request must not lock the new pane, deliver an alert into it, or
  // continue waiting for a native permit after the user has left the pane.
  useLayoutEffect(() => () => {
    requestInFlight.current = undefined;
    releaseReview.current?.();
    releaseReview.current = undefined;
  }, [input]);

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
  }, []);

  const changeRequest = () => {
    setReview(undefined);
    setError(undefined);
    setCopied(false);
  };
  const evidence = (): InlineEvidence => ({
    recentError,
    selection: includeSelection ? selection : undefined,
  });

  const request = async (preview?: TerminalInlineAiPreview) => {
    if (!input?.prompt || !onPreview || !onSuggest || requestInFlight.current) return;
    const ticket = Symbol();
    requestInFlight.current = ticket;
    inputRef.current?.focus({ preventScroll: true });
    setUnconfigured(false);
    setError(undefined);
    setCopied(false);
    setPending(input);
    try {
      if (preview) {
        const result = await onSuggest(input, preview.reviewKey);
        if (requestInFlight.current !== ticket) return;
        releaseReview.current = undefined;
        if (result.model !== preview.model) throw new Error("[NODAL_AI_ERR:PROVIDER_CHANGED]");
        setReview({ input, preview, suggestion: result });
      } else {
        setReview(undefined);
        const prepared = await onPreview(input);
        const release = () => { void onCancel?.(prepared.reviewKey).catch(() => {}); };
        if (requestInFlight.current !== ticket) {
          release();
          return;
        }
        releaseReview.current = release;
        setReview({ input, preview: prepared });
      }
    } catch (reason) {
      if (requestInFlight.current !== ticket) return;
      releaseReview.current?.();
      releaseReview.current = undefined;
      setReview(undefined);
      const message = reason instanceof Error ? reason.message : String(reason);
      if (message.includes("[NODAL_AI_ERR:NO_AI_PROVIDER]")) setUnconfigured(true);
      else if (message.includes("[NODAL_AI_ERR:POLICY_BLOCKED]")) setError(t("terminal.inlineAi.policyBlocked"));
      else if (message.includes("[NODAL_AI_ERR:PROVIDER_CHANGED]")) setError(t("terminal.inlineAi.providerChanged"));
      else if (message.includes("[NODAL_AI_ERR:PREVIEW_EXPIRED]")) setError(t("terminal.inlineAi.expired"));
      else if (message.includes("[NODAL_AI_ERR:BUSY]")) setError(t("terminal.inlineAi.busy"));
      else setError(message.includes("[NODAL_AI_ERR:OFFLINE]") ? t("terminal.inlineAi.offline") : message);
    } finally {
      if (requestInFlight.current === ticket) {
        requestInFlight.current = undefined;
        setPending(undefined);
      }
    }
  };

  const commandChars = Array.from(suggestion?.command ?? "");
  const canInsert = !commandChars.some((character) => hasUnsafeControlChar(character) && !"\t\r\n".includes(character));
  const canRun = Boolean(suggestion && !isProduction && !suggestion.risk.requiresExplicitConfirmation
    && suggestion.risk.level !== "highRisk"
    && !commandChars.some(hasUnsafeControlChar));
  const applySuggestion = (execute: boolean) => {
    if (!suggestion || locked || requestInFlight.current || (execute ? !canRun : !canInsert)) return;
    if (onInsertCommand(suggestion.command, execute)) onClose();
    else setError(t(execute ? "terminal.inlineAi.waitForPrompt" : "terminal.inlineAi.targetUnavailable"));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isKeyboardComposing(event.nativeEvent)) {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) applySuggestion(true);
    }
  };
  const sendToAgent = () => {
    if (!onSendToAgent || !prompt.trim() || requestInFlight.current) return;
    if (onSendToAgent(prompt.trim(), evidence()) === false) setError(t("handoff.full"));
    else onClose(false);
  };
  const target = [isRemote ? "SSH" : t("terminal.detailsLocalShell"), shell, cwd].filter(Boolean).join(" · ");

  return (
    <div className="ds-surface terminal-inline-ai-overlay" role="dialog" aria-label={t("terminal.inlineAi.title")}
      onKeyDown={handleKeyDown}>
      <header className="terminal-inline-ai-header">
        <div className="terminal-inline-ai-heading">
          <span className="terminal-inline-ai-title">
            <ActionIcon name="ai" />
            <strong>{t("terminal.inlineAi.title")}</strong>
            {isProduction && <span className="terminal-inline-ai-prod-badge">{t("terminal.inlineAi.productionBadge")}</span>}
          </span>
          <span className="terminal-inline-ai-target" title={target}>{target}</span>
        </div>
        <Button type="button" size="small" variant="ghost" aria-label={t("terminal.inlineAi.close")}
          onClick={() => onClose()}>
          <ActionIcon name="close" />
        </Button>
      </header>
      <form className="terminal-inline-ai-form" onSubmit={(event) => {
        event.preventDefault();
        if ((!current || suggestion) && !hasActiveKeyboardComposition(inputRef.current)) void request();
      }}>
        <input ref={inputRef} type="text" className="terminal-inline-ai-input"
          aria-label={t("terminal.inlineAi.placeholder")} placeholder={t("terminal.inlineAi.placeholder")}
          value={prompt} readOnly={loading} aria-busy={loading || undefined} onChange={(event) => {
            if (loading) return;
            setPrompt(event.currentTarget.value);
            changeRequest();
          }} />
        {!locked && (!current || suggestion) && <Button type="submit" size="small" variant="primary" busy={loading} disabled={!prompt.trim()}>
          {t(unconfigured ? "terminal.inlineAi.retry" : "terminal.inlineAi.preview")}
        </Button>}
      </form>

      {(readRecentError || selection) && <div className="terminal-inline-ai-chips" role="group"
        aria-label={t("terminal.inlineAi.context")}>
        {readRecentError && <button type="button" className="terminal-inline-ai-chip" disabled={loading}
          aria-pressed={Boolean(recentError)} onClick={() => {
            changeRequest();
            const output = recentError ? undefined : readRecentError()?.trim();
            setRecentError(output);
            if (!recentError && !output) setError(t("terminal.history.outputEvicted"));
          }}>
          {t("terminal.inlineAi.includeError")}
        </button>}
        {selection && <button type="button" className="terminal-inline-ai-chip" disabled={loading}
          aria-pressed={includeSelection} onClick={() => {
            setIncludeSelection(!includeSelection);
            changeRequest();
          }}>
          {t("terminal.inlineAi.includeSelection")}
        </button>}
      </div>}

      {availability && <div className="terminal-inline-ai-availability">
        <span role="status">{availability}</span>
        {onOpenSettings && <Button type="button" size="small" variant="secondary" disabled={loading}
          onClick={onOpenSettings}>{t("navigation.openAISettings")}</Button>}
      </div>}
      {error && <p className="terminal-inline-ai-error" role="alert">{error}</p>}

      {current && <section className="terminal-inline-ai-preview">
        <div className="terminal-inline-ai-destination">
          <span>{t("terminal.inlineAi.destination")}</span>
          <strong><bdi>{current.preview.origin}</bdi></strong>
          <code><bdi>{current.preview.model}</bdi></code>
        </div>
        {!suggestion && <>
          <span>{t("terminal.inlineAi.review")}</span>
          <pre className="terminal-inline-ai-code" aria-label={t("terminal.inlineAi.requestText")} tabIndex={0}>
            {current.preview.userPrompt}
          </pre>
          <Button type="button" size="small" variant="primary" busy={loading}
            onClick={() => void request(current.preview)}>
            {t(loading ? "terminal.inlineAi.generating" : "terminal.inlineAi.generate")}
          </Button>
        </>}
      </section>}

      {suggestion && !locked && <div className="terminal-inline-ai-result" role="status">
        <pre className="terminal-inline-ai-code" tabIndex={0}>{suggestion.command}</pre>
        {suggestion.explanation && <p className="terminal-inline-ai-explanation">{suggestion.explanation}</p>}
        {suggestion.risk.level === "highRisk" && <div className="terminal-risk-callout">
          <strong>{t("terminal.risk.highRiskTitle")}</strong>
          {suggestion.risk.reasons[0] && <p>{suggestion.risk.reasons[0]}</p>}
        </div>}
        <div className="terminal-inline-ai-actions">
          <Button type="button" size="small" variant="primary" disabled={!canInsert} onClick={() => applySuggestion(false)}>
            {t("terminal.inlineAi.insert")}
          </Button>
          <Button type="button" size="small" disabled={!canRun} onClick={() => applySuggestion(true)}>
            {t("terminal.inlineAi.run")}
          </Button>
          <Button type="button" size="small" variant="ghost" disabled={!canInsert} onClick={() => {
            onCopyCommand(suggestion.command);
            setCopied(true);
            if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
            copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
          }}>
            {t(copied ? "terminal.copyMode.copied" : "terminal.paneMenu.copy")}
          </Button>
        </div>
        {!canRun && <p className="terminal-inline-ai-explanation">{t(canInsert ? "terminal.inlineAi.reviewInShell" : "terminal.inlineAi.unsafeCharacters")}</p>}
      </div>}

      {onSendToAgent && <footer className="terminal-inline-ai-footer">
        <Button type="button" size="small" variant="ghost" disabled={!prompt.trim() || loading}
          onClick={sendToAgent}>{t("terminal.inlineAi.handoffToAgent")}</Button>
      </footer>}
      <DialogGrip windowKey="terminal-ai" minWidth={360} contained />
    </div>
  );
}
