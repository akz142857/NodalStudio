import { getPlatform } from "./index";

const MAX_EXTERNAL_URL_LENGTH = 4096;

/**
 * Validates that an external URL uses an explicit `http:` or `https:` scheme
 * without control characters. Returns the normalized href or `null` when unsafe.
 */
export function sanitizeExternalHttpUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_EXTERNAL_URL_LENGTH) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Opens a validated http(s) URL in the user's system browser on desktop (Tauri)
 * where WKWebView silently blocks `<a target="_blank">`, with a safe
 * `window.open` fallback on web runtimes only.
 */
export function openPlatformExternalUrl(url: string): void {
  const safeUrl = sanitizeExternalHttpUrl(url);
  if (!safeUrl) return;
  const platform = getPlatform();
  if (platform.terminal?.openUrl) {
    void platform.terminal.openUrl(safeUrl).catch(() => {
      // Do not fall back to window.open on desktop: a rejection from the native
      // handler may be a security block or sandbox restriction.
    });
    return;
  }
  if (typeof window !== "undefined") {
    window.open(safeUrl, "_blank", "noopener,noreferrer");
  }
}
