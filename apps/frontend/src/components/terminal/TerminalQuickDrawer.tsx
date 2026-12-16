import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { useResolvedTheme } from "../../design-system/theme";
import { useI18n } from "../../i18n";
import { defaultAppSettings } from "../../platform/settings-defaults";
import type { TerminalSettings } from "../../platform/settings-types";
import type { TerminalPlatform } from "../../platform/terminal";
import { ActionIcon } from "../ActionIcon";
import { TerminalPane, type TerminalHostActions } from "./TerminalPane";
import type { TerminalPaneModel } from "./terminal-types";

const DEFAULT_DRAWER_SETTINGS: TerminalSettings = defaultAppSettings().terminal!;
const NOOP = () => {};

export interface TerminalQuickDrawerProps {
  api: TerminalPlatform;
  settings?: TerminalSettings;
  visible: boolean;
  onExpandToTerminalMode: () => void;
  onClose: () => void;
}

export function TerminalQuickDrawer({
  api,
  settings = DEFAULT_DRAWER_SETTINGS,
  visible,
  onExpandToTerminalMode,
  onClose,
}: TerminalQuickDrawerProps) {
  const { t } = useI18n();
  const colorMode = useResolvedTheme();
  const [height, setHeight] = useState(260);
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
    onSplit: () => onExpandToTerminalMode(),
    onRenameActiveTab: NOOP,
    onCycleTab: NOOP,
    onFocusAdjacent: NOOP,
    onToggleZoom: () => onExpandToTerminalMode(),
  }), [onClose, onExpandToTerminalMode]);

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

  return (
    <section
      className="terminal-quick-drawer ds-surface"
      aria-label={t("terminal.quickDrawer.title")}
      hidden={!visible}
      style={{ height: `${height}px` }}
    >
      <div
        className="terminal-quick-drawer-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("terminal.quickDrawer.resize")}
        onPointerDown={(event) => {
          event.preventDefault();
          cleanupDragRef.current?.();
          const startY = event.clientY;
          const startHeight = height;
          const maxHeight = Math.max(220, Math.min(540, Math.floor(window.innerHeight * 0.7)));
          const onMove = (move: PointerEvent) => {
            const delta = startY - move.clientY;
            setHeight(Math.max(160, Math.min(maxHeight, startHeight + delta)));
          };
          const finish = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", finish);
            window.removeEventListener("pointercancel", finish);
            cleanupDragRef.current = undefined;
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
          <Button type="button" size="small" variant="ghost" onClick={onExpandToTerminalMode}>
            {t("terminal.quickDrawer.openFull")}
          </Button>
          <Button
            type="button"
            size="small"
            variant="ghost"
            aria-label={t("terminal.findClose")}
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
          searchOpen={false}
          hostActions={hostActions}
          registerController={NOOP}
          onFocusPane={NOOP}
          onUpdatePane={handleUpdatePane}
          onPaneAttention={NOOP}
          onPaneExit={handlePaneExit}
          onClosePane={onClose}
          onRestartPane={handleRestartPane}
          onSearchOpenChange={NOOP}
        />
      </div>
    </section>
  );
}
