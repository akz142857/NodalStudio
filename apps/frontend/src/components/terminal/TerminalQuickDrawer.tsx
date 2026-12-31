import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useResolvedTheme } from "../../design-system/theme";
import { useI18n } from "../../i18n";
import { defaultAppSettings } from "../../platform/settings-defaults";
import type { TerminalSettings } from "../../platform/settings-types";
import type { TerminalPlatform } from "../../platform/terminal";
import type { TerminalAgentHandoffPayload } from "../agents/agent-draft-attachments";
import { ActionIcon } from "../ActionIcon";
import { TerminalPane, type TerminalHostActions } from "./TerminalPane";
import type { TerminalPaneModel } from "./terminal-types";

const DEFAULT_DRAWER_SETTINGS: TerminalSettings = defaultAppSettings().terminal!;
const NOOP = () => {};
const MIN_DRAWER_HEIGHT = 160;

export interface TerminalQuickDrawerProps {
  api: TerminalPlatform;
  settings?: TerminalSettings;
  inlineAiOffline?: boolean;
  onOpenAiSettings?: () => void;
  onSendToAgent?: (prompt: string, notice?: string) => boolean | void;
  onSendAttachmentToAgent?: (payload: TerminalAgentHandoffPayload) => boolean | void;
  visible: boolean;
  onExpandToTerminalMode: () => void;
  onClose: () => void;
}

export function TerminalQuickDrawer({
  api,
  settings = DEFAULT_DRAWER_SETTINGS,
  inlineAiOffline,
  onOpenAiSettings,
  onSendToAgent,
  onSendAttachmentToAgent,
  visible,
  onExpandToTerminalMode,
  onClose,
}: TerminalQuickDrawerProps) {
  const { t } = useI18n();
  const colorMode = useResolvedTheme();
  const [searchOpen, setSearchOpen] = useState(false);
  const [height, setHeight] = useState(260);
  const drawerRef = useRef<HTMLElement>(null);
  const cleanupDragRef = useRef<(() => void) | undefined>(undefined);
  const [pane, setPane] = useState<TerminalPaneModel>(() => ({
    paneId: "quick-drawer-pane",
    shellName: "shell",
    status: "starting",
    restartNonce: 0,
  }));

  useEffect(() => () => {
    cleanupDragRef.current?.();
  }, []);

  const hostActions = useMemo<TerminalHostActions>(() => ({
    onCloseActive: onClose,
    onCycleTab: NOOP,
    onFocusAdjacent: NOOP,
    onToggleZoom: NOOP,
  }), [onClose]);

  const handleUpdatePane = useCallback((_id: string, patch: Partial<TerminalPaneModel>) => {
    setPane((prev) => ({ ...prev, ...patch }));
  }, []);

  const handlePaneExit = useCallback((_id: string, exitCode: number | null, signal: string | undefined) => {
    setPane((prev) => ({
      ...prev,
      status: "exited",
      exitCode,
      exitSignal: signal,
    }));
  }, []);

  const handleRestartPane = useCallback(() => {
    setPane((prev) => ({
      ...prev,
      status: "starting",
      restartNonce: prev.restartNonce + 1,
    }));
  }, []);

  const maxDrawerHeight = () => Math.max(220, Math.min(540, Math.floor(window.innerHeight * 0.7)));
  const clampDrawerHeight = (value: number) => Math.max(MIN_DRAWER_HEIGHT, Math.min(maxDrawerHeight(), Math.round(value)));

  return (
    <section
      ref={drawerRef}
      className="terminal-quick-drawer ds-surface"
      aria-label={t("terminal.quickDrawer.title")}
      hidden={!visible}
      style={{ height: `${height}px` }}
    >
      <div
        className="terminal-quick-drawer-resizer"
        role="separator"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-valuemin={MIN_DRAWER_HEIGHT}
        aria-valuemax={540}
        aria-valuenow={height}
        aria-label={t("terminal.quickDrawer.resize")}
        onKeyDown={(event) => {
          if (event.key === "ArrowUp") {
            event.preventDefault();
            setHeight((prev) => clampDrawerHeight(prev + 16));
          } else if (event.key === "ArrowDown") {
            event.preventDefault();
            setHeight((prev) => clampDrawerHeight(prev - 16));
          } else if (event.key === "Home") {
            event.preventDefault();
            setHeight(MIN_DRAWER_HEIGHT);
          } else if (event.key === "End") {
            event.preventDefault();
            setHeight(maxDrawerHeight());
          }
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          cleanupDragRef.current?.();
          const startY = event.clientY;
          const startHeight = height;
          const maxHeight = maxDrawerHeight();
          let pendingHeight = startHeight;
          let frame = 0;
          const onMove = (move: PointerEvent) => {
            pendingHeight = Math.max(MIN_DRAWER_HEIGHT, Math.min(maxHeight, Math.round(startHeight + (startY - move.clientY))));
            if (!frame) {
              frame = requestAnimationFrame(() => {
                frame = 0;
                if (drawerRef.current) drawerRef.current.style.height = `${pendingHeight}px`;
              });
            }
          };
          const finish = () => {
            if (frame) {
              cancelAnimationFrame(frame);
              frame = 0;
            }
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", finish);
            window.removeEventListener("pointercancel", finish);
            cleanupDragRef.current = undefined;
            setHeight(pendingHeight);
          };
          cleanupDragRef.current = finish;
          window.addEventListener("pointermove", onMove);
          window.addEventListener("pointerup", finish);
          window.addEventListener("pointercancel", finish);
        }}
      />
      <header className="terminal-quick-drawer-header">
        <span className="terminal-quick-drawer-title">
          <ActionIcon name="terminal" />
          <strong>{t("terminal.quickDrawer.title")}</strong>
          {pane.cwd && <span className="terminal-paste-meta">{pane.cwd}</span>}
        </span>
        <div className="terminal-quick-drawer-actions">
          <Button type="button" size="small" variant="ghost" aria-label={t("terminal.find")}
            aria-pressed={searchOpen} onClick={() => setSearchOpen((open) => !open)}>
            <ActionIcon name="search" />
          </Button>
          <Button type="button" size="small" variant="ghost" onClick={onExpandToTerminalMode}
            title={t("terminal.quickDrawer.separate")}>
            {t("terminal.quickDrawer.openFull")}
          </Button>
          <Button
            type="button"
            size="small"
            variant="ghost"
            aria-label={t("docs.close")}
            onClick={onClose}
          >
            <ActionIcon name="close" />
          </Button>
        </div>
      </header>
      <div className="terminal-quick-drawer-body">
        <TerminalPane
          api={api}
          pane={pane}
          settings={settings}
          colorMode={colorMode}
          visible={visible}
          isActive={visible}
          isSplit={false}
          isZoomed={false}
          searchOpen={visible && searchOpen}
          inlineAiOffline={inlineAiOffline}
          onOpenAiSettings={onOpenAiSettings}
          onSendToAgent={onSendToAgent}
          onSendAttachmentToAgent={onSendAttachmentToAgent}
          hostActions={hostActions}
          registerController={NOOP}
          onFocusPane={NOOP}
          onUpdatePane={handleUpdatePane}
          onPaneAttention={NOOP}
          onPaneExit={handlePaneExit}
          onClosePane={onClose}
          onRestartPane={handleRestartPane}
          onSearchOpenChange={(_, open) => setSearchOpen(open)}
        />
      </div>
    </section>
  );
}
