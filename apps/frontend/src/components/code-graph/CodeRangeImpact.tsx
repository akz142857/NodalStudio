import { useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import type { CodeRange } from "../../platform/code-database";
import { canonicalTableKey } from "../../platform/code-graph";
import type { CodeReviewGit, CodeReviewPlatform } from "../../platform/code-review";
import { workspaceGeneration } from "../../platform/workspace-storage";
import { hasPendingCodeEdits } from "../code-view/code-edit-store";
import { useDeliverySample } from "../code-view/delivery-samples";
import { SampleSummary } from "./CodeDatabaseReview";
import { cleanRangeCheckout, CodeDatabaseContext, type Bridge, type SampleReceipt } from "./code-database-session";
import { useReferenceRows } from "./use-reference-rows";
import "./CodeBlastRadiusSection.css";

interface Props extends CodeRange {
  api: CodeReviewPlatform;
  projectId: string;
  git?: CodeReviewGit | null;
  target?: string;
  sourceKey: string;
  activePath?: string | null;
  limited: boolean;
  blocked: boolean;
}

// Only a clean checkout of this exact head can supply a local check. A range
// remains useful in Model even if local evidence or its API is unavailable.
async function checkout({ api, projectId, git, headSha, target, baseSha, limited, blocked }: Props) {
  if (limited || blocked || git?.head !== headSha || !git.indexRevision || !api.reviewRound
    || hasPendingCodeEdits(api) || (await api.current())?.id !== projectId) return;
  const state = await api.changes(projectId);
  const branch = state.branchChanges;
  if (!cleanRangeCheckout(state)
    || state.git?.head !== headSha || state.git.branch !== git.branch || state.git.indexRevision !== git.indexRevision
    || (target !== undefined && (!branch || branch.limited || branch.target !== target
      || branch.base !== baseSha || branch.head !== headSha))) return;
  const current = await api.reviewRound(projectId, { paths: [], metadataOnly: true });
  if (!current.limited && !current.diverged && current.head === headSha && current.branch === git.branch
    && current.indexRevision === git.indexRevision && !hasPendingCodeEdits(api)) return current.revision;
}

export function CodeRangeImpact(props: Props) {
  const bridge = useContext(CodeDatabaseContext);
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const { sourceKey, projectId, git, headSha, baseSha, target, blocked, limited } = props;
  if (!bridge?.api.inspectRange || !bridge.snapshot.id || !bridge.snapshot.sourceId) return null;
  const binding = JSON.stringify([bridge.binding, sourceKey, projectId, baseSha, headSha, target, limited, blocked,
    git?.head, git?.branch, git?.indexRevision, workspaceGeneration()]);
  return <section className="code-review-cross-layer code-range-impact" aria-label={t("codeGraph.reviewImpact.title")}>
    <button type="button" className="code-blast-toggle" aria-expanded={expanded} aria-controls={id}
      onClick={() => setExpanded(!expanded)}>
      <span className="code-blast-toggle-main">
        <span className="code-blast-chevron" aria-hidden="true">▸</span>
        <span>{t("codeGraph.reviewImpact.title")}</span>
      </span>
    </button>
    <div hidden={!expanded} id={id}>
      {expanded && <RangeInspector key={binding} binding={binding} bridge={bridge} {...props} />}
    </div>
  </section>;
}

function RangeInspector(props: Props & { bridge: Bridge; binding: string }) {
  const { bridge, binding, projectId, baseSha, headSha, activePath, limited } = props;
  const { t } = useI18n();
  const [receipt, setReceipt] = useState<SampleReceipt>();
  const [generation] = useState(workspaceGeneration);
  const lifetime = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    lifetime.current = new AbortController();
    return () => lifetime.current?.abort();
  }, []);
  const query = useQuery({
    queryKey: ["code-range-impact", binding],
    queryFn: async () => {
      const { sourceId, id: snapshotId } = bridge.snapshot;
      const impact = await bridge.api.inspectRange!({ projectId, sourceId, snapshotId, baseSha, headSha });
      if (impact.baseSha !== baseSha || impact.headSha !== headSha) throw new Error("stale");
      return { impact, revision: await checkout(props).catch(() => undefined) };
    },
    networkMode: "always", retry: false, staleTime: Infinity, gcTime: 0,
  });
  const { impact, revision } = query.data ?? {};
  const record = useDeliverySample(revision);
  const scope = `${baseSha.slice(0, 10)} → ${headSha.slice(0, 10)}`;
  const { link, side } = useReferenceRows(bridge, scope, (trigger, table, label, column) => {
    const closed = lifetime.current?.signal;
    if (!closed) return;
    const current = () => !closed.aborted && generation === workspaceGeneration();
    bridge.open({
      projectId, label, trigger, current, closed, canVerify: Boolean(revision),
      publish: value => { setReceipt(value); record(value); },
      verify: async () => Boolean(revision && current() && await checkout(props) === revision && current()),
    }, table, column);
  });
  const files = impact?.files.filter(file => file.before.tables.length || file.after.tables.length) ?? [];
  const selected = files.find(file => file.path === activePath || file.previousPath && file.previousPath === activePath);
  if (selected) files.unshift(...files.splice(files.indexOf(selected), 1));
  return <div className="code-review-cross-layer-body">
    <div className="code-ref-panel">
      <strong>{scope}</strong>
      {query.isPending ? <p role="status">{t("codeDb.loading")}</p>
        : query.isError || !impact ? <p role="alert">{t("codeRange.failed")} <button type="button"
          onClick={() => void query.refetch()}>{t("codeDb.retry")}</button></p> : <>
          <p>{t("codeRange.coverage", { scanned: impact.scanned, total: impact.total })}</p>
          {(limited || impact.partial) && <p>{t("codeRange.partial")}</p>}
          {!revision && files.length > 0 && <p>{t("codeRange.modelOnly")}</p>}
          {!files.length && !impact.partial && !limited && <p>{t("codeDb.noRefs")}</p>}
          {files.map((file, index) => {
            const label = file.previousPath ? `${file.previousPath} → ${file.path}` : file.path;
            const source = `${scope} · ${label}`;
            const names = new Set([...file.before.tables, ...file.after.tables].map(ref => canonicalTableKey(ref.schema, ref.table)));
            return <details key={file.path} open={index === 0}>
              <summary>{label} <span className="code-ref-source">{Array.from(names).join(", ")}</span></summary>
              {side(file.after, t("codeRange.after"), source)}
              {side(file.before, t("codeDb.before"), source)}
            </details>;
          })}
          {impact.calls.length > 0 && <>
            <strong>{t("codeRange.calls")}</strong>
            {impact.calls.map((call, index) => {
              const trace = `${call.caller}:${call.line} → ${call.callee}:${call.targetLine}`;
              return <div className="code-ref-row" key={index}>
                <span>{t(call.before ? "codeDb.before" : "codeRange.after")} · {trace}</span>
                {link(canonicalTableKey(call.schema, call.table), undefined, scope + " · " + trace)}
              </div>;
            })}
          </>}
        </>}
    </div>
    {receipt && <SampleSummary receipt={receipt} />}
  </div>;
}
