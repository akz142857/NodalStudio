import { useQuery } from "@tanstack/react-query";
import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "../../design-system/Button";
import { DialogGrip } from "../../design-system/DialogGrip";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useI18n } from "../../i18n";
import type { CodeReviewGit } from "../../platform/code-review";
import { githubGetTaskDetail, type GitHubTaskItem, type TaskStatusInput } from "../../platform/github";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { inCheckout } from "../agents/task-acceptance";
import { SampleSummary } from "../code-graph/CodeDatabaseReview";
import { CodeDatabaseContext } from "../code-graph/code-database-session";
import type { AgentTaskRecord } from "./agents/agent-types";
import { ProjectTests } from "./CodeRoundEvidence";
import { hasPendingCodeEdits } from "./code-edit-store";
import { itemSources, reviewFingerprint, type RoundContext } from "./code-review-rounds";
import { atLocation, readRounds, roundRevision, roundStoreFailed, subscribeRounds, supersededItems } from "./code-round-store";
import { checkResult, checkTone } from "../../lib/github-sync/checks";
import { refreshDeliveryChecks, useLiveCheckResult } from "../../lib/github-sync/hooks";
import { liveStatusKey, makeGitHubItemKey } from "../../lib/github-sync/query-keys";
import { matchingSample, type BoundSample } from "./delivery-samples";
import "./code-delivery.css";

type Pull = Pick<TaskStatusInput, "host" | "owner" | "repo" | "number">;

interface Props {
  context: RoundContext;
  reviewKey: string;
  watchKey: string;
  notesKey: string;
  rangeBase?: string;
  rangeHead?: string;
  incremental?: boolean;
  projectPath: string;
  tasks: readonly AgentTaskRecord[];
  git: CodeReviewGit;
  staged: number;
  incomplete: boolean;
  comments: number;
  pr: Pull | null;
  accountId: string | null;
  offline: boolean;
  sample?: BoundSample;
  onInspectPr?: (item: GitHubTaskItem) => void;
  onComments(this: void): void;
  onRefresh(this: void): void;
}

const queryOptions = {
  networkMode: "always", retry: false, gcTime: 0, staleTime: 0,
  refetchOnWindowFocus: false, refetchOnReconnect: false,
} as const;

