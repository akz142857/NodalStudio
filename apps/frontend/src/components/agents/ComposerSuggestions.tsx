import { useLayoutEffect, useRef } from "react";
import { useI18n } from "../../i18n";
import { ActionIcon, type ActionIconName } from "../ActionIcon";
import { revealListItem } from "../popup-layout";
import { composerOptionId, type ComposerReference, type ComposerSuggestion } from "./composer-references";

export interface ComposerSuggestionGroup {
  kind: "command" | "table" | "view" | "file" | "agent";
  label: string;
  items: readonly ComposerSuggestion[];
}

const referenceIcons = {
  command: "sidebarRight", file: "codeDocument", table: "table", view: "eye", savedView: "eye", agent: "agent",
} satisfies Record<ComposerReference["kind"] | "command", ActionIconName>;

export function ComposerSuggestions({ listId, label, groups, activeId, status, onSelect }: {
  listId: string;
  label: string;
  groups: readonly ComposerSuggestionGroup[];
  activeId?: string;
  status?: string;
  onSelect: (suggestion: ComposerSuggestion) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { revealListItem(list.current, activeOption.current); }, [activeId, groups]);
  return (
    <div className="agents-composer-suggestions">
      <div id={listId} ref={list} role="listbox" aria-label={label} className="agents-composer-suggestion-list">
        {groups.map(group => group.items.length > 0 && (
          <div key={group.kind} role="group" aria-label={group.label}>
            <div className="agents-composer-suggestion-heading" aria-hidden="true">{group.label}</div>
            {group.items.map(item => (
              <button key={item.id} id={composerOptionId(listId, item.id)} ref={item.id === activeId ? activeOption : undefined}
                className="agents-composer-suggestion" type="button" role="option" tabIndex={-1}
                aria-selected={item.id === activeId} onMouseDown={event => event.preventDefault()} onClick={() => onSelect(item)}>
                <ActionIcon name={referenceIcons[item.reference?.kind ?? "command"]} />
                <span className="agents-composer-suggestion-label">{item.label}</span>
                {item.detail && <span className="agents-composer-suggestion-detail">{item.detail}</span>}
              </button>
            ))}
          </div>
        ))}
      </div>
      {status && <p role="status" className="agents-composer-suggestion-status">{status}</p>}
    </div>
  );
}

function displayReferenceLabel(reference: ComposerReference, all: readonly ComposerReference[]) {
  if (reference.kind !== "file") return reference.label;
  const duplicates = all.filter((item) => item.kind === "file" && item.label === reference.label).length > 1;
  if (!duplicates) return reference.label;
  const parts = reference.path.split("/");
  return parts.length >= 2 ? parts.slice(-2).join("/") : reference.path;
}

export function ComposerReferenceChips({ references, onRemove }: {
  references: readonly ComposerReference[];
  onRemove: (id: string) => void;
}) {
  const { t } = useI18n();
  if (!references.length) return null;
  return (
    <div className="agents-composer-reference-list" role="group" aria-label={t("agentsWorkspace.references.selected")}>
      {references.map(reference => {
        const displayLabel = displayReferenceLabel(reference, references);
        return (
          <button key={reference.id} type="button" className="agents-composer-reference" onClick={() => onRemove(reference.id)}
            aria-label={t("agentsWorkspace.references.remove", { name: displayLabel })}
            title={reference.kind === "file" ? reference.path : reference.label}>
            <ActionIcon name={referenceIcons[reference.kind]} />
            <span>{displayLabel}</span>
            <ActionIcon name="close" />
          </button>
        );
      })}
    </div>
  );
}
