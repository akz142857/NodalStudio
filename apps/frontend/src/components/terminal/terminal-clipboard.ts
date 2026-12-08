import type { TerminalPlatform } from "../../platform/terminal";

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
