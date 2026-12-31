import { restoreMenuFocus } from "../popup-layout";
import { commandDestination, type PendingCommand } from "./command-delivery";
import "@xterm/xterm/css/xterm.css";
import { memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { useStore } from "zustand";
import { Button } from "../../design-system/Button";
import { EmptyState } from "../../design-system/EmptyState";
import { ModalSurface } from "../../design-system/ModalSurface";
import { useResolvedTheme } from "../../design-system/theme";
import { readPanelWidth, writePanelWidth, WORKSPACE_ACTIVITY_WIDTH } from "../../design-system/workspace-layout";
import { useI18n } from "../../i18n";
import type { CodeReviewPlatform } from "../../platform/code-review";
import { defaultAppSettings } from "../../platform/settings-defaults";
import type { OpsPlatform, PrivilegeSecretKind, PrivilegeSecretStatus, SshHostProfile } from "../../platform/ops";
import type { BrowserBridgeSettings, TerminalSettings } from "../../platform/settings-types";
import type { TerminalCommandRiskAssessment, TerminalPlatform, TerminalShellProfile } from "../../platform/terminal";
import { ActionIcon } from "../ActionIcon";
import { stripTerminalControlChars } from "../agents/renderer";
import { formatAttachmentsForPrompt, MAX_TERMINAL_EVIDENCE_CHARS, type TerminalAgentHandoffPayload } from "../agents/agent-draft-attachments";
import { terminalEvidence } from "./terminal-evidence";
import { IconButton } from "../IconButton";
import { SidebarRail } from "../SidebarRail";
import { QUIT_CONFIRM_MS } from "../ConfirmQuitShortcut";
import { formatCommandShortcut, commandBracketDirection, tabIndexShortcutDigit, usesAppleKeyboard } from "../command-shortcuts";
import { writeTerminalClipboard } from "./terminal-clipboard";
import { TerminalPane, type TerminalCodeNavigation, type TerminalHostActions } from "./TerminalPane";
import { sshReconnectTarget } from "./terminal-ssh-reconnect";
import { TerminalCommandPalette } from "./TerminalCommandPalette";
import { TerminalDiagnosticsHud } from "./TerminalDiagnosticsHud";
import { TerminalHostKeyModal } from "./TerminalHostKeyModal";
import { TerminalLocalProfileModal } from "./TerminalLocalProfileModal";
import { TerminalPrivilegeModal } from "./TerminalPrivilegeModal";
import { prepareQuickCommand } from "./quick-command-delivery";
import { TerminalQuickCommandsBar } from "./TerminalQuickCommandsBar";
import { TerminalRemotePortsPopover } from "./TerminalRemotePortsPopover";
import type { TerminalPaletteItem } from "./terminal-command-palette";
import {
  loadSavedLocalProfiles,
  saveLocalProfiles,
  type SavedLocalTerminalProfile,
} from "./terminal-local-profiles";
import {
  isQuickCommandAvailable,
  loadQuickBarVisible,
  loadQuickCommands,
  saveQuickBarVisible,
  saveQuickCommands,
  type QuickCommand,
  type QuickCommandContext,
} from "./terminal-quick-commands";
import {
  createTerminalSyncGroupsStore,
  useTerminalSyncGroupsStore,
} from "./terminal-sync-groups";
import type { TerminalCommandSummary } from "./terminal-command-history";
import { TerminalMarkdownPreview } from "./TerminalMarkdownPreview";
import { TerminalRemoteFilesPanel } from "./TerminalRemoteFilesPanel";
import {
  createRemoteTransferStore,
  failRemoteTransferOnDisconnect,
  reportDropLimit,
  startRemoteTransfer,
} from "./terminal-remote-transfer-store";
import { TerminalSplitTree } from "./TerminalSplitTree";
import { getPlatform } from "../../platform";
import { TerminalTabBar } from "./TerminalTabBar";
import { TerminalTabMenu } from "./TerminalTabMenu";
import type { OpenAgentRecovery } from "./ops/OpsAgentRecovery";
import { OpsSidebarRegion } from "./ops/OpsSidebarRegion";
import { createOpsStore, isProductionSshHost, stopTunnelRule, useOpsStore } from "./ops/ops-store";
import { createTerminalStore, useTerminalStore } from "./terminal-store";
import {
  clearSavedTerminalWorkspaceLayout,
  loadTerminalWorkspaceLayout,
  MAX_PERSISTED_TABS,
  MAX_PERSISTED_PANES,
  saveTerminalWorkspaceLayout,
} from "./terminal-persistence";
import { hasActiveTerminalComposition } from "./terminal-input";
import { terminalPresetTheme } from "./terminal-theme";
import type { SidebarMode } from "./terminal-sidebar";
import { collectPaneIds, getSplitLayout, containsPane, formatSshSessionTitle, formatTabTitle } from "./terminal-tree";
import type {
  FocusDirection,
  SplitSide,
  SshHostSession,
  TerminalOpenRequest,
  TerminalPaneController,
  TerminalPaneModel,
  TerminalTabColor,
  TerminalTabModel,
} from "./terminal-types";

export interface TerminalWorkspaceProps {
  api: TerminalPlatform;
  opsApi?: OpsPlatform;
  opsMode?: "full" | "sandboxed";
  sidebarId?: string;
  sidebarOpen?: boolean;
  onSidebarModeChange?: (mode: SidebarMode) => void;
  onOpenDetails?: () => void;
  setSidebarOpen?: (open: boolean | ((prev: boolean) => boolean)) => void;
  detailsId?: string;
  detailsOpen?: boolean;
  onCloseDetails?: () => void;
  onOpenTerminalSettings?: () => void;
  inlineAiOffline?: boolean;
  onOpenAiSettings?: () => void;
  visible: boolean;
  revealCommandRef?: Ref<(paneId: string, commandId: string) => boolean>;
  tabSelectorRef?: Ref<(index: number, lastIfFewer: boolean) => void>;
  showShortcutBadges?: boolean;
  settings?: TerminalSettings;
  browserBridgeSettings?: BrowserBridgeSettings;
  activeProjectName?: string;
  codeNavigation?: TerminalCodeNavigation;
  codeReview?: Pick<CodeReviewPlatform, "file">;
  onSendToAgent?: (prompt: string, notice?: string) => boolean | void;
  onSendAttachmentToAgent?: (payload: TerminalAgentHandoffPayload) => boolean | void;
  openRequest?: TerminalOpenRequest;
  onConsumeOpenRequest?: (id: number) => void;
}

const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = defaultAppSettings().terminal!;
const TERMINAL_DETAILS_WIDTH_KEY = "nodalstudio:terminal:details-width";
const TERMINAL_DETAILS_DEFAULT_WIDTH = 280;
const TERMINAL_DETAILS_MIN_WIDTH = 220;
const TERMINAL_DETAILS_MAX_WIDTH = 480;

// A live PTY may still be showing the SSH login prompt. Direct input is
// necessary there, but the session must never join an input broadcast.
function broadcastReady(pane?: TerminalPaneModel) {
  return Boolean(pane?.sessionId && pane.status === "running"
    && (!(pane.sshHostId || pane.sessionKind === "ssh") || pane.connectionState === "active"));
}

function remoteFileSession(pane?: TerminalPaneModel) {
  return pane?.sessionKind === "ssh" && pane.status === "running" && pane.sshChannelAvailable ? pane.sessionId : undefined;
}

interface WorkspacePaneProps {
  pane: TerminalPaneModel;
  tabId: string;
  visible: boolean;
  isActive: boolean;
  isSplit: boolean;
  isZoomed: boolean;
  searchOpen: boolean;
  onHistoryChange?: (paneId: string) => void;
  transferring: boolean;
}

// Pass the owning tab ID explicitly. A move must replace the pane's callbacks,
// but focus changes only need to render the old and new keyboard targets.
const WorkspacePane = memo(function WorkspacePane({
  render, ...props
}: WorkspacePaneProps & { render: (props: WorkspacePaneProps) => ReactNode }) {
  return render(props);
});

export function TerminalWorkspace({
  api,
  opsApi,
  opsMode,
  sidebarId = "terminal-ops-sidebar",
  sidebarOpen,
  onSidebarModeChange,
  onOpenDetails,
  setSidebarOpen,
  detailsId,
  detailsOpen,
  onCloseDetails,
  onOpenTerminalSettings,
  inlineAiOffline,
  onOpenAiSettings,
  visible,
  revealCommandRef,
  tabSelectorRef,
  showShortcutBadges,
  settings = DEFAULT_TERMINAL_SETTINGS,
  browserBridgeSettings,
  activeProjectName,
  codeNavigation,
  codeReview,
  onSendToAgent,
  onSendAttachmentToAgent,
  openRequest,
  onConsumeOpenRequest,
}: TerminalWorkspaceProps) {
  const { t } = useI18n();
  const workspace = useRef<HTMLElement>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  useLayoutEffect(() => {
    const el = workspace.current;
    if (!visible || !el) return;
    const measure = () => { if (el.clientWidth > 0) setWorkspaceWidth(el.clientWidth); };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);
  const detailsPanel = useRef<HTMLElement>(null);
  const controllersRef = useRef(new Map<string, TerminalPaneController>());
  const [preferredDetailsWidth, setPreferredDetailsWidth] = useState(() =>
    readPanelWidth(TERMINAL_DETAILS_WIDTH_KEY, TERMINAL_DETAILS_DEFAULT_WIDTH, TERMINAL_DETAILS_MIN_WIDTH, TERMINAL_DETAILS_MAX_WIDTH));
  const [store] = useState(createTerminalStore);
  const tabs = useTerminalStore(store, (state) => state.tabs);
  const setSplitRatio = useTerminalStore(store, state => state.setSplitRatio);
  const activeTabId = useTerminalStore(store, (state) => state.activeTabId);
  const panes = useTerminalStore(store, (state) => state.panes);
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const activePane = activeTab?.kind === "terminal" ? panes[activeTab.activePaneId] : undefined;
  const remotePane = Boolean(activePane?.sshHostId || activePane?.sessionKind === "ssh");
  const remoteFilesId = useId();
  const remoteFilesButton = useRef<HTMLButtonElement>(null);
  const [remoteFiles, setRemoteFiles] = useState<{
    paneId: string; sessionId: string; focusPathOnOpen: boolean; uploadRequestId?: string;
  }>();
  const remoteFilesPane = remoteFiles ? panes[remoteFiles.paneId] : undefined;
  const filesSession = remoteFiles && remoteFileSession(remoteFilesPane) === remoteFiles.sessionId ? remoteFiles : undefined;
  const activeRemoteSession = remoteFileSession(activePane);
  const remoteFilesOpen = filesSession !== undefined && filesSession.sessionId === activeRemoteSession;
  const [remoteTransferStore] = useState(createRemoteTransferStore);
  const transferring = useStore(remoteTransferStore, (jobs) => {
    const job = activeRemoteSession ? jobs[activeRemoteSession] : undefined;
    return Boolean(job && !job.outcome);
  });
  useEffect(() => {
    const connected = new Set(Object.values(panes).map(remoteFileSession));
    const jobs = remoteTransferStore.getState();
    const remaining = Object.entries(jobs).filter(([session]) => connected.has(session));
    if (remaining.length !== Object.keys(jobs).length) remoteTransferStore.setState(Object.fromEntries(remaining), true);
  }, [panes, remoteTransferStore]);
  const closeRemoteFiles = useCallback(() => {
    setRemoteFiles(undefined);
    remoteFilesButton.current?.focus({ preventScroll: true });
  }, []);
  const palette = terminalPresetTheme(settings.palette);
  const shellPaletteStyle = palette ? {
    "--ds-terminal-bg": palette.background,
    "--ds-terminal-fg": palette.foreground,
  } as CSSProperties : undefined;
  const colorMode = useResolvedTheme();
  const renamingTabId = useTerminalStore(store, (state) => state.renamingTabId);
  const searchPaneId = useTerminalStore(store, (state) => state.searchPaneId);

  const [profiles, setProfiles] = useState<TerminalShellProfile[]>([]);
  const [savedLocalProfiles, setSavedLocalProfiles] = useState<SavedLocalTerminalProfile[]>(loadSavedLocalProfiles);
  const [localProfileModalOpen, setLocalProfileModalOpen] = useState(false);
  const [quickCommands, setQuickCommands] = useState<QuickCommand[]>(loadQuickCommands);
  const [quickBarOpen, setQuickBarOpen] = useState<boolean>(loadQuickBarVisible);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [remotePortsOpen, setRemotePortsOpen] = useState(false);
  const [hostKeyModalHost, setHostKeyModalHost] = useState<SshHostProfile | null>(null);
  const [privilegeModalTarget, setPrivilegeModalTarget] = useState<{ scopeId: string; label: string } | null>(null);
  const [privilegeStatusByScope, setPrivilegeStatusByScope] = useState<Record<string, PrivilegeSecretStatus>>({});
  const privilegeStatusReads = useRef(new Map<string, object>());
  const [tabScope, setTabScope] = useState<string>("all");
  const [syncGroupsStore] = useState(createTerminalSyncGroupsStore);
  const syncGroups = useTerminalSyncGroupsStore(syncGroupsStore, (state) => state.groups);
  // Invalidate pending writes synchronously on close, exit or restart, including
  // bulk close and restore. A denied close leaves membership untouched.
  useLayoutEffect(() => store.subscribe((next, prev) => {
    if (next.panes === prev.panes) return;
    const sync = syncGroupsStore.getState();
    for (const group of sync.groups) {
      for (const id of group.memberPaneIds) {
        const pane = next.panes[id];
        if (!pane) sync.removePane(id);
        else if (pane.sessionId !== prev.panes[id]?.sessionId || !broadcastReady(pane)) sync.isolateOnReconnect(id);
      }
    }
  }), [store, syncGroupsStore]);
  const [opsStore] = useState(createOpsStore);
  const hosts = useOpsStore(opsStore, (state) => state.hosts);
  const loaded = useOpsStore(opsStore, state => state.loaded);
  const hostsWidth = useOpsStore(opsStore, state => state.sidebarWidth);
  const grid = useMemo(() => activeTab?.kind === "terminal" && !activeTab.zoomedPaneId
    ? getSplitLayout(activeTab.root).panes
    : activeTab?.kind === "terminal" ? [{ paneId: activeTab.activePaneId, width: 1 }] : [], [activeTab]);
  // Work from the entire workspace, not the shrinking center column. Otherwise
  // collapsing either panel can trigger an endless collapse/expand loop.
  const gridWidth = Math.ceil(Math.max(400, ...grid.map(({ paneId, width }) =>
    (40 * (panes[paneId]?.cellWidth || settings.fontSize * 0.61) + 24) / width)));
  const available = workspaceWidth ? workspaceWidth - (opsApi ? WORKSPACE_ACTIVITY_WIDTH : 0) : Infinity;
  const compact = available < gridWidth + hostsWidth + 1 + (detailsOpen ? preferredDetailsWidth + 1 : 0);
  const sidebarMode = compact ? "compact" : loaded && !hosts.length ? "empty" : "normal";
  useLayoutEffect(() => {
    if (visible && opsApi) onSidebarModeChange?.(sidebarMode);
  }, [onSidebarModeChange, opsApi, sidebarMode, visible]);
  const [internalSidebarOpen, setInternalSidebarOpen] = useState<boolean>();
  const resolvedSidebarOpen = (setSidebarOpen ? sidebarOpen : internalSidebarOpen ?? sidebarOpen) ?? sidebarMode === "normal";
  const resolvedSetSidebarOpen = setSidebarOpen ?? ((open) =>
    setInternalSidebarOpen(typeof open === "function" ? open(resolvedSidebarOpen) : open));
  const mainAndDetails = available - (opsApi && resolvedSidebarOpen ? hostsWidth + 1 : 0);
  const compactDetails = detailsOpen && mainAndDetails < gridWidth + preferredDetailsWidth + 1;
  const maxDetailsWidth = Math.max(TERMINAL_DETAILS_MIN_WIDTH, Math.min(TERMINAL_DETAILS_MAX_WIDTH, Math.floor(mainAndDetails / 2)));
  // Keep the details panel in normal flow at every width. Overlaying a grid
  // can completely hide the focused xterm without taking away keyboard input.
  const detailsWidth = compactDetails
    ? Math.max(0, Math.min(preferredDetailsWidth, Math.floor(mainAndDetails / 2),
      Math.max(TERMINAL_DETAILS_MIN_WIDTH, Math.floor(mainAndDetails / 4))))
    : Math.min(preferredDetailsWidth, maxDetailsWidth);
  const closeDetails = useCallback(() => {
    onCloseDetails?.();
    if (activePane && !searchPaneId) controllersRef.current.get(activePane.paneId)?.focus();
  }, [activePane, onCloseDetails, searchPaneId]);
  useEffect(() => {
    if (!visible || !compactDetails || !onCloseDetails) return;
    const close = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing
        || document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]')) return;
      if (!detailsPanel.current?.contains(document.activeElement)) return;
      event.preventDefault();
      closeDetails();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [closeDetails, onCloseDetails, compactDetails, visible]);
  const mainWidth = mainAndDetails - (detailsOpen ? detailsWidth + (compactDetails ? 0 : 1) : 0);
  const tags = useOpsStore(opsStore, (state) => state.tags);
  const portRuntime = useOpsStore(opsStore, (state) =>
    remotePortsOpen && activePane?.sshHostId ? state.runtimes[activePane.sshHostId] : undefined);
  const productionHostIds = useMemo(() => {
    const ids = new Set<string>();
    for (const host of hosts) {
      if (isProductionSshHost(host, tags)) {
        ids.add(host.id);
      }
    }
    return ids;
  }, [hosts, tags]);

  const hostById = useMemo(
    () => new Map(hosts.map((h) => [h.id, h])),
    [hosts],
  );

  const [toast, setToast] = useState<string | undefined>(undefined);
  const historyId = detailsOpen && visible ? activePane?.paneId : undefined;
  const historyTarget = useMemo(() => historyId ? { id: historyId, restart: activePane?.restartNonce } : undefined,
    [historyId, activePane?.restartNonce]);
  const historyFrame = useRef<number | undefined>(undefined);
  const [historySnapshot, setHistorySnapshot] = useState<{
    target: NonNullable<typeof historyTarget>; commands: TerminalCommandSummary[];
  }>();
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [closeOthersConfirm, setCloseOthersConfirm] = useState<{ keep: string; targets: string[]; active: number }>();
  const [tabMenu, setTabMenu] = useState<{
    x: number;
    y: number;
    tabId: string;
    trigger: HTMLElement;
  } | null>(null);

  const initializedRef = useRef(false);
  const toastTimerRef = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    if (!visible) return;
    const state = store.getState();
    const tab = state.tabs.find((item) => item.id === state.activeTabId);
    if (tab?.kind !== "terminal") return;
    // Refit after the files panel changes the layout, before xterm's next paint.
    const paneIds = tab.zoomedPaneId ? [tab.zoomedPaneId] : collectPaneIds(tab.root);
    for (const paneId of paneIds) controllersRef.current.get(paneId)?.fit();
  }, [remoteFilesOpen, store, visible]);

  const showToast = useCallback((message: string) => {
    window.clearTimeout(toastTimerRef.current);
    setToast(message);
    toastTimerRef.current = window.setTimeout(() => setToast(undefined), 2000);
  }, []);

  const copyWorkspaceText = useCallback((text: string, success?: string) => {
    void writeTerminalClipboard(text, api).then((ok) => {
      if (!ok) showToast(t("terminal.copyMode.failed"));
      else if (success) showToast(success);
    });
  }, [api, showToast, t]);

  useEffect(() => () => window.clearTimeout(toastTimerRef.current), []);

  // xterm owns history, including hidden sessions. Materialize only the visible
  // pane's summaries, once per frame, and refresh when the details panel reopens.
  const syncPaneCommandHistory = useCallback((paneId: string) => {
    if (!historyTarget || paneId !== historyTarget.id || historyFrame.current !== undefined) return;
    historyFrame.current = requestAnimationFrame(() => {
      historyFrame.current = undefined;
      const commands = controllersRef.current.get(paneId)?.listCommands?.() ?? [];
      setHistorySnapshot({ target: historyTarget, commands: commands.reverse() });
    });
  }, [historyTarget]);

  useLayoutEffect(() => {
    if (historyId) syncPaneCommandHistory(historyId);
    return () => {
      if (historyFrame.current !== undefined) cancelAnimationFrame(historyFrame.current);
      historyFrame.current = undefined;
    };
  }, [historyId, syncPaneCommandHistory]);

  const handleSendHistoryCommand = useCallback((
    pane: NonNullable<typeof activePane>,
    cmd: TerminalCommandSummary,
    switchToWorkspace: boolean,
  ) => {
    const ctrl = controllersRef.current.get(pane.paneId);
    const read = ctrl?.readCommandOutput?.(cmd.id, { maxChars: MAX_TERMINAL_EVIDENCE_CHARS });
    if (!read?.ok) {
      showToast(t("terminal.history.outputEvicted"));
      return;
    }
    const { attachment, cwd } = terminalEvidence(pane, {
      kind: "terminal_command",
      rawText: read.text || (cmd.exitCode === undefined ? "" : `(exit ${cmd.exitCode})`),
      command: read.summary,
      preTruncated: Boolean(read.omittedLines),
      titleFallback: `#${cmd.seq}`,
    });
    const notice = switchToWorkspace
      ? t("terminal.paneMenu.sentToAgent")
      : t("terminal.paneMenu.addedToAgentDraft");
    if (onSendAttachmentToAgent) {
      onSendAttachmentToAgent({
        attachment,
        prompt: "",
        notice,
        switchToWorkspace,
        cwd,
      });
      if (!switchToWorkspace) showToast(notice);
    } else {
      onSendToAgent?.(t("terminal.paneMenu.agentCommandLead") + formatAttachmentsForPrompt([attachment]), notice);
    }
  }, [onSendAttachmentToAgent, onSendToAgent, showToast, t]);

  const activePaneCommands = historySnapshot?.target === historyTarget ? historySnapshot?.commands : undefined;
  const [inspectedCommand, setInspectedCommand] = useState<string>();
  const failedCommands = activePaneCommands?.filter(cmd => cmd.exitCode !== undefined && cmd.exitCode !== 0);
  const inspected = activePaneCommands?.find(cmd => cmd.id === inspectedCommand) ?? failedCommands?.[0];
  const inspectingFailure = inspected?.exitCode !== undefined && inspected.exitCode !== 0;
  const inspectionTitle = t(inspectingFailure ? "terminal.failure.title" : "terminal.failure.selected");
  const visiblePaneCommands = (failuresOnly
    ? failedCommands
    : activePaneCommands
  )?.slice(0, 12) ?? [];

  const registerController = useCallback((paneId: string, controller: TerminalPaneController | null) => {
    if (controller) controllersRef.current.set(paneId, controller);
    else controllersRef.current.delete(paneId);
  }, []);

  // Load shell profiles once when Terminal becomes visible
  const profilesLoadedRef = useRef(false);
  useEffect(() => {
    if (!visible || profilesLoadedRef.current) return;
    let active = true;
    void api
      .listProfiles()
      .then((list) => {
        if (active) {
          profilesLoadedRef.current = true;
          setProfiles(list);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [api, visible]);

  // Consume explicit Open-in-Terminal requests from Code mode or Agents mode (optionally pasting a command without executing)
  const consumedRequestIdRef = useRef<number | undefined>(undefined);
  const [pendingCommand, setPendingCommand] = useState<PendingCommand | null>(null);
  const [pendingRiskResult, setPendingRiskResult] = useState<{
    command: string;
    assessment: TerminalCommandRiskAssessment;
  } | null>(null);
  const reviewedCommand = pendingCommand?.review ? pendingCommand.command : undefined;
  const pendingCommandRisk = reviewedCommand && pendingRiskResult?.command === reviewedCommand
    ? pendingRiskResult.assessment
    : null;

  const reviewedPane = pendingCommand ? panes[pendingCommand.paneId] : undefined;
  const reviewedRemote = Boolean(reviewedPane?.sshHostId || reviewedPane?.sessionKind === "ssh");
  const reviewedProduction = Boolean(reviewedPane?.sshHostId && productionHostIds.has(reviewedPane.sshHostId));

  useEffect(() => {
    if (!reviewedCommand || !api.classifyCommand) return;
    let cancelled = false;
    void api.classifyCommand(reviewedCommand, reviewedRemote, reviewedProduction)
      .then((assessment) => {
        if (!cancelled) setPendingRiskResult({ command: reviewedCommand, assessment });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api, reviewedCommand, reviewedProduction, reviewedRemote]);

  // External opens can be the first visit. Restore disconnected placeholders
  // before appending the requested tab, without creating an extra local shell.
  const restoreLayoutEnabled = settings.restoreWorkspaceLayout !== false;
  const layoutLimited = restoreLayoutEnabled && (Object.keys(panes).length > MAX_PERSISTED_PANES
    || (tabs.length > MAX_PERSISTED_TABS && tabs.filter(tab => tab.kind === "terminal").length > MAX_PERSISTED_TABS));
  const initializeLayout = useCallback(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;
    if (restoreLayoutEnabled && !store.getState().tabs.length) {
      const saved = loadTerminalWorkspaceLayout();
      if (saved) store.getState().restoreLayout(saved);
    }
  }, [restoreLayoutEnabled, store]);

  useEffect(() => {
    if (!visible || initializedRef.current || openRequest) return;
    initializeLayout();
    if (!store.getState().tabs.length) store.getState().createTab();
  }, [initializeLayout, openRequest, store, visible]);

  useEffect(() => {
    if (!openRequest || consumedRequestIdRef.current === openRequest.id) return;
    consumedRequestIdRef.current = openRequest.id;
    queueMicrotask(() => setPendingCommand(null));
    initializeLayout();
    const sanitizedCommand = openRequest.command
      ? stripTerminalControlChars(openRequest.command).trim()
      : "";
    const state = store.getState();

    if (sanitizedCommand) {
      const currentTab = state.tabs.find((tab) => tab.id === state.activeTabId);
      const currentPane = currentTab?.kind === "terminal" ? state.panes[currentTab.activePaneId] : undefined;
      const effectiveCwd = currentPane?.cwd ?? currentPane?.requestedCwd;
      const controller = currentPane ? controllersRef.current.get(currentPane.paneId) : undefined;
      const canReuseActivePane = Boolean(
        currentPane
          && !currentPane.sshHostId
          && currentPane.sessionKind !== "ssh"
          && currentPane.status === "running"
          && !controller?.isInputPaused?.()
          && (!openRequest.cwd || effectiveCwd === openRequest.cwd)
          && controller?.isAtShellPrompt?.() === true,
      );
      if (canReuseActivePane && controller) {
        const delivered = controller.pasteCommand
          ? controller.pasteCommand(sanitizedCommand)
          : (!sanitizedCommand.includes("\n") && (controller.pasteText(sanitizedCommand), true));
        if (delivered) {
          controller.focus();
          onConsumeOpenRequest?.(openRequest.id);
          return;
        }
      }
    }

    state.createTab({
      cwd: openRequest.cwd,
      relativePath: openRequest.relativePath,
      customTitle: openRequest.title,
    });
    if (sanitizedCommand) {
      const nextState = store.getState();
      const createdTab = nextState.tabs.find((tab) => tab.id === nextState.activeTabId);
      if (createdTab?.kind === "terminal") {
        queueMicrotask(() => {
          setPendingCommand({
            requestId: openRequest.id, cwd: openRequest.cwd,
            paneId: createdTab.activePaneId,
            command: sanitizedCommand,
          });
        });
      }
    }
    onConsumeOpenRequest?.(openRequest.id);
  }, [initializeLayout, openRequest, onConsumeOpenRequest, store]);

  const deliverCommand = useCallback((request: PendingCommand) => {
    if (request.requestId !== consumedRequestIdRef.current) return;
    const state = store.getState();
    const tab = state.tabs.find((item) => item.id === state.activeTabId);
    const pane = tab?.kind === "terminal" ? state.panes[tab.activePaneId] : undefined;
    const controller = controllersRef.current.get(request.paneId);
    const destination = commandDestination(request, pane, controller);
    if (!visible || destination === "cancel" || !controller || !pane?.sessionId) {
      setPendingCommand(null);
      showToast(t(controller?.isInputPaused?.() ? "terminal.resumeBeforeSending" : "terminal.commandPasteCancelled"));
      return;
    }
    if (destination === "insert" && controller.pasteCommand?.(request.command)) {
      setPendingCommand(null);
      controller.focus();
      return;
    }
    if (request.review) {
      showToast(t("terminal.commandCopyOnly"));
      return;
    }
    setPendingCommand({ ...request, review: {
      copyOnly: destination === "copy", sessionId: pane.sessionId, revision: controller.inputRevision?.(), cwd: pane.cwd ?? pane.requestedCwd,
    } });
  }, [showToast, store, t, visible]);

  useEffect(() => {
    if (!pendingCommand) return;
    if (!visible || activePane?.paneId !== pendingCommand.paneId || activePane.status === "exited"
      || activePane.status === "error" || (pendingCommand.review && activePane.sessionId !== pendingCommand.review.sessionId)) {
      queueMicrotask(() => setPendingCommand((current) => current === pendingCommand ? null : current));
      return;
    }
    if (activePane.status !== "running" || pendingCommand.review) return;
    const timer = window.setTimeout(() => deliverCommand(pendingCommand), 250);
    return () => window.clearTimeout(timer);
  }, [activePane?.paneId, activePane?.sessionId, activePane?.status, deliverCommand, pendingCommand, visible]);

  // Clear attention badge when returning to Terminal mode on the active tab
  useEffect(() => {
    if (!visible || !activeTabId) return;
    store.getState().setTabAttention(activeTabId, false);
  }, [visible, activeTabId, store]);

  const handlePaneAttention = useCallback(
    (tabId: string) => {
      const state = store.getState();
      if (visible && state.activeTabId === tabId) return;
      state.setTabAttention(tabId, true);
    },
    [store, visible],
  );

  useEffect(() => {
    if (!restoreLayoutEnabled) {
      clearSavedTerminalWorkspaceLayout();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastSavedJson: string | null | undefined;
    const flush = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (!initializedRef.current) return;
      lastSavedJson = saveTerminalWorkspaceLayout(store.getState(), lastSavedJson);
    };
    const unsubscribe = store.subscribe(() => {
      if (!initializedRef.current) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(flush, 300);
    });
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [restoreLayoutEnabled, store]);

  const localDetailsPaneId = detailsOpen && visible && !remotePane && activePane?.status === "running"
    ? activePane.paneId : undefined;
  const detailsSessionId = localDetailsPaneId ? activePane?.sessionId : undefined;
  useEffect(() => {
    if (!localDetailsPaneId || !detailsSessionId) return;
    const previousCwd = store.getState().panes[localDetailsPaneId]?.cwd;
    let active = true;
    void api.getCwd(detailsSessionId).then((cwd) => {
      const state = store.getState();
      const pane = state.panes[localDetailsPaneId];
      if (active && cwd && pane?.sessionId === detailsSessionId && pane.cwd === previousCwd && cwd !== previousCwd) {
        state.updatePane(localDetailsPaneId, { cwd });
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [api, detailsSessionId, localDetailsPaneId, store]);

  const handleCreateTab = useCallback(
    (shell?: string) => {
      store.getState().createTab({ shell });
    },
    [store],
  );

  const handleOpenSshTerminal = useCallback(
    ({
      hostId,
      hostName,
      color,
      inSplit,
    }: {
      hostId: string;
      hostName: string;
      color: TerminalTabColor;
      inSplit?: boolean;
    }) => {
      const state = store.getState();
      if (inSplit && state.activeTabId) {
        const activeTab = state.tabs.find((item) => item.id === state.activeTabId);
        if (activeTab?.kind === "terminal") {
          state.splitPane(activeTab.id, activeTab.activePaneId, "right", {
            sshHostId: hostId,
            sshHostName: hostName,
          });
          return;
        }
      }
      state.createTab({
        sshHostId: hostId,
        sshHostName: hostName,
        color,
      });
    },
    [store],
  );

  const handleSplitPane = useCallback(
    async (tabId: string, targetPaneId: string, side: SplitSide) => {
      const state = store.getState();
      const sourcePane = state.panes[targetPaneId];
      let liveCwd = sourcePane?.cwd;
      if (sourcePane?.sessionId && !sourcePane.sshHostId) {
        try {
          const queried = await api.getCwd(sourcePane.sessionId);
          if (queried) liveCwd = queried;
        } catch {
          // fallback to tracked CWD
        }
      }
      const current = store.getState();
      const tab = current.tabs.find(item => item.id === tabId);
      const pane = current.panes[targetPaneId];
      if (!pane || current.activeTabId !== state.activeTabId || tab?.kind !== "terminal"
        || tab.activePaneId !== targetPaneId || pane.sessionId !== sourcePane?.sessionId
        || pane.restartNonce !== sourcePane?.restartNonce) return;
      current.splitPane(tabId, targetPaneId, side, {
        cwd: liveCwd ?? sourcePane?.requestedCwd,
        shell: sourcePane?.requestedShell,
      });
    },
    [api, store],
  );

  const handleClosePane = useCallback(
    (tabId: string, paneId: string) => {
      const state = store.getState();
      const tab = state.tabs.find((item) => item.id === tabId);
      if (tab?.kind !== "terminal") return;
      const paneIds = collectPaneIds(tab.root);
      if (paneIds.length === 1 && tab.pinned) {
        showToast(t("terminal.pinnedCloseGuard"));
        return;
      }
      store.getState().closePane(tabId, paneId);
    },
    [showToast, store, t],
  );

  const [pinnedCloseConfirm, setPinnedCloseConfirm] = useState<{ tabId: string; hint: string } | null>(null);
  const pinnedCloseConfirmRef = useRef<{ tabId: string; expiresAt: number; timer?: number } | null>(null);
  const clearPinnedCloseConfirm = useCallback(() => {
    const pending = pinnedCloseConfirmRef.current;
    if (pending?.timer !== undefined) window.clearTimeout(pending.timer);
    pinnedCloseConfirmRef.current = null;
    setPinnedCloseConfirm(null);
  }, []);

  const handleCloseTab = useCallback(
    (tabId: string, includePinned = false) => {
      const tab = store.getState().tabs.find((item) => item.id === tabId);
      if (!tab) return;
      if (tab.pinned && !includePinned) {
        showToast(t("terminal.pinnedCloseGuard"));
        return;
      }
      if (pinnedCloseConfirmRef.current?.tabId === tabId) {
        clearPinnedCloseConfirm();
      }
      store.getState().closeTab(tabId, { includePinned });
    },
    [clearPinnedCloseConfirm, showToast, store, t],
  );

  const activeTabPinned = Boolean(activeTab?.pinned);
  const pinnedCloseScope = visible && activeTabPinned ? activeTabId : undefined;
  const [prevPinnedCloseScope, setPrevPinnedCloseScope] = useState<string | undefined>(pinnedCloseScope);
  if (pinnedCloseScope !== prevPinnedCloseScope) {
    setPrevPinnedCloseScope(pinnedCloseScope);
    if (pinnedCloseConfirm) {
      setPinnedCloseConfirm(null);
    }
  }
  const visiblePinnedCloseHint = pinnedCloseScope && pinnedCloseConfirm && pinnedCloseConfirm.tabId === pinnedCloseScope
    ? pinnedCloseConfirm.hint
    : undefined;

  useEffect(() => {
    if (pinnedCloseConfirm) return;
    const pending = pinnedCloseConfirmRef.current;
    if (pending?.timer !== undefined) window.clearTimeout(pending.timer);
    pinnedCloseConfirmRef.current = null;
  }, [pinnedCloseConfirm]);

  useEffect(() => () => {
    const pending = pinnedCloseConfirmRef.current;
    if (pending?.timer !== undefined) window.clearTimeout(pending.timer);
    pinnedCloseConfirmRef.current = null;
  }, []);

  useEffect(() => {
    if (!visiblePinnedCloseHint) return;
    const cancel = () => clearPinnedCloseConfirm();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Meta" || event.key === "Control" || event.key === "Shift") return;
      const apple = usesAppleKeyboard();
      const key = event.key.toLowerCase();
      const isCloseChord = apple
        ? key === "w" && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
        : key === "w" && event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey;
      if (!isCloseChord) cancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", cancel);
    window.addEventListener("pointerdown", cancel, true);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("visibilitychange", cancel);
    };
  }, [clearPinnedCloseConfirm, visiblePinnedCloseHint]);

  const handleCloseActive = useCallback(() => {
    const state = store.getState();
    const tab = state.tabs.find((item) => item.id === state.activeTabId);
    if (!tab) return;
    const closesPinnedTab = tab.pinned && (
      tab.kind === "markdown" ||
      (tab.kind === "terminal" && collectPaneIds(tab.root).length === 1)
    );
    if (closesPinnedTab) {
      const now = Date.now();
      const pending = pinnedCloseConfirmRef.current;
      if (pending && pending.tabId === tab.id && now < pending.expiresAt) {
        clearPinnedCloseConfirm();
        handleCloseTab(tab.id, true);
        return;
      }
      if (pending?.timer !== undefined) window.clearTimeout(pending.timer);
      const apple = usesAppleKeyboard();
      const shortcut = formatCommandShortcut(apple ? "Mod+W" : "Ctrl+Shift+W", apple);
      const hint = t("terminal.pressClosePinnedAgain", { shortcut });
      setPinnedCloseConfirm({ tabId: tab.id, hint });
      const timer = window.setTimeout(() => {
        if (pinnedCloseConfirmRef.current?.tabId === tab.id) {
          pinnedCloseConfirmRef.current = null;
          setPinnedCloseConfirm(null);
        }
      }, QUIT_CONFIRM_MS);
      pinnedCloseConfirmRef.current = { tabId: tab.id, expiresAt: now + QUIT_CONFIRM_MS, timer };
      return;
    }
    clearPinnedCloseConfirm();
    if (tab.kind === "terminal") handleClosePane(tab.id, tab.activePaneId);
    if (tab.kind === "markdown") handleCloseTab(tab.id);
  }, [clearPinnedCloseConfirm, handleClosePane, handleCloseTab, store, t]);

  const handlePaneExit = useCallback(
    (tabId: string, paneId: string, exitCode: number | null, signal: string | undefined, livedMs: number) => {
      const state = store.getState();
      const tab = state.tabs.find((item) => item.id === tabId);
      const ended = state.panes[paneId];
      if (tab?.kind !== "terminal" || !ended) return;
      const isSolePane = collectPaneIds(tab.root).length === 1;
      const isRemote = Boolean(ended.sshHostId || ended.sessionKind === "ssh");
      // Always retain diagnostics for SSH disconnects, signals, errors, pinned sole panes,
      // and immediate local startup crashes; let interactive local `exit`/Ctrl+D close cleanly
      // even when the shell inherits a non-zero `$?` from the last command.
      const cleanExit = exitCode === 0 && !signal && ended.status !== "error";
      const keepOpen = (isSolePane && tab.pinned)
        || ended.status === "error"
        || Boolean(signal)
        || (isRemote
          ? exitCode !== 0
          : exitCode !== 0 && exitCode !== null && livedMs < 1500);
      if (ended.sessionId) {
        failRemoteTransferOnDisconnect(remoteTransferStore, ended.sessionId);
      }
      if (!keepOpen) {
        state.closePane(tabId, paneId);
        return;
      }
      const nextConnectionState = isRemote
        ? (cleanExit ? "disconnected" : "linkDown")
        : undefined;
      const nextDisconnectReason = isRemote
        ? (ended.disconnectReason ?? (cleanExit ? "user" : signal ? "signal" : "exitCode"))
        : undefined;
      state.updatePane(paneId, {
        sessionId: undefined,
        sshChannelAvailable: false,
        status: ended.status === "error" ? "error" : "exited",
        connectionState: nextConnectionState,
        disconnectReason: nextDisconnectReason,
        exitCode,
        exitSignal: signal,
      });
      if (!cleanExit) handlePaneAttention(tabId);
    },
    [handlePaneAttention, remoteTransferStore, store],
  );

  const handleRestartPane = useCallback(
    (paneId: string) => {
      // TerminalPane owns shutdown, including a spawn that resolves after cleanup.
      store.getState().restartPane(paneId);
    },
    [store],
  );

  // A missed character can turn the next mirrored Return into a different
  // command. Stop the whole broadcast until the user checks the panes.
  const stopUnsafeBroadcast = useCallback((paneId: string) => {
    const sync = syncGroupsStore.getState();
    const status = sync.getPaneStatus(paneId);
    if (!status?.enabled || status.isolated) return;
    sync.disbandGroup(status.groupId);
    showToast(t("terminal.sync.inputIsolated"));
  }, [showToast, syncGroupsStore, t]);

  // Capture membership before enqueueing. A delayed write must not reach a new
  // group, a reconnected shell or an isolated pane.
  const handleBroadcastInput = useCallback((sourcePaneId: string, data: string) => {
    const sync = syncGroupsStore.getState();
    const ids = sync.getBroadcastTargets(sourcePaneId);
    if (!ids.length) return;
    const group = sync.groups.find((item) => item.memberPaneIds.includes(sourcePaneId));
    const source = controllersRef.current.get(sourcePaneId);
    if (!group || !source) return;
    const sameGroup = () => source === controllersRef.current.get(sourcePaneId)
      && syncGroupsStore.getState().groups.includes(group);
    const targets = ids.map((id) => ({ id, controller: controllersRef.current.get(id) }));
    const bracketed = data.startsWith("\x1b[200~");
    const canReceive = ({ id, controller }: typeof targets[number]) => {
      if (!sameGroup()) return false;
      if (!controller || controller !== controllersRef.current.get(id) || controller.isAtPrivilegePrompt?.()
        || controller.isInputPaused?.() || (bracketed && !controller.isBracketedPasteEnabled?.())) {
        stopUnsafeBroadcast(sourcePaneId);
        return false;
      }
      return true;
    };
    return () => {
      // Preflight every recipient before the first mirror, then recheck at
      // each queue's dispatch boundary in case a target was still busy.
      if (!targets.every(canReceive)) return;
      for (const target of targets) {
        if (!target.controller?.writeRawInput?.(data, undefined, () => canReceive(target))) {
          if (sameGroup()) stopUnsafeBroadcast(sourcePaneId);
          return;
        }
      }
    };
  }, [stopUnsafeBroadcast, syncGroupsStore]);

  const handleToggleBroadcastForActiveTab = useCallback(() => {
    const state = store.getState();
    const tab = state.tabs.find((item) => item.id === state.activeTabId);
    if (tab?.kind !== "terminal") return;
    const tabPaneIds = collectPaneIds(tab.root);
    const sg = syncGroupsStore.getState();
    const existingGroup = sg.groups.find((g) => tabPaneIds.some((pid) => g.memberPaneIds.includes(pid)));
    if (existingGroup) {
      sg.disbandGroup(existingGroup.id);
      showToast(t("terminal.sync.disbanded"));
      return;
    }
    if (tab.zoomedPaneId) {
      showToast(t("terminal.sync.zoomBlocked"));
      return;
    }
    const live = tabPaneIds.filter(id => state.panes[id]?.sessionId && state.panes[id]?.status === "running");
    if (live.some(id => !broadcastReady(state.panes[id]))) {
      showToast(t("terminal.sync.loginRequired"));
      return;
    }
    if (live.length < 2 || !live.includes(tab.activePaneId)) {
      showToast(t("terminal.sync.needMultiplePanes"));
      return;
    }
    sg.createGroup(formatTabTitle(tab, state.panes), live);
    showToast(t("terminal.sync.enabledForTab", { count: live.length }));
  }, [showToast, store, syncGroupsStore, t]);

  const handleLaunchSavedProfile = useCallback((profile: SavedLocalTerminalProfile) => {
    initializeLayout();
    store.getState().createTab({
      shell: profile.shell,
      cwd: profile.cwd,
      customTitle: profile.name,
      color: profile.color,
      pendingStartupCommand: profile.startupCommand,
    });
  }, [initializeLayout, store]);

  const openAgentRecovery = useRef<OpenAgentRecovery>(null);
  const launchQuickCommand = useRef<((command: QuickCommand) => void) | null>(null);

  const activeHostProfile = useMemo(
    () => (activePane?.sshHostId ? hostById.get(activePane.sshHostId) : undefined),
    [activePane, hostById],
  );

  const activePrivilegeScopeId = activePane?.sshHostId ?? "local";
  useEffect(() => {
    if (!visible || !opsApi || typeof opsApi.hasPrivilegeSecret !== "function") return;
    const scopeId = activePrivilegeScopeId;
    const read = {};
    const reads = privilegeStatusReads.current;
    reads.set(scopeId, read);
    void opsApi.hasPrivilegeSecret(scopeId).then((status) => {
      if (reads.get(scopeId) === read) {
        setPrivilegeStatusByScope((prev) => ({ ...prev, [scopeId]: status }));
      }
    }).catch(() => {
      if (reads.get(scopeId) !== read) return;
      setPrivilegeStatusByScope((prev) => {
        const next = { ...prev };
        delete next[scopeId];
        return next;
      });
    });
    return () => {
      if (reads.get(scopeId) === read) reads.delete(scopeId);
    };
  }, [activePrivilegeScopeId, opsApi, visible]);

  const tabScopeOptions = useMemo(() => {
    const local = { value: "local", label: t("terminal.scope.local"), tabs: [] as TerminalTabModel[] };
    const hosts = new Map<string, typeof local>();
    for (const tab of tabs) {
      if (tab.kind !== "terminal") {
        local.tabs.push(tab);
        continue;
      }
      for (const id of collectPaneIds(tab.root)) {
        const pane = panes[id];
        if (!pane) continue;
        let group = local;
        if (pane.sshHostId) {
          const host = hosts.get(pane.sshHostId);
          group = host ?? {
            value: `ssh:${pane.sshHostId}`,
            label: pane.sshHostName ? `SSH · ${pane.sshHostName}` : "SSH",
            tabs: [],
          };
          if (!host) hosts.set(pane.sshHostId, group);
        }
        // Several splits in this tab may point at the same host.
        if (group.tabs.at(-1) !== tab) group.tabs.push(tab);
      }
    }
    return local.tabs.length ? [local, ...hosts.values()] : [...hosts.values()];
  }, [panes, t, tabs]);

  const activeGroup = tabScopeOptions.length >= 2
    ? tabScopeOptions.find((group) => group.value === tabScope && group.tabs.some((tab) => tab.id === activeTabId))
    : undefined;
  const effectiveTabScope = activeGroup ? tabScope : "all";
  const scopedTabs = activeGroup?.tabs ?? tabs;
  // A new session or an external tab selection must never leave the active tab hidden.
  if (tabScope !== effectiveTabScope) {
    setTabScope("all");
  }

  const handleTileOpenTerminals = useCallback(() => {
    const terminalTabs = scopedTabs.filter((tab) => tab.kind === "terminal");
    const totalPanes = terminalTabs.reduce((acc, tab) => acc + collectPaneIds(tab.root).length, 0);
    if (totalPanes < 2) {
      showToast(t("terminal.tile.needMultiple"));
      return;
    }
    const tiledId = store.getState().tileOpenTerminals(terminalTabs.map((tab) => tab.id), t("terminal.tile.title"));
    if (tiledId) {
      // A capped grid can split a group between visible and background tabs.
      // Require explicit opt-in for the new set of targets.
      const tiled = store.getState().tabs.find(tab => tab.id === tiledId);
      const moved = new Set(tiled?.kind === "terminal" ? collectPaneIds(tiled.root) : []);
      const sync = syncGroupsStore.getState();
      const affected = sync.groups.filter(group => group.memberPaneIds.some(id => moved.has(id)));
      for (const group of affected) sync.disbandGroup(group.id);
      setTabScope("all");
      // The input target stayed mounted, so its usual mount/visibility focus
      // effect won't run when the toolbar or command palette gives up focus.
      window.requestAnimationFrame(() => {
        const state = store.getState();
        const tab = state.tabs.find(item => item.id === tiledId);
        if (tab?.kind !== "terminal" || state.activeTabId !== tiledId || state.searchPaneId
          || workspace.current?.hidden || document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]')) return;
        controllersRef.current.get(tab.activePaneId)?.focus();
      });
      showToast(t(affected.length ? "terminal.tile.syncStopped" : "terminal.tile.success", { count: moved.size }));
    }
  }, [scopedTabs, showToast, store, syncGroupsStore, t]);

  function commandContextFor(paneId: string): QuickCommandContext {
    const pane = store.getState().panes[paneId];
    const profile = pane?.sshHostId ? hostById.get(pane.sshHostId) : undefined;
    return {
      protocol: pane?.sshHostId || pane?.sessionKind === "ssh" ? "ssh" : "local",
      host: profile?.host, hostName: pane?.sshHostName ?? profile?.name, username: profile?.username,
      cwd: pane?.cwd, shell: pane?.shellName, tagIds: profile?.tagIds,
    };
  }
  const quickCommandContext = commandContextFor(activePane?.paneId ?? "");

  const openPreviewUrl = useCallback(async (url: string) => {
    const bridge = getPlatform().browserBridge;
    if (!bridge) return api.openUrl(url);
    await bridge.openUrl({
      url,
      profileMode: browserBridgeSettings?.profileMode ?? "ephemeral",
      binaryPath: browserBridgeSettings?.customBinaryPath?.trim() || null,
    }).catch(() => api.openUrl(url));
  }, [api, browserBridgeSettings]);

  const handleStopBackgroundPort = useCallback(async (ruleId: string) => {
    if (!opsApi?.disconnectTunnelRule || !activeHostProfile) throw new Error(t("terminal.remotePorts.stopFailed"));
    await stopTunnelRule(opsStore, opsApi, activeHostProfile.id, ruleId);
  }, [activeHostProfile, opsApi, opsStore, t]);

  const handleCopyRuleSshCommand = useCallback(async (ruleId: string, sessionOwned: boolean) => {
    if (!opsApi || !activeHostProfile || !api.sessionForwards || !activeRemoteSession) {
      throw new Error(t("terminal.copyMode.failed"));
    }
    const cmd = sessionOwned
      ? await api.sessionForwards.command(activeRemoteSession, ruleId)
      : await opsApi.buildSshCommand(activeHostProfile.id, true, ruleId);
    if (!await writeTerminalClipboard(cmd, api)) throw new Error(t("terminal.copyMode.failed"));
  }, [activeHostProfile, activeRemoteSession, api, opsApi, t]);

  const activeTabBroadcastCount = useMemo(() => {
    if (activeTab?.kind !== "terminal") return 0;
    const status = syncGroups.find((g) => g.memberPaneIds.includes(activeTab.activePaneId));
    if (!status || !status.enabled || status.isolatedPaneIds.includes(activeTab.activePaneId)) return 0;
    return status.memberPaneIds.filter((id) => !status.isolatedPaneIds.includes(id)).length;
  }, [activeTab, syncGroups]);

  const handleSelectSshSession = useCallback((tabId: string, paneId: string) => {
    const state = store.getState();
    const tab = state.tabs.find((item) => item.id === tabId);
    if (tab?.kind !== "terminal" || !containsPane(tab.root, paneId)) return;
    if (tab.zoomedPaneId && tab.zoomedPaneId !== paneId) {
      state.toggleZoomPane(tabId, tab.zoomedPaneId);
    }
    state.setActivePane(tabId, paneId);
    state.selectTab(tabId);
    window.requestAnimationFrame(() => {
      const current = store.getState();
      const selected = current.tabs.find((item) => item.id === current.activeTabId);
      if (selected?.kind === "terminal" && selected.activePaneId === paneId) {
        controllersRef.current.get(paneId)?.focus();
      }
    });
  }, [store]);

  const handleRetrySshSession = useCallback((tabId: string, paneId: string) => {
    const pane = store.getState().panes[paneId];
    if (pane?.status !== "error" && pane?.status !== "exited") return;
    handleSelectSshSession(tabId, paneId);
    handleRestartPane(paneId);
  }, [handleRestartPane, handleSelectSshSession, store]);

  const scopedTabsRef = useRef(scopedTabs);
  useLayoutEffect(() => {
    scopedTabsRef.current = scopedTabs;
  }, [scopedTabs]);
  const selectTabByIndex = useCallback(
    (index: number, selectLastIfFewer = false) => {
      if (!visible || renamingTabId || paletteOpen) return;
      const current = scopedTabsRef.current;
      const target = selectLastIfFewer && current.length < 9 ? current.at(-1) : current[index];
      if (target) store.getState().selectTab(target.id);
    },
    [paletteOpen, renamingTabId, store, visible],
  );
  const cycleTab = useCallback((delta: -1 | 1) => {
    if (!visible || renamingTabId || paletteOpen) return;
    store.getState().cycleTab(delta, scopedTabsRef.current);
  }, [paletteOpen, renamingTabId, store, visible]);

  useImperativeHandle(tabSelectorRef, () => selectTabByIndex, [selectTabByIndex]);
  useImperativeHandle(revealCommandRef, () => (paneId, commandId) => {
    const state = store.getState();
    const tab = state.tabs.find(item => item.kind === "terminal" && containsPane(item.root, paneId));
    const controller = controllersRef.current.get(paneId);
    // A restored pane or a reconnected shell may reuse the pane id. Only
    // navigate when xterm can still locate this execution in the live buffer.
    if (tab?.kind !== "terminal" || !controller?.selectCommand?.(commandId)) return false;
    if (tab.zoomedPaneId && tab.zoomedPaneId !== paneId) state.toggleZoomPane(tab.id, tab.zoomedPaneId);
    state.setSearchPaneId(undefined);
    state.setActivePane(tab.id, paneId);
    state.selectTab(tab.id);
    setInspectedCommand(commandId);
    onOpenDetails?.();
    return true;
  }, [onOpenDetails, store]);

  // Listen for Cmd+W routed from App.tsx / desktop_menu.rs and external open-at-cwd requests
  useEffect(() => {
    const onNewTabEvent = () => {
      if (visible) handleCreateTab();
    };
    const onCloseEvent = () => {
      if (!visible) return;
      handleCloseActive();
    };
    const onOpenAtEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ cwd?: string; title?: string }>).detail;
      initializeLayout();
      store.getState().createTab({ cwd: detail?.cwd, customTitle: detail?.title });
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!visible || event.defaultPrevented || event.isComposing || hasActiveTerminalComposition(event.target)) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("dialog[open], [aria-modal='true']")) return;
      const apple = usesAppleKeyboard();
      const tabDigit = tabIndexShortcutDigit(event, apple);
      if (tabDigit !== null) {
        event.preventDefault();
        if (!event.repeat) selectTabByIndex(tabDigit - 1, tabDigit === 9);
        return;
      }
      const bracketDir = commandBracketDirection(event, apple);
      if (bracketDir !== null) {
        event.preventDefault();
        if (!event.repeat) cycleTab(bracketDir);
        return;
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && (event.key === "Tab" || event.code === "Tab")) {
        event.preventDefault();
        if (!event.repeat) cycleTab(event.shiftKey ? -1 : 1);
        return;
      }
      if (event.keyCode === 229) return;
      if ((apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
        && event.shiftKey && !event.altKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        if (!event.repeat) setPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener("nodalstudio:terminal-new-tab", onNewTabEvent);
    window.addEventListener("nodalstudio:terminal-close", onCloseEvent);
    window.addEventListener("nodalstudio:terminal-open-at", onOpenAtEvent);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("nodalstudio:terminal-new-tab", onNewTabEvent);
      window.removeEventListener("nodalstudio:terminal-close", onCloseEvent);
      window.removeEventListener("nodalstudio:terminal-open-at", onOpenAtEvent);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [cycleTab, handleCloseActive, handleCreateTab, initializeLayout, selectTabByIndex, store, visible]);

  const hostActions = useMemo<TerminalHostActions>(
    () => ({
      onCloseActive: () => handleCloseActive(),
      onSplit: (paneId, side) => {
        const state = store.getState();
        const tab = state.tabs.find((item) => item.kind === "terminal" && collectPaneIds(item.root).includes(paneId));
        if (!tab) return;
        void handleSplitPane(tab.id, paneId, side);
      },
      onRenameActiveTab: () => {
        const currentTabId = store.getState().activeTabId;
        if (currentTabId) store.getState().setRenamingTabId(currentTabId);
      },
      onCycleTab: cycleTab,
      onSelectTabByIndex: selectTabByIndex,
      onFocusAdjacent: (direction: FocusDirection) => {
        const canvas = workspace.current?.querySelector<HTMLElement>(".terminal-split-canvas");
        const nextPaneId = store.getState().focusAdjacentPane(direction, canvas
          ? { width: canvas.clientWidth, height: canvas.clientHeight } : undefined);
        if (nextPaneId) {
          requestAnimationFrame(() => controllersRef.current.get(nextPaneId)?.focus());
        }
      },
      onToggleZoom: (paneId) => {
        const state = store.getState();
        const tab = state.tabs.find((item) => item.kind === "terminal" && collectPaneIds(item.root).includes(paneId));
        if (tab?.kind !== "terminal") return;
        if (!tab.zoomedPaneId) {
          const sync = syncGroupsStore.getState();
          const group = sync.groups.find(g => g.memberPaneIds.some(id => containsPane(tab.root, id)));
          if (group) {
            // Invalidate even pending writes and quick-command previews before
            // hiding the other recipients. Unzoom never opts them back in.
            sync.disbandGroup(group.id);
            showToast(t("terminal.sync.zoomStopped"));
          }
        }
        state.toggleZoomPane(tab.id, paneId);
      },
      onOpenCommandPalette: () => setPaletteOpen(true),
    }),
    [cycleTab, handleCloseActive, handleSplitPane, selectTabByIndex, showToast, store, syncGroupsStore, t],
  );

  const openTabMenu = useCallback(
    (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, tab: TerminalTabModel) => {
      event.preventDefault();
      event.stopPropagation();
      const trigger = event.currentTarget;
      const rect = trigger.getBoundingClientRect();
      const isMouse =
        event.type === "contextmenu" &&
        "clientX" in event &&
        (event.clientX !== 0 || event.clientY !== 0);
      setTabMenu({
        x: isMouse ? event.clientX : rect.left,
        y: isMouse ? event.clientY : rect.bottom + 4,
        tabId: tab.id,
        trigger,
      });
    },
    [],
  );

  const menuTab = tabMenu ? tabs.find((item) => item.id === tabMenu.tabId) : undefined;
  const canCloseOthers = Boolean(
    menuTab && tabs.some((item) => item.id !== menuTab.id && !item.pinned),
  );
  const closeOthers = (id: string) => {
    const state = store.getState();
    const others = state.tabs.filter((tab) => tab.id !== id && !tab.pinned);
    const active = others
      .flatMap((tab) => tab.kind === "terminal" ? collectPaneIds(tab.root) : [])
      .filter((paneId) => {
        const pane = state.panes[paneId];
        return pane?.status === "running" && (pane.sshHostId || pane.sessionKind === "ssh"
          || controllersRef.current.get(paneId)?.isCommandRunning?.());
      }).length;
    if (active > 0) setCloseOthersConfirm({ keep: id, targets: others.map((tab) => tab.id), active });
    else state.closeOtherTabs(id);
  };

  const sshHostSessions = useMemo(() => {
    const sessions: Record<string, SshHostSession[]> = {};
    for (const tab of tabs) {
      if (tab.kind !== "terminal") continue;
      const paneIds = collectPaneIds(tab.root);
      const inSplit = paneIds.length > 1;
      for (const paneId of paneIds) {
        const pane = panes[paneId];
        if (!pane?.sshHostId) continue;
        (sessions[pane.sshHostId] ??= []).push({
          tabId: tab.id,
          paneId,
          title: inSplit ? formatSshSessionTitle(pane) : formatTabTitle(tab, panes),
          status: pane.status,
          connectionState: pane.connectionState,
          active: tab.id === activeTabId && tab.activePaneId === paneId,
          inSplit,
        });
      }
    }
    return sessions;
  }, [activeTabId, panes, tabs]);

  const disconnectedCountInActiveTab = useMemo(() => {
    if (activeTab?.kind !== "terminal") return 0;
    return collectPaneIds(activeTab.root).filter((paneId) => panes[paneId]?.status === "disconnected").length;
  }, [activeTab, panes]);

  const paneColorMode = palette ? undefined : colorMode;
  const syncStatus = useMemo(() => {
    const statuses = new Map(syncGroups.flatMap(group => group.memberPaneIds.map(id =>
      [id, syncGroupsStore.getState().getPaneStatus(id)] as const)));
    return (id: string) => statuses.get(id);
  }, [syncGroups, syncGroupsStore]);
  const renderSession = useCallback(({
    pane, tabId, visible, isActive, isSplit, isZoomed, searchOpen, onHistoryChange, transferring,
  }: WorkspacePaneProps) => {
    const { paneId } = pane;
    const uploadSession = api.remoteTransfers && api.readRemotePath ? remoteFileSession(pane) : undefined;
    return (
      <TerminalPane
        key={pane.paneId}
        api={api}
        pane={pane}
        settings={settings}
        colorMode={paneColorMode}
        visible={visible}
        isActive={isActive}
        isSplit={isSplit}
        isZoomed={isZoomed}
        isProduction={Boolean(pane.sshHostId && productionHostIds.has(pane.sshHostId))}
        shellReconnectTarget={pane.sshHostId && !inlineAiOffline
          ? sshReconnectTarget(hostById.get(pane.sshHostId), hostById) : undefined}
        privilegeStatus={privilegeStatusByScope[pane.sshHostId ?? "local"]}
        onFillPrivilegeSecret={opsApi && typeof opsApi.fillPrivilegeSecret === "function"
          ? (sessionId: string, kind: PrivilegeSecretKind) => opsApi.fillPrivilegeSecret!(sessionId, pane.sshHostId ?? "local", kind)
          : undefined}
        onOpenPrivilegeSettings={opsApi && typeof opsApi.savePrivilegeSecret === "function"
          ? () => setPrivilegeModalTarget({
              scopeId: pane.sshHostId ?? "local",
              label: pane.sshHostName || pane.shellName || t("terminal.detailsLocalShell"),
            })
          : undefined}
        onOpenHostKeyCheck={pane.sshHostId && opsApi && typeof opsApi.checkHostKey === "function"
          ? () => {
              const found = hostById.get(pane.sshHostId!);
              if (found) setHostKeyModalHost(found);
            }
          : undefined}
        onInspectFailure={onOpenDetails && (() => {
          store.getState().setActivePane(tabId, pane.paneId);
          setInspectedCommand(undefined);
          onOpenDetails();
        })}
        searchOpen={searchOpen}
        codeNavigation={codeNavigation}
        onOpenMarkdown={codeReview ? (document) => store.getState().openMarkdownTab(tabId, pane.paneId, document) : undefined}
        onSendToAgent={onSendToAgent}
        onSendAttachmentToAgent={onSendAttachmentToAgent}
        inlineAiOffline={inlineAiOffline}
        onOpenAiSettings={onOpenAiSettings}
        onCommandHistoryChange={onHistoryChange}
        hostActions={hostActions}
        registerController={registerController}
        onFocusPane={(id) => store.getState().setActivePane(tabId, id)}
        onUpdatePane={(id, patch) => store.getState().updatePane(id, patch)}
        onPaneAttention={() => handlePaneAttention(tabId)}
        onPaneActivity={() => store.getState().setTabUnreadOutput(tabId, true)}
        onNotify={showToast}
        onUploadFiles={uploadSession ? () => setRemoteFiles({
          paneId, sessionId: uploadSession, focusPathOnOpen: false, uploadRequestId: crypto.randomUUID(),
        }) : undefined}
        onDropUploadToCwd={uploadSession && api.remoteTransfers && api.readRemotePath ? (token) => {
          const transfers = api.remoteTransfers;
          const readRemotePath = api.readRemotePath;
          if (!transfers || !readRemotePath) return;
          setRemoteFiles({ paneId, sessionId: uploadSession, focusPathOnOpen: false });
          void (async () => {
            let directory = pane.cwd;
            if (!directory) {
              const resolved = await readRemotePath(uploadSession, null, "directory").catch(() => undefined);
              if (resolved?.kind === "directory") directory = resolved.path;
            }
            if (!directory) {
              showToast(t("terminal.drop.remoteCwdUnavailable"));
              return;
            }
            if (!token) {
              reportDropLimit(remoteTransferStore, uploadSession, directory);
              return;
            }
            await startRemoteTransfer(remoteTransferStore, transfers, uploadSession, {
              kind: "uploadDrop",
              directory,
              token,
              renameOnConflict: true,
            });
          })();
        } : undefined}
        remoteTransferInProgress={transferring}
        syncStatus={syncStatus(paneId)}
        onToggleSyncIsolated={(id, isolated, reason) => {
          if (reason === "writeFailure") {
            stopUnsafeBroadcast(id);
            return;
          }
          if (!isolated && !broadcastReady(store.getState().panes[id])) {
            showToast(t("terminal.sync.loginRequired"));
            return;
          }
          syncGroupsStore.getState().setPaneIsolated(id, isolated);
        }}
        onLeaveSyncGroup={(id) => syncGroupsStore.getState().removePane(id)}
        onBroadcastInput={handleBroadcastInput}
        onPaneExit={(id, exitCode, signal, livedMs) => handlePaneExit(tabId, id, exitCode, signal, livedMs)}
        onClosePane={(id) => handleClosePane(tabId, id)}
        onRestartPane={handleRestartPane}
        onSearchOpenChange={(id, open) =>
          store.getState().setSearchPaneId(open ? id : undefined)
        }
      />
    );
  }, [
    api, codeNavigation, codeReview, handleBroadcastInput, handleClosePane, handlePaneAttention,
    handlePaneExit, handleRestartPane, hostActions, hostById, inlineAiOffline, onOpenAiSettings,
    onOpenDetails, onSendAttachmentToAgent, onSendToAgent, opsApi, paneColorMode, privilegeStatusByScope,
    productionHostIds, registerController, remoteTransferStore, settings, showToast, store, syncGroupsStore,
    stopUnsafeBroadcast, syncStatus, t,
  ]);

  return (
    <section
      ref={workspace}
      className="terminal-workspace ds-surface"
      data-has-ops={Boolean(opsApi) || undefined}
      aria-label={t("terminal.title")}
      hidden={!visible}
    >
      {opsApi && (
        <OpsSidebarRegion
          recoveryLauncher={openAgentRecovery}
          api={opsApi}
          sandboxed={opsMode === "sandboxed"}
          sidebarId={sidebarId}
          sidebarOpen={resolvedSidebarOpen}
          setSidebarOpen={resolvedSetSidebarOpen}
          sshHostSessions={sshHostSessions}
          onOpenSshTerminal={(target) => {
            handleOpenSshTerminal(target);
            if (compact) resolvedSetSidebarOpen(false);
          }}
          onSelectSshSession={(tabId, paneId) => {
            handleSelectSshSession(tabId, paneId);
            if (compact) resolvedSetSidebarOpen(false);
          }}
          onCloseSshSession={handleClosePane}
          onRetrySshSession={handleRetrySshSession}
          onNotify={showToast}
          store={opsStore}
        />
      )}

      <div className="terminal-main-column">
      <TerminalTabBar
        width={mainWidth}
        preferVertical={mainWidth < gridWidth * 2}
        tabs={scopedTabs}
        showShortcutBadges={showShortcutBadges && !renamingTabId && !paletteOpen}
        tabScope={effectiveTabScope}
        tabScopeOptions={tabScopeOptions}
        onChangeTabScope={(nextScope) => {
          const group = tabScopeOptions.find((option) => option.value === nextScope);
          if (group?.tabs[0] && !group.tabs.some((tab) => tab.id === activeTabId)) {
            store.getState().selectTab(group.tabs[0].id);
          }
          setTabScope(nextScope);
        }}
        onTileOpenTerminals={scopedTabs.filter((tab) => tab.kind === "terminal").length >= 2 ? handleTileOpenTerminals : undefined}
        activeTabId={activeTabId}
        panes={panes}
        profiles={profiles}
        savedProfiles={savedLocalProfiles}
        renamingTabId={renamingTabId}
        activeProjectName={activeProjectName}
        onSelectTab={(tabId) => store.getState().selectTab(tabId)}
        onCreateTab={handleCreateTab}
        onLaunchSavedProfile={handleLaunchSavedProfile}
        onManageLocalProfiles={() => setLocalProfileModalOpen(true)}
        onCloseTab={(tabId) => handleCloseTab(tabId)}
        onOpenTabMenu={openTabMenu}
        onStartRename={(tabId) => store.getState().setRenamingTabId(tabId)}
        onCommitRename={(tabId, title) => store.getState().setTabCustomTitle(tabId, title)}
        onCancelRename={() => store.getState().setRenamingTabId(undefined)}
        onReorderTab={(dragged, target, position) =>
          store.getState().reorderTab(dragged, target, position)
        }
        onSplitRight={() => {
          const tab = store.getState().tabs.find((item) => item.id === activeTabId);
          if (tab?.kind === "terminal") void handleSplitPane(tab.id, tab.activePaneId, "right");
        }}
        onSplitDown={() => {
          const tab = store.getState().tabs.find((item) => item.id === activeTabId);
          if (tab?.kind === "terminal") void handleSplitPane(tab.id, tab.activePaneId, "down");
        }}
        onOpenSearch={() => {
          const tab = store.getState().tabs.find((item) => item.id === activeTabId);
          if (tab?.kind === "terminal") store.getState().setSearchPaneId(tab.activePaneId);
        }}
        quickBarOpen={quickBarOpen}
        onToggleQuickBar={() => {
          setQuickBarOpen((prev) => {
            saveQuickBarVisible(!prev);
            return !prev;
          });
        }}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        onOpenRemotePorts={activeRemoteSession && api.discoverRemotePorts && activeHostProfile
          ? () => setRemotePortsOpen(true)
          : undefined}
        broadcastActiveCount={activeTabBroadcastCount}
        onToggleBroadcastForTab={activeTab?.kind === "terminal"
          && (collectPaneIds(activeTab.root).length > 1 || activeTabBroadcastCount > 0)
          ? handleToggleBroadcastForActiveTab
          : undefined}
        remoteFilesButtonRef={remoteFilesButton}
        remoteFiles={api.readRemotePath && activePane && activeRemoteSession ? {
          expanded: remoteFilesOpen,
          transferring,
          controls: remoteFilesId,
          onToggle: (event) => setRemoteFiles(remoteFilesOpen ? undefined : {
            paneId: activePane.paneId, sessionId: activeRemoteSession, focusPathOnOpen: event.detail === 0,
          }),
        } : undefined}
        onOpenPreviewUrl={(url) => void openPreviewUrl(url).catch((error) => showToast(String(error)))}
      />

      {visible && activePane && (
        <TerminalQuickCommandsBar
          key={JSON.stringify([activePane.paneId, activePane.sessionId, activePane.sshHostId])}
          showBar={quickBarOpen}
          launcher={launchQuickCommand}
          commands={quickCommands}
          context={quickCommandContext}
          tags={tags}
          prepare={(cmd) => prepareQuickCommand(cmd, activePane.paneId, store, syncGroupsStore,
            controllersRef.current, commandContextFor, productionHostIds, api, stopUnsafeBroadcast)}
          onSaveCommands={(next) => {
            if (!saveQuickCommands(next)) return false;
            setQuickCommands(next);
            return true;
          }}
        />
      )}

      {layoutLimited && <div className="terminal-restore-banner" role="status">
        {t("terminal.restore.limit", { tabs: MAX_PERSISTED_TABS, panes: MAX_PERSISTED_PANES })}
      </div>}
      <div className="terminal-stage" onInputCapture={(event) => {
        if (pendingCommand && event.target instanceof HTMLTextAreaElement && event.target.closest(".xterm")) {
          setPendingCommand(null);
          showToast(t("terminal.commandPasteCancelled"));
        }
      }}>
        {activeTab?.kind === "terminal" && disconnectedCountInActiveTab > 1 && (
          <div className="terminal-restore-banner" role="status">
            <span>{t("terminal.restore.paneDescription")}</span>
            <Button
              type="button"
              size="small"
              onClick={() => store.getState().restoreDisconnectedPanesInTab(activeTab.id)}
            >
              {t("terminal.restore.restoreTab")}
            </Button>
          </div>
        )}
        {pendingCommand?.review && activePane?.paneId === pendingCommand.paneId && (
          <div className="terminal-pane-status-banner terminal-command-review" role="group" aria-label={t("terminal.reviewCommand")}>
            <div>
              <strong>{t("terminal.reviewCommand")}</strong>
              {pendingCommandRisk?.level === "highRisk" && (
                <div className="terminal-risk-callout" role="alert">
                  <strong>{t("terminal.risk.highRiskTitle")}</strong>
                  {pendingCommandRisk.reasons.length > 0 && <p>{pendingCommandRisk.reasons[0]}</p>}
                </div>
              )}
              <div>{t("terminal.detailsLocalShell")} · {pendingCommand.review.cwd ?? activePane.shellName} · {pendingCommand.review.sessionId.slice(0, 8)}</div>
              {pendingCommand.cwd && pendingCommand.cwd !== pendingCommand.review.cwd && <div>{t("terminal.requestedCwd")} · {pendingCommand.cwd}</div>}
              <pre>{pendingCommand.command}</pre>
              {pendingCommand.review.copyOnly && <div>{t("terminal.commandCopyOnly")}</div>}
            </div>
            <div className="terminal-pane-status-actions">
              <Button size="small" onClick={() => setPendingCommand(null)}>{t("business.cancel")}</Button>
              <Button size="small" onClick={() => {
                void writeTerminalClipboard(pendingCommand.command, api).then((ok) => {
                  if (ok) setPendingCommand((current) => current === pendingCommand ? null : current);
                  showToast(t(ok ? "terminal.multilineCommandCopied" : "terminal.copyMode.failed"));
                });
              }}>{t("terminal.copyCommand")}</Button>
              {!pendingCommand.review.copyOnly && <Button size="small" variant="primary" onClick={() => deliverCommand(pendingCommand)}>{t("terminal.insertCommand")}</Button>}
            </div>
          </div>
        )}
        {tabs.length === 0 ? (
          <div className="terminal-empty-wrap">
            <EmptyState
              className="terminal-empty-state"
              icon={<span className="terminal-empty-symbol"><ActionIcon name="terminal" /></span>}
              title={t("terminal.emptyTitle")}
              description={t("terminal.emptyDescription")}
              actions={
                <Button
                  type="button"
                  variant="primary"
                  className="terminal-empty-primary-action"
                  onClick={() => handleCreateTab()}
                >
                  <ActionIcon name="add" />
                  {t("terminal.newTab")}
                </Button>
              }
            />
          </div>
        ) : (
          <>
            {tabs.map((tab) => tab.kind === "markdown" && (
              <div key={tab.id} id={`terminal-panel-${tab.id}`} aria-labelledby={`terminal-tab-${tab.id}`}
                role="tabpanel" className="terminal-tab-panel" hidden={tab.id !== activeTabId}>
                {codeReview && <TerminalMarkdownPreview api={codeReview} document={tab.document} visible={visible && tab.id === activeTabId}
                  onOpenInCode={codeNavigation?.open} />}
              </div>
            ))}
            <div
              role="tabpanel"
              id="terminal-shell-panel"
              aria-labelledby={activeTab?.kind === "terminal" ? `terminal-tab-${activeTab.id}` : undefined}
              className="terminal-tab-panel terminal-shell-panel"
              style={shellPaletteStyle}
              hidden={activeTab?.kind !== "terminal"}
            >
              <TerminalSplitTree
                tabs={tabs}
                activeTabId={activeTabId}
                onRatioChange={setSplitRatio}
                renderPane={(paneId, tab) => {
                  const pane = panes[paneId];
                  if (!pane) return null;
                  return (
                    <WorkspacePane
                      render={renderSession}
                      tabId={tab.id}
                      pane={pane}
                      visible={visible && tab.id === activeTabId && (!tab.zoomedPaneId || tab.zoomedPaneId === paneId)}
                      isActive={tab.activePaneId === paneId}
                      isSplit={tab.root.kind === "split"}
                      isZoomed={tab.zoomedPaneId === paneId}
                      searchOpen={searchPaneId === paneId}
                      onHistoryChange={paneId === historyId ? syncPaneCommandHistory : undefined}
                      transferring={Boolean(transferring && pane.sessionId === activeRemoteSession)}
                    />
                  );
                }}
              />
            </div>
          </>
        )}

        {filesSession && api.readRemotePath && <TerminalRemoteFilesPanel key={filesSession.uploadRequestId ?? filesSession.sessionId}
          id={remoteFilesId} sessionId={filesSession.sessionId} visible={visible && remoteFilesOpen}
          host={remoteFilesPane?.sshHostName || remoteFilesPane?.shellName || "SSH"} terminalDirectory={remoteFilesPane?.cwd}
          uploadFilesOnOpen={Boolean(filesSession.uploadRequestId)}
          focusPathOnOpen={filesSession.focusPathOnOpen} readPath={api.readRemotePath} onCopy={copyWorkspaceText}
          onCdInTerminal={remoteFilesPane ? (cmd) => {
            const ctrl = controllersRef.current.get(remoteFilesPane.paneId);
            const pane = store.getState().panes[remoteFilesPane.paneId];
            if (pane?.sessionId !== filesSession.sessionId || pane.status !== "running"
              || !ctrl?.canSendQuickCommand?.(true) || !ctrl.writeRawInput?.(cmd)) {
              showToast(t("terminal.remoteFiles.cdBlocked"));
              return;
            }
            ctrl.focus();
          } : undefined}
          onClose={closeRemoteFiles}
          transferPlatform={api.remoteTransfers} transferStore={remoteTransferStore} />}

        {paletteOpen && visible && (
          <TerminalCommandPalette
            items={[
              {
                id: "act-new-tab",
                category: "action",
                title: t("terminal.newTab"),
                shortcut: formatCommandShortcut(usesAppleKeyboard() ? "Mod+T" : "Ctrl+Shift+T", usesAppleKeyboard()),
                icon: "add",
                run: () => handleCreateTab(),
              },
              {
                id: "act-split-right",
                category: "action",
                title: t("terminal.menu.splitRight"),
                shortcut: formatCommandShortcut(usesAppleKeyboard() ? "Mod+D" : "Ctrl+Shift+D", usesAppleKeyboard()),
                icon: "splitRight",
                run: () => {
                  const tab = store.getState().tabs.find((item) => item.id === store.getState().activeTabId);
                  if (tab?.kind === "terminal") void handleSplitPane(tab.id, tab.activePaneId, "right");
                },
              },
              {
                id: "act-split-down",
                category: "action",
                title: t("terminal.menu.splitDown"),
                shortcut: formatCommandShortcut(usesAppleKeyboard() ? "Mod+Shift+D" : "Ctrl+Shift+E", usesAppleKeyboard()),
                icon: "splitDown",
                run: () => {
                  const tab = store.getState().tabs.find((item) => item.id === store.getState().activeTabId);
                  if (tab?.kind === "terminal") void handleSplitPane(tab.id, tab.activePaneId, "down");
                },
              },
              {
                id: "act-toggle-quick-bar",
                category: "action",
                title: t("terminal.quickCommands.toggleBar"),
                icon: "bolt",
                run: () => {
                  setQuickBarOpen((prev) => {
                    saveQuickBarVisible(!prev);
                    return !prev;
                  });
                },
              },
              {
                id: "act-toggle-broadcast",
                category: "action",
                title: t("terminal.sync.toggleButton"),
                icon: "relationships",
                run: handleToggleBroadcastForActiveTab,
              },
              {
                id: "act-manage-local-profiles",
                category: "action",
                title: t("terminal.localProfiles.manage"),
                icon: "folder",
                run: () => setLocalProfileModalOpen(true),
              },
              {
                id: "act-tile-terminals",
                category: "action",
                title: t("terminal.tile.action"),
                icon: "grid",
                run: handleTileOpenTerminals,
              },
              ...(activeHostProfile && opsApi && typeof opsApi.checkHostKey === "function"
                ? [{
                    id: "act-verify-host-key",
                    category: "action" as const,
                    title: t("terminal.hostKey.verifyMenu"),
                    subtitle: activeHostProfile.name,
                    icon: "shield" as const,
                    run: () => setHostKeyModalHost(activeHostProfile),
                  }]
                : []),
              ...(opsApi && typeof opsApi.savePrivilegeSecret === "function"
                ? [{
                    id: "act-privilege-creds",
                    category: "action" as const,
                    title: t("terminal.privilege.manageMenu"),
                    subtitle: activeHostProfile?.name ?? t("terminal.detailsLocalShell"),
                    icon: "lock" as const,
                    run: () => setPrivilegeModalTarget({
                      scopeId: activePane?.sshHostId ?? "local",
                      label: activePane?.sshHostName || activePane?.shellName || t("terminal.detailsLocalShell"),
                    }),
                  }]
                : []),
              ...(activeRemoteSession && typeof api.discoverRemotePorts === "function" && activeHostProfile
                ? [{
                    id: "act-remote-ports",
                    category: "action" as const,
                    title: t("terminal.remotePorts.title"),
                    subtitle: activeHostProfile.name,
                    icon: "tunnel" as const,
                    run: () => setRemotePortsOpen(true),
                  }]
                : []),
              ...savedLocalProfiles.map((prof): TerminalPaletteItem => ({
                id: `local-prof-${prof.id}`,
                category: "action",
                title: prof.name,
                subtitle: [prof.shell, prof.cwd].filter(Boolean).join(" · ") || t("terminal.localProfiles.title"),
                icon: "folder",
                run: () => handleLaunchSavedProfile(prof),
              })),
              ...tabs.flatMap((tab): TerminalPaletteItem[] => (
                tab.kind !== "terminal"
                  ? []
                  : collectPaneIds(tab.root).flatMap((paneId) => {
                      const p = panes[paneId];
                      if (!p) return [];
                      return [{
                        id: `sess-${tab.id}-${paneId}`,
                        category: "session",
                        title: formatTabTitle(tab, panes),
                        subtitle: [p.sshHostName ? `SSH · ${p.sshHostName}` : p.shellName, p.cwd].filter(Boolean).join(" · "),
                        icon: p.sshHostId ? "server" : "terminal",
                        run: () => handleSelectSshSession(tab.id, paneId),
                      }];
                    })
              )),
              ...hosts.map((host): TerminalPaletteItem => ({
                id: `host-${host.id}`,
                category: "host",
                title: host.name,
                subtitle: `${host.username}@${host.host}:${host.port}`,
                icon: "server",
                run: () => {
                  handleOpenSshTerminal({
                    hostId: host.id,
                    hostName: host.name,
                    color: "none",
                  });
                },
              })),
              ...quickCommands
                .filter((qc) => isQuickCommandAvailable(qc, quickCommandContext))
                .map((qc): TerminalPaletteItem => ({
                  id: `qc-${qc.id}`,
                  category: "quickCommand",
                  title: qc.name,
                  subtitle: `${qc.category} · ${qc.command}`,
                  keywords: qc.description,
                  icon: "bolt",
                  run: () => launchQuickCommand.current?.(qc),
                })),
            ]}
            onClose={() => setPaletteOpen(false)}
          />
        )}

        {remotePortsOpen && visible && activeHostProfile && activeRemoteSession && api.discoverRemotePorts && (
          <TerminalRemotePortsPopover
            key={activeRemoteSession}
            host={activeHostProfile}
            sessionId={activeRemoteSession}
            discoverPorts={api.discoverRemotePorts}
            runtime={portRuntime}
            sessionForwards={api.sessionForwards}
            onRecoverBackground={opsApi && opsMode !== "sandboxed"
              ? (auth) => openAgentRecovery.current?.(activeHostProfile, auth)
              : undefined}
            onStopBackground={opsApi?.disconnectTunnelRule ? handleStopBackgroundPort : undefined}
            onCopyAddress={(address) => writeTerminalClipboard(address, api)}
            onCopySshCommand={opsApi ? handleCopyRuleSshCommand : undefined}
            onOpenPreviewUrl={openPreviewUrl}
            onClose={() => setRemotePortsOpen(false)}
          />
        )}

        {localProfileModalOpen && visible && (
          <TerminalLocalProfileModal
            profiles={savedLocalProfiles}
            shells={profiles}
            onSave={(next) => {
              setSavedLocalProfiles(next);
              saveLocalProfiles(next);
            }}
            onLaunch={handleLaunchSavedProfile}
            onClose={() => setLocalProfileModalOpen(false)}
          />
        )}

        {hostKeyModalHost && visible && opsApi && typeof opsApi.checkHostKey === "function" && typeof opsApi.trustHostKey === "function" && (
          <TerminalHostKeyModal
            host={hostKeyModalHost}
            checkHostKey={(hostId) => opsApi.checkHostKey!(hostId)}
            trustHostKey={(hostId, fp, entry, replace) => opsApi.trustHostKey!(hostId, fp, entry, replace)}
            onVerified={() => showToast(t("terminal.hostKey.trustedToast", { value0: hostKeyModalHost.name }))}
            onClose={() => setHostKeyModalHost(null)}
          />
        )}

        {privilegeModalTarget && visible && opsApi
          && typeof opsApi.hasPrivilegeSecret === "function"
          && typeof opsApi.savePrivilegeSecret === "function"
          && typeof opsApi.deletePrivilegeSecret === "function" && (
          <TerminalPrivilegeModal
            scopeId={privilegeModalTarget.scopeId}
            targetLabel={privilegeModalTarget.label}
            hasPrivilegeSecret={opsApi.hasPrivilegeSecret}
            savePrivilegeSecret={opsApi.savePrivilegeSecret}
            deletePrivilegeSecret={opsApi.deletePrivilegeSecret}
            onUpdated={(status) => {
              const scopeId = privilegeModalTarget.scopeId;
              privilegeStatusReads.current.delete(scopeId);
              setPrivilegeStatusByScope((prev) => ({ ...prev, [scopeId]: status }));
            }}
            onClose={() => setPrivilegeModalTarget(null)}
          />
        )}

        {toast && (
          <div className="terminal-toast" role="status" aria-live="polite">
            {toast}
          </div>
        )}
      </div>
      </div>

      {detailsOpen && !compactDetails && <SidebarRail side="right" expanded controls={detailsId}
        label={t("navigation.resize", { value0: t("terminal.details") })}
        width={detailsWidth} minWidth={Math.min(TERMINAL_DETAILS_MIN_WIDTH, maxDetailsWidth)} maxWidth={maxDetailsWidth}
        onResize={(width) => {
          if (width >= TERMINAL_DETAILS_MIN_WIDTH) writePanelWidth(TERMINAL_DETAILS_WIDTH_KEY, width);
          setPreferredDetailsWidth(width);
        }}
        onToggle={onCloseDetails} />}
      {detailsOpen && <aside id={detailsId} ref={detailsPanel} className="terminal-session-details" data-compact={compactDetails || undefined} aria-label={t("terminal.details")}
        style={{ width: detailsWidth }}>
        <header>
          <h2>{t("terminal.details")}</h2>
          {onOpenTerminalSettings && <IconButton icon="settings" className="terminal-header-tool"
            label={t("terminal.openSettings")} onClick={onOpenTerminalSettings} />}
          {onCloseDetails && <IconButton icon="close" className="terminal-header-tool"
            label={t("terminal.hideDetails")} onClick={closeDetails} />}
        </header>
        {activePane && inspected && (
          <section className="terminal-failure" data-failed={inspectingFailure || undefined} aria-label={inspectionTitle}>
            <header>
              <h3>{inspectionTitle}</h3>
              {inspected.exitCode !== undefined && <code className="terminal-command-exit-pill" data-failed={inspectingFailure || undefined}>exit {inspected.exitCode}</code>}
              <IconButton icon="search" className="terminal-header-tool" label={t("terminal.history.jumpToCommand")}
                disabled={!(inspected.canJump ?? inspected.hasLiveOutput)}
                onClick={() => {
                  const ctrl = controllersRef.current.get(activePane.paneId);
                  if (ctrl?.selectCommand?.(inspected.id)) {
                    if (compactDetails) onCloseDetails?.();
                    ctrl.focus();
                  }
                }} />
            </header>
            <code className="terminal-failure-command">{inspected.commandText || `#${inspected.seq}`}</code>
            <dl>
              <dt>{t("terminal.failure.source")}</dt>
              <dd><bdi>{remotePane ? t("terminal.identity.remote", { value0: activePane.sshHostName || activePane.shellName || "SSH" })
                : t("terminal.identity.local", { value0: activePane.shellName })}</bdi></dd>
              <dt>{t("terminal.failure.directory")}</dt>
              <dd><code><bdi>{inspected.cwd || t("terminal.history.unknownDirectory")}</bdi></code></dd>
            </dl>
            {inspected.cwd && activePane.cwd && inspected.cwd !== activePane.cwd && (
              <p className="terminal-failure-directory">{t("terminal.failure.changed")}</p>
            )}
            {inspected.evicted || inspected.outputDiscarded ? (
              <p>{t("terminal.history.outputEvicted")}</p>
            ) : (onSendAttachmentToAgent || onSendToAgent) && (
              <>
                <Button type="button" size="small" variant="primary" disabled={!inspected.hasLiveOutput}
                  onClick={() => handleSendHistoryCommand(activePane, inspected, true)}>
                  <ActionIcon name="ai" />
                  {t("terminal.failure.review")}
                </Button>
                <p>{t("terminal.failure.hint")}</p>
              </>
            )}
          </section>
        )}
        {activePane ? <dl>
          <dt>{t("terminal.detailsStatus")}</dt>
          <dd>{t(`terminal.detailsStatus.${activePane.status}`)}</dd>
          <dt>{t(remotePane ? "terminal.detailsSshHost" : "terminal.detailsShell")}</dt>
          <dd>{remotePane ? (activePane.sshHostName || activePane.shellName || "SSH") : activePane.shellName || t("terminal.detailsLocalShell")}</dd>
          {activePane.lastCommandExitCode !== undefined && <>
            <dt>{t("terminal.detailsCommandExitCode")}</dt>
            <dd><code>{activePane.lastCommandExitCode}</code></dd>
          </>}
          {activePane.cwd && <>
            <dt>{t("terminal.detailsDirectory")}</dt>
            <dd><code>{activePane.cwd}</code></dd>
          </>}
        </dl> : <p>{t("terminal.emptyTitle")}</p>}
        {activePane && activePaneCommands && activePaneCommands.length > 0 && (
          <section className="terminal-command-history" aria-label={t("terminal.history.title")}>
            <div className="terminal-command-history-head">
              <h3>{t("terminal.history.title")}</h3>
              <button
                type="button"
                className="terminal-command-history-filter"
                aria-pressed={failuresOnly}
                onClick={() => setFailuresOnly((prev) => !prev)}
              >
                {t("terminal.history.failuresOnly")}
              </button>
            </div>
            {visiblePaneCommands.length === 0 ? (
              <p className="terminal-command-history-empty">{t("terminal.history.empty")}</p>
            ) : (
              <ul className="terminal-command-history-list">
                {visiblePaneCommands.map((cmd) => {
                  const isFailed = cmd.exitCode !== undefined && cmd.exitCode !== 0;
                  const label = cmd.commandText || `#${cmd.seq}`;
                  const canJump = cmd.canJump ?? cmd.hasLiveOutput;
                  const canSend = Boolean(onSendAttachmentToAgent || onSendToAgent);
                  return (
                    <li key={cmd.id} className="terminal-command-history-item" data-failed={isFailed || undefined}>
                      <button
                        type="button"
                        className="terminal-command-history-main"
                        disabled={!canJump}
                        title={canJump
                          ? `${t("terminal.history.jumpToCommand")} · ${label}${cmd.cwd ? ` · ${cmd.cwd}` : ""}`
                          : t("terminal.history.outputEvicted")}
                        onClick={() => {
                          const ctrl = controllersRef.current.get(activePane.paneId);
                          if (ctrl?.selectCommand?.(cmd.id)) {
                            setInspectedCommand(cmd.id);
                            if (compactDetails) onCloseDetails?.();
                            ctrl.focus();
                          }
                        }}
                      >
                        <span className="terminal-command-history-label">{label}</span>
                        <span className="terminal-command-history-meta">
                          {cmd.exitCode !== undefined && (
                            <span className="terminal-command-exit-pill" data-failed={isFailed || undefined}>
                              {cmd.exitCode}
                            </span>
                          )}
                          {cmd.evicted && (
                            <span className="terminal-command-evicted">{t("terminal.history.outputEvicted")}</span>
                          )}
                        </span>
                      </button>
                      {cmd.hasLiveOutput && (
                        <div className="terminal-command-history-actions">
                          <IconButton
                            icon="copy"
                            className="terminal-header-tool"
                            label={t("terminal.history.copyOutput")}
                            onClick={() => {
                              const ctrl = controllersRef.current.get(activePane.paneId);
                              const read = ctrl?.readCommandOutput?.(cmd.id);
                              if (read?.ok) {
                                copyWorkspaceText(read.text, t("terminal.history.copied"));
                              } else {
                                showToast(t("terminal.history.outputEvicted"));
                              }
                            }}
                          />
                          {canSend && (
                            <IconButton
                              icon="ai"
                              className="terminal-header-tool"
                              label={t("terminal.paneMenu.sendCommandOutputToAgent")}
                              onClick={() => handleSendHistoryCommand(activePane, cmd, true)}
                            />
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
        {activePane && (
          <TerminalDiagnosticsHud
            api={api}
            pane={activePane}
            visible={visible && Boolean(detailsOpen)}
            onCopyReport={(json) => copyWorkspaceText(json, t("terminal.diagnostics.copied"))}
          />
        )}
      </aside>}

      {tabMenu && menuTab && (
        <TerminalTabMenu
          x={tabMenu.x}
          y={tabMenu.y}
          origin={tabMenu.trigger}
          tab={menuTab}
          canCloseOthers={canCloseOthers}
          onSplit={(side) => {
            if (menuTab.kind === "terminal") void handleSplitPane(menuTab.id, menuTab.activePaneId, side);
          }}
          onTogglePin={() => store.getState().togglePinTab(menuTab.id)}
          onCopyTabId={() => {
            copyWorkspaceText(menuTab.id, t("terminal.copiedTabId", { value0: menuTab.id }));
          }}
          onClose={() => handleCloseTab(menuTab.id, true)}
          onCloseOthers={() => closeOthers(menuTab.id)}
          onChangeTitle={() => store.getState().setRenamingTabId(menuTab.id)}
          onSelectColor={(color) => store.getState().setTabColor(menuTab.id, color)}
          onDismiss={(restoreFocus) => {
            const trigger = tabMenu.trigger;
            setTabMenu(null);
            if (restoreFocus) restoreMenuFocus(trigger);
          }}
        />
      )}

      {visible && closeOthersConfirm && <ModalSurface label={t("terminal.confirmCloseOthers.title")} onDismiss={() => setCloseOthersConfirm(undefined)}>
        <div className="terminal-dialog-backdrop">
          <div className="ds-surface terminal-dialog">
            <h2>{t("terminal.confirmCloseOthers.title")}</h2>
            <p>{t("terminal.confirmCloseOthers.active", { count: closeOthersConfirm.active })}</p>
            <div className="terminal-dialog-actions">
              <Button type="button" variant="ghost" data-modal-focus onClick={() => setCloseOthersConfirm(undefined)}>{t("ops.cancel")}</Button>
              <Button type="button" variant="danger" onClick={() => {
                const state = store.getState();
                setCloseOthersConfirm(undefined);
                if (!state.tabs.some((tab) => tab.id === closeOthersConfirm.keep)) return;
                state.selectTab(closeOthersConfirm.keep);
                for (const id of closeOthersConfirm.targets) state.closeTab(id);
              }}>{t("terminal.menu.closeOthers")}</Button>
            </div>
          </div>
        </div>
      </ModalSurface>}

      {visiblePinnedCloseHint && createPortal(
        <div className="quit-shortcut-hint" role="status">
          {visiblePinnedCloseHint}
        </div>,
        document.body,
      )}
    </section>
  );
}
