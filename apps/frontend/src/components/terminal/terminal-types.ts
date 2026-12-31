import type {
  TerminalConnectionState,
  TerminalCwdSource,
  TerminalDisconnectReason,
  TerminalErrorCode,
  TerminalInterruptMode,
  TerminalSessionKind,
} from "../../platform/terminal";
import type { CodeFileOpenRequest } from "../../platform/code-review";
import type { TerminalCommandOutputResult, TerminalCommandSummary } from "./terminal-command-history";
import type { TerminalProgress } from "./terminal-osc";

export const TERMINAL_TAB_COLORS = [
  "none",
  "blue",
  "purple",
  "pink",
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "gray",
] as const;

export type TerminalTabColor = (typeof TERMINAL_TAB_COLORS)[number];

export type SplitDirection = "horizontal" | "vertical";
export type SplitSide = "right" | "down" | "left" | "up";
export type FocusDirection = "left" | "right" | "up" | "down";

export interface TerminalOpenRequest {
  id: number;
  cwd?: string;
  relativePath?: string;
  title?: string;
  command?: string;
}

export interface TerminalPaneModel {
  /** Measured grid cell width in CSS pixels, never persisted. */
  cellWidth?: number;
  paneId: string;
  sessionId?: string;
  requestedCwd?: string;
  requestedRelativePath?: string;
  requestedShell?: string;
  pendingStartupCommand?: string;
  sshHostId?: string;
  sshHostName?: string;
  sshSessionNumber?: number;
  cwd?: string;
  lastCommandExitCode?: number;
  oscTitle?: string;
  oscColor?: string;
  progress?: TerminalProgress;
  shellName: string;
  sessionKind?: TerminalSessionKind;
  cwdSource?: TerminalCwdSource;
  interruptMode?: TerminalInterruptMode;
  jobControl?: boolean;
  sshChannelAvailable?: boolean;
  fallbackToContainer?: boolean;
  status: "starting" | "running" | "exited" | "error" | "disconnected";
  connectionState?: TerminalConnectionState;
  disconnectReason?: TerminalDisconnectReason;
  restored?: boolean;
  exitCode?: number | null;
  exitSignal?: string;
  errorCode?: TerminalErrorCode;
  errorMessage?: string;
  restartNonce: number;
}

export interface SshHostSession {
  tabId: string;
  paneId: string;
  title: string;
  status: TerminalPaneModel["status"];
  connectionState?: TerminalConnectionState;
  active: boolean;
  inSplit: boolean;
}

export type SplitNode =
  | { kind: "pane"; paneId: string }
  | {
      kind: "split";
      splitId: string;
      direction: SplitDirection;
      ratio: number;
      first: SplitNode;
      second: SplitNode;
    };

interface TerminalTabBase {
  id: string;
  customTitle?: string;
  pinned: boolean;
  color: TerminalTabColor;
  attention?: boolean;
  unreadOutput?: boolean;
  createdAt: number;
}

export interface TerminalSessionTab extends TerminalTabBase {
  kind: "terminal";
  root: SplitNode;
  activePaneId: string;
  zoomedPaneId?: string;
}

export interface TerminalMarkdownTab extends TerminalTabBase {
  kind: "markdown";
  document: CodeFileOpenRequest;
  returnTabId: string;
}

export type TerminalTabModel = TerminalSessionTab | TerminalMarkdownTab;

export interface TerminalPaneController {
  focus(): void;
  fit(): void;
  clear(): void;
  copySelection(): boolean;
  getSelection?(): string;
  pasteText(text: string): void;
  /** Mirrored input can be revoked until its first byte is sent to the PTY. */
  writeRawInput?(data: string, onWritten?: () => void, canStart?: () => boolean): boolean;
  canSendQuickCommand?(execute: boolean): boolean;
  isInputPaused?(): boolean;
  pasteCommand?(command: string): boolean;
  isBracketedPasteEnabled?(): boolean;
  isAtShellPrompt?(): boolean;
  isAtPrivilegePrompt?(): boolean;
  hasPendingInput?(): boolean;
  inputRevision?(): number;
  isCommandRunning?(): boolean;
  selectAll(): void;
  openSearch(): void;
  getLastCommandOutput?(): string | undefined;
  listCommands?(): TerminalCommandSummary[];
  selectCommand?(id: string): boolean;
  readCommandOutput?(id: string, options?: { maxChars?: number }): TerminalCommandOutputResult;
}
