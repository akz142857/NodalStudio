import { useCallback, useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { EmptyState } from "../../design-system/EmptyState";
import { useI18n } from "../../i18n";
import type { CodeFileOpenRequest, CodeReviewPlatform } from "../../platform/code-review";
import { codeReviewKeys } from "../code-view/code-review-query-keys";
import { MarkdownContent } from "../code-view/CodeMarkdownPreview";
import { ActionIcon } from "../ActionIcon";

interface TerminalMarkdownPreviewProps {
  api: Pick<CodeReviewPlatform, "file">;
  document: CodeFileOpenRequest;
  visible: boolean;
  onOpenInCode?: (document: CodeFileOpenRequest) => void;
}

export function TerminalMarkdownPreview({ api, document, visible, onOpenInCode }: TerminalMarkdownPreviewProps) {
  const { t } = useI18n();
  const reader = useRef<HTMLDivElement>(null);
  const { projectId, path } = document;
  const file = useQuery({
    queryKey: codeReviewKeys.file(projectId, path, false),
    queryFn: () => api.file(projectId, path, false),
    enabled: visible,
    retry: false,
    staleTime: 0,
  });
  const copy = useCallback((text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {});
  }, []);

  useEffect(() => {
    if (visible) reader.current?.focus({ preventScroll: true });
  }, [visible]);

  const source = file.data?.after;
  return <div className="terminal-markdown-preview">
    <header className="terminal-markdown-toolbar">
      <span title={path}>{path}</span>
      <Button onClick={() => onOpenInCode?.(document)} disabled={!onOpenInCode}>
        <ActionIcon name="codeDocument" /> {t("terminal.paneMenu.openInCode")}
      </Button>
    </header>
    <div ref={reader} className="terminal-markdown-reader" tabIndex={0} aria-label={t("codeReview.preview")}>
      {file.isPending ? <EmptyState title={<span role="status">{t("navigation.loadingWorkspace")}</span>} />
        : source?.state === "text" ? <MarkdownContent text={source.text} onCopy={copy} />
          : <EmptyState title={t(`codeReview.file.${source?.state ?? "unreadable"}`)} />}
    </div>
    {file.isRefetchError && source?.state === "text" && (
      <div className="terminal-toast" role="status">{t("terminal.markdownRefreshFailed")}</div>
    )}
  </div>;
}
