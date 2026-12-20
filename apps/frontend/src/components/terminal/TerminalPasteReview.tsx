import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useMemo, useState } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { TerminalCommandRiskAssessment } from "../../platform/terminal";
import { isKeyboardComposing } from "../keyboard-composition";
import { stripTerminalControlChars } from "../agents/renderer";
import { hasTerminalPasteControls, stripTrailingNewlines, collapsePasteToSingleLine, stripSingleMarkdownCodeFence } from "./terminal-clipboard";

export type TerminalPasteChoice =
  | { kind: "text"; text: string; mode?: "immediate" | "lineByLine" }
  | { kind: "image" };

const PREVIEW_LENGTH = 4096;
const MAX_EDITABLE_LENGTH = 65_536;
const MAX_UNDO_DEPTH = 32;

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

export function TerminalPasteReview({
  text,
  image,
  target,
  onChoose,
  classifyText,
  isolatedPaste,
  allowLineByLine = true,
}: {
  text: string;
  image: boolean;
  target: string;
  isolatedPaste?: boolean;
  allowLineByLine?: boolean;
  onChoose: (choice?: TerminalPasteChoice) => void;
  classifyText?: (value: string) => Promise<TerminalCommandRiskAssessment>;
}) {
  const { t } = useI18n();
  const editable = text.length <= MAX_EDITABLE_LENGTH;
  const [draft, setDraft] = useState(text);
  const [undoStack, setUndoStack] = useState<string[]>([]);
  const [riskResult, setRiskResult] = useState<{
    text: string;
    classifier: typeof classifyText;
    assessment?: TerminalCommandRiskAssessment;
    attempt: number;
  } | null>(null);
  const activeText = editable ? draft : text;
  const [attempt, setAttempt] = useState(0);
  const controls = hasTerminalPasteControls(activeText);
  const needsCheck = Boolean(classifyText && !controls && activeText.trim());
  const current = needsCheck && riskResult?.text === activeText
    && riskResult.classifier === classifyText && riskResult.attempt === attempt ? riskResult : null;
  const risk = current?.assessment;
  const highRisk = risk && (risk.level === "highRisk" || risk.requiresExplicitConfirmation);
  const blocked = !activeText.length || controls || (needsCheck && !risk);
  const lines = useMemo(() => countLines(activeText), [activeText]);
  const lastCode = activeText.length > 0 ? activeText.charCodeAt(activeText.length - 1) : 0;
  const hasTrailingNewline = lastCode === 10 || lastCode === 13;
  const hasAnyNewline = lines > 1;
  const strippedFence = useMemo(() => editable ? stripSingleMarkdownCodeFence(activeText) : null, [editable, activeText]);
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
    if (!classifyText || !needsCheck) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const finish = (assessment?: TerminalCommandRiskAssessment) => {
        if (!cancelled) setRiskResult({ text: activeText, classifier: classifyText, assessment, attempt });
      };
      void Promise.resolve().then(() => classifyText(activeText)).then((assessment) => {
        if (assessment?.level === "highRisk" || assessment?.requiresExplicitConfirmation === true
          || (assessment?.requiresExplicitConfirmation === false && ["standardWrite", "readOnly"].includes(assessment.level))) {
          finish(assessment);
        } else finish();
      }, () => finish());
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeText, attempt, classifyText, needsCheck]);

  const submitText = (mode: "immediate" | "lineByLine" = "immediate") => {
    if (blocked) return;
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
            {lines > 2 || (lines === 2 && !hasTrailingNewline)
              ? t("terminal.pasteReview.lines", { count: lines })
              : hasTrailingNewline
                ? t("terminal.pasteReview.trailingNewline")
                : t("terminal.pasteReview.checkText")}
          </p>
          {isolatedPaste && <p className="terminal-paste-meta">{t("terminal.pasteReview.isolate")}</p>}
          {controls && <div className="terminal-risk-callout" role="alert">
            <p>{t("terminal.pasteReview.controls")}</p>
            {editable && <Button type="button" size="small" variant="secondary"
              onClick={() => applyTransform(stripTerminalControlChars(activeText))}>
              {t("terminal.pasteReview.clean")}
            </Button>}
          </div>}
          {needsCheck && !current && <span role="status" className="terminal-paste-meta">{t("terminal.pasteReview.checking")}</span>}
          {current && !risk && <div className="terminal-risk-callout" role="alert">
            <p>{t("terminal.pasteReview.failed")}</p>
            <Button type="button" variant="secondary" onClick={() => setAttempt(attempt + 1)}>
              {t("terminal.pasteReview.retry")}
            </Button>
          </div>}
          {highRisk && (
            <div className="terminal-risk-callout" role="alert">
              <strong>{t("terminal.risk.highRiskTitle")}</strong>
              {risk.reasons?.length > 0 && <p>{risk.reasons[0]}</p>}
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
                    if (isKeyboardComposing(event.nativeEvent)) return;
                    event.preventDefault();
                    if (!event.repeat && !highRisk) submitText("immediate");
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
            {allowLineByLine && hasAnyNewline && (
              <Button
                type="button"
                variant={highRisk ? "danger" : "secondary"}
                disabled={blocked}
                onClick={() => submitText("lineByLine")}
              >
                {t("terminal.pasteReview.sendLineByLine")}
              </Button>
            )}
            <Button
              type="button"
              variant={highRisk ? "danger" : "primary"}
              disabled={blocked}
              onClick={() => submitText("immediate")}
            >
              {t(highRisk ? "terminal.pasteReview.confirm" : "terminal.pasteReview.pasteText")}
            </Button>
          </div>
          <DialogGrip windowKey="terminal-paste" />
        </div>
      </div>
    </ModalSurface>
  );
}
