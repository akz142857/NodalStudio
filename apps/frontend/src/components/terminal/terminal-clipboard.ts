import type { Terminal } from "@xterm/xterm";
import type { TerminalPlatform } from "../../platform/terminal";
import { parseOsc52 } from "./terminal-osc";

export interface TerminalClipboardSnapshot {
  text?: string;
  image?: Blob;
  imageUnavailable?: boolean;
}

// CR, LF and tab are handled separately by xterm's paste protocol.
export function hasTerminalPasteControls(text: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text);
}

export function stripTrailingNewlines(value: string): string {
  let end = value.length;
  while (end && (value[end - 1] === "\n" || value[end - 1] === "\r")) end--;
  return value.slice(0, end);
}

export function collapsePasteToSingleLine(value: string): string {
  // Match each whitespace run once, including runs without a newline.
  return value.replace(/(?<!\s)\s*[\r\n]\s*/gu, " ").trim();
}

export function terminalPasteNeedsReview(text: string, term: Pick<Terminal, "buffer" | "modes">) {
  return text.length > 32 * 1024
    || hasTerminalPasteControls(text)
    || (/[\r\n]/u.test(text) && !term.modes.bracketedPasteMode);
}

/** The native paste event supplies its own snapshot, including in macOS WebKit. */
export function terminalPasteSnapshot(data: DataTransfer, withImages: boolean): TerminalClipboardSnapshot {
  const text = data.getData?.("text/plain") || undefined;
  if (!withImages) return { text };
  const items = Array.from(data.items ?? []);
  const image = Array.from(data.files ?? []).find((file) => file.type.startsWith("image/"))
    ?? items.find((item) => item.kind === "file" && item.type.startsWith("image/"))?.getAsFile()
    ?? undefined;
  const imageUnavailable = !image && (Array.from(data.types ?? []).some((type) => type.startsWith("image/"))
    || items.some((item) => item.type.startsWith("image/")));
  return { text, image, imageUnavailable };
}

/** Menu and Ctrl+Shift+V paste do not carry a native paste event. */
export async function readTerminalClipboard(withImages: boolean): Promise<TerminalClipboardSnapshot> {
  const clipboard = navigator.clipboard;
  if (!withImages || !clipboard?.read) return { text: await clipboard.readText() };
  const items = await clipboard.read();
  const imageItem = items.find((item) => item.types.some((type) => type.startsWith("image/")));
  const imageType = imageItem?.types.find((type) => type === "image/png" || type === "image/jpeg")
    ?? imageItem?.types.find((type) => type.startsWith("image/"));
  const textItem = items.find((item) => item.types.includes("text/plain"));
  const [text, image] = await Promise.all([
    textItem?.getType("text/plain").then((blob) => blob.text()).catch(() => undefined),
    imageType ? imageItem?.getType(imageType).catch(() => undefined) : undefined,
  ]);
  return { text, image, imageUnavailable: Boolean(imageType && !image) };
}

/** The host owns the context menu. Keep that click out of xterm and remote mouse reporting. */
export function attachTerminalContextClick(host: HTMLElement, apple: boolean) {
  const onMouseDown = (event: MouseEvent) => {
    if (event.button !== 2 && !(apple && event.button === 0 && event.ctrlKey)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  host.addEventListener("mousedown", onMouseDown, true);
  return { dispose: () => host.removeEventListener("mousedown", onMouseDown, true) };
}

/** xterm also emits selection changes for search and for programmatic navigation. */
export function attachTerminalPointerCopy(
  term: Terminal,
  host: HTMLElement,
  enabled: () => boolean,
  copy: (text: string) => void,
) {
  const view = host.ownerDocument.defaultView ?? window;
  let selecting = false;
  let changed = false;
  let frame = 0;
  const reset = () => {
    selecting = false;
    changed = false;
    if (frame) view.cancelAnimationFrame(frame);
    frame = 0;
  };
  const onDown = (event: MouseEvent) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey) return;
    reset();
    selecting = true;
  };
  const onUp = (event: MouseEvent) => {
    if (event.button !== 0 || !selecting) return;
    selecting = false;
    if (!changed) return;
    // A path double-click can expand the word selection after mouseup.
    frame = view.requestAnimationFrame(() => {
      frame = 0;
      if (!enabled() || !host.contains(host.ownerDocument.activeElement)) return;
      const text = term.getSelection();
      if (text) copy(text);
    });
  };
  const selection = term.onSelectionChange(() => {
    if (selecting) changed = true;
  });
  host.addEventListener("mousedown", onDown, true);
  view.addEventListener("mouseup", onUp);
  view.addEventListener("blur", reset);
  return { dispose() {
    selection.dispose();
    host.removeEventListener("mousedown", onDown, true);
    view.removeEventListener("mouseup", onUp);
    view.removeEventListener("blur", reset);
    reset();
  } };
}

export function registerTerminalProgramClipboard(
  term: Terminal,
  api: TerminalPlatform,
  allowed: () => boolean,
  onResult: (ok: boolean) => void,
  onBlocked?: (text: string) => void,
) {
  return term.parser.registerOscHandler(52, (payload) => {
    const canWrite = allowed();
    if (!canWrite && !onBlocked) return true;
    const element = term.element;
    const focused = element?.ownerDocument.activeElement;
    if (!focused || !element?.ownerDocument.hasFocus() || !element.contains(focused)) return true;
    const parsed = parseOsc52(payload);
    if (!parsed) return true;
    if (!canWrite) {
      onBlocked?.(parsed.text);
      return true;
    }
    void writeTerminalClipboard(parsed.text, api).then((ok) => {
      if (allowed()) onResult(ok);
    });
    return true;
  });
}

/**
 * Writes text to the system clipboard reliably from both direct user actions
 * (Cmd+C, context menu) and asynchronous terminal events (OSC 52, copy-on-select).
 * Prefers the native desktop clipboard bridge when available so macOS WKWebView's
 * user-gesture restrictions never silently drop clipboard writes.
 */
export async function writeTerminalClipboard(
  text: string | undefined,
  api?: Pick<TerminalPlatform, "writeClipboardText">,
): Promise<boolean> {
  if (!text) return false;
  if (api?.writeClipboardText) {
    try {
      await api.writeClipboardText(text);
      return true;
    } catch {
      // Fall back to the Web Clipboard API on platforms without a native writer.
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Strips ONLY a single complete outer Markdown code fence (``` or ~~~, >=3 matching chars)
 * with no trailing prose or multiple fenced blocks. Returns null if the payload is not
 * wrapped in a single outer code fence.
 */
export function stripSingleMarkdownCodeFence(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r\n|\r|\n/u);
  if (lines.length < 2) return null;
  const openMatch = /^(`{3,}|~{3,})([^\r\n]*)$/u.exec(lines[0] ?? "");
  if (!openMatch) return null;
  const fence = openMatch[1];
  const fenceChar = fence[0];
  if (fenceChar === "`" && openMatch[2].includes("`")) return null;
  const closeLine = (lines[lines.length - 1] ?? "").trimEnd();
  const closeRe = new RegExp(`^${fenceChar}{${fence.length},}$`, "u");
  if (closeLine.length < fence.length || !closeRe.test(closeLine)) return null;
  for (let i = 1; i < lines.length - 1; i += 1) {
    const inner = (lines[i] ?? "").trim();
    if (inner.length >= fence.length && closeRe.test(inner)) return null;
  }
  const lineEnding = value.includes("\r\n") ? "\r\n" : "\n";
  return lines.slice(1, -1).join(lineEnding);
}
