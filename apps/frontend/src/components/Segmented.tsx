import { isKeyboardComposing } from "./keyboard-composition";
import type { MouseEvent as ReactMouseEvent } from "react";
import { ActionIcon, type ActionIconName } from "./ActionIcon";
import type { NavigationReorderProps } from "./use-navigation-reorder";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: ActionIconName;
  disabled?: boolean;
  /** Native tooltip, typically the reason a segment is disabled. */
  title?: string;
  ariaKeyShortcuts?: string;
  shortcutBadge?: string;
}

interface SegmentedProps<T extends string> {
  /** Names the group for assistive technology, e.g. "View mode". */
  label: string;
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (value: T) => void;
  /** Extra class on the container, for per-instance sizing. */
  className?: string;
  /** Shows floating keycap shortcut badges (e.g. when holding Command/Ctrl). */
  showShortcutBadges?: boolean;
  reorderProps?: NavigationReorderProps;
  onOptionContextMenu?: (option: SegmentedOption<T>, event: ReactMouseEvent<HTMLButtonElement>) => void;
}

/**
 * One-of-N control drawn as a row of segments with the active one filled.
 *
 * Shared so the top bar and the inspector read as the same control rather than
 * two look-alikes: the inspector's segments are the next thing to use it.
 */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  className,
  showShortcutBadges = false,
  reorderProps,
  onOptionContextMenu,
}: SegmentedProps<T>) {
  const enabled = options.filter((option) => !option.disabled);
  const focusValue = enabled.some((option) => option.value === value) ? value : enabled[0]?.value;
  return (
    <div
      role="group"
      aria-label={label}
      className={["segmented", className].filter(Boolean).join(" ")}
      {...reorderProps}
    >
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          className={option.value === value ? "active" : ""}
          aria-pressed={option.value === value}
          disabled={option.disabled}
          tabIndex={option.value === focusValue ? 0 : -1}
          title={option.title}
          data-navigation-item={reorderProps ? option.value : undefined}
          aria-keyshortcuts={option.ariaKeyShortcuts}
          onClick={() => onChange(option.value)}
          onContextMenu={onOptionContextMenu ? (event) => onOptionContextMenu(option, event) : undefined}
          onKeyDown={(event) => {
            if (event.defaultPrevented || isKeyboardComposing(event.nativeEvent)) return;
            const { key } = event;
            if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
            const group = event.currentTarget.parentElement;
            if (!group) return;
            event.preventDefault();
            const buttons = [...group.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
            const index = buttons.indexOf(event.currentTarget);
            const direction = getComputedStyle(group).direction === "rtl" ? -1 : 1;
            const step = key === "ArrowRight" ? direction : -direction;
            const next = key === "Home" ? 0 : key === "End" ? buttons.length - 1 : (index + step + buttons.length) % buttons.length;
            buttons[next]?.focus();
            if (next !== index) onChange(enabled[next].value);
          }}
        >
          {option.icon && <ActionIcon name={option.icon} />}
          {option.label}
          {showShortcutBadges && option.shortcutBadge && !option.disabled && (
            <kbd className="segmented-shortcut-badge" aria-hidden="true">
              {option.shortcutBadge}
            </kbd>
          )}
        </button>
      ))}
    </div>
  );
}
