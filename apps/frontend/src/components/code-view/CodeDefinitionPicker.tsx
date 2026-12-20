import { DialogGrip } from "../../design-system/DialogGrip";
import { useId, useState, type KeyboardEvent } from "react";
import { Button } from "../../design-system/Button";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { CodeDefinitionTarget } from "../../platform/code-review";
import { CodeFileIcon } from "./CodeFileIcon";

export function CodeDefinitionPicker({ targets, onOpen, onDismiss }: {
  targets: readonly CodeDefinitionTarget[];
  onOpen: (target: CodeDefinitionTarget) => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const [activeRow, setActiveRow] = useState(0);

  function navigate(event: KeyboardEvent<HTMLUListElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const rows = event.currentTarget.querySelectorAll("button");
    const last = rows.length - 1;
    const next = event.key === "Home" ? 0 : event.key === "End" ? last
      : event.key === "ArrowUp" ? Math.max(0, activeRow - 1) : Math.min(last, activeRow + 1);
    event.preventDefault();
    rows[next]?.focus({ preventScroll: true });
    rows[next]?.scrollIntoView?.({ block: "nearest" });
  }

  return <ModalSurface labelledBy={titleId} onDismiss={onDismiss}>
    <div className="code-definition-picker ds-surface">
      <h2 id={titleId}>{t("codeReview.definitionChoose")}</h2>
      <ul onKeyDown={navigate}>
        {targets.map((target, index) => {
          const slash = target.path.lastIndexOf("/");
          const directory = slash >= 0 ? target.path.slice(0, Math.max(1, slash)) : "";
          const name = target.path.slice(slash + 1);
          const rowId = `${titleId}-${index}`;
          const position = t("codeReview.caret", { line: target.position.line + 1, column: target.position.character + 1 });
          return <li key={`${target.sourceId ?? target.path}:${target.position.line}:${target.position.character}:${index}`}>
            <button type="button" className="code-definition-row" title={target.path}
              aria-labelledby={`${rowId}-name`} aria-describedby={directory ? `${rowId}-directory ${rowId}-position` : `${rowId}-position`}
              tabIndex={index === activeRow ? 0 : -1} data-modal-focus={index === 0 ? "" : undefined}
              onFocus={() => setActiveRow(index)} onClick={() => onOpen(target)}>
              <CodeFileIcon path={target.path} />
              <span className="code-definition-file">
                <strong id={`${rowId}-name`}>{name}</strong>
                {directory && <span id={`${rowId}-directory`} className="code-definition-directory"><bdi>{directory}</bdi></span>}
              </span>
              <span id={`${rowId}-position`} className="code-definition-position">{position}</span>
            </button>
          </li>;
        })}
      </ul>
      <footer>
        <small>{t("codeReview.quickOpenHint")}</small>
        <Button size="small" onClick={onDismiss}>{t("codeReview.cancel")}</Button>
      </footer>
      <DialogGrip windowKey="code-definition" />
    </div>
  </ModalSurface>;
}
