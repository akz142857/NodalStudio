import type { HTMLAttributes, Ref } from "react";
import { dialogCorners } from "./dialog-geometry";

type Props = Pick<HTMLAttributes<HTMLElement>,
  "onDoubleClick" | "onPointerDown" | "onPointerMove" | "onPointerUp" | "onPointerCancel" | "onLostPointerCapture" | "onKeyDown"
> & {
  ref?: Ref<HTMLButtonElement>;
  label: string;
  hint: string;
};

// One keyboard stop retains the existing lower-left arrow key behavior.
export function ResizeCorners({ ref, label, hint, onKeyDown, ...events }: Props) {
  return dialogCorners.map(corner => {
    const props = { className: "ds-resize-grip", "data-resize-corner": corner, title: hint, ...events };
    return corner === "sw"
      ? <button key={corner} {...props} ref={ref} type="button" aria-label={label} aria-description={hint} onKeyDown={onKeyDown} />
      : <span key={corner} {...props} aria-hidden="true" />;
  });
}
