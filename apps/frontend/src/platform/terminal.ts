import type { PortForwardRule } from "./ops";

export type TerminalSessionKind = "local" | "sandboxLocal" | "ssh";
export type TerminalCwdSource =
  | "authorizedFolder"
  | "containerFallback"
  | "project"
  | "home"
  | "remote";
export type TerminalInterruptMode = "ttySignal" | "outOfBand";

export type TerminalErrorCode =
  | "OFFLINE"
  | "FOLDER_PERMISSION_REQUIRED"
  | "FOLDER_NOT_FOUND"
  | "HOME_PERMISSION_REQUIRED"
  | "SYMLINK_ESCAPE";

export function parseTerminalError(raw: unknown): {
  code?: TerminalErrorCode;
  message: string;
} {
  const message = raw instanceof Error ? raw.message : String(raw);
  const match = /^\[NODAL_TERM_ERR:([A-Z_]+)\]\s*(.*)$/.exec(message);
  if (!match) {
    return { message };
  }
  return {
    code: match[1] as TerminalErrorCode,
    message: match[2] || message,
  };
}

export interface TerminalShellProfile {
  id: string;
  label: string;
  path: string;
  args: string[];
  isDefault: boolean;
}

export interface TerminalSpawnInput {
  agent?: {
    localSessionId?: string;
    tool: import("../components/code-view/agents/agent-types").AgentNativeTool;
    providerSessionId?: string | null;
    nativeSession?: import("./agent-cli-driver").NativeSessionExecution;
    runtime?: import("../components/agents/agent-cli-command").InteractiveCliRuntimeOptions;
  };
  cwd?: string;
  relativePath?: string;
  shell?: string;
  sshHostId?: string;
  /** Bind automatic retries to the original native SSH target and jump route. */
  sshReconnectKey?: string;
  cols: number;
  rows: number;
  env?: Record<string, string>;
  useUserShellConfig?: boolean;
  customHomeDir?: string;
  fallbackToContainer?: boolean;
}

export interface TerminalSpawnResult {
  /** The native PTY started the verified agent executable directly. */
  agentStarted?: boolean;
  sessionId: string;
  shellName: string;
  initialCwd: string;
  pid?: number | null;
  sessionKind?: TerminalSessionKind;
  cwdSource?: TerminalCwdSource;
  interruptMode?: TerminalInterruptMode;
  jobControl?: boolean;
  sshChannelAvailable?: boolean;
  sshReconnectKey?: string;
}

export interface TerminalRevokeFolderResult {
  revoked: boolean;
  activeSessions: number;
}

export interface TerminalLocalPath {
  path: string;
  kind: "file" | "html" | "directory";
}

export type TerminalRemotePath =
  | { kind: "directory"; path: string; entries: { name: string; kind: "directory" | "file" }[]; truncated: boolean }
  | { kind: "file"; text: string; truncated: boolean };

export type RemoteTransferConflictPolicy = "fail" | "rename" | "overwrite" | "skip";

export type TerminalRemoteTransferRequest =
  | { kind: "uploadFiles" | "uploadFolders"; directory: string; conflictPolicy?: RemoteTransferConflictPolicy }
  | { kind: "uploadDrop"; directory: string; token: string; renameOnConflict?: boolean; conflictPolicy?: RemoteTransferConflictPolicy }
  | { kind: "download"; path: string; expected: TerminalRemotePath["kind"] };

export type TerminalRemoteDrop =
  | { type: "over"; x: number; y: number }
  | { type: "drop"; x: number; y: number; token: string | null }
  | { type: "leave" };

export interface TerminalRemoteTransferProgress {
  bytes: number;
  items: number;
  localDirectory?: string;
}

export interface TerminalRemoteTransferOutcome {
  completed: number;
  issue: string | null;
  item: string | null;
  residue: string | null;
  localDirectory?: string;
}

export interface TerminalRemoteTransferPlatform {
  listenForDrop(callback: (event: TerminalRemoteDrop) => void): Promise<() => void>;
  consumeLocalDrop?(token: string): Promise<string[]>;
  start(sessionId: string, id: string, request: TerminalRemoteTransferRequest,
    onProgress: (progress: TerminalRemoteTransferProgress) => void): Promise<TerminalRemoteTransferOutcome | null>;
  pause?(sessionId: string, id: string, paused: boolean): Promise<boolean>;
  cancel(sessionId: string, id: string): Promise<void>;
}

export type TerminalConnectionState =
  | "connecting"
  | "unverified"
  | "active"
  | "linkDown"
  | "reconnecting"
  | "disconnected";

export type TerminalDisconnectReason =
  | "offline"
  | "network"
  | "auth"
  | "hostKey"
  | "exitCode"
  | "signal"
  | "user"
  | "restored";

export type TerminalStreamEvent =
  | { kind: "data"; bytes: Uint8Array | number[]; seq?: number }
  | { kind: "connectionState"; state: TerminalConnectionState; reason?: TerminalDisconnectReason }
  | { kind: "exit"; exitCode?: number | null; signal?: string | null }
  | { kind: "error"; message: string };

