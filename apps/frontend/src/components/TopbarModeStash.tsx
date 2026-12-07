import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useI18n } from "../i18n";
import { ActionIcon, type ActionIconName } from "./ActionIcon";
import { focusMenuItem, handleMenuNavigation, placeViewportMenu } from "./popup-layout";
import "./topbar-mode-stash.css";

export interface TopbarStashItem<T extends string = string> {
  value: T;
  label: string;
  icon: ActionIconName;
}

export interface TopbarStashDragState {
  dragging: boolean;
  sourceId?: string;
  overTarget: boolean;
}

interface TopbarModeStashProps<T extends string> {
  items: readonly TopbarStashItem<T>[];
  activeValue: string;
  dragState: TopbarStashDragState;
  dropTargetRef: RefObject<HTMLButtonElement | null>;
  onSelect: (value: T) => void;
  onRestore: (value: T, label: string) => void;
  onRestoreAll: () => void;
}

function TopbarModeStashInner<T extends string>({
  items,
  activeValue,
  dragState,
  dropTargetRef,
  onSelect,
  onRestore,
  onRestoreAll,
}: TopbarModeStashProps<T>) {
  const { t } = useI18n();
  const popoverId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const isPopoverOpen = open && items.length > 0 && !dragState.dragging;
  const activeStashed = items.find((item) => item.value === activeValue);

  useEffect(() => {
    if (!isPopoverOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapperRef.current && event.target instanceof Node && !wrapperRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        dropTargetRef.current?.focus();
      }
    };
    const onBlur = () => setOpen(false);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [isPopoverOpen, dropTargetRef]);

  const dropOnly = items.length === 0 && dragState.dragging;
  const triggerLabel = dropOnly
    ? t("navigation.stashDropHint")
    : activeStashed
      ? t("navigation.stashActiveTrigger", { name: activeStashed.label, count: items.length })
      : t("navigation.stashTrigger", { count: items.length });

  return (
    <div ref={wrapperRef} className="topbar-mode-stash">
      <button
        ref={dropTargetRef}
        type="button"
        className="topbar-mode-stash-trigger"
        aria-label={triggerLabel}
        aria-haspopup={items.length > 0 ? "dialog" : undefined}
        aria-expanded={items.length > 0 ? isPopoverOpen : undefined}
        aria-controls={isPopoverOpen ? popoverId : undefined}
        title={triggerLabel}
        data-drop-zone={dragState.dragging ? "true" : undefined}
        data-drop-active={dragState.dragging && dragState.overTarget ? "true" : undefined}
        data-drop-only={dropOnly ? "true" : undefined}
        data-active={activeStashed && !dragState.dragging ? "true" : undefined}
        onClick={() => {
          if (items.length === 0 || dragState.dragging) return;
          setOpen((current) => !current);
        }}
      >
        <ActionIcon name="grid" className="topbar-mode-stash-icon" />
        {activeStashed && !dragState.dragging ? (
          <>
            <span className="topbar-mode-stash-active-label">{activeStashed.label}</span>
            <ActionIcon name="chevronDown" className="topbar-mode-stash-chevron" />
          </>
        ) : items.length > 0 ? (
          <span className="topbar-mode-stash-count" aria-hidden="true">{items.length}</span>
        ) : null}
      </button>

      {isPopoverOpen && (
        <div
          id={popoverId}
          className="topbar-mode-stash-popover"
          role="dialog"
          aria-label={t("navigation.stashMenuLabel")}
        >
          <p className="topbar-mode-stash-heading">{t("navigation.stashMenuTitle")}</p>
          <ul className="topbar-mode-stash-list">
            {items.map((item) => {
              const isCurrent = item.value === activeValue;
              return (
                <li key={item.value} className="topbar-mode-stash-row">
                  <button
                    type="button"
                    className={`topbar-mode-stash-open${isCurrent ? " is-active" : ""}`}
                    aria-current={isCurrent ? "page" : undefined}
                    onClick={() => {
                      setOpen(false);
                      onSelect(item.value);
                    }}
                  >
                    <ActionIcon name={item.icon} className="topbar-mode-stash-item-icon" />
                    <span className="topbar-mode-stash-item-label">{item.label}</span>
                    {isCurrent && <ActionIcon name="check" className="topbar-mode-stash-item-check" />}
                  </button>
                  <button
                    type="button"
                    className="topbar-mode-stash-pin"
                    aria-label={t("navigation.stashMoveToBar", { name: item.label })}
                    title={t("navigation.stashMoveToBar", { name: item.label })}
                    onClick={() => {
                      if (items.length <= 1) setOpen(false);
                      onRestore(item.value, item.label);
                    }}
                  >
                    <ActionIcon name="pin" />
                    <span>{t("navigation.stashPinShort")}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="topbar-mode-stash-footer">
            <button
              type="button"
              className="topbar-mode-stash-restore-all"
              onClick={() => {
                setOpen(false);
                onRestoreAll();
              }}
            >
              <ActionIcon name="reset" />
              <span>{t("navigation.stashRestoreAll")}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function TopbarModeStash<T extends string>(props: TopbarModeStashProps<T>) {
  if (props.items.length === 0 && !props.dragState.dragging) {
    return null;
  }
  return <TopbarModeStashInner {...props} />;
}

export interface TopbarModeContextMenuState<T extends string = string> {
  value: T;
  label: string;
  x: number;
  y: number;
}

export function TopbarModeContextMenu<T extends string>({
  menu,
  canStash,
  stashedCount,
  onStash,
  onRestoreAll,
  onClose,
}: {
  menu: TopbarModeContextMenuState<T> | null;
  canStash: boolean;
  stashedCount: number;
  onStash: (value: T, label: string) => void;
  onRestoreAll: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!menu || !element) return;
    placeViewportMenu(element, { x: menu.x, y: menu.y, inset: 8 });
    const firstItem = element.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
    focusMenuItem(element, firstItem ?? element);
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current && event.target instanceof Node && !menuRef.current.contains(event.target)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onClose);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  return (
    <div
      ref={menuRef}
      className="schema-object-menu ds-menu-surface topbar-mode-context-menu"
      role="menu"
      tabIndex={-1}
      aria-label={t("navigation.stashContextMenuLabel", { name: menu.label })}
      onKeyDown={handleMenuNavigation}
    >
      <p>{menu.label}</p>
      <button
        type="button"
        role="menuitem"
        disabled={!canStash}
        onClick={() => {
          onClose();
          onStash(menu.value, menu.label);
        }}
      >
        <ActionIcon name="grid" />
        <span>{t("navigation.stashMoveToDrawer")}</span>
      </button>
      {stashedCount > 0 && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            onRestoreAll();
          }}
        >
          <ActionIcon name="reset" />
          <span>{t("navigation.stashRestoreAll")}</span>
        </button>
      )}
    </div>
  );
}
