import type { ReactNode } from "react";
import { useI18n } from "../../i18n";
import { AgentContentCanvas } from "../agents/renderer/NodalRendererAdapter";
import { IconButton } from "../IconButton";
import "./markdown-content.css";

export function MarkdownContent({
  text,
  onCopy,
  className = "",
  allowRemoteImages = true,
  renderBlockedImage,
  headingPrefix,
}: {
  text: string;
  onCopy: (text: string) => void;
  className?: string;
  allowRemoteImages?: boolean;
  renderBlockedImage?: (image: { src: string; alt: string }) => ReactNode;
  headingPrefix?: string;
}) {
  return (
    <AgentContentCanvas
      text={text}
      onCopy={onCopy}
      allowRemoteImages={allowRemoteImages}
      renderBlockedImage={renderBlockedImage}
      headingPrefix={headingPrefix}
      generateHeadingIds
      enableCitations={false}
      useNativeCheckboxes
      useHostExternalUrl={false}
      className={`code-review-markdown-content ${className}`.trim()}
    />
  );
}

export function CodeMarkdownPreview({
  text,
  viewSwitcher,
  heading,
  onCopy,
  outline,
  dock,
  footer,
  comparison,
}: {
  text: string;
  viewSwitcher?: ReactNode;
  heading: ReactNode;
  onCopy: (text: string) => void;
  outline?: ReactNode;
  dock?: ReactNode;
  footer?: ReactNode;
  comparison?: string;
}) {
  const { t } = useI18n();
  const copyLabel = t("codeReview.copy");

  return <>
    <div className="code-review-reader-toolbar">
      <div className="code-review-reader-context">
        {viewSwitcher}
        {heading}
      </div>
      <div className="code-review-reader-actions" role="group" aria-label={t("codeReview.readerActions")}>
        <IconButton icon="copy" className="code-review-tool" label={copyLabel} onClick={() => onCopy(text)} />
      </div>
    </div>
    <div className="code-review-reader-body">
      <div className="code-review-markdown-frame">
        <article className="code-review-markdown-article" aria-label={t("codeReview.preview")}>
          <MarkdownContent text={text} onCopy={onCopy} />
        </article>
      </div>
      {outline}
    </div>
    {dock}
    <div className="code-review-reading-status">
      {footer}
      {comparison && <span className="code-review-status-context">{comparison}</span>}
      <span>Markdown</span>
    </div>
  </>;
}
