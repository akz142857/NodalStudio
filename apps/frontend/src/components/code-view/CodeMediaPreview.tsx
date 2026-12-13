import { useMediaObjectUrl } from "./use-media-object-url";
import { useState, type ReactNode } from "react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { EmptyState } from "../../design-system/EmptyState";
import { useI18n } from "../../i18n";
import type { CodeReviewMediaKind, CodeReviewPlatform } from "../../platform/code-review";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { codeReviewKeys } from "./code-review-query-keys";

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4] as const;

type MediaSource = { inlineSvg: string; source?: never } | {
  inlineSvg?: never;
  source: { projectId: string; path: string; readMedia: NonNullable<CodeReviewPlatform["readMedia"]>; ephemeral?: boolean };
};

export function CodeMediaPreview({
  source,
  filename,
  kind,
  inlineSvg,
  viewSwitcher,
  heading,
  outline,
  dock,
  footer,
  comparison,
  onRefresh,
  onRevealInFinder,
}: {
  filename: string;
  kind: CodeReviewMediaKind;
  viewSwitcher?: ReactNode;
  heading: ReactNode;
  outline?: ReactNode;
  dock?: ReactNode;
  footer?: ReactNode;
  comparison?: string;
  onRefresh?: () => void;
  onRevealInFinder?: () => void;
} & MediaSource) {
  const { t } = useI18n();
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>();

  const mediaQuery = useQuery({
    queryKey: source ? codeReviewKeys.media(source.projectId, source.path) : ["code-review-inline-svg"],
    queryFn: source ? () => source.readMedia(source.projectId, source.path) : skipToken,
    retry: false,
    gcTime: source?.ephemeral ? 0 : 30_000,
  });

  const media = mediaQuery.data;
  const effectiveKind = media?.kind ?? kind;
  const objectUrl = useMediaObjectUrl(media, inlineSvg);
  const errorCode = mediaQuery.error instanceof Error ? mediaQuery.error.message : String(mediaQuery.error ?? "");
  const tooLarge = errorCode === "codeReviewMediaTooLarge";

  const stepZoom = (direction: 1 | -1) => {
    setZoom((current) => {
      const value = current === "fit" ? 1 : current;
      const index = ZOOM_STEPS.findIndex((step) => step >= value);
      const base = index === -1 ? ZOOM_STEPS.length - 1 : index;
      const nextIndex = Math.min(ZOOM_STEPS.length - 1, Math.max(0, base + direction));
      return ZOOM_STEPS[nextIndex];
    });
  };

  const sizeBytes = media?.size ?? (inlineSvg !== undefined ? new TextEncoder().encode(inlineSvg).length : undefined);

  return <>
    <div className="code-review-reader-toolbar">
      <div className="code-review-reader-context">
        {viewSwitcher}
        {heading}
      </div>
      <div className="code-review-reader-actions" role="group" aria-label={t("codeReview.readerActions")}>
        {effectiveKind === "image" && objectUrl && <div className="code-review-media-zoom">
          <IconButton icon="remove" className="code-review-tool" label={t("codeReview.media.zoomOut")}
            disabled={zoom !== "fit" && zoom <= ZOOM_STEPS[0]} onClick={() => stepZoom(-1)} />
          <button type="button" className="code-review-media-zoom-label"
            title={zoom === "fit" ? t("codeReview.media.zoomActual") : t("codeReview.media.zoomFit")}
            onClick={() => setZoom((current) => (current === "fit" ? 1 : "fit"))}>
            {zoom === "fit" ? t("codeReview.media.zoomFit") : `${Math.round(zoom * 100)}%`}
          </button>
          <IconButton icon="add" className="code-review-tool" label={t("codeReview.media.zoomIn")}
            disabled={zoom !== "fit" && zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]} onClick={() => stepZoom(1)} />
          <IconButton icon="fit" className="code-review-tool" label={t("codeReview.media.zoomFit")}
            disabled={zoom === "fit"} onClick={() => setZoom("fit")} />
        </div>}
      </div>
    </div>
    <div className="code-review-reader-body">
      <div className="code-review-media-frame" data-media-kind={effectiveKind}>
        {mediaQuery.isPending && inlineSvg === undefined ? (
          <EmptyState className="code-review-placeholder" title={<span role="status">{t("navigation.loadingWorkspace")}</span>} />
        ) : mediaQuery.isError || !objectUrl ? (
          <EmptyState
            className="code-review-placeholder"
            icon={<ActionIcon name="document" />}
            title={t(tooLarge ? "codeReview.media.tooLarge" : "codeReview.media.failed")}
            actions={<div className="code-review-media-fallback-actions">
              {onRevealInFinder && <Button size="small" onClick={onRevealInFinder}>{t("codeReview.files.revealFinder")}</Button>}
              {!tooLarge && (source || onRefresh) && <Button size="small" onClick={() => {
                if (source) void mediaQuery.refetch();
                onRefresh?.();
              }}>{t("codeReview.refresh")}</Button>}
            </div>}
          />
        ) : effectiveKind === "image" ? (
          <div className="code-review-media-image-stage" data-zoom={zoom === "fit" ? "fit" : "custom"}>
            <img
              src={objectUrl}
              alt={filename}
              className="code-review-media-image"
              style={zoom === "fit" ? undefined : {
                width: dimensions ? `${Math.round(dimensions.width * zoom)}px` : `${Math.round(zoom * 100)}%`,
                maxWidth: "none",
                maxHeight: "none",
              }}
              onLoad={(event) => {
                const img = event.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setDimensions({ width: img.naturalWidth, height: img.naturalHeight });
                }
              }}
            />
          </div>
        ) : effectiveKind === "video" ? (
          <div className="code-review-media-stage">
            <video className="code-review-media-video" controls playsInline preload="metadata" src={objectUrl}>
              <track kind="captions" />
            </video>
          </div>
        ) : effectiveKind === "audio" ? (
          <div className="code-review-media-stage">
            <div className="code-review-media-audio-card">
              <strong className="code-review-media-audio-name">{filename}</strong>
              <audio className="code-review-media-audio" controls src={objectUrl} />
            </div>
          </div>
        ) : (
          <iframe className="code-review-media-pdf" src={objectUrl} title={filename} />
        )}
      </div>
      {outline}
    </div>
    {dock}
    <div className="code-review-reading-status">
      {footer}
      {comparison && <span className="code-review-status-context">{comparison}</span>}
      {dimensions && effectiveKind === "image" && <span>{`${dimensions.width} × ${dimensions.height}`}</span>}
      {sizeBytes !== undefined && <span>{formatByteSize(sizeBytes)}</span>}
      <span>{t(`codeReview.media.${effectiveKind}`)}</span>
    </div>
  </>;
}
