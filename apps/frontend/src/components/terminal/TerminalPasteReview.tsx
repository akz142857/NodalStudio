import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { TerminalCommandRiskAssessment } from "../../platform/terminal";
import { stripSingleMarkdownCodeFence } from "./terminal-clipboard";

export type TerminalPasteChoice =
  | { kind: "text"; text: string; mode?: "immediate" | "lineByLine" }
  | { kind: "image" };

const PREVIEW_LENGTH = 4096;
const MAX_EDITABLE_LENGTH = 65_536;
const MAX_UNDO_DEPTH = 32;

function stripTrailingNewlines(value: string): string {
  return value.replace(/[\r\n]+$/u, "");
}

function collapsePasteToSingleLine(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/gu, " ").trim();
}

/** Zero-allocation single-pass line counter (avoids allocating split arrays on every keystroke). */
function countLines(value: string): number {
  const len = value.length;
  if (len === 0) return 0;
  let count = 1;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 13) {
      count += 1;
      if (i + 1 < len && value.charCodeAt(i + 1) === 10) i += 1;
    } else if (code === 10) {
      count += 1;
    }
  }
  return count;
}

function hasAnyNewlineChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 10 || code === 13) return true;
  }
  return false;
}

export function TerminalPasteReview({
  text,
  image,
  target,
  onChoose,
  classifyText,
}: {
  text: string;
  image: boolean;
  target: string;
  onChoose: (choice?: TerminalPasteChoice) => void;
  classifyText?: (value: string) => Promise<TerminalCommandRiskAssessment>;
}) {
  const { t } = useI18n();
  const editable = text.length <= MAX_EDITABLE_LENGTH;
  const [draft, setDraft] = useState(text);
  const [undoStack, setUndoStack] = useState<string[]>([]);
  const [riskResult, setRiskResult] = useState<{
    text: string;
    assessment: TerminalCommandRiskAssessment;
  } | null>(null);
  const activeText = editable ? draft : text;
  const risk = riskResult?.text === activeText ? riskResult.assessment : null;
  const lines = countLines(activeText);
  const lastCode = activeText.length > 0 ? activeText.charCodeAt(activeText.length - 1) : 0;
  const hasTrailingNewline = lastCode === 10 || lastCode === 13;
  const hasAnyNewline = hasTrailingNewline || hasAnyNewlineChar(activeText);
  const strippedFence = editable ? stripSingleMarkdownCodeFence(activeText) : null;
  const isModified = editable && draft !== text;

  const applyTransform = (nextValue: string) => {
    if (nextValue === draft) return;
    setUndoStack((prev) => [...prev.slice(-(MAX_UNDO_DEPTH - 1)), draft]);
    setDraft(nextValue);
  };

  const handleUndo = () => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      const previous = prev[prev.length - 1];
      setDraft(previous);
      return prev.slice(0, -1);
    });
  };

  useEffect(() => {
    if (!classifyText || activeText.trim().length === 0) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void classifyText(activeText)
        .then((assessment) => {
          if (!cancelled) setRiskResult({ text: activeText, assessment });
        })
        .catch(() => {});
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeText, classifyText]);

  const submitText = (mode: "immediate" | "lineByLine" = "immediate") => {
    if (activeText.length === 0) return;
    onChoose(mode === "lineByLine"
      ? { kind: "text", text: activeText, mode: "lineByLine" }
      : { kind: "text", text: activeText });
  };

  return (
    <ModalSurface label={t("terminal.pasteReview.title")} onDismiss={() => onChoose()}>
      <div className="terminal-dialog-backdrop">
        <div className="ds-surface terminal-dialog">
          <h2>{t("terminal.pasteReview.title")}</h2>
          <p>{t("terminal.pasteReview.target")} <bdi>{target}</bdi></p>
          <p>
            {lines > 1
              ? t("terminal.pasteReview.lines", { count: lines })
              : hasTrailingNewline
                ? t("terminal.pasteReview.trailingNewline")
                : t("terminal.pasteReview.checkText")}
          </p>
          {risk?.level === "highRisk" && (
            <div className="terminal-risk-callout" role="alert">
              <strong>{t("terminal.risk.highRiskTitle")}</strong>
              {risk.reasons.length > 0 && <p>{risk.reasons[0]}</p>}
            </div>
          )}
          {editable ? (
            <>
              <div className="terminal-paste-toolbar">
                <span className="terminal-paste-meta">
                  {t("terminal.pasteReview.stats", { lines, chars: activeText.length })}
                </span>
                <div className="terminal-paste-transforms">
                  {strippedFence !== null && (
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      onClick={() => applyTransform(strippedFence)}
                    >
                      {t("terminal.pasteReview.stripCodeFence")}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="small"
                    variant="ghost"
                    disabled={!hasTrailingNewline}
                    onClick={() => applyTransform(stripTrailingNewlines(draft))}
                  >
                    {t("terminal.pasteReview.stripTrailingNewline")}
                  </Button>
                  <Button
                    type="button"
                    size="small"
                    variant="ghost"
                    disabled={!hasAnyNewline}
                    onClick={() => applyTransform(collapsePasteToSingleLine(draft))}
                  >
                    {t("terminal.pasteReview.collapseSingleLine")}
                  </Button>
                  {undoStack.length > 0 && (
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      onClick={handleUndo}
                    >
                      {t("terminal.pasteReview.undo")}
                    </Button>
                  )}
                  {isModified && (
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      onClick={() => applyTransform(text)}
                    >
                      {t("terminal.pasteReview.reset")}
                    </Button>
                  )}
                </div>
              </div>
              <textarea
                className="terminal-paste-editor"
                aria-label={t("terminal.pasteReview.editorLabel")}
                value={draft}
                rows={Math.min(10, Math.max(3, lines))}
                spellCheck={false}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault();
                    submitText("immediate");
                  }
                }}
              />
            </>
          ) : (
            <>
              <p className="terminal-paste-meta">{t("terminal.pasteReview.largeReadOnly", { chars: text.length })}</p>
              <pre>{text.slice(0, PREVIEW_LENGTH)}{text.length > PREVIEW_LENGTH ? "…" : ""}</pre>
            </>
          )}
          <div className="terminal-dialog-actions">
            <Button type="button" variant="ghost" data-modal-focus onClick={() => onChoose()}>{t("ops.cancel")}</Button>
            {image && <Button type="button" variant="secondary" onClick={() => onChoose({ kind: "image" })}>
              {t("terminal.pasteReview.uploadImage", { value0: target })}
            </Button>}
            {hasAnyNewline && (
              <Button
                type="button"
                variant="secondary"
                disabled={activeText.length === 0}
                onClick={() => submitText("lineByLine")}
              >
                {t("terminal.pasteReview.sendLineByLine")}
              </Button>
            )}
            <Button
              type="button"
              variant={risk?.level === "highRisk" ? "danger" : "primary"}
              disabled={activeText.length === 0}
              onClick={() => submitText("immediate")}
            >
              {t("terminal.pasteReview.pasteText")}
            </Button>
          </div>
          <DialogGrip windowKey="terminal-paste" />
        </div>
      </div>
    </ModalSurface>
  );
}
