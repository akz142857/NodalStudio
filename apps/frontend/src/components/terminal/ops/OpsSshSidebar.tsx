import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { Button } from "../../../design-system/Button";
import { EmptyState } from "../../../design-system/EmptyState";
import { useI18n, type Translate } from "../../../i18n";
import type {
  OpsPlatform,
  OpsTag,
  PortForwardRule,
  SshHostProfile,
} from "../../../platform/ops";
import { ActionIcon } from "../../ActionIcon";
import { IconButton } from "../../IconButton";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../../SchemaObjectMenu";
import { OpsTunnelDetails } from "./OpsTunnelDetails";
import type { SshHostSession } from "../terminal-types";
import {
  agentFailureMessage,
  authHint,
  filterOpsHosts,
  isTunnelActive,
  resolveHostColor,
  useOpsStore,
  type OpsFilter,
  type OpsStore,
} from "./ops-store";

export interface OpsSshSidebarProps {
  id: string;
  open: boolean;
  width: number;
  tags: OpsTag[];
  hosts: SshHostProfile[];
  store: OpsStore;
  sshHostSessions?: Record<string, SshHostSession[]>;
  filter: OpsFilter;
  search: string;
  expandedHostIds: Record<string, boolean>;
  onSearchChange: (search: string) => void;
  onExpandHost: (hostId: string, expanded: boolean) => void;
  onOpenSsh: (host: SshHostProfile, inSplit?: boolean) => void;
  onSelectSshSession: (tabId: string, paneId: string) => void;
  onCloseSshSession: (tabId: string, paneId: string) => void;
  onRetrySshSession: (tabId: string, paneId: string) => void;
  onStartTunnels: (hostId: string, ruleIds: string[]) => Promise<boolean>;
  onStopTunnels: (hostId: string) => void;
  onCopyText: (text: string, label: string) => void;
  onCopySshCommand: (host: SshHostProfile, includeTunnels: boolean, ruleId?: string) => void;
  probeTunnel?: OpsPlatform["probeTunnel"];
  tunnelLogs?: OpsPlatform["tunnelLogs"];
  onCreateHost: () => void;
  onEditHost: (host: SshHostProfile, initialTab?: "config" | "details") => void;
  onDuplicateHost: (host: SshHostProfile) => void;
  onTogglePinHost: (host: SshHostProfile) => void;
  onDeleteHost: (host: SshHostProfile) => void;
  onManageKeys?: () => void;
  onImportSshConfig?: () => void;
  onCreateTag: () => void;
  onEditTag: (tag: OpsTag) => void;
  onDisconnectAll: () => void;
}

function translateOptional(t: Translate, key: string, fallback: string): string {
  const translated = (t as (k: string) => string)(key);
  return translated === key ? fallback : translated;
}

const tunnelKindLabels = {
  local: "ops.editor.localForwarding",
  remote: "ops.editor.remoteForwarding",
  dynamic: "ops.editor.dynamicForwarding",
} as const;

function formatRuleShort(rule: PortForwardRule): { kindLetter: string; localEndpoint: string; remoteEndpoint?: string; compactRoute: string } {
  const bindPort = `:${rule.bindPort}`;
  const bindEndpoint = `${rule.bindHost}${bindPort}`;
  if (rule.kind === "dynamic") {
    return { kindLetter: "D", localEndpoint: bindEndpoint, compactRoute: bindPort };
  }
  const targetPort = `:${rule.targetPort ?? ""}`;
  const target = `${rule.targetHost ?? "127.0.0.1"}${targetPort}`;
  if (rule.kind === "remote") {
    return {
      kindLetter: "R",
      localEndpoint: target,
      remoteEndpoint: bindEndpoint,
      compactRoute: `${targetPort} → ${bindPort}`,
    };
  }
  return {
    kindLetter: "L",
    localEndpoint: bindEndpoint,
    remoteEndpoint: target,
    compactRoute: `${bindPort} → ${targetPort}`,
  };
}

function moveSessionFocus(event: KeyboardEvent<HTMLUListElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const offset = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (offset === 0) return;
  const targets = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".ops-host-session-target"));
  const focused = targets.findIndex((target) => target === event.target);
  if (focused < 0) return;
  event.preventDefault();
  targets[focused + offset]?.focus();
}

function subscribeToWindowFocus(onChange: () => void) {
  window.addEventListener("focus", onChange);
  window.addEventListener("blur", onChange);
  return () => {
    window.removeEventListener("focus", onChange);
    window.removeEventListener("blur", onChange);
  };
}

