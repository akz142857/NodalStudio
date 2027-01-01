import { useId, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { DialogGrip, type DialogPlacement } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type {
  CodeFileHistoryApi, CodeHistoryCommit, CodeHistoryPage, CodeHistoryScope, CodeLineOrigins, CodeReviewVersion,
} from "../../platform/code-review";
import { IconButton } from "../IconButton";
import { CodeReviewReader } from "./CodeReviewReader";
import { normalizeReviewText } from "./code-review-checks";
import "./code-file-history.css";

interface Props {
  api: CodeFileHistoryApi;
  projectId: string;
  path: string;
  wrap?: boolean;
  onCopy(this: void, text: string): void;
}

export function CodeFileHistory(props: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const placement: DialogPlacement = useRef(undefined);
  const close = () => { placement.current = undefined; setOpen(false); };
  return <>
    <IconButton icon="history" className="code-review-tool" label={t("codeReview.history.title")}
      onClick={event => { event.currentTarget.focus(); setOpen(true); }} />
    {open && <ModalSurface key={refresh} label={t("codeReview.history.title")} onDismiss={close}>
      <HistoryDialog {...props} placement={placement} close={close} refresh={() => setRefresh(n => n + 1)} />
    </ModalSurface>}
  </>;
}

const queryOptions = {
  retry: false, staleTime: Infinity, gcTime: 0, networkMode: "always",
  refetchOnWindowFocus: false, refetchOnReconnect: false,
} as const;

function failure(error: unknown) {
  switch (error instanceof Error ? error.message : error) {
    case "codeReviewStale": return "codeReview.history.stale";
    case "codeHistoryTooLarge": return "codeReview.history.tooLarge";
    case "codeHistoryBusy": return "codeReview.history.busy";
    default: return "codeReview.history.failed";
  }
}

interface Cursor { scope?: CodeHistoryScope; offset: number }
const firstPage: Cursor = { offset: 0 };

function HistoryDialog({ close, refresh, placement, ...props }: Props & { placement: DialogPlacement; close(this: void): void; refresh(this: void): void }) {
  const { api, projectId, path } = props;
  const { t } = useI18n();
  const session = useId();
  const [choice, select] = useState<string>();
  const versions = useInfiniteQuery({
    ...queryOptions,
    queryKey: ["code-history", projectId, path, session],
    initialPageParam: firstPage,
    queryFn: ({ pageParam }) => api.list(projectId, path, pageParam.scope, pageParam.offset),
    getNextPageParam: ({ scope, next }: CodeHistoryPage): Cursor | undefined =>
      next === null ? undefined : { scope, offset: next },
  });
  const pages = versions.data?.pages;
  const scope = pages?.[0].scope;
  const entries = pages?.flatMap(page => page.entries) ?? [];
  const selected = entries.find(commit => commit.oid === choice) ?? entries[0];
  const limited = pages?.at(-1)?.limited;
  return <div className="code-history-dialog ds-surface">
    <header>
      <h2>{t("codeReview.history.title")}</h2>
      <strong dir="auto" title={path}>{path}</strong>
      <Button size="small" busy={versions.isFetching} onClick={refresh}>{t("codeReview.history.reload")}</Button>
      <Button data-modal-focus size="small" variant="ghost" onClick={close}>{t("codeReview.editor.close")}</Button>
    </header>
    <p className="code-history-caption">
      {scope && <span title={scope.head}>{scope.branch ?? "HEAD"} · {scope.head.slice(0, 10)}</span>}
      {t("codeReview.history.scope")}
    </p>
    {versions.isPending ? <p role="status">{t("navigation.loadingWorkspace")}</p>
      : versions.isError ? <p role="alert">{t(failure(versions.error))}</p>
        : <div className="code-history-body">
          <div className="code-history-versions" role="group" aria-label={t("codeReview.history.commits")}>
            {entries.map(commit => <button key={commit.oid} className="code-history-revision" type="button"
              aria-pressed={selected?.oid === commit.oid} onClick={() => select(commit.oid)}>
              <strong dir="auto">{commit.summary || commit.oid.slice(0, 10)}</strong>
              <span>{commit.author} · <CommitDate commit={commit} /></span>
              <span title={commit.oid}>{commit.oid.slice(0, 10)}{commit.deleted && " · " + t("codeReview.history.deleted")}</span>
            </button>)}
            {versions.hasNextPage && <Button size="small" busy={versions.isFetchingNextPage}
              onClick={() => void versions.fetchNextPage()}>{t("codeReview.history.loadMore")}</Button>}
            {limited && <p role="status">{t("codeReview.history.limited")}</p>}
          </div>
          {selected && scope ? <Revision {...props} key={selected.oid} session={session} scope={scope}
            commit={selected} entries={entries} />
            : <p role="status">{t(versions.hasNextPage || limited ? "codeReview.history.noChanges" : "codeReview.history.empty")}</p>}
        </div>}
    <DialogGrip windowKey="code-history" minWidth={520} placement={placement} />
  </div>;
}

function CommitDate({ commit }: { commit: CodeHistoryCommit }) {
  const { formatDate } = useI18n();
  return <>{formatDate(new Date(commit.time * 1000), "local", { dateStyle: "short", timeStyle: "short" })}</>;
}

interface Selection extends Props {
  scope: CodeHistoryScope;
  commit: CodeHistoryCommit;
  entries: CodeHistoryCommit[];
  session: string;
}

function useVersion({ session, path, projectId, api, scope }: Selection, oid: string) {
  return useQuery({
    ...queryOptions,
    queryKey: ["code-history", projectId, path, session, scope, "source", oid],
    queryFn: () => api.read(projectId, path, scope, oid),
    enabled: Boolean(oid),
  });
}

function unavailable(value: CodeReviewVersion | undefined) {
  if (value && value.state !== "text" && value.state !== "missing") return value.state;
}

function Revision(props: Selection) {
  const { commit, entries, session, path, projectId, scope, api, wrap, onCopy } = props;
  const { t } = useI18n();
  const [base, chooseBase] = useState("");
  const [blame, showBlame] = useState(false);
  const [line, goToLine] = useState<number>();
  const arrival = useMemo(() => line === undefined ? undefined : { position: { line, character: 0 } }, [line]);
  const current = useVersion(props, commit.oid);
  const previous = useVersion(props, base);
  const attribution = useQuery({
    ...queryOptions,
    queryKey: ["code-history", projectId, path, session, scope, "blame", commit.oid],
    queryFn: () => api.blame(projectId, path, scope, commit.oid),
    enabled: blame,
  });
  const problem = current.error ?? previous.error ?? (blame ? attribution.error : undefined);
  const state = unavailable(current.data) ?? unavailable(previous.data);
  const text = current.data?.state === "text" ? current.data.text : "";
  const heading = (base ? base.slice(0, 10) + " → " : "") + commit.oid.slice(0, 10);
  return <div className="code-history-reader">
    <div className="code-history-options">
      {entries.length > 1 && <label>
        {t("codeReview.history.compare")}
        <select className="ds-select" value={base} onChange={event => {
          chooseBase(event.target.value); showBlame(false); goToLine(undefined);
        }}>
          <option value="">{t("codeReview.history.showFile")}</option>
          {entries.filter(entry => entry.oid !== commit.oid).map(entry =>
            <option key={entry.oid} value={entry.oid}>{entry.oid.slice(0, 10)} · {entry.summary}</option>)}
        </select>
      </label>}
      {text && <Button size="small" aria-pressed={blame} onClick={() => {
        showBlame(!blame); chooseBase(""); goToLine(undefined);
      }}>{t("codeReview.history.blame")}</Button>}
    </div>
    {problem ? <p role="alert">{t(failure(problem))}</p>
      : state ? <p role="status">{t(`codeReview.file.${state}`)}</p>
        : current.isPending || (base && previous.isPending) || (blame && attribution.isPending)
          ? <p role="status">{t("navigation.loadingWorkspace")}</p>
          : blame && attribution.data
            ? <Origins text={text} result={attribution.data} locate={index => { goToLine(index); showBlame(false); }} />
            : !base && current.data?.state === "missing"
              ? <p>{t("codeReview.history.removed")}</p>
              : <CodeReviewReader key={base} path={path} text={text}
                  original={base ? previous.data?.state === "text" ? previous.data.text : "" : undefined}
                  comparison={heading} heading={<span title={commit.oid}>{heading}</span>}
                  lineCommentsEnabled={false} arrival={arrival} onCopy={onCopy} wrap={wrap} />}
  </div>;
}

const pageSize = 100;
function Origins({ result, text, locate }: { result: CodeLineOrigins; text: string; locate(this: void, index: number): void }) {
  const { t } = useI18n();
  const [start, setStart] = useState(0);
  const lines = useMemo(() => {
    const normalized = normalizeReviewText(text);
    const parts = normalized.split("\n");
    if (!text || normalized.endsWith("\n")) parts.pop();
    return parts;
  }, [text]);
  if (result.lines.length !== lines.length) return <p role="alert">{t("codeReview.history.failed")}</p>;
  if (!lines.length) return <p>{t("codeReview.history.noLines")}</p>;
  const end = Math.min(start + pageSize, lines.length);
  return <>
    <p className="code-history-caption">{t("codeReview.history.blameHint")}</p>
    {result.limited && <p role="status">{t("codeReview.history.partialBlame")}</p>}
    <div key={start} className="code-history-lines">
      {lines.slice(start, end).map((text, index) => {
        const i = start + index;
        const id = result.lines[i];
        const commit = id == null ? undefined : result.commits[id];
        return <button type="button" key={i} title={t("codeReview.history.line", { line: i + 1 })} onClick={() => locate(i)}>
          {commit ? <span title={commit.oid}>
            <strong>{commit.author} · {commit.oid.slice(0, 8)}</strong>
            <span><CommitDate commit={commit} /></span>
            <span title={commit.summary} dir="auto">{commit.summary}</span>
          </span> : <span>{t("codeReview.history.unresolved")}</span>}
          <span>{i + 1}</span><code>{text}</code>
        </button>;
      })}
    </div>
    {lines.length > pageSize && <footer>
      <Button size="small" disabled={!start} onClick={() => setStart(start - pageSize)}>{t("codeReview.history.previous")}</Button>
      <span>{t("codeReview.history.lines", { start: start + 1, end, count: lines.length })}</span>
      <Button size="small" disabled={end === lines.length} onClick={() => setStart(end)}>{t("codeReview.history.next")}</Button>
    </footer>}
  </>;
}
