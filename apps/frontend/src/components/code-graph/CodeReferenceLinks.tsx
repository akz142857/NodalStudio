import { useContext, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useI18n } from "../../i18n";
import type { CodeReviewPlatform, CodeReviewVersion } from "../../platform/code-review";
import { canonicalTableKey } from "../../platform/code-graph";
import type { FileReferences } from "../../platform/code-database";
import { workspaceGeneration } from "../../platform/workspace-storage";
import { hasPendingCodeEdits } from "../code-view/code-edit-store";
import { SampleSummary } from "./CodeDatabaseReview";
import { CodeDatabaseContext, type Bridge, type SampleReceipt } from "./code-database-session";

export interface ReferenceOrigin {
  api: CodeReviewPlatform;
  projectId: string;
  path?: string;
  key: string;
  head?: string | null;
  indexRevision: string;
  branch: string | null;
  round?: {
    revision: string;
    before?: CodeReviewVersion | null;
    after?: CodeReviewVersion | null;
    line?: number;
    validate(): Promise<boolean>;
  };
}

interface Props {
  source: ReferenceOrigin;
  tables?: string[];
}

export function CodeReferenceLinks({ source, tables }: Props) {
  const bridge = useContext(CodeDatabaseContext);
  if (!bridge) return null;
  return <ReferenceList key={JSON.stringify([bridge.binding, source.key, source.path])}
    source={source} tables={tables} bridge={bridge} />;
}

function reviewText(file?: CodeReviewVersion | null) {
  if (file?.state !== "text" || file.text.length > 256 * 1024) return undefined;
  return new TextEncoder().encode(file.text).length <= 256 * 1024 ? file.text : undefined;
}

async function inspect(bridge: Bridge, source: ReferenceOrigin) {
  const { api, projectId, head, indexRevision, branch, round, path } = source;
  const { sourceId, id: snapshotId } = bridge.snapshot;
  if (hasPendingCodeEdits(api)) throw new Error("stale");
  // Use final on-disk bytes against HEAD here, even when the editor is showing
  // one layer of a partly staged change. Never borrow the local diff for a round.
  const local = round ? undefined : await api.reviewRound?.(projectId,
    path ? { paths: [path], previousHead: head, singleFile: true } : { paths: [], metadataOnly: true });
  if (local && (local.head !== head || local.branch !== branch || local.indexRevision !== indexRevision)) throw new Error("stale");
  const file = round ?? local?.files.find(item => item.path === path);
  const after = reviewText(file?.after);
  const before = reviewText(file?.before);
  const references = path && (after !== undefined || before !== undefined)
    ? await bridge.api.inspect({ projectId, sourceId, snapshotId, path, after, before }) : undefined;
  const partial = Boolean(local?.limited || local?.diverged || (path && (
    (after === undefined && file?.after?.state !== "missing") || (before === undefined && file?.before?.state !== "missing"))));
  return { references, partial, revision: round?.revision ?? local?.revision, limited: Boolean(local?.limited || local?.diverged) };
}

function ReferenceList({ source, tables, bridge }: Props & { bridge: Bridge }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(!source.round);
  const [receipt, setReceipt] = useState<SampleReceipt>();
  const { projectId, api, path, round } = source;
  const [generation] = useState(workspaceGeneration);
  const mounted = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    mounted.current = true;
    lifetime.current = new AbortController();
    return () => { mounted.current = false; lifetime.current?.abort(); };
  }, []);
  const query = useQuery({
    queryKey: ["code-references", projectId, bridge.binding, source.key, path],
    queryFn: () => inspect(bridge, source), enabled: expanded,
    networkMode: "always", retry: false, staleTime: Infinity, gcTime: 0,
  });
  const { references, partial, revision, limited } = query.data ?? {};
  const from = (round ? t("codeReview.round.title") : t("codeGraph.reviewImpact.title"))
    + (path ? " · " + path + (round?.line ? ":" + round.line : "") : "");
  const current = () => mounted.current && generation === workspaceGeneration() && !hasPendingCodeEdits(api);
  const verify = async () => {
    if (!current() || !revision || !api.reviewRound || limited || (await api.current())?.id !== projectId) return false;
    const metadata = await api.reviewRound(projectId, { paths: [], metadataOnly: true });
    return !metadata.limited && !metadata.diverged && metadata.revision === revision && current()
      && (!round || await round.validate());
  };
  const link = (name: string, column?: string, labelSource = from) => {
    const table = bridge.lookup(name);
    const label = column ?? name;
    if (!table || (column && !table.columns.some(c => c.name === column))) {
      return <span key={label}>{label} · {t("codeDb.unresolved")}</span>;
    }
    return <button type="button" key={label} title={t("codeDb.open", { name: column ? name + " / " + column : name })}
      onClick={event => {
        if (lifetime.current) bridge.open({
          projectId, label: labelSource, current, verify, closed: lifetime.current.signal, publish: setReceipt,
          trigger: event.currentTarget, canVerify: Boolean(!query.isError && !limited && revision && api.reviewRound),
        }, table, column);
      }}>
      {label}
    </button>;
  };
  const side = (refs: FileReferences, title: string) => refs.tables.length > 0 && <div className="code-ref-side">
    <strong>{title}</strong>
    {refs.tables.map(ref => {
      const name = canonicalTableKey(ref.schema, ref.table);
      return <div key={name} className="code-ref-row">
        {link(name)}{ref.candidate && <span>{t("codeDb.candidate")}</span>}
        {ref.columns.length > 0 && <span className="code-ref-columns">{ref.columns.map(column => link(name, column))}</span>}
      </div>;
    })}
  </div>;
  const identical = references && JSON.stringify(references.before.tables) === JSON.stringify(references.after.tables);
  return <>
    <div className="code-ref-panel">
      {round && <button type="button" className="code-ref-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "▾ " : "▸ "}{t("codeDb.references")}
      </button>}
      {expanded && <>
        {path && <div className="code-ref-source">{t(round ? "codeDb.roundScope" : "codeDb.fileScope", { path })}</div>}
        {query.isPending ? <p role="status">{t("codeDb.loading")}</p>
          : query.isError ? <p role="alert">{t("codeDb.inspectFailed")} <button type="button" onClick={() => void query.refetch()}>{t("codeDb.retry")}</button></p>
            : references && <>
                {side(references.after, t(identical ? "codeDb.both" : "codeDb.after"))}
                {!identical && side(references.before, t("codeDb.before"))}
                {!references.before.tables.length && !references.after.tables.length && <p>{t("codeDb.noRefs")}</p>}
              </>}
        {(partial || references?.before.partial || references?.after.partial) && <p>{t("codeDb.partial")}</p>}
        {!query.isFetching && tables && tables.length > 0 && <div className="code-blast-group">
          <h4 className="code-blast-group-title">{t("codeDb.graph")}</h4>
          <ul className="code-blast-tables">{tables.map(key =>
            <li key={key} className="code-blast-table-chip">{link(key, undefined, t("codeDb.graph"))}</li>)}</ul>
        </div>}
      </>}
    </div>
    {receipt && <SampleSummary receipt={receipt} />}
  </>;
}
