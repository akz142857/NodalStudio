export type DialogSize = { width: number; height: number };
export type DialogRect = DialogSize & { left: number; top: number };

const storageKey = (name: string) => "nodalstudio:dialog-size:v1:" + name;

export function readDialogSize(name: string): DialogSize | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey(name)) ?? "null");
    if (!value || typeof value !== "object" || !("width" in value) || !("height" in value)) return;
    if (typeof value.width === "number" && Number.isFinite(value.width) && value.width > 0 &&
        typeof value.height === "number" && Number.isFinite(value.height) && value.height > 0) {
      return { width: value.width, height: value.height };
    }
  } catch { /* Storage may be unavailable or contain an older, invalid value. */ }
}

export function saveDialogSize(name: string, size?: DialogSize) {
  try {
    if (size) {
      const width = Math.round(size.width);
      const height = Math.round(size.height);
      localStorage.setItem(storageKey(name), JSON.stringify({ width, height }));
    } else localStorage.removeItem(storageKey(name));
    return true;
  } catch {
    return false;
  }
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(n)));

export function fitDialog(size: DialogSize & Partial<Pick<DialogRect, "left" | "top">>, bounds: DialogSize, min: DialogSize): DialogRect {
  const width = clamp(size.width, min.width, bounds.width);
  const height = clamp(size.height, min.height, bounds.height);
  return {
    width, height,
    left: clamp(size.left ?? (bounds.width - width) / 2, 0, bounds.width - width),
    top: clamp(size.top ?? (bounds.height - height) / 2, 0, bounds.height - height),
  };
}

// A lower-left grip keeps the top right corner stationary.
export function dragDialog(start: DialogRect, dx: number, dy: number, resize: boolean, bounds: DialogSize, min: DialogSize): DialogRect {
  if (!resize) return fitDialog({ ...start, left: start.left + dx, top: start.top + dy }, bounds, start);
  const right = start.left + start.width;
  const width = clamp(start.width - dx, Math.min(start.width, min.width), right);
  const height = clamp(start.height + dy, Math.min(start.height, min.height), bounds.height - start.top);
  return { left: right - width, top: start.top, width, height };
}
