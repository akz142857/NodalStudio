import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { formatCommandShortcut, usesAppleKeyboard } from "../command-shortcuts";
import {
  TERMINAL_TAB_COLORS,
  type SplitSide,
  type TerminalTabColor,
  type TerminalTabModel,
} from "./terminal-types";

export interface TerminalTabMenuProps {
  x: number;
  y: number;
  tab: TerminalTabModel;
  canCloseOthers: boolean;
  onSplit: (side: SplitSide) => void;
  onTogglePin: () => void;
  onCopyTabId: () => void;
  onClose: () => void;
  onCloseOthers: () => void;
  onChangeTitle: () => void;
  onSelectColor: (color: TerminalTabColor) => void;
  onDismiss: (restoreFocus: boolean) => void;
}

function clampPosition(menu: HTMLElement, x: number, y: number) {
  const rect = menu.getBoundingClientRect();
  const scale = menu.offsetWidth ? rect.width / menu.offsetWidth || 1 : 1;
  const maxX = Math.max(8, window.innerWidth / scale - menu.offsetWidth - 8);
  const maxY = Math.max(8, window.innerHeight / scale - menu.offsetHeight - 8);
  menu.style.left = `${Math.max(8, Math.min(x / scale, maxX))}px`;
  menu.style.top = `${Math.max(8, Math.min(y / scale, maxY))}px`;
}

