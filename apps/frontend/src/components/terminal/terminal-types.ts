import type {
  TerminalCwdSource,
  TerminalErrorCode,
  TerminalInterruptMode,
  TerminalSessionKind,
} from "../../platform/terminal";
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
  paneId: string;
  sessionId?: string;
  requestedCwd?: string;
  requestedRelativePath?: string;
  requestedShell?: string;
  sshHostId?: string;
  sshHostName?: string;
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
  fallbackToContainer?: boolean;
  status: "starting" | "running" | "exited" | "error";
  exitCode?: number | null;
  errorCode?: TerminalErrorCode;
  errorMessage?: string;
  restartNonce: number;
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

export interface TerminalTabModel {
  id: string;
  customTitle?: string;
  pinned: boolean;
  color: TerminalTabColor;
  attention?: boolean;
  root: SplitNode;
  activePaneId: string;
  zoomedPaneId?: string;
  createdAt: number;
}

export interface TerminalPaneController {
  focus(): void;
  fit(): void;
  clear(): void;
  copySelection(): boolean;
  pasteText(text: string): void;
  pasteCommand?(command: string): boolean;
  isBracketedPasteEnabled?(): boolean;
  selectAll(): void;
  openSearch(): void;
  getLastCommandOutput?(): string | undefined;
}
