import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { openPlatformExternalUrl } from "../../platform/open-external-url";
import { Button } from "../../design-system/Button";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { CodeReviewVersion } from "../../platform/code-review";
import { ActionIcon } from "../ActionIcon";
import type { CodeReviewAgentHandoffPayload } from "../agents/agent-draft-attachments";
import type { AgentTaskRecord } from "./agents/agent-types";
import { CodeReferenceLinks } from "../code-graph/CodeReferenceLinks";
import { CodeReviewReader } from "./CodeReviewReader";
import { CodeRoundEvidence } from "./CodeRoundEvidence";
import { normalizeReviewText } from "./code-review-checks";
import { REVIEW_NOTES_CHANGED_EVENT } from "./code-review-notes";
import { LINE_COMMENTS_CHANGED_EVENT, relocateLineComment } from "./code-review-line-comments";
import { decideItem, inspectRound, itemSources, restoreFixDraft, returnToAgent, roundError, type RoundContext } from "./code-review-rounds";
import { roundDelta } from "./code-round-delta";
import {
  atLocation, forgetRound, maxRecords, readRounds, supersededItems, roundRevision, roundStoreFailed, runState, subscribeRounds, type ReviewRound,
} from "./code-round-store";
import "./code-round.css";

interface Props {
  context: RoundContext;
  tasks: readonly AgentTaskRecord[];
  projectPath: string;
  watchKey: string;
  onSend?: (payload: CodeReviewAgentHandoffPayload) => void;
  onCopy: (value: string) => void;
}

export function CodeRoundAccess(props: Props) {
  const { t } = useI18n();
  const version = useSyncExternalStore(subscribeRounds, roundRevision);
  const rounds = useMemo(() => {
    void version;
    return readRounds();
  }, [version]);
  const [openId, setOpenId] = useState<string>();
  const available = rounds.filter(r => atLocation(r, props.context) && (!props.context.prKey || r.reviewKey === props.context.prKey));
  const latest = available[0];
  const [retireId, setRetireId] = useState<string>();
  const full = rounds.length === maxRecords && rounds.every(r => !r.run || ["accepted", "started"].includes(runState(r)));
  const oldest = full ? [...rounds].reverse().find(r => !r.run) : undefined;
  const selected = available.find(r => r.id === openId);
  const failed = roundStoreFailed();
  if (!latest && !failed && !oldest) return null;
  return <>
    {failed && <p role="alert" className="code-review-status">{t("codeReview.round.storage")}</p>}
    {oldest && <div className="code-round-retire ds-surface">
      <p>{t("codeReview.round.full")}</p>
      {retireId === oldest.id ? <>
        <p>{oldest.path} · {oldest.branch ?? "HEAD"} · {new Date(oldest.createdAt).toLocaleString()}</p>
        <p>{t("codeReview.round.forgetHint")}</p>
        <Button size="small" onClick={() => setRetireId(undefined)}>{t("codeReview.cancel")}</Button>
        <Button size="small" variant="danger" onClick={() => {
          try { forgetRound(oldest.id); } catch { setRetireId(undefined); }
        }}>{t("codeReview.round.forget")}</Button>
      </> : <Button size="small" onClick={() => setRetireId(oldest.id)}>{t("codeReview.round.retire")}</Button>}
    </div>}
    {latest && <button className="code-round-entry" type="button" onClick={() => setOpenId(latest.id)}>
      <ActionIcon name="taskCheck" />
      <strong>{t("codeReview.round.title")}</strong>
      <span>{t(`codeReview.round.run.${runState(latest)}`)} · {latest.items.length}</span>
      <ActionIcon name="chevronRight" />
    </button>}
    {selected && <RoundDialog {...props} key={selected.id} round={selected} rounds={available} select={setOpenId} />}
  </>;
}

function asText(version?: CodeReviewVersion | null) {
  return version?.state === "text" ? normalizeReviewText(version.text) : version?.state === "missing" ? "" : undefined;
}

