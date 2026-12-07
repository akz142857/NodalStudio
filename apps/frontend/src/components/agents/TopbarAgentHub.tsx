import { useEffect, useEffectEvent, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { formatCommandShortcut, usesAppleKeyboard } from "../command-shortcuts";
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
  type AgentPresenceStore,
} from "./agent-presence-store";
import { usePremountAgentAwareness } from "./state/use-premount-agent-awareness";
import { worktreeReasons, type ManagedWorktreeItem } from "./managed-worktree-items";
import "./topbar-agent-hub.css";

export interface TopbarAgentContextChip {
  id: string;
  label: string;
  promptPrefix: string;
}

export interface TopbarAgentHubProps {
  store: AgentPresenceStore;
  inAgentsMode: boolean;
  compact?: boolean;
  contextChips?: readonly TopbarAgentContextChip[];
  onOpenAgentsWorkspace: () => void;
  managedWorktrees?: readonly ManagedWorktreeItem[];
  onInspectWorktrees?: (path: string | null) => void;
  onRefreshWorktrees?: () => void;
  onDispatchFallback?: (input: {
    roleId: string;
    prompt: string;
    switchToAgents: boolean;
  }) => void;
}

const DEFAULT_FALLBACK_AVATARS: readonly AgentAvatarPortraitId[] = [
  PRESET_AVATAR_IDENTITIES.lead.portraitId,
];

