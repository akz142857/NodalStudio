import { getPlatform } from "./index";

/**
 * Opens an http(s) URL in the user's system browser on desktop (Tauri)
 * where WKWebView silently blocks `<a target="_blank">`, with a safe
 * `window.open` fallback on web.
 */
export function openPlatformExternalUrl(url: string): void {
  const platform = getPlatform();
  if (platform.terminal?.openUrl) {
    void platform.terminal.openUrl(url).catch(() => {
      if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    });
    return;
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}
