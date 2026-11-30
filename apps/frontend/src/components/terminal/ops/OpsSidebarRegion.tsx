import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useI18n } from "../../../i18n";
import type {
  OpsPlatform,
  OpsTag,
  SaveSshHostInput,
  SshConfigCandidate,
  SshHostProfile,
} from "../../../platform/ops";
import { SchemaObjectMenu } from "../../SchemaObjectMenu";
import { OpsActivityRail } from "./OpsActivityRail";
import { OpsHostEditorModal } from "./OpsHostEditorModal";
import { OpsSshImportModal } from "./OpsSshImportModal";
import { OpsSshSidebar } from "./OpsSshSidebar";
import { OpsTagEditorModal } from "./OpsTagEditorModal";
import {
  OPS_SIDEBAR_MAX_WIDTH,
  OPS_SIDEBAR_MIN_WIDTH,
  createOpsStore,
  isTunnelActive,
  resolveHostColor,
  useOpsStore,
  type OpsFilter,
} from "./ops-store";
import type { TerminalTabColor } from "../terminal-types";

export interface SshHostSessionCount {
  running: number;
  spawning: number;
}

export interface OpsSidebarRegionProps {
  api: OpsPlatform;
  sandboxed?: boolean;
  sidebarId: string;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  sshHostSessions?: Record<string, SshHostSessionCount>;
  onOpenSshTerminal: (target: {
    hostId: string;
    hostName: string;
    color: TerminalTabColor;
    inSplit?: boolean;
  }) => void;
  onNotify: (message: string) => void;
}

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "00000000-0000-4000-8000-" + Math.random().toString(16).slice(2, 14).padEnd(12, "0");
}

