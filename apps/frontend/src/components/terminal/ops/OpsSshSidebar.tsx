import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { Button } from "../../../design-system/Button";
import { EmptyState } from "../../../design-system/EmptyState";
import { useI18n, type Translate } from "../../../i18n";
import type {
  HostTunnelRuntime,
  OpsTag,
  PortForwardRule,
  SshHostProfile,
} from "../../../platform/ops";
import { ActionIcon } from "../../ActionIcon";
import { IconButton } from "../../IconButton";
import { SchemaObjectMenu, type SchemaObjectMenuAction } from "../../SchemaObjectMenu";
import {
  filterOpsHosts,
  isTunnelActive,
  resolveHostColor,
  type OpsFilter,
} from "./ops-store";

export interface OpsSshSidebarProps {
  id: string;
  open: boolean;
  width: number;
  tags: OpsTag[];
  hosts: SshHostProfile[];
  runtimes: Record<string, HostTunnelRuntime>;
  sshHostSessions?: Record<string, { running: number; spawning: number }>;
  filter: OpsFilter;
  search: string;
  expandedHostIds: Record<string, boolean>;
  onSearchChange: (search: string) => void;
  onToggleExpandHost: (hostId: string) => void;
  onOpenSsh: (host: SshHostProfile, inSplit?: boolean) => void;
  onToggleTunnel: (host: SshHostProfile) => void;
  onToggleRuleEnabled: (host: SshHostProfile, ruleId: string) => void;
  onCopyText: (text: string, label: string) => void;
  onCopySshCommand: (host: SshHostProfile, includeTunnels: boolean) => void;
  onCreateHost: () => void;
  onEditHost: (host: SshHostProfile, initialTab?: "config" | "details") => void;
  onDuplicateHost: (host: SshHostProfile) => void;
  onTogglePinHost: (host: SshHostProfile) => void;
  onDeleteHost: (host: SshHostProfile) => void;
  onImportSshConfig?: () => void;
  onCreateTag: () => void;
  onEditTag: (tag: OpsTag) => void;
  onDisconnectAll: () => void;
}

function translateOptional(t: Translate, key: string, fallback: string): string {
  const translated = (t as (k: string) => string)(key);
  return translated === key ? fallback : translated;
}

function formatRuleShort(rule: PortForwardRule): { kindBadge: string; localEndpoint: string; remoteEndpoint?: string } {
  if (rule.kind === "dynamic") {
    return { kindBadge: "D", localEndpoint: `${rule.bindHost}:${rule.bindPort}` };
  }
  const target = `${rule.targetHost ?? "127.0.0.1"}:${rule.targetPort ?? ""}`;
  if (rule.kind === "remote") {
    return {
      kindBadge: "R",
      localEndpoint: target,
      remoteEndpoint: `${rule.bindHost}:${rule.bindPort}`,
    };
  }
  return {
    kindBadge: "L",
    localEndpoint: `${rule.bindHost}:${rule.bindPort}`,
    remoteEndpoint: target,
  };
}

