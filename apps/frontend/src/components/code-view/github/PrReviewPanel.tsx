import { createContext, useContext, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "../../../design-system/Button";
import { DialogGrip } from "../../../design-system/DialogGrip";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import { checkTone } from "../../../lib/github-sync/checks";
import { parseGitHubError, type GitHubCheckItem, type GitHubTaskItem } from "../../../platform/github";
import { useCodeExitGuard } from "../use-code-exit-guard";
import type { PrFeedback } from "./pr-feedback";
import {
  originalUrl, readReview, requiredChecks, reviewCheckPassed, sendReview, threadFeedback,
  type ReviewAction, type ReviewSnapshot, type ReviewThread,
} from "./pr-review";
import "./pr-review.css";

interface Props {
  item: GitHubTaskItem;
  checks: readonly GitHubCheckItem[];
  accountId: string | null;
  offline: boolean;
  matched: boolean;
  openExternal: (url: string) => void;
  onChanged: () => void;
  onRequestFix?: (item: GitHubTaskItem, feedback: PrFeedback[], accountId?: string) => void;
}

type Draft = { kind: "review" } | { kind: "reply" | "resolve"; thread: ReviewThread };
type DetachedDraft = { body: string; attempted: boolean };
const RecoverDraft = createContext<((draft: DetachedDraft) => void) | undefined>(undefined);

// Account refresh resets the detail query and can unmount the entire PR while
// typing. Keep only the user's own text. Never transfer the former PR or sender.
export function ReviewDraftBoundary({ children }: { children: ReactNode }) {
  const [copy, setCopy] = useState<DetachedDraft>();
  const { t } = useI18n();
  const field = useRef<HTMLTextAreaElement>(null);
  const select = () => { field.current?.focus(); field.current?.select(); };
  useCodeExitGuard(!!copy, select);
  return <RecoverDraft.Provider value={setCopy}>
    {children}
    {copy && <ModalSurface label={t("prReview.detached")} onDismiss={select}>
      <div className="code-task-modal pr-review-composer ds-surface">
        <h2 className="code-task-modal-title">{t("prReview.detached")}</h2>
        <div className="code-task-modal-field">
          <textarea ref={field} data-modal-focus aria-label={t("prReview.detached")} readOnly value={copy.body} />
        </div>
        {copy.attempted && <div role="alert">{t("prReview.checkSent")}</div>}
        <div className="pr-review-bar">
          <Button onClick={select}>{t("prReview.selectText")}</Button>
          <Button variant="danger" onClick={() => setCopy(undefined)}>{t("codeReview.discardDraftConfirm")}</Button>
        </div>
        <DialogGrip windowKey="pr-review-draft" minWidth={420} />
      </div>
    </ModalSurface>}
  </RecoverDraft.Provider>;
}

interface Preview {
  draft: Draft;
  item: GitHubTaskItem;
  snapshot: ReviewSnapshot;
  requestId: number;
}

function MergeConditions({ pull, checks, stale, onOpenPull }: {
  pull: ReviewSnapshot["pull"]; checks: Props["checks"]; stale: boolean; onOpenPull: () => void;
}) {
  const { t } = useI18n();
  const rule = pull.baseRef?.branchProtectionRule;
  const { incomplete, required, passed, missing } = requiredChecks(pull);
  // GitHub's review rollup can lag behind the checks endpoint even on a fresh read.
  // The rollup has no app/suite IDs. A namesake failure may belong to an optional job.
  const successes = new Set(required.filter(reviewCheckPassed).map(check => check.name));
  const conflicts = new Set(checks.filter(check => successes.has(check.name) && checkTone(check) !== "success").map(check => check.name));
  const ambiguous = [...conflicts].some(name => checks.filter(check => check.name === name).length > 1
    || (pull.statusCheckRollup?.contexts.nodes.filter(check => check.name === name).length ?? 0) > 1);
  const hideChecks = stale || conflicts.size > 0;
  const approval = pull.reviewDecision === "APPROVED" ? t("prReview.approved")
    : pull.reviewDecision === "CHANGES_REQUESTED" ? t("prReview.changes")
    : pull.reviewDecision === "REVIEW_REQUIRED" ? t("prReview.needed") : t("prReview.unspecified");
  const unresolved = pull.reviewThreads.nodes.filter(thread => !thread.isResolved).length;

  return <>
    <dl className="pr-review-conditions">
      <div><dt>{t("prReview.head")}</dt><dd><code>{pull.headSha.slice(0, 12)}</code> · {pull.isDraft ? t("prReview.draft") : pull.state}</dd></div>
      <div><dt>{t("prReview.approval")}</dt><dd>{approval}
        {rule?.requiresApprovingReviews && rule.requiredApprovingReviewCount != null && " · " + t("prReview.minimum", { count: rule.requiredApprovingReviewCount })}</dd></div>
      <div><dt>{t("prReview.conflict")}</dt><dd>{pull.mergeable === "CONFLICTING" ? t("prReview.conflicts")
        : pull.mergeable === "MERGEABLE" ? t("prReview.clear") : t("prReview.unspecified")}</dd></div>
      <div><dt>{t(hideChecks ? "prReview.protection" : "prReview.rule")}</dt><dd>
        {rule ? t("prReview.protected") : t("prReview.unspecified")}{!hideChecks && " · " + pull.mergeStateStatus}
      </dd></div>
      {!hideChecks && <div><dt>{t("prReview.required")}</dt><dd>
        {required.length ? t("prReview.checkCount", { passed, total: required.length }) : t("prReview.unspecified")}
        {incomplete && " · " + t("prReview.incomplete")}
      </dd></div>}
      <div><dt>{t("prReview.unresolved")}</dt><dd>{unresolved}
        {pull.reviewThreads.totalCount !== pull.reviewThreads.nodes.length && " · " + t("prReview.incomplete")}</dd></div>
    </dl>
    {hideChecks && <p role="status" className="code-task-detail-section-hint">
      {t(ambiguous ? "prReview.checksAmbiguous" : "prReview.checksChanged")}
      {ambiguous && <Button size="small" variant="ghost" onClick={onOpenPull}>{t("codeReview.tasks.openOnGitHub")}</Button>}
    </p>}
    {!hideChecks && required.length + missing.length > 0 && <details>
      <summary>{t("prReview.showChecks")}</summary>
      {required.map((check, i) => <div key={i}>{check.name} · {check.state ?? check.conclusion ?? check.status ?? t("prReview.unspecified")}</div>)}
      {missing.map(name => <div key={name}>{name} · {t("prReview.unspecified")}</div>)}
    </details>}
    <p className="code-task-detail-section-hint">{t("prReview.scope")}</p>
  </>;
}

function Composer({ session, stale, onCancel, onSent, openExternal }: {
  session: Preview;
  stale: boolean;
  onCancel: (refresh: boolean) => void;
  onSent: () => void;
  openExternal: Props["openExternal"];
}) {
  const { t } = useI18n();
  const { draft, item, snapshot } = session;
  const [body, setBody] = useState("");
  const [preview, setPreview] = useState(draft.kind === "resolve");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<"changed" | "unconfirmed">();
  const sent = useRef(false);
  const dismissed = useRef(false);
  const recover = useContext(RecoverDraft);
  const preserveText = useEffectEvent(() => {
    if (!dismissed.current && body.trim()) recover?.({ body, attempted: sent.current });
  });
  useLayoutEffect(() => () => preserveText(), []);
  const close = () => { dismissed.current = true; onCancel(!!error); };
  const label = t(`prReview.${draft.kind}`);
  const warning = error ?? (stale && !sending ? "draftChanged" : undefined);
  const [discarding, setDiscarding] = useState(false);
  const controls = useRef<HTMLDivElement>(null);
  const dirty = !!body.trim();
  useCodeExitGuard(dirty || sending, () => { if (!sending) setDiscarding(true); });
  const cancel = () => {
    if (sending) return;
    if (dirty) setDiscarding(!discarding);
    else close();
  };
  useLayoutEffect(() => {
    if (discarding) controls.current?.querySelector("button")?.focus();
    else if (dirty) {
      const form = controls.current?.parentElement;
      (form?.querySelector("textarea") ?? controls.current?.querySelector("button"))?.focus();
    }
  }, [discarding, dirty]);
  async function submit() {
    if (!preview || sent.current || error || stale || discarding) return;
    sent.current = true;
    setSending(true);
    const action: ReviewAction = { kind: draft.kind };
    if (draft.kind !== "review") action.threadId = draft.thread.id;
    if (draft.kind !== "resolve") action.body = body;
    try {
      await sendReview(item, snapshot, action);
    } catch (cause) {
      const code = parseGitHubError(cause).code;
      setError(code === "validation" || code === "offline" ? "changed" : "unconfirmed");
      setSending(false);
      return;
    }
    dismissed.current = true;
    onSent();
  }

  return <ModalSurface label={label} onDismiss={cancel}>
    <div className="code-task-modal pr-review-composer ds-surface">
      <h2 className="code-task-modal-title">{label}</h2>
      <div>{item.host}/{item.owner}/{item.repo} #{item.number} · <code>{snapshot.pull.headSha.slice(0, 12)}</code> · @{snapshot.viewer}</div>
      {draft.kind !== "review" && <div>
        <strong>{draft.thread.path}{draft.thread.line && " · L" + draft.thread.line}</strong>
        <blockquote>{draft.thread.comments.nodes[0]?.body}</blockquote>
      </div>}
      {draft.kind === "resolve" ? <p>{t("prReview.resolveHint")}</p>
        : preview && !warning ? <pre>{body}</pre>
        : <label className="code-task-modal-field">
          {t("prReview.compose")}
          <textarea data-modal-focus value={body} readOnly={!!warning || discarding} maxLength={8000} onChange={e => setBody(e.currentTarget.value)} />
        </label>}
      {warning && <div role="alert">{t(warning === "draftChanged" && draft.kind === "resolve" ? "prReview.changed" : `prReview.${warning}`)}
        <Button size="small" onClick={() => openExternal(item.url)}>{t("codeReview.tasks.openOnGitHub")}</Button>
      </div>}
      <div className="pr-review-bar" ref={controls}>
        {discarding ? <>
          <span role="alert">{t("prReview.discard")}</span>
          <Button onClick={cancel}>{t("prReview.keep")}</Button>
          <Button variant="danger" onClick={close}>{t("codeReview.discardDraftConfirm")}</Button>
        </> : <>
          <Button data-modal-focus={draft.kind === "resolve" ? "" : undefined} disabled={sending} onClick={cancel}>
            {t(warning ? "codeReview.editor.close" : "codeReview.cancel")}
          </Button>
          {!warning && (preview ? <>
            {draft.kind !== "resolve" && <Button disabled={sending} onClick={() => setPreview(false)}>{t("prReview.edit")}</Button>}
            <Button variant="primary" busy={sending} onClick={() => void submit()}>{t("prReview.confirm")}</Button>
          </> : <Button variant="primary" disabled={!dirty} onClick={() => setPreview(true)}>{t("prReview.preview")}</Button>)}
        </>}
      </div>
      <DialogGrip windowKey="pr-review" minWidth={420} />
    </div>
  </ModalSurface>;
}

export function PrReviewPanel({ item, checks, accountId, matched, offline, onChanged, openExternal, onRequestFix }: Props) {
  const { t } = useI18n();
  // Bind the rollup to the checks visible when the read started. CI can rerun on
  // the same commit without changing the thread or the identity of a draft.
  const checksKey = useMemo(() => {
    const jobs = checks.map(({ name, runId, statusId, status, conclusion }) =>
      JSON.stringify([name, runId, statusId, status, conclusion]));
    return JSON.stringify([item.checkState, jobs.sort()]);
  }, [item.checkState, checks]);
  const [review, setReview] = useState<{ snapshot: ReviewSnapshot; checksKey: string }>();
  const snapshot = review?.snapshot;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<"changed" | "unavailable">();
  const [session, setSession] = useState<Preview>();
  const [notice, setNotice] = useState(false);
  const [selected, setSelected] = useState<PrFeedback[]>([]);
  const request = useRef(0);
  // A background refresh must invalidate reads and selections without unmounting
  // the original composer, including an outstanding single-attempt write.
  const scope = JSON.stringify([item.baseSha, item.headSha, item.state, matched, offline]);
  const [previousScope, setPreviousScope] = useState(scope);
  if (scope !== previousScope) {
    setPreviousScope(scope);
    setSelected([]);
    setReview(undefined);
    setLoading(false);
    setError(undefined);
  }
  useLayoutEffect(() => () => { request.current++; }, [scope]);
  function compose(draft: Draft) {
    if (snapshot) setSession({ draft, item, snapshot, requestId: request.current });
  }
  async function refresh() {
    const id = ++request.current;
    setLoading(true);
    setError(undefined);
    setSelected([]);
    setReview(undefined);
    try {
      const next = await readReview(item, accountId);
      if (id === request.current) setReview({ snapshot: next, checksKey });
    } catch (cause) {
      if (id === request.current) setError(parseGitHubError(cause).code === "validation" ? "changed" : "unavailable");
    } finally {
      if (id === request.current) setLoading(false);
    }
  }

  const pull = snapshot?.pull;
  const threads = pull?.reviewThreads.nodes ?? [];
  const writable = pull?.state === "OPEN" && !pull.locked && matched;
  return <section className="code-task-detail-section pr-review">
    <header className="code-task-detail-section-bar">
      <h2 className="code-task-detail-section-title">{t("prReview.title")}</h2>
      {offline ? <span>{t("prReview.offline")}</span> : !item.headSha || !item.baseSha ? <span>{t("prReview.changed")}</span> :
        <Button size="small" busy={loading} onClick={() => { setNotice(false); void refresh(); }}>
          {t(snapshot || error ? "prReview.refresh" : "prReview.load")}
        </Button>}
    </header>
    {notice && <span role="status">{t("prReview.done")}</span>}
    {error && <div role="alert">{t(`prReview.${error}`)}
      <Button size="small" onClick={() => openExternal(item.url)}>{t("codeReview.tasks.openOnGitHub")}</Button>
    </div>}
    {snapshot && pull && <>
      <MergeConditions pull={pull} checks={checks} stale={review.checksKey !== checksKey} onOpenPull={() => openExternal(item.url)} />
      {threads.length < pull.reviewThreads.totalCount && <p role="status">{t("prReview.more", { shown: threads.length, total: pull.reviewThreads.totalCount })}
        <Button size="small" variant="ghost" onClick={() => openExternal(item.url)}>{t("codeReview.tasks.openOnGitHub")}</Button></p>}
      <div className="pr-review-bar">
        {writable ? <Button size="small" onClick={() => compose({ kind: "review" })}>{t("prReview.review")}</Button>
          : <span>{t("prReview.readonly")}</span>}
        {selected.length > 0 && onRequestFix && <Button size="small" variant="primary" onClick={() => onRequestFix(item, selected, snapshot.accountId)}>
          {t("prReview.fix", { count: selected.length })}
        </Button>}
      </div>
      {threads.map(thread => {
        const first = thread.comments.nodes[0];
        const original = originalUrl(item, thread);
        const complete = thread.comments.nodes.length === thread.comments.totalCount;
        const feedback = threadFeedback(thread);
        const active = selected.some(f => f.id === thread.id);
        return <article key={thread.id} className="pr-review-thread">
          <div className="pr-review-bar">
            <strong>{thread.path}{thread.line ? " · L" + thread.line : ""}</strong>
            <span>{t(thread.isResolved ? "prReview.resolved" : "prReview.unresolved")}</span>
            {thread.isOutdated && <span>{t("prReview.outdated")}</span>}
          </div>
          <div className="pr-review-bar">
            <code>{first?.originalCommit?.oid.slice(0, 10)} {thread.diffSide}{thread.originalLine && " · L" + thread.originalLine}</code>
            {original && <Button size="small" variant="ghost" onClick={() => openExternal(original)}>{t("prReview.original")}</Button>}
            {first && <Button size="small" variant="ghost" onClick={() => openExternal(first.url)}>{t("codeReview.tasks.openCommentOnGitHub")}</Button>}
          </div>
          {thread.comments.nodes.map(c => <div key={c.id} className="pr-review-comment">
            <strong>@{c.author?.login ?? "ghost"}</strong>
            <pre>{c.body}</pre>
          </div>)}
          {!complete && <p>{t("prReview.more", { shown: thread.comments.nodes.length, total: thread.comments.totalCount })}</p>}
          {writable && complete && !thread.isResolved && <div className="pr-review-bar">
            {thread.viewerCanReply && <Button size="small" onClick={() => compose({ kind: "reply", thread })}>{t("prReview.reply")}</Button>}
            {thread.viewerCanResolve && <Button size="small" onClick={() => compose({ kind: "resolve", thread })}>{t("prReview.resolve")}</Button>}
            {!thread.viewerCanReply && !thread.viewerCanResolve && <span>{t("prReview.limited")}</span>}
            {feedback && onRequestFix &&
              <label className="code-task-modal-checkbox">
                <input type="checkbox" checked={active} onChange={() => setSelected(previous =>
                  active ? previous.filter(f => f.id !== thread.id) : [...previous, feedback])} />
                {t("prReview.select")}
              </label>}
            {!feedback && !thread.isOutdated && <span>{t("prReview.excluded")}</span>}
          </div>}
        </article>;
      })}
    </>}
    {session && <Composer session={session} stale={session.snapshot !== snapshot} openExternal={openExternal}
      onCancel={reload => {
        setSession(undefined);
        if (reload && session.requestId === request.current) void refresh();
      }}
      onSent={() => {
        setSession(undefined);
        setNotice(true);
        if (session.requestId === request.current) { onChanged(); void refresh(); }
      }} />}
  </section>;
}