export function TerminalTabMenu({
  x,
  y,
  tab,
  canCloseOthers,
  onSplit,
  onTogglePin,
  onCopyTabId,
  onClose,
  onCloseOthers,
  onChangeTitle,
  onSelectColor,
  onDismiss,
}: TerminalTabMenuProps) {
  const { t } = useI18n();
  const apple = usesAppleKeyboard();
  const rootRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const splitTriggerRef = useRef<HTMLButtonElement>(null);
  const closeSubTimer = useRef<number | undefined>(undefined);
  const [splitSubOpen, setSplitSubOpen] = useState(false);

  useLayoutEffect(() => {
    const menu = rootRef.current;
    if (!menu) return;
    clampPosition(menu, x, y);
    const first = menu.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    (first ?? menu).focus();
  }, [x, y]);

  useLayoutEffect(() => {
    if (!splitSubOpen || !subRef.current || !rootRef.current || !splitTriggerRef.current) return;
    const sub = subRef.current;
    const parentRect = rootRef.current.getBoundingClientRect();
    const triggerRect = splitTriggerRef.current.getBoundingClientRect();
    const subRect = sub.getBoundingClientRect();
    const openLeft = window.innerWidth - parentRect.right < subRect.width + 12 && parentRect.left > subRect.width + 12;
    const left = openLeft ? parentRect.left - subRect.width - 4 : parentRect.right + 4;
    clampPosition(sub, left, triggerRect.top - 4);
  }, [splitSubOpen]);

  useEffect(() => () => window.clearTimeout(closeSubTimer.current), []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (rootRef.current?.contains(target) || subRef.current?.contains(target)) return;
      onDismiss(false);
    };
    const onWindowDismiss = () => onDismiss(false);
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("resize", onWindowDismiss);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("resize", onWindowDismiss);
    };
  }, [onDismiss]);

  function openSubmenu() {
    window.clearTimeout(closeSubTimer.current);
    setSplitSubOpen(true);
  }

  function scheduleCloseSubmenu() {
    window.clearTimeout(closeSubTimer.current);
    closeSubTimer.current = window.setTimeout(() => setSplitSubOpen(false), 140);
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      if (splitSubOpen) {
        setSplitSubOpen(false);
        splitTriggerRef.current?.focus();
      } else {
        onDismiss(true);
      }
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    );
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(index + 1) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowRight" && document.activeElement === splitTriggerRef.current) {
      event.preventDefault();
      setSplitSubOpen(true);
      requestAnimationFrame(() => {
        subRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
      });
    } else if (event.key === "ArrowLeft" && splitSubOpen && event.currentTarget === subRef.current) {
      event.preventDefault();
      setSplitSubOpen(false);
      splitTriggerRef.current?.focus();
    }
  }

  const closeShortcut = formatCommandShortcut(apple ? "Mod+W" : "Ctrl+Shift+W", apple);
  const renameShortcut = formatCommandShortcut(apple ? "Mod+R" : "Ctrl+Shift+R", apple);
  const splitRightShortcut = formatCommandShortcut(apple ? "Mod+D" : "Ctrl+Shift+D", apple);
  const splitDownShortcut = formatCommandShortcut(apple ? "Mod+Shift+D" : "Ctrl+Shift+E", apple);

  return createPortal(
    <div className="terminal-menu-layer">
      <div
        ref={rootRef}
        className="terminal-context-menu"
        role="menu"
        tabIndex={-1}
        aria-label={t("terminal.menu.tabActions")}
        onKeyDown={handleMenuKeyDown}
      >
        <button
          ref={splitTriggerRef}
          type="button"
          className="terminal-menu-item"
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={splitSubOpen}
          onMouseEnter={openSubmenu}
          onMouseLeave={scheduleCloseSubmenu}
          onClick={() => setSplitSubOpen((open) => !open)}
        >
          <span className="terminal-menu-leading">
            <ActionIcon name="terminal" />
          </span>
          <span className="terminal-menu-label">{t("terminal.menu.splitTerminal")}</span>
          <span className="terminal-menu-trailing">
            <ActionIcon name="chevronRight" />
          </span>
        </button>

        <div className="terminal-menu-separator" role="separator" />

        <button
          type="button"
          className="terminal-menu-item"
          role="menuitem"
          onMouseEnter={scheduleCloseSubmenu}
          onClick={() => {
            onTogglePin();
            onDismiss(true);
          }}
        >
          <span className="terminal-menu-leading">
            <ActionIcon name="pin" />
          </span>
          <span className="terminal-menu-label">
            {t(tab.pinned ? "terminal.menu.unpinTab" : "terminal.menu.pinTab")}
          </span>
        </button>

        <button
          type="button"
          className="terminal-menu-item"
          role="menuitem"
          onMouseEnter={scheduleCloseSubmenu}
          onClick={() => {
            onCopyTabId();
            onDismiss(true);
          }}
        >
          <span className="terminal-menu-leading">
            <ActionIcon name="copy" />
          </span>
          <span className="terminal-menu-label">{t("terminal.menu.copyTabId")}</span>
        </button>

        <div className="terminal-menu-separator" role="separator" />

        <button
          type="button"
          className="terminal-menu-item"
          role="menuitem"
          onMouseEnter={scheduleCloseSubmenu}
          onClick={() => {
            onClose();
            onDismiss(false);
          }}
        >
          <span className="terminal-menu-leading">
            <ActionIcon name="close" />
          </span>
          <span className="terminal-menu-label">{t("terminal.menu.close")}</span>
          <kbd className="terminal-menu-shortcut" aria-hidden="true">{closeShortcut}</kbd>
        </button>

        <button
          type="button"
          className="terminal-menu-item"
          role="menuitem"
          disabled={!canCloseOthers}
          onMouseEnter={scheduleCloseSubmenu}
          onClick={() => {
            onCloseOthers();
            onDismiss(true);
          }}
        >
          <span className="terminal-menu-leading">
            <ActionIcon name="closeOthers" />
          </span>
          <span className="terminal-menu-label">{t("terminal.menu.closeOthers")}</span>
        </button>

        <div className="terminal-menu-separator" role="separator" />

        <button
          type="button"
          className="terminal-menu-item"
          role="menuitem"
          onMouseEnter={scheduleCloseSubmenu}
          onClick={() => {
            onChangeTitle();
            onDismiss(false);
          }}
        >
          <span className="terminal-menu-leading">
            <ActionIcon name="edit" />
          </span>
          <span className="terminal-menu-label">{t("terminal.menu.changeTitle")}</span>
          <kbd className="terminal-menu-shortcut" aria-hidden="true">{renameShortcut}</kbd>
        </button>

        <div className="terminal-menu-color-section">
          <div className="terminal-menu-color-heading">{t("terminal.menu.tabColor")}</div>
          <div
            className="terminal-color-swatches"
            role="radiogroup"
            aria-label={t("terminal.menu.tabColor")}
          >
            {TERMINAL_TAB_COLORS.map((color) => {
              const selected = tab.color === color;
              return (
                <button
                  key={color}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={t(`terminal.color.${color}`)}
                  title={t(`terminal.color.${color}`)}
                  className="terminal-color-swatch"
                  data-color={color}
                  data-selected={selected || undefined}
                  onClick={() => {
                    onSelectColor(color);
                    onDismiss(true);
                  }}
                />
              );
            })}
          </div>
        </div>
      </div>

      {splitSubOpen && (
        <div
          ref={subRef}
          className="terminal-context-menu terminal-context-submenu"
          role="menu"
          tabIndex={-1}
          aria-label={t("terminal.menu.splitTerminal")}
          onMouseEnter={openSubmenu}
          onMouseLeave={scheduleCloseSubmenu}
          onKeyDown={handleMenuKeyDown}
        >
          <button
            type="button"
            className="terminal-menu-item"
            role="menuitem"
            onClick={() => {
              onSplit("right");
              onDismiss(false);
            }}
          >
            <span className="terminal-menu-leading">
              <ActionIcon name="splitRight" />
            </span>
            <span className="terminal-menu-label">{t("terminal.menu.splitRight")}</span>
            <kbd className="terminal-menu-shortcut" aria-hidden="true">{splitRightShortcut}</kbd>
          </button>
          <button
            type="button"
            className="terminal-menu-item"
            role="menuitem"
            onClick={() => {
              onSplit("down");
              onDismiss(false);
            }}
          >
            <span className="terminal-menu-leading">
              <ActionIcon name="splitDown" />
            </span>
            <span className="terminal-menu-label">{t("terminal.menu.splitDown")}</span>
            <kbd className="terminal-menu-shortcut" aria-hidden="true">{splitDownShortcut}</kbd>
          </button>
          <button
            type="button"
            className="terminal-menu-item"
            role="menuitem"
            onClick={() => {
              onSplit("left");
              onDismiss(false);
            }}
          >
            <span className="terminal-menu-leading">
              <ActionIcon name="splitRight" />
            </span>
            <span className="terminal-menu-label">{t("terminal.menu.splitLeft")}</span>
          </button>
          <button
            type="button"
            className="terminal-menu-item"
            role="menuitem"
            onClick={() => {
              onSplit("up");
              onDismiss(false);
            }}
          >
            <span className="terminal-menu-leading">
              <ActionIcon name="splitDown" />
            </span>
            <span className="terminal-menu-label">{t("terminal.menu.splitUp")}</span>
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}
