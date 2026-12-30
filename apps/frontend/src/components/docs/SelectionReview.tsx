import { useContext, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { Segmented } from "../Segmented";
import { isKeyboardComposing } from "../keyboard-composition";
import { errorText } from "./error";
import { DocsContext, taskFields, type DocSource, type DocTaskReturnTarget } from "./handoff";
import { InlineProposal } from "./InlineProposal";
import { documentReferences, matchesWiki } from "./links";
import { retrieve, searchTerms } from "./retrieve";
import { comparisonLines, comparisonQuery } from "./comparison";
import { isText, type Session } from "./session";
import { checkSources, DOCS_CONTEXT_LIMIT, prepareMessages, type Source } from "./sources";
import "./review.css";

interface Props {
  session: Session;
  source: DocSource;
  open: (path: string, line?: number) => void;
  ask: (files: Source[]) => void;
  task: () => void;
}

function Location({ file, session, open }: Pick<Props, "session" | "open"> & { file: Source }) {
  const { t } = useI18n();
  const [error, fail] = useState("");
  return <>
    <button className="docs-link" type="button" onClick={() => {
      const root = session.root;
      if (root) void checkSources(session, root, [file]).then(() => open(file.path, file.line), err => fail(errorText(t, err)));
    }}>{file.path}{file.line && " · L" + file.line}{file.dirty && " · " + t("docs.unsaved")}</button>
    {error && <span role="alert">{error}</span>}
  </>;
}

export function SelectionReview({ session, source, open, ask, task }: Props) {
  const { t } = useI18n();
  const [term, change] = useState(() => comparisonQuery(source.text));
  const [request, search] = useState({ term, attempt: 0 });
  const [picked, pick] = useState<Source[]>([]);
  const root = session.root!;
  const result = useQuery({
    queryKey: ["docs-comparison", source.id, request.attempt],
    queryFn: async ({ signal }) => {
      const found = await retrieve(session, root, request.term, signal);
      const { candidates, partial } = comparisonLines(source, found.matches, searchTerms(request.term));
      return { candidates, partial: found.partial || partial, names: found.names };
    },
    enabled: !!request.term, networkMode: "always", refetchOnWindowFocus: false, staleTime: Infinity, gcTime: 0, retry: false,
  });
  const text = session.tabs.find(item => item.path === source.path)?.text;
  const refs = useMemo(() => documentReferences(source.path, text ?? ""), [text, source.path]);
  const related = (path: string) => refs.some(ref => ref.target === path || !!ref.wiki && matchesWiki(path, ref.wiki));
  const candidates = useMemo(() => [...(result.data?.candidates ?? [])].sort((a, b) =>
    Number(b.difference) - Number(a.difference)), [result.data]);
  const paths = new Set([source.path, ...candidates.map(item => item.source.path)]);
  const more = [...new Set([...refs.flatMap(ref => ref.target && isText(ref.target) ? [ref.target] : []),
    ...result.data?.names ?? []])].filter(path => !paths.has(path));
  const files = [source, ...picked];
  const size = prepareMessages("ask", "", files)[1].content.length;
  const retry = () => {
    pick([]);
    search({ term: term.trim(), attempt: request.attempt + 1 });
  };
  return <>
    <div className="docs-review-body">
      <div className="docs-review-note">{t("docs.compareLocal")}</div>
      <div className="docs-quote">
        <small>{t("docs.selection")}</small>
        <p>{source.text}</p>
        <Location session={session} file={source} open={open} />
      </div>
      <form className="docs-review-search" onSubmit={event => { event.preventDefault(); if (term.trim()) retry(); }}>
        <input aria-label={t("docs.searchText")} maxLength={512} value={term}
          onKeyDown={e => { if (e.key === "Enter" && isKeyboardComposing(e.nativeEvent)) e.preventDefault(); }}
          onChange={event => change(event.target.value)} />
        <Button size="small" type="submit" disabled={!term.trim()}>{t("docs.compareSearch")}</Button>
      </form>
      {result.isFetching && <div role="status">{t("docs.looking")}
        <Button size="small" variant="ghost" onClick={() => search({ term: "", attempt: request.attempt + 1 })}>{t("docs.cancel")}</Button>
      </div>}
      {result.error && <div role="alert">{errorText(t, result.error)}
        <Button size="small" onClick={retry}>{t("docs.retry")}</Button></div>}
      {result.data?.partial && <div role="status">{t("docs.partialHint")}</div>}
      {result.data && !candidates.length && <div>{t("docs.noOtherMatches")}</div>}
      {candidates.map(({ source: file, term: match, difference }) => (
        <div className="docs-quote" data-difference={difference} key={JSON.stringify([file.path, file.line])}>
          {difference && <strong>{t("docs.numericDifference")}</strong>}
          <small>{related(file.path) && t("docs.linkMatch") + " · "}{t("docs.matchedTerm", { term: match })}</small>
          <p>{file.text}</p>
          <Location session={session} file={file} open={open} />
          <label><input type="checkbox" checked={picked.includes(file)}
            disabled={!picked.includes(file) && picked.length >= 7}
            onChange={e => pick(e.target.checked ? [...picked, file] : picked.filter(item => item !== file))} />
            {t("docs.includeInQuestion")}</label>
        </div>
      ))}
      {more.length > 0 && <details>
        <summary>{t("docs.moreReferences")} ({more.length})</summary>
        {more.map(path => <button type="button" className="docs-link" key={path} onClick={() => open(path)}>{path}</button>)}
      </details>}
    </div>
    <div className="docs-review-footer">
      {!!picked.length && <small>{t("docs.sourceBudget", { count: files.length, length: size })}</small>}
      {size > DOCS_CONTEXT_LIMIT && <small role="alert">{t("docs.limit")}</small>}
      <Button variant="primary" onClick={task}>{t("docs.taskFromSelection")}</Button>
      <Button disabled={size > DOCS_CONTEXT_LIMIT} onClick={() => ask(files)}>
        {t("docs.reviewQuestion", { count: files.length })}
      </Button>
    </div>
  </>;
}

export function SelectionTask({ session, source, pending, setPending }: Pick<Props, "session" | "source"> & {
  pending: boolean; setPending: (busy: boolean) => void;
}) {
  const { t } = useI18n();
  const bridge = useContext(DocsContext);
  const [mode, setMode] = useState<"task" | "link">("task");
  const [draft, change] = useState(() => {
    const fields = taskFields(source);
    return { kind: "task" as const, title: fields.title, goal: fields.goal, criteria: fields.criteria.split("\n") };
  });
  const [done, finish] = useState<{ label: string; target?: DocTaskReturnTarget }>();
  const [copied, copy] = useState(false);
  return <div className="docs-review-body">
    <div className="docs-quote">
      <small>{source.path} · L{source.line}{source.dirty && " · " + t("docs.unsaved")}</small>
      <p>{source.text}</p>
      <button className="docs-link" type="button" onClick={() =>
        void navigator.clipboard.writeText(source.text).then(() => copy(true), session.fail)}>
        {t(copied ? "docs.selectionCopied" : "docs.copySelection")}
      </button>
    </div>
    {done ? <>
      <strong role="status">{done.label}</strong>
      {done.target && bridge?.returnToTask && done.target.repo === bridge.repo &&
        <Button onClick={() => bridge.returnToTask?.(done.target!)}>{t("docs.returnTask")}</Button>}
    </> : <>
      <Segmented label={t("docs.taskSelection")} value={mode} options={[
        { value: "task", label: t("docs.newDraft"), disabled: pending },
        { value: "link", label: t("docs.linkExisting"), disabled: pending },
      ]} onChange={setMode} />
      <div className="docs-review-note">{t(mode === "task" ? "docs.manualDraft" : "docs.linkHint")}</div>
      {mode === "task" && <div className="docs-inline-note">{t("docs.inline.history")}</div>}
      {source.dirty && <div className="docs-review-note">{t("docs.saveBeforeLink")}</div>}
      <InlineProposal manual session={session} source={source} pending={pending} setPending={setPending}
        value={mode === "task" ? draft : { kind: "link" }}
        change={next => { if (next.kind === "task") change(next); }}
        complete={(label, target) => finish({ label, target })} />
    </>}
  </div>;
}
