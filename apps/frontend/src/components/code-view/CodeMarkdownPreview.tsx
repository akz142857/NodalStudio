import { createContext, useContext, useLayoutEffect, useRef, type ReactNode, type ComponentProps } from "react";
import { Text } from "@codemirror/state";
import { useI18n } from "../../i18n";
import { AgentContentCanvas, parseAgentDocument } from "../agents/renderer";
import { IconButton } from "../IconButton";
import { sourceChanges } from "./code-review-source-changes";
import "./markdown-content.css";

const MarkdownImageLoading = createContext(true);

export function MarkdownImageLoadingProvider({ allowLinkedImages, children }: { allowLinkedImages: boolean; children: ReactNode }) {
  return <MarkdownImageLoading value={allowLinkedImages}>{children}</MarkdownImageLoading>;
}

export function MarkdownContent({
  text,
  onCopy,
  className = "",
  allowRemoteImages = true,
  renderBlockedImage,
  headingPrefix,
  documentLinks,
}: {
  text: string;
  onCopy: (text: string) => void;
  className?: string;
  allowRemoteImages?: boolean;
  renderBlockedImage?: (image: { src: string; alt: string }) => ReactNode;
  headingPrefix?: string;
  documentLinks?: Pick<ComponentProps<typeof AgentContentCanvas>, "renderDocumentRef" | "onOpenExternalUrl">;
}) {
  const allowLinkedImages = useContext(MarkdownImageLoading);
  return (
    <AgentContentCanvas
      text={text}
      onCopy={onCopy}
      {...documentLinks}
      allowLocalImages={allowLinkedImages && !documentLinks}
      allowRemoteImages={allowLinkedImages && !documentLinks && allowRemoteImages}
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

export function MarkdownFrame({
  articleRef, frameRef, label, className = "", ...content
}: Omit<ComponentProps<typeof MarkdownContent>, "className"> & {
  label: string;
  articleRef?: React.Ref<HTMLElement>;
  frameRef?: React.Ref<HTMLDivElement>;
  className?: string;
}) {
  return (
    <div className={("code-review-markdown-frame " + className).trim()} ref={frameRef} tabIndex={frameRef ? -1 : undefined}>
      <article ref={articleRef} className="code-review-markdown-article" aria-label={label}>
        <MarkdownContent {...content} />
      </article>
    </div>
  );
}

export function CodeMarkdownPreview({
  text,
  diskBaseline,
  viewSwitcher,
  heading,
  onCopy,
  outline,
  dock,
  footer,
  comparison,
}: {
  text: string;
  diskBaseline?: string;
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
  const article = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    if (diskBaseline === undefined) return;
    const canvas = article.current?.firstElementChild;
    const blocks = parseAgentDocument(text).map(block => JSON.stringify(block));
    if (!canvas || !blocks.length || canvas.childElementCount !== blocks.length) return;
    const previous = parseAgentDocument(diskBaseline).map(block => JSON.stringify(block));
    const changes = sourceChanges(Text.of(blocks), previous.join("\n"), undefined);
    const marked = new Set<Element>();
    for (const change of changes) {
      for (let line = change.from; line <= change.to; line += 1) {
        const block = canvas.children.item(line - 1);
        if (block) {
          block.setAttribute("data-disk-update", "");
          marked.add(block);
        }
      }
    }
    return () => marked.forEach(block => block.removeAttribute("data-disk-update"));
  }, [diskBaseline, text]);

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
      <MarkdownFrame articleRef={article} label={t("codeReview.preview")} text={text} onCopy={onCopy} />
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
