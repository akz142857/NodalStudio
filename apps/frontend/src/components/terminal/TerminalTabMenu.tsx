import { isKeyboardComposing } from "../keyboard-composition";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { formatCommandShortcut, usesAppleKeyboard } from "../command-shortcuts";
import { anchorMoved, appUiScale, focusMenuItem, placeViewportMenu } from "../popup-layout";
import {
  TERMINAL_TAB_COLORS,
  type SplitSide,
  type TerminalTabColor,
  type TerminalTabModel,
} from "./terminal-types";

export interface TerminalTabMenuProps {
  x: number;
  y: number;
  origin: HTMLElement;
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

export function TerminalTabMenu({
  x,
  y,
  origin,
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
  const originBounds = useRef<DOMRect>(undefined);
  const splitBounds = useRef<DOMRect>(undefined);
  const closeSubTimer = useRef<number | undefined>(undefined);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const [splitSubOpen, setSplitSubOpen] = useState(false);

  useLayoutEffect(() => {
    const menu = rootRef.current;
    if (!menu) return;
    originBounds.current = origin.getBoundingClientRect();
    placeViewportMenu(menu, { x, y, inset: 8 });
    const first = menu.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    focusMenuItem(menu, first ?? menu);
  }, [origin, x, y]);

  useLayoutEffect(() => {
    if (!splitSubOpen || !subRef.current || !rootRef.current || !splitTriggerRef.current) return;
    const sub = subRef.current;
    const parentRect = rootRef.current.getBoundingClientRect();
    const triggerRect = splitTriggerRef.current.getBoundingClientRect();
    splitBounds.current = triggerRect;
    const subRect = sub.getBoundingClientRect();
    const scale = appUiScale();
    const spaceRight = window.innerWidth - parentRect.right;
    const spaceLeft = parentRect.left;
    const openLeft = spaceRight < subRect.width + 8 * scale && spaceLeft > spaceRight;
    const x = openLeft ? parentRect.left + scale : parentRect.right - scale;
    placeViewportMenu(sub, { x, y: triggerRect.top - 4 * scale, alignRight: openLeft, inset: 8 }, scale);
  }, [splitSubOpen]);

  useEffect(() => () => window.clearTimeout(closeSubTimer.current), []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (rootRef.current?.contains(target) || subRef.current?.contains(target)) return;
      onDismiss(false);
    };
    const onWindowDismiss = () => onDismiss(false);
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && (rootRef.current?.contains(target) || subRef.current?.contains(target))) {
        const trigger = splitTriggerRef.current;
        if (target === rootRef.current && trigger && splitBounds.current && anchorMoved(trigger, splitBounds.current)) {
          if (subRef.current?.contains(document.activeElement)) rootRef.current?.focus({ preventScroll: true });
          setSplitSubOpen(false);
        }
      } else if (originBounds.current && anchorMoved(origin, originBounds.current)) onDismiss(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("resize", onWindowDismiss);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("resize", onWindowDismiss);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [onDismiss, origin]);

  function openSubmenu() {
    window.clearTimeout(closeSubTimer.current);
    setSplitSubOpen(true);
  }

  function scheduleCloseSubmenu() {
    window.clearTimeout(closeSubTimer.current);
    closeSubTimer.current = window.setTimeout(() => setSplitSubOpen(false), 140);
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || isKeyboardComposing(event.nativeEvent)) return;
    if (event.key === "Tab") {
      onDismiss(true);
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (splitSubOpen) {
        setSplitSubOpen(false);
        focusMenuItem(rootRef.current, splitTriggerRef.current ?? undefined);
      } else {
        onDismiss(true);
      }
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled), [role="radio"]:not(:disabled)'),
    );
    if (!items.length) return;
    const active = document.activeElement as HTMLButtonElement | null;
    const index = active ? items.indexOf(active) : -1;
    if (active?.getAttribute("role") === "radio" && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      const radios = items.filter((item) => item.getAttribute("role") === "radio");
      const radioIndex = radios.indexOf(active);
      if (radioIndex >= 0 && radios.length > 1) {
        event.preventDefault();
        const nextRadio = radios[(radioIndex + (event.key === "ArrowRight" ? 1 : -1) + radios.length) % radios.length];
        focusMenuItem(event.currentTarget, nextRadio);
        event.stopPropagation();
        return;
      }
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      focusMenuItem(event.currentTarget, event.key === "Home" ? items[0] : items.at(-1));
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = index < 0 ? (step === 1 ? 0 : items.length - 1) : (index + step + items.length) % items.length;
      focusMenuItem(event.currentTarget, items[next]);
    } else if (event.key === "ArrowRight" && document.activeElement === splitTriggerRef.current) {
      event.preventDefault();
      setSplitSubOpen(true);
      requestAnimationFrame(() => {
        const sub = subRef.current;
        if (sub) focusMenuItem(sub, sub.querySelector<HTMLButtonElement>('[role="menuitem"]') ?? undefined);
      });
    } else if (event.key === "ArrowLeft" && splitSubOpen && event.currentTarget === subRef.current) {
      event.preventDefault();
      setSplitSubOpen(false);
      focusMenuItem(rootRef.current, splitTriggerRef.current ?? undefined);
    } else return;
    event.stopPropagation();
  }

  const closeShortcut = formatCommandShortcut(apple ? "Mod+W" : "Ctrl+Shift+W", apple);
  const renameShortcut = formatCommandShortcut(apple ? "Mod+R" : "Ctrl+Shift+R", apple);
  const splitRightShortcut = formatCommandShortcut(apple ? "Mod+D" : "Ctrl+Shift+D", apple);
  const splitDownShortcut = formatCommandShortcut(apple ? "Mod+Shift+D" : "Ctrl+Shift+E", apple);

  function syncPointerFocus(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === "touch") return;
    const prev = lastPointerRef.current;
    if (prev && prev.x === event.clientX && prev.y === event.clientY) return;
    lastPointerRef.current = { x: event.clientX, y: event.clientY };
    if (event.currentTarget === rootRef.current && subRef.current?.contains(document.activeElement)) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== event.currentTarget && event.currentTarget.contains(active)) {
      event.currentTarget.focus({ preventScroll: true });
    }
  }

  return createPortal(
    <div className="terminal-menu-layer">
      <div
        ref={rootRef}
        className="terminal-context-menu ds-menu-surface"
        role="menu"
        tabIndex={-1}
        aria-label={t("terminal.menu.tabActions")}
        onPointerMove={syncPointerFocus}
        onKeyDown={handleMenuKeyDown}
      >
        {tab.kind === "terminal" && <><button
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

        <div className="terminal-menu-separator" role="separator" /></>}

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
          data-danger="true"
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
          className="terminal-context-menu ds-menu-surface terminal-context-submenu"
          role="menu"
          tabIndex={-1}
          aria-label={t("terminal.menu.splitTerminal")}
          onMouseEnter={openSubmenu}
          onMouseLeave={scheduleCloseSubmenu}
          onPointerMove={syncPointerFocus}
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
