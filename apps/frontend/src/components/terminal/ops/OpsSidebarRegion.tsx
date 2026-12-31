import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref, type KeyboardEvent, type MouseEvent } from "react";
import { Button } from "../../../design-system/Button";
import { ModalSurface } from "../../../design-system/ModalSurface";
import { useI18n } from "../../../i18n";
import type {
  OpsPlatform,
  OpsTag,
  SaveSshHostInput,
  SshConfigCandidate,
  SshHostProfile,
} from "../../../platform/ops";
import { SchemaObjectMenu } from "../../SchemaObjectMenu";
import { SidebarRail } from "../../SidebarRail";
import { OpsActivityRail } from "./OpsActivityRail";
import type { OpenAgentRecovery, RecoveryAuth } from "./OpsAgentRecovery";
import { OpsAgentModal } from "./OpsAgentModal";
import { OpsHostEditorModal, type AgentRetry } from "./OpsHostEditorModal";
import { OpsSshImportModal } from "./OpsSshImportModal";
import { OpsSshSidebar } from "./OpsSshSidebar";
import { OpsTagEditorModal } from "./OpsTagEditorModal";
import {
  OPS_SIDEBAR_MAX_WIDTH,
  OPS_SIDEBAR_MIN_WIDTH,
  agentFailureMessage,
  startHostTunnels,
  type OpsStore,
  isTunnelActive,
  resolveHostColor,
  useOpsStore,
  type OpsFilter,
} from "./ops-store";
import type { SshHostSession, TerminalTabColor } from "../terminal-types";

export interface OpsSidebarRegionProps {
  recoveryLauncher?: Ref<OpenAgentRecovery>;
  api: OpsPlatform;
  sandboxed?: boolean;
  sidebarId: string;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  sshHostSessions?: Record<string, SshHostSession[]>;
  onOpenSshTerminal: (target: {
    hostId: string;
    hostName: string;
    color: TerminalTabColor;
    inSplit?: boolean;
  }) => void;
  onSelectSshSession: (tabId: string, paneId: string) => void;
  onCloseSshSession: (tabId: string, paneId: string) => void;
  onRetrySshSession: (tabId: string, paneId: string) => void;
  onNotify: (message: string) => void;
  store: OpsStore;
}

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "00000000-0000-4000-8000-" + Math.random().toString(16).slice(2, 14).padEnd(12, "0");
}

