import { useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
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
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pressDragging, setPressDragging] = useState(false);
  const [dragHoveredAction, setDragHoveredAction] = useState<string | null>(null);
  const cancelPressDragRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | undefined>(undefined);
  const latestRef = useRef({ items, onSelect, onRestore, onRestoreAll });

  useLayoutEffect(() => {
    latestRef.current = { items, onSelect, onRestore, onRestoreAll };
  });

  const isPopoverOpen = open && items.length > 0 && !dragState.dragging;
  const activeStashed = items.find((item) => item.value === activeValue);

  useEffect(() => () => {
    cancelPressDragRef.current?.();
    if (suppressClickTimerRef.current !== undefined) {
      window.clearTimeout(suppressClickTimerRef.current);
    }
  }, []);

  useEffect(() => {
    if (items.length === 0 || dragState.dragging) {
      cancelPressDragRef.current?.();
    }
  }, [items.length, dragState.dragging]);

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
        cancelPressDragRef.current?.();
        setOpen(false);
        dropTargetRef.current?.focus();
      }
    };
    const onBlur = () => {
      cancelPressDragRef.current?.();
      setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [isPopoverOpen, dropTargetRef]);

  const executeStashAction = (actionKey: string, closeOnPin = false) => {
    const { items: currentItems, onSelect: select, onRestore: restore, onRestoreAll: restoreAll } = latestRef.current;
    if (actionKey === "restore-all") {
      setOpen(false);
      restoreAll();
      return true;
    }
    if (actionKey.startsWith("open:")) {
      const value = actionKey.slice("open:".length);
      const target = currentItems.find((item) => item.value === value);
      if (!target) return false;
      setOpen(false);
      select(target.value);
      return true;
    }
    if (actionKey.startsWith("pin:")) {
      const value = actionKey.slice("pin:".length);
      const target = currentItems.find((item) => item.value === value);
      if (!target) return false;
      if (closeOnPin || currentItems.length <= 1) setOpen(false);
      restore(target.value, target.label);
      return true;
    }
    return false;
  };

  const resolveHitElement = (event: PointerEvent): Element | null => {
    if (
      typeof document.elementFromPoint === "function"
      && (event.clientX !== 0 || event.clientY !== 0)
    ) {
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      if (hit) return hit;
    }
    return event.target instanceof Element ? event.target : null;
  };

  const hitActionKey = (event: PointerEvent): string | null => {
    const popover = popoverRef.current;
    if (!popover) return null;
    const hit = resolveHitElement(event);
    const button = hit?.closest<HTMLButtonElement>("[data-stash-action]");
    if (!button || !popover.contains(button)) return null;
    return button.dataset.stashAction ?? null;
  };

  const isOverTrigger = (event: PointerEvent): boolean => {
    const trigger = dropTargetRef.current;
    if (!trigger) return false;
    const hit = resolveHitElement(event);
    if (hit && trigger.contains(hit)) return true;
    if (event.clientX !== 0 || event.clientY !== 0) {
      const rect = trigger.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        return event.clientX >= rect.left && event.clientX <= rect.right
          && event.clientY >= rect.top && event.clientY <= rect.bottom;
      }
    }
    return false;
  };

  const handleTriggerPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || event.isPrimary === false || event.ctrlKey) return;
    if (items.length === 0 || dragState.dragging) return;
    // If popover is already open, let normal click toggle it closed cleanly.
    if (isPopoverOpen) return;

    cancelPressDragRef.current?.();
    if (suppressClickTimerRef.current !== undefined) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = undefined;
    }

    const activePointerId = event.pointerId;
    let movedOffTrigger = false;
    let lastHovered: string | null = null;

    suppressClickRef.current = true;
    setOpen(true);
    setPressDragging(true);
    setDragHoveredAction(null);

    const scheduleSuppressReset = () => {
      if (suppressClickTimerRef.current !== undefined) {
        window.clearTimeout(suppressClickTimerRef.current);
      }
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressClickRef.current = false;
        suppressClickTimerRef.current = undefined;
      }, 0);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
      cancelPressDragRef.current = null;
      setPressDragging(false);
      setDragHoveredAction(null);
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== activePointerId) return;
      const actionKey = hitActionKey(moveEvent);
      if (actionKey !== lastHovered) {
        lastHovered = actionKey;
        setDragHoveredAction(actionKey);
      }
      if (actionKey !== null || !isOverTrigger(moveEvent)) {
        movedOffTrigger = true;
      }
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== activePointerId) return;
      const finalAction = hitActionKey(upEvent) ?? (upEvent.clientX === 0 && upEvent.clientY === 0 ? lastHovered : null);
      const releasedOnTrigger = isOverTrigger(upEvent);
      cleanup();
      scheduleSuppressReset();

      if (finalAction) {
        executeStashAction(finalAction, true);
        return;
      }
      if (movedOffTrigger && !releasedOnTrigger) {
        setOpen(false);
      }
    };

    const onPointerCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== activePointerId) return;
      cleanup();
      scheduleSuppressReset();
      setOpen(false);
    };

    cancelPressDragRef.current = () => {
      cleanup();
      scheduleSuppressReset();
    };

    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
  };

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
        onPointerDown={handleTriggerPointerDown}
        onDragStart={(event) => event.preventDefault()}
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
          }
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
          ref={popoverRef}
          id={popoverId}
          className="topbar-mode-stash-popover"
          role="dialog"
          aria-label={t("navigation.stashMenuLabel")}
          data-press-dragging={pressDragging ? "true" : undefined}
          onDragStart={(event) => event.preventDefault()}
        >
          <ul className="topbar-mode-stash-list">
            {items.map((item) => {
              const isCurrent = item.value === activeValue;
              const openKey = `open:${item.value}`;
              const pinKey = `pin:${item.value}`;
              return (
                <li key={item.value} className="topbar-mode-stash-row">
                  <button
                    type="button"
                    className={`topbar-mode-stash-open${isCurrent ? " is-active" : ""}`}
                    aria-current={isCurrent ? "page" : undefined}
                    data-stash-action={openKey}
                    data-drag-hover={dragHoveredAction === openKey ? "true" : undefined}
                    onClick={() => executeStashAction(openKey)}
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
                    data-stash-action={pinKey}
                    data-drag-hover={dragHoveredAction === pinKey ? "true" : undefined}
                    onClick={() => executeStashAction(pinKey)}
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
              data-stash-action="restore-all"
              data-drag-hover={dragHoveredAction === "restore-all" ? "true" : undefined}
              onClick={() => executeStashAction("restore-all")}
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