function PullChecks({ pr, head, accountId, offline, nonce, onInspectPr }: Pick<Props, "pr" | "accountId" | "offline" | "onInspectPr"> & { head?: string | null; nonce: number }) {
  const { t } = useI18n();
  const mounted = useRef(false);
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function inspect() {
    if (!pr || !head || offline || opening || !onInspectPr) return;
    setOpening(true);
    setFailed(false);
    try {
      const { host, owner, repo, number } = pr;
      const detail = await githubGetTaskDetail({ host, owner, repo, number, kind: "pr", accountId, forceRefresh: true });
      const item = detail.item;
      if (detail.fromCache || item.kind !== "pr" || item.host !== host || item.owner !== owner ||
        item.repo !== repo || item.number !== number || item.headSha !== head) throw new Error("changed");
      if (mounted.current) onInspectPr(item);
    } catch { setFailed(true); }
    finally { setOpening(false); }
  }
  const checks = useQuery({
    ...queryOptions,
    queryKey: ["code-delivery-checks", pr?.host, pr?.owner, pr?.repo, pr?.number, head, accountId, nonce],
    enabled: Boolean(pr && head && !offline),
    queryFn: ({ signal }) => pr && head ? refreshDeliveryChecks({
      host: pr.host, owner: pr.owner, repo: pr.repo, number: pr.number, kind: "pr", accountId,
      knownHeadSha: head,
    }, signal) : null,
  });
  const itemKey = pr && !offline ? liveStatusKey(makeGitHubItemKey(pr.host, pr.owner, pr.repo, "pr", pr.number), accountId) : "";
  const status = useLiveCheckResult(itemKey, checks.data ?? undefined);
  const result = !pr ? "noPr" : offline ? "offline" : !head || checks.isError ? "unknown"
    : checks.isFetching || !checks.isFetchedAfterMount || !status ? "loading"
    : checkResult(status, pr.number, head);
  return <div>
    <dt>CI {pr && <span>· {pr.owner}/{pr.repo} #{pr.number}</span>}</dt>
    <dd data-result={result} role="status">{t(`codeDelivery.ci.${result}`)}
      {status?.checksSyncedAt && ["passed", "failed", "pending"].includes(result) &&
        <small> · {new Date(status.checksSyncedAt).toLocaleTimeString()}</small>}
      {result === "failed" && status?.checks.filter(c => checkTone(c) === "failure").map((c, i) =>
        <p key={i}>{c.name} · {c.conclusion}</p>)}
      {pr && onInspectPr && !offline && head && result !== "loading" && result !== "mismatch" &&
        <Button size="small" variant="ghost" busy={opening} onClick={() => void inspect()}>{t("codeCi.inspect")}</Button>}
      {failed && <p role="alert">{t("codeCi.unavailable")}</p>}
    </dd>
  </div>;
}

async function reviewCounts(ctx: RoundContext, key: string, revision: string) {
  const records = readRounds(true);
  if (roundStoreFailed()) throw new Error("storage");
  const rounds = records.filter(r => atLocation(r, ctx) && r.reviewKey === key && r.base === ctx.base
    && r.taskId === ctx.taskId && r.taskRevision === ctx.taskRevision);
  let pending = 0;
  let continued = 0;
  let total = 0;
  let startedAt = 0;
  for (const round of rounds) {
    const newer = supersededItems(round, rounds);
    const allNewer = supersededItems(round, records);
    const sources = await itemSources(round);
    startedAt = Math.max(startedAt, round.run?.startedAt ?? 0);
    round.items.forEach(({ decision, version }, index) => {
      if (newer.has(version)) return;
      // The original comment is shared. Only its newest round allows a
      // decision, even if that round belongs to a different task or base.
      if (allNewer.has(version)) {
        continued++;
        return;
      }
      total++;
      if (!round.run || decision?.kind !== "accepted" || decision.revision !== revision || sources[index]?.open !== false) pending++;
    });
  }
  return { total, pending, continued, startedAt };
}

async function inspectCheckout(ctx: RoundContext, head: string | null | undefined, key: string, withTask: boolean) {
  const { api, projectId, path, branch, indexRevision } = ctx;
  if (!api.reviewRound || !head || hasPendingCodeEdits(api)) throw new Error("unavailable");
  const read = api.reviewRound;
  const snapshot = async () => {
    const state = await read(projectId, { paths: [], metadataOnly: true });
    if (state.limited || state.diverged || !state.revision || state.branch !== branch || state.head !== head
      || state.indexRevision !== indexRevision || hasPendingCodeEdits(api)) throw new Error("stale");
    return state.revision;
  };
  const revision = await snapshot();
  const [counts, fingerprint] = await Promise.all([
    reviewCounts(ctx, key, revision).catch(() => undefined),
    withTask ? reviewFingerprint(path, head).catch(() => undefined) : undefined,
  ]);
  if (revision !== await snapshot() || (await api.current())?.id !== projectId || hasPendingCodeEdits(api)) {
    throw new Error("stale");
  }
  return { revision, fingerprint, counts };
}

export function CodeDeliveryCheck(props: Props) {
  const { t } = useI18n();
  const [open, show] = useState(false);
  return <>
    <button type="button" className="code-delivery-entry" aria-haspopup="dialog" onClick={() => show(true)}>
      <ActionIcon name="taskCheck" /><span>{t("codeDelivery.title")}</span><ActionIcon name="chevronRight" />
    </button>
    {open && <Checklist {...props} onClose={() => show(false)} />}
  </>;
}

function Checklist({ context: ctx, watchKey, reviewKey, notesKey, git, tasks, staged, incomplete, projectPath,
  sample, comments, offline, accountId, pr, rangeBase, rangeHead, incremental, onClose, onRefresh, onComments, onInspectPr }: Props & { onClose(this: void): void }) {
  const { t } = useI18n();
  const db = useContext(CodeDatabaseContext);
  const version = useSyncExternalStore(subscribeRounds, roundRevision);
  const [nonce, refresh] = useState(0);
  const task = tasks.find(item => item.id === ctx.taskId && item.revision === ctx.taskRevision
    && item.stage !== "done" && inCheckout(item, ctx.repoKey, ctx.path));
  const ref = task?.externalRef;
  const number = ref?.kind === "pr" ? ref.number : ref?.linkedPrNumber;
  const pull = pr ?? (ref && number ? { host: ref.host, owner: ref.owner, repo: ref.repo, number } : null);
  const head = ctx.prHead ?? rangeHead ?? git.head;
  const local = !incomplete && !!head && git.head === head;
  const base = rangeBase ?? ctx.base;
  const inspection = useQuery({
    ...queryOptions,
    queryKey: ["code-delivery", ctx.projectId, ctx.path, ctx.branch, ctx.base, ctx.repoKey, reviewKey, head, watchKey,
      notesKey, task?.id, task?.revision, version, nonce],
    enabled: local,
    queryFn: () => inspectCheckout(ctx, head, reviewKey, !!task),
  });
  const proof = local && inspection.isFetchedAfterMount && !inspection.isFetching && !inspection.isError ? inspection.data : undefined;
  const receipt = matchingSample(sample, proof?.revision, version);
  const counts = proof?.counts;
  const unavailable = t(!incomplete && pr && git.head !== head ? "codeDelivery.otherHead"
    : local && inspection.isFetching ? "codeDelivery.loading" : "codeDelivery.stale");
  return <ModalSurface label={t("codeDelivery.title")} onDismiss={onClose}>
    <section className="code-delivery ds-surface">
      <header>
        <strong>{t("codeDelivery.title")}</strong>
        <Button size="small" onClick={() => { refresh(n => n + 1); onRefresh(); }}>{t("codeReview.round.refresh")}</Button>
        <IconButton icon="close" label={t("codeSplit.close")} onClick={onClose} />
      </header>
      <div className="code-delivery-body" tabIndex={0}>
        <p>{pr ? `${pr.owner}/${pr.repo} #${pr.number}` : ctx.branch ?? "HEAD"} · <code title={head ?? ""}>
          {base && `${base.slice(0, 8)} → `}{head?.slice(0, 8) ?? t("codeReview.round.unknown")}</code></p>
        {incremental && <p>{t("codeDelivery.incremental")}</p>}
        <dl>
          <div>
            <dt>{t("codeDelivery.staging")}</dt>
            <dd>{proof ? t("codeDelivery.staged", { count: staged, revision: ctx.indexRevision.slice(0, 8) }) : unavailable}</dd>
          </div>
          <div>
            <dt>{t("codeDelivery.review")}</dt>
            <dd>
              <Button size="small" variant="ghost" onClick={() => { onClose(); onComments(); }}>
                {t("codeDelivery.open", { count: comments })}
              </Button>
              {!proof ? <p>{unavailable}</p> : !counts ? <p>{t("codeDelivery.failedRead")}</p> : <>
                {counts.total + counts.continued === 0 && <p>{t("codeDelivery.noRounds")}</p>}
                {counts.total > 0 && <p>{t("codeDelivery.pending", { pending: counts.pending, total: counts.total })}</p>}
                {counts.continued > 0 && <p>{t("codeDelivery.continued", { count: counts.continued })}</p>}
              </>}
            </dd>
          </div>
          <div>
            <dt>{t("codeDelivery.tests")}{task && <span> · {task.title}</span>}</dt>
            <dd>{!task ? t("codeDelivery.noTask") : proof?.fingerprint && counts ?
              <ProjectTests delivery task={task} repoKey={ctx.repoKey} path={ctx.path} projectPath={projectPath} head={head ?? null}
                fingerprint={proof.fingerprint} startedAt={counts.startedAt} /> : !proof ? unavailable : t("codeReview.roundEvidence.stale")}</dd>
          </div>
          <PullChecks key={JSON.stringify([pull, head, accountId, offline, nonce])} onInspectPr={onInspectPr && (item => {
            onClose(); onInspectPr(item);
          })} pr={pull} head={head} accountId={accountId} offline={offline} nonce={nonce} />
          <div>
            <dt>{t("codeDelivery.database")}{db && <span> · {db.sourceLabel && db.sourceLabel + " / "}{db.snapshot.database.name}</span>}</dt>
            <dd>{!proof ? unavailable : db && receipt ? <SampleSummary receipt={receipt} /> : t("codeDelivery.noSample")}</dd>
          </div>
        </dl>
        <p>{t("codeDelivery.scope")}</p>
      </div>
      <DialogGrip windowKey="code-delivery" minWidth={420} />
    </section>
  </ModalSurface>;
}