export interface TerminalSessionDiagnostics {
  unackedBytes: number;
  highWatermarkBytes: number;
  lowWatermarkBytes: number;
  bytesRead: number;
  bytesWritten: number;
  backpressureWaits: number;
  backpressureWaitMs: number;
  closed: boolean;
  reaped: boolean;
}

export type TerminalCommandRiskLevel = "readOnly" | "standardWrite" | "highRisk";

export type TerminalCommandRiskCategory =
  | "safeInspection"
  | "workspaceMutation"
  | "destructive"
  | "privilegeEscalation"
  | "credentialAccess"
  | "remoteExecution"
  | "productionEnvironment";

export interface TerminalCommandRiskAssessment {
  level: TerminalCommandRiskLevel;
  requiresExplicitConfirmation: boolean;
  categories: TerminalCommandRiskCategory[];
  reasons: string[];
}

export interface TerminalInlineAiInput {
  prompt: string;
  shell?: string;
  cwd?: string;
  isRemote: boolean;
  isProduction: boolean;
  recentError?: string;
  selection?: string;
}

export interface TerminalInlineAiPreview {
  origin: string;
  model: string;
  userPrompt: string;
  reviewKey: string;
}

export interface TerminalInlineAiSuggestion {
  command: string;
  explanation: string;
  model: string;
  risk: TerminalCommandRiskAssessment;
}

export interface RemoteListeningPort {
  port: number;
  bindAddress: string;
  process?: string;
  pid?: number;
  serviceHint?: string;
}

export interface SshRttSnapshot {
  status: "measured" | "timeout" | "unavailable";
  millis?: number;
  measuredAtMs: number;
}

export interface TerminalFocusReport {
  terminal: string;
  sessionId?: string;
  focused: boolean;
  overlay: boolean;
}

export type SessionForwardAction =
  | { kind: "list" }
  | { kind: "start"; name: string; targetHost: string; targetPort: number; bindPort: number }
  | { kind: "stop"; id: string };

export interface SessionForwardPlatform {
  update(sessionId: string, action: SessionForwardAction): Promise<PortForwardRule[]>;
  command(sessionId: string, id: string): Promise<string>;
  onChanged(callback: (sessionId: string) => void): Promise<() => void>;
}

export interface TerminalPlatform {
  listProfiles(): Promise<TerminalShellProfile[]>;
  spawn(
    input: TerminalSpawnInput,
    onEvent: (event: TerminalStreamEvent) => void,
  ): Promise<TerminalSpawnResult>;
  write(sessionId: string, data: Uint8Array | string): Promise<void>;
  resize(sessionId: string, cols: number, rows: number): Promise<void>;
  ack(sessionId: string, bytes: number, parsedTotal?: number): Promise<void>;
  getDiagnostics?(sessionId: string): Promise<TerminalSessionDiagnostics>;
  classifyCommand?(
    command: string,
    isRemote: boolean,
    isProduction: boolean,
  ): Promise<TerminalCommandRiskAssessment>;
  kill(sessionId: string): Promise<void>;
  interrupt?(sessionId: string): Promise<void>;
  getCwd(sessionId: string): Promise<string | null>;
  reportCwd?(sessionId: string, cwd: string): Promise<string | null>;
  checkFolderAccess?(path: string): Promise<boolean>;
  revokeFolderAccess?(path: string): Promise<TerminalRevokeFolderResult>;
  pickFolder?(): Promise<string | null>;
  openUrl(url: string): Promise<void>;
  writeClipboardText?(text: string): Promise<void>;
  uploadScreenshot?(sessionId: string, bytes: Uint8Array, signal?: AbortSignal): Promise<string>;
  /** Pass null to open the SSH terminal's current working directory. */
  readRemotePath?: (sessionId: string, path: string | null, expectedKind?: TerminalRemotePath["kind"]) => Promise<TerminalRemotePath>;
  sessionForwards?: SessionForwardPlatform;
  discoverRemotePorts?: (sessionId: string) => Promise<RemoteListeningPort[]>;
  measureSshRtt?: (sessionId: string) => Promise<SshRttSnapshot>;
  previewInlineAiCommand?: (input: TerminalInlineAiInput) => Promise<TerminalInlineAiPreview>;
  cancelInlineAiCommand?: (reviewKey: string) => Promise<void>;
  suggestInlineAiCommand?: (input: TerminalInlineAiInput, reviewKey: string) => Promise<TerminalInlineAiSuggestion>;
  remoteTransfers?: TerminalRemoteTransferPlatform;
  resolveLocalPath?(sessionId: string, path: string, cwd?: string): Promise<TerminalLocalPath | null>;
  openLocalPath?(sessionId: string, path: string): Promise<void>;
  reportFocus?: (input: TerminalFocusReport) => Promise<void>;
}
