import { DialogGrip } from "../../design-system/DialogGrip";
import { useEffect, useMemo, useRef, useState } from "react";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import {
  filterPaletteItems,
  type TerminalPaletteItem,
} from "./terminal-command-palette";

export interface TerminalCommandPaletteProps {
  items: TerminalPaletteItem[];
  onClose: () => void;
}

export function TerminalCommandPalette({ items, onClose }: TerminalCommandPaletteProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const results = useMemo(() => filterPaletteItems(items, query).slice(0, 40), [items, query]);
  const clampedIndex = results.length === 0 ? 0 : Math.min(selectedIndex, results.length - 1);

  const execute = (item: TerminalPaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  return (
    <ModalSurface label={t("terminal.palette.title")} onDismiss={onClose}>
      <div className="terminal-palette-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
        <div className="ds-surface terminal-palette">
          <div className="terminal-palette-input-row">
            <ActionIcon name="search" />
            <input
              ref={inputRef}
              type="text"
              className="terminal-palette-input"
              aria-label={t("terminal.palette.title")}
              placeholder={t("terminal.palette.placeholder")}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setSelectedIndex(0);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setSelectedIndex((prev) => (results.length > 0 ? (prev + 1) % results.length : 0));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setSelectedIndex((prev) => (results.length > 0 ? (prev - 1 + results.length) % results.length : 0));
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  execute(results[clampedIndex]?.item);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  onClose();
                }
              }}
            />
          </div>
          <div className="terminal-palette-hints">
            <span>{t("terminal.palette.prefixHint")}</span>
          </div>
          <div className="terminal-palette-list" role="listbox" aria-label={t("terminal.palette.title")}>
            {results.length === 0 ? (
              <div className="terminal-palette-empty">{t("terminal.findNoMatches")}</div>
            ) : (
              results.map(({ item }, idx) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={idx === clampedIndex}
                  className="terminal-palette-row"
                  data-selected={idx === clampedIndex || undefined}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => execute(item)}
                >
                  <ActionIcon name={item.icon} />
                  <span className="terminal-palette-row-body">
                    <strong>{item.title}</strong>
                    {item.subtitle && <span className="terminal-palette-subtitle">{item.subtitle}</span>}
                  </span>
                  <span className="terminal-palette-badge">{t(`terminal.palette.category.${item.category}`)}</span>
                  {item.shortcut && <kbd className="schema-menu-shortcut">{item.shortcut}</kbd>}
                </button>
              ))
            )}
          </div>
          <DialogGrip windowKey="terminal-palette" titleSelector=".terminal-palette-input-row" />
        </div>
      </div>
    </ModalSurface>
  );
}
