import { useLayoutEffect, useRef, type RefObject } from "react";

/** A scrollbar drag may temporarily move focus away from the search field. */
export function usePopupPointerFocus(visible: boolean, inputRef: RefObject<HTMLElement | null>, popupRef: RefObject<HTMLElement | null>) {
  const pointerInPopup = useRef(false);
  useLayoutEffect(() => {
    const input = inputRef.current;
    const popup = popupRef.current;
    if (!visible || !input || !popup) return;
    const pointerDown = (event: PointerEvent) => {
      pointerInPopup.current = event.button === 0 && event.target instanceof Node && popup.contains(event.target);
    };
    const endPointer = () => {
      if (!pointerInPopup.current) return;
      pointerInPopup.current = false;
      const focused = document.activeElement;
      if (focused === document.body || focused === popup || focused === input.closest("dialog[open]")) {
        input.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", pointerDown, true);
    window.addEventListener("pointerup", endPointer, true);
    window.addEventListener("pointercancel", endPointer, true);
    return () => {
      pointerInPopup.current = false;
      document.removeEventListener("pointerdown", pointerDown, true);
      window.removeEventListener("pointerup", endPointer, true);
      window.removeEventListener("pointercancel", endPointer, true);
    };
  }, [inputRef, popupRef, visible]);
  return pointerInPopup;
}
