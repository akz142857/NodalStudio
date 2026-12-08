export type TerminalProgressState = "normal" | "error" | "indeterminate" | "warning";

export interface TerminalProgress {
  state: TerminalProgressState;
  value?: number; // 0..100 when determinate
}

export interface Osc6RgbState {
  r?: number;
  g?: number;
  b?: number;
}

export type Osc9Action =
  | { kind: "progress"; progress: TerminalProgress | undefined }
  | { kind: "notify"; message: string };

/**
 * Parses ConEmu / Windows Terminal / Ghostty / iTerm2 OSC 9 payloads:
 * - `9;4;<state>[;<progress>]` -> progress bar / running animation
 * - `9;<message>` -> iTerm2 attention notification
 */
export function parseOsc9(payload: string): Osc9Action | undefined {
  const trimmed = payload.trim();
  if (!trimmed) return undefined;

  if (trimmed === "4" || trimmed.startsWith("4;")) {
    const parts = trimmed.split(";");
    const rawState = Number.parseInt(parts[1] ?? "0", 10);
    const rawValue = parts[2] !== undefined ? Number.parseInt(parts[2], 10) : undefined;
    const clampedValue =
      rawValue !== undefined && Number.isFinite(rawValue)
        ? Math.max(0, Math.min(100, rawValue))
        : undefined;

    switch (rawState) {
      case 0:
        return { kind: "progress", progress: undefined };
      case 1:
        return { kind: "progress", progress: { state: "normal", value: clampedValue ?? 0 } };
      case 2:
        return { kind: "progress", progress: { state: "error", value: clampedValue ?? 100 } };
      case 3:
        return { kind: "progress", progress: { state: "indeterminate" } };
      case 4:
        return { kind: "progress", progress: { state: "warning", value: clampedValue ?? 100 } };
      default:
        return undefined;
    }
  }

  return { kind: "notify", message: trimmed };
}

/**
 * Parses iTerm2 OSC 6 tab color sequences:
 * - `6;1;bg;red;brightness;255`
 * - `6;1;bg;green;brightness;128`
 * - `6;1;bg;blue;brightness;0`
 * - `6;1;bg;*;default` -> resets dynamic tab color
 */
export function applyOsc6(
  payload: string,
  current: Osc6RgbState,
): { next: Osc6RgbState; color?: string | null } | undefined {
  const parts = payload.trim().split(";");
  if (parts[0] !== "1" || parts[1] !== "bg") return undefined;

  if (parts[2] === "*" && parts[3] === "default") {
    return { next: {}, color: null };
  }

  if (parts[3] !== "brightness") return undefined;
  const parsed = Number.parseInt(parts[4] ?? "", 10);
  if (!Number.isFinite(parsed)) return undefined;
  const clamped = Math.max(0, Math.min(255, parsed));

  const next: Osc6RgbState = { ...current };
  if (parts[2] === "red") next.r = clamped;
  else if (parts[2] === "green") next.g = clamped;
  else if (parts[2] === "blue") next.b = clamped;
  else return undefined;

  const r = next.r ?? 0;
  const g = next.g ?? 0;
  const b = next.b ?? 0;
  return { next, color: `rgb(${r}, ${g}, ${b})` };
}

/**
 * Parses rxvt / Ghostty / Claude Code OSC 777 notifications:
 * `777;notify;<title>;<body>`
 */
export function parseOsc777(payload: string): { title: string; body: string } | undefined {
  const trimmed = payload.trim();
  if (!trimmed.startsWith("notify;")) return undefined;
  const rest = trimmed.slice("notify;".length);
  const sep = rest.indexOf(";");
  if (sep < 0) return { title: rest, body: "" };
  return {
    title: rest.slice(0, sep),
    body: rest.slice(sep + 1),
  };
}

/** ~1 MiB decoded UTF-8 text cap to prevent runaway remote clipboard writes. */
export const MAX_OSC52_BASE64_LENGTH = 1_400_000;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const OSC52_TARGET_PATTERN = /^[cpsq0-7]*$/;
const osc52TextDecoder = new TextDecoder("utf-8", { fatal: false });

/**
 * Parses write-only OSC 52 clipboard payloads:
 * `52;<target>;<base64>` (xterm.js passes `<target>;<base64>`).
 *
 * Security: clipboard read queries (`?`) and oversized or malformed payloads
 * are rejected and return `undefined`. Empty payloads are ignored so noisy
 * TUIs cannot wipe the user's clipboard on selection clear.
 */
export function parseOsc52(payload: string): { text: string } | undefined {
  if (payload.length > MAX_OSC52_BASE64_LENGTH * 2) return undefined;
  const sep = payload.indexOf(";");
  if (sep < 0) return undefined;
  const target = payload.slice(0, sep).trim();
  if (!OSC52_TARGET_PATTERN.test(target)) return undefined;
  // Accept default target ("") and standard clipboard/primary targets (c, p, s, 0).
  if (target !== "" && !/[cps0]/.test(target)) return undefined;

  const rawData = payload.slice(sep + 1).replace(/[\t\n\r ]+/g, "");
  if (!rawData || rawData === "?") return undefined;
  if (rawData.length > MAX_OSC52_BASE64_LENGTH) return undefined;

  const remainder = rawData.length % 4;
  if (remainder === 1) return undefined;
  const padded = remainder === 0 ? rawData : `${rawData}${"=".repeat(4 - remainder)}`;
  if (!BASE64_PATTERN.test(padded)) return undefined;

  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const text = osc52TextDecoder.decode(bytes);
    return text ? { text } : undefined;
  } catch {
    return undefined;
  }
}
