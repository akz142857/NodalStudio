import { useEffect, useState } from "react";
import { ModalSurface } from "./ModalSurface";
import { useAgentRendererHost } from "./host-adapter";

function isInlineSafeImageSrc(src: string): boolean {
  const trimmed = src.trim();
  return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(trimmed)
    || /^blob:/i.test(trimmed);
}

function stripQueryAndHash(raw: string): string {
  const noHash = raw.split("#")[0] ?? raw;
  return noHash.split("?")[0] ?? noHash;
}

function isLocalImagePath(src: string): boolean {
  const trimmed = src.trim();
  if (/^https?:\/\//i.test(trimmed) || /^javascript:/i.test(trimmed) || /^data:/i.test(trimmed)) {
    return false;
  }
  const clean = stripQueryAndHash(trimmed).replace(/^file:\/\//i, "");
  return /\.(?:png|jpe?g|webp|gif)$/i.test(clean);
}

export function canPreviewImage(src: string, allowLocal: boolean): boolean {
  return isInlineSafeImageSrc(src) || (allowLocal && isLocalImagePath(src));
}

export function ImageBlockCard({
  alt,
  src,
  worktreePath,
  onOpenFilePath,
  inline = false,
  showCaption = true,
}: {
  alt: string;
  src: string;
  worktreePath?: string | null;
  onOpenFilePath?: (target: { relativePath: string }) => void;
  inline?: boolean;
  showCaption?: boolean;
}) {
  const { messages, renderIcon, resolveLocalImage } = useAgentRendererHost();
  const trimmedSrc = src.trim();
  const inlineSafe = isInlineSafeImageSrc(trimmedSrc);
  const localPath = !inlineSafe && isLocalImagePath(trimmedSrc);
  const requestKey = `${worktreePath ?? ""}\0${trimmedSrc}`;

  const [loadState, setLoadState] = useState<{
    key: string;
    dataUri: string | null;
    failed: boolean;
  }>({ key: requestKey, dataUri: null, failed: false });
  const [lightboxKey, setLightboxKey] = useState<string | null>(null);

  useEffect(() => {
    if (!localPath || !resolveLocalImage) return;
    let cancelled = false;
    void resolveLocalImage(worktreePath ?? null, trimmedSrc)
      .then((dataUri) => {
        if (!cancelled) {
          setLoadState({ key: requestKey, dataUri, failed: false });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoadState({ key: requestKey, dataUri: null, failed: true });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [localPath, requestKey, resolveLocalImage, trimmedSrc, worktreePath]);

  const currentFailed = loadState.key === requestKey && loadState.failed;
  const effectiveSrc = inlineSafe
    ? trimmedSrc
    : (loadState.key === requestKey ? loadState.dataUri : null);
  const isLightboxOpen = lightboxKey === requestKey && Boolean(effectiveSrc) && !currentFailed;

  const cleanPath = stripQueryAndHash(trimmedSrc).replace(/^file:\/\//i, "");
  const fallbackLabel = inlineSafe ? messages.imagePreview : cleanPath;
  const modalTitle = alt || fallbackLabel;

  if (!effectiveSrc || currentFailed) {
    const Fallback = inline ? "span" : "div";
    return (
      <Fallback className="agent-image-fallback" data-inline={inline || undefined}>
        {renderIcon("codeDocument")}
        <span className="agent-image-fallback-copy">
          <strong>{alt || fallbackLabel}</strong>
          {alt && !inlineSafe && <span>{cleanPath}</span>}
        </span>
        {onOpenFilePath && localPath && (
          <button
            type="button"
            className="agents-orch-inline-link"
            onClick={() => onOpenFilePath({ relativePath: cleanPath })}
          >
            {messages.viewDetails}
          </button>
        )}
      </Fallback>
    );
  }

  const Card = inline ? "span" : "figure";
  return (
    <Card className="agent-image-card" data-inline={inline || undefined}>
      <button
        type="button"
        className="agent-image-trigger"
        aria-label={alt || messages.imagePreview}
        onClick={() => setLightboxKey(requestKey)}
      >
        <img
          src={effectiveSrc}
          alt={alt}
          className="agent-image-img"
          onError={() => setLoadState({ key: requestKey, dataUri: null, failed: true })}
        />
      </button>
      {alt && showCaption && !inline && <figcaption className="agent-image-caption">{alt}</figcaption>}

      {isLightboxOpen && (
        <ModalSurface
          label={modalTitle}
          onDismiss={() => setLightboxKey(null)}
        >
          <div
            className="agent-lightbox-backdrop ds-surface"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setLightboxKey(null);
            }}
          >
            <div className="agent-lightbox-sheet">
              <header className="agent-lightbox-head">
                <strong title={modalTitle}>{modalTitle}</strong>
                <button
                  type="button"
                  className="agent-lightbox-close"
                  data-modal-focus=""
                  aria-label={messages.close}
                  onClick={() => setLightboxKey(null)}
                >
                  {renderIcon("close")}
                </button>
              </header>
              <div className="agent-lightbox-body">
                <img src={effectiveSrc} alt={alt} className="agent-lightbox-img" />
              </div>
            </div>
          </div>
        </ModalSurface>
      )}
    </Card>
  );
}