export function OpsSidebarRegion({
  api,
  sandboxed = false,
  sidebarId,
  sidebarOpen,
  setSidebarOpen,
  sshHostSessions,
  onOpenSshTerminal,
  onNotify,
}: OpsSidebarRegionProps) {
  const { t } = useI18n();
  const [store] = useState(createOpsStore);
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
  } | null>(null);
  const [tagModal, setTagModal] = useState<{ tag?: OpsTag } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [tagMenu, setTagMenu] = useState<{
    x?: number;
    y?: number;
    anchor?: HTMLElement;
    origin?: HTMLElement;
    tag: OpsTag;
  } | null>(null);

  const resizeRef = useRef<{ pointerId: number; startX: number; startWidth: number } | undefined>(
    undefined,
  );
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
          if (active) store.getState().hydrate(snapshot);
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
      const host = store.getState().hosts.find((item) => item.id === runtime.hostId);
      if (host?.notifyOnStatusChange && prevState !== runtime.state) {
        if (runtime.state === "connected") {
          onNotifyRef.current(tRef.current("ops.toast.tunnelConnected", { value0: host.name }));
        } else if (runtime.state === "error") {
          onNotifyRef.current(
            tRef.current("ops.toast.tunnelError", {
              value0: host.name,
              value1: runtime.lastError ?? "",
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
      const saved = await api.saveHost(input);
      store.getState().upsertHost(saved);
    },
    [api, store],
  );

  const handleDeleteHost = useCallback(
    async (host: SshHostProfile) => {
      if (!window.confirm(t("ops.confirmDeleteHost", { value0: host.name }))) return;
      try {
        await api.deleteHost(host.id);
        store.getState().removeHost(host.id);
        onNotify(t("ops.toast.hostDeleted", { value0: host.name }));
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err));
      }
    },
    [api, onNotify, store, t],
  );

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

  const handleToggleRuleEnabled = useCallback(
    async (host: SshHostProfile, ruleId: string) => {
      const nextTunnels = host.tunnels.map((rule) =>
        rule.id === ruleId ? { ...rule, enabled: !rule.enabled } : rule,
      );
      try {
        const saved = await api.saveHost({ profile: { ...host, tunnels: nextTunnels } });
        store.getState().upsertHost(saved);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err));
      }
    },
    [api, onNotify, store],
  );

  const handleToggleTunnel = useCallback(
    async (host: SshHostProfile) => {
      const current = store.getState().runtimes[host.id];
      if (isTunnelActive(current)) {
        try {
          await api.disconnectTunnel(host.id);
        } catch (err) {
          onNotify(err instanceof Error ? err.message : String(err));
        }
        return;
      }
      try {
        const runtime = await api.connectTunnel(host.id);
        store.getState().setRuntime(runtime);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        onNotify(message);
      }
    },
    [api, onNotify, store],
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
    async (host: SshHostProfile, includeTunnels: boolean) => {
      try {
        const cmd = await api.buildSshCommand(host.id, includeTunnels);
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
        onCreateTag={() => setTagModal({})}
        onTagContextMenu={handleTagContextMenu}
      />

      <OpsSshSidebar
        id={sidebarId}
        open={sidebarOpen}
        width={sidebarWidth}
        tags={tags}
        hosts={hosts}
        runtimes={runtimes}
        sshHostSessions={sshHostSessions}
        filter={filter}
        search={search}
        expandedHostIds={expandedHostIds}
        onSearchChange={(value) => store.getState().setSearch(value)}
        onToggleExpandHost={(hostId) => store.getState().toggleHostExpanded(hostId)}
        onOpenSsh={(host, inSplit) =>
          onOpenSshTerminal({
            hostId: host.id,
            hostName: host.name,
            color: resolveHostColor(host, tags),
            inSplit,
          })
        }
        onToggleTunnel={(host) => void handleToggleTunnel(host)}
        onToggleRuleEnabled={(host, ruleId) => void handleToggleRuleEnabled(host, ruleId)}
        onCopyText={handleCopyText}
        onCopySshCommand={(host, includeTunnels) =>
          void handleCopySshCommand(host, includeTunnels)
        }
        onCreateHost={() => setHostModal({ initialTab: "config" })}
        onEditHost={(host, initialTab = "config") => setHostModal({ host, initialTab })}
        onDuplicateHost={(host) => void handleDuplicateHost(host)}
        onTogglePinHost={(host) => void handleTogglePinHost(host)}
        onDeleteHost={(host) => void handleDeleteHost(host)}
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
        <div
          role="separator"
          tabIndex={0}
          className="ops-sidebar-resizer"
          aria-orientation="vertical"
          aria-label={t("ops.resizeSidebar")}
          aria-valuemin={OPS_SIDEBAR_MIN_WIDTH}
          aria-valuemax={OPS_SIDEBAR_MAX_WIDTH}
          aria-valuenow={sidebarWidth}
          onPointerDown={(event) => {
            if (event.button !== 0 || event.isPrimary === false) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            event.currentTarget.dataset.resizing = "true";
            resizeRef.current = {
              pointerId: event.pointerId,
              startX: event.clientX,
              startWidth: sidebarWidth,
            };
          }}
          onPointerMove={(event) => {
            const drag = resizeRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            store.getState().setSidebarWidth(drag.startWidth + (event.clientX - drag.startX));
          }}
          onLostPointerCapture={(event) => {
            if (resizeRef.current?.pointerId === event.pointerId) {
              resizeRef.current = undefined;
              delete event.currentTarget.dataset.resizing;
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              store.getState().setSidebarWidth(sidebarWidth - 16);
            } else if (event.key === "ArrowRight") {
              event.preventDefault();
              store.getState().setSidebarWidth(sidebarWidth + 16);
            }
          }}
        />
      )}

      {hostModal && (
        <OpsHostEditorModal
          initialHost={hostModal.host}
          sandboxed={sandboxed}
          initialTab={hostModal.initialTab}
          defaultTagId={filter.kind === "tag" ? filter.tagId : undefined}
          tags={tags}
          allHosts={hosts}
          runtime={hostModal.host ? runtimes[hostModal.host.id] : undefined}
          onPickPrivateKey={() => api.pickPrivateKey()}
          onSave={handleSaveHost}
          onTestHost={(input) => api.testHost(input)}
          onToggleTunnel={(host) => void handleToggleTunnel(host)}
          onCopySshCommand={(host, includeTunnels) =>
            void handleCopySshCommand(host, includeTunnels)
          }
          onClose={() => setHostModal(null)}
        />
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