export function TopbarAgentHub({
  store,
  inAgentsMode,
  compact = false,
  contextChips = [],
  onOpenAgentsWorkspace,
  managedWorktrees = [],
  onInspectWorktrees,
  onRefreshWorktrees,
  onDispatchFallback,
}: TopbarAgentHubProps) {
  const { t } = useI18n();
  const appleKeyboard = usesAppleKeyboard();
  const members = useAgentPresence(store, (s) => s.members);
  const pendingDecisions = useAgentPresence(store, (s) => s.pendingDecisions);
  const activeRoleId = useAgentPresence(store, (s) => s.activeRoleId);
  const runningCount = useAgentPresence(store, (s) => s.runningCount);
  const pendingDecisionCount = useAgentPresence(store, (s) => s.pendingDecisionCount);
  const unreadCount = useAgentPresence(store, (s) => s.unreadCount);
  const errorCount = useAgentPresence(store, (s) => s.errorCount);
  const interruptedPlanCount = useAgentPresence(store, (s) => s.interruptedPlanCount ?? 0);
  const actions = useAgentPresence(store, (s) => s.actions);
  const premountAwareness = usePremountAgentAwareness(members.length === 0);
  const effectiveInterruptedPlans = members.length > 0
    ? interruptedPlanCount
    : premountAwareness.interruptedPlanCount;
  const worktreeWarnings = managedWorktrees.filter(({ entry }) => entry.needsAttention);
  const worktreeNotice = worktreeWarnings.length > 0
    ? t("agentsWorkspace.topbarHub.hygieneWarningsNotice", { count: worktreeWarnings.length }) : null;
  const worktreeNoticeId = useId();

  const [open, setOpen] = useState(false);
  const [fallbackPortraits, setFallbackPortraits] = useState<readonly AgentAvatarPortraitId[]>(
    DEFAULT_FALLBACK_AVATARS,
  );
  const [customTargetId, setCustomTargetId] = useState<string | null>(null);
  const [quickPrompt, setQuickPrompt] = useState("");
  const [dismissedChipIds, setDismissedChipIds] = useState<Record<string, boolean>>({});
  const [decisionReplies, setDecisionReplies] = useState<Record<string, string>>({});

  const selectedTargetId = useMemo(() => {
    if (customTargetId && members.some((m) => m.id === customTargetId)) {
      return customTargetId;
    }
    if (activeRoleId && members.some((m) => m.id === activeRoleId)) {
      return activeRoleId;
    }
    return members[0]?.id ?? LEAD_AGENT_ID;
  }, [activeRoleId, customTargetId, members]);

  const refreshWorktrees = useEffectEvent(() => onRefreshWorktrees?.());

  function toggleHubOpen(nextOpen?: boolean) {
    setOpen((prev) => {
      const target = nextOpen ?? !prev;
      if (target) {
        setDismissedChipIds({});
      }
      return target;
    });
  }

  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const quickInputRef = useRef<HTMLTextAreaElement>(null);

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
        toggleHubOpen();
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, []);

  useEffect(() => {
    if (!open) return;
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
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const visibleContextChips = useMemo(
    () => contextChips.filter((chip) => !dismissedChipIds[chip.id]),
    [contextChips, dismissedChipIds],
  );

  const clusterMembers = useMemo<AgentPresenceMember[]>(
    () => members.slice(0, 3),
    [members],
  );
  const overflowCount = Math.max(0, members.length - 3);

  const hubUrgency: "approval" | "running" | "error" | "unread" | "idle" =
    pendingDecisionCount > 0
      ? "approval"
      : runningCount > 0
        ? "running"
        : errorCount > 0
          ? "error"
          : unreadCount > 0 || effectiveInterruptedPlans > 0
            ? "unread"
            : "idle";

  const statusPillText =
    hubUrgency === "approval"
      ? (compact
        ? String(pendingDecisionCount)
        : t("agentsWorkspace.topbarHub.approvalBadge", { count: pendingDecisionCount }))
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

  const tooltipSummary = [
    t("agentsWorkspace.topbarHub.ariaLabel"),
    pendingDecisionCount > 0
      ? t("agentsWorkspace.topbarHub.approvalBadge", { count: pendingDecisionCount })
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
    if (actions.dispatchQuickPrompt) {
      actions.dispatchQuickPrompt({
        roleId: targetId,
        prompt: composed,
        switchToAgents,
      });
    } else if (onDispatchFallback) {
      onDispatchFallback({
        roleId: targetId,
        prompt: composed,
        switchToAgents,
      });
    }
    setQuickPrompt("");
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

  return (
    <div className="topbar-agent-hub" ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className="topbar-agent-hub-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("agentsWorkspace.topbarHub.ariaLabel")}
        aria-describedby={worktreeNotice ? worktreeNoticeId : undefined}
        title={tooltipSummary}
        data-open={open ? "true" : "false"}
        data-urgency={hubUrgency}
        data-compact={compact ? "true" : "false"}
        data-has-status={statusPillText || worktreeNotice ? "true" : "false"}
        onClick={() => toggleHubOpen()}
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
        {worktreeNotice && (
          <span className="topbar-agent-hub-worktree-badge" aria-hidden="true">
            <ActionIcon name="warning" />{worktreeWarnings.length}
          </span>
        )}
      </button>
      {worktreeNotice && <span id={worktreeNoticeId} hidden>{worktreeNotice}</span>}

      {open && (
        <div
          className="topbar-agent-hub-popover"
          role="dialog"
          aria-label={t("agentsWorkspace.topbarHub.ariaLabel")}
        >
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
            <section className="topbar-agent-hub-worktrees" aria-label={worktreeNotice}>
              <header><ActionIcon name="warning" /><strong>{worktreeNotice}</strong></header>
              <ul>
                {worktreeWarnings.map(({ entry, reference, agents }, index) => {
                  const reasonId = `${worktreeNoticeId}-reason-${index}`;
                  const agentsId = `${worktreeNoticeId}-agents-${index}`;
                  return (
                    <li key={entry.path}>
                      <button
                        type="button"
                        aria-label={t("agentsWorkspace.worktreeInspect", { name: entry.name })}
                        aria-describedby={`${reasonId} ${agentsId}`}
                        onClick={() => { setOpen(false); onInspectWorktrees(entry.path); }}
                      >
                        <span>
                          <strong>{entry.name}</strong>{reference && <small>{reference}</small>}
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
            </section>
          )}

          {/* Block 2: Active Squad Monitor, Stop & Direct Focus (Read-only Capability Tags) */}
          <section className="topbar-agent-hub-squad">
            <header className="topbar-agent-hub-section-header">
              <span>{t("agentsWorkspace.topbarHub.squadTitle")}</span>
              {actions.createNewAgent && (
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

            {members.length === 0 ? (
              <p className="topbar-agent-hub-empty">
                {t("agentsWorkspace.topbarHub.emptySquad")}
              </p>
            ) : (
              <ul className="topbar-agent-hub-list">
                {members.map((member) => {
                  const capTag = [
                    member.toolLabel,
                    member.modelLabel,
                    member.effortLabel,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <li
                      key={member.id}
                      className="topbar-agent-hub-member"
                      data-status={member.status}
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
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Block 3: Context-Aware Background Quick Dispatch (Apple Unified Composer Card) */}
          {!inAgentsMode && (
            <section className="topbar-agent-hub-dispatch">
              <div className="topbar-agent-hub-dispatch-head">
                <label className="topbar-agent-hub-target-label">
                  <span>{t("agentsWorkspace.topbarHub.quickDispatchLabel")}</span>
                  <span className="topbar-agent-hub-select-wrap">
                    <select
                      className="topbar-agent-hub-select"
                      value={selectedTargetId}
                      onChange={(event) => setCustomTargetId(event.currentTarget.value)}
                    >
                      {members.length > 0 ? (
                        members.map((member) => (
                          <option key={member.id} value={member.id}>
                            {member.label}
                          </option>
                        ))
                      ) : (
                        <option value={LEAD_AGENT_ID}>{t("agentsWorkspace.leadAgent")}</option>
                      )}
                    </select>
                    <ActionIcon name="chevronDown" className="topbar-agent-hub-select-caret" />
                  </span>
                </label>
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
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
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

          {!inAgentsMode && (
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
