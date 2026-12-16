import { lazy, Suspense, useState } from "react";
import { readPanelWidth, writePanelWidth } from "../../design-system/workspace-layout";
import { useI18n } from "../../i18n";
import type { TerminalPlatform } from "../../platform/terminal";
import { CodePanelDivider } from "../code-view/CodePanelDivider";
import { IconButton } from "../IconButton";
import { isKeyboardComposing } from "../keyboard-composition";
import type { RemoteTransferStore } from "./terminal-remote-transfer-store";

const PANEL = { key: "nodalstudio:terminal:remote-files-width", initial: 680, min: 350, max: 1200, ratio: 0.78 };
const TerminalRemoteFiles = lazy(() => import("./TerminalRemoteFiles").then(({ TerminalRemoteFiles }) => ({ default: TerminalRemoteFiles })));

export function TerminalRemoteFilesPanel({ id, sessionId, host, visible, terminalDirectory, focusPathOnOpen, uploadFilesOnOpen, readPath, onCopy, onCdInTerminal, onClose, transferPlatform, transferStore }: {
  id: string;
  sessionId: string;
  host: string;
  visible: boolean;
  terminalDirectory?: string;
  focusPathOnOpen: boolean;
  uploadFilesOnOpen?: boolean;
  readPath: NonNullable<TerminalPlatform["readRemotePath"]>;
  onCopy: (text: string, success?: string) => void;
  onCdInTerminal?: (command: string) => void;
  onClose: () => void;
  transferPlatform?: TerminalPlatform["remoteTransfers"];
  transferStore?: RemoteTransferStore;
}) {
  const { t } = useI18n();
  const [width, setWidth] = useState(() => readPanelWidth(PANEL.key, PANEL.initial, PANEL.min, PANEL.max));
  return <>
    {visible && <CodePanelDivider orientation="vertical" panelId={id} label={t("terminal.remoteFiles.title")}
      size={width} min={PANEL.min} max={PANEL.max} ratio={PANEL.ratio} onResize={setWidth}
      onResizeCommit={(next) => { if (next >= PANEL.min) writePanelWidth(PANEL.key, next); }} />}
    <aside id={id} hidden={!visible} className="terminal-remote-files code-review" aria-label={t("terminal.remoteFiles.title")}
      style={{ width, maxWidth: `${PANEL.ratio * 100}%` }} onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || isKeyboardComposing(event.nativeEvent)) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}>
      <header className="terminal-remote-files-header">
        <h2>{t("terminal.remoteFiles.title")}</h2>
        <span className="terminal-remote-files-host" title={host}>{host}</span>
        <IconButton className="terminal-header-tool" icon="close" label={t("terminal.remoteFiles.close")} onClick={onClose} />
      </header>
      <Suspense fallback={<p className="terminal-remote-files-status" role="status">{t("terminal.remoteFiles.loading")}</p>}>
        <TerminalRemoteFiles id={id} sessionId={sessionId} terminalDirectory={terminalDirectory} focusPathOnOpen={focusPathOnOpen} uploadFilesOnOpen={uploadFilesOnOpen}
          readPath={readPath} onCopy={onCopy} onCdInTerminal={onCdInTerminal} visible={visible} transferPlatform={transferPlatform} transferStore={transferStore} />
      </Suspense>
    </aside>
  </>;
}