export function OpsSidebarRegion({
  recoveryLauncher,
  api,
  sandboxed = false,
  sidebarId,
  sidebarOpen,
  setSidebarOpen,
  sshHostSessions,
  onOpenSshTerminal,
  onSelectSshSession,
  onCloseSshSession,
  onRetrySshSession,
  onNotify,
  store,
}: OpsSidebarRegionProps) {
  const { t } = useI18n();
  const tags = useOpsStore(store, (state) => state.tags);
  const hosts = useOpsStore(store, (state) => state.hosts);
  const runtimes = useOpsStore(store, (state) => state.runtimes);
  const filter = useOpsStore(store, (state) => state.filter);
  const search = useOpsStore(store, (state) => state.search);
  const sidebarWidth = useOpsStore(store, (state) => state.sidebarWidth);
  const expandedHostIds = useOpsStore(store, (state) => state.expandedHostIds);

  const [hostModal, setHostModal] = useState<{
    host?: SshHostProfile;
    initialTab?: "config" | "details";
    initialAuth?: RecoveryAuth;
    retry?: AgentRetry;
  } | null>(null);
  useImperativeHandle(recoveryLauncher, () => (host, initialAuth) => {
    setHostModal({ host, initialTab: "config", initialAuth });
  }, []);
  const [tagModal, setTagModal] = useState<{ tag?: OpsTag } | null>(null);
  const [canManageKeys, setCanManageKeys] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const manageKeys = canManageKeys && api.agent && !sandboxed ? () => setKeysOpen(true) : undefined;
  const [importOpen, setImportOpen] = useState(false);
  const [pendingDeleteHost, setPendingDeleteHost] = useState<SshHostProfile | null>(null);
  const [tagMenu, setTagMenu] = useState<{
    x?: number;
    y?: number;
    anchor?: HTMLElement;
    origin?: HTMLElement;
    tag: OpsTag;
  } | null>(null);

  const onNotifyRef = useRef(onNotify);
  const tRef = useRef(t);
  useEffect(() => {
    onNotifyRef.current = onNotify;
    tRef.current = t;
  }, [onNotify, t]);

  // Initial load + live tunnel status event subscription
  useEffect(() => {
    let active = true;
    const loadCatalog = () => {
      void api
        .getCatalog()
        .then((snapshot) => {
          if (!active) return;
          setCanManageKeys(Boolean(snapshot.agentManagement));
          store.getState().hydrate(snapshot);
        })
        .catch(() => {});
    };
    loadCatalog();

    const handleSyncUpdated = () => {
      loadCatalog();
    };
    window.addEventListener("nodalstudio:ops-sync-updated", handleSyncUpdated);

    const unlistenPromise = api.onTunnelStatus((runtime) => {
      if (!active) return;
      const prevState = store.getState().runtimes[runtime.hostId]?.state;
      store.getState().setRuntime(runtime);
      if (store.getState().runtimes[runtime.hostId] !== runtime) return;
      const host = store.getState().hosts.find((item) => item.id === runtime.hostId);
      if (host?.notifyOnStatusChange && prevState !== runtime.state) {
        if (runtime.state === "connected") {
          onNotifyRef.current(tRef.current("ops.toast.tunnelConnected", { value0: host.name }));
        } else if (runtime.state === "error") {
          onNotifyRef.current(
            tRef.current("ops.toast.tunnelError", {
              value0: host.name,
              value1: agentFailureMessage(tRef.current, host, runtime) ?? runtime.lastError ?? "",
            }),
          );
        } else if (runtime.state === "disconnected" && prevState === "connected") {
          onNotifyRef.current(tRef.current("ops.toast.tunnelDisconnected", { value0: host.name }));
        }
      }
    });

    return () => {
      active = false;
      window.removeEventListener("nodalstudio:ops-sync-updated", handleSyncUpdated);
      void unlistenPromise.then((dispose) => dispose(), () => {});
    };
  }, [api, store]);

  const handleSelectFilter = useCallback(
    (next: OpsFilter) => {
      const current = store.getState().filter;
      const same =
        current.kind === next.kind &&
        (next.kind !== "tag" || (current.kind === "tag" && current.tagId === next.tagId));
      if (same && sidebarOpen) {
        setSidebarOpen(false);
        return;
      }
      store.getState().setFilter(next);
      if (!sidebarOpen) setSidebarOpen(true);
    },
    [setSidebarOpen, sidebarOpen, store],
  );

  const handleSaveHost = useCallback(
    async (input: SaveSshHostInput) => {
      const revision = input.retryAgentRevision;
      const ruleIds = Object.keys(store.getState().runtimes[input.profile.id]?.agentFailures ?? {});
      const { retryError, ...saved } = await api.saveHost(input);
      store.getState().upsertHost(saved);
      if (revision !== undefined) {
        setHostModal((current) => current?.host?.id === saved.id
          ? { host: saved, initialTab: "details", retry: { revision, ruleIds, error: retryError } }
          : current);
      }
    },
    [api, store],
  );

  const handleDeleteHost = useCallback((host: SshHostProfile) => {
    setPendingDeleteHost(host);
  }, []);

  const confirmDeleteHost = useCallback(async () => {
    const host = pendingDeleteHost;
    if (!host) return;
    setPendingDeleteHost(null);
    try {
      await api.deleteHost(host.id);
      store.getState().removeHost(host.id);
      onNotify(t("ops.toast.hostDeleted", { value0: host.name }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  }, [api, onNotify, pendingDeleteHost, store, t]);

  const handleDuplicateHost = useCallback(
    async (host: SshHostProfile) => {
      try {
        const copy = await api.duplicateHost(host.id);
        store.getState().upsertHost(copy);
        onNotify(t("ops.toast.hostDuplicated", { value0: copy.name }));
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err));
      }
    },
    [api, onNotify, store, t],
  );

  const handleTogglePinHost = useCallback(
    async (host: SshHostProfile) => {
      try {
        const saved = await api.saveHost({ profile: { ...host, pinned: !host.pinned } });
        store.getState().upsertHost(saved);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err));
      }
    },
    [api, onNotify, store],
  );

  const handleStartTunnels = useCallback(
    async (hostId: string, ruleIds?: string[]) => {
      try {
        await startHostTunnels(store, api, hostId, ruleIds);
        return true;
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [api, onNotify, store],
  );

  const handleStopTunnels = useCallback(
    async (hostId: string) => {
      try {
        await api.disconnectTunnel(hostId);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err));
      }
    },
    [api, onNotify],
  );

  const handleCopyText = useCallback(
    (text: string, label: string) => {
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).catch(() => {});
      }
      onNotify(label);
    },
    [onNotify],
  );

  const handleCopySshCommand = useCallback(
    async (host: SshHostProfile, includeTunnels: boolean, ruleId?: string) => {
      try {
        const cmd = ruleId
          ? await api.buildSshCommand(host.id, includeTunnels, ruleId)
          : await api.buildSshCommand(host.id, includeTunnels);
        handleCopyText(cmd, t("ops.toast.commandCopied"));
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err));
      }
    },
    [api, handleCopyText, onNotify, t],
  );

  const handleImportCandidates = useCallback(
    async (candidates: SshConfigCandidate[]) => {
      let imported = 0;
      const defaultTagIds = filter.kind === "tag" ? [filter.tagId] : [];
      for (const item of candidates) {
        const saved = await api.saveHost({
          profile: {
            id: makeUuid(),
            name: item.alias,
            host: item.host,
            port: item.port,
            username: item.username,
            auth: item.auth,
            privateKeyPath: item.privateKeyPath ?? null,
            proxyJumpHostId: null,
            proxyJumpRaw: item.proxyJumpRaw ?? null,
            tagIds: defaultTagIds,
            pinned: false,
            autoConnectTunnels: false,
            autoReconnect: true,
            notifyOnStatusChange: false,
            tunnels: item.tunnels,
            hasSavedSecret: false,
          },
        });
        store.getState().upsertHost(saved);
        imported += 1;
      }
      if (imported > 0) {
        onNotify(t("ops.toast.importedHosts", { value0: imported }));
      }
    },
    [api, filter, onNotify, store, t],
  );

  const handleTagContextMenu = useCallback(
    (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, tag: OpsTag) => {
      event.preventDefault();
      event.stopPropagation();
      const isMouse =
        event.type === "contextmenu" &&
        "clientX" in event &&
        (event.clientX !== 0 || event.clientY !== 0);
      setTagMenu(
        isMouse
          ? { x: event.clientX, y: event.clientY, origin: event.currentTarget, tag }
          : { anchor: event.currentTarget, tag },
      );
    },
    [],
  );

  return (
    <>
      <OpsActivityRail
        tags={tags}
        hosts={hosts}
        runtimes={runtimes}
        filter={filter}
        sidebarOpen={sidebarOpen}
        onSelectFilter={handleSelectFilter}
        onCreateHost={() => setHostModal({ initialTab: "config" })}
        onImport={sandboxed ? undefined : () => setImportOpen(true)}
        onCreateTag={() => setTagModal({})}
        onTagContextMenu={handleTagContextMenu}
      />

      <OpsSshSidebar
        id={sidebarId}
        open={sidebarOpen}
        width={sidebarWidth}
        tags={tags}
        hosts={hosts}
        store={store}
        sshHostSessions={sshHostSessions}
        filter={filter}
        search={search}
        expandedHostIds={expandedHostIds}
        onSearchChange={(value) => store.getState().setSearch(value)}
        onExpandHost={store.getState().setHostExpanded}
        onSelectSshSession={onSelectSshSession}
        onCloseSshSession={onCloseSshSession}
        onRetrySshSession={onRetrySshSession}
        onOpenSsh={(host, inSplit) =>
          onOpenSshTerminal({
            hostId: host.id,
            hostName: host.name,
            color: resolveHostColor(host, tags),
            inSplit,
          })
        }
        onStartTunnels={handleStartTunnels}
        onStopTunnels={(hostId) => void handleStopTunnels(hostId)}
        onCopyText={handleCopyText}
        onCopySshCommand={(host, includeTunnels, ruleId) => void handleCopySshCommand(host, includeTunnels, ruleId)}
        probeTunnel={api.probeTunnel}
        tunnelLogs={api.tunnelLogs}
        onCreateHost={() => setHostModal({ initialTab: "config" })}
        onEditHost={(host, initialTab = "config") => setHostModal({ host, initialTab })}
        onDuplicateHost={(host) => void handleDuplicateHost(host)}
        onTogglePinHost={(host) => void handleTogglePinHost(host)}
        onDeleteHost={(host) => void handleDeleteHost(host)}
        onManageKeys={manageKeys}
        onImportSshConfig={sandboxed ? undefined : () => setImportOpen(true)}
        onCreateTag={() => setTagModal({})}
        onEditTag={(tag) => setTagModal({ tag })}
        onDisconnectAll={() => {
          void api.disconnectAllTunnels().catch((err: unknown) => {
            onNotify(err instanceof Error ? err.message : String(err));
          });
        }}
      />

      {sidebarOpen && (
        <SidebarRail side="left" expanded label={t("ops.resizeSidebar")} width={sidebarWidth}
          minWidth={OPS_SIDEBAR_MIN_WIDTH} maxWidth={OPS_SIDEBAR_MAX_WIDTH}
          onResize={store.getState().setSidebarWidth} onToggle={() => setSidebarOpen(false)} />
      )}

      {hostModal && (
        <OpsHostEditorModal
          key={hostModal.host?.auth}
          retry={hostModal.retry}
          initialHost={hostModal.host}
          initialAuth={hostModal.initialAuth}
          sandboxed={sandboxed}
          initialTab={hostModal.initialTab}
          defaultTagId={filter.kind === "tag" ? filter.tagId : undefined}
          tags={tags}
          allHosts={hosts}
          runtime={hostModal.host ? runtimes[hostModal.host.id] : undefined}
          onManageKeys={manageKeys}
          onPickPrivateKey={() => api.pickPrivateKey()}
          onSave={handleSaveHost}
          onTestHost={(input) => api.testHost(input)}
          onToggleTunnel={(host) => {
            if (isTunnelActive(store.getState().runtimes[host.id])) void handleStopTunnels(host.id);
            else void handleStartTunnels(host.id);
          }}
          onCopySshCommand={(host, includeTunnels) =>
            void handleCopySshCommand(host, includeTunnels)
          }
          onClose={() => setHostModal(null)}
        />
      )}

      {keysOpen && manageKeys && api.agent && (
        <OpsAgentModal agent={api.agent} hosts={hosts} runtimes={runtimes}
          testHost={(input) => api.testHost(input)} onClose={() => setKeysOpen(false)} />
      )}

      {tagModal && (
        <OpsTagEditorModal
          initialTag={tagModal.tag}
          onSave={async (tag) => {
            const saved = await api.saveTag(tag);
            store.getState().upsertTag(saved);
          }}
          onDelete={async (tagId) => {
            await api.deleteTag(tagId);
            store.getState().removeTag(tagId);
          }}
          onClose={() => setTagModal(null)}
        />
      )}

      {!sandboxed && importOpen && (
        <OpsSshImportModal
          existingHosts={hosts}
          onScan={() => api.scanSshConfig()}
          onImport={handleImportCandidates}
          onClose={() => setImportOpen(false)}
        />
      )}

      {pendingDeleteHost && (
        <ModalSurface
          label={t("ops.deleteHostTitle")}
          onDismiss={() => setPendingDeleteHost(null)}
        >
          <div className="terminal-dialog-backdrop">
            <div className="ds-surface terminal-dialog">
              <h2>{t("ops.deleteHostTitle")}</h2>
              <p>{t("ops.confirmDeleteHost", { value0: pendingDeleteHost.name })}</p>
              <div className="terminal-dialog-actions">
                <Button
                  type="button"
                  variant="ghost"
                  data-modal-focus
                  onClick={() => setPendingDeleteHost(null)}
                >
                  {t("ops.cancel")}
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  onClick={() => void confirmDeleteHost()}
                >
                  {t("ops.delete")}
                </Button>
              </div>
            </div>
          </div>
        </ModalSurface>
      )}

      {tagMenu &&
        (tagMenu.anchor ? (
          <SchemaObjectMenu
            anchor={tagMenu.anchor}
            name={tagMenu.tag.name}
            actions={[
              {
                label: t("ops.tagEditor.editTitle"),
                run: () => setTagModal({ tag: tagMenu.tag }),
              },
              {
                label: t("ops.tagEditor.delete"),
                separatorBefore: true,
                run: () => {
                  void api
                    .deleteTag(tagMenu.tag.id)
                    .then(() => {
                      store.getState().removeTag(tagMenu.tag.id);
                    })
                    .catch((err: unknown) => {
                      onNotify(err instanceof Error ? err.message : String(err));
                    });
                },
              },
            ]}
            onClose={(restoreFocus) => { setTagMenu(null); if (restoreFocus) tagMenu.anchor?.focus({ preventScroll: true }); }}
          />
        ) : (
          <SchemaObjectMenu
            x={tagMenu.x ?? 0}
            y={tagMenu.y ?? 0}
            origin={tagMenu.origin}
            name={tagMenu.tag.name}
            actions={[
              {
                label: t("ops.tagEditor.editTitle"),
                run: () => setTagModal({ tag: tagMenu.tag }),
              },
              {
                label: t("ops.tagEditor.delete"),
                separatorBefore: true,
                run: () => {
                  void api
                    .deleteTag(tagMenu.tag.id)
                    .then(() => {
                      store.getState().removeTag(tagMenu.tag.id);
                    })
                    .catch((err: unknown) => {
                      onNotify(err instanceof Error ? err.message : String(err));
                    });
                },
              },
            ]}
            onClose={(restoreFocus) => { setTagMenu(null); if (restoreFocus) tagMenu.origin?.focus({ preventScroll: true }); }}
          />
        ))}
    </>
  );
}
