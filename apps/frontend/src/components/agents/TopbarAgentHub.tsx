import { useEffect, useEffectEvent, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { formatCommandShortcut, usesAppleKeyboard } from "../command-shortcuts";
import { isKeyboardComposing } from "../keyboard-composition";
import { listAgentRoles } from "../code-view/agents/agent-storage";
import {
  LEAD_AGENT_ID,
  type AgentAvatarPortraitId,
} from "../code-view/agents/agent-types";
import {
  AgentAvatar,
  PRESET_AVATAR_IDENTITIES,
  resolveAgentIdentity,
} from "./avatar";
import {
  useAgentPresence,
  type AgentPresenceMember,
  type AgentPresenceReviewItem,
  type AgentPresenceStore,
} from "./agent-presence-store";
import { usePremountAgentAwareness } from "./state/use-premount-agent-awareness";
import type { Receipt } from "./agent-handoff";
import { worktreePathKey, worktreeReasons, type ManagedWorktreeItem } from "./managed-worktree-items";
import "./topbar-agent-hub.css";

export interface TopbarAgentContextChip {
  id: string;
  label: string;
  promptPrefix: string;
}

export interface TopbarAgentHubProps {
  store: AgentPresenceStore;
  inAgentsMode: boolean;
  projectRepoKey?: string | null;
  compact?: boolean;
  contextChips?: readonly TopbarAgentContextChip[];
  onOpenAgentsWorkspace: () => void;
  managedWorktrees?: readonly ManagedWorktreeItem[];
  onInspectWorktrees?: (path: string | null) => void;
  onRefreshWorktrees?: () => void;
  onBeginDispatch?: (label: string) => (state: Receipt["state"]) => void;
  onDispatchFallback?: (input: {
    roleId: string;
    prompt: string;
    switchToAgents: boolean;
    onRejected: () => void;
  }) => boolean;
}

const DEFAULT_FALLBACK_AVATARS: readonly AgentAvatarPortraitId[] = [
  PRESET_AVATAR_IDENTITIES.lead.portraitId,
];
const EMPTY_REVIEW_ITEMS: readonly AgentPresenceReviewItem[] = [];

export function TopbarAgentHub({
  store,
  inAgentsMode,
  projectRepoKey,
  compact = false,
  contextChips = [],
  onOpenAgentsWorkspace,
  managedWorktrees = [],
  onInspectWorktrees,
  onRefreshWorktrees,
  onBeginDispatch,
  onDispatchFallback,
}: TopbarAgentHubProps) {
  const { t } = useI18n();
  const appleKeyboard = usesAppleKeyboard();
  const members = useAgentPresence(store, (s) => s.members);
  const projectPipeline = useAgentPresence(store, (s) => s.pipeline);
  const pipeline = projectRepoKey === undefined || projectPipeline?.repoKey === projectRepoKey ? projectPipeline : null;
  const pendingDecisions = useAgentPresence(store, (s) => s.pendingDecisions);
  const storedReviewItems = useAgentPresence(store, (s) => s.reviewItems ?? EMPTY_REVIEW_ITEMS);
  const reviewItems = pipeline ? EMPTY_REVIEW_ITEMS : storedReviewItems;
  const activeRoleId = useAgentPresence(store, (s) => s.activeRoleId);
  const liveConversationCount = useAgentPresence(store, (s) => s.runningCount);
  const runningCount = pipeline?.runningCount ?? liveConversationCount;
  const taskAttentionCount = pipeline?.attention.length ?? 0;
  const pendingDecisionCount = useAgentPresence(store, (s) => s.pendingDecisionCount);
  const conversationUnreadCount = useAgentPresence(store, (s) => s.unreadCount);
  const conversationErrorCount = useAgentPresence(store, (s) => s.errorCount);
  const unreadCount = pipeline ? 0 : conversationUnreadCount;
  const errorCount = pipeline ? 0 : conversationErrorCount;
  const interruptedPlanCount = useAgentPresence(store, (s) => s.interruptedPlanCount ?? 0);
  const actions = useAgentPresence(store, (s) => s.actions);
  const premountAwareness = usePremountAgentAwareness(members.length === 0);
  const effectiveInterruptedPlans = members.length > 0
    ? interruptedPlanCount
    : premountAwareness.interruptedPlanCount;
  const taskAttentionIds = new Set(pipeline?.attention.map(item => item.taskId));
  const worktreeWarnings = managedWorktrees.filter(({ entry }) => {
    if (!entry.needsAttention) return false;
    const task = pipeline?.worktrees.get(worktreePathKey(entry.path));
    if (!task) return true;
    if (taskAttentionIds.has(task.taskId)) return false;
    return !entry.exists || !task.expectedChanges;
  });
  const worktreeNotice = worktreeWarnings.length > 0
    ? t("agentsWorkspace.topbarHub.hygieneWarningsNotice", { count: worktreeWarnings.length }) : null;
  const worktreeNoticeId = useId();
  const pipelineSummaryId = useId();

  const [openMode, setOpen] = useState<false | "hover" | "manual">(false);
  const open = Boolean(openMode);
  const hoverTimer = useRef<number | undefined>(undefined);
  const mousePress = useRef(false);
  const [fallbackPortraits, setFallbackPortraits] = useState<readonly AgentAvatarPortraitId[]>(
    DEFAULT_FALLBACK_AVATARS,
  );
  const [customTarget, setCustomTarget] = useState<{ scopeKey: string; memberId: string } | null>(null);
  const [quickDrafts, setQuickDrafts] = useState<Record<string, string>>({});
  const [dismissedChipIds, setDismissedChipIds] = useState<Record<string, boolean>>({});
  const [decisionReplies, setDecisionReplies] = useState<Record<string, string>>({});

  // Scope manual target override to the current squad/activeRole and ignore while in Agents mode.
  const squadScopeKey = `${inAgentsMode ? "agents" : "other"}:${activeRoleId ?? ""}:${members.map((m) => m.id).join("|")}`;

  const selectedTargetId = useMemo(() => {
    if (!inAgentsMode && customTarget && customTarget.scopeKey === squadScopeKey && members.some((m) => m.id === customTarget.memberId)) {
      return customTarget.memberId;
    }
    if (activeRoleId && members.some((m) => m.id === activeRoleId)) {
      return activeRoleId;
    }
    return members[0]?.id ?? LEAD_AGENT_ID;
  }, [activeRoleId, customTarget, inAgentsMode, members, squadScopeKey]);

  const refreshWorktrees = useEffectEvent(() => onRefreshWorktrees?.());

  const selectedTargetMember = useMemo(
    () => members.find((m) => m.id === selectedTargetId) ?? members[0] ?? null,
    [members, selectedTargetId],
  );
  const originRepoKey = projectRepoKey ?? selectedTargetMember?.repoKey;
  const quickDraftKey = JSON.stringify([originRepoKey, selectedTargetId]);
  const quickPrompt = quickDrafts[quickDraftKey] ?? "";
  function setQuickPrompt(text: string) {
    setQuickDrafts(current => ({ ...current, [quickDraftKey]: text }));
  }

  function handleSelectDispatchTarget(memberId: string) {
    setCustomTarget({ scopeKey: squadScopeKey, memberId });
    window.requestAnimationFrame(() => {
      quickInputRef.current?.focus();
    });
  }

  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const quickInputRef = useRef<HTMLTextAreaElement>(null);

  function showHub(mode: "hover" | "manual") {
    window.clearTimeout(hoverTimer.current);
    if (!open) setDismissedChipIds({});
    setOpen(mode);
  }

  function toggleHubOpen() {
    if (open) setOpen(false);
    else showHub("manual");
  }

  const toggleFromShortcut = useEffectEvent(toggleHubOpen);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);

  // Before AgentsWorkspace mounts, read persisted portraits cheaply so the cluster has real faces.
  useEffect(() => {
    if (members.length > 0) return;
    let active = true;
    void listAgentRoles("global-workspace")
      .then((roles) => {
        if (!active || roles.length === 0) return;
        const portraits = roles
          .slice(0, 3)
          .map((role) => resolveAgentIdentity(role).portraitId);
        if (portraits.length > 0) {
          setFallbackPortraits(portraits);
        }
      })
      .catch(() => {
        // Keep default portrait on failure.
      });
    return () => {
      active = false;
    };
  }, [members.length]);

  // Global Cmd/Ctrl+J toggle when not typing inside another text editor.
  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "j") {
        const target = event.target as HTMLElement | null;
        if (
          target
          && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
          && !anchorRef.current?.contains(target)
        ) {
          return;
        }
        event.preventDefault();
        toggleFromShortcut();
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, []);

  useEffect(() => {
    if (!openMode) return;
    refreshWorktrees();
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchorRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        if (openMode === "manual" || anchorRef.current?.contains(document.activeElement)) {
          triggerRef.current?.focus({ preventScroll: true });
        }
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMode]);

  const visibleContextChips = useMemo(
    () => contextChips.filter((chip) => !dismissedChipIds[chip.id]),
    [contextChips, dismissedChipIds],
  );

  const clusterMembers = useMemo<AgentPresenceMember[]>(
    () => members.slice(0, 3),
    [members],
  );
  const overflowCount = Math.max(0, members.length - 3);

  const hubUrgency: "approval" | "error" | "review" | "running" | "unread" | "idle" =
    taskAttentionCount > 0 || pendingDecisionCount > 0
      ? "approval"
      : errorCount > 0
        ? "error"
        : reviewItems.length > 0
          ? "review"
          : runningCount > 0
            ? "running"
            : unreadCount > 0 || effectiveInterruptedPlans > 0
              ? "unread"
              : "idle";

  const statusPillText =
    taskAttentionCount > 0
      ? (compact ? String(taskAttentionCount) : t("agentsWorkspace.topbarHub.taskAttentionBadge", { count: taskAttentionCount }))
      : hubUrgency === "approval"
      ? (compact
        ? String(pendingDecisionCount)
        : t("agentsWorkspace.topbarHub.approvalBadge", { count: pendingDecisionCount }))
      : hubUrgency === "error"
        ? (compact
          ? String(errorCount)
          : t("agentsWorkspace.topbarHub.errorBadge", { count: errorCount }))
        : hubUrgency === "review"
          ? (compact
            ? String(reviewItems.length)
            : t("agentsWorkspace.topbarHub.reviewBadge", { count: reviewItems.length }))
          : hubUrgency === "running"
            ? (compact
              ? String(runningCount)
              : t("agentsWorkspace.topbarHub.runningBadge", { count: runningCount }))
            : unreadCount > 0 && !compact
              ? t("agentsWorkspace.topbarHub.unreadBadge", { count: unreadCount })
              : effectiveInterruptedPlans > 0
                ? (compact
                  ? String(effectiveInterruptedPlans)
                  : t("agentsWorkspace.topbarHub.attentionBadge", { count: effectiveInterruptedPlans }))
                : null;

  const pipelineSummary = pipeline && [
    taskAttentionCount ? t("agentsWorkspace.topbarHub.taskAttentionBadge", { count: taskAttentionCount }) : null,
    runningCount ? t("agentsWorkspace.topbarHub.runningBadge", { count: runningCount }) : null,
  ].filter(Boolean).join(" · ");
  const tooltipSummary = [
    t("agentsWorkspace.topbarHub.ariaLabel"),
    taskAttentionCount > 0
      ? t("agentsWorkspace.topbarHub.taskAttentionBadge", { count: taskAttentionCount })
      : null,
    pendingDecisionCount > 0
      ? t("agentsWorkspace.topbarHub.approvalBadge", { count: pendingDecisionCount })
      : null,
    errorCount > 0
      ? t("agentsWorkspace.topbarHub.errorBadge", { count: errorCount })
      : null,
    reviewItems.length > 0
      ? t("agentsWorkspace.topbarHub.reviewBadge", { count: reviewItems.length })
      : null,
    runningCount > 0
      ? t("agentsWorkspace.topbarHub.runningBadge", { count: runningCount })
      : null,
    unreadCount > 0
      ? t("agentsWorkspace.topbarHub.unreadBadge", { count: unreadCount })
      : null,
    effectiveInterruptedPlans > 0
      ? t("agentsWorkspace.topbarHub.interruptedPlansNotice", { count: effectiveInterruptedPlans })
      : null,
    worktreeNotice,
    formatCommandShortcut("Mod+J", appleKeyboard),
  ]
    .filter(Boolean)
    .join(" · ");

  function handleSendQuickPrompt(switchToAgents: boolean) {
    const trimmed = quickPrompt.trim();
    if (!trimmed) return;
    const contextHeader = visibleContextChips.length > 0
      ? `${visibleContextChips.map((c) => c.promptPrefix).join("\n")}\n\n`
      : "";
    const composed = `${contextHeader}${trimmed}`;
    const targetId = selectedTargetId || members[0]?.id || LEAD_AGENT_ID;
    const restorePrompt = () => {
      // Preserve edits made while preflight was pending, even if the user switched targets.
      setQuickDrafts(current => ({ ...current, [quickDraftKey]: [quickPrompt, current[quickDraftKey]].filter(Boolean).join("\n\n") }));
    };
    if (actions.dispatchQuickPrompt) {
      const report = onBeginDispatch?.(selectedTargetMember?.label ?? t("agentsWorkspace.leadAgent"));
      let started = false;
      setQuickPrompt("");
      actions.dispatchQuickPrompt({
        roleId: targetId,
        originRepoKey,
        prompt: composed,
        switchToAgents,
        onDispatchStatus(state) {
          report?.(state);
          if (state === "started") started = true;
          if (!started && (state === "failed" || state === "rejected")) {
            restorePrompt();
          }
        },
      });
    } else {
      if (!onDispatchFallback?.({
        roleId: targetId,
        prompt: composed,
        switchToAgents,
        onRejected: restorePrompt,
      })) return;
      setQuickPrompt("");
    }
    setOpen(false);
  }

  function renderMemberStatusText(member: AgentPresenceMember): string {
    switch (member.status) {
      case "needs_attention":
        return t("agentsWorkspace.topbarHub.statusPending");
      case "running":
        return member.statusSnippet || t("agentsWorkspace.topbarHub.statusRunning");
      case "error":
        return member.statusSnippet || t("agentsWorkspace.topbarHub.statusError");
      case "unread":
        return member.statusSnippet || t("agentsWorkspace.topbarHub.statusUnread");
      case "idle":
      default:
        return member.statusSnippet || t("agentsWorkspace.topbarHub.statusIdle");
    }
  }

  function openPipeline(taskId?: string) {
    setOpen(false);
    if (actions.openPipeline) actions.openPipeline(taskId);
    else onOpenAgentsWorkspace();
  }

  const WorktreeAlerts = pipeline ? "details" : "section";

  return (
    <div className="topbar-agent-hub" ref={anchorRef}
      onPointerEnter={event => {
        if (event.pointerType !== "mouse") return;
        window.clearTimeout(hoverTimer.current);
        if (!open) hoverTimer.current = window.setTimeout(() => showHub("hover"), 120);
      }}
      onPointerLeave={event => {
        if (event.pointerType !== "mouse") return;
        window.clearTimeout(hoverTimer.current);
        if (openMode !== "hover") return;
        hoverTimer.current = window.setTimeout(() => {
          if (!anchorRef.current?.querySelector('[role="dialog"] :is(textarea:focus, input:focus, :focus-visible)')) {
            setOpen(false);
          }
        }, 200);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="topbar-agent-hub-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("agentsWorkspace.topbarHub.ariaLabel")}
        aria-describedby={[pipelineSummary && pipelineSummaryId, worktreeNotice && worktreeNoticeId].filter(Boolean).join(" ") || undefined}
        title={open ? undefined : tooltipSummary}
        data-open={open ? "true" : "false"}
        data-urgency={hubUrgency}
        data-compact={compact ? "true" : "false"}
        data-has-status={statusPillText || worktreeNotice ? "true" : "false"}
        onPointerDown={event => { mousePress.current = event.pointerType === "mouse"; }}
        onClick={event => {
          if (event.detail > 0 && mousePress.current && openMode !== "manual") showHub("hover");
          else toggleHubOpen();
        }}
      >
        <span className="topbar-agent-avatar-cluster" aria-hidden="true">
          {clusterMembers.length > 0
            ? clusterMembers.map((member) => (
              <span
                key={member.id}
                className="topbar-agent-avatar-slot"
                data-status={member.status}
              >
                <AgentAvatar
                  portraitId={member.portraitId}
                  size="xs"
                  badge={
                    member.status === "running"
                      ? "running"
                      : member.status === "error"
                        ? "error"
                        : member.status === "unread"
                          ? "unread"
                          : null
                  }
                />
              </span>
            ))
            : fallbackPortraits.map((portraitId) => (
              <span key={portraitId} className="topbar-agent-avatar-slot" data-status="idle">
                <AgentAvatar portraitId={portraitId} size="xs" />
              </span>
            ))}
          {overflowCount > 0 && (
            <span className="topbar-agent-avatar-overflow">+{overflowCount}</span>
          )}
        </span>

        {statusPillText && (
          <span className="topbar-agent-hub-status" data-urgency={hubUrgency}>
            <span className="topbar-agent-hub-status-dot" aria-hidden="true" />
            <span>{statusPillText}</span>
          </span>
        )}
        {pipeline && runningCount > 0 && hubUrgency !== "running" && (
          <span className="topbar-agent-hub-status" data-urgency="running">
            <span className="topbar-agent-hub-status-dot" aria-hidden="true" />
            <span>{compact ? runningCount : t("agentsWorkspace.topbarHub.runningBadge", { count: runningCount })}</span>
          </span>
        )}
        {worktreeNotice && (
          <span className="topbar-agent-hub-worktree-badge" aria-hidden="true">
            <ActionIcon name="warning" />{worktreeWarnings.length}
          </span>
        )}
      </button>
      {pipelineSummary && <span id={pipelineSummaryId} hidden>{pipelineSummary}</span>}
      {worktreeNotice && <span id={worktreeNoticeId} hidden>{worktreeNotice}</span>}

      {open && (
        <div
          className="topbar-agent-hub-popover"
          role="dialog"
          aria-label={t("agentsWorkspace.topbarHub.ariaLabel")}
        >
          {pipeline && taskAttentionCount > 0 && (
            <section className="topbar-agent-hub-approvals" aria-label={t("agentsWorkspace.topbarHub.taskAttentionBadge", { count: taskAttentionCount })}>
              {pipeline.attention.map(item => (
                <div key={item.taskId} className="topbar-agent-hub-approval-card">
                  <div className="topbar-agent-hub-approval-head">
                    <span className="topbar-agent-hub-approval-dot" aria-hidden="true" />
                    <strong>{item.title}</strong>
                  </div>
                  <ul className="topbar-agent-hub-task-reasons">
                    {item.reasons.map(reason => (
                      <li key={JSON.stringify([reason.kind, reason.detail])}>
                        {t(`agentsWorkspace.topbarHub.taskReason.${reason.kind}`)}
                        {reason.detail && <span>{reason.detail}</span>}
                      </li>
                    ))}
                  </ul>
                  <div className="topbar-agent-hub-approval-actions">
                    <button type="button" className="topbar-agent-hub-btn topbar-agent-hub-btn-primary"
                      aria-label={t("agentsWorkspace.topbarHub.openAttentionTask", { task: item.title })}
                      onClick={() => openPipeline(item.taskId)}>
                      {t("agentPipeline.openTask")}
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )}
          {/* Block 1: Pending Human Approvals (In-Place Decision, Zero Context Loss) */}
          {pendingDecisions.length > 0 && (
            <section className="topbar-agent-hub-approvals">
              {pendingDecisions.map((decision) => {
                const replyValue = decisionReplies[decision.decisionId] ?? "";
                return (
                  <div key={decision.decisionId} className="topbar-agent-hub-approval-card">
                    <div className="topbar-agent-hub-approval-head">
                      <span className="topbar-agent-hub-approval-dot" aria-hidden="true" />
                      <strong>
                        {t("agentsWorkspace.topbarHub.pendingApprovalTitle")} · {decision.roleLabel}
                      </strong>
                    </div>
                    <p className="topbar-agent-hub-approval-question">{decision.question}</p>
                    {decision.kind === "human_question" && (
                      <input
                        type="text"
                        className="topbar-agent-hub-approval-input"
                        value={replyValue}
                        placeholder={t("agentsWorkspace.topbarHub.replyPlaceholder")}
                        onChange={(event) => {
                          const val = event.currentTarget.value;
                          setDecisionReplies((prev) => ({
                            ...prev,
                            [decision.decisionId]: val,
                          }));
                        }}
                      />
                    )}
                    <div className="topbar-agent-hub-approval-actions">
                      <button
                        type="button"
                        className="topbar-agent-hub-btn"
                        onClick={() => {
                          actions.resolveDecision?.(decision.decisionId, false, replyValue.trim() || undefined);
                        }}
                      >
                        {t("agentsWorkspace.topbarHub.reject")}
                      </button>
                      <button
                        type="button"
                        className="topbar-agent-hub-btn topbar-agent-hub-btn-primary"
                        onClick={() => {
                          actions.resolveDecision?.(decision.decisionId, true, replyValue.trim() || undefined);
                        }}
                      >
                        {t("agentsWorkspace.topbarHub.approve")}
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          )}

          {/* Block 1A: Ready-to-Review Runs (Jump directly to target Worktree Diff) */}
          {reviewItems.length > 0 && (
            <section className="topbar-agent-hub-approvals" data-tone="review" aria-label={t("agentsWorkspace.topbarHub.reviewSectionTitle")}>
              {reviewItems.map((item) => (
                <div key={item.runId} className="topbar-agent-hub-approval-card">
                  <div className="topbar-agent-hub-approval-head">
                    <span className="topbar-agent-hub-review-dot" aria-hidden="true" />
                    <strong>
                      {t("agentsWorkspace.topbarHub.reviewSectionTitle")} · {item.roleLabel}
                    </strong>
                  </div>
                  <p className="topbar-agent-hub-approval-question">
                    {item.summary} ({item.changedCount})
                  </p>
                  <div className="topbar-agent-hub-approval-actions">
                    <button
                      type="button"
                      className="topbar-agent-hub-btn topbar-agent-hub-btn-primary"
                      onClick={() => {
                        setOpen(false);
                        actions.openRunDiff?.(item);
                      }}
                    >
                      {t("agentsWorkspace.topbarHub.reviewOpenDiff")}
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )}

          {/* Block 1B: 0-Token Awareness Notices (Interrupted Plans & Worktree Hygiene) */}
          {effectiveInterruptedPlans > 0 && (
            <section className="topbar-agent-hub-approvals">
              {effectiveInterruptedPlans > 0 && (
                <div className="topbar-agent-hub-approval-card">
                  <div className="topbar-agent-hub-approval-head">
                    <span className="topbar-agent-hub-approval-dot" aria-hidden="true" />
                    <strong>
                      {t("agentsWorkspace.topbarHub.interruptedPlansNotice", { count: effectiveInterruptedPlans })}
                    </strong>
                  </div>
                  <div className="topbar-agent-hub-approval-actions">
                    <button
                      type="button"
                      className="topbar-agent-hub-btn topbar-agent-hub-btn-primary"
                      onClick={() => {
                        setOpen(false);
                        onOpenAgentsWorkspace();
                      }}
                    >
                      {t("agentsWorkspace.topbarHub.openWorkspace")}
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}
          {worktreeNotice && onInspectWorktrees && (
            <WorktreeAlerts className="topbar-agent-hub-worktrees" aria-label={worktreeNotice}>
              {pipeline ? <summary><strong>{worktreeNotice}</strong></summary>
                : <header><ActionIcon name="warning" /><strong>{worktreeNotice}</strong></header>}
              <ul>
                {worktreeWarnings.map(({ entry, reference, agents, taskTitle }, index) => {
                  const reasonId = `${worktreeNoticeId}-reason-${index}`;
                  const agentsId = `${worktreeNoticeId}-agents-${index}`;
                  const name = pipeline?.worktrees.get(worktreePathKey(entry.path))?.title ?? taskTitle ?? entry.branch ?? entry.name;
                  return (
                    <li key={entry.path}>
                      <button
                        type="button"
                        aria-label={t("agentsWorkspace.worktreeInspect", { name: pipeline ? name : entry.name })}
                        aria-describedby={`${reasonId} ${agentsId}`}
                        onClick={() => { setOpen(false); onInspectWorktrees(entry.path); }}
                      >
                        <span>
                          <strong title={entry.name}>{pipeline ? name : entry.name}</strong>{reference && <small>{reference}</small>}
                        </span>
                        <small id={reasonId}>{worktreeReasons(entry, t)}</small>
                        <small id={agentsId}>{agents.length ? agents.map((agent) => agent.label).join(", ") : t("agentsWorkspace.worktreeNoLinkedAgent")}</small>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {worktreeWarnings.length > 1 && (
                <button type="button" className="topbar-agent-hub-inline-action"
                  onClick={() => { setOpen(false); onInspectWorktrees(null); }}>
                  {t("agentsWorkspace.worktreeViewAll", { count: worktreeWarnings.length })}
                </button>
              )}
            </WorktreeAlerts>
          )}

          {/* Block 2: Active Squad Monitor, Stop & Direct Focus — only shown when squad has > 1 agent */}
          {members.length > 1 && (
            <section className="topbar-agent-hub-squad">
              <header className="topbar-agent-hub-section-header">
                <span>{t("agentsWorkspace.topbarHub.squadTitle")}</span>
                {!pipeline && actions.createNewAgent && (
                  <button
                    type="button"
                    className="topbar-agent-hub-inline-action"
                    onClick={() => {
                      setOpen(false);
                      actions.createNewAgent?.();
                    }}
                  >
                    <ActionIcon name="add" />
                    <span>{t("agentsWorkspace.topbarHub.newAgent")}</span>
                  </button>
                )}
              </header>

              <ul className="topbar-agent-hub-list">
                {members.map((member) => {
                  const capTag = [
                    member.toolLabel,
                    member.modelLabel,
                    member.effortLabel,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  const isAssignedTarget = !inAgentsMode && member.id === selectedTargetId;
                  return (
                    <li
                      key={member.id}
                      className="topbar-agent-hub-member"
                      data-status={member.status}
                      data-assigned={isAssignedTarget ? "true" : undefined}
                    >
                      <button
                        type="button"
                        className="topbar-agent-hub-member-main"
                        onClick={() => {
                          setOpen(false);
                          if (actions.focusAgent) {
                            actions.focusAgent(member.id);
                          } else {
                            onOpenAgentsWorkspace();
                          }
                        }}
                      >
                        <AgentAvatar
                          portraitId={member.portraitId}
                          size="sm"
                          badge={
                            member.status === "running"
                              ? "running"
                              : member.status === "error"
                                ? "error"
                                : member.status === "unread"
                                  ? "unread"
                                  : member.isLead
                                    ? "star"
                                    : null
                          }
                        />
                        <span className="topbar-agent-hub-member-copy">
                          <span className="topbar-agent-hub-member-top">
                            <strong>{member.label}</strong>
                            <span className="topbar-agent-hub-member-cap">
                              {capTag}
                              {member.fastMode ? " ⚡" : ""}
                            </span>
                          </span>
                          <span
                            className="topbar-agent-hub-member-status"
                            data-status={member.status}
                          >
                            {renderMemberStatusText(member)}
                          </span>
                        </span>
                      </button>

                      <div className="topbar-agent-hub-member-actions">
                        {!inAgentsMode && (
                          <button
                            type="button"
                            className="topbar-agent-hub-assign-btn"
                            data-selected={isAssignedTarget ? "true" : undefined}
                            aria-pressed={isAssignedTarget}
                            aria-label={`${t("agentsWorkspace.topbarHub.assignAction")}: ${member.label}`}
                            title={t(
                              isAssignedTarget
                                ? "agentsWorkspace.topbarHub.assignedTargetTitle"
                                : "agentsWorkspace.topbarHub.assignActionTitle",
                              { name: member.label },
                            )}
                            onClick={() => handleSelectDispatchTarget(member.id)}
                          >
                            {isAssignedTarget ? (
                              <>
                                <ActionIcon name="check" />
                                <span>{t("agentsWorkspace.topbarHub.assignedBadge")}</span>
                              </>
                            ) : (
                              <span>{t("agentsWorkspace.topbarHub.assignAction")}</span>
                            )}
                          </button>
                        )}

                        {member.status === "running" && member.activeRequestId && actions.cancelTurn && (
                          <button
                            type="button"
                            className="topbar-agent-hub-stop-btn"
                            aria-label={`${t("agentsWorkspace.topbarHub.stopAgent")}: ${member.label}`}
                            title={t("agentsWorkspace.topbarHub.stopAgent")}
                            onClick={() => actions.cancelTurn?.(member.activeRequestId!)}
                          >
                            <ActionIcon name="stop" />
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {/* Block 3: Context-Aware Background Quick Dispatch (Apple Unified Composer Card) */}
          {!inAgentsMode && (
            <section className="topbar-agent-hub-dispatch">
              <div className="topbar-agent-hub-dispatch-head">
                <div className="topbar-agent-hub-target-label">
                  <span>{t("agentsWorkspace.topbarHub.quickDispatchLabel")}</span>
                  <span className="topbar-agent-hub-target-pill">
                    <AgentAvatar
                      portraitId={selectedTargetMember?.portraitId ?? fallbackPortraits[0] ?? PRESET_AVATAR_IDENTITIES.lead.portraitId}
                      size="xs"
                    />
                    <span className="topbar-agent-hub-target-name">
                      {selectedTargetMember?.label ?? t("agentsWorkspace.leadAgent")}
                    </span>
                    {selectedTargetMember?.toolLabel && (
                      <span className="topbar-agent-hub-target-tool">
                        {selectedTargetMember.toolLabel}
                      </span>
                    )}
                  </span>
                </div>
                <div className="topbar-agent-hub-dispatch-actions">
                  {members.length <= 1 && selectedTargetMember?.status === "running" && selectedTargetMember.activeRequestId && actions.cancelTurn && (
                    <button
                      type="button"
                      className="topbar-agent-hub-stop-btn"
                      aria-label={`${t("agentsWorkspace.topbarHub.stopAgent")}: ${selectedTargetMember.label}`}
                      title={t("agentsWorkspace.topbarHub.stopAgent")}
                      onClick={() => actions.cancelTurn?.(selectedTargetMember.activeRequestId!)}
                    >
                      <ActionIcon name="stop" />
                    </button>
                  )}
                  {!pipeline && members.length <= 1 && actions.createNewAgent && (
                    <button
                      type="button"
                      className="topbar-agent-hub-inline-action"
                      onClick={() => {
                        setOpen(false);
                        actions.createNewAgent?.();
                      }}
                    >
                      <ActionIcon name="add" />
                      <span>{t("agentsWorkspace.topbarHub.newAgent")}</span>
                    </button>
                  )}
                </div>
              </div>

              {visibleContextChips.length > 0 && (
                <div className="topbar-agent-hub-chips">
                  {visibleContextChips.map((chip) => (
                    <span key={chip.id} className="topbar-agent-hub-chip">
                      <span>{chip.label}</span>
                      <button
                        type="button"
                        aria-label={`${t("navigation.clear")}: ${chip.label}`}
                        onClick={() =>
                          setDismissedChipIds((prev) => ({ ...prev, [chip.id]: true }))
                        }
                      >
                        <ActionIcon name="close" />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="topbar-agent-hub-composer">
                <textarea
                  ref={quickInputRef}
                  rows={2}
                  className="topbar-agent-hub-textarea"
                  value={quickPrompt}
                  placeholder={t("agentsWorkspace.topbarHub.quickDispatchPlaceholder")}
                  onChange={(event) => setQuickPrompt(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (isKeyboardComposing(event.nativeEvent, event.currentTarget)) return;
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      handleSendQuickPrompt(true);
                    } else if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
                      event.preventDefault();
                      handleSendQuickPrompt(false);
                    }
                  }}
                />
                <div className="topbar-agent-hub-composer-bar">
                  <span className="topbar-agent-hub-shortcut-hint">
                    ↵ · {formatCommandShortcut("Mod+Enter", appleKeyboard)}
                  </span>
                  <button
                    type="button"
                    className="topbar-agent-hub-send-btn"
                    disabled={!quickPrompt.trim()}
                    onClick={() => handleSendQuickPrompt(false)}
                  >
                    {t("agentsWorkspace.topbarHub.quickDispatchSend")}
                  </button>
                </div>
              </div>
            </section>
          )}

          {(pipeline || (inAgentsMode && members.length <= 1 && actions.createNewAgent)) && (
            <footer className="topbar-agent-hub-footer">
              {pipeline && <button type="button" className="topbar-agent-hub-open-workspace" onClick={() => openPipeline()}>
                <span>{t("agentPipeline.board.title")}</span>
                <ActionIcon name="chevronRight" />
              </button>}
              {actions.createNewAgent && <button
                type="button"
                className="topbar-agent-hub-open-workspace"
                onClick={() => {
                  setOpen(false);
                  actions.createNewAgent?.();
                }}
              >
                <span>{t("agentsWorkspace.topbarHub.newAgent")}</span>
                <ActionIcon name="add" />
              </button>}
            </footer>
          )}

          {inAgentsMode
            && !pipeline
            && members.length <= 1
            && !actions.createNewAgent
            && pendingDecisions.length === 0
            && reviewItems.length === 0
            && effectiveInterruptedPlans === 0
            && !(worktreeNotice && onInspectWorktrees) && (
            <p className="topbar-agent-hub-empty topbar-agent-hub-empty-standalone">
              {t("agentsWorkspace.topbarHub.emptySquad")}
            </p>
          )}

          {!inAgentsMode && !pipeline && (
            <footer className="topbar-agent-hub-footer">
              <button
                type="button"
                className="topbar-agent-hub-open-workspace"
                onClick={() => {
                  setOpen(false);
                  onOpenAgentsWorkspace();
                }}
              >
                <span>{t("agentsWorkspace.topbarHub.openWorkspace")}</span>
                <ActionIcon name="externalLink" />
              </button>
            </footer>
          )}
        </div>
      )}
    </div>
  );
}
