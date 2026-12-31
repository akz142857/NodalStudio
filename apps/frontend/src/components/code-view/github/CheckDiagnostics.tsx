import { useEffect, useRef, useState } from "react";
import { Button } from "../../../design-system/Button";
import { useI18n } from "../../../i18n";
import { checkTone } from "../../../lib/github-sync/checks";
import type { GitHubCheckItem, GitHubTaskItem } from "../../../platform/github";
import { openPlatformExternalUrl } from "../../../platform/open-external-url";
import { ciFeedback, ciId, loadDiagnostics, type DiagnosticReport, type PrFeedback } from "./pr-feedback";
import "./pr-feedback.css";

interface Props {
  item: GitHubTaskItem;
  checks: GitHubCheckItem[];
  accountId: string | null;
  offline: boolean;
  onFix?: (item: GitHubTaskItem, feedback: PrFeedback[], accountId?: string) => void;
}

function Failure({ item, accountId, check, onFix, offline }: Omit<Props, "checks"> & { check: GitHubCheckItem }) {
  const { t } = useI18n();
  const { host, owner, repo, headSha } = item;
  const [report, setReport] = useState<DiagnosticReport>();
  const [state, setState] = useState<"loading" | "error" | "ready">("ready");
  const active = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

  async function load() {
    if (offline || state === "loading" || !check.runId || !headSha) return;
    setState("loading");
    try {
      const data = await loadDiagnostics(item, accountId, check.runId);
      if (active.current) { setReport(data); setState("ready"); }
    } catch { if (active.current) setState("error"); }
  }

  const notes = report?.annotations ?? [];
  const entries = notes.map(note => t(`codeCi.issue.${note.category}`) + " · " + note.path + ":" + note.line);
  function requestFix() {
    if (accountId) onFix?.(item, [ciFeedback(check, report)], accountId);
  }
  return <div className="code-ci-failure">
    <strong>{check.name}</strong>
    {report && <div>
      {!!report.steps.length && <p>{t("codeCi.steps")} · {report.steps.join(", ")}</p>}
      <ul>{notes.map(({ path, line }, index) => {
        const url = `https://${host}/${owner}/${repo}/blob/${headSha}/${path.split("/").map(encodeURIComponent).join("/")}#L${line}`;
        return <li key={index}><button type="button" title={t("codeCi.openLine")}
          onClick={() => void openPlatformExternalUrl(url)}>{entries[index]}</button></li>;
      })}</ul>
      {(report.partial || (!report.steps.length && !notes.length)) && <p role="status">{t("codeCi.partial")}</p>}
    </div>}
    {state === "error" && <p role="alert">{t("codeCi.unavailable")}</p>}
    <div className="code-ci-controls">
      {!offline && !report && check.runId && headSha && <Button size="small" busy={state === "loading"}
        onClick={() => void load()}>{t("codeCi.diagnose")}</Button>}
      {check.detailsUrl && <Button size="small" variant="ghost"
        onClick={() => void openPlatformExternalUrl(check.detailsUrl!)}>{t("codeCi.open")}</Button>}
      {!offline && onFix && item.state === "open" && headSha && (!accountId || !ciId(check)) &&
        <p role="status">{t("codeCi.unavailable")}</p>}
      {!offline && onFix && item.state === "open" && headSha && accountId && ciId(check) && <Button size="small"
        onClick={requestFix}>{t("codeCi.fix")}</Button>}
    </div>
  </div>;
}

export function CheckDiagnostics({ checks, ...props }: Props) {
  const { t } = useI18n();
  const failures = checks.filter(c => checkTone(c) === "failure");
  if (!failures.length || props.item.kind !== "pr") return null;
  const { host, owner, repo, number, headSha } = props.item;
  return <div className="code-ci-failures">
    {props.offline && <p>{t("codeDelivery.ci.offline")}</p>}
    {failures.map((c, index) => <Failure {...props} key={JSON.stringify([
      host, owner, repo, number, headSha, props.accountId, props.offline, ciId(c) || index, c.conclusion,
    ])} check={c} />)}
  </div>;
}
