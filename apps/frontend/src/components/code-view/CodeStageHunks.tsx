import { useState } from "react";
import { Button } from "../../design-system/Button";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { CodeStageHunk } from "../../platform/code-review";
import { IconButton } from "../IconButton";

function HunkText({ text, sign }: { text: string; sign: "+" | "-" }) {
  const { t } = useI18n();
  if (!text) return null;
  const hasNewline = text.endsWith("\n");
  const body = text.replace(/\r?\n$/, "").replace(/\r?\n/g, "\n" + sign + " ");
  return <span className="code-stage-hunk-text" data-kind={sign}>
    {sign} {body}
    {!hasNewline && <small>{t("codeReview.gitReview.hunkNoNewline")}</small>}
  </span>;
}

export function CodeStageHunks({ path, hunks, disabled, onStage }: {
  path: string;
  hunks: readonly CodeStageHunk[];
  disabled: boolean;
  onStage: (ids: string[]) => void;
}) {
  const { t, formatNumber } = useI18n();
  const [selected, setSelected] = useState<Set<string>>();
  if (hunks.length === 0) return <>
    <IconButton icon="info" className="code-review-tool"
      label={t("codeReview.gitReview.hunksUnavailable")}
      floatingTooltip={t("codeReview.gitReview.hunksUnsupported")}
      onClick={() => setSelected(new Set())} />
    {selected && <ModalSurface label={t("codeReview.gitReview.hunksUnavailable")} onDismiss={() => setSelected(undefined)}>
      <div className="code-definition-dialog ds-surface">
        <h2>{t("codeReview.gitReview.hunksUnavailable")}</h2>
        <p>{t("codeReview.gitReview.hunksUnsupported")}</p>
        <div className="code-review-note-actions">
          <Button data-modal-focus onClick={() => setSelected(undefined)}>{t("codeReview.gitSync.dismissNotice")}</Button>
        </div>
      </div>
    </ModalSurface>}
  </>;
  const title = t("codeReview.gitReview.hunksTitle");
  return <>
    <Button variant="ghost" size="small" disabled={disabled} onClick={() => setSelected(new Set())}>
      {t("codeReview.gitReview.selectHunks")}
    </Button>
    {selected && <ModalSurface label={title} onDismiss={() => setSelected(undefined)}>
      <div className="code-definition-dialog ds-surface code-stage-hunks">
        <h2>{title}</h2>
        <p>{path}</p>
        <ul>
          {hunks.map((hunk, index) => {
            const range = !hunk.removed ? t("codeReview.gitReview.hunkInsert", { line: hunk.newStart })
              : !hunk.added ? t("codeReview.gitReview.hunkDelete", { line: hunk.oldStart })
              : t("codeReview.gitReview.hunkRange", { old: hunk.oldStart, next: hunk.newStart });
            return <li key={hunk.id}>
              <label>
                <span className="code-stage-hunk-label">
                  <input type="checkbox" data-modal-focus={index === 0 || undefined} checked={selected.has(hunk.id)}
                    aria-label={range}
                    onChange={(event) => {
                      const updated = new Set(selected);
                      if (event.target.checked) updated.add(hunk.id);
                      else updated.delete(hunk.id);
                      setSelected(updated);
                    }} />
                  {range}
                </span>
                <HunkText text={hunk.removed} sign="-" />
                <HunkText text={hunk.added} sign="+" />
              </label>
            </li>;
          })}
        </ul>
        <div className="code-review-note-actions">
          <Button onClick={() => setSelected(undefined)}>{t("codeReview.cancel")}</Button>
          <Button variant="primary" disabled={disabled || !selected.size} onClick={() => {
            if (disabled || !selected.size) return;
            setSelected(undefined);
            onStage([...selected]);
          }}>{t("codeReview.gitReview.hunksSubmit", { count: formatNumber(selected.size) })}</Button>
        </div>
        <DialogGrip windowKey="code-stage-hunks" minWidth={420} />
      </div>
    </ModalSurface>}
  </>;
}
