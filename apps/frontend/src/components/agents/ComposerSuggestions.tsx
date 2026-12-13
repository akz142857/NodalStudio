import { Fragment, useLayoutEffect, useRef } from "react";
import { useI18n } from "../../i18n";
import { ActionIcon, type ActionIconName } from "../ActionIcon";
import { CodeFileIcon } from "../code-view/CodeFileIcon";
import { revealListItem } from "../popup-layout";
import { composerOptionId, type ComposerCommand, type ComposerMention, type ComposerReference, type ComposerSuggestion } from "./composer-references";

export interface ComposerSuggestionGroup {
  kind: "command" | ComposerReference["kind"];
  label: string;
  items: readonly ComposerSuggestion[];
}

const referenceIcons = {
  docs: "documents", compare: "git", table: "table", view: "eye", savedView: "save", agent: "agent",
} satisfies Record<Exclude<ComposerReference["kind"], "file"> | ComposerCommand, ActionIconName>;

function ReferenceIcon({ reference }: { reference: ComposerReference }) {
  return reference.kind === "file" ? <CodeFileIcon path={reference.path} /> : <ActionIcon name={referenceIcons[reference.kind]} />;
}

export function ComposerSuggestions({ listId, label, groups, activeId, statuses, references, onSelect }: {
  listId: string;
  label: string;
  groups: readonly ComposerSuggestionGroup[];
  activeId?: string;
  statuses: readonly string[];
  references: readonly ComposerReference[];
  onSelect: (suggestion: ComposerSuggestion) => void;
}) {
  const { t } = useI18n();
  const list = useRef<HTMLDivElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { revealListItem(list.current, activeOption.current); }, [activeId, groups]);
  return (
    <div className="agents-composer-suggestions">
      <div id={listId} ref={list} role="listbox" aria-label={label} className="agents-composer-suggestion-list">
        {groups.map(group => group.items.length > 0 && (
          <div key={group.kind} role="group" aria-label={group.label}>
            <div className="agents-composer-suggestion-heading" aria-hidden="true">{group.label}</div>
            {group.items.map(item => {
              const attached = item.reference && references.some(reference => reference.id === item.id);
              return (
                <button key={item.id} id={composerOptionId(listId, item.id)} ref={item.id === activeId ? activeOption : undefined}
                  className="agents-composer-suggestion" type="button" role="option" tabIndex={-1} title={item.detail}
                  aria-selected={item.id === activeId} onMouseDown={event => event.preventDefault()} onClick={() => onSelect(item)}>
                  {item.reference ? <ReferenceIcon reference={item.reference} /> : <ActionIcon name={referenceIcons[item.command]} />}
                  <span className="agents-composer-suggestion-copy">
                    <span className="agents-composer-suggestion-label">{item.label}</span>
                    {item.detail && <span className="agents-composer-suggestion-detail">{item.detail}</span>}
                  </span>
                  {attached && <span className="agents-composer-suggestion-attached"><ActionIcon name="check" />{t("agentsWorkspace.references.attached")}</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      {statuses.length > 0 && <div role="status" className="agents-composer-suggestion-status">
        {statuses.map(status => <p key={status}>{status}</p>)}
      </div>}
    </div>
  );
}

export function ComposerMentionText({ text, mentions }: { text: string; mentions: readonly ComposerMention[] }) {
  const marked = mentions.map((mention, index) => {
    const plain = text.slice(mentions[index - 1]?.end ?? 0, mention.start);
    return <Fragment key={mention.start}>{plain}<span>{text.slice(mention.start, mention.end)}</span></Fragment>;
  });
  return <>{marked}{text.slice(mentions.at(-1)?.end ?? 0)}{text.endsWith("\n") && "\u200b"}</>;
}

export function ComposerMentionActions({ reference, onOpenFile, onRemove }: {
  reference: ComposerReference;
  onOpenFile?: () => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const label = reference.kind === "file" ? reference.path : reference.label;
  const removeLabel = t("agentsWorkspace.references.remove", { name: label });
  return (
    <div className="agents-composer-suggestions agents-composer-mention-actions" role="group" aria-label={t("agentsWorkspace.references.selected")}>
      <ReferenceIcon reference={reference} />
      {onOpenFile
        ? <button type="button" className="agents-composer-reference-label" title={label} onMouseDown={event => event.preventDefault()}
          onClick={onOpenFile}>{label}</button>
        : <span className="agents-composer-reference-label" title={label}>{label}</span>}
      <button type="button" className="agents-composer-reference-remove" aria-label={removeLabel} title={removeLabel}
        onMouseDown={event => event.preventDefault()} onClick={onRemove}><ActionIcon name="close" /></button>
    </div>
  );
}
