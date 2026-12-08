import type { TerminalPlatform } from "../../platform/terminal";

/** The native paste event supplies its own snapshot, including in macOS WebKit. */
export function pastedImage(data: DataTransfer): File | undefined {
  return Array.from(data.files).find((file) => file.type.startsWith("image/"))
    ?? Array.from(data.items).find((item) => item.kind === "file" && item.type.startsWith("image/"))?.getAsFile()
    ?? undefined;
}

/** Menu and Ctrl+Shift+V paste do not carry a native paste event. */
export async function readTerminalClipboard(withImages: boolean): Promise<string | Blob> {
  const clipboard = navigator.clipboard;
  if (withImages && clipboard?.read) {
    const items = await clipboard.read();
    for (const item of items) {
      const type = item.types.find((t) => t === "image/png" || t === "image/jpeg")
        ?? item.types.find((t) => t.startsWith("image/"));
      if (type) return item.getType(type);
    }
    const textItem = items.find((item) => item.types.includes("text/plain"));
    return textItem ? (await textItem.getType("text/plain")).text() : "";
  }
  return clipboard.readText();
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
