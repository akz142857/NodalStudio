import { useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { computeWorkspaceDiffFingerprint } from "../../platform/agent-cli-driver";
import { NATIVE_TOOL_LABELS, supportsEnforcedReadOnly, type AgentNativeTool, type ReviewEngine } from "../../platform/agent-engine-registry";
import type { ProjectPipeline } from "../../platform/agent-pipeline";
import { signalLeadDemand } from "../../platform/lead-execution";
import { ActionIcon } from "../ActionIcon";
import { AgentContentCanvas } from "./renderer";
import { AgentEngineBrandIcon } from "./model-picker/AgentEngineBrandIcon";
import type { ResolvedAgentRuntime } from "./model-picker/engine-capabilities";
import { ProposalCard } from "./LeadProposal";
import { LeadFollowUpPanel } from "./LeadFollowUpPanel";
import { LeadRecoveryStrip } from "./LeadRecoveryStrip";
import {
  buildEngineUnavailableScenario,
  buildParentRepoOrDirtyScenario,
} from "./lead-error-recovery";
import { MilestonePlanner, type MilestoneInspectRequest } from "./MilestonePlanner";
import { LeadExecution } from "./lead-execution-context";
import { agentLabel, busyProposal, proposalAgent, queuedProposal } from "./lead-proposal";
import { nextDiscussion, nextProposal, type Discussion } from "./lead-discussion";
import { formatCollaborationSummary } from "./pipeline-team";
import { useChatExecution } from "./use-chat-execution";
import "./lead-discussion.css";

export function LeadTopics({ store, onOpenTopic }: { store: Discussion; onOpenTopic?: () => void }) {
  const { t } = useI18n();
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  const working = new Set(state.turns.filter(turn => turn.status === "running" || turn.status === "queued").map(turn => turn.topic));
  const unread = new Set(state.turns.filter(turn => turn.unread).map(turn => turn.topic));
  function openTopic(id: string) {
    store.select(id);
    onOpenTopic?.();
  }
  return <nav className="lead-topics" aria-label={t("lead.topics")}>
    {state.proposals.filter(plan => busyProposal(plan) || queuedProposal(plan)).map(plan =>
      <button type="button" className="lead-topic" key={plan.id} onClick={() => openTopic(plan.topic)}>
        <span>{t(plan.status.startsWith("review") ? "proposal.reviewer" : "lead.chat")} · {agentLabel(proposalAgent(plan))}</span>
        <small>{t(`proposal.${plan.status}`)}</small>
      </button>)}
    <header><strong>{t("lead.topics")}</strong>
      <Button variant="ghost" size="small" onClick={() => openTopic("new")} aria-pressed={state.view === "new"}>
        <ActionIcon name="add" />{t("lead.new")}
      </Button>
    </header>
    {state.topics.map(topic =>
      <button type="button" key={topic.id} className="lead-topic" aria-current={state.view === topic.id}
        title={topic.title} onClick={() => openTopic(topic.id)}>
        <span>{topic.title}</span>
        {working.has(topic.id) && <small>{t("lead.pending")}</small>}
        {unread.has(topic.id) && <i aria-label={t("lead.unread")} />}
      </button>)}
  </nav>;
}

interface Props {
  store: Discussion;
  name: string;
  repoKey: string;
  engines: AgentNativeTool[];
  lead?: ResolvedAgentRuntime;
  blocked: boolean;
  visible: boolean;
  open: boolean;
  pipeline?: ProjectPipeline;
  loading: boolean;
  unavailable: boolean;
  otherTurns: AgentNativeTool[];
  git: boolean;
  root: string;
  inputId: string;
  milestoneRequest?: MilestoneInspectRequest | null;
  onConsumeMilestoneRequest?: (nonce: number) => void;
  onCopy: (value: string) => void;
}

export function LeadDiscussion({
  store,
  name,
  repoKey,
  engines,
  lead,
  blocked,
  visible,
  open,
  pipeline,
  loading,
  unavailable,
  otherTurns,
  git,
  root,
  inputId,
  milestoneRequest,
  onConsumeMilestoneRequest,
  onCopy,
}: Props) {
  const { t } = useI18n();
  const leadProject = useContext(LeadExecution);
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  const { turns, topics, view, saveFailed } = state;
  const current = topics.find(topic => topic.id === (view === "all" ? state.current : view));
  const draft = state.drafts[view] ?? "";
  const tool = lead && supportsEnforcedReadOnly(lead.tool) ? lead.tool : undefined;
  const baseline = useQuery({
    queryKey: ["discussion-baseline", root], queryFn: () => computeWorkspaceDiffFingerprint(root),
    enabled: open && visible && (git || !!pipeline), retry: false, networkMode: "always",
  });
  const reviewers = engines.filter(supportsEnforcedReadOnly);
  const author = tool ? { tool, model: lead?.model ?? null } : undefined;
  const occupied = [...otherTurns, ...state.proposals.filter(busyProposal).map(plan => proposalAgent(plan).tool)];
  const eligible = turns.filter(turn => turn.status !== "queued" || (turn.tool === tool && turn.model === lead?.model));
  const pending = nextDiscussion(eligible, pipeline, occupied);
  const stage = !pending && author ? nextProposal(state.proposals, turns, pipeline, occupied, author, reviewers) : undefined;
  const recent = new Map(turns.filter(turn => turn.status === "done").map(turn => [turn.topic, turn.id]));
  const waiting = new Set(turns.filter(turn => turn.status === "running" || turn.status === "queued").map(turn => turn.topic));
  const active = view === "all" ? turns : turns.filter(turn => turn.topic === view);
  const disabled = !tool || blocked || saveFailed || unavailable;
  const demand = !disabled && !pending && pipeline?.runs.some(run => run.state === "claimed" || run.state === "running") && eligible.find(turn => turn.status === "queued"
    && !eligible.some(item => item.status === "running" && item.topic === turn.topic));
  useEffect(() => {
    if (!demand) return;
    const signal = (waiting: boolean) => signalLeadDemand(root, repoKey, demand.tool, demand.id, waiting).catch(() => undefined);
    void signal(true);
    const timer = setInterval(() => void signal(true), 2000);
    return () => {
      clearInterval(timer);
      // The native transaction swaps this hint for the actual seat. Retain it
      // while the renderer saves the prompt before launch.
      const turn = store.snapshot().turns.find(item => item.id === demand.id);
      if (turn?.status !== "running" && turn?.status !== "queued") void signal(false);
    };
  }, [demand, repoKey, root, store]);
  const [moving, setMoving] = useState<string>();
  const [showMilestones, setShowMilestones] = useState(false);
  const [trackedRepoKey, setTrackedRepoKey] = useState(repoKey);
  const [localMilestoneReq, setLocalMilestoneReq] = useState<MilestoneInspectRequest | null>(null);
  const localMilestoneNonce = useRef(0);
  const [milestoneNavNotice, setMilestoneNavNotice] = useState<string | null>(null);
  const [handledExternalReqKey, setHandledExternalReqKey] = useState<string | null>(null);

  if (trackedRepoKey !== repoKey) {
    setTrackedRepoKey(repoKey);
    setLocalMilestoneReq(null);
    setMilestoneNavNotice(null);
    setHandledExternalReqKey(null);
  }

  const externalReqKey =
    open && milestoneRequest && milestoneRequest.repoKey === repoKey
      ? `${milestoneRequest.repoKey}:${milestoneRequest.milestoneId}:${milestoneRequest.nonce}`
      : null;
  const externalReqMatched = Boolean(
    externalReqKey &&
      milestoneRequest &&
      (pipeline?.milestones ?? []).some(
        item => item.milestone.id === milestoneRequest.milestoneId && item.milestone.repoKey === repoKey,
      ),
  );
  if (externalReqKey && handledExternalReqKey !== externalReqKey) {
    setHandledExternalReqKey(externalReqKey);
    if (externalReqMatched) {
      setMilestoneNavNotice(null);
      setShowMilestones(true);
    } else {
      setMilestoneNavNotice(t("leadUx.milestone.targetMissing"));
    }
  }
  useEffect(() => {
    if (!open || !milestoneRequest || milestoneRequest.repoKey !== repoKey) return;
    if (externalReqMatched) return;
    onConsumeMilestoneRequest?.(milestoneRequest.nonce);
  }, [externalReqMatched, milestoneRequest, onConsumeMilestoneRequest, open, repoKey]);
  // A new reply moves the proposal card to a different message. Keep choices with the topic.
  const [choices, setChoices] = useState<Record<string, ReviewEngine>>({});
  // Browsing the board or another view does not revoke a submitted command.
  const chat = useChatExecution(store, author, reviewers, !disabled && !loading, choices);
  const [history, setHistory] = useState({ view, limit: 50 });
  const limit = history.view === view ? history.limit : 50;
  const log = useRef<HTMLDivElement>(null);
  const footer = useRef<HTMLElement>(null);
  const previousHeight = useRef(0);
  useLayoutEffect(() => {
    if (previousHeight.current && log.current) {
      log.current.scrollTop += log.current.scrollHeight - previousHeight.current;
      previousHeight.current = 0;
    }
  }, [limit]);
  const titles = new Map(topics.map(topic => [topic.id, topic.title]));
  const follow = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const [dismissedBaselineKey, setDismissedBaselineKey] = useState<string | null>(null);
  const savedViewState = useRef(
    new Map<
      string,
      {
        scrollTop: number;
        follow: boolean;
        selectionStart: number | null;
        selectionEnd: number | null;
        focused: boolean;
      }
    >(),
  );
  const liveScrollByView = useRef(
    new Map<string, { scrollTop: number; follow: boolean }>(),
  );
  const liveComposerByView = useRef(
    new Map<
      string,
      {
        selectionStart: number | null;
        selectionEnd: number | null;
        focused: boolean;
      }
    >(),
  );
  const prevVisRef = useRef<{ visible: boolean; open: boolean; view: string }>({
    visible,
    open,
    view,
  });
  // Keep standalone sticky per topic view so follow-ups do not silently lose the flag.
  const [standaloneByView, setStandaloneByView] = useState<Record<string, boolean>>({});
  const activeTopicId = view === "all" ? state.current : view === "new" ? "new" : view;
  const topicHasStandalone = activeTopicId !== "new"
    && turns.some(turn => turn.topic === activeTopicId && turn.standalone);
  const standaloneChecked = standaloneByView[activeTopicId] ?? topicHasStandalone;
  // Older WebKit versions lack field-sizing. Refit restored drafts and
  // wrapped lines when the sidebar changes the available width.
  useLayoutEffect(() => {
    const node = input.current;
    if (!node || !visible || !open || globalThis.CSS?.supports?.("field-sizing", "content")) return;
    let width = -1;
    const fit = () => {
      if (width === node.clientWidth) return;
      node.style.height = "auto";
      node.style.height = node.scrollHeight + "px";
      width = node.clientWidth;
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  }, [draft, visible, open]);
  const last = active.at(-1);
  const hasActiveTurns = active.length > 0;
  // The log extends behind the composer. Reserve its measured height only at the end.
  useLayoutEffect(() => {
    const footerNode = footer.current;
    const logNode = log.current;
    if (!open || !visible || !footerNode || !logNode) return;

    const syncFooterSpace = () => {
      const height = Math.ceil(footerNode.getBoundingClientRect().height);
      logNode.style.setProperty("--lead-footer-space", `${height}px`);
    };

    syncFooterSpace();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      syncFooterSpace();
      if (hasActiveTurns && follow.current) logNode.scrollTop = logNode.scrollHeight;
    });
    // Changing the bottom padding resizes the content box, not the scroll viewport.
    observer.observe(footerNode, { box: "border-box" });
    observer.observe(logNode, { box: "border-box" });
    return () => observer.disconnect();
  }, [open, visible, hasActiveTurns]);
  useEffect(() => {
    if (disabled || loading) return;
    if (pending) void chat.run(pending);
    else if (stage) void store.dispatchPlan(stage.id, chat.pending(stage.topic));
  }, [disabled, loading, pending, stage, store, chat]);
  useEffect(() => {
    if (open && visible) store.markRead();
  }, [open, visible, view, store, turns]);
  // Preserve draft selection, scroll offset, and focus across visible/open transitions (including
  // unmount/remount when opening a task or board) and topic switches (always snapshotting the old
  // topic's pre-switch state rather than reading the new topic's draft). Never steal focus on
  // background pipeline or turn updates.
  useLayoutEffect(() => {
    const prev = prevVisRef.current;
    prevVisRef.current = { visible, open, view };
    const wasShown = prev.visible && prev.open;
    const isShown = visible && open;

    const snapshotView = (targetView: string, allowLiveDom: boolean) => {
      const liveScroll = liveScrollByView.current.get(targetView);
      const liveComp = liveComposerByView.current.get(targetView);
      const domLog = allowLiveDom ? log.current : null;
      const domInput = allowLiveDom ? input.current : null;
      const scrollTop = domLog ? domLog.scrollTop : (liveScroll?.scrollTop ?? 0);
      const isFollow = domLog ? follow.current : (liveScroll?.follow ?? true);
      const selectionStart = domInput ? domInput.selectionStart : (liveComp?.selectionStart ?? null);
      const selectionEnd = domInput ? domInput.selectionEnd : (liveComp?.selectionEnd ?? null);
      const focused =
        (domInput != null && document.activeElement === domInput) ||
        Boolean(liveComp?.focused);
      savedViewState.current.set(targetView, {
        scrollTop,
        follow: isFollow,
        selectionStart,
        selectionEnd,
        focused,
      });
    };

    const restoreView = (targetView: string, allowFocusRestore: boolean) => {
      const restored = savedViewState.current.get(targetView);
      if (!restored) {
        follow.current = true;
        if (!hasActiveTurns && log.current) {
          log.current.scrollTop = 0;
        }
        return;
      }
      follow.current = restored.follow;
      if ((!restored.follow || !hasActiveTurns) && log.current) {
        log.current.scrollTop = restored.scrollTop;
        liveScrollByView.current.set(targetView, {
          scrollTop: restored.scrollTop,
          follow: restored.follow,
        });
      }
      const node = input.current;
      if (node) {
        if (allowFocusRestore && restored.focused) {
          node.focus({ preventScroll: true });
        }
        if (restored.selectionStart !== null && restored.selectionEnd !== null) {
          const maxLen = node.value.length;
          const start = Math.min(restored.selectionStart, maxLen);
          const end = Math.min(restored.selectionEnd, maxLen);
          node.setSelectionRange(start, end);
          liveComposerByView.current.set(targetView, {
            selectionStart: start,
            selectionEnd: end,
            focused: document.activeElement === node,
          });
        }
      }
    };

    if (wasShown && !isShown) {
      snapshotView(prev.view, open && prev.view === view);
      return;
    }

    if (prev.view !== view) {
      if (wasShown) {
        // Never read input.current after view already switched to the new topic's draft.
        snapshotView(prev.view, false);
      }
      if (isShown) {
        restoreView(view, !wasShown);
      }
      return;
    }

    if (!wasShown && isShown) {
      restoreView(view, true);
    }
  }, [view, visible, open, hasActiveTurns]);
  useLayoutEffect(() => {
    if (visible && open && hasActiveTurns && log.current && follow.current) {
      log.current.scrollTop = log.current.scrollHeight;
    }
  }, [visible, open, view, last, active.length, hasActiveTurns, state.proposals, draft]);

  function submit() {
    if (!tool || disabled || !draft.trim()) return;
    follow.current = true;
    const emptySite = !git && !!pipeline && !baseline.data?.headCommit && standaloneChecked;
    if (view === "new" && emptySite) {
      setStandaloneByView(prev => ({ ...prev, new: false }));
    }
    store.send(tool, lead?.model ?? null, emptySite);
    input.current?.focus();
  }
  if (!open) return null;
  const location = t("lead.directory", { path: root });
  const gitStatus = baseline.data?.headCommit
    ? t("lead.baseline", { head: baseline.data.headCommit.slice(0, 9) + (baseline.data.dirtyFiles.length ? " *" : "") })
    : !git ? t(pipeline ? "lead.emptyBase" : "lead.noGit") : null;
  const milestones = pipeline?.milestones ?? [];
  const activeParentTopic = current?.id ?? (view !== "all" && view !== "new" ? view : "milestone-root");
  const confirmedFeedback = active
    .filter(turn => turn.status === "done")
    .slice(-4)
    .map(turn => turn.prompt.trim())
    .filter(Boolean);
  const baselineKey = baseline.data
    ? `${baseline.data.headCommit ?? ""}:${baseline.data.issue ?? ""}:${baseline.data.dirtyFiles.join("|")}`
    : null;
  const baselineRecovery =
    baseline.data &&
    baselineKey !== dismissedBaselineKey &&
    (Boolean(baseline.data.issue) || baseline.data.dirtyFiles.length > 0)
      ? buildParentRepoOrDirtyScenario({
          issue: baseline.data.issue,
          dirtyFiles: baseline.data.dirtyFiles,
        })
      : null;
  const engineRecovery =
    !tool || blocked || unavailable
      ? buildEngineUnavailableScenario({
          rawError: blocked ? "offline" : !tool ? "not installed" : "unavailable",
          engineLabel: lead?.model ?? (lead?.tool ? NATIVE_TOOL_LABELS[lead.tool] : null),
          subreason: blocked ? "offline_or_blocked" : !tool ? "not_installed" : "offline_or_blocked",
        })
      : null;

  const hasFooterNotices = Boolean(
    saveFailed || unavailable || !tool || blocked || engineRecovery || baselineRecovery,
  );

  return <section className="lead-discussion" data-empty={!active.length} aria-label={t("lead.chat")}>
    <header>
      <strong>{name}</strong>
      <span title={root}>{view === "new" ? t("lead.new") : view === "all" ? t("lead.all") : current?.title}</span>
      {pipeline && <Button size="small" variant="ghost" aria-expanded={showMilestones}
        onClick={() => setShowMilestones(openState => !openState)}>
        {t("milestone.toggle", { count: milestones.length })}
      </Button>}
    </header>
    <div ref={log} className="lead-log" onScroll={event => {
      const node = event.currentTarget;
      const isFollowing = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
      follow.current = isFollowing;
      liveScrollByView.current.set(view, { scrollTop: node.scrollTop, follow: isFollowing });
    }}>
      {pipeline?.followUp && <LeadFollowUpPanel
        key={repoKey}
        projectPath={root}
        repoKey={repoKey}
        activeTopicId={activeTopicId || "all"}
        leadEngine={tool}
        leadModel={lead?.model ?? null}
        availableEngines={engines}
        followUp={pipeline.followUp}
        onOpenMilestone={milestoneId => {
          if (
            !milestoneId ||
            !milestones.some(
              item => item.milestone.id === milestoneId && item.milestone.repoKey === repoKey,
            )
          ) {
            setMilestoneNavNotice(t("leadUx.milestone.targetMissing"));
            return;
          }
          setMilestoneNavNotice(null);
          // Use negative nonces for local requests so they never collide with positive external nonces.
          localMilestoneNonce.current -= 1;
          setLocalMilestoneReq({
            repoKey,
            milestoneId,
            nonce: localMilestoneNonce.current,
          });
          setShowMilestones(true);
        }}
        onChanged={() => leadProject?.refresh()}
      />}
      {milestoneNavNotice && (
        <p className="lead-followup-error" role="status" aria-live="polite">
          {milestoneNavNotice}
        </p>
      )}
      {showMilestones && pipeline && <MilestonePlanner
        projectPath={root}
        repoKey={repoKey}
        parentTopic={activeParentTopic}
        goalHint={draft || active.at(-1)?.prompt || current?.title || ""}
        feedbackItems={confirmedFeedback}
        authorizedTurnId={current?.id ? (recent.get(current.id) ?? null) : null}
        collaboration={leadProject?.defaultCollaboration ?? null}
        availableEngines={leadProject?.availableEngines}
        teamChoices={leadProject?.teamChoices}
        defaultLevel={leadProject?.level}
        baseCommit={baseline.data?.headCommit ?? null}
        policy={pipeline.policy}
        milestones={milestones}
        requestedMilestone={
          milestoneRequest && milestoneRequest.repoKey === repoKey
            ? milestoneRequest
            : localMilestoneReq && localMilestoneReq.repoKey === repoKey
              ? localMilestoneReq
              : null
        }
        onConsumeRequestedMilestone={nonce => {
          if (milestoneRequest?.nonce === nonce) {
            onConsumeMilestoneRequest?.(nonce);
          }
          setLocalMilestoneReq(currentReq => (currentReq?.nonce === nonce ? null : currentReq));
        }}
        onChanged={() => leadProject?.refresh()}
      />}
      {!active.length && <div className="lead-welcome">
        <h2>{t("lead.welcome")}</h2>
        <p>{t("lead.intro")}</p>
      </div>}
      {active.length > limit && <Button variant="ghost" size="small" className="lead-older" onClick={() => {
        follow.current = false;
        previousHeight.current = log.current?.scrollHeight ?? 0;
        setHistory({ view, limit: limit + 50 });
      }}>{t("lead.older")}</Button>}
      {active.slice(-limit).map(turn => {
        const running = turn.status === "running";
        const queued = turn.status === "queued";
        const title = titles.get(turn.topic);
        const engineChanged = turn.tool !== tool || turn.model !== lead?.model;
        return <article key={turn.id} className="lead-exchange">
          <header>
            <button type="button" onClick={() => store.select(turn.topic)} title={title}>{title}</button>
            <time>{new Date(turn.created).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</time>
            {!running && !queued && (moving === turn.id ?
              <select aria-label={t("lead.move")} value="" autoFocus onBlur={() => setMoving(undefined)}
                onKeyDown={event => { if (event.key === "Escape") setMoving(undefined); }}
                onChange={event => { store.move(turn.id, event.target.value); setMoving(undefined); }}>
                <option disabled value="">{t("lead.move")}</option>
                <option value="new">{t("lead.new")}</option>
                {topics.filter(item => item.id !== turn.topic).map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
              </select> :
              <Button size="small" variant="ghost" onClick={() => setMoving(turn.id)}>{t("lead.move")}</Button>)}
          </header>
          <div className="lead-question">{turn.prompt}</div>
          {turn.standalone && <small>{t("lead.standalone")}</small>}
          <div className="lead-reply">
            <strong>{name}</strong> <small>{turn.model || NATIVE_TOOL_LABELS[turn.tool]}</small>
            {turn.answer && <AgentContentCanvas text={turn.answer} isStreaming={running} onCopy={onCopy} allowRemoteImages={false} />}
            {(queued || running) && <div className="lead-pending">
              <span role="status">{t(running ? "lead.running" : engineChanged ? "lead.changed" : loading ? "lead.waiting" : "lead.queued")}</span>
              <Button variant="ghost" size="small" onClick={() => void store.stop(turn.id)}>
                {t(queued ? "lead.withdraw" : "lead.stop")}</Button>
            </div>}
            {turn.status === "stopped" && <small>{t("lead.stopped")}</small>}
            {turn.status === "interrupted" && <small>{t("lead.interrupted")}</small>}
            {turn.error && <p role="alert">{turn.error === "cancel_failed" ? t("lead.cancelFailed") :
              turn.error === "empty_reply" ? t("lead.empty") : turn.error}</p>}
            {!running && !queued && turn.status !== "done" && <Button variant="ghost" size="small"
              disabled={!!state.drafts[turn.topic]} onClick={() => { store.select(turn.topic); store.draft(turn.prompt); input.current?.focus(); }}>
              {t("lead.restore")}
            </Button>}
          </div>
          {turn.notice && <p role="status">{turn.notice}</p>}
          {recent.get(turn.topic) === turn.id && (() => {
            const pendingConfirmation = chat.confirmationForTopic(turn.topic);
            if (!pendingConfirmation) return null;
            return <section className="lead-confirm" aria-label={t("lead.confirmCard.title")}>
              <strong>{t("lead.confirmCard.title")}</strong>
              <small>{t("lead.confirmCard.scope", {
                root: pendingConfirmation.projectRoot,
                revision: pendingConfirmation.plan.revision,
                level: pendingConfirmation.terms.level,
              })}</small>
              {pendingConfirmation.terms.collaboration ? (
                <small>{formatCollaborationSummary(pendingConfirmation.terms.collaboration)}</small>
              ) : (
                <small>{t("agentPipeline.pair.auto")}</small>
              )}
              {pendingConfirmation.terms.budget != null && (
                <small>{t("agentPipeline.settings.budget")}: {pendingConfirmation.terms.budget}</small>
              )}
              <small>{t(pendingConfirmation.terms.standalone ? "lead.standalone" : "execution.scope")}</small>
              {pendingConfirmation.reasons.length > 0 && (
                <small>{pendingConfirmation.reasons.map(reason => t(`lead.confirmCard.reason.${reason}`)).join(" · ")}</small>
              )}
              {!!pendingConfirmation.files?.length && (
                <div>{t("execution.keep")}<pre>{pendingConfirmation.files.join("\n")}</pre></div>
              )}
              {pendingConfirmation.error === "cancel_failed" && (
                <small role="alert">{t("lead.cancelFailed")}</small>
              )}
              <div className="proposal-actions">
                <Button size="small" variant="primary" disabled={pendingConfirmation.submitting}
                  onClick={() => void chat.confirmPending(turn.topic)}>
                  {t(pendingConfirmation.submitting ? "execution.pending" : "lead.confirmCard.confirm")}
                </Button>
                <Button size="small" variant="ghost" disabled={pendingConfirmation.submitting}
                  onClick={() => void chat.cancelConfirmation(turn.topic)}>
                  {t("lead.confirmCard.cancel")}
                </Button>
              </div>
            </section>;
          })()}
          {recent.get(turn.topic) === turn.id && <ProposalCard topic={turn.topic} store={store}
            starting={chat.pending(turn.topic)} choice={choices[turn.topic]} onChoose={engine => setChoices(old => ({ ...old, [turn.topic]: engine }))}
            plans={state.proposals.filter(plan => plan.topic === turn.topic)} author={author} engines={reviewers}
            disabled={disabled || waiting.has(turn.topic) || turn.tool !== tool || !!draft.trim()}
            visible={visible} root={root} repoKey={repoKey} onCopy={onCopy} />}
        </article>;
      })}
    </div>
    <footer ref={footer}>
      {hasFooterNotices && (
        <div className="lead-footer-notices">
          {saveFailed && <div role="alert">{t("lead.saveFailed")} <Button size="small" onClick={() => void store.save()}>{t("docs.retry")}</Button></div>}
          {unavailable && <p role="alert">{t("lead.checkFailed")}</p>}
          {(!tool || blocked) && <p role="status">{t(blocked ? "lead.offline" : "lead.noLead")}</p>}
          {engineRecovery && (() => {
            const activeReq = activeTopicId && activeTopicId !== "new"
              ? leadProject?.pipeline.leadRequests?.find(row => row.topic === activeTopicId)
              : undefined;
            const activeTopicTask = activeReq ? leadProject?.tasks.get(activeReq.taskId) : undefined;
            return (
              <LeadRecoveryStrip
                compact
                scenario={engineRecovery}
                handlers={{
                  onCheckConnections: leadProject?.openModelSettings,
                  onRetryCheck: leadProject?.redetectTools,
                  onReviewAlternativeAssignment:
                    activeTopicTask && leadProject
                      ? () => leadProject.open(activeTopicTask, { openReplan: true })
                      : undefined,
                }}
              />
            );
          })()}
          {baselineRecovery && (
            <LeadRecoveryStrip
              compact
              scenario={baselineRecovery}
              handlers={{
                onOpenGitStatus: leadProject?.changes ? () => leadProject.changes?.(root) : undefined,
                onReselectBaseline: leadProject?.openProjectSelector,
                onKeepReadOnly: () => {
                  setDismissedBaselineKey(baselineKey);
                  input.current?.focus();
                },
              }}
            />
          )}
        </div>
      )}
      <div className="lead-composer">
        <textarea id={inputId} ref={input} value={draft} rows={2} wrap="soft" aria-label={t("lead.message")} placeholder={t("lead.placeholder")}
          onFocus={event => {
            liveComposerByView.current.set(view, {
              selectionStart: event.currentTarget.selectionStart,
              selectionEnd: event.currentTarget.selectionEnd,
              focused: true,
            });
          }}
          onBlur={event => {
            const nextFocus = event.relatedTarget;
            const stayedInsideLead =
              nextFocus instanceof Element && Boolean(nextFocus.closest(".lead-discussion"));
            const prevLive = liveComposerByView.current.get(view);
            liveComposerByView.current.set(view, {
              selectionStart: event.currentTarget.selectionStart,
              selectionEnd: event.currentTarget.selectionEnd,
              focused: stayedInsideLead ? false : Boolean(prevLive?.focused),
            });
          }}
          onSelect={event => {
            const node = event.currentTarget;
            liveComposerByView.current.set(view, {
              selectionStart: node.selectionStart,
              selectionEnd: node.selectionEnd,
              focused: document.activeElement === node,
            });
          }}
          onKeyUp={event => {
            const node = event.currentTarget;
            liveComposerByView.current.set(view, {
              selectionStart: node.selectionStart,
              selectionEnd: node.selectionEnd,
              focused: document.activeElement === node,
            });
          }}
          onClick={event => {
            const node = event.currentTarget;
            liveComposerByView.current.set(view, {
              selectionStart: node.selectionStart,
              selectionEnd: node.selectionEnd,
              focused: document.activeElement === node,
            });
          }}
          onChange={event => {
            liveComposerByView.current.set(view, {
              selectionStart: event.currentTarget.selectionStart,
              selectionEnd: event.currentTarget.selectionEnd,
              focused: true,
            });
            store.draft(event.target.value);
          }}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            submit();
          }} />
        <div className="lead-composer-tools">
          <div className="lead-topic-picker">
            <select aria-label={t("lead.target")} value={view} onChange={event => store.select(event.target.value)}>
              <option value="all">{current && view === "all" ? t("lead.autoCurrent", { topic: current.title }) : t("lead.auto")}</option>
              <option value="new">{t("lead.new")}</option>
              {topics.map(topic => <option key={topic.id} value={topic.id}>{topic.title}</option>)}
            </select>
            <ActionIcon name="chevronDown" />
          </div>
          {tool && <span className="lead-composer-model" title={lead?.model || NATIVE_TOOL_LABELS[tool]}>
            <AgentEngineBrandIcon tool={tool} />
            <span>{lead?.model || NATIVE_TOOL_LABELS[tool]}</span>
          </span>}
          <Button className="lead-send" variant="primary" aria-label={t("lead.send")} title={t("lead.send")}
            disabled={disabled || !draft.trim()} onClick={submit}>
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20V4m-7 7 7-7 7 7" /></svg>
          </Button>
        </div>
        <small className="lead-context">
          <span title={location} aria-label={location}><ActionIcon name="folder" />
            <span>{root.split(/[\\/]/).filter(Boolean).at(-1) || root}</span>
          </span>
          {gitStatus && <span title={gitStatus}><ActionIcon name="git" /><span>{gitStatus}</span></span>}
          {!git && pipeline && !baseline.data?.headCommit && !pipeline.leadRequests?.some(row => row.topic === current?.id) &&
            <label key={activeTopicId} className="lead-standalone" title={t("lead.standaloneHelp")}>
              <input type="checkbox" checked={standaloneChecked} disabled={disabled}
                onChange={event => {
                  const checked = event.target.checked;
                  setStandaloneByView(prev => ({ ...prev, [activeTopicId]: checked }));
                }} />
              {t("lead.standalone")}
            </label>}
        </small>
      </div>
    </footer>
  </section>;
}