export function OpsSshSidebar({
  id,
  open,
  width,
  tags,
  hosts,
  runtimes,
  sshHostSessions,
  filter,
  search,
  expandedHostIds,
  onSearchChange,
  onToggleExpandHost,
  onOpenSsh,
  onToggleTunnel,
  onToggleRuleEnabled,
  onCopyText,
  onCopySshCommand,
  onCreateHost,
  onEditHost,
  onDuplicateHost,
  onTogglePinHost,
  onDeleteHost,
  onImportSshConfig,
  onCreateTag,
  onEditTag,
  onDisconnectAll,
}: OpsSshSidebarProps) {
  const { t } = useI18n();
  const savedHostsListId = useId();
  const [savedHostsCollapsed, setSavedHostsCollapsed] = useState(false);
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
    title: string;
    actions: SchemaObjectMenuAction[];
  } | null>(null);

  const visibleHosts = open ? filterOpsHosts(hosts, tags, runtimes, filter, search) : [];
  const isSearching = search.trim().length > 0;

  function isHostRunning(host: SshHostProfile): boolean {
    if (isTunnelActive(runtimes[host.id])) return true;
    const sshSession = sshHostSessions?.[host.id];
    return Boolean(sshSession && (sshSession.running > 0 || sshSession.spawning > 0));
  }

  const showConnectedSection = filter.kind !== "active";
  const connectedHosts = showConnectedSection ? visibleHosts.filter(isHostRunning) : [];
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

  function buildHostMenuActions(host: SshHostProfile): SchemaObjectMenuAction[] {
    const runtime = runtimes[host.id];
    const running = isTunnelActive(runtime);
    const hasEnabledTunnels = host.tunnels.some((rule) => rule.enabled);
    return [
      { label: t("ops.menu.openSsh"), run: () => onOpenSsh(host, false) },
      { label: t("ops.menu.openSshSplit"), run: () => onOpenSsh(host, true) },
      ...(host.tunnels.length > 0
        ? [
            {
              label: t(running ? "ops.menu.disconnectTunnels" : "ops.menu.connectTunnels"),
              separatorBefore: true,
              disabled: !running && !hasEnabledTunnels,
              run: () => onToggleTunnel(host),
            },
            {
              label: t("ops.menu.detailsAndLogs"),
              run: () => onEditHost(host, "details"),
            },
          ]
        : []),
      {
        label: t("ops.menu.editHost"),
        separatorBefore: host.tunnels.length === 0,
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
      {
        label: t("ops.menu.deleteHost"),
        separatorBefore: true,
        run: () => onDeleteHost(host),
      },
    ];
  }

  function showHostContextMenu(
    event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
    host: SshHostProfile,
  ) {
    event.preventDefault();
    event.stopPropagation();
    const isMouse =
      event.type === "contextmenu" &&
      "clientX" in event &&
      (event.clientX !== 0 || event.clientY !== 0);
    if (isMouse) {
      setMenu({
        x: event.clientX,
        y: event.clientY,
        origin: event.currentTarget,
        title: host.name,
        actions: buildHostMenuActions(host),
      });
    } else {
      setMenu({
        anchor: event.currentTarget,
        title: host.name,
        actions: buildHostMenuActions(host),
      });
    }
  }

  function renderHostCard(host: SshHostProfile) {
    const runtime = runtimes[host.id];
    const tunnelState = runtime?.state ?? "disconnected";
    const sshSession = sshHostSessions?.[host.id];
    const hasRunningSsh = Boolean(sshSession && sshSession.running > 0);
    const hasSpawningSsh = Boolean(sshSession && sshSession.spawning > 0);
    const state =
      tunnelState === "error"
        ? "error"
        : tunnelState === "connected" || hasRunningSsh
          ? "connected"
          : tunnelState === "connecting" || tunnelState === "reconnecting" || hasSpawningSsh
            ? "connecting"
            : "disconnected";
    const running = isTunnelActive(runtime);
    const enabledTunnels = host.tunnels.filter((rule) => rule.enabled);
    const expanded = Boolean(expandedHostIds[host.id]);
    const envColor = resolveHostColor(host, tags);
    const endpoint = `${host.username}@${host.host}${host.port !== 22 ? `:${host.port}` : ""}`;
    const stateLabel = t(`ops.status.${state}`);
    const hostTags = host.tagIds
      .map((tagId) => tags.find((item) => item.id === tagId))
      .filter((item): item is OpsTag => Boolean(item));
    const displayTags = activeTag
      ? hostTags.filter((tag) => tag.id !== activeTag.id)
      : hostTags;
    const primaryTag = displayTags[0];
    const extraTagCount = Math.max(0, displayTags.length - 1);
    const allTagNamesTitle = hostTags.map((tag) => tag.name).join(", ");
    const activeSshCount = sshSession?.running ?? 0;

    return (
      <li
        key={host.id}
        className="ops-host-card"
        data-state={state}
        data-color={envColor !== "none" ? envColor : undefined}
      >
        <div
          className="ops-host-row"
          role="button"
          tabIndex={0}
          aria-label={`${host.name} (${endpoint})`}
          title={runtime?.lastError ? `${stateLabel}: ${runtime.lastError}` : `${endpoint} · ${stateLabel}`}
          onDoubleClick={() => onOpenSsh(host, false)}
          onContextMenu={(event) => showHostContextMenu(event, host)}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onOpenSsh(host, false);
            } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
              showHostContextMenu(event, host);
            }
          }}
        >
          <span
            className="ops-host-status-dot"
            data-state={state}
            aria-label={stateLabel}
          />

          <div className="ops-host-meta">
            <div className="ops-host-title-line">
              <strong className="ops-host-name">{host.name}</strong>
              {activeSshCount > 1 && (
                <span className="ops-host-session-count" title={t("ops.status.connected")}>
                  ×{activeSshCount}
                </span>
              )}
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

          <div className="ops-host-actions" onClick={(event) => event.stopPropagation()}>
            <button
              type="button"
              className="ops-host-action-btn"
              title={t("ops.menu.openSsh")}
              aria-label={t("ops.openSshFor", { value0: host.name })}
              onClick={() => onOpenSsh(host, false)}
            >
              <ActionIcon name="terminal" />
            </button>

            {host.tunnels.length > 0 && (
              <button
                type="button"
                className="ops-host-action-btn ops-tunnel-toggle-btn"
                data-active={running || undefined}
                disabled={!running && enabledTunnels.length === 0}
                title={t(running ? "ops.menu.disconnectTunnels" : "ops.menu.connectTunnels")}
                aria-label={t(
                  running ? "ops.disconnectTunnelsFor" : "ops.connectTunnelsFor",
                  { value0: host.name },
                )}
                aria-pressed={running}
                onClick={() => onToggleTunnel(host)}
              >
                <ActionIcon name="bolt" />
              </button>
            )}

            <button
              type="button"
              className="ops-host-action-btn"
              title={t("ops.hostActions")}
              aria-label={t("ops.hostActionsFor", { value0: host.name })}
              aria-haspopup="menu"
              onClick={(event) =>
                setMenu({
                  anchor: event.currentTarget,
                  title: host.name,
                  actions: buildHostMenuActions(host),
                })
              }
            >
              <ActionIcon name="more" />
            </button>
          </div>
        </div>

        {state === "error" && runtime?.lastError && (
          <button
            type="button"
            className="ops-host-error-line"
            onClick={() => onEditHost(host, host.credentialNeedsRebind ? "config" : "details")}
          >
            <ActionIcon name="warning" />
            <span>{runtime.lastError}</span>
          </button>
        )}

        {host.credentialNeedsRebind && !(state === "error" && runtime?.lastError) && (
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

        {host.tunnels.length > 0 && (
          <div className="ops-host-tunnels-wrap">
            <button
              type="button"
              className="ops-host-tunnels-summary"
              aria-expanded={expanded}
              onClick={() => onToggleExpandHost(host.id)}
            >
              <ActionIcon name={expanded ? "chevronDown" : "chevronRight"} />
              <span>
                {running
                  ? t("ops.tunnelsSummaryActive", {
                      value0: runtime?.activeRuleIds.length ?? enabledTunnels.length,
                      value1: host.tunnels.length,
                    })
                  : t("ops.tunnelsSummaryCount", { value0: host.tunnels.length })}
              </span>
            </button>

            {expanded && (
              <ul className="ops-tunnel-chip-list">
                {host.tunnels.map((rule) => {
                  const formatted = formatRuleShort(rule);
                  const ruleActive = Boolean(
                    running && runtime?.activeRuleIds.includes(rule.id),
                  );
                  return (
                    <li
                      key={rule.id}
                      className="ops-tunnel-chip"
                      data-active={ruleActive || undefined}
                      data-disabled={!rule.enabled || undefined}
                    >
                      <input
                        type="checkbox"
                        className="ops-tunnel-chip-check"
                        checked={rule.enabled}
                        aria-label={t("ops.toggleTunnelRule", {
                          value0: rule.name || formatted.localEndpoint,
                        })}
                        onChange={() => onToggleRuleEnabled(host, rule.id)}
                      />
                      <span className="ops-tunnel-kind-badge" data-kind={rule.kind}>
                        {formatted.kindBadge}
                      </span>
                      <button
                        type="button"
                        className="ops-tunnel-endpoint-btn"
                        title={t("ops.clickToCopyLocal", { value0: formatted.localEndpoint })}
                        onClick={() =>
                          onCopyText(
                            formatted.localEndpoint,
                            t("ops.copiedEndpoint", { value0: formatted.localEndpoint }),
                          )
                        }
                      >
                        {rule.name ? (
                          <span className="ops-tunnel-rule-name">{rule.name}</span>
                        ) : null}
                        <span className="ops-tunnel-rule-map">
                          {formatted.remoteEndpoint
                            ? `${formatted.localEndpoint} → ${formatted.remoteEndpoint}`
                            : formatted.localEndpoint}
                        </span>
                      </button>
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
                aria-label={t("ops.connectedSection")}
              >
                <h3>
                  <span className="ops-section-live-dot" aria-hidden="true" />
                  <span>{t("ops.connectedSection")}</span>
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
