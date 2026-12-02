import { useLayoutEffect, useRef, type ReactNode } from "react";

const FOCUSABLE_SELECTOR =
  'button, input, select, textarea, a[href], summary, [contenteditable="true"], [tabindex]';
const HAS_NATIVE_MODAL =
  typeof HTMLDialogElement !== "undefined"
  && typeof HTMLDialogElement.prototype.showModal === "function";

/**
 * Top-layer dialog using native `<dialog>.showModal()` with Escape isolation,
 * focus trapping, and focus restoration (plus DOM-only fallback for jsdom tests).
 */
export function ModalSurface({
  children,
  label,
  labelledBy,
  describedBy,
  onDismiss,
}: {
  children: ReactNode;
  label?: string;
  labelledBy?: string;
  describedBy?: string;
  onDismiss: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = document.activeElement;
    if (HAS_NATIVE_MODAL) dialog.showModal();
    const initial = dialog.querySelector<HTMLElement>("[data-modal-focus]:not(:disabled)");
    if (initial) initial.focus({ preventScroll: true });
    else if (!HAS_NATIVE_MODAL) dialog.focus({ preventScroll: true });
    return () => {
      const restore = dialog.contains(document.activeElement) || document.activeElement === document.body;
      if (HAS_NATIVE_MODAL) dialog.close();
      if (restore && previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className="ds-modal-root"
      open={HAS_NATIVE_MODAL ? undefined : true}
      tabIndex={HAS_NATIVE_MODAL ? undefined : -1}
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-modal="true"
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onDismiss();
        } else if (!HAS_NATIVE_MODAL && event.key === "Tab") {
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
            .filter(
              (element) =>
                element.tabIndex >= 0
                && !element.matches(":disabled")
                && !element.closest("[hidden], [inert]"),
            );
          const index = controls.indexOf(document.activeElement as HTMLElement);
          const next = event.shiftKey
            ? (index <= 0 ? controls.at(-1) : undefined)
            : (index < 0 || index === controls.length - 1 ? controls[0] : undefined);
          if (next) {
            event.preventDefault();
            next.focus();
          }
        }
      }}
    >
      {children}
    </dialog>
  );
}
