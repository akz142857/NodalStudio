import { useMemo, useState } from "react";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";

export function Outline({ text, jump }: { text: string; jump: (line: number, index: number) => void }) {
  const { t } = useI18n();
  const headings = useMemo(() => {
    const result: { title: string; level: number; line: number }[] = [];
    let offset = 0;
    let line = 1;
    markdownLanguage.parser.parse(text).iterate({
      enter(node) {
        const level = /^(?:ATX|Setext)Heading([1-6])$/.exec(node.name);
        if (!level) return;
        while (offset < node.from) if (text[offset++] === "\n") line++;
        const title = text.slice(node.from, node.to).replace(/^#{1,6}\s*/, "")
          .replace(/(?:\s+#+|\n[ \t]*[=-]+)\s*$/, "").trim();
        result.push({ title, level: Number(level[1]), line });
        return false;
      },
    });
    return result;
  }, [text]);
  return <nav className="docs-scroll docs-outline" aria-label={t("docs.outline")}>
    {!headings.length && <p>{t("docs.noHeadings")}</p>}
    {headings.map(({ line, title, level }, index) =>
      <button key={line} type="button" className="docs-hit" style={{ paddingInlineStart: 8 + 12 * (level - 1) }}
        title={title} onClick={() => jump(line, index)}>
        <strong><bdi>{title || "#"}</bdi><small>L{line}</small></strong>
      </button>)}
  </nav>;
}

export function Templates({ insert }: { insert: (text: string) => void }) {
  const { t } = useI18n();
  const [hidden, hide] = useState(false);
  if (hidden) return null;
  return <div className="docs-templates ds-surface">
    <span>{t("docs.templateHint")}</span>
    {(["requirements", "decision", "incident"] as const).map(key =>
      <Button key={key} size="small" variant="ghost" onClick={() => insert(t(`docs.template.${key}`) + "\n\n")}>
        {t(`docs.templateTitle.${key}`)}
      </Button>)}
    <Button size="small" variant="ghost" onClick={() => hide(true)}>{t("docs.close")}</Button>
  </div>;
}
