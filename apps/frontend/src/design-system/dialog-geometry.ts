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

export const dialogCorners = ["nw", "ne", "se", "sw"] as const;
export type DialogCorner = typeof dialogCorners[number];

// A temporary viewport limit must not replace the preference on an unchanged axis.
export function preferredDialogSize(start: DialogSize, next: DialogSize, bounds: DialogSize, previous?: DialogSize): DialogSize {
  return {
    width: next.width === start.width && previous && previous.width > bounds.width ? previous.width : next.width,
    height: next.height === start.height && previous && previous.height > bounds.height ? previous.height : next.height,
  };
}

// Clamp each moving edge against the available space from its fixed opposite edge.
export function dragDialog(start: DialogRect, dx: number, dy: number, action: DialogCorner | "move", bounds: DialogSize, min: DialogSize): DialogRect {
  if (action === "move") return fitDialog({ ...start, left: start.left + dx, top: start.top + dy }, bounds, start);
  const west = action.endsWith("w");
  const north = action.startsWith("n");
  const right = start.left + start.width;
  const bottom = start.top + start.height;
  const width = clamp(start.width + (west ? -dx : dx), Math.min(start.width, min.width), west ? right : bounds.width - start.left);
  const height = clamp(start.height + (north ? -dy : dy), Math.min(start.height, min.height), north ? bottom : bounds.height - start.top);
  return { left: west ? right - width : start.left, top: north ? bottom - height : start.top, width, height };
}
