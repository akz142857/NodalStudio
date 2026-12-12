import { useEffect, useMemo } from "react";
import type { CodeReviewMedia } from "../../platform/code-review";

function decodeBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = window.atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function useMediaObjectUrl(media: CodeReviewMedia | undefined, inlineSvg?: string): string | undefined {
  const url = useMemo(() => {
    let blob: Blob | undefined;
    if (inlineSvg !== undefined) {
      blob = new Blob([inlineSvg], { type: "image/svg+xml" });
    } else if (media) {
      try {
        blob = new Blob([decodeBase64ToBytes(media.dataBase64)], { type: media.mime });
      } catch {
        return undefined;
      }
    }
    if (!blob) return undefined;
    if (typeof URL.createObjectURL === "function") return URL.createObjectURL(blob);
    return media && media.kind === "image" ? `data:${media.mime};base64,${media.dataBase64}` : undefined;
  }, [inlineSvg, media]);

  useEffect(() => {
    if (!url || !url.startsWith("blob:")) return;
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [url]);

  return url;
}
