import { useI18n } from "../../i18n";
import type { Impact } from "./move-impact";

export function MoveImpact({ report }: { report?: Impact }) {
  const { t } = useI18n();
  return <>
    <p>{t("docs.linksWarning")}</p>
    {!report && <p role="status">{t("docs.looking")}</p>}
    {report && (["incoming", "outgoing", "ambiguous"] as const).map(group =>
      report[group].length ? <details key={group} open>
        <summary>{t(`docs.impact.${group}`)} ({report[group].length})</summary>
        <ul className="docs-batch-list">
          {report[group].slice(0, 50).map(item => <li key={item}>{item}</li>)}
          {report[group].length > 50 && <li>+{report[group].length - 50}</li>}
        </ul>
      </details> : null)}
    {report?.partial && <p role="status">{t("docs.impact.partial")}</p>}
  </>;
}
