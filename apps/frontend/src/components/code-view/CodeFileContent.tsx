import type { ComponentProps } from "react";
import { useI18n } from "../../i18n";
import { Segmented, type SegmentedOption } from "../Segmented";
import { CodeMarkdownPreview } from "./CodeMarkdownPreview";
import { CodeMediaPreview } from "./CodeMediaPreview";
import { CodeReviewReader } from "./CodeReviewReader";
import { CodeYamlPreview } from "./CodeYamlPreview";
import type { CodeTextPreview } from "./code-review-file-types";

export type CodeFileView = "diff" | "preview" | "source";

export function CodeFileViewSwitcher({ value, onChange, canDiff = false, canPreview = false, editable = false }: {
  editable?: boolean;
  value: CodeFileView;
  onChange: (value: CodeFileView) => void;
  canDiff?: boolean;
  canPreview?: boolean;
}) {
  const { t } = useI18n();
  if (!canDiff && !canPreview) return null;
  const options: SegmentedOption<CodeFileView>[] = [];
  if (canDiff) options.push({ value: "diff", label: t("codeReview.diff"), icon: "diff" });
  if (canPreview) options.push({ value: "preview", label: t("codeReview.preview"), icon: "report" });
  if (editable) options.push({ value: "source", label: t("docs.edit"), icon: "edit" });
  else options.push({ value: "source", label: t("codeReview.source"), icon: "codeDocument" });
  return <Segmented label={t(editable ? "docs.view" : "codeReview.readerMode")} value={value} options={options}
    className="code-review-view-mode" onChange={onChange} />;
}

export function CodeFileContent({ preview, onSwitchToSource, onRefresh, ...reader }: ComponentProps<typeof CodeReviewReader> & {
  preview?: CodeTextPreview;
  onSwitchToSource?: () => void;
  onRefresh?: () => void;
}) {
  if (!preview) return <CodeReviewReader {...reader} />;
  const { path, text, heading, viewSwitcher, onCopy, outline, dock, footer, comparison } = reader;
  const layout = { heading, viewSwitcher, outline, dock, footer, comparison };
  switch (preview) {
    case "markdown":
      return <CodeMarkdownPreview {...layout} text={text} onCopy={onCopy} diskBaseline={reader.diskBaseline} />;
    case "yaml":
      return <CodeYamlPreview {...layout} text={text} onCopy={onCopy} onSwitchToSource={onSwitchToSource} />;
    case "svg": {
      const filename = path.replaceAll("\\", "/").split("/").pop() ?? path;
      return <CodeMediaPreview {...layout} filename={filename} kind="image" inlineSvg={text}
        onRefresh={onRefresh} onRevealInFinder={reader.onRevealInFinder} />;
    }
  }
}