function RoundDialog({ round, rounds, context, watchKey, tasks, projectPath, onSend, onCopy, select }: Props & {
  round: ReviewRound; rounds: ReviewRound[]; select: (id?: string) => void;
}) {
  const { t } = useI18n();
  const { api, projectId } = context;
  const { run, items } = round;
  const state = runState(round);
  const running = state === "started" || state === "accepted";
  const [choice, setChoice] = useState<{ path: string; index?: number }>();
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<ReturnType<typeof roundError>>();
  const sequence = useRef(0);
  useLayoutEffect(() => () => { sequence.current++; }, [projectId, watchKey, run?.id, state]);
  const inspect = useQuery({
    queryKey: ["code-round", projectId, round.id, run?.id, state],
    queryFn: async () => ({ ...await inspectRound(api, projectId, round), watchKey }),
    retry: false, networkMode: "always", gcTime: 0, staleTime: Infinity,
  });
  const { snapshot, fingerprint } = inspect.data ?? {};
  const feedback = useQuery({
    queryKey: ["code-round-feedback", projectId, round.id, round.items.map(i => i.decision)],
    queryFn: () => itemSources(round), retry: false, networkMode: "always", gcTime: 0,
  });
  const { data: sources, refetch: refreshFeedback } = feedback;
  useLayoutEffect(() => {
    const refresh = () => { void refreshFeedback(); };
    window.addEventListener(REVIEW_NOTES_CHANGED_EVENT, refresh);
    window.addEventListener(LINE_COMMENTS_CHANGED_EVENT, refresh);
    return () => {
      window.removeEventListener(REVIEW_NOTES_CHANGED_EVENT, refresh);
      window.removeEventListener(LINE_COMMENTS_CHANGED_EVENT, refresh);
    };
  }, [refreshFeedback]);
  const newer = useMemo(() => supersededItems(round, rounds), [round, rounds]);
  const rows = useMemo(() => snapshot ? roundDelta(round, snapshot) : [], [round, snapshot]);
  const old = feedback.isError || inspect.isError || watchKey !== inspect.data?.watchKey || error === "stale";
  const incomplete = old || !snapshot || snapshot.limited || snapshot.diverged || rows.some(r => r.status === "unknown");
  const locked = busy || feedback.isFetching || inspect.isFetching || incomplete || running || !run;
  const currentDecision = (index: number) => {
    if (newer.has(items[index].version)) return "history";
    const decision = items[index].decision;
    if (!decision) return "pending";
    const source = sources?.[index];
    return old || !source || source.open === (decision.kind === "accepted")
      || decision.revision !== snapshot?.revision ? "recheck" : decision.kind;
  };
  const remaining = items.filter((_, i) => !["history", "accepted"].includes(currentDecision(i))).length;
  const returned = items.filter((_, i) => currentDecision(i) === "returned").length;
  const first = items.findIndex((_, i) => !["history", "accepted"].includes(currentDecision(i)));
  const selected = choice ?? { index: Math.max(0, first), path: items[Math.max(0, first)].path };
  const row = rows.find(r => r.path === selected.path);
  const before = asText(row?.before);
  const after = asText(row?.after);
  const active = selected.index;
  const external = active !== undefined && items[active]?.external;
  const comment = active !== undefined && sources?.[active]?.comment;
  const anchor = useMemo(() => comment && after !== undefined
    ? relocateLineComment(comment, after.split("\n")) : undefined, [comment, after]);
  const line = anchor?.status === "stale" ? undefined : anchor?.line;
  const arrival = useMemo(() => line ? { position: { line: line - 1, character: 0 } } : undefined, [line]);
  const task = tasks.find(task => task.repoKey === round.repoKey && task.id === round.taskId && task.revision === round.taskRevision);
  const close = () => select();
  const revisit = async (index: number, kind: "accepted" | "returned" | "reopened") => {
    if (locked || !snapshot) return;
    const request = ++sequence.current;
    setBusy(true);
    setError(undefined);
    try {
      await decideItem(api, projectId, round, snapshot, index, kind, () => request === sequence.current);
      setChoice({ path: items[index].path, index });
    } catch (cause) {
      setError(roundStoreFailed() ? "storage" : roundError(cause));
    } finally { setBusy(false); }
  };
  const restore = async () => {
    if (!onSend || busy) return;
    const request = ++sequence.current;
    setBusy(true);
    try {
      const payload = await restoreFixDraft(context, round, () => request === sequence.current, t("codeCi.instructions"));
      if (request === sequence.current) { onSend(payload); close(); }
    } catch (cause) { setError(roundError(cause)); }
    finally { setBusy(false); }
  };
  const resend = async () => {
    if (locked || !snapshot || !onSend) return;
    const request = ++sequence.current;
    setBusy(true);
    try {
      const payload = await returnToAgent(context, round, snapshot, () => request === sequence.current, {
        title: t("codeReview.round.followUp"), lead: t("codeReview.commentsPanel.agentPromptLead", { count: returned }),
        file: t("codeReview.round.fileOnly"), note: t("codeReview.commentsPanel.noNoteText"),
      });
      if (request === sequence.current) { onSend(payload); close(); }
    } catch (cause) { setError(roundError(cause)); }
    finally { setBusy(false); }
  };

  return <ModalSurface label={t("codeReview.round.title")} onDismiss={close}>
    <div className="code-definition-dialog code-round-dialog ds-surface">
      <header>
        <h2>{t("codeReview.round.title")}</h2>
        <select className="ds-select" aria-label={t("codeReview.round.history")} value={round.id}
          disabled={busy} onChange={e => select(e.target.value)}>
          {rounds.map(r => <option key={r.id} value={r.id}>
            {new Date(r.createdAt).toLocaleString()} · {t(`codeReview.round.run.${runState(r)}`)} · {r.items.length}
          </option>)}
        </select>
        <Button size="small" busy={inspect.isFetching} disabled={busy} onClick={() => {
          setError(undefined); void refreshFeedback(); void inspect.refetch();
        }}>{t("codeReview.round.refresh")}</Button>
        <Button data-modal-focus size="small" variant="ghost" onClick={close}>{t("codeReview.editor.close")}</Button>
      </header>
      <p className="code-round-origin" title={round.path}>
        {round.path.split(/[\\/]/).pop()} · {round.label ?? round.branch ?? "HEAD"} · {round.head.slice(0, 8)} → {t("codeReview.round.disk")}
        {snapshot?.head && " " + snapshot.head.slice(0, 8)}
      </p>
      {inspect.isFetching ? <p role="status">{t("codeReview.round.loading")}</p>
        : (error || incomplete) ? <p role="alert">{t(`codeReview.round.${error ?? (old ? "stale" : snapshot?.diverged ? "diverged" : "limited")}`)}</p>
        : (!run || running) && <p role="status">{t(running ? "codeReview.round.wait" : "codeReview.round.draft")}</p>}
      <div className="code-round-body">
        <div className="code-round-list">
          <h3>{t("codeReview.round.feedback", { remaining, total: items.length })}</h3>
          {items.map((item, i) => <button key={i} type="button" aria-pressed={active === i}
            onClick={() => setChoice({ path: item.path, index: i })}>
            <strong>{item.path || t("codeCi.task")}{item.line && " · L" + item.line}</strong>
            <span>{sources?.[i]?.text || (sources && !sources[i] ? t("codeReview.round.replaced") : t("codeReview.commentsPanel.noNoteText"))}</span>
            <small>{t(`codeReview.round.decision.${currentDecision(i)}`)}</small>
          </button>)}
          <h3>{t("codeReview.round.files", { count: rows.filter(r => r.status === "changed").length })}</h3>
          {rows.filter(r => r.status !== "same").map(entry =>
            <button type="button" key={entry.path} aria-pressed={selected.path === entry.path && active === undefined}
              onClick={() => setChoice({ path: entry.path })}>
              <strong>{entry.path}</strong>
              <span>{t(entry.status === "unknown" ? "codeReview.round.unknown" : entry.after?.state === "missing" ? "codeReview.round.deleted"
                : entry.before?.state === "missing" ? "codeReview.round.added" : "codeReview.round.changed")}
                {!entry.related && " · " + t("codeReview.round.extra")}</span>
            </button>)}
          {snapshot && !incomplete && !rows.some(r => r.status !== "same") && <p>{t("codeReview.round.noChanges")}</p>}
        </div>
        <div className="code-round-reader">
          {active !== undefined && <div className="code-round-feedback">
            <strong>{sources?.[active]?.text || (sources && !sources[active] ? t("codeReview.round.replaced") : t("codeReview.commentsPanel.noNoteText"))}</strong>
            {external && <Button variant="ghost" size="small" onClick={() => void openPlatformExternalUrl(external.url)}>
              {t("codeCi.origin")}</Button>}
            {comment && <span>{line ? t("codeReview.round.currentLine", { line }) : t("codeReview.round.lostLine")}</span>}
          </div>}
          {row && before !== undefined && after !== undefined ?
            <CodeReviewReader key={JSON.stringify([snapshot?.revision, selected.path, active])} path={selected.path} original={before}
              text={after} lineCommentsEnabled={false} heading={<span title={selected.path}>{selected.path}</span>}
              comparison={t(row.status === "same" ? "codeReview.round.same" : before === after ? "codeReview.round.metadata" : "codeReview.round.direction")}
              onCopy={onCopy} arrival={arrival} />
            : !selected.path && external ? <p>{t("codeCi.taskHint")}</p>
            : <p>{t(inspect.isFetching ? "codeReview.round.loading" : "codeReview.round.missing")}</p>}
          {active !== undefined && sources?.[active] && <div className="code-round-decisions">
            <span>{t(`codeReview.round.decision.${currentDecision(active)}`)}</span>
            {currentDecision(active) === "history" ? null : currentDecision(active) === "accepted" ?
              <Button size="small" disabled={locked} onClick={() => void revisit(active, "reopened")}>{t("codeReview.commentsPanel.reopen")}</Button>
              : <>
                <Button size="small" disabled={locked || currentDecision(active) === "returned"} onClick={() => void revisit(active, "returned")}>{t("codeReview.round.return")}</Button>
                <Button size="small" disabled={locked} variant="primary" onClick={() => void revisit(active, "accepted")}>{t("codeReview.round.accept")}</Button>
              </>}
          </div>}
        </div>
      </div>
      {!incomplete && snapshot && row && run && !running && !inspect.isFetching &&
        (active === undefined || (sources?.[active] && !newer.has(items[active].version))) &&
        <CodeReferenceLinks source={{
          api, projectId, path: selected.path, branch: snapshot.branch, indexRevision: snapshot.indexRevision, head: snapshot.head,
          key: JSON.stringify([round.id, run.id, snapshot.revision, active, active === undefined ? null : items[active].version]),
          round: {
            reviewKey: round.reviewKey, taskId: round.taskId, taskRevision: round.taskRevision, base: round.base,
            revision: snapshot.revision, before: row.before, after: row.after, line: line ?? (active === undefined ? undefined : items[active].line),
            async validate() {
              const records = readRounds(true);
              const saved = records.find(item => item.id === round.id);
              if (saved?.run?.id !== run.id) return false;
              if (active === undefined) return true;
              return !supersededItems(round, records).has(items[active].version)
                && !!(await itemSources(round))[active];
            },
          },
        }} />}
      <CodeRoundEvidence task={task} projectPath={projectPath} repoKey={round.repoKey} path={round.path}
        running={running} runId={run?.id} startedAt={run?.startedAt ?? round.createdAt} head={snapshot?.head ?? null}
        fingerprint={incomplete || inspect.isFetching || running ? undefined : fingerprint} />
      <footer>
        {!running && (deleting ? <>
          <span>{t("codeReview.round.forgetHint")}</span>
          <Button size="small" disabled={busy} onClick={() => setDeleting(false)}>{t("codeReview.cancel")}</Button>
          <Button size="small" variant="danger" disabled={busy} onClick={() => {
            try { forgetRound(round.id); close(); } catch { setError("storage"); }
          }}>{t("codeReview.round.forget")}</Button>
        </> : <Button size="small" variant="ghost" disabled={busy} onClick={() => setDeleting(true)}>{t("codeReview.round.forget")}</Button>)}
        {round.pull && !run && newer.size === 0 && onSend && !deleting && <Button size="small" busy={busy} onClick={() => void restore()}>
          {t("codeCi.restore")}</Button>}
        {returned > 0 && onSend && !deleting && <Button variant="primary" size="small" disabled={locked} onClick={() => void resend()}>
          {t("codeReview.round.resend", { count: returned })}</Button>}
      </footer>
      <DialogGrip windowKey="code-round" minWidth={520} />
    </div>
  </ModalSurface>;
}
