import { recordAdaptation, textMatchTier, useAdaptation, type AdaptationScope } from "../platform/local-adaptation";
import { useI18n } from "../i18n";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ModalSurface } from "../design-system/ModalSurface";
import { ActionIcon, type ActionIconName } from "./ActionIcon";
import { formatCommandShortcut } from "./command-shortcuts";
import { revealListItem } from "./popup-layout";
import { usePopupPointerFocus } from "./use-popup-pointer-focus";

const commandScope: AdaptationScope = { type: "commands" };
const groups = ["view", "structure", "settings"] as const;

export interface AppCommand<Id extends string = string> {
  id: Id;
  label: string;
  keywords: string;
  group: typeof groups[number];
  icon: ActionIconName;
  available?: boolean;
  shortcut?: string;
}

export function CommandPalette<Id extends string>({ commands, onClose, onRun }: { commands: AppCommand<Id>[]; onClose: () => void; onRun: (id: Id) => void }) {
  const { t } = useI18n();

  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  usePopupPointerFocus(true, input, results);
  const pointerSelection = useRef(false);
  const { enabled, scores, signals } = useAdaptation(commandScope, "command");
  const sections = useMemo(() => {
    const available = commands.filter((command) => command.available !== false);
    const needle = query.trim().toLowerCase();
    if (needle) {
      const terms = needle.split(/\s+/);
      const ranked = available.flatMap((command) => {
        const label = command.label.toLowerCase();
        const keywords = command.keywords.toLowerCase();
        if (!terms.every((term) => `${label} ${keywords}`.includes(term))) return [];
        return [{ command, tier: textMatchTier(needle, [label, command.id, ...keywords.split(/\s+/)]) }];
      }).sort((a, b) => a.tier - b.tier || (scores.get(b.command.id) ?? 0) - (scores.get(a.command.id) ?? 0));
      return ranked.length ? [{ group: "results" as const, commands: ranked.map(({ command }) => command) }] : [];
    }
    const recentIds = [...signals].sort((a, b) => b.lastUsedMs - a.lastUsedMs || b.score - a.score).map(({ key }) => key);
    const recent = recentIds.flatMap((id) => available.filter((command) => command.id === id)).slice(0, 3).map((command) => ({ ...command }));
    return [
      { group: "recent" as const, commands: recent },
      ...groups.map((group) => ({ group, commands: available.filter((command) => command.group === group) })),
    ].filter((section) => section.commands.length);
  }, [commands, query, scores, signals]);
  const filtered = sections.flatMap((section) => section.commands);
  const selected = filtered[Math.min(index, filtered.length - 1)];
  const selectedGroup = sections.find((section) => section.commands.includes(selected))?.group;
  const selectedId = selected && `${listId}-${selectedGroup}-${selected.id}`;
  useLayoutEffect(() => {
    if (selectedId && !pointerSelection.current) revealListItem(results.current, document.getElementById(selectedId));
  }, [query, selectedId]);

  function activate(command: AppCommand<Id>) {
    if (enabled) recordAdaptation(commandScope, "command", command.id);
    onClose();
    onRun(command.id);
  }

  return (
    <ModalSurface label={t("navigation.commandPalette")} onDismiss={onClose}>
    <div className="command-palette-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="command-palette ds-surface">
        <div className="command-search">
          <ActionIcon name="search" />
          <input ref={input} data-modal-focus type="search" role="combobox" aria-label={t("navigation.findACommand")}
            value={query} aria-autocomplete="list" autoComplete="off"
            aria-expanded={filtered.length > 0} aria-controls={filtered.length ? listId : undefined} aria-activedescendant={selectedId}
            onChange={(event) => { pointerSelection.current = false; setQuery(event.target.value); setIndex(0); }} placeholder={t("navigation.typeACommand")} onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || !filtered.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              pointerSelection.current = false;
              const step = event.key === "ArrowDown" ? 1 : -1;
              setIndex((previous) => (Math.min(previous, filtered.length - 1) + step + filtered.length) % filtered.length);
            } else if (event.key === "Home" || event.key === "End") {
              if (query) return;
              event.preventDefault();
              pointerSelection.current = false;
              setIndex(event.key === "Home" ? 0 : filtered.length - 1);
            } else if (event.key === "Enter" && selected) {
              event.preventDefault();
              if (!event.repeat) activate(selected);
            }
          }} />
          <button type="button" className="command-close" aria-label={t("commands.closePalette")} onClick={onClose}>
            <ActionIcon name="close" />
          </button>
        </div>
        <div ref={results} className="command-results" id={listId} role={filtered.length ? "listbox" : "status"} aria-label={t("navigation.commandPalette")}>
          {sections.map(({ group, commands: sectionCommands }) => {
            const groupId = `${listId}-${group}`;
            return <div className="command-group" role={group === "results" ? "presentation" : "group"} aria-labelledby={group === "results" ? undefined : groupId} key={group}>
              {group !== "results" && <div className="command-group-title" id={groupId}>{t(`commands.group.${group}`)}</div>}
              {sectionCommands.map((command) => {
                const id = `${listId}-${group}-${command.id}`;
                return <button type="button" role="option" tabIndex={-1} id={id} aria-label={command.label}
                  aria-describedby={command.shortcut ? `${id}-shortcut` : undefined} aria-selected={command === selected}
                  key={command.id} onPointerMove={() => { pointerSelection.current = true; setIndex(filtered.indexOf(command)); }}
                  onMouseDown={(event) => event.preventDefault()} onClick={() => activate(command)}>
                  <ActionIcon name={command.icon} /><span>{command.label}</span>
                  {command.shortcut ? <kbd id={`${id}-shortcut`}>{formatCommandShortcut(command.shortcut)}</kbd> : null}
                </button>;
              })}
            </div>;
          })}
          {!filtered.length ? <p>{t("navigation.noMatchingCommands")}</p> : null}
        </div>
        <footer className="command-hints" aria-hidden="true">
          {filtered.length ? <><span><kbd>↑ ↓</kbd>{t("commands.move")}</span><span><kbd>{formatCommandShortcut("Enter")}</kbd>{t("commands.run")}</span></> : null}
          <span><kbd>{formatCommandShortcut("Escape")}</kbd>{t("commands.close")}</span>
        </footer>
      </section>
    </div>
    </ModalSurface>
  );
}
