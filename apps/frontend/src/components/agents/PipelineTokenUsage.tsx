import { useMemo } from "react";
import { useI18n } from "../../i18n";
import { readPipelineResult, type PipelineRun } from "../../platform/agent-pipeline";
import { ActionIcon } from "../ActionIcon";
import { AgentEngineBrandIcon } from "./model-picker/AgentEngineBrandIcon";

function tokenCount(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value)) return null;
  const count = BigInt(value);
  return count <= 0xffff_ffff_ffff_ffffn ? count : null;
}

function summarizeUsage(runs: readonly PipelineRun[]) {
  const usage = new Map<Exclude<PipelineRun["engine"], "local_test">, { tokens: bigint; invalid: number; reported: number; unreported: number }>();
  // Spend includes retries and earlier plans, independent of the current worker filters.
  for (const run of new Map(runs.map(row => [row.id, row])).values()) {
    if (run.engine === "local_test") continue;
    const engine = usage.get(run.engine) ?? { tokens: 0n, invalid: 0, reported: 0, unreported: 0 };
    usage.set(run.engine, engine);
    const raw = readPipelineResult(run)?.usage?.totalTokens;
    const tokens = tokenCount(raw);
    if (tokens !== null) {
      engine.tokens += tokens;
      engine.reported += 1;
    } else if (run.startedAtMs != null && run.state !== "running") {
      engine.unreported += 1;
      if (raw != null) engine.invalid += 1;
    }
  }
  const rows = [...usage.entries()].sort(([a, x], [b, y]) =>
    x.tokens === y.tokens ? y.reported - x.reported || a.localeCompare(b) : x.tokens < y.tokens ? 1 : -1);
  const total = rows.reduce((sum, [, item]) => sum + item.tokens, 0n);
  const reported = rows.reduce((sum, [, item]) => sum + item.reported, 0);
  const unreported = rows.reduce((sum, [, item]) => sum + item.unreported, 0);
  let offset = 0;
  const engines = rows.map(([name, item]) => {
    const share = total > 0 ? Number(item.tokens) / Number(total) : 0;
    const start = offset;
    offset += share;
    return { name, ...item, share, start };
  });
  return { engines, total, reported, unreported };
}

export function PipelineTokenUsage({ runs }: { runs: readonly PipelineRun[] }) {
  const { t, formatNumber, locale } = useI18n();
  const { engines, total, reported, unreported } = useMemo(() => summarizeUsage(runs), [runs]);
  function percent(share: number) {
    const format = (value: number) => formatNumber(value, { style: "percent", maximumFractionDigits: 2 });
    if (share > 0 && share < 0.0001) return `<${format(0.0001)}`;
    if (share < 1 && share > 0.9999) return `>${format(0.9999)}`;
    return format(share);
  }
  return <section className="pipeline-usage" aria-label={t("agentPipeline.projectUsage")}>
    <h3><ActionIcon name="chart" />{t("agentPipeline.projectUsage")}</h3>
    <div className="pipeline-usage-summary">
      <svg viewBox="0 0 80 80" aria-hidden="true" fill="none" strokeWidth="9">
        <circle cx="40" cy="40" r="34" stroke="var(--ds-separator)" />
        {engines.filter(row => row.tokens > 0).map(row =>
          <circle key={row.name} data-brand={row.name} cx="40" cy="40" r="34" pathLength="1"
            transform="rotate(-90 40 40)" stroke="var(--brand)"
            strokeDasharray={`${row.share} 1`} strokeDashoffset={-row.start} />)}
      </svg>
      <div>
        <strong>{reported ? total.toLocaleString(locale) : "—"}</strong>
        <small>{reported + unreported ? t("agentPipeline.monitor.coverage", {
          count: formatNumber(reported), total: formatNumber(reported + unreported),
        }) : t("agentPipeline.monitor.noReports")}</small>
      </div>
    </div>
    <ul>
      {engines.map(row => <li key={row.name} data-brand={row.name} data-long-count={row.tokens >= 1_000_000_000n}>
        <AgentEngineBrandIcon tool={row.name} />
        <span>{t(`agentPipeline.engine.${row.name}`)}</span>
        {row.reported > 0 ? <>
          <strong title={t("agentPipeline.reportedTokens", { count: row.tokens.toLocaleString(locale) })}>{row.tokens.toLocaleString(locale)}</strong>
          {total > 0 && <small>{percent(row.share)}</small>}
        </> : <small className="pipeline-usage-missing" title={row.unreported ? t("agentPipeline.tokensUnreported") : undefined}>
          {row.unreported ? t("agentPipeline.monitor.missing") : t("agentPipeline.monitor.pending")}
        </small>}
        {row.reported > 0 && row.unreported > 0 &&
          <small className="pipeline-usage-partial">{t("agentPipeline.unreportedRuns", { count: row.unreported })}</small>}
        {row.invalid > 0 && <small className="pipeline-usage-partial">{t("agentPipeline.invalidUsage", { count: row.invalid })}</small>}
      </li>)}
    </ul>
    <small>{t("agentPipeline.spendNotice")}</small>
  </section>;
}
