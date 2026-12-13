import { useEffect, useEffectEvent, type KeyboardEvent } from "react";
import { DOUBLE_TAP_MAX_HOLD_MS, DOUBLE_TAP_MAX_INTERVAL_MS, isRightShiftKeyEvent } from "../command-shortcuts";
import { isKeyboardComposing } from "../keyboard-composition";

export function parseFileTarget(query: string) {
  const input = query.trim();
  const match = /^(.*?):([1-9]\d{0,8})(?::([1-9]\d{0,8}))?$/.exec(input);
  return { name: match?.[1] ?? input, line: match ? Number(match[2]) : undefined, column: Number(match?.[3] ?? 1) };
}

export function navigateFileResults(
  event: KeyboardEvent<HTMLInputElement>,
  count: number,
  selected: number,
  select: (index: number) => void,
  open: () => void,
) {
  if (!count || event.defaultPrevented || isKeyboardComposing(event.nativeEvent)) return;
  switch (event.key) {
    case "ArrowDown":
      select((selected + 1) % count);
      break;
    case "ArrowUp":
      select((selected + count - 1) % count);
      break;
    case "Enter":
      open();
      break;
    default:
      return;
  }
  event.preventDefault();
}

export function useContentSearchShortcut(visible: boolean, onOpen: () => void) {
  const openContentQuickOpen = useEffectEvent(onOpen);
  useEffect(() => {
    if (!visible) return;
    let pressedAt: number | undefined;
    let lastTapAt: number | undefined;
    const reset = () => {
      pressedAt = undefined;
      lastTapAt = undefined;
    };
    const handleRightShiftTap = (event: globalThis.KeyboardEvent) => {
      if (
        !isRightShiftKeyEvent(event) ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isKeyboardComposing(event)
      ) {
        reset();
        return;
      }
      if (event.type === "keydown") {
        if (!event.repeat && event.shiftKey) pressedAt = event.timeStamp;
        return;
      }
      if (pressedAt === undefined || event.shiftKey || event.timeStamp - pressedAt > DOUBLE_TAP_MAX_HOLD_MS) {
        reset();
        return;
      }
      pressedAt = undefined;
      if (lastTapAt !== undefined && event.timeStamp - lastTapAt <= DOUBLE_TAP_MAX_INTERVAL_MS) {
        reset();
        openContentQuickOpen();
      } else {
        lastTapAt = event.timeStamp;
      }
    };
    window.addEventListener("keydown", handleRightShiftTap, true);
    window.addEventListener("keyup", handleRightShiftTap, true);
    window.addEventListener("pointerdown", reset, true);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("keydown", handleRightShiftTap, true);
      window.removeEventListener("keyup", handleRightShiftTap, true);
      window.removeEventListener("pointerdown", reset, true);
      window.removeEventListener("blur", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, [visible]);
}