export function OpsSshSidebar({
  id,
  open,
  width,
  tags,
  hosts,
  store,
  sshHostSessions,
  filter,
  search,
  expandedHostIds,
  onSearchChange,
  onExpandHost,
  onOpenSsh,
  onSelectSshSession,
  onCloseSshSession,
  onRetrySshSession,
  onStartTunnels,
  onStopTunnels,
  onCopyText,
  onCopySshCommand,
  probeTunnel,
  tunnelLogs,
  onCreateHost,
  onEditHost,
  onDuplicateHost,
  onTogglePinHost,
  onDeleteHost,
  onManageKeys,
  onImportSshConfig,
  onCreateTag,
  onEditTag,
  onDisconnectAll,
}: OpsSshSidebarProps) {
  const { t } = useI18n();
  const runtimes = useOpsStore(store, (state) => state.runtimes);
  const windowFocused = useSyncExternalStore(subscribeToWindowFocus, () => document.hasFocus(), () => false);
  const savedHostsListId = useId();
  const [savedHostsCollapsed, setSavedHostsCollapsed] = useState(false);
  const [expandedSessionHosts, setExpandedSessionHosts] = useState<Record<string, boolean>>({});
  const [tunnelSelection, setTunnelSelection] = useState<Record<string, string[]>>({});
  const [startingTunnelHosts, setStartingTunnelHosts] = useState<Record<string, number>>({});
  const sidebarRef = useRef<HTMLElement | null>(null);
  const savedHostsSectionRef = useRef<HTMLElement | null>(null);
  const savedHostsListRef = useRef<HTMLUListElement | null>(null);
  const savedHostsDockRef = useRef<HTMLDivElement | null>(null);
  const savedHostsToggleRef = useRef<HTMLButtonElement | null>(null);
  const pendingSavedHostsTransitionRef = useRef<{
    fromTop: number;
    toCollapsed: boolean;
    restoreFocus: boolean;
  } | null>(null);
  const [menu, setMenu] = useState<{
    x?: number;
    y?: number;
    anchor?: HTMLElement;
    origin?: HTMLElement;
    hostId?: string;
    title: string;
    actions: SchemaObjectMenuAction[];
  } | null>(null);

  const visibleHosts = open ? filterOpsHosts(hosts, tags, runtimes, filter, search) : [];
  const isSearching = search.trim().length > 0;

  function isHostRunning(host: SshHostProfile): boolean {
    if (isTunnelActive(runtimes[host.id])) return true;
    return sshHostSessions?.[host.id]?.some(({ status }) => status === "running" || status === "starting") ?? false;
  }

  function hostState(id: string) {
    const tunnel = runtimes[id]?.state;
    if (tunnel === "error") return "error";
    const sessions = sshHostSessions?.[id] ?? [];
    if (tunnel === "connected" || sessions.some(session =>
      session.status === "running" && session.connectionState === "active")) return "connected";
    if (tunnel === "connecting" || tunnel === "reconnecting" || sessions.some(session =>
      session.status === "starting" || session.status === "running")) return "connecting";
    return "disconnected";
  }

  const showConnectedSection = filter.kind !== "active";
  const connectedHosts = showConnectedSection ? visibleHosts.filter(isHostRunning) : [];
  const allConnected = connectedHosts.every(host => hostState(host.id) === "connected");
  const sectionLabel = t(allConnected ? "ops.connectedSection" : "ops.openSessionsSection");
  const connectedIds = new Set(connectedHosts.map((host) => host.id));
  const inactiveVisibleHosts = showConnectedSection
    ? visibleHosts.filter((host) => !connectedIds.has(host.id))
    : visibleHosts;
  const pinnedHosts = inactiveVisibleHosts.filter((host) => host.pinned);
  const regularHosts = inactiveVisibleHosts.filter((host) => !host.pinned);
  const hasLeadingSection = connectedHosts.length > 0 || pinnedHosts.length > 0;
  const canCollapseSavedHosts = filter.kind === "all" && regularHosts.length > 0 && !isSearching;
  const isSavedHostsCollapsed = canCollapseSavedHosts && savedHostsCollapsed;

  useLayoutEffect(() => {
    const pending = pendingSavedHostsTransitionRef.current;
    if (!pending) return;
    pendingSavedHostsTransitionRef.current = null;
    if (!open || pending.toCollapsed !== isSavedHostsCollapsed) return;

    const toggleEl = savedHostsToggleRef.current;
    if (pending.restoreFocus) {
      toggleEl?.focus({ preventScroll: true });
    }

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (prefersReducedMotion) return;

    const sidebarHeight = sidebarRef.current?.getBoundingClientRect().height || 600;
    const clampDelta = (delta: number) => Math.max(-sidebarHeight, Math.min(sidebarHeight, delta));

    if (isSavedHostsCollapsed) {
      const dockEl = savedHostsDockRef.current;
      if (!dockEl || typeof dockEl.animate !== "function") return;
      const targetTop = (toggleEl ?? dockEl).getBoundingClientRect().top;
      const deltaY = clampDelta(pending.fromTop - targetTop);
      if (Math.abs(deltaY) <= 1) return;
      for (const animation of dockEl.getAnimations?.() ?? []) {
        animation.cancel();
      }
      dockEl.animate(
        [
          { transform: `translate3d(0, ${deltaY}px, 0)`, borderTopColor: "transparent" },
          { transform: "translate3d(0, 0, 0)", borderTopColor: "var(--ds-separator)" },
        ],
        {
          duration: 240,
          easing: "cubic-bezier(0.32, 0.72, 0, 1)",
        },
      );
      return;
    }

    toggleEl?.scrollIntoView?.({ block: "nearest" });
    const sectionEl = savedHostsSectionRef.current;
    const listEl = savedHostsListRef.current;
    if (!sectionEl || typeof sectionEl.animate !== "function") return;
    const targetTop = (toggleEl ?? sectionEl).getBoundingClientRect().top;
    const deltaY = clampDelta(pending.fromTop - targetTop);
    if (Math.abs(deltaY) <= 1) return;

    for (const animation of sectionEl.getAnimations?.() ?? []) {
      animation.cancel();
    }
    sectionEl.animate(
      [
        { transform: `translate3d(0, ${deltaY}px, 0)` },
        { transform: "translate3d(0, 0, 0)" },
      ],
      {
        duration: 240,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
      },
    );

    if (listEl && typeof listEl.animate === "function") {
      for (const animation of listEl.getAnimations?.() ?? []) {
        animation.cancel();
      }
      listEl.animate(
        [
          { opacity: 0 },
          { opacity: 1 },
        ],
        {
          duration: 200,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        },
      );
    }
  }, [isSavedHostsCollapsed, open]);

  if (!open) return null;

  function handleToggleSavedHosts() {
    if (!canCollapseSavedHosts) return;
    const toggleEl = savedHostsToggleRef.current;
    const fromTop = toggleEl?.getBoundingClientRect().top ?? 0;
    const nextCollapsed = !isSavedHostsCollapsed;
    pendingSavedHostsTransitionRef.current = {
      fromTop,
      toCollapsed: nextCollapsed,
      restoreFocus: typeof document !== "undefined" && document.activeElement === toggleEl,
    };
    setSavedHostsCollapsed(nextCollapsed);
  }

  const activeTag = filter.kind === "tag" ? tags.find((tag) => tag.id === filter.tagId) : undefined;
  const headerTitle =
    filter.kind === "active"
      ? t("ops.activeTunnels")
      : activeTag
        ? activeTag.name
        : t("ops.allHosts");

  const anyTunnelRunning = hosts.some((host) => isTunnelActive(runtimes[host.id]));

  const panelMenuActions: SchemaObjectMenuAction[] = [
    { label: t("ops.addHost"), run: onCreateHost },
    ...(onImportSshConfig ? [{ label: t("ops.importSshConfig"), run: onImportSshConfig }] : []),
    { label: t("ops.newTag"), separatorBefore: true, run: onCreateTag },
    ...(activeTag
      ? [{ label: t("ops.editCurrentTag", { value0: activeTag.name }), run: () => onEditTag(activeTag) }]
      : []),
    ...(anyTunnelRunning
      ? [{ label: t("ops.disconnectAllTunnels"), separatorBefore: true, run: onDisconnectAll }]
      : []),
  ];

  function openHostSession(host: SshHostProfile, inSplit = false) {
    setExpandedSessionHosts((current) => current[host.id] === true ? current : { ...current, [host.id]: true });
    onOpenSsh(host, inSplit);
  }

  function toggleTunnelSelection(hostId: string, ruleId: string) {
    setTunnelSelection((current) => {
      const selected = current[hostId] ?? [];
      return {
        ...current,
        [hostId]: selected.includes(ruleId) ? selected.filter((id) => id !== ruleId) : [...selected, ruleId],
      };
    });
  }

  async function startTunnels(hostId: string, ruleIds: string[]) {
    setStartingTunnelHosts((current) => ({ ...current, [hostId]: (current[hostId] ?? 0) + 1 }));
    try {
      if (await onStartTunnels(hostId, ruleIds)) {
        setTunnelSelection((current) => ({
          ...current,
          [hostId]: (current[hostId] ?? []).filter((id) => !ruleIds.includes(id)),
        }));
      }
    } finally {
      setStartingTunnelHosts((current) => {
        const nextCount = (current[hostId] ?? 1) - 1;
        if (nextCount > 0) return { ...current, [hostId]: nextCount };
        const rest = { ...current };
        delete rest[hostId];
        return rest;
      });
    }
  }

  function buildHostMenuActions(host: SshHostProfile): SchemaObjectMenuAction[] {
    const hasEnabledTunnels = host.tunnels.some((rule) => rule.enabled);
    return [
      { label: t("ops.menu.openSsh"), run: () => openHostSession(host) },
      { label: t("ops.menu.openSshSplit"), run: () => openHostSession(host, true) },
      {
        label: t("ops.menu.editHost"),
        separatorBefore: true,
        run: () => onEditHost(host, "config"),
      },
      { label: t("ops.menu.duplicateHost"), run: () => onDuplicateHost(host) },
      {
        label: t(host.pinned ? "ops.menu.unpinHost" : "ops.menu.pinHost"),
        run: () => onTogglePinHost(host),
      },
      {
        label: t("ops.menu.copySshCommand"),
        separatorBefore: true,
        run: () => onCopySshCommand(host, false),
      },
      ...(hasEnabledTunnels
        ? [
            {
              label: t("ops.menu.copyTunnelCommand"),
              run: () => onCopySshCommand(host, true),
            },
          ]
        : []),
      ...(host.tunnels.length > 0
        ? [{ label: t("ops.menu.detailsAndLogs"), run: () => onEditHost(host, "details") }]
        : []),
      {
        label: t("ops.menu.deleteHost"),
        separatorBefore: true,
        danger: true,
        run: () => onDeleteHost(host),
      },
    ];
  }

  function showContextMenu(
    event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
    trigger: HTMLElement,
    title: string,
    actions: SchemaObjectMenuAction[],
    hostId?: string,
  ) {
    event.preventDefault();
    event.stopPropagation();
    const isMouse =
      event.type === "contextmenu" &&
      "clientX" in event &&
      (event.clientX !== 0 || event.clientY !== 0);
    const position = isMouse
      ? { x: event.clientX, y: event.clientY, origin: trigger }
      : { anchor: trigger };
    setMenu({ ...position, hostId, title, actions });
  }

  function showHostContextMenu(
    event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
    host: SshHostProfile,
  ) {
    const trigger = event.currentTarget.querySelector<HTMLElement>("[data-ops-host-menu]") ?? event.currentTarget;
    showContextMenu(event, trigger, host.name, buildHostMenuActions(host), host.id);
  }

  function showTunnelContextMenu(
    event: MouseEvent<HTMLLIElement> | KeyboardEvent<HTMLLIElement>,
    ruleName: string,
    localEndpoint: string,
  ) {
    const row = event.currentTarget;
    const trigger = event.type === "keydown" && event.target instanceof HTMLElement
      ? event.target
      : row.querySelector<HTMLInputElement>("input:enabled") ?? row;
    showContextMenu(event, trigger, ruleName, [{
      label: t("ops.menu.copyTunnelEndpoint"),
      run: () => onCopyText(localEndpoint, t("ops.copiedEndpoint", { value0: localEndpoint })),
    }]);
  }

  function renderHostSessions(host: SshHostProfile, sessions: SshHostSession[]) {
    if (sessions.length === 0) return null;
    const listId = `${id}-sessions-${host.id}`;
    const expanded = expandedSessionHosts[host.id] ?? true;
    return (
      <div className="ops-host-group ops-host-session-group">
        <div className="ops-host-group-head">
          <button
            type="button"
            className="ops-host-group-summary"
            aria-controls={listId}
            aria-expanded={expanded}
            onClick={() => setExpandedSessionHosts((current) => ({ ...current, [host.id]: !(current[host.id] ?? true) }))}
          >
            <ActionIcon name={expanded ? "chevronDown" : "chevronRight"} />
            <span>{t(sessions.length === 1 ? "ops.sessions.single" : "ops.sessions.count", { value0: sessions.length })}</span>
          </button>
        </div>
        <ul id={listId} className="ops-host-session-list" aria-label={t("ops.sessions.forHost", { value0: host.name })}
          hidden={!expanded} onKeyDown={moveSessionFocus}>
          {sessions.map(({ tabId, paneId, title, status, connectionState, active, inSplit }) => {
            const isHealthyRunning = status === "running" && connectionState === "active";
            const dotState = connectionState === "linkDown" ? "error"
              : isHealthyRunning ? "connected"
              : status === "running" || status === "starting" ? "connecting" : status;
            const statusLabel = connectionState && connectionState !== "active"
              ? t(`terminal.connectionState.${connectionState}`)
              : status === "running" && !isHealthyRunning
                ? t("terminal.connectionState.unverified")
                : t(`ops.sessions.status.${status}`);
            return (
            <li key={paneId} className="ops-host-session" data-current={active || undefined}>
              <button type="button" className="ops-host-session-target" title={title} aria-label={title}
                aria-describedby={`${listId}-${paneId}-status`} aria-current={active || undefined}
                onClick={() => onSelectSshSession(tabId, paneId)}>
                <span className="ops-host-status-dot" data-state={dotState} aria-hidden="true" />
                <span className="ops-host-session-text">
                  <span className="ops-host-session-title">{title}</span>
                  <span id={`${listId}-${paneId}-status`} className="ops-host-session-meta">
                    {inSplit && <span>{t("ops.sessions.inSplit")}{" "}</span>}
                    <span className={isHealthyRunning ? "visually-hidden" : undefined}>{statusLabel}</span>
                  </span>
                </span>
              </button>
              {(status === "error" || status === "exited" || status === "disconnected") && (
                <IconButton className="ops-host-action-btn" icon="refresh" label={t("ops.sessions.retryFor", { value0: title })}
                  onClick={() => onRetrySshSession(tabId, paneId)} />
              )}
              <IconButton className="ops-host-action-btn ops-host-session-close" icon="close" label={t("ops.sessions.closeFor", { value0: title })}
                onClick={() => onCloseSshSession(tabId, paneId)} />
            </li>
            );
          })}
        </ul>
      </div>
    );
  }

  function renderHostCard(host: SshHostProfile) {
    const runtime = runtimes[host.id];
    const recovery = agentFailureMessage(t, host, runtime);
    const credentialHint = runtime?.lastError && authHint(t, host.auth, runtime.lastError);
    const failure = recovery ?? (credentialHint ? t("ops.keys.backgroundDenied") : runtime?.lastError);
    const tunnelState = runtime?.state ?? "disconnected";
    const sessions = sshHostSessions?.[host.id] ?? [];
    const state = hostState(host.id);
    const running = isTunnelActive(runtime);
    const activeRuleIds = running ? runtime?.activeRuleIds ?? [] : [];
    const connectedRuleIds = running ? runtime?.connectedRuleIds ?? (tunnelState === "connected" ? activeRuleIds : []) : [];
    const selectedRuleIds = host.tunnels
      .filter(({ id }) => tunnelSelection[host.id]?.includes(id) && !activeRuleIds.includes(id))
      .map(({ id }) => id);
    const hasSelection = selectedRuleIds.length > 0;
    const canStopTunnels = running && !hasSelection;
    const showTunnelAction = hasSelection || canStopTunnels;
    const startingTunnels = (startingTunnelHosts[host.id] ?? 0) > 0;
    const expanded = expandedHostIds[host.id] ?? filter.kind === "active";
    const envColor = resolveHostColor(host, tags);
    const endpoint = `${host.username}@${host.host}${host.port !== 22 ? `:${host.port}` : ""}`;
    const stateLabel = state === "connecting" && sessions.some(session => session.connectionState === "unverified")
      ? t("terminal.connectionState.unverified") : t(`ops.status.${state}`);
    const hostTags = host.tagIds
      .map((tagId) => tags.find((item) => item.id === tagId))
      .filter((item): item is OpsTag => Boolean(item));
    const displayTags = activeTag
      ? hostTags.filter((tag) => tag.id !== activeTag.id)
      : hostTags;
    const primaryTag = displayTags[0];
    const extraTagCount = Math.max(0, displayTags.length - 1);
    const allTagNamesTitle = hostTags.map((tag) => tag.name).join(", ");

    return (
      <li
        key={host.id}
        className="ops-host-card"
        data-state={state}
        data-color={envColor !== "none" ? envColor : undefined}
        onContextMenu={(event) => showHostContextMenu(event, host)}
      >
        <div className="ops-host-row">
          <span
            className="ops-host-status-dot"
            data-state={state}
            aria-label={stateLabel}
          />

          <div className="ops-host-meta" onDoubleClick={() => openHostSession(host)}
            title={failure ? `${stateLabel}: ${failure}` : `${endpoint} · ${stateLabel}`}>
            <div className="ops-host-title-line">
              <strong className="ops-host-name">{host.name}</strong>
              {host.credentialNeedsRebind && (
                <span
                  className="ops-tab-count-pill"
                  data-rebind="true"
                  title={translateOptional(
                    t,
                    "ops.credentialRebindSidebarNotice",
                    "Saved credential needs re-confirmation after upgrade. Click to update.",
                  )}
                >
                  {translateOptional(t, "ops.credentialRebindBadge", "Re-enter credential")}
                </span>
              )}
            </div>
            <div className="ops-host-subline">
              {primaryTag && (
                <span
                  className="ops-host-env-tag"
                  data-color={primaryTag.color !== "none" ? primaryTag.color : undefined}
                  title={allTagNamesTitle}
                >
                  {primaryTag.name}
                </span>
              )}
              {extraTagCount > 0 && (
                <span className="ops-host-env-tag-more" title={allTagNamesTitle}>
                  +{extraTagCount}
                </span>
              )}
              <span className="ops-host-endpoint">{endpoint}</span>
            </div>
          </div>

          <div className="ops-host-row-actions">
            <Button size="small" variant="ghost" className="ops-host-new-session"
              aria-label={t("ops.openSshFor", { value0: host.name })} title={t("ops.menu.openSsh")}
              onClick={() => openHostSession(host)}>
              <ActionIcon name="terminalAdd" />
              <span className="ops-host-new-session-label">{t("ops.menu.openSsh")}</span>
            </Button>
            <button
              type="button"
              className="ops-host-action-btn"
              title={t("ops.hostActions")}
              aria-label={t("ops.hostActionsFor", { value0: host.name })}
              aria-haspopup="menu"
              aria-expanded={menu?.hostId === host.id}
              data-ops-host-menu
              onKeyDown={(event) => {
                if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) showHostContextMenu(event, host);
              }}
              onClick={(event) =>
                setMenu({
                  anchor: event.currentTarget,
                  hostId: host.id,
                  title: host.name,
                  actions: buildHostMenuActions(host),
                })
              }
            >
              <ActionIcon name="more" />
            </button>
          </div>
        </div>

        {failure && (recovery || tunnelState !== "reconnecting") && (
          <button
            type="button"
            className="ops-host-error-line"
            data-recovery={recovery ? "true" : undefined}
            title={recovery ?? (credentialHint ? `${credentialHint} ${runtime?.lastError}` : failure)}
            onClick={() => onEditHost(host, !recovery && (host.credentialNeedsRebind || credentialHint) ? "config" : "details")}
          >
            <ActionIcon name="warning" />
            <span>{failure}</span>
          </button>
        )}

        {host.credentialNeedsRebind && !failure && (
          <button
            type="button"
            className="ops-host-error-line"
            data-rebind-notice="true"
            onClick={() => onEditHost(host, "config")}
          >
            <ActionIcon name="warning" />
            <span>
              {translateOptional(
                t,
                "ops.credentialRebindSidebarNotice",
                "Saved credential needs re-confirmation after upgrade. Click to update.",
              )}
            </span>
          </button>
        )}

        {renderHostSessions(host, sessions)}

        {host.tunnels.length > 0 && (
          <div className="ops-host-group">
            <div className="ops-host-group-head ops-tunnel-group-head">
              <button type="button" className="ops-host-group-summary" aria-expanded={expanded} onClick={() => onExpandHost(host.id, !expanded)}>
                <ActionIcon name={expanded ? "chevronDown" : "chevronRight"} />
                <span>
                  {connectedRuleIds.length > 0
                    ? t("ops.tunnelsSummaryActive", {
                        value0: connectedRuleIds.length,
                        value1: host.tunnels.length,
                      })
                    : t("ops.tunnelsSummaryCount", { value0: host.tunnels.length })}
                </span>
              </button>
              <Button
                size="small"
                variant="ghost"
                className={`ops-host-group-action${canStopTunnels ? " ops-tunnel-stop-btn" : ""}`}
                disabled={!showTunnelAction || (hasSelection && startingTunnels)}
                aria-hidden={!showTunnelAction || undefined}
                aria-label={t(canStopTunnels ? "ops.disconnectTunnelsFor" : "ops.connectTunnelsFor", { value0: host.name })}
                onClick={() => {
                  if (canStopTunnels) onStopTunnels(host.id);
                  else void startTunnels(host.id, selectedRuleIds);
                }}
              >
                <ActionIcon name="bolt" />
                <span className="ops-tunnel-action-full">{t(canStopTunnels ? "ops.menu.disconnectTunnels" : "ops.menu.connectTunnels")}</span>
                <span className="ops-tunnel-action-short">{t(canStopTunnels ? "ops.inspect.stop" : "ops.inspect.start")}</span>
              </Button>
            </div>

            {expanded && (
              <ul className="ops-tunnel-list" role="list">
                {host.tunnels.map((rule) => {
                  const formatted = formatRuleShort(rule);
                  const ruleActive = activeRuleIds.includes(rule.id);
                  const ruleConnected = connectedRuleIds.includes(rule.id);
                  const session = runtime?.sessions?.find((item) => item.ruleIds.includes(rule.id));
                  const ruleName = rule.name || formatted.localEndpoint;
                  const kindLabel = t(tunnelKindLabels[rule.kind]);
                  const selected = selectedRuleIds.includes(rule.id);
                  const selectionDisabled = ruleActive || startingTunnels;
                  const route = formatted.remoteEndpoint
                    ? `${formatted.localEndpoint} → ${formatted.remoteEndpoint}`
                    : formatted.localEndpoint;
                  return (
                    <li
                      key={rule.id}
                      className="ops-tunnel-list-row"
                      data-selected={selected || undefined}
                      tabIndex={session ? -1 : selectionDisabled ? 0 : undefined}
                      aria-label={selectionDisabled ? ruleName : undefined}
                      onContextMenu={(event) => showTunnelContextMenu(event, ruleName, formatted.localEndpoint)}
                      onKeyDown={(event) => {
                        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                          showTunnelContextMenu(event, ruleName, formatted.localEndpoint);
                        }
                      }}
                    >
                      <label
                        className="ops-tunnel-selection"
                        onClick={(event) => {
                          if (event.button !== 0 || event.ctrlKey) event.preventDefault();
                        }}
                        onAuxClick={(event) => {
                          // WebKit also activates the checkbox from auxiliary clicks on its label.
                          event.preventDefault();
                        }}
                      >
                        <span className="ops-tunnel-checkbox" hidden={!!session}>
                          <input
                            type="checkbox"
                            className="ops-tunnel-chip-check"
                            checked={selected}
                            disabled={selectionDisabled}
                            aria-label={t("ops.selectTunnelRule", { value0: ruleName })}
                            aria-description={`${kindLabel} · ${route}`}
                            onChange={() => toggleTunnelSelection(host.id, rule.id)}
                          />
                        </span>
                        <span className="ops-tunnel-kind-marker" title={kindLabel} aria-hidden="true">
                          {formatted.kindLetter}
                        </span>
                        <span className="ops-tunnel-info" title={route}>
                          {rule.name && <span className="ops-tunnel-rule-name">{rule.name}</span>}
                          <span className="ops-tunnel-rule-map" aria-hidden="true">
                            <span className="ops-tunnel-route-full">{route}</span>
                            <span className="ops-tunnel-route-compact">{formatted.compactRoute}</span>
                          </span>
                        </span>
                      </label>
                      <span className="ops-tunnel-row-action">
                        {session ? (
                          <OpsTunnelDetails
                            key={session.id + session.state}
                            host={host}
                            rule={rule}
                            name={ruleName}
                            session={session}
                            store={store}
                            probeTunnel={probeTunnel}
                            tunnelLogs={tunnelLogs}
                            onCopyText={onCopyText}
                            onCopyCommand={() => onCopySshCommand(host, true, rule.id)}
                          />
                        ) : ruleActive ? (
                          <span className="ops-host-status-dot" data-state={ruleConnected ? "connected" : "connecting"}
                            role="img" aria-label={t(ruleConnected ? "ops.status.connected" : "ops.status.connecting")} />
                        ) : !hasSelection && (
                          <IconButton icon="bolt" className="ops-host-action-btn ops-tunnel-quick-start" disabled={startingTunnels}
                            label={t("ops.connectTunnelRule", { value0: ruleName })}
                            onClick={() => void startTunnels(host.id, [rule.id])} />
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </li>
    );
  }

  return (
    <aside
      ref={sidebarRef}
      id={id}
      className="ops-ssh-sidebar"
      data-window-focused={windowFocused || undefined}
      style={{ width: `${width}px` }}
      aria-label={t("ops.sidebarLabel")}
    >
      <header className="ops-sidebar-header">
        <div className="ops-sidebar-title">
          {activeTag && activeTag.color !== "none" && (
            <span className="ops-host-tag-dot" data-color={activeTag.color} aria-hidden="true" />
          )}
          <h2>{headerTitle}</h2>
        </div>
        <div className="ops-sidebar-header-actions">
          {onManageKeys && (
            <IconButton className="terminal-header-tool" icon="key" label={t("ops.keys.title")} onClick={onManageKeys} />
          )}
          <IconButton
            className="terminal-header-tool"
            icon="add"
            label={t("ops.addHost")}
            onClick={onCreateHost}
          />
          <IconButton
            className="terminal-header-tool"
            icon="more"
            label={t("ops.sidebarActions")}
            aria-haspopup="menu"
            onClick={(event) =>
              setMenu({
                anchor: event.currentTarget,
                title: headerTitle,
                actions: panelMenuActions,
              })
            }
          />
        </div>
      </header>

      <div className="ops-sidebar-search-wrap">
        <ActionIcon name="search" />
        <input
          type="search"
          className="ops-sidebar-search"
          placeholder={t("ops.searchPlaceholder")}
          aria-label={t("ops.searchPlaceholder")}
          value={search}
          onChange={(event) => onSearchChange(event.target.value)}
        />
      </div>

      <div className="ops-sidebar-list">
        {visibleHosts.length === 0 ? (
          <div className="ops-sidebar-empty">
            <EmptyState
              compact
              icon={
                <ActionIcon
                  name={
                    filter.kind === "active"
                      ? "tunnel"
                      : activeTag
                        ? activeTag.icon
                        : "server"
                  }
                />
              }
              title={t(
                filter.kind === "active"
                  ? "ops.emptyActiveTitle"
                  : search.trim()
                    ? "ops.emptyFilterTitle"
                    : hosts.length === 0
                      ? "ops.emptyTitle"
                      : "ops.emptyFilterTitle",
              )}
              description={t(
                filter.kind === "active"
                  ? "ops.emptyActiveDescription"
                  : search.trim()
                    ? "ops.emptyFilterDescription"
                    : hosts.length === 0
                      ? "ops.emptyDescription"
                      : "ops.emptyFilterDescription",
              )}
              actions={
                filter.kind === "active" ? (
                  hosts.length === 0 ? (
                    <Button type="button" size="small" variant="secondary" onClick={onCreateHost}>
                      <ActionIcon name="add" />
                      {t("ops.addHost")}
                    </Button>
                  ) : undefined
                ) : search.trim() ? undefined : hosts.length === 0 ? (
                  <>
                    <Button type="button" size="small" variant="primary" onClick={onCreateHost}>
                      <ActionIcon name="add" />
                      {t("ops.addHost")}
                    </Button>
                    {onImportSshConfig && (
                      <Button type="button" size="small" onClick={onImportSshConfig}>
                        {t("ops.importSshConfigShort")}
                      </Button>
                    )}
                  </>
                ) : activeTag ? (
                  <Button type="button" size="small" variant="secondary" onClick={onCreateHost}>
                    <ActionIcon name="add" />
                    {t("ops.addHost")}
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <>
            {connectedHosts.length > 0 && (
              <section
                className="ops-host-section ops-host-section-connected"
                aria-label={sectionLabel}
              >
                <h3>
                  {allConnected && <span className="ops-section-live-dot" aria-hidden="true" />}
                  <span>{sectionLabel}</span>
                  <span className="ops-section-count">{connectedHosts.length}</span>
                </h3>
                <ul className="ops-host-list">{connectedHosts.map(renderHostCard)}</ul>
              </section>
            )}
            {pinnedHosts.length > 0 && (
              <section className="ops-host-section" aria-label={t("ops.pinnedSection")}>
                <h3>{t("ops.pinnedSection")}</h3>
                <ul className="ops-host-list">{pinnedHosts.map(renderHostCard)}</ul>
              </section>
            )}
            {regularHosts.length > 0 && !isSavedHostsCollapsed && (
              <section
                ref={savedHostsSectionRef}
                className="ops-host-section ops-host-section-saved"
                aria-label={t("ops.savedHostsSection")}
              >
                {canCollapseSavedHosts ? (
                  <h3 className="ops-host-section-heading-collapsible">
                    <button
                      ref={savedHostsToggleRef}
                      type="button"
                      className="ops-section-toggle"
                      aria-expanded={true}
                      aria-controls={savedHostsListId}
                      title={t("ops.collapseSavedHosts")}
                      onClick={handleToggleSavedHosts}
                    >
                      <ActionIcon name="chevronDown" className="ops-section-chevron" />
                      <span>{t("ops.savedHostsSection")}</span>
                      <span className="ops-section-count">{regularHosts.length}</span>
                    </button>
                  </h3>
                ) : hasLeadingSection ? (
                  <h3>
                    <span>{t("ops.savedHostsSection")}</span>
                    <span className="ops-section-count">{regularHosts.length}</span>
                  </h3>
                ) : null}
                <ul id={savedHostsListId} ref={savedHostsListRef} className="ops-host-list">
                  {regularHosts.map(renderHostCard)}
                </ul>
              </section>
            )}
          </>
        )}
      </div>

      {isSavedHostsCollapsed && (
        <div
          ref={savedHostsDockRef}
          className="ops-saved-hosts-dock"
          data-collapsed="true"
        >
          <h3 className="ops-saved-hosts-dock-heading">
            <button
              ref={savedHostsToggleRef}
              type="button"
              className="ops-section-toggle ops-section-toggle-docked"
              aria-expanded={false}
              title={t("ops.expandSavedHosts")}
              onClick={handleToggleSavedHosts}
            >
              <ActionIcon name="chevronUp" className="ops-section-chevron" />
              <span>{t("ops.savedHostsSection")}</span>
              <span className="ops-section-count">{regularHosts.length}</span>
            </button>
          </h3>
        </div>
      )}

      {menu &&
        (menu.anchor ? (
          <SchemaObjectMenu
            anchor={menu.anchor}
            name={menu.title}
            actions={menu.actions}
            onClose={(restoreFocus) => { setMenu(null); if (restoreFocus) menu.anchor?.focus({ preventScroll: true }); }}
          />
        ) : (
          <SchemaObjectMenu
            x={menu.x ?? 0}
            y={menu.y ?? 0}
            origin={menu.origin}
            name={menu.title}
            actions={menu.actions}
            onClose={(restoreFocus) => { setMenu(null); if (restoreFocus) menu.origin?.focus({ preventScroll: true }); }}
          />
        ))}
    </aside>
  );
}
